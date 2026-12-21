// Constants and types for messages between the main thread and the wallet worker.
// Type imports only, so the main thread never loads the worker's SDK.
import type { ContractCircuitRules } from '../submission/sponsor-policy';
import type { WorkerRpcErrorPayload } from './worker-rpc/dispatch';

/** The sponsor rules a sponsor call carries into the worker. */
export interface SponsorPolicyArgs {
    allowedContracts?: string[];
    allowedCircuits?: string[];
    /** Replaces `allowedCircuits` for calls on the listed contracts. */
    contractCircuits?: ContractCircuitRules;
    /** Both the server rules and the grant allow a contract deploy in this tx. */
    allowDeploy?: boolean;
    /** Contracts deployed under this grant. Calls on them skip `allowedCircuits`. */
    ownContracts?: string[];
    /** Both the server rules and the grant allow one maintenance update in this tx. */
    allowMaintenance?: boolean;
    /** The contracts such an update may change. Unset means any. */
    maintainableContracts?: string[];
    /** Shielded token types whose zswap offers the sponsor pays for. Unset means none. */
    allowedTokenTypes?: string[];
    /** Also pay for the offer of a token that a call in this tx mints. */
    allowContractMints?: boolean;
    /** Both the server rules and the grant let the calls move unshielded tokens: the caller's own in, the contract's payouts out. */
    allowUnshieldedOffers?: boolean;
    /** Unshielded token types besides NIGHT such an offer may move. */
    allowedUnshieldedTokenTypes?: string[];
}

/** Methods that hold the session's submit lock. Each but `buildSponsorableTx` sends a tx and reports its id to the main thread first. */
export const SUBMIT_METHODS: ReadonlySet<string> = new Set([
    'deployContract', 'submitContractCall', 'submitContractCallBatch',
    'registerDustGeneration', 'deregisterDustGeneration',
    'transferToken', 'buildSponsorableTx', 'sponsorFinalizedTx'
]);

/** Methods that build or send a tx. A worker restart waits for these calls, and the client never repeats them. */
export function isSubmittingMethod(method: string): boolean {
    return SUBMIT_METHODS.has(method) || method === 'sponsorUnboundTx';
}

/** The worker accepts no new calls because it is about to restart. The client retries on the new worker. */
export const WORKER_ROTATING = 'WORKER_ROTATING';
/** The worker was restarted while this call was still running. */
export const WORKER_ROTATED = 'WORKER_ROTATED';

/** Why a submit failed. The main thread decides on this code, never on message text. */
export const SUBMIT_FAILURE_CODES = [
    'pre-mempool-reject', // the node refused the tx and no fee was spent; `ledgerCode` holds the node's code
    'dust-race',          // another tx spent the same dust first; build again and retry
    'transport',          // the connection broke before an answer; the tx may be sent again
    'ambiguous',          // the tx may have landed; never rebuild, look it up by its id
    'landed-not-applied', // the tx is in a block, but the contract call did not apply
    'policy',             // the fee sponsor refused the tx
    'causality',          // the batch calls are in an order the ledger rejects, found before proving
    'gas-budget',         // a batch call runs out of gas on the ledger, found before proving
    'internal'            // anything else
] as const;
export type SubmitFailureCode = typeof SUBMIT_FAILURE_CODES[number];

export function isSubmitFailureCode(value: unknown): value is SubmitFailureCode {
    return typeof value === 'string' && (SUBMIT_FAILURE_CODES as readonly string[]).includes(value);
}

export interface SubmitFailureInfo {
    code: SubmitFailureCode;
    ledgerCode?: string;
    /** For `landed-not-applied`: the block the tx landed in. A chain rollback uses it. */
    blockHeight?: number;
}

/** The wallet worker's error reply. Only a submitting method sets the three fields here. */
export interface RpcErrorPayload extends WorkerRpcErrorPayload {
    code?: SubmitFailureCode;
    ledgerCode?: string;
    blockHeight?: number;
}

/** The worker's submit error, rebuilt on the main thread. */
export class WorkerSubmitError extends Error {
    readonly code: SubmitFailureCode;
    readonly ledgerCode?: string;
    readonly blockHeight?: number;
    readonly causes: string[];
    constructor(payload: RpcErrorPayload & { code: SubmitFailureCode }) {
        super(payload.message);
        this.name = payload.name || 'Error';
        this.code = payload.code;
        this.ledgerCode = payload.ledgerCode;
        this.blockHeight = Number.isInteger(payload.blockHeight) ? payload.blockHeight : undefined;
        this.causes = payload.causes;
    }
}

/** The failure code an error already carries from the worker, or null. */
export function carriedSubmitFailure(err: unknown): SubmitFailureInfo | null {
    // Any thrown value may arrive here, so every field is checked before it is used.
    const e = err as { [K in keyof SubmitFailureInfo]?: unknown } | null | undefined;
    if (!e || typeof e !== 'object' || !isSubmitFailureCode(e.code)) return null;
    return {
        code: e.code,
        ledgerCode: typeof e.ledgerCode === 'string' ? e.ledgerCode : undefined,
        blockHeight: Number.isInteger(e.blockHeight) ? e.blockHeight as number : undefined
    };
}
