// Sends a tx in three timed steps: connect, first status, block. One timeout around the SDK's submit cannot tell if the tx was sent.
// Only a failure while connecting means the tx was surely not sent.
import { log as workerLog } from './context';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTimeout } from '../../utils/timeout';
import type * as NodeClientEffect from '@midnightntwrk/wallet-sdk-node-client/effect';
import type * as Abstractions from '@midnightntwrk/wallet-sdk-abstractions';
import type * as EffectLib from 'effect';

type SubmitPhase = 'connect' | 'request' | 'watch';

interface SubmitTimelineEntry { at: number; event: string; detail?: string }

export type NodeSubmitEvent = {
    tag: 'Submitted' | 'InBlock' | 'Finalized' | string;
    txHash?: string;
    blockHash?: string;
    blockHeight?: string | number | bigint;
};

export type SocketEvent = { kind: 'connected' | 'disconnected' | 'error'; detail?: string };

export interface SubmitNodeAdapter {
    connect(): Promise<void>;
    /** Settles when the node stops sending statuses, on a node error, or when `signal` aborts. */
    send(bytes: Uint8Array, onEvent: (ev: NodeSubmitEvent) => void, signal: AbortSignal): Promise<void>;
    onSocket(cb: (ev: SocketEvent) => void): void;
    close(): Promise<void>;
}

interface PhasedSubmitTimeouts {
    connectMs: number;
    requestMs: number;
    watchMs: number;
    /** Limit for `close()`, so a hanging client cannot block the timeout handling. */
    closeMs: number;
    /** How long a timed-out attempt keeps listening. A late status is only logged. */
    lateGraceMs: number;
}

interface SubmitContext {
    /** The tx id the job stores. Used in log lines. */
    identifier?: string;
    correlation?: string;
}

export interface PhasedSubmitService {
    submitTransaction(tx: { serialize(): Uint8Array }, waitFor: 'InBlock' | 'Finalized', ctx?: SubmitContext): Promise<NodeSubmitEvent>;
    close(): Promise<void>;
}

/** A failed step of a submit. The failure is sorted by this name and `phase`, see `classifySubmitFailure`. */
export class SubmitPhaseError extends Error {
    readonly phase: SubmitPhase;
    readonly identifier: string;
    readonly timeline: readonly SubmitTimelineEntry[];
    readonly elapsedMs: number;
    constructor(phase: SubmitPhase, message: string, info: { identifier: string; timeline: readonly SubmitTimelineEntry[]; elapsedMs: number; cause?: unknown }) {
        super(message, info.cause !== undefined ? { cause: info.cause } : undefined);
        this.name = 'SubmitPhaseError';
        this.phase = phase;
        this.identifier = info.identifier;
        this.timeline = info.timeline;
        this.elapsedMs = info.elapsedMs;
    }
}

/** The step a submit failed in, searched through the nested causes. Null when none is found. */
export function submitPhaseOf(err: unknown): SubmitPhase | null {
    let cur: unknown = err;
    for (let depth = 0; cur && depth < 8; depth++) {
        const e = cur as { name?: unknown; phase?: unknown; cause?: unknown };
        if (e.name === 'SubmitPhaseError' && typeof e.phase === 'string') return e.phase as SubmitPhase;
        cur = e.cause;
    }
    return null;
}

function formatTimeline(entries: readonly SubmitTimelineEntry[], t0: number): string {
    return entries.map((e) => `${e.event}@+${((e.at - t0) / 1000).toFixed(1)}s${e.detail ? `(${e.detail})` : ''}`).join(' ');
}

function describe(err: unknown): string {
    const parts: string[] = [];
    let cur: unknown = err;
    for (let depth = 0; cur && depth < 6; depth++) {
        const e = cur as { message?: unknown; cause?: unknown };
        parts.push(String(e.message ?? cur));
        cur = e.cause;
    }
    return parts.join(' <- ').slice(0, 400);
}

export function createPhasedSubmitService(opts: {
    adapter: () => Promise<SubmitNodeAdapter>;
    timeouts: PhasedSubmitTimeouts;
    log?: (level: 'info' | 'warn' | 'debug', message: string) => void;
}): PhasedSubmitService {
    const log = opts.log ?? workerLog;
    let adapterP: Promise<SubmitNodeAdapter> | null = null;
    let socketLog: SubmitTimelineEntry[] | null = null; // where socket events of the running attempt are recorded
    const getAdapter = (): Promise<SubmitNodeAdapter> => {
        if (!adapterP) {
            adapterP = opts.adapter().then((a) => {
                a.onSocket((ev) => socketLog?.push({ at: Date.now(), event: `socket-${ev.kind}`, detail: ev.detail }));
                return a;
            });
            adapterP.catch(() => { adapterP = null; }); // the next attempt tries again
        }
        return adapterP;
    };

    const submitTransaction = async (tx: { serialize(): Uint8Array }, waitFor: 'InBlock' | 'Finalized', ctx: SubmitContext = {}): Promise<NodeSubmitEvent> => {
        const identifier = ctx.identifier ?? '?';
        const site = ctx.correlation ?? 'submit';
        const key = `${site} ${identifier.slice(0, 16)}`;
        const timeline: SubmitTimelineEntry[] = [];
        const t0 = Date.now();
        const mark = (event: string, detail?: string) => timeline.push({ at: Date.now(), event, detail });
        socketLog = timeline;
        const fail = (phase: SubmitPhase, message: string, cause?: unknown): SubmitPhaseError =>
            new SubmitPhaseError(phase, `${message} [${key}: ${formatTimeline(timeline, t0)}]`, { identifier, timeline, elapsedMs: Date.now() - t0, cause });

        // Creating the client and connecting share one timeout.
        let adapter: SubmitNodeAdapter;
        try {
            adapter = await withTimeout(getAdapter().then(async (a) => { mark('client-ready'); await a.connect(); return a; }), opts.timeouts.connectMs, () => new PhaseTimeout());
            mark('connected');
        } catch (e) {
            const err = e instanceof PhaseTimeout
                ? fail('connect', `submit connect phase: no connection within ${opts.timeouts.connectMs}ms; nothing was sent`)
                : fail('connect', `submit connect phase failed; nothing was sent: ${describe(e)}`, e);
            log('warn', `submit-phases ${key} phase=connect FAILED after ${Date.now() - t0}ms: ${describe(e)}`);
            throw err;
        }

        // The last two steps share one subscription with two timeouts.
        const bytes = tx.serialize();
        const ac = new AbortController();
        let settled = false;
        let endedByStream = false;
        let firstAt = 0;
        let last: NodeSubmitEvent | null = null;
        let resolveFirst!: () => void; let resolveWanted!: (ev: NodeSubmitEvent) => void;
        const first = new Promise<void>((r) => { resolveFirst = r; });
        const wanted = new Promise<NodeSubmitEvent>((r) => { resolveWanted = r; });
        const onEvent = (ev: NodeSubmitEvent) => {
            const detail = ev.tag === 'InBlock' || ev.tag === 'Finalized' ? `block ${ev.blockHeight ?? '?'}` : undefined;
            mark(`status-${ev.tag}`, detail);
            last = ev;
            if (!firstAt) { firstAt = Date.now(); resolveFirst(); }
            if (ev.tag === waitFor) resolveWanted(ev);
            if (settled && !ac.signal.aborted) log('warn', `submit-late ${key}: status ${ev.tag}${detail ? ` (${detail})` : ''} at +${((Date.now() - t0) / 1000).toFixed(1)}s, after the attempt had given up`);
        };
        const lastStatus = (): string => last?.tag ?? 'none';
        mark('request-sent');
        const done = adapter.send(bytes, onEvent, ac.signal);
        const streamFailure = done.then(() => { throw new StreamEnded(); });
        streamFailure.catch(() => undefined); // avoid an unhandled rejection after the attempt ended
        const phaseLine = (phase: SubmitPhase, outcome: string) =>
            `submit-phases ${key} phase=${phase} ${outcome} connect=${timelineDur(timeline, t0, 'connected')} request=${firstAt ? `${firstAt - requestSentAt(timeline, t0)}ms` : 'n/a'} total=${Date.now() - t0}ms statuses=${formatTimeline(timeline.filter((e) => e.event.startsWith('status-') || e.event.startsWith('socket-')), t0) || 'none'}`;
        const keepListening = () => {
            const t = setTimeout(() => ac.abort(), opts.timeouts.lateGraceMs);
            t.unref?.();
            lateWindows.add(t);
            // Not `.finally()`, because its new promise would reject unhandled on a late error.
            const clear = () => { clearTimeout(t); lateWindows.delete(t); };
            done.then(clear, clear);
        };
        try {
            try {
                await withTimeout(Promise.race([first, streamFailure]), opts.timeouts.requestMs, () => new PhaseTimeout());
            } catch (e) {
                if (e instanceof PhaseTimeout) {
                    keepListening();
                    log('warn', phaseLine('request', `FAILED: no status from the node within ${opts.timeouts.requestMs}ms after the send; listening ${opts.timeouts.lateGraceMs}ms more for a late answer`));
                    throw fail('request', `submit request phase: no status from the node within ${opts.timeouts.requestMs}ms after the send; the transaction may or may not have reached the pool`);
                }
                endedByStream = true;
                if (e instanceof StreamEnded) throw fail('request', `submit stream ended without any status`);
                log('warn', phaseLine('request', `FAILED: ${describe(e)}`));
                throw e; // the node's own error, classified later by its text
            }
            try {
                const ev = await withTimeout(Promise.race([wanted, streamFailure]), opts.timeouts.watchMs, () => new PhaseTimeout());
                settled = true;
                if (waitFor === 'InBlock') ac.abort(); // stop listening
                log('info', phaseLine('watch', `OK ${waitFor} after ${Date.now() - firstAt}ms`));
                return ev;
            } catch (e) {
                if (e instanceof PhaseTimeout) {
                    keepListening();
                    log('warn', phaseLine('watch', `FAILED: no ${waitFor} within ${opts.timeouts.watchMs}ms of the first status; listening ${opts.timeouts.lateGraceMs}ms more for a late outcome`));
                    throw fail('watch', `submit watch timed out after ${opts.timeouts.watchMs}ms without a ${waitFor} status (the node acknowledged the request; last status ${lastStatus()})`);
                }
                endedByStream = true;
                if (e instanceof StreamEnded) throw fail('watch', `submit stream ended before ${waitFor} (last status ${lastStatus()})`);
                log('warn', phaseLine('watch', `FAILED: ${describe(e)}`));
                throw e;
            }
        } finally {
            settled = true;
            if (socketLog === timeline) socketLog = null;
            // Log anything the node says after the attempt ended. Our own abort and the end that failed the attempt are not logged.
            if (!endedByStream) void done.then(
                () => { if (!ac.signal.aborted) log('info', `submit-late ${key}: subscription ended after the attempt settled (last status ${lastStatus()})`); },
                (err) => { if (!ac.signal.aborted) log('warn', `submit-late ${key}: node reported after the attempt settled: ${describe(err)}`); }
            );
        }
    };

    // Timed-out attempts still listening. close() waits for them, up to a limit.
    const lateWindows = new Set<NodeJS.Timeout>();

    return {
        submitTransaction,
        async close() {
            const a = adapterP; adapterP = null;
            if (!a) return;
            const deadline = Date.now() + (lateWindows.size ? opts.timeouts.lateGraceMs : 0) + opts.timeouts.closeMs;
            while (lateWindows.size && Date.now() < deadline) await sleep(50);
            try { await withTimeout(a.then((x) => x.close()), opts.timeouts.closeMs, () => new PhaseTimeout()); } catch { /* bounded, best effort */ }
        }
    };
}

class PhaseTimeout extends Error { constructor() { super('phase timeout'); this.name = 'PhaseTimeout'; } }
class StreamEnded extends Error { constructor() { super('stream ended'); this.name = 'StreamEnded'; } }

function requestSentAt(timeline: readonly SubmitTimelineEntry[], t0: number): number {
    return timeline.find((e) => e.event === 'request-sent')?.at ?? t0;
}
function timelineDur(timeline: readonly SubmitTimelineEntry[], t0: number, event: string): string {
    const at = timeline.find((e) => e.event === event)?.at;
    return at ? `${at - t0}ms` : 'n/a';
}

export interface NodeClientSdk {
    PolkadotNodeClient: typeof NodeClientEffect.PolkadotNodeClient;
    SerializedTransaction: typeof Abstractions.SerializedTransaction;
    Effect: typeof EffectLib.Effect; Scope: typeof EffectLib.Scope; Exit: typeof EffectLib.Exit;
    Stream: typeof EffectLib.Stream; Duration: typeof EffectLib.Duration;
}

/** The `message` of an error the socket reports, else the value itself. */
function socketErrorText(arg: unknown): string {
    const message = typeof arg === 'object' && arg !== null && 'message' in arg ? arg.message : undefined;
    return String(message ?? arg).slice(0, 200);
}

export async function createSdkNodeAdapter(relayURL: URL, opts: { connectTimeoutMs: number; sdk: () => Promise<NodeClientSdk> }): Promise<SubmitNodeAdapter> {
    const { PolkadotNodeClient, SerializedTransaction, Effect, Scope, Exit, Stream, Duration } = await opts.sdk();
    const scope = Effect.runSync(Scope.make());
    // By default the SDK reconnects forever. This is the only place to set a limit.
    const client = await Effect.runPromise(
        PolkadotNodeClient.make({ nodeURL: relayURL, reconnectionTimeout: Duration.millis(opts.connectTimeoutMs) })
            .pipe(Effect.provideService(Scope.Scope, scope))
    );
    const listeners: Array<(ev: SocketEvent) => void> = [];
    const api = client.api;
    for (const kind of ['connected', 'disconnected', 'error'] as const) {
        api?.on?.(kind, (arg: unknown) => {
            const ev: SocketEvent = { kind, detail: kind === 'error' ? socketErrorText(arg) : undefined };
            for (const l of listeners) l(ev);
        });
    }
    return {
        connect: () => Effect.runPromise(client.ensureConnection()),
        send: (bytes, onEvent, signal) => Effect.runPromise(
            Stream.runForEach(
                client.sendMidnightTransaction(SerializedTransaction.of(bytes)),
                (ev) => Effect.sync(() => onEvent({ tag: ev._tag, txHash: ev.txHash, blockHash: ev._tag === 'Submitted' ? undefined : ev.blockHash, blockHeight: ev._tag === 'Submitted' ? undefined : ev.blockHeight }))
            ),
            { signal }
        ),
        onSocket: (cb) => { listeners.push(cb); },
        close: () => Effect.runPromise(Scope.close(scope, Exit.void))
    };
}
