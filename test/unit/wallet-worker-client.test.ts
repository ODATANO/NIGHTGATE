/** srv/midnight/wallet-worker-client.ts with a fake Worker that answers each RPC over the given MessageChannel: start and stop,
 *  RPC success and errors, pushed events, and the typed wrappers. */

import type { Mock, MockInstance } from 'vitest';
import cds from '@sap/cds';
import { WorkerSubmitError } from '../../srv/midnight/wallet-worker-protocol';
import type { SubmitIntent } from '../../srv/midnight/worker/submit';
import { isNightgateError, findNightgateError, NightgateError } from '../../srv/utils/errors';
import { fakeWorkers, type FakeWorker, type Responder } from '../fixtures/fake-worker';

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeWorker } = await vi.importActual<typeof import('../fixtures/fake-worker')>('../fixtures/fake-worker');
    return workerThreadsWithFakeWorker(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});

import {
    startWalletWorker,
    stopWalletWorker,
    setStateSaveSink,
    registerPrivateStateProvider,
    unregisterPrivateStateProvider,
    walletInit,
    walletEvict,
    walletGetBalance,
    walletTransferToken,
    walletEstimateTransferFee,
    walletRegisterDustGeneration,
    walletDeregisterDustGeneration,
    walletDeployContract,
    walletSubmitContractCall,
    walletWaitForSyncedState,
    walletGetSyncProgress,
    getWalletWorkerStatus,
    __resetWalletWorkerForTests,
    type WalletSubmitContractCallArgs
} from '../../srv/midnight/wallet-worker-client';

/** A circuit call on a registered contract; the fake worker never reads the fields. */
const CALL_ARGS: WalletSubmitContractCallArgs = {
    sessionId: 's1', proxyId: 'p', contractName: 'counter', contractAddress: 'c', circuit: 'increment', args: [],
    registration: { artifactPath: '/a', artifactDigest: 'ab'.repeat(32), privateStateId: 'p', zkConfigPath: '/zk' },
    indexerHttpUrl: '', indexerWsUrl: '', proofServerUrl: '', networkId: 'preprod'
};

async function startWithResponder(responder: Responder): Promise<FakeWorker> {
    await startWalletWorker();
    const w = fakeWorkers.latest()!;
    w.respond = responder;
    return w;
}

describe('wallet-worker-client', () => {
    let logSpy: MockInstance;
    let warnSpy: MockInstance;

    beforeEach(() => {
        logSpy = vi.spyOn(cds.log('nightgate:worker-client'), 'info').mockImplementation(() => {});
        warnSpy = vi.spyOn(cds.log('nightgate:worker-client'), 'warn').mockImplementation(() => {});
        __resetWalletWorkerForTests();
        fakeWorkers.reset();
    });

    afterEach(async () => {
        await stopWalletWorker(10);
        logSpy.mockRestore();
        warnSpy.mockRestore();
    });

    describe('lifecycle', () => {
        it('rpc rejects before startWalletWorker has been called', async () => {
            await expect(walletEvict('s1')).rejects.toThrow(/wallet-worker not started/);
        });

        it('setStateSaveSink throws before startWalletWorker', () => {
            expect(() => setStateSaveSink(() => undefined)).toThrow(/wallet-worker not started/);
        });

        it('startWalletWorker is idempotent: second call reuses the existing worker', async () => {
            await startWalletWorker();
            const first = fakeWorkers.latest();
            await startWalletWorker();
            expect(fakeWorkers.latest()).toBe(first);
        });

        it('stopWalletWorker is safe to call when no worker is running', async () => {
            await expect(stopWalletWorker(10)).resolves.toBeUndefined();
        });

        it('stopWalletWorker terminates the worker after the graceful window', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            await stopWalletWorker(10);
            expect(w.terminated).toBe(true);
        });

        it('stopWalletWorker asks the worker to flush every facade (shutdown rpc) before terminating', async () => {
            const seen: string[] = [];
            const w = await startWithResponder((msg) => {
                seen.push(msg.method);
                return msg.method === 'shutdown' ? { ok: true, result: { evicted: 3, failed: 0 } } : undefined;
            });
            await stopWalletWorker(1000);
            expect(seen).toEqual(['shutdown']);
            expect(w.terminated).toBe(true);
            expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/worker shutdown: 3 facade\(s\) evicted, all saves confirmed/));
            // no respawn after an intentional stop
            await expect(walletEvict('s1')).rejects.toThrow(/wallet-worker not started/);
        });

        it('stopWalletWorker terminates anyway when the flush does not complete in time', async () => {
            const w = await startWithResponder(() => undefined); // never answers
            await stopWalletWorker(10);
            expect(w.terminated).toBe(true);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/shutdown flush did not complete/));
        });
    });

    describe('rotation', () => {
        it('a WORKER_ROTATING refusal marks the worker draining; the call is retried on the respawn', async () => {
            fakeWorkers.respond = () => ({ ok: true, result: { evicted: true } });
            const w1 = await startWithResponder(() => {
                // the worker refuses on the call port; its `rotating` announcement and exit follow
                setImmediate(() => { w1.emit('message', { kind: 'rotating', generations: 32, inflight: 0 }); w1.emit('exit', 0); });
                return { ok: false, error: { name: 'WORKER_ROTATING', message: 'rotating' } };
            });
            await expect(walletEvict('s1')).resolves.toEqual({ evicted: true });
            expect(fakeWorkers.latest()).not.toBe(w1);
            expect(getWalletWorkerStatus().rotationCount).toBe(1);
        });

        it("a stopped worker's rotation announcement does not turn the next worker's crash into a rotation", async () => {
            const w1 = await startWithResponder(() => undefined);
            w1.emit('message', { kind: 'rotating', generations: 32, inflight: 1 });
            await stopWalletWorker(10);
            const w2 = await startWithResponder(() => undefined);
            expect(w2).not.toBe(w1);
            w2.emit('exit', 1);
            expect(getWalletWorkerStatus().rotationCount).toBe(0);
            expect(getWalletWorkerStatus().exitCount).toBe(1);
        });

        it('rotation-done: the client terminates the worker; a read cut in flight is repeated once, a submit is not', async () => {
            fakeWorkers.respond = (msg) => ({ ok: true, result: msg.method === 'getBalance' ? { balance: 'fresh' } : { txId: 'never' } });
            const w1 = await startWithResponder(() => undefined); // never answers: both calls stay in flight
            const read = walletGetBalance({ sessionId: 's1' });
            // settle the rejection as it happens: an unobserved rejection between the
            // exit event and the assertion is reported as an unhandled promise
            const submit = walletTransferToken({ sessionId: 's1', receiverAddress: 'r', amount: '1' }).then(() => null, (e: Error) => e);
            await new Promise(r => setImmediate(r));
            w1.emit('message', { kind: 'rotation-done', generations: 32 });
            await expect(read).resolves.toEqual({ balance: 'fresh' });
            await expect(submit).resolves.toMatchObject({ name: 'WORKER_ROTATED' });
            expect(w1.terminated).toBe(true);
            expect(getWalletWorkerStatus().rotationCount).toBe(1);
            expect(getWalletWorkerStatus().exitCount ?? 0).toBe(0);
        });

        it('a drain that exceeds NIGHTGATE_WORKER_DRAIN_MAX_MS terminates the draining worker', async () => {
            vi.stubEnv('NIGHTGATE_WORKER_DRAIN_MAX_MS', '20');
            fakeWorkers.respond = () => ({ ok: true, result: { evicted: false } });
            const w1 = await startWithResponder(() => undefined);
            w1.emit('message', { kind: 'rotating', generations: 32, inflight: 1 }); // announces, never exits
            await expect(walletEvict('s1')).resolves.toEqual({ evicted: false });
            expect(w1.terminated).toBe(true);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/drain exceeded 20ms/));
        });

        it('a drain past the limit ends the worker also when no call waits for it', async () => {
            vi.stubEnv('NIGHTGATE_WORKER_DRAIN_MAX_MS', '20');
            const w1 = await startWithResponder(() => undefined);
            w1.emit('message', { kind: 'rotating', generations: 32, inflight: 1 }); // announces, never exits
            await vi.waitUntil(() => w1.terminated);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/drain exceeded 20ms/));
            expect(getWalletWorkerStatus().rotationCount).toBe(1);
        });

        it('a worker that exits within the drain limit is left alone', async () => {
            vi.stubEnv('NIGHTGATE_WORKER_DRAIN_MAX_MS', '20');
            const w1 = await startWithResponder(() => undefined);
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            try {
                w1.emit('message', { kind: 'rotating', generations: 32, inflight: 1 });
                w1.emit('exit', 0);
                await vi.advanceTimersByTimeAsync(1_000);
            } finally {
                vi.useRealTimers();
            }
            expect(w1.terminated).toBe(false);
            expect(warnSpy).not.toHaveBeenCalledWith(expect.stringMatching(/drain exceeded/));
        });

        it('a late exit event of a stopped worker does not orphan its replacement', async () => {
            const w1 = await startWithResponder(() => undefined);
            w1.terminate = async () => { w1.terminated = true; }; // exit event arrives LATER
            await stopWalletWorker(10);
            await startWalletWorker();
            const w2 = fakeWorkers.latest()!;
            expect(w2).not.toBe(w1);
            w2.respond = () => ({ ok: true, result: { evicted: true } });
            w1.emit('exit', 0); // the stopped worker's exit lands after the replacement started
            await expect(walletEvict('s1')).resolves.toEqual({ evicted: true });
            expect(fakeWorkers.latest()).toBe(w2); // no third worker was spawned
            expect(getWalletWorkerStatus().exitCount ?? 0).toBe(0); // a stop is not a crash
        });
    });

    describe('rpc helper', () => {
        it('resolves with msg.result on a successful reply', async () => {
            await startWithResponder(() => ({ ok: true, result: { evicted: false } }));
            await expect(walletEvict('s1')).resolves.toEqual({ evicted: false });
        });

        it('rejects with the named Error from a structured failure payload', async () => {
            await startWithResponder(() => ({ ok: false, error: { name: 'TxFailedError', message: 'reverted' } }));
            await expect(walletEvict('s1')).rejects.toMatchObject({ name: 'TxFailedError', message: 'reverted' });
        });

        it('falls back to "worker rpc failed" for an unrecognised payload shape', async () => {
            await startWithResponder(() => ({ ok: false }));
            await expect(walletEvict('s1')).rejects.toThrow('worker rpc failed');
        });

        it('rebuilds a WorkerSubmitError from a classified failure payload (code and friends as data)', async () => {
            await startWithResponder(() => ({ ok: false, error: {
                name: 'Error', message: 'Transaction submission error <- 1010: Custom error: 196',
                code: 'dust-race', ledgerCode: '1010/196', causes: ['1010: Custom error: 196']
            } }));
            const err: any = await walletEvict('s1').then(() => null, e => e);
            expect(err).toBeInstanceOf(WorkerSubmitError);
            expect(err).toMatchObject({ name: 'Error', code: 'dust-race', ledgerCode: '1010/196', causes: ['1010: Custom error: 196'] });
            expect(err.message).toMatch(/Custom error: 196/);
        });

        it('settles at once and drops its entry when the message cannot be posted', async () => {
            const w = await startWithResponder(() => undefined);
            w.postMessage = () => { throw new Error('could not be cloned'); };
            await expect(walletEvict('s1')).rejects.toThrow('could not be cloned');
            await new Promise(r => setImmediate(r));
            expect(getWalletWorkerStatus().inFlightRpcs).toBe(0);
        });

        it('a timed-out call tells the worker to cancel', async () => {
            let workerPort: any;
            const cancels: any[] = [];
            await startWithResponder((msg: any) => {
                workerPort = msg.port;
                workerPort.on('message', (m: any) => { if (m?.kind === 'cancel') cancels.push(m); });
                return undefined; // never answers
            });
            await expect(walletGetBalance({ sessionId: 's1', rpcTimeoutMs: 30 }))
                .rejects.toThrow(/timed out after 30ms/);
            await vi.waitUntil(() => cancels.length > 0);
            expect(cancels).toEqual([{ kind: 'cancel' }]);
            workerPort?.close();
        });

        it('rebuilds our coded error with code, status and retryable', async () => {
            await startWithResponder(() => ({ ok: false, error: {
                name: 'NightgateError', message: 'wallet not synced to tip after 1000ms <- inner',
                nightgate: { name: 'NightgateError', code: 'WALLET_NOT_SYNCED', status: 503, retryable: true, message: 'wallet not synced to tip after 1000ms' }
            } }));
            const err: any = await walletEvict('s1').then(() => null, e => e);
            expect(isNightgateError(err)).toBe(true);
            // The error keeps its own text. The text with the causes of the worker side travels as its cause.
            expect(err).toMatchObject({ code: 'WALLET_NOT_SYNCED', status: 503, retryable: true, message: 'wallet not synced to tip after 1000ms' });
            expect((err as Error).cause).toMatchObject({ message: 'wallet not synced to tip after 1000ms <- inner' });
        });

        it('a classified failure keeps its coded error as cause', async () => {
            await startWithResponder(() => ({ ok: false, error: {
                name: 'NightgateError', message: 'm', code: 'transport', ledgerCode: 'wallet-not-synced',
                nightgate: { name: 'NightgateError', code: 'WALLET_NOT_SYNCED', status: 503, retryable: true, message: 'm' }
            } }));
            const err: any = await walletEvict('s1').then(() => null, e => e);
            expect(err).toBeInstanceOf(WorkerSubmitError);
            expect(findNightgateError(err)?.code).toBe('WALLET_NOT_SYNCED');
        });

        it('an unknown code is not a classification: plain Error', async () => {
            await startWithResponder(() => ({ ok: false, error: { name: 'X', message: 'm', code: 'made-up' } }));
            const err: any = await walletEvict('s1').then(() => null, e => e);
            expect(err).not.toBeInstanceOf(WorkerSubmitError);
            expect(err).toMatchObject({ name: 'X', message: 'm' });
        });
    });

    describe('typed RPC wrappers', () => {
        const captured: any[] = [];
        beforeEach(() => {
            captured.length = 0;
        });

        function captureResponder(result: unknown) {
            return (msg: any) => {
                captured.push(msg);
                return { ok: true, result };
            };
        }

        it('walletInit forwards args under method="init"', async () => {
            await startWithResponder(captureResponder({ facadeReady: true, alreadyExisted: false }));
            await walletInit({
                sessionId: 's1',
                seedHex: 'abc',
                networkId: 'preprod',
                indexerHttpUrl: 'http://i',
                indexerWsUrl: 'ws://i',
                proofServerUrl: 'http://p',
                relayUrl: 'wss://r'
            });
            expect(captured[0].method).toBe('init');
            expect(captured[0].args.sessionId).toBe('s1');
        });

        it.each([
            ['evict',          () => walletEvict('s1'),                                                'evict'],
            ['getBalance',     () => walletGetBalance({ sessionId: 's1' }),                            'getBalance'],
            ['transferToken',  () => walletTransferToken({ sessionId: 's1', receiverAddress: 'r', amount: '1' }), 'transferToken'],
            ['estimateTransferFee', () => walletEstimateTransferFee({ sessionId: 's1', receiverAddress: 'r', amount: '1' }), 'estimateTransferFee'],
            ['registerDust',   () => walletRegisterDustGeneration({ sessionId: 's1' }),                'registerDustGeneration'],
            ['deregisterDust', () => walletDeregisterDustGeneration({ sessionId: 's1' }),              'deregisterDustGeneration'],
            ['waitForSyncedState', () => walletWaitForSyncedState('s1'),                               'waitForSyncedState']
        ])('%s wrapper routes to the matching RPC method', async (_label, invoke, expectedMethod) => {
            await startWithResponder(captureResponder({}));
            await invoke();
            expect(captured[0].method).toBe(expectedMethod);
        });

        it('the bound wrappers forward onSubmitIntent: the intent is persisted, then acked, then the reply arrives', async () => {
            const acks: any[] = [];
            await startWithResponder((msg) => {
                // worker: announce first, reply only after the ack
                msg.port.on('message', (m: any) => { if (m?.kind === 'submit-intent-ack') { acks.push(m); msg.port.postMessage({ ok: true, result: { txHash: 'h1', onChainStatus: 'ok' } }); } });
                msg.port.postMessage({ kind: 'submit-intent', txId: 'id-h1', txHash: 'h1', contractAddress: 'c', circuits: ['increment'], ttl: '2026-09-10T06:31:34.000Z' });
                return undefined;
            });
            const persisted: any[] = [];
            const result = await walletSubmitContractCall(CALL_ARGS, async (intent) => { persisted.push(intent); });
            expect(result).toEqual({ txHash: 'h1', onChainStatus: 'ok' });
            // the ttl rides along: the confirmer's deadline for a broadcast that never lands
            expect(persisted).toEqual([expect.objectContaining({ txId: 'id-h1', txHash: 'h1', contractAddress: 'c', circuits: ['increment'], ttl: '2026-09-10T06:31:34.000Z' })]);
            expect(acks).toEqual([{ kind: 'submit-intent-ack', txId: 'id-h1', ok: true }]);
        });

        it('every field the worker announces reaches the hook', async () => {
            const announced: SubmitIntent = {
                txId: 'id-all', txHash: 'h-all', contractAddress: 'c', circuits: ['<maintenance>'], note: 'n', sponsorAccountId: 'sp',
                deployed: ['d1'], maintained: ['m1'], ttl: '2026-11-24T23:00:00.000Z',
                segments: [{ segment: 1, calls: ['<maintenance>'] }], minted: ['t1'], nullifiers: ['nf1'],
                unshielded: [{ type: 'u1', amount: '5', to: 'c' }], transfer: { tokenType: 'u1', amount: '5', to: 'addr' }
            };
            await startWithResponder((msg) => {
                msg.port.on('message', (m: any) => { if (m?.kind === 'submit-intent-ack') msg.port.postMessage({ ok: true, result: { txHash: 'h-all' } }); });
                msg.port.postMessage({ kind: 'submit-intent', ...announced });
                return undefined;
            });
            const persisted: SubmitIntent[] = [];
            await walletSubmitContractCall(CALL_ARGS, async (intent) => { persisted.push(intent); });
            expect(persisted).toEqual([announced]);
        });

        it('a worker answer that arrives while the intent is still being persisted settles after the hook, and no ack follows', async () => {
            const acks: any[] = [];
            await startWithResponder((msg) => {
                msg.port.on('message', (m: any) => { if (m?.kind === 'submit-intent-ack') acks.push(m); });
                msg.port.on('close', () => acks.push('closed'));
                msg.port.postMessage({ kind: 'submit-intent', txId: 'id-h-late', txHash: 'h-late', contractAddress: 'c', circuits: ['attest'] });
                // The worker gave up waiting for the ack and answers without broadcasting.
                msg.port.postMessage({ ok: false, error: {
                    name: 'Error', message: 'submit-intent was not acknowledged by the main thread within 120000ms; not broadcasting',
                    code: 'pre-mempool-reject', ledgerCode: 'intent-timeout'
                } });
                return undefined;
            });
            const events: string[] = [];
            // A port hands over all queued messages before an immediate runs, so the answer is in when the hook ends.
            const err: any = await walletSubmitContractCall(CALL_ARGS, async () => {
                await new Promise((r) => setImmediate(r));
                events.push('committed');
            }).then(() => null, (e) => { events.push('rejected'); return e; });
            expect(events).toEqual(['committed', 'rejected']);
            expect(err).toBeInstanceOf(WorkerSubmitError);
            expect(err).toMatchObject({ code: 'pre-mempool-reject', ledgerCode: 'intent-timeout' });
            // A port delivers its messages before its close, so an ack would come before 'closed'.
            await vi.waitUntil(() => acks.length > 0);
            expect(acks).toEqual(['closed']);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/h-late.*not acknowledged/));
        });

        it('a worker exit while the intent is being persisted rejects the call only after the hook settled', async () => {
            const w = await startWithResponder((msg) => {
                msg.port.postMessage({ kind: 'submit-intent', txId: 'id-h-exit', txHash: 'h-exit', contractAddress: 'c', circuits: ['attest'] });
                return undefined;
            });
            const events: string[] = [];
            // Immediates run in order, so the exit lands while the hook still waits.
            await walletSubmitContractCall(CALL_ARGS, async () => {
                setImmediate(() => w.emit('exit', 1));
                await new Promise((r) => setImmediate(r));
                events.push('committed');
            }).then(() => null, () => { events.push('rejected'); });
            expect(events).toEqual(['committed', 'rejected']);
        });

        it('a hook that never settles holds the answer at most NIGHTGATE_SUBMIT_INTENT_ACK_TIMEOUT_MS', async () => {
            vi.stubEnv('NIGHTGATE_SUBMIT_INTENT_ACK_TIMEOUT_MS', '1000');
            await startWithResponder((msg) => {
                msg.port.postMessage({ kind: 'submit-intent', txId: 'id-h-stuck', txHash: 'h-stuck', contractAddress: 'c', circuits: ['attest'] });
                setImmediate(() => msg.port.postMessage({ ok: false, error: { name: 'Error', message: 'not broadcasting' } }));
                return undefined;
            });
            const started = Date.now();
            const err: any = await walletSubmitContractCall(CALL_ARGS, () => new Promise<void>(() => undefined)).then(() => null, (e) => e);
            const elapsed = Date.now() - started;
            expect(err?.message).toBe('not broadcasting');
            expect(elapsed).toBeGreaterThanOrEqual(900);
            expect(elapsed).toBeLessThan(3000);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/1 submit-intent hook\(s\) still pending after 1000ms/));
        });

        it('walletDeployContract / walletSubmitContractCall route to their RPC methods', async () => {
            await startWithResponder(captureResponder({ txHash: 'tx', contractAddress: 'addr', onChainStatus: 'ok' }));
            await walletDeployContract({
                sessionId: 's1',
                proxyId: 'p',
                contractName: 'counter',
                registration: { artifactPath: '/a', artifactDigest: 'ab'.repeat(32), privateStateId: 'p', zkConfigPath: '/zk' },
                indexerHttpUrl: '', indexerWsUrl: '', proofServerUrl: '',
                networkId: 'preprod',
                initialPrivateState: {}
            });
            expect(captured[0].method).toBe('deployContract');

            captured.length = 0;
            await startWithResponder(captureResponder({ txHash: 'tx', onChainStatus: 'ok' }));
            await walletSubmitContractCall(CALL_ARGS);
            expect(captured[0].method).toBe('submitContractCall');
        });
    });

    describe('push-event dispatch', () => {
        it('forwards state-save events to the registered sink and acks on success', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            const sink = vi.fn().mockResolvedValue(undefined);
            setStateSaveSink(sink);
            const pmSpy = vi.spyOn(w, 'postMessage');

            w.emit('message', { kind: 'state-save', sessionId: 's1', sdkVersion: 'v', seq: 7, blobs: {} });
            // The sink runs on a microtask (its result gates the ack).
            await new Promise(r => setImmediate(r));
            expect(sink).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', seq: 7 }));
            expect(pmSpy).toHaveBeenCalledWith({ kind: 'state-save-ack', sessionId: 's1', seq: 7 });
        });

        it('does NOT ack a state-save whose sink rejects', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            const sink = vi.fn().mockRejectedValue(new Error('persist down'));
            setStateSaveSink(sink);
            const pmSpy = vi.spyOn(w, 'postMessage');

            w.emit('message', { kind: 'state-save', sessionId: 's2', sdkVersion: 'v', seq: 8, blobs: {} });
            await new Promise(r => setImmediate(r));
            expect(sink).toHaveBeenCalled();
            expect(pmSpy).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'state-save-ack', seq: 8 }));
        });

        it('serializes state-save persists in arrival order (dust-restore push relies on last-sent-wins)', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            const order: string[] = [];
            let releaseFirst!: () => void;
            const sink = vi.fn(async (ev: any) => {
                order.push(`start:${ev.seq}`);
                if (ev.seq === 10) await new Promise<void>(res => { releaseFirst = res; });
                order.push(`done:${ev.seq}`);
            });
            setStateSaveSink(sink);
            const pmSpy = vi.spyOn(w, 'postMessage');

            // Two saves in flight: the first (poisoned) hangs in the DB layer
            // while the second (the restore's clean snapshot) arrives.
            w.emit('message', { kind: 'state-save', sessionId: 's3', sdkVersion: 'v', seq: 10, blobs: { dust: 'POISON' } });
            w.emit('message', { kind: 'state-save', sessionId: 's3', sdkVersion: 'v', seq: 11, blobs: { dust: 'CLEAN' } });
            await new Promise(r => setImmediate(r));

            // The second persist must NOT start (and must not be acked) while
            // the first is still in flight, or it could commit before it.
            expect(order).toEqual(['start:10']);
            expect(pmSpy).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'state-save-ack', seq: 11 }));

            releaseFirst();
            await new Promise(r => setImmediate(r));
            expect(order).toEqual(['start:10', 'done:10', 'start:11', 'done:11']);
            expect(pmSpy).toHaveBeenCalledWith({ kind: 'state-save-ack', sessionId: 's3', seq: 10 });
            expect(pmSpy).toHaveBeenCalledWith({ kind: 'state-save-ack', sessionId: 's3', seq: 11 });
        });

        it('caches pushed sync-progress snapshots for synchronous reads', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            const snapshot = {
                sessionId: 'acct-1', appliedIndex: '1200', streamTip: '1500',
                behindEvents: '300', eventsPerSecond: 12.5, etaSeconds: 24,
                blockHeight: '1951462', isConnected: true, indexerFresh: true,
                caughtUp: false, elapsedMs: 45_000, label: 'prewarm',
                updatedAt: '2026-08-04T09:00:00.000Z'
            };

            expect(walletGetSyncProgress('acct-1')).toBeNull();
            w.emit('message', { kind: 'sync-progress', sessionId: 'acct-1', snapshot });
            // No await: the whole point is that a saturated worker is not asked.
            expect(walletGetSyncProgress('acct-1')).toEqual(snapshot);

            w.emit('message', {
                kind: 'sync-progress', sessionId: 'acct-1',
                snapshot: { ...snapshot, appliedIndex: '1490', behindEvents: '10' }
            });
            expect(walletGetSyncProgress('acct-1')!.appliedIndex).toBe('1490');
        });

        it('keeps the last dust figures through a push that carries none', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            const dust = { balance: '5000', availableNotes: 4, pendingNotes: 0, restoreCount: 0, registeredNightUtxos: 3, totalNightUtxos: 3, at: '2026-09-26T09:00:00.000Z' };
            w.emit('message', { kind: 'sync-progress', sessionId: 'acct-4', snapshot: { sessionId: 'acct-4', appliedIndex: '9', caughtUp: true, dust } });
            w.emit('message', { kind: 'sync-progress', sessionId: 'acct-4', snapshot: { sessionId: 'acct-4', appliedIndex: '12', caughtUp: false } });
            expect(walletGetSyncProgress('acct-4')).toMatchObject({ appliedIndex: '12', dust });

            const newer = { ...dust, availableNotes: 2, at: '2026-09-26T09:05:00.000Z' };
            w.emit('message', { kind: 'sync-progress', sessionId: 'acct-4', snapshot: { sessionId: 'acct-4', appliedIndex: '13', caughtUp: true, dust: newer } });
            expect(walletGetSyncProgress('acct-4')!.dust).toEqual(newer);
        });

        it('drops the cached snapshot when the facade is evicted', async () => {
            const w = await startWithResponder(() => ({ ok: true, result: { evicted: true } }));
            w.emit('message', {
                kind: 'sync-progress', sessionId: 'acct-2',
                snapshot: { sessionId: 'acct-2', appliedIndex: '5', caughtUp: true }
            });
            expect(walletGetSyncProgress('acct-2')).not.toBeNull();

            await walletEvict('acct-2');
            expect(walletGetSyncProgress('acct-2')).toBeNull();
        });

        it('clears every snapshot when the worker exits', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            w.emit('message', {
                kind: 'sync-progress', sessionId: 'acct-3',
                snapshot: { sessionId: 'acct-3', appliedIndex: '9', caughtUp: false }
            });
            expect(walletGetSyncProgress('acct-3')).not.toBeNull();

            w.emit('exit', 1);
            expect(walletGetSyncProgress('acct-3')).toBeNull();
        });

        it('relays "log" messages through the nightgate:worker CAP channel by level', async () => {
            await startWalletWorker();
            const w = fakeWorkers.latest()!;
            const infoSpy = vi.spyOn(cds.log('nightgate:worker'), 'info').mockImplementation(() => {});
            const wSpy = vi.spyOn(cds.log('nightgate:worker'), 'warn').mockImplementation(() => {});

            w.emit('message', { kind: 'log', level: 'info', message: 'hello' });
            w.emit('message', { kind: 'log', level: 'warn', message: 'careful' });

            expect(infoSpy).toHaveBeenCalledWith('hello');
            expect(wSpy).toHaveBeenCalledWith('careful');
            infoSpy.mockRestore();
            wSpy.mockRestore();
        });

        describe('private-state-rpc dispatch', () => {
            const contractView = {
                set: vi.fn(async (k: string, v: any) => ({ k, v })),
                get: vi.fn(async (k: string) => ({ k })),
                remove: vi.fn(async () => undefined),
                clear: vi.fn(async () => undefined)
            };
            const fakeProvider: any = {
                forContract: vi.fn(() => contractView),
                clearAll: vi.fn(async () => undefined),
                setSigningKey: vi.fn(async () => undefined),
                getSigningKey: vi.fn(async () => 'key'),
                removeSigningKey: vi.fn(async () => undefined),
                clearSigningKeys: vi.fn(async () => undefined)
            };

            beforeEach(async () => {
                for (const fn of [...Object.values(fakeProvider), ...Object.values(contractView)] as Mock[]) fn.mockClear?.();
                registerPrivateStateProvider('proxy-1', fakeProvider);
                await startWalletWorker();
            });

            afterEach(() => {
                unregisterPrivateStateProvider('proxy-1');
                while (trackedPorts.length) {
                    try { trackedPorts.pop()?.close?.(); } catch { /* already closed */ }
                }
            });

            // An open MessagePort keeps Node's event loop running, so afterEach closes every port made here.
            const trackedPorts: any[] = [];

            // worker_threads is mocked above; the RPC plumbing needs the REAL
            // MessageChannel, fetched once via importActual (async, so cached
            // here instead of inside the sync emitRpc helper).
            let RealMessageChannel: any;
            beforeAll(async () => {
                ({ MessageChannel: RealMessageChannel } =
                    await vi.importActual<any>('node:worker_threads'));
            });

            function emitRpc(method: string, args: unknown[], opts: { proxyId?: string } = {}) {
                const { port1, port2 } = new RealMessageChannel();
                trackedPorts.push(port2);
                const proxyId = opts.proxyId ?? 'proxy-1';
                fakeWorkers.latest()!.emit('message', {
                    kind: 'private-state-rpc',
                    proxyId,
                    method,
                    args,
                    port: port1
                });
                return { port2 };
            }

            it('replies with the provider result for known methods', async () => {
                const { port2 } = emitRpc('set', ['addr-aaaa', 'k', 'v']);
                const reply: any = await new Promise(resolve => port2.once('message', resolve));
                expect(reply.ok).toBe(true);
                expect(reply.result).toEqual({ k: 'k', v: 'v' });
                expect(fakeProvider.forContract).toHaveBeenCalledWith('addr-aaaa');
                expect(contractView.set).toHaveBeenCalledWith('k', 'v');
            });

            it('replies with PrivateStateProxyMissing for an unknown proxyId', async () => {
                const { port2 } = emitRpc('get', ['addr', 'k'], { proxyId: 'no-such-proxy' });
                const reply: any = await new Promise(resolve => port2.once('message', resolve));
                expect(reply.ok).toBe(false);
                expect(reply.error.name).toBe('PrivateStateProxyMissing');
            });

            it('replies with the error name + message when the provider throws', async () => {
                contractView.get.mockRejectedValueOnce(Object.assign(new Error('not found'), { name: 'NotFound' }));
                const { port2 } = emitRpc('get', ['addr', 'k']);
                const reply: any = await new Promise(resolve => port2.once('message', resolve));
                expect(reply.ok).toBe(false);
                expect(reply.error).toEqual({ name: 'NotFound', message: 'not found', causes: [] });
            });

            it('a coded error of the provider keeps its code on the way to the worker', async () => {
                contractView.get.mockRejectedValueOnce(new NightgateError('ACCOUNT_KEY_UNAVAILABLE', 'the account key could not be read'));
                const { port2 } = emitRpc('get', ['addr', 'k']);
                const reply: any = await new Promise(resolve => port2.once('message', resolve));
                expect(reply.ok).toBe(false);
                expect(reply.error.nightgate).toMatchObject({ code: 'ACCOUNT_KEY_UNAVAILABLE', status: 503, retryable: true });
            });

            it('replies with an Unsupported error for an unknown method', async () => {
                const { port2 } = emitRpc('nope', []);
                const reply: any = await new Promise(resolve => port2.once('message', resolve));
                expect(reply.ok).toBe(false);
                expect(reply.error.message).toMatch(/Unsupported private-state RPC method/);
            });

            it('warns when a message arrives without a port', () => {
                fakeWorkers.latest()!.emit('message', {
                    kind: 'private-state-rpc',
                    proxyId: 'proxy-1',
                    method: 'get',
                    args: ['k']
                });
                expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('missing port for method=get'));
            });
        });
    });
});

describe('workerResourceLimits (young generation of the wallet worker)', () => {
    it('defaults to 128 MB, honours the env var within 16..2048, 0 disables, garbage falls back', async () => {
        const { workerResourceLimits } = await import('../../srv/midnight/wallet-worker-client.js');
        expect(workerResourceLimits({})).toEqual({ maxYoungGenerationSizeMb: 128 });
        expect(workerResourceLimits({ NIGHTGATE_WORKER_YOUNG_GEN_MB: '256' })).toEqual({ maxYoungGenerationSizeMb: 256 });
        expect(workerResourceLimits({ NIGHTGATE_WORKER_YOUNG_GEN_MB: '4' })).toEqual({ maxYoungGenerationSizeMb: 16 });
        expect(workerResourceLimits({ NIGHTGATE_WORKER_YOUNG_GEN_MB: '99999' })).toEqual({ maxYoungGenerationSizeMb: 2048 });
        expect(workerResourceLimits({ NIGHTGATE_WORKER_YOUNG_GEN_MB: '0' })).toBeUndefined();
        expect(workerResourceLimits({ NIGHTGATE_WORKER_YOUNG_GEN_MB: 'abc' })).toEqual({ maxYoungGenerationSizeMb: 128 });
    });
});
