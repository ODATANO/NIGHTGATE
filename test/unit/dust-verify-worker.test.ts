/** srv/midnight/dust-verify-worker.ts: the helper runs one check at a time, so `started` marks the begin of a check's own run. */

const ledger = vi.hoisted(() => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    return { open, load: vi.fn(async () => { await gate; return { DustLocalState: {} }; }) };
});

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeParentPort } = await vi.importActual<typeof import('../fixtures/fake-parent-port')>('../fixtures/fake-parent-port');
    return workerThreadsWithFakeParentPort(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});
vi.mock('../../srv/midnight/sdk-loader', () => ({ loadLedger: ledger.load }));
vi.mock('../../srv/midnight/worker/dust-collapse', () => ({ verifyCollapsedDust: (bytes: Uint8Array) => ({ ok: true, checked: bytes[0] }) }));

import '../../srv/midnight/dust-verify-worker';
import { fakeParentPort } from '../fixtures/fake-parent-port';
import { callWorker } from '../fixtures/worker-call';

/** Sends one check to the helper. */
const check = (first: number) =>
    callWorker((message) => fakeParentPort.emit('message', message), 'verifyCollapsedDust', { bytes: new Uint8Array([first]), expect: {} });

describe('dust verify worker', () => {
    it('reports ready, then starts a waiting check only when the check before it is done', async () => {
        expect(fakeParentPort.posted[0]).toEqual({ kind: 'ready' });
        const first = check(1);
        const second = check(2);
        // The start notice crosses a port, so a check that was not queued has run by the time it arrives.
        await vi.waitUntil(() => first.seen.length > 0);
        expect(first.seen).toEqual([{ kind: 'started' }]);
        expect(second.seen).toEqual([]);
        expect(ledger.load).toHaveBeenCalledTimes(1);

        ledger.open();
        await Promise.all([first.reply, second.reply]);
        expect(first.seen).toEqual([{ kind: 'started' }, { ok: true, result: { ok: true, checked: 1 } }]);
        expect(second.seen).toEqual([{ kind: 'started' }, { ok: true, result: { ok: true, checked: 2 } }]);
    });
});
