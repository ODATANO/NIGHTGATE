/** The worker's concurrency through its modules in srv/midnight/worker: rotation drain and refusal, an evict that waits for a submit,
 *  and the session locks of evicted sessions. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeParentPort } = await vi.importActual<typeof import('../fixtures/fake-parent-port')>('../fixtures/fake-parent-port');
    return workerThreadsWithFakeParentPort(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});

import { facades, type FacadeEntry } from '../../srv/midnight/worker/context';
import { withSessionLocks, sessionChains, evict, init } from '../../srv/midnight/worker/facades';
import { rotationState, noteGenerationImported, rotateIfDue, __resetRotationForTests, __rotationStateForTests, shutdown } from '../../srv/midnight/worker/rotation';
import { handleMessage } from '../../srv/midnight/worker/rpc';
import { WORKER_ROTATING } from '../../srv/midnight/wallet-worker-protocol';
import { revocableKeystore } from '../../srv/midnight/worker/revocable-keystore';
import type { UnshieldedKeystore } from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import { fakeParentPort } from '../fixtures/fake-parent-port';

// The main thread's messages reach the worker's dispatcher, as wallet-worker.ts wires it.
fakeParentPort.on('message', (message) => { void handleMessage(message); });

function fakePort() {
    return { postMessage: vi.fn(), close: vi.fn() };
}

/** The fields an evict touches; the SDK objects are stubs. */
function entryFor(sessionId: string) {
    const entry = {
        sessionId,
        facade: {
            stop: vi.fn(async () => undefined),
            shielded: { serializeState: vi.fn(async () => `sh-${sessionId}`) },
            unshielded: { serializeState: vi.fn(async () => `un-${sessionId}`) },
            dust: { serializeState: vi.fn(async () => `du-${sessionId}`) }
        },
        sdkVersion: 'test',
        zswapKeys: { clear: vi.fn() },
        dustKey: { clear: vi.fn() },
        walletSeeds: { shielded: new Uint8Array(32).fill(1), unshielded: new Uint8Array(32).fill(3), dust: new Uint8Array(32).fill(2) },
        unshieldedKeystore: revocableKeystore({ signData: vi.fn(() => 'sig') } as unknown as UnshieldedKeystore),
        networkId: 'preprod',
        indexerHttpUrl: 'http://indexer.test',
        walletConfiguration: {},
        attestationSecret: new Uint8Array(32).fill(7),
        tokenFactoryIssuerSecret: new Uint8Array(32).fill(8)
    };
    return entry as typeof entry & FacadeEntry;
}

beforeEach(() => {
    __resetRotationForTests();
    facades.clear();
    sessionChains.clear();
    fakeParentPort.reset();
    vi.stubEnv('NIGHTGATE_WORKER_MAX_GENERATIONS', undefined);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('rotation drain', () => {
    it('counts each generation once and never comes due with the budget at 0', () => {
        vi.stubEnv('NIGHTGATE_WORKER_MAX_GENERATIONS', '2');
        expect(noteGenerationImported('a'.repeat(64))).toBe(false);
        expect(noteGenerationImported('a'.repeat(64))).toBe(false);
        expect(noteGenerationImported('b'.repeat(64))).toBe(true);
        expect(__rotationStateForTests()).toMatchObject({ generations: 2, pending: true });
        __resetRotationForTests();
        vi.stubEnv('NIGHTGATE_WORKER_MAX_GENERATIONS', '0');
        for (let i = 0; i < 5; i++) expect(noteGenerationImported(String(i).repeat(64))).toBe(false);
    });

    it('closes admission once the generation budget is reached and finalizes only at zero in-flight submits', async () => {
        vi.stubEnv('NIGHTGATE_WORKER_MAX_GENERATIONS', '2');
        expect(noteGenerationImported('gen-a')).toBe(false);
        expect(noteGenerationImported('gen-b')).toBe(true);
        expect(rotationState.pending).toBe(true);

        // a submit is in flight: admission closes, the thread does not finalize
        rotationState.inflight = 1;
        rotateIfDue();
        expect(rotationState.draining).toBe(true);
        expect(rotationState.finalizing).toBe(false);
        expect(fakeParentPort.posted.find(m => m.kind === 'rotating')).toMatchObject({ generations: 2, inflight: 1 });

        // a new RPC is refused with WORKER_ROTATING while draining
        const port = fakePort();
        await handleMessage({ kind: 'rpc', method: 'getBalance', args: { sessionId: 'x' }, port });
        expect(port.postMessage).toHaveBeenCalledWith({ ok: false, error: expect.objectContaining({ name: WORKER_ROTATING }) });
        expect(port.close).toHaveBeenCalled();

        // the in-flight submit completes: evict-all runs and rotation-done is announced
        rotationState.inflight = 0;
        rotateIfDue();
        expect(rotationState.finalizing).toBe(true);
        await new Promise(r => setImmediate(r));
        expect(fakeParentPort.posted.find(m => m.kind === 'rotation-done')).toMatchObject({ generations: 2, evicted: 0, failed: 0 });
    });

    it('shutdown closes admission and evicts every facade with an acked final save', async () => {
        facades.set('s-shutdown', entryFor('s-shutdown'));
        fakeParentPort.ackStateSaves();
        const out = await shutdown();
        expect(out).toEqual({ evicted: 1, failed: 0 });
        expect(rotationState.draining).toBe(true);
        expect(facades.size).toBe(0);
        expect(fakeParentPort.posted.some(m => m.kind === 'state-save' && m.sessionId === 's-shutdown')).toBe(true);
    });

    it('shutdown waits for a running submit before it unloads any wallet', async () => {
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        try {
            facades.set('s-busy', entryFor('s-busy'));
            fakeParentPort.ackStateSaves();
            rotationState.inflight = 1;
            const done = shutdown();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(facades.has('s-busy')).toBe(true);
            rotationState.inflight = 0;
            await vi.advanceTimersByTimeAsync(100);
            expect(await done).toEqual({ evicted: 1, failed: 0 });
            expect(facades.size).toBe(0);
        } finally {
            rotationState.inflight = 0;
            vi.useRealTimers();
        }
    });

    it('shutdown saves the wallets once a stuck submit outlasts the drain limit', async () => {
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        try {
            facades.set('s-stuck', entryFor('s-stuck'));
            fakeParentPort.ackStateSaves();
            rotationState.inflight = 1;
            const done = shutdown();
            await vi.advanceTimersByTimeAsync(39_000);
            expect(facades.has('s-stuck')).toBe(true);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(await done).toEqual({ evicted: 1, failed: 0 });
        } finally {
            rotationState.inflight = 0;
            vi.useRealTimers();
        }
    });

    it('shutdown with a budget ends the drain early enough to leave time for the saves', async () => {
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        try {
            facades.set('s-budget', entryFor('s-budget'));
            fakeParentPort.ackStateSaves();
            rotationState.inflight = 1;
            // 30 s in all: the drain may take 15 s, the rest is for the saves.
            const done = shutdown({ budgetMs: 30_000 });
            await vi.advanceTimersByTimeAsync(14_000);
            expect(facades.has('s-budget')).toBe(true);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(await done).toEqual({ evicted: 1, failed: 0 });
            expect(fakeParentPort.posted.some(m => m.kind === 'state-save' && m.sessionId === 's-budget')).toBe(true);
        } finally {
            rotationState.inflight = 0;
            vi.useRealTimers();
        }
    });

    it('shutdown saves a wallet whose lock a submit still holds, and leaves its keys alone', async () => {
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        let release!: () => void;
        try {
            const entry = entryFor('s-held');
            facades.set('s-held', entry);
            fakeParentPort.ackStateSaves();
            const submit = withSessionLocks(['s-held'], () => new Promise<void>(resolve => { release = resolve; }));
            rotationState.inflight = 1;
            const done = shutdown({ budgetMs: 30_000 });
            // Drain until 15 s, then the lock is waited for until 10 s before the end.
            await vi.advanceTimersByTimeAsync(19_000);
            expect(fakeParentPort.posted.some(m => m.kind === 'state-save')).toBe(false);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(await done).toEqual({ evicted: 1, failed: 0 });
            expect(fakeParentPort.posted.find(m => m.kind === 'state-save')).toMatchObject({ sessionId: 's-held', blobs: { shielded: 'sh-s-held', unshielded: 'un-s-held', dust: 'du-s-held' } });
            expect(entry.zswapKeys.clear).not.toHaveBeenCalled();
            expect(entry.facade.stop).not.toHaveBeenCalled();
            release();
            await submit;
        } finally {
            release?.();
            rotationState.inflight = 0;
            vi.useRealTimers();
        }
    });

    it('shutdown without a budget waits for the lock, as a single unload does', async () => {
        let release!: () => void;
        const entry = entryFor('s-wait');
        facades.set('s-wait', entry);
        fakeParentPort.ackStateSaves();
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        try {
            const submit = withSessionLocks(['s-wait'], () => new Promise<void>(resolve => { release = resolve; }));
            const done = shutdown();
            // Far past every drain and save limit: without a budget nothing gives up on the lock.
            await vi.advanceTimersByTimeAsync(600_000);
            expect(fakeParentPort.posted.some(m => m.kind === 'state-save')).toBe(false);
            release();
            await submit;
            expect(await done).toEqual({ evicted: 1, failed: 0 });
            expect(entry.zswapKeys.clear).toHaveBeenCalled();
        } finally {
            release?.();
            vi.useRealTimers();
        }
    });
});

describe('evict during an in-flight submit', () => {
    it('removes the facade from the registry at once but zeroes the keys only after the submit released the session lock', async () => {
        const entry = entryFor('s-evict');
        facades.set('s-evict', entry);
        let releaseSubmit!: () => void;
        const submitDone = new Promise<void>(r => { releaseSubmit = r; });
        const submit = withSessionLocks(['s-evict'], () => submitDone);

        const eviction = evict({ sessionId: 's-evict' });
        await new Promise(r => setImmediate(r));
        // no NEW submit resolves the facade, the in-flight one keeps its keys
        expect(facades.has('s-evict')).toBe(false);
        expect(entry.zswapKeys.clear).not.toHaveBeenCalled();
        expect(entry.facade.stop).not.toHaveBeenCalled();
        expect(entry.unshieldedKeystore.signData(new Uint8Array([1]))).toBe('sig');

        releaseSubmit();
        await submit;
        await expect(eviction).resolves.toEqual({ evicted: true, saved: true });
        expect(entry.zswapKeys.clear).toHaveBeenCalledTimes(1);
        expect(entry.dustKey.clear).toHaveBeenCalledTimes(1);
        for (const seed of Object.values(entry.walletSeeds)) expect(seed.every(b => b === 0)).toBe(true);
        expect(() => entry.unshieldedKeystore.signData(new Uint8Array([1]))).toThrow('signing key dropped');
        await expect(entry.unshieldedKeystore.signDataAsync(new Uint8Array([1]))).rejects.toThrow('signing key dropped');
        expect(entry.attestationSecret.every(b => b === 0)).toBe(true);
        expect(entry.tokenFactoryIssuerSecret.every(b => b === 0)).toBe(true);
        expect(entry.facade.stop).toHaveBeenCalledTimes(1);
        const save = fakeParentPort.posted.find(m => m.kind === 'state-save' && m.sessionId === 's-evict');
        expect(save?.blobs).toEqual({ shielded: 'sh-s-evict', unshielded: 'un-s-evict', dust: 'du-s-evict' });
    });

    it('evict of an unknown session is a no-op', async () => {
        await expect(evict({ sessionId: 'ghost' })).resolves.toEqual({ evicted: false });
        expect(sessionChains.has('ghost')).toBe(false);
    });
});

describe('facade build in flight', () => {
    function deferredBuild() {
        let finish!: (entry: any) => void;
        const entry: any = { sdkVersion: 'x', facade: { stop: vi.fn() }, zswapKeys: { clear: vi.fn() }, attestationSecret: new Uint8Array([7]) };
        const build = vi.fn(() => new Promise<any>(r => { finish = r; }));
        return { build, entry, finish: () => finish(entry) };
    }
    const args = (sessionId: string) => ({ sessionId } as any);

    afterEach(() => { facades.clear(); });

    it('a second init for the same session joins the running build', async () => {
        const { build, finish } = deferredBuild();
        const first = init(args('s-join'), build);
        const second = init(args('s-join'), build);
        finish();
        await expect(first).resolves.toMatchObject({ facadeReady: true, alreadyExisted: false });
        await expect(second).resolves.toMatchObject({ facadeReady: true, alreadyExisted: true });
        expect(build).toHaveBeenCalledTimes(1);
        expect(facades.has('s-join')).toBe(true);
        await evict({ sessionId: 's-join' });
    });

    it('an init that only asks whether the wallet is loaded builds nothing, and joins a running build', async () => {
        const { build, finish } = deferredBuild();
        await expect(init({ sessionId: 's-ask', onlyIfLoaded: true } as any, build)).resolves.toEqual({ facadeReady: false, alreadyExisted: false });
        expect(build).not.toHaveBeenCalled();
        const building = init(args('s-ask'), build);
        const asked = init({ sessionId: 's-ask', onlyIfLoaded: true } as any, build);
        finish();
        await building;
        await expect(asked).resolves.toMatchObject({ facadeReady: true, alreadyExisted: true });
        await evict({ sessionId: 's-ask' });
    });

    it('an evict during the build tears the finished entry down instead of registering it', async () => {
        const { build, entry, finish } = deferredBuild();
        const building = init(args('s-evict'), build);
        await expect(evict({ sessionId: 's-evict' })).resolves.toEqual({ evicted: true, saved: false });
        finish();
        await expect(building).rejects.toThrow('evicted while its wallet was being built');
        expect(facades.has('s-evict')).toBe(false);
        expect(entry.zswapKeys.clear).toHaveBeenCalled();
        expect(entry.facade.stop).toHaveBeenCalled();
        expect(entry.attestationSecret[0]).toBe(0);

        // A fresh init after that builds and registers normally.
        const again = deferredBuild();
        const next = init(args('s-evict'), again.build);
        again.finish();
        await expect(next).resolves.toMatchObject({ alreadyExisted: false });
        expect(facades.has('s-evict')).toBe(true);
        await evict({ sessionId: 's-evict' });
    });
});

describe('session lock chains', () => {
    it('drops the chain of an evicted session once its last holder released, never the gate of a later locker', async () => {
        facades.set('s-chain', entryFor('s-chain'));
        let releaseFirst!: () => void;
        const first = withSessionLocks(['s-chain'], () => new Promise<void>(r => { releaseFirst = r; }));
        let releaseSecond!: () => void;
        let secondStarted = false;
        const second = withSessionLocks(['s-chain'], () => { secondStarted = true; return new Promise<void>(r => { releaseSecond = r; }); });
        await new Promise(r => setImmediate(r));
        expect(secondStarted).toBe(false);
        const gateOfSecond = sessionChains.get('s-chain');
        expect(gateOfSecond).toBeDefined();

        // the session goes away while both are queued
        facades.delete('s-chain');
        releaseFirst();
        await first;
        await new Promise(r => setImmediate(r));
        // the first holder's release did not delete the second locker's gate
        expect(sessionChains.get('s-chain')).toBe(gateOfSecond);
        expect(secondStarted).toBe(true);

        releaseSecond();
        await second;
        // the last holder of a session without a facade drops the chain
        expect(sessionChains.has('s-chain')).toBe(false);
    });

    it('keeps the chain of a session that still has a facade', async () => {
        facades.set('s-keep', entryFor('s-keep'));
        await withSessionLocks(['s-keep'], async () => undefined);
        expect(sessionChains.has('s-keep')).toBe(true);
    });

    it('a multi-key lock takes its place in every queue at once; later lockers wait behind it', async () => {
        const order: string[] = [];
        let releaseA!: () => void;
        const a = withSessionLocks(['a'], () => new Promise<void>(r => { releaseA = r; }).then(() => { order.push('a'); }));
        const ab = withSessionLocks(['b', 'a'], async () => { order.push('ab'); });
        const b = withSessionLocks(['b'], async () => { order.push('b'); });
        await new Promise(r => setImmediate(r));
        // `ab` waits for `a` and already holds its place on key b, so `b` waits too.
        expect(order).toEqual([]);
        releaseA();
        await Promise.all([a, ab, b]);
        expect(order).toEqual(['a', 'ab', 'b']);
    });
});
