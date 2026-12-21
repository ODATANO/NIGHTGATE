import {
    type BatchCallStage,
    type BatchOrderOptions,
    type UnprovenTxCodec,
    parseBatchCallStages,
    unprovenTxCodec,
    withOrderedBatchSegments
} from './batch-segment-order.mjs';
import type { ProofProvider, PublicDataProvider, UnprovenTx } from '@midnightntwrk/midnight-js-types';
import { checkBatchGas } from './batch-gas-preflight.mjs';
import { errorMessage } from './error-message.mjs';

export interface BatchCall {
    circuit: string;
    args: unknown[];
    before?: () => void;
}

/** The most circuit calls one transaction carries. */
export const MAX_BATCH_CALLS = 8;

/** A call as the prepare helpers return it. */
export interface PreparedCall {
    circuitId: string;
    args?: unknown[] | null;
    before?: () => void;
}

/** The calls of a batch in the form `runBatchInScope` takes. */
export function batchCallsOf(calls: readonly PreparedCall[]): BatchCall[] {
    return calls.map(c => ({ circuit: c.circuitId, args: c.args ?? [], ...(typeof c.before === 'function' ? { before: c.before } : {}) }));
}

/** What the SDK reports about a landed transaction. */
export interface LandedTx { txId?: unknown; txHash?: unknown; status?: unknown; blockHeight?: unknown }

// The circuits come from a dynamically imported contract artifact, so the scope API and the
// found contract are used through these shapes. Method syntax lets the SDK's generic
// signatures fit them.
export interface ScopedContracts {
    withContractScopedTransaction?(
        providers: unknown,
        fn: (txCtx: unknown) => Promise<void>,
        options?: { scopeName?: string; additionalCoinEncPublicKeyMappings?: ReadonlyMap<string, string> }
    ): Promise<{ public?: LandedTx } | undefined>;
}
export interface FoundBatchContract {
    callTx?: Partial<Record<string, (txCtx: unknown, ...args: unknown[]) => Promise<unknown>>>;
}
/** The providers a batch reads: the proof provider it wraps, and the state reader and network of the gas check. */
interface BatchProviders {
    proofProvider?: Pick<ProofProvider, 'proveTx'>;
    publicDataProvider?: Partial<Pick<PublicDataProvider, 'queryZSwapAndContractState'>>;
    config?: { networkId?: string };
}

/** The block height a finalized tx landed in, or null when the SDK reported none. */
export function landedHeight(pub: LandedTx | undefined): number | null {
    const reported = pub?.blockHeight;
    if (typeof reported !== 'number' && typeof reported !== 'bigint') return null;
    const h = Number(reported);
    return Number.isSafeInteger(h) && h >= 0 ? h : null;
}

export interface BatchScopeResult {
    /** The identifier the transaction was submitted under. Empty when the SDK reported none. */
    txId: string;
    txHash: string;
    onChainStatus: string;
    /** Indexer block height of the inclusion, when the SDK reported one. */
    blockHeight: number | null;
    circuits: string[];
}

export interface BatchScopeOptions {
    /** Recipient keys for coins a call creates for another wallet. Passed to the SDK's scope. */
    additionalCoinEncPublicKeyMappings?: ReadonlyMap<string, string>;
    /** Gets the contract's private state after the last call, once all calls are built and before anything is proven or sent. */
    onPrivateState?: (nextPrivateState: unknown) => void;
}

/** The private state after the call the scope built last, or undefined before the first call. */
function lastCallPrivateState(txCtx: unknown): unknown {
    const ctx = txCtx as { getLastUnsubmittedCallTxDataToTransact?(): Array<{ private?: { nextPrivateState?: unknown } }> | undefined } | undefined;
    return ctx?.getLastUnsubmittedCallTxDataToTransact?.()?.[0]?.private?.nextPrivateState;
}

/** The segment id of the call the scope built last, or NaN when it has not exactly one. */
export function lastCallSegmentId(txCtx: unknown, codec: UnprovenTxCodec): number {
    try {
        const ctx = txCtx as { getLastUnsubmittedCallTxDataToTransact?(): Array<{ private?: { unprovenTx?: UnprovenTx } }> | undefined } | undefined;
        const handle = ctx?.getLastUnsubmittedCallTxDataToTransact?.()?.[0]?.private?.unprovenTx;
        const intents = handle ? codec.open(handle).intents : undefined;
        const ids = intents && typeof intents.keys === 'function' ? Array.from(intents.keys()) : [];
        return ids.length === 1 ? Number(ids[0]) : NaN;
    } catch {
        return NaN;
    }
}

/** Runs several circuit calls on one contract as one transaction, in call order unless `orderOpts.independentCalls` is set. */
export async function runBatchInScope(
    contracts: ScopedContracts,
    providers: BatchProviders,
    found: FoundBatchContract,
    calls: BatchCall[],
    contractAddress: string,
    orderOpts: BatchOrderOptions = {},
    scopeOpts: BatchScopeOptions = {}
): Promise<BatchScopeResult> {
    if (!Array.isArray(calls) || calls.length === 0) {
        throw new Error('batch: calls must be a non-empty array');
    }
    const scoped = contracts?.withContractScopedTransaction?.bind(contracts);
    if (typeof scoped !== 'function') {
        throw new Error(
            'batch: withContractScopedTransaction not found in ' +
            '@midnightntwrk/midnight-js-contracts; the installed SDK does not support batched call transactions'
        );
    }
    const steps = calls.map((call) => {
        const callTx = found?.callTx?.[call.circuit];
        if (typeof callTx !== 'function') throw new Error(`Circuit '${call.circuit}' not found on contract at ${contractAddress}`);
        return { call, callTx };
    });

    const circuits = calls.map(c => c.circuit);
    // Each call gets a random segment id from the SDK, and the ledger applies calls by
    // ascending id. The wrapper renumbers them into call order before proving.
    const { onPrivateState, ...sdkScopeOpts } = scopeOpts;
    // Filled while the calls are built. The wrapper reads it at proving time.
    const segmentIds: number[] = [];
    const networkId = providers.config?.networkId;
    const reader = providers.publicDataProvider;
    const preflight = networkId && reader && typeof reader.queryZSwapAndContractState === 'function'
        ? (tx: Parameters<typeof checkBatchGas>[0]) => checkBatchGas(tx, reader, networkId, contractAddress, circuits, orderOpts.report)
        : undefined;
    const proofProvider = providers.proofProvider;
    const scopedProviders = proofProvider && typeof proofProvider.proveTx === 'function'
        ? { ...providers, proofProvider: withOrderedBatchSegments(proofProvider, circuits, { ...orderOpts, segmentIds }, preflight) }
        : providers;
    const codec = await unprovenTxCodec();

    const finalized = await scoped(
        scopedProviders,
        async (txCtx: unknown) => {
            for (const { call, callTx } of steps) {
                call.before?.();
                await callTx(txCtx, ...(call.args ?? []));
                segmentIds.push(lastCallSegmentId(txCtx, codec));
            }
            onPrivateState?.(lastCallPrivateState(txCtx));
        },
        { scopeName: `batch:${circuits.join('+')}`, ...sdkScopeOpts }
    );
    const pub = finalized?.public;
    return {
        txId: String(pub?.txId ?? ''),
        txHash: String(pub?.txHash ?? ''),
        onChainStatus: String(pub?.status ?? ''),
        blockHeight: landedHeight(pub),
        circuits
    };
}

/** Puts `code` and `calls` back on a batch failure, because the SDK may rethrow it with only its message. Returns the same value. */
export function tagBatchError(e: unknown): unknown {
    const message = errorMessage(e);
    const tagged = e as { code?: string; calls?: BatchCallStage[] };
    try {
        if (/violates the ledger's causality constraint/.test(message)) {
            tagged.code = 'BATCH_CAUSALITY_VIOLATION';
            if (!Array.isArray(tagged.calls)) tagged.calls = parseBatchCallStages(message);
        } else if (/runs out of gas on the ledger/.test(message)) {
            tagged.code = 'BATCH_GAS_BUDGET_EXCEEDED';
        }
    } catch { /* a frozen error keeps its shape */ }
    return e;
}
