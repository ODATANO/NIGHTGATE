/** srv/midnight/worker/phased-submit.ts through a fake node adapter: every way a broadcast can fail, and what status, error and log say. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Effect, Scope, Exit, Stream, Duration } from 'effect';
import { createPhasedSubmitService, createSdkNodeAdapter, SubmitPhaseError, submitPhaseOf, type SubmitNodeAdapter, type NodeSubmitEvent, type SocketEvent } from '../../srv/midnight/worker/phased-submit';
import { classifySubmitFailure } from '../../srv/midnight/submit-error-classification';
import { isPreInclusionReject, decideSponsorFailure } from '../../srv/submission/sponsor-pool';

vi.mock('../../srv/midnight/worker/context', () => ({ log: vi.fn() }));

type Script = {
    connect?: () => Promise<void>;
    /** Drives the subscription: return a promise that settles when the stream ends. */
    send?: (emit: (ev: NodeSubmitEvent) => void, signal: AbortSignal) => Promise<void>;
};

function fakeAdapter(script: Script) {
    const socket: Array<(ev: SocketEvent) => void> = [];
    const closed = vi.fn(async () => undefined);
    const adapter: SubmitNodeAdapter = {
        connect: script.connect ?? (async () => undefined),
        send: (_bytes, onEvent, signal) => (script.send ?? (async () => undefined))(onEvent, signal),
        onSocket: (cb) => { socket.push(cb); },
        close: closed
    };
    return { adapter, emitSocket: (ev: SocketEvent) => socket.forEach((cb) => cb(ev)), closed };
}

const tx = { serialize: () => new Uint8Array([1, 2, 3]) };
const T = { connectMs: 50, requestMs: 80, watchMs: 120, closeMs: 30, lateGraceMs: 60 };
const never = () => new Promise<void>(() => undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Moves the fake clock on and runs what became due. */
const elapse = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** A stream that stays open until aborted (like the SDK's subscription). */
const untilAbort = (signal: AbortSignal) => new Promise<void>((r) => { if (signal.aborted) r(); else signal.addEventListener('abort', () => r()); });

function service(script: Script, logSink: string[] = []) {
    const f = fakeAdapter(script);
    const svc = createPhasedSubmitService({ adapter: async () => f.adapter, timeouts: T, log: (level, msg) => logSink.push(`${level} ${msg}`) });
    return { svc, ...f, logSink };
}

describe('phased submit', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], fakeNodeBuiltins: true }); });
    afterEach(() => { vi.useRealTimers(); });

    it('happy path: Submitted then InBlock, one phase line with the durations, the stream is released after InBlock', async () => {
        let signal: AbortSignal | undefined;
        const { svc, logSink } = service({
            send: async (emit, s) => {
                signal = s;
                emit({ tag: 'Submitted', txHash: '0xh' });
                await sleep(10);
                emit({ tag: 'InBlock', txHash: '0xh', blockHeight: 42 });
                await untilAbort(s);
            }
        });
        const submitted = svc.submitTransaction(tx, 'InBlock', { identifier: '00abc', correlation: 'unit' });
        await elapse(10);
        expect(await submitted).toMatchObject({ tag: 'InBlock', blockHeight: 42 });
        expect(signal?.aborted).toBe(true); // done watching: unsubscribe + disconnect
        expect(logSink.some((l) => /^info submit-phases unit 00abc phase=watch OK InBlock after 10ms .*total=10ms statuses=status-Submitted@\+0\.0s status-InBlock@\+0\.0s\(block 42\)/.test(l))).toBe(true);
        await elapse(0);
        expect(logSink.filter((l) => /submit-late/.test(l))).toEqual([]); // an abort is not a late result
    });

    it('slow connect: the connect phase times out, NOTHING is sent, the failure is transport/not-sent and pre-inclusion (safe to rebuild)', async () => {
        const send = vi.fn(never);
        const { svc, logSink } = service({ connect: never, send });
        const outcome = svc.submitTransaction(tx, 'InBlock', { identifier: '00slow' }).catch((e) => e);
        await elapse(T.connectMs);
        const err = await outcome;
        expect(err).toBeInstanceOf(SubmitPhaseError);
        expect(err.phase).toBe('connect');
        // It is sorted by name and phase and carries no code of the request table.
        expect([err.name, err.code, err.status]).toEqual(['SubmitPhaseError', undefined, undefined]);
        expect(err.message).toMatch(/nothing was sent/);
        expect(send).not.toHaveBeenCalled();
        expect(classifySubmitFailure(err)).toEqual({ code: 'transport', ledgerCode: 'not-sent' });
        expect(isPreInclusionReject(err)).toBe(true);
        expect(decideSponsorFailure(err)).toMatchObject({ decision: 'fail', preInclusion: true });
        expect(logSink.some((l) => /^warn submit-phases submit 00slow phase=connect FAILED/.test(l))).toBe(true);
    });

    it('a connect that rejects (the SDK gave up) is the same finding, with the cause kept', async () => {
        const { svc } = service({ connect: async () => { throw new Error('Could not connect within specified time range'); } });
        const err = await svc.submitTransaction(tx, 'InBlock').catch((e) => e);
        expect(submitPhaseOf(err)).toBe('connect');
        expect(String((err as Error).cause && ((err as Error).cause as Error).message)).toMatch(/Could not connect/);
    });

    it('no RPC answer: sent, no status within the request budget: ambiguous/no-reply; the subscription stays open for the grace, then is aborted', async () => {
        let signal: AbortSignal | undefined;
        const { svc, logSink } = service({ send: (_emit, s) => { signal = s; return untilAbort(s); } });
        const outcome = svc.submitTransaction(tx, 'InBlock', { identifier: '00noreply' }).catch((e) => e);
        await elapse(T.requestMs);
        const err = await outcome;
        expect(err.phase).toBe('request');
        expect(err.message).toMatch(/no status from the node within 80ms after the send/);
        expect(signal?.aborted).toBe(false); // still listening
        expect(classifySubmitFailure(err)).toEqual({ code: 'ambiguous', ledgerCode: 'no-reply' });
        expect(decideSponsorFailure(err).decision).toBe('ambiguous');
        expect(logSink.some((l) => /phase=request FAILED: no status from the node within 80ms after the send; listening 60ms more/.test(l))).toBe(true);
        await elapse(T.lateGraceMs - 1);
        expect(signal?.aborted).toBe(false);
        await elapse(1);
        expect(signal?.aborted).toBe(true);
    });

    it('socket dropped after the subscription was acknowledged: the stream fails in the watch phase, the timeline carries the socket close and the last status', async () => {
        const f = service({
            send: async (emit) => {
                emit({ tag: 'Submitted', txHash: '0xh' });
                await sleep(5);
                f.emitSocket({ kind: 'disconnected' });
                throw new Error('disconnected from wss://rpc: 1006:: Abnormal Closure');
            }
        });
        const outcome = f.svc.submitTransaction(tx, 'InBlock', { identifier: '00drop' }).catch((e) => e);
        await elapse(5);
        const err = await outcome;
        // the node's own failure keeps its text (classified by it), not a phase error
        expect(err).not.toBeInstanceOf(SubmitPhaseError);
        expect(err.message).toMatch(/Abnormal Closure/);
        expect(classifySubmitFailure(err).code).toBe('transport');
        const line = f.logSink.find((l) => /phase=watch FAILED/.test(l))!;
        expect(line).toMatch(/status-Submitted@/);
        expect(line).toMatch(/socket-disconnected@/);
    });

    it('Ready without InBlock: the watch phase times out naming the last status (ambiguous); a late InBlock is still logged under the identifier', async () => {
        let emitLate!: (ev: NodeSubmitEvent) => void;
        const { svc, logSink } = service({
            send: async (emit, s) => {
                emitLate = emit;
                emit({ tag: 'Submitted', txHash: '0xh' });
                await untilAbort(s);
            }
        });
        const outcome = svc.submitTransaction(tx, 'InBlock', { identifier: '00ready' }).catch((e) => e);
        await elapse(T.watchMs);
        const err = await outcome;
        expect(err.phase).toBe('watch');
        expect(err.message).toMatch(/submit watch timed out after 120ms without a InBlock status \(the node acknowledged the request; last status Submitted\)/);
        expect(classifySubmitFailure(err)).toEqual({ code: 'ambiguous' });
        expect(decideSponsorFailure(err).decision).toBe('ambiguous');
        expect(logSink.some((l) => /phase=watch FAILED: no InBlock within 120ms of the first status; listening 60ms more/.test(l))).toBe(true);
        emitLate({ tag: 'InBlock', txHash: '0xh', blockHeight: 77 });
        expect(logSink.some((l) => /^warn submit-late submit 00ready: status InBlock \(block 77\) at \+\d+\.\ds, after the attempt had given up/.test(l))).toBe(true);
    });

    it('a late reject after the request phase gave up is logged with the identifier, never lost', async () => {
        let fail!: (e: Error) => void;
        const { svc, logSink } = service({ send: () => new Promise<void>((_r, rej) => { fail = rej; }) });
        const outcome = svc.submitTransaction(tx, 'InBlock', { identifier: '00late' }).catch((e) => e);
        await elapse(T.requestMs);
        expect(await outcome).toBeInstanceOf(SubmitPhaseError);
        fail(new Error('1010: Invalid Transaction: Custom error: 104'));
        await elapse(0);
        expect(logSink.some((l) => /^warn submit-late submit 00late: node reported after the attempt settled: 1010: Invalid Transaction: Custom error: 104/.test(l))).toBe(true);
    });

    it('a reject or a stream end that fails the attempt is not logged a second time as a late result', async () => {
        const rejected = service({ send: async () => { throw new Error('1010: Invalid Transaction: Custom error: 139'); } });
        await expect(rejected.svc.submitTransaction(tx, 'InBlock', { identifier: '00rej' })).rejects.toThrow(/Custom error: 139/);
        const ended = service({ send: async (emit) => { emit({ tag: 'Submitted', txHash: '0xh' }); } });
        await expect(ended.svc.submitTransaction(tx, 'InBlock', { identifier: '00end' })).rejects.toThrow(/submit stream ended before InBlock/);
        await elapse(0);
        expect([...rejected.logSink, ...ended.logSink].filter((l) => /submit-late/.test(l))).toEqual([]);
    });

    it('a stream that ends by itself after the attempt (Finalized reached) logs the natural end', async () => {
        const { svc, logSink } = service({
            send: async (emit) => {
                emit({ tag: 'Submitted', txHash: '0xh' });
                emit({ tag: 'InBlock', txHash: '0xh', blockHeight: 1 });
                await sleep(5);
                emit({ tag: 'Finalized', txHash: '0xh', blockHeight: 1 });
            }
        });
        const submitted = svc.submitTransaction(tx, 'Finalized', { identifier: '00fin' });
        await elapse(5);
        expect((await submitted).tag).toBe('Finalized');
        await elapse(0);
        expect(logSink.some((l) => /submit-late submit 00fin: subscription ended after the attempt settled/.test(l))).toBe(true);
    });

    it('close is bounded: a client whose close hangs does not hang the caller; an open late window is waited for first', async () => {
        const f = service({ send: (_e, s) => untilAbort(s) });
        f.closed.mockImplementation(never as any);
        const outcome = f.svc.submitTransaction(tx, 'InBlock').catch(() => undefined);
        await elapse(T.requestMs);
        await outcome; // request-phase timeout: a late window is open
        let closed = false;
        const closing = f.svc.close().then(() => { closed = true; });
        await elapse(T.lateGraceMs - 1);
        expect(f.closed).not.toHaveBeenCalled(); // the listener keeps the socket
        // close checks the late window every 50 ms, then gives the hanging close its own budget
        await elapse(1 + 50 + T.closeMs);
        expect(closed).toBe(true);
        expect(f.closed).toHaveBeenCalled();
        await closing;
    });

    it('a failed adapter creation is retried by the next attempt', async () => {
        let n = 0;
        const good = fakeAdapter({ send: async (emit) => { emit({ tag: 'Submitted' }); emit({ tag: 'InBlock', blockHeight: 2 }); } });
        const svc = createPhasedSubmitService({
            adapter: async () => { if (n++ === 0) throw new Error('ApiPromise.create failed'); return good.adapter; },
            timeouts: T, log: () => undefined
        });
        await expect(svc.submitTransaction(tx, 'InBlock')).rejects.toMatchObject({ phase: 'connect' });
        await expect(svc.submitTransaction(tx, 'InBlock')).resolves.toMatchObject({ tag: 'InBlock' });
    });
});

describe('the node adapter over the SDK client', () => {
    /** The SDK's node client as the adapter uses it: made in a scope, with a socket that reports events. */
    function fakeSdk(statuses: Stream.Stream<unknown, Error> = Stream.fromIterable([
        { _tag: 'Submitted', txHash: '0xh' },
        { _tag: 'InBlock', txHash: '0xh', blockHash: '0xb', blockHeight: 42n }
    ])) {
        const socket = new Map<string, (arg?: unknown) => void>();
        const sent: Uint8Array[] = [];
        const released = vi.fn();
        const client: any = {
            api: { on: (kind: string, cb: (arg?: unknown) => void) => { socket.set(kind, cb); } },
            ensureConnection: vi.fn(() => Effect.void),
            sendMidnightTransaction: (bytes: Uint8Array) => { sent.push(bytes); return statuses; }
        };
        const make = vi.fn((_options: any) => Effect.acquireRelease(Effect.sync(() => client), () => Effect.sync(released)));
        const sdk: any = { PolkadotNodeClient: { make }, SerializedTransaction: { of: (bytes: Uint8Array) => bytes }, Effect, Scope, Exit, Stream, Duration };
        const adapter = () => createSdkNodeAdapter(new URL('ws://relay.test'), { connectTimeoutMs: 1234, sdk: async () => sdk });
        return { adapter, make, client, socket, sent, released };
    }

    it('makes the client with the connect limit, sends the bytes and reports every status of the node', async () => {
        const f = fakeSdk();
        const adapter = await f.adapter();
        const options = f.make.mock.calls[0][0];
        expect(String(options.nodeURL)).toBe('ws://relay.test/');
        expect(Duration.toMillis(options.reconnectionTimeout)).toBe(1234);

        await adapter.connect();
        expect(f.client.ensureConnection).toHaveBeenCalledTimes(1);

        const events: NodeSubmitEvent[] = [];
        await adapter.send(new Uint8Array([1, 2, 3]), (ev) => events.push(ev), new AbortController().signal);
        expect(f.sent).toEqual([new Uint8Array([1, 2, 3])]);
        // The first status names no block yet.
        expect(events).toStrictEqual([
            { tag: 'Submitted', txHash: '0xh', blockHash: undefined, blockHeight: undefined },
            { tag: 'InBlock', txHash: '0xh', blockHash: '0xb', blockHeight: 42n }
        ]);
    });

    it('a failure of the node ends the send with that failure', async () => {
        const adapter = await fakeSdk(Stream.fail(new Error('1010: Invalid Transaction: Custom error: 170'))).adapter();
        await expect(adapter.send(new Uint8Array([1]), () => undefined, new AbortController().signal)).rejects.toThrow(/Custom error: 170/);
    });

    it('passes the events of the socket on, an error with its text', async () => {
        const f = fakeSdk();
        const adapter = await f.adapter();
        const events: SocketEvent[] = [];
        adapter.onSocket((ev) => events.push(ev));
        f.socket.get('connected')!();
        f.socket.get('error')!(new Error('socket hang up'));
        f.socket.get('error')!('x'.repeat(300));
        f.socket.get('disconnected')!();
        expect(events).toStrictEqual([
            { kind: 'connected', detail: undefined },
            { kind: 'error', detail: 'socket hang up' },
            { kind: 'error', detail: 'x'.repeat(200) },
            { kind: 'disconnected', detail: undefined }
        ]);
    });

    it('close releases the client, and a client without a socket object gets no listeners', async () => {
        const f = fakeSdk();
        f.client.api = undefined;
        const adapter = await f.adapter();
        expect(f.socket.size).toBe(0);
        expect(f.released).not.toHaveBeenCalled();
        await adapter.close();
        expect(f.released).toHaveBeenCalledTimes(1);
    });
});
