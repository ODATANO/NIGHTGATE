// The SDK numbers each call's segment at random, and the ledger applies calls by ascending number.
// The proof provider is the last point to change the numbers, so the wrapper renumbers them there.
import { errorMessage } from './error-message.mjs';
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import type { ProofProvider, UnprovenTx } from '@midnightntwrk/midnight-js-types';

const utf8 = new TextDecoder();

type AnyIntent = LedgerV9.Intent<LedgerV9.Signaturish, LedgerV9.Proofish, LedgerV9.Bindingish>;
type AnyAction = LedgerV9.ContractAction<LedgerV9.Proofish>;
/** A transaction of any stage, as far as its intents go. */
export type IntentsTx = Pick<LedgerV9.Transaction<LedgerV9.Signaturish, LedgerV9.Proofish, LedgerV9.Bindingish>, 'intents'>;

/** The call of an action. Deploys and maintenance updates have none. */
function callOf(action: AnyAction | undefined): LedgerV9.ContractCall<LedgerV9.Proofish> | undefined {
    return action && 'entryPoint' in action ? action : undefined;
}

/** Opens the unproven transaction handle midnight-js hands to `proveTx`, and seals an edited one again. */
export interface UnprovenTxCodec {
    open(handle: UnprovenTx): LedgerV9.UnprovenTransaction;
    seal(tx: LedgerV9.UnprovenTransaction): UnprovenTx;
}

let codecOverride: UnprovenTxCodec | undefined;
let defaultCodec: Promise<UnprovenTxCodec> | undefined;

/** The codec for ledger 9 handles. Loaded on first use, because both packages are ESM only. */
export function unprovenTxCodec(): Promise<UnprovenTxCodec> {
    if (codecOverride) return Promise.resolve(codecOverride);
    if (!defaultCodec) {
        const loading: Promise<UnprovenTxCodec> = Promise.all([import('@midnightntwrk/ledger-v9'), import('@midnightntwrk/midnight-js-types')]).then(([ledger, types]) => ({
            open: (handle) => handle.deserialize({ v9: ledger.Transaction }),
            seal: (tx) => types.LedgerTransaction.seal('v9', 'Unproven', tx)
        }));
        defaultCodec = loading;
        // A failed load is not kept: in a browser one lost chunk would otherwise break every batch until a reload.
        loading.catch(() => { if (defaultCodec === loading) defaultCodec = undefined; });
    }
    return defaultCodec;
}

// Test only.
export const __unprovenTxCodecForTests = { set: (codec: UnprovenTxCodec | undefined) => { codecOverride = codec; } };

function entryPointName(ep: unknown): string {
    if (typeof ep === 'string') return ep;
    if (ep instanceof Uint8Array) return utf8.decode(ep);
    return String(ep ?? '');
}

// Each call runs in a guaranteed part (`g`), a fallible part (`f`), or both.
// The SDK splits by gas cost, so a circuit can move from `g` to `g+f` as the contract state grows.
function gasOf(transcript: LedgerV9.Transcript<LedgerV9.AlignedValue> | undefined): string {
    const compute = transcript?.gas?.computeTime;
    if (typeof compute !== 'bigint' && typeof compute !== 'number') return '';
    return `:${(Number(compute) / 1e9).toFixed(2)}G`;
}

function transcriptStages(action: AnyAction | undefined): string {
    try {
        const call = callOf(action);
        const g = call?.guaranteedTranscript;
        const f = call?.fallibleTranscript;
        const stages = `${g ? `g${gasOf(g)}` : ''}${g && f ? '+' : ''}${f ? `f${gasOf(f)}` : ''}`;
        return stages || '-';
    } catch {
        return '?';
    }
}

/** Contract calls in apply order. Fee and dust parts without a circuit name are skipped. */
function orderedCalls(tx: IntentsTx): Array<{ name: string; segId: number; guaranteed: boolean; fallible: boolean }> {
    const intents = tx?.intents;
    if (!intents || typeof intents.entries !== 'function') return [];
    const calls: Array<{ name: string; segId: number; guaranteed: boolean; fallible: boolean }> = [];
    for (const [segId, intent] of Array.from(intents.entries())) {
        const call = callOf(intent?.actions?.[0]);
        const name = entryPointName(call?.entryPoint);
        if (!name) continue;
        calls.push({
            name,
            segId,
            guaranteed: Boolean(call?.guaranteedTranscript),
            fallible: Boolean(call?.fallibleTranscript)
        });
    }
    return calls.sort((a, b) => a.segId - b.segId);
}

/** Call names per segment of a batch (two or more calls); undefined for a single call. */
export function callSegments(tx: IntentsTx): Array<{ segment: number; calls: string[] }> | undefined {
    const calls = orderedCalls(tx);
    if (calls.length < 2) return undefined;
    const bySegment = new Map<number, string[]>();
    for (const c of calls) bySegment.set(c.segId, [...(bySegment.get(c.segId) ?? []), c.name]);
    return [...bySegment.entries()].map(([segment, names]) => ({ segment, calls: names }));
}

/** Returns why the ledger would reject the order, or null. A fallible call must not come before a guaranteed one. */
export function findCausalityViolation(tx: IntentsTx): string | null {
    const calls = orderedCalls(tx);
    for (let i = 0; i < calls.length; i++) {
        if (!calls[i].fallible) continue;
        const later = calls.slice(i + 1).find(c => c.guaranteed);
        if (!later) continue;
        return (
            `'${calls[i].name}' (segment ${calls[i].segId}) carries a FALLIBLE transcript while ` +
            `'${later.name}' (segment ${later.segId}) behind it carries a GUARANTEED one. The ledger ` +
            'applies every guaranteed stage before any fallible stage, so the later call would run ' +
            'against state the earlier one has not written yet, and the node rejects the transaction ' +
            'as 1010/188. Which stage a call lands in is decided by its gas cost and therefore MOVES ' +
            'as the contract state grows. Submit the fallible call as its own transaction and batch ' +
            'the rest'
        );
    }
    return null;
}

/** One call of a batch with its apply position and execution stages, for a structured error. */
export interface BatchCallStage {
    name: string;
    segId: number;
    /** `g`, `f` or `g+f`, with gas figures when known. `-` when the SDK shows no parts. */
    stages: string;
}

/** The batch's contract calls in apply order with their stages. Empty when the tx has no intents. */
export function batchCallStages(tx: IntentsTx): BatchCallStage[] {
    return orderedCalls(tx).map(c => ({
        name: c.name,
        segId: c.segId,
        stages: transcriptStages(tx.intents?.get(c.segId)?.actions?.[0])
    }));
}

const STAGES_LABEL = 'Stages in apply order:';

/** Reads the call list back out of a batch order error, e.g. `Stages in apply order: callA=1158[f]`. */
export function parseBatchCallStages(text: string): BatchCallStage[] {
    const at = text.indexOf(STAGES_LABEL);
    if (at < 0) return [];
    const calls: BatchCallStage[] = [];
    // The list ends at the first word of another shape, because the text may repeat the message.
    for (const token of text.slice(at + STAGES_LABEL.length).trim().split(/\s+/)) {
        const hit = /^(\S+?)=(\d+)\[([^\]]*)\]$/.exec(token);
        if (!hit) break;
        calls.push({ name: hit[1], segId: Number(hit[2]), stages: hit[3] });
    }
    return calls;
}

/** The message repeats `calls` because the SDK may pass on only the message. */
export class BatchCausalityError extends Error {
    readonly code = 'BATCH_CAUSALITY_VIOLATION';
    readonly calls: BatchCallStage[];
    constructor(message: string, calls: BatchCallStage[]) {
        super(message);
        this.name = 'BatchCausalityError';
        this.calls = calls;
    }
}

/** `circuit=segId[stages]` for each call, for logging only. */
export function describeBatchSegments(tx: IntentsTx): string {
    try {
        const intents = tx?.intents;
        if (!intents || typeof intents.entries !== 'function') return 'no intents';
        return Array.from(intents.entries())
            .map(([segId, intent]) => {
                const action = intent?.actions?.[0];
                return `${entryPointName(callOf(action)?.entryPoint) || '?'}=${segId}[${transcriptStages(action)}]`;
            })
            .join(' ');
    } catch (e) {
        return `dump failed: ${errorMessage(e)}`;
    }
}

/** What the batch code tells its caller while it orders and checks a batch. `before` and `after` list each call with its segment and stage. */
export type BatchReport =
    | { step: 'ordered'; before: string; after: string; stageGrouped: boolean }
    | { step: 'gas-check'; outcome: 'skipped' | 'other-failure'; detail: string };

export interface BatchOrderOptions {
    // Calls after `orderedPrefix` do not depend on each other, so they may be grouped by stage.
    independentCalls?: boolean;
    // Number of leading calls that keep their position even with `independentCalls`.
    orderedPrefix?: number;
    // The segment id each call got when it was built, in call order.
    // Calls of the same circuit are matched by it, because the merged intents come back in no fixed order.
    segmentIds?: number[];
    // Gets what the batch code would otherwise keep to itself. Without it nothing is reported or written.
    report?: (event: BatchReport) => void;
}

/** The intents in call order, matched by build-time segment id. Null when the ids do not fit the calls. */
function pickBySegmentIds<I extends AnyIntent>(intents: ReadonlyMap<number, I>, circuitsInOrder: string[], segmentIds: number[] | undefined): Array<[number, I | undefined]> | null {
    if (!segmentIds || segmentIds.length !== circuitsInOrder.length) return null;
    const nameOf = (intent: I | undefined) => entryPointName(callOf(intent?.actions?.[0])?.entryPoint);
    const picked: Array<[number, I | undefined] | undefined> = [];
    const claimed = new Set<number>();
    for (let i = 0; i < segmentIds.length; i++) {
        const id = segmentIds[i];
        if (claimed.has(id) || nameOf(intents.get(id)) !== circuitsInOrder[i]) continue;
        claimed.add(id);
        picked[i] = [id, intents.get(id)];
    }
    // On an id collision the SDK moves the later call's segment at merge, so its build-time id is stale.
    // Such a call takes the one unclaimed intent of its circuit; two or more of one circuit are ambiguous.
    for (let i = 0; i < segmentIds.length; i++) {
        if (picked[i]) continue;
        const left = [...intents.entries()].filter(([id, intent]) => !claimed.has(id) && nameOf(intent) === circuitsInOrder[i]);
        const waiting = circuitsInOrder.filter((c, j) => !picked[j] && c === circuitsInOrder[i]).length;
        if (left.length !== 1 || waiting !== 1) return null;
        claimed.add(left[0][0]);
        picked[i] = left[0];
    }
    return picked as Array<[number, I | undefined]>;
}

/** Gives the calls the existing segment ids in call order. Returns false and leaves `tx` unchanged on a mismatch. */
export function orderBatchSegments<I extends AnyIntent>(tx: { intents: Map<number, I> | undefined }, circuitsInOrder: string[], opts: BatchOrderOptions = {}): boolean {
    const intents = tx?.intents;
    if (!intents || typeof intents.entries !== 'function') return false;
    if (circuitsInOrder.length < 2 || intents.size < 2) return false;

    const entries = Array.from(intents.entries());
    const byIds = pickBySegmentIds(intents, circuitsInOrder, opts.segmentIds);
    let picked: Array<[number, I | undefined]> = byIds ?? [];
    if (!byIds) {
        const pools = new Map<string, Array<[number, I]>>();
        for (const [segId, intent] of entries) {
            const name = entryPointName(callOf(intent?.actions?.[0])?.entryPoint);
            const pool = pools.get(name);
            if (pool) pool.push([segId, intent]);
            else pools.set(name, [[segId, intent]]);
        }
        for (const circuit of circuitsInOrder) {
            const pool = pools.get(circuit);
            if (!pool || pool.length === 0) return false;
            picked.push(pool.shift()!);
        }
    }

    if (opts.independentCalls) {
        const prefix = Math.max(0, Math.min(Math.floor(opts.orderedPrefix ?? 0), picked.length));
        const rank = (i: number) => {
            if (i < prefix) return 0;
            return callOf(picked[i][1]?.actions?.[0])?.fallibleTranscript ? 2 : 1;
        };
        picked = picked
            .map((entry, i) => ({ entry, i, rank: rank(i) }))
            .sort((a, b) => a.rank - b.rank || a.i - b.i)
            .map(x => x.entry);
    }

    const pickedIntents = new Set<I | undefined>(picked.map(([, intent]) => intent));
    const pickedIdsAsc = picked.map(([segId]) => segId).sort((a, b) => a - b);

    const next = new Map<number, I>();
    for (const [segId, intent] of entries) {
        if (!pickedIntents.has(intent)) next.set(segId, intent);
    }
    picked.forEach(([, intent], i) => { if (intent !== undefined) next.set(pickedIdsAsc[i], intent); });
    if (next.size !== intents.size) return false;

    tx.intents = next;
    return true;
}

/** The ledger 9 transaction inside the handle the SDK hands to `proveTx`. */
async function ledger9Tx(handle: UnprovenTx): Promise<LedgerV9.UnprovenTransaction> {
    assertLedger9(handle);
    return (await unprovenTxCodec()).open(handle);
}

function assertLedger9(handle: UnprovenTx): void {
    if (handle?.era !== 'v9') throw new Error(`batch segments: expected a ledger 9 transaction, got era ${String(handle?.era)}`);
}

/** Wraps a proof provider so it puts the calls in order and checks the order before proving. */
export function withOrderedBatchSegments<P extends Pick<ProofProvider, 'proveTx'>>(
    proofProvider: P,
    circuitsInOrder: string[],
    opts: BatchOrderOptions = {},
    // Runs on the ordered transaction before proving and throws to stop the build.
    preflight?: (tx: LedgerV9.UnprovenTransaction) => Promise<void>
): P {
    // A prototype copy, so the provider's other members stay reachable unchanged.
    const wrapped: P = Object.create(proofProvider);
    wrapped.proveTx = async (handle, ...rest) => {
        assertLedger9(handle);
        if (circuitsInOrder.length >= 2) {
            const tx = await ledger9Tx(handle);
            const before = describeBatchSegments(tx);
            let ordered: boolean;
            try {
                ordered = orderBatchSegments(tx, circuitsInOrder, opts);
            } catch (err) {
                throw new Error(
                    `batch segment ordering failed for [${circuitsInOrder.join('+')}]: ${errorMessage(err)}; ` +
                    'aborting before proving (nothing submitted) because the deterministic apply order cannot be guaranteed',
                    { cause: err }
                );
            }
            if (!ordered) {
                throw new Error(
                    `batch segment ordering could not match the transaction intents to the call list [${circuitsInOrder.join('+')}]; ` +
                    'aborting before proving (nothing submitted) because the deterministic apply order cannot be guaranteed'
                );
            }
            opts.report?.({ step: 'ordered', before, after: describeBatchSegments(tx), stageGrouped: opts.independentCalls === true });
            const violation = findCausalityViolation(tx);
            if (violation) {
                const calls = batchCallStages(tx);
                throw new BatchCausalityError(
                    `batch [${circuitsInOrder.join('+')}] violates the ledger's causality constraint: ${violation}. ` +
                    'Aborted before proving; nothing was submitted. ' +
                    `${STAGES_LABEL} ${calls.map(c => `${c.name}=${c.segId}[${c.stages}]`).join(' ')}`,
                    calls
                );
            }
            await preflight?.(tx);
            return proofProvider.proveTx((await unprovenTxCodec()).seal(tx), ...rest);
        }
        return proofProvider.proveTx(handle, ...rest);
    };
    return wrapped;
}

