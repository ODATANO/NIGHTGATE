/** The worker's private state proxy in srv/midnight/worker/private-state.ts: each call goes to the main thread over a new port,
 *  answers and failures come back, and export and import never leave the main thread. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeParentPort } = await vi.importActual<typeof import('../fixtures/fake-parent-port')>('../fixtures/fake-parent-port');
    return workerThreadsWithFakeParentPort(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});

import { createPrivateStateProxy, privateStateRpc, PRIVATE_STATE_RPC_TIMEOUT_MS } from '../../srv/midnight/worker/private-state';
import { fakeParentPort } from '../fixtures/fake-parent-port';
import { NightgateError, isNightgateError } from '../../srv/utils/errors';

const posted = fakeParentPort.posted;
beforeEach(() => fakeParentPort.reset());
afterEach(() => vi.useRealTimers());

describe('private-state proxy', () => {
    it('sends each call with the proxy id, the method and the contract address, and returns the answer', async () => {
        fakeParentPort.answerPrivateState = (call) => ({ ok: true, result: { method: call.method } });
        const states = createPrivateStateProxy('proxy-1').forContract('AB12');
        expect(await states.get('ps')).toEqual({ method: 'get' });
        await states.set('ps', { n: 1 });
        expect(posted.map(p => [p.kind, p.proxyId, p.method, p.args])).toEqual([
            ['private-state-rpc', 'proxy-1', 'get', ['AB12', 'ps']],
            ['private-state-rpc', 'proxy-1', 'set', ['AB12', 'ps', { n: 1 }]]
        ]);
        expect(states.contractAddress).toBe('ab12');
    });

    it('the signing-key calls carry their address and nothing else', async () => {
        fakeParentPort.answerPrivateState = () => ({ ok: true, result: null });
        const provider = createPrivateStateProxy('proxy-2');
        await provider.getSigningKey('cc');
        await provider.clearAll();
        await provider.setSigningKey('cc', 'key-1' as never);
        await provider.removeSigningKey('cc');
        await provider.clearSigningKeys();
        await provider.forContract('cc').clear();
        expect(posted.map(p => [p.method, p.args])).toEqual([
            ['getSigningKey', ['cc']], ['clearAll', []], ['setSigningKey', ['cc', 'key-1']],
            ['removeSigningKey', ['cc']], ['clearSigningKeys', []], ['clear', ['cc']]
        ]);
    });

    it('a failure on the main thread arrives with its name and message', async () => {
        fakeParentPort.answerPrivateState = () => ({ ok: false, error: { name: 'StorageError', message: 'the row could not be removed' } });
        const err = await createPrivateStateProxy('p').forContract('aa').remove('ps').catch((e: Error) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).name).toBe('StorageError');
        expect((err as Error).message).toBe('the row could not be removed');
    });

    it('a coded failure on the main thread arrives with its code', async () => {
        const coded = new NightgateError('ACCOUNT_KEY_UNAVAILABLE', 'the account key could not be read');
        fakeParentPort.answerPrivateState = () => ({ ok: false, error: { name: coded.name, message: coded.message, causes: [], nightgate: coded.toPayload() } });
        const err = await createPrivateStateProxy('p').forContract('aa').get('ps').catch((e: unknown) => e);
        expect(isNightgateError(err)).toBe(true);
        expect(err).toMatchObject({ code: 'ACCOUNT_KEY_UNAVAILABLE', status: 503, retryable: true, message: 'the account key could not be read' });
    });

    it('an empty failure still rejects', async () => {
        fakeParentPort.answerPrivateState = () => null;
        await expect(privateStateRpc('p', 'get', [])).rejects.toThrow('private-state rpc failed');
    });

    it('export and import are refused in the worker and never reach the main thread', () => {
        const provider = createPrivateStateProxy('p');
        const states = provider.forContract('aa');
        expect(() => states.exportPrivateStates()).toThrow(/exportPrivateStates' is not available from the wallet worker/);
        expect(() => states.importPrivateStates({} as never)).toThrow(/importPrivateStates/);
        expect(() => provider.exportSigningKeys()).toThrow(/exportSigningKeys/);
        expect(() => provider.importSigningKeys({} as never)).toThrow(/importSigningKeys/);
        expect(posted).toHaveLength(0);
    });

    it('an empty contract address is refused before anything is sent', () => {
        expect(() => createPrivateStateProxy('p').forContract('')).toThrow('Contract address must not be empty');
        expect(posted).toHaveLength(0);
    });

    it('a call outside a worker thread is refused and leaves no timer behind', async () => {
        vi.useFakeTimers();
        fakeParentPort.inWorkerThread = false;
        await expect(privateStateRpc('p', 'get', ['aa', 'ps'])).rejects.toThrow(/'get' needs the main thread/);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('a call the main thread never answers fails after the time limit', async () => {
        vi.useFakeTimers();
        const pending = privateStateRpc('p', 'get', ['aa', 'ps']).catch((e: Error) => e);
        await vi.advanceTimersByTimeAsync(PRIVATE_STATE_RPC_TIMEOUT_MS + 1);
        const err = await pending;
        expect((err as Error).message).toMatch(/'get' was not answered by the main thread within 60000ms/);
    });
});
