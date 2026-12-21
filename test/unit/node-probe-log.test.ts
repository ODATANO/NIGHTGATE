// A failed node readiness check stays out of the log and still reaches the caller. Runs on the real polkadot packages.
import { describe, it, expect, afterEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import { firstValueFrom, type Observable } from 'rxjs';
import { muteNodeProbeLog } from '../../srv/midnight/worker/context';

/** RpcCore adds its sections at runtime, so its type leaves them out. @polkadot/api names them the same way. */
type SystemRpc = { system: Record<'chain' | 'name', () => Observable<unknown>> };

async function probeOnClosedSocket(method: 'chain' | 'name'): Promise<{ message: string; logged: string[] }> {
    const [{ RpcCore }, { TypeRegistry }, { WsProvider }] = await Promise.all([
        import('@polkadot/rpc-core'),
        import('@polkadot/types'),
        import('@polkadot/rpc-provider')
    ]);
    const provider = new WsProvider('ws://127.0.0.1:1', false);
    const rpc = new RpcCore('probe', new TypeRegistry(), { provider }) as InstanceType<typeof RpcCore> & SystemRpc;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = await firstValueFrom(rpc.system[method]()).then(() => { throw new Error('the probe answered on a closed socket'); }, (e: unknown) => e);
    assert(err instanceof Error);
    return { message: err.message, logged: spy.mock.calls.map((c) => c.join(' ')) };
}

afterEach(async () => {
    vi.restoreAllMocks();
    // Muting changes a process-wide polkadot definition. Every test starts from polkadot's own.
    const { rpcDefinitions } = await import('@polkadot/types');
    delete rpcDefinitions.system.chain.noErrorLog;
});

describe('muteNodeProbeLog', () => {
    it('polkadot logs the failed probe unless muted', async () => {
        const { rpcDefinitions } = await import('@polkadot/types');
        expect(rpcDefinitions.system.chain.noErrorLog).toBeUndefined();
        const { logged } = await probeOnClosedSocket('chain');
        expect(logged.join()).toMatch(/RPC-CORE: .*chain\(\).*WebSocket is not connected/);
    });

    it('drops only that line, and the caller still gets the error', async () => {
        await muteNodeProbeLog();
        const muted = await probeOnClosedSocket('chain');
        expect(muted.message).toMatch(/WebSocket is not connected/);
        expect(muted.logged).toEqual([]);
        vi.restoreAllMocks();
        const other = await probeOnClosedSocket('name');
        expect(other.logged.join()).toMatch(/name\(\).*WebSocket is not connected/);
    });
});
