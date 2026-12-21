/** srv/midnight/worker-rpc/client.ts beyond the decode client's tests: ending the thread after a timeout, unref, log forwarding,
 *  worker data per start. The Worker is a fake, and a real MessageChannel carries the replies. */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeWorker } = await vi.importActual<typeof import('../fixtures/fake-worker')>('../fixtures/fake-worker');
    return workerThreadsWithFakeWorker(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});

import { WorkerRpcClient } from '../../srv/midnight/worker-rpc/client';
import { fakeWorkers } from '../fixtures/fake-worker';

const workers = fakeWorkers.all;
beforeEach(() => fakeWorkers.reset());

/** Settles either way, so a rejection that lands before the assertion is not an unhandled one. */
function outcome<T>(p: Promise<T>): Promise<{ value?: T; error?: Error }> {
    return p.then(value => ({ value }), (error: Error) => ({ error }));
}

function clientWith(overrides: Partial<ConstructorParameters<typeof WorkerRpcClient>[0]> = {}) {
    const log = vi.fn();
    let starts = 0;
    const client = new WorkerRpcClient({
        name: 'helper',
        entry: '/x/helper.js',
        workerData: () => ({ start: ++starts }),
        log,
        timeoutMs: () => 50,
        ...overrides
    });
    return { client, log };
}

describe('WorkerRpcClient', () => {
    it('builds the worker data per start and unrefs the thread when asked', async () => {
        const { client } = clientWith({ unref: true });
        workers.length = 0;
        const started = client.start();
        await started;
        expect(workers[0].opts.workerData).toEqual({ start: 1 });
        expect(workers[0].unrefed).toBe(true);
        await client.stop();
        await client.start();
        expect(workers[1].opts.workerData).toEqual({ start: 2 });
    });

    it('forwards the worker log lines under its name', async () => {
        const { client, log } = clientWith();
        await client.start();
        workers[0].emit('message', { kind: 'log', level: 'warn', message: 'slow' });
        workers[0].emit('message', { kind: 'log', level: 'nonsense', message: 'x' });
        expect(log).toHaveBeenCalledWith('warn', '[helper] slow');
        expect(log).toHaveBeenCalledWith('info', '[helper] x');
    });

    it('a timed-out call ends the thread with terminateOnTimeout, and the next call starts a new one', async () => {
        const { client, log } = clientWith({ terminateOnTimeout: true });
        await expect(client.rpc('verify', { a: 1 })).rejects.toThrow(/timed out after 50ms/);
        await new Promise(r => setImmediate(r));
        expect(workers[0].terminated).toBe(true);
        expect(client.status()).toMatchObject({ running: false, exitCount: 0, inFlightRpcs: 0 });
        expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('ran past 50ms'));

        workers.length = 0;
        const ready = client.start();
        await ready;
        workers[0].respond = () => ({ ok: true, result: 'fresh' });
        await expect(client.rpc('verify', {})).resolves.toBe('fresh');
    });

    it('a timed-out call leaves the thread alone without terminateOnTimeout', async () => {
        const { client } = clientWith();
        await expect(client.rpc('verify', {})).rejects.toThrow(/timed out/);
        expect(workers[0].terminated).toBe(false);
        expect(client.status().running).toBe(true);
    });

    it('with budgetFromStart the timeout runs from the worker\'s start signal, not from the send', async () => {
        const { client } = clientWith({ budgetFromStart: true, timeoutMs: () => 60 });
        const first = outcome(client.rpc('verify', { n: 1 }));
        const second = client.rpc('verify', { n: 2 });
        await new Promise(r => setImmediate(r));
        expect(workers[0].sent.map(s => s.args)).toEqual([{ n: 1 }, { n: 2 }]);
        // Only the first call begins; the second waits in the helper's queue past the timeout unharmed.
        workers[0].ports[0].postMessage({ kind: 'started' });
        // A timer counted from the send would have been armed before this one and fired first.
        expect(await first).toMatchObject({ error: expect.objectContaining({ message: expect.stringMatching(/timed out after 60ms/) }) });
        workers[0].ports[1].postMessage({ kind: 'started' });
        workers[0].ports[1].postMessage({ ok: true, result: 'second' });
        await expect(second).resolves.toBe('second');
    });

    it('a timeout restart sends the calls the worker had not begun to the new worker, once', async () => {
        const { client } = clientWith({ budgetFromStart: true, terminateOnTimeout: true, timeoutMs: () => 40 });
        const first = outcome(client.rpc('verify', { n: 1 }));
        const second = outcome(client.rpc('verify', { n: 2 }));
        const third = client.rpc('verify', { n: 3 });
        await new Promise(r => setImmediate(r));
        workers[0].ports[0].postMessage({ kind: 'started' });
        workers[0].ports[1].postMessage({ kind: 'started' });
        expect((await first).error?.message).toMatch(/timed out after 40ms/);
        // The second had begun too, so it dies with the thread; the third moves to the new worker.
        expect((await second).error?.message).toMatch(/stopped/);
        await new Promise(r => setImmediate(r));
        expect(workers).toHaveLength(2);
        expect(workers[1].sent.map(s => s.args)).toEqual([{ n: 3 }]);
        workers[1].ports[0].postMessage({ kind: 'started' });
        workers[1].ports[0].postMessage({ ok: true, result: 'third' });
        await expect(third).resolves.toBe('third');
        expect(client.status()).toMatchObject({ running: true, exitCount: 0, inFlightRpcs: 0 });
    });

    it('a call moved once is not moved again', async () => {
        const { client } = clientWith({ budgetFromStart: true, terminateOnTimeout: true, timeoutMs: () => 40 });
        const first = outcome(client.rpc('verify', { n: 1 }));
        const second = outcome(client.rpc('verify', { n: 2 }));
        await new Promise(r => setImmediate(r));
        workers[0].ports[0].postMessage({ kind: 'started' });
        expect((await first).error?.message).toMatch(/timed out/);
        await new Promise(r => setImmediate(r));
        expect(workers[1].sent.map(s => s.args)).toEqual([{ n: 2 }]);
        // Another call times out on the new worker before the moved one begins.
        const blocker = outcome(client.rpc('verify', { n: 9 }));
        await new Promise(r => setImmediate(r));
        workers[1].ports[1].postMessage({ kind: 'started' });
        expect((await blocker).error?.message).toMatch(/timed out/);
        expect((await second).error?.message).toMatch(/stopped/);
        expect(workers).toHaveLength(2);
    });

    it('a call whose worker is stopped while it starts fails as unanswered and is never sent', async () => {
        const { client } = clientWith({ timeoutMs: () => 5000 });
        const call = outcome(client.rpc('verify', {}));
        // The thread ends later than the stop, so its ready message still arrives.
        workers[0].terminate = async () => { workers[0].terminated = true; };
        await client.stop();
        await new Promise(r => setImmediate(r));
        expect((await call).error).toMatchObject({ message: 'helper stopped', code: 'UNAVAILABLE' });
        expect(workers[0].sent).toEqual([]);
        expect(client.status().inFlightRpcs).toBe(0);
    });

    it('a crash rejects the calls in flight and counts as an exit; a stop does not', async () => {
        const { client } = clientWith({ timeoutMs: () => 5000 });
        const pending = client.rpc('verify', {});
        await new Promise(r => setImmediate(r));
        workers[0].emit('exit', 7);
        await expect(pending).rejects.toThrow(/exited with code 7/);
        expect(client.status()).toMatchObject({ running: false, exitCount: 1, lastExitCode: 7 });

        const again = client.rpc('verify', {});
        await new Promise(r => setImmediate(r));
        await client.stop();
        await expect(again).rejects.toThrow(/stopped/);
        expect(client.status().exitCount).toBe(1);
    });
});
