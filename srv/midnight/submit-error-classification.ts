// Sorts a failed submit into a code from `wallet-worker-protocol.ts`. Later decisions use only the code.

import { classificationHaystack } from '../utils/format-error';
import { INVALID_TX_RE, LOW_PRIORITY_CODE_RE, LOW_PRIORITY_TEXT_RE, NODE_TRANSPORT_RE, NO_REPLY_RE, POOL_DROPPED_RE, ledgerErrorCode, nodeAnswerText } from '../utils/node-rejects';
import { findNightgateError, NightgateError, errorMessage } from '../utils/errors';
import { dustRaceLedgerCode } from '../submission/dust-race';
import { carriedSubmitFailure, type SubmitFailureInfo } from './wallet-worker-protocol';

/** The worker refused to pay fees for a transaction, because of its content or the allow list. */
export class SponsorRefusalError extends NightgateError {
    constructor(message: string) {
        super('SPONSOR_REFUSED', message);
    }
}

const MAX_CHAIN = 8;

/** Fields an error from any layer may carry. Errors cross threads and SDKs, so none is guaranteed. */
type ErrorFields = { name?: unknown; code?: unknown; calls?: unknown; phase?: unknown; blockHeight?: unknown; cause?: unknown } | null | undefined;

/** The error followed by its nested causes, outermost first. Stops at a loop or after a few entries. */
function errorChain(err: unknown): unknown[] {
    const out: unknown[] = [];
    const seen = new Set<unknown>();
    let cur: unknown = err;
    while (cur != null && !seen.has(cur) && out.length < MAX_CHAIN) {
        seen.add(cur);
        out.push(cur);
        cur = typeof cur === 'object' ? (cur as ErrorFields)?.cause : undefined;
    }
    return out;
}

/** Messages of the cause chain below the top error, outermost first. */
export function causeMessages(err: unknown): string[] {
    return errorChain(err).slice(1).map(errorMessage).filter((m) => m.length > 0);
}

function nameOf(e: unknown): string {
    const name = (e as ErrorFields)?.name;
    return typeof name === 'string' ? name : '';
}

/** Maps our own error codes to a submit failure. */
function codedSubmitFailure(err: NightgateError | undefined): SubmitFailureInfo | undefined {
    switch (err?.code) {
        // Nothing was built or sent yet, so another wallet or a later retry may succeed.
        case 'WALLET_NOT_SYNCED': return { code: 'transport', ledgerCode: 'wallet-not-synced' };
        case 'SUBMIT_INTENT_TIMEOUT': return { code: 'pre-mempool-reject', ledgerCode: 'intent-timeout' };
        case 'SUBMIT_INTENT_REJECTED': return { code: 'pre-mempool-reject', ledgerCode: 'intent-rejected' };
        case 'SPONSOR_REFUSED': return { code: 'policy' };
        default: return undefined;
    }
}

/** First match wins. The "no reply" check is last because other errors also say "timed out".
 *  `announced: false` says no tx was announced, so nothing was sent and a missing reply is a failure to retry. */
export function classifySubmitFailure(err: unknown, sent: { announced?: boolean } = {}): SubmitFailureInfo {
    const carried = carriedSubmitFailure(err);
    if (carried) return carried;

    const chain = errorChain(err);
    const names = chain.map(nameOf);
    const message = errorMessage(err);
    const haystack = nodeAnswerText(`${message} ${classificationHaystack(err)}`);

    // The SDK may pass on only the message, so the message text is also checked.
    const causality = chain.find((e) => (e as ErrorFields)?.code === 'BATCH_CAUSALITY_VIOLATION' || nameOf(e) === 'BatchCausalityError') as ErrorFields;
    if (causality || /violates the ledger's causality constraint/.test(haystack)) {
        return { code: 'causality' };
    }
    if (chain.some((e) => (e as ErrorFields)?.code === 'BATCH_GAS_BUDGET_EXCEEDED') || /runs out of gas on the ledger/.test(haystack)) {
        return { code: 'gas-budget' };
    }
    // An earlier send of the same transaction has no known outcome, so it may still land.
    // This wins over the checks below, which would match its nested causes.
    if (names.includes('SubmitOutcomeUnknownError')) return { code: 'ambiguous', ledgerCode: 'unresolved-send' };
    const coded = codedSubmitFailure(findNightgateError(err));
    if (coded) return coded;
    // Only a failure while connecting is safe to resend. Later failures may have reached the node.
    const phased = chain.find((e) => nameOf(e) === 'SubmitPhaseError' && typeof (e as ErrorFields)?.phase === 'string') as ErrorFields;
    if (phased) {
        if (phased.phase === 'connect') return { code: 'transport', ledgerCode: 'not-sent' };
        if (phased.phase === 'request') return { code: 'ambiguous', ledgerCode: 'no-reply' };
        return { code: 'ambiguous' };
    }
    if (names.includes('SubmitWatchTimeoutError') || /submit watch timed out/i.test(haystack)) {
        return { code: 'ambiguous' };
    }
    if (names.includes('TxFailedError') || /did NOT apply|but did not apply/i.test(haystack)) {
        // The block height lets a chain rollback find the job. Without it the job waits for the indexer check.
        const blockHeight = chain.map(e => (e as ErrorFields)?.blockHeight).find((v): v is number => Number.isInteger(v) && (v as number) >= 0);
        return { code: 'landed-not-applied', ...(blockHeight === undefined ? {} : { blockHeight }) };
    }
    if (names.includes('SponsorRefusalError') || /refusing to sponsor/i.test(haystack)) {
        return { code: 'policy' };
    }
    if (/submit-intent was not acknowledged/i.test(haystack)) {
        return { code: 'pre-mempool-reject', ledgerCode: 'intent-timeout' };
    }
    if (/submit-intent rejected/i.test(haystack)) {
        return { code: 'pre-mempool-reject', ledgerCode: 'intent-rejected' };
    }
    const dustRace = dustRaceLedgerCode(err);
    if (dustRace) return { code: 'dust-race', ledgerCode: dustRace };
    if (/InvalidDustSpendProof/i.test(haystack)) return { code: 'dust-race', ledgerCode: '1010/170' };
    // The node marked the tx invalid without a ledger code. Usually another tx spent the
    // same dust first. It can also be a caller tx that is invalid. One rebuild is allowed.
    if (/TransactionInvalidError|Transaction is invalid and was rejected by the node/i.test(haystack)) {
        return { code: 'dust-race', ledgerCode: 'pool-invalid' };
    }
    // We sent on a socket we were closing ourselves, so nothing was sent.
    if (/closing socket/i.test(haystack)) return { code: 'transport', ledgerCode: 'closing-socket' };
    if (LOW_PRIORITY_TEXT_RE.test(haystack)) return { code: 'pre-mempool-reject', ledgerCode: '1014' };
    if (INVALID_TX_RE.test(haystack)) {
        const custom = ledgerErrorCode(haystack);
        return { code: 'pre-mempool-reject', ledgerCode: custom ? `1010/${custom}` : '1010' };
    }
    if (LOW_PRIORITY_CODE_RE.test(haystack)) return { code: 'pre-mempool-reject', ledgerCode: '1014' };
    if (POOL_DROPPED_RE.test(haystack)) return { code: 'pre-mempool-reject', ledgerCode: '1016' };
    // The worker asks the indexer whether the transaction exists before it sends it again.
    if (NODE_TRANSPORT_RE.test(haystack)) return { code: 'transport' };
    // A sent tx may be in the pool or a block. Sending it again fails with 1013 and a rebuild could land twice.
    if (NO_REPLY_RE.test(haystack)) return sent.announced === false ? { code: 'transport', ledgerCode: 'not-sent' } : { code: 'ambiguous', ledgerCode: 'no-reply' };
    return { code: 'internal' };
}

/** The node refused the transaction before the mempool and no fee was spent. */
export function isPreMempoolFailure(info: SubmitFailureInfo): boolean {
    if (info.code === 'pre-mempool-reject') return info.ledgerCode !== 'intent-rejected' && info.ledgerCode !== 'intent-timeout';
    return info.code === 'dust-race' && info.ledgerCode !== 'pool-invalid';
}
