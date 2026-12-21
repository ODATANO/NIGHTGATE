/** srv/midnight/submit-error-classification.ts: every code from an error shaped like the SDK's, a carried code winning over the text,
 *  and the view of the dust guard. */
import { describe, it, expect } from 'vitest';
import { classifySubmitFailure, isPreMempoolFailure, causeMessages, SponsorRefusalError } from '../../srv/midnight/submit-error-classification';
import { WorkerSubmitError, carriedSubmitFailure, SUBMIT_FAILURE_CODES } from '../../srv/midnight/wallet-worker-protocol';
import { BatchCausalityError } from '../../src/shared/batch-segment-order.mjs';
import { BatchGasBudgetError } from '../../src/shared/batch-gas-preflight.mjs';
import { NightgateError } from '../../srv/utils/errors';

/** The SDK shape: generic wrappers on top, the node's line in the innermost cause. */
function sdkWrapped(inner: string): Error {
    const node = new Error(inner);
    const submission = new Error('Transaction submission failed', { cause: node });
    submission.name = 'SubmissionError';
    const fiber = new Error('Transaction submission error', { cause: submission });
    fiber.name = '(FiberFailure) SubmissionError';
    return fiber;
}

describe('a missing reply before anything was announced', () => {
    const proofTimeout = () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        return new Error('proof request failed', { cause: err });
    };

    it('is not ambiguous: the call had sent nothing, so the job may simply fail and be retried', () => {
        expect(classifySubmitFailure(proofTimeout(), { announced: false })).toEqual({ code: 'transport', ledgerCode: 'not-sent' });
    });

    it('stays ambiguous once the tx was announced, and for a caller that does not know', () => {
        expect(classifySubmitFailure(proofTimeout(), { announced: true })).toEqual({ code: 'ambiguous', ledgerCode: 'no-reply' });
        expect(classifySubmitFailure(proofTimeout())).toEqual({ code: 'ambiguous', ledgerCode: 'no-reply' });
    });

    it('does not weaken an explicit outcome: a watch timeout is thrown after the send', () => {
        const named = new Error('submit watch timed out after 60000ms without a Finalized status');
        named.name = 'SubmitWatchTimeoutError';
        expect(classifySubmitFailure(named, { announced: false }).code).toBe('ambiguous');
    });
});

describe('landed-not-applied carries the block height', () => {
    it('takes the height from the worker error so the main thread has a rollback coordinate', () => {
        const err: any = new Error('sponsored transaction 00ab is in block 2415919 but its contract call did NOT apply');
        err.name = 'TxFailedError';
        err.blockHeight = 2415919;
        expect(classifySubmitFailure(err)).toMatchObject({ code: 'landed-not-applied', blockHeight: 2415919 });
        const bare: any = new Error('call did NOT apply');
        bare.name = 'TxFailedError';
        expect(classifySubmitFailure(bare)).toEqual({ code: 'landed-not-applied' });
    });
});

describe('classifySubmitFailure', () => {
    it('a carried classification wins over the text', () => {
        const err = new WorkerSubmitError({ name: 'Error', message: '1010: Invalid Transaction: Custom error: 170', causes: [], code: 'policy' });
        expect(classifySubmitFailure(err)).toEqual({ code: 'policy' });
        expect(carriedSubmitFailure(new Error('x'))).toBeNull();
        expect(carriedSubmitFailure({ code: 'not-a-code' })).toBeNull();
    });

    it('causality: our own error and its SDK-wrapped text', () => {
        const calls = [{ name: 'attest', segId: 1158, stages: 'f:6.04G' }, { name: 'anchorContentRoot', segId: 1159, stages: 'g:5.3G' }];
        const own = new BatchCausalityError("batch [attest+anchorContentRoot] violates the ledger's causality constraint: x. Stages in apply order: attest=1158[f:6.04G] anchorContentRoot=1159[g:5.3G]", calls);
        const wrapped = new Error("Unexpected error submitting scoped transaction 'batch': " + own.message, { cause: own });
        expect(classifySubmitFailure(wrapped)).toEqual({ code: 'causality' });
        const textOnly = new Error("Unexpected error submitting scoped transaction 'batch': " + own.message);
        expect(classifySubmitFailure(textOnly)).toEqual({ code: 'causality' });
    });

    it('gas-budget: our own error and its SDK-wrapped text', () => {
        const own = new BatchGasBudgetError('batch [attest+attest] runs out of gas on the ledger: ran out of gas budget. Aborted before proving; nothing was submitted.');
        expect(classifySubmitFailure(new Error('scoped', { cause: own }))).toEqual({ code: 'gas-budget' });
        expect(classifySubmitFailure(new Error("Unexpected error submitting scoped transaction 'batch': " + own.message))).toEqual({ code: 'gas-budget' });
    });

    it('ambiguous: the watch timeout, by name and by text', () => {
        const named = new Error('submit watch timed out after 60000ms without a Finalized status');
        named.name = 'SubmitWatchTimeoutError';
        expect(classifySubmitFailure(named).code).toBe('ambiguous');
        expect(classifySubmitFailure(new Error('submit watch timed out after 60000ms without a Finalized status'))).toEqual({ code: 'ambiguous' });
    });

    it('landed-not-applied: by the error name, or by the text alone', () => {
        const sponsored = new Error('sponsored transaction 00ab is in block 1 but its contract call did NOT apply (ledger result PARTIAL_SUCCESS)');
        sponsored.name = 'TxFailedError';
        expect(classifySubmitFailure(sponsored).code).toBe('landed-not-applied');
        const bound = new Error('transaction 00ab is in block 2 but did not apply (ledger result FAILURE)');
        expect(classifySubmitFailure(bound).code).toBe('landed-not-applied');
        expect(classifySubmitFailure(new Error('transaction 00ab is in block 2 (ledger result FAILURE)')).code).not.toBe('landed-not-applied');
    });

    it('policy: the refusal class and its text', () => {
        expect(classifySubmitFailure(new SponsorRefusalError("refusing to sponsor: circuit 'x' is not sponsorable"))).toEqual({ code: 'policy' });
        expect(classifySubmitFailure(new Error('refusing to sponsor: transaction carries a guaranteedUnshieldedOffer'))).toEqual({ code: 'policy' });
    });

    it('pre-mempool-reject: the intent nack and the node lines, with the ledger code', () => {
        expect(classifySubmitFailure(new Error('submit-intent rejected by the main thread: db down'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: 'intent-rejected' });
        expect(classifySubmitFailure(new Error('submit-intent was not acknowledged by the main thread within 120000ms; not broadcasting'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: 'intent-timeout' });
        expect(classifySubmitFailure(sdkWrapped('1010: Invalid Transaction: Custom error: 188'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: '1010/188' });
        expect(classifySubmitFailure(new Error('Substrate error: invalid transaction'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: '1010' });
        // The priority values are arbitrary numbers, never a 1010 code.
        expect(classifySubmitFailure(new Error('1014: Priority is too low: (1010 vs 2000)'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: '1014' });
        expect(classifySubmitFailure(new Error('1016: Immediately Dropped'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: '1016' });
    });

    it('dust-race: coded 170/196, the SDK proof error and a bare pool Invalid', () => {
        expect(classifySubmitFailure(sdkWrapped('1010: Invalid Transaction: Custom error: 196'))).toEqual({ code: 'dust-race', ledgerCode: '1010/196' });
        expect(classifySubmitFailure(new Error('submit failed: 1010/170'))).toEqual({ code: 'dust-race', ledgerCode: '1010/170' });
        expect(classifySubmitFailure(new Error('InvalidDustSpendProof'))).toEqual({ code: 'dust-race', ledgerCode: '1010/170' });
        expect(classifySubmitFailure(sdkWrapped('TransactionInvalidError: Transaction is invalid and was rejected by the node'))).toEqual({ code: 'dust-race', ledgerCode: 'pool-invalid' });
        // Digit boundary: 1700 is not a code.
        expect(classifySubmitFailure(new Error('1010: Invalid Transaction: Custom error: 1700'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: '1010/1700' });
    });

    it('transport: socket failures and the client\'s own closing socket', () => {
        expect(classifySubmitFailure(new Error('connect ECONNRESET 10.0.0.1:9944'))).toEqual({ code: 'transport' });
        expect(classifySubmitFailure(new Error('disconnected from wss://x: 1000:: Normal Closure'))).toEqual({ code: 'transport' });
        // Close codes 1010, 1014 and 1016 share their numbers with refusals of the node. The tx may have been sent.
        for (const close of ['1010:: Missing Extension', '1014:: Bad Gateway', '1016:: Unknown']) {
            const info = classifySubmitFailure(new Error(`disconnected from wss://node.example:443/ws: ${close}`));
            expect(info, close).toEqual({ code: 'transport' });
            expect(isPreMempoolFailure(info), close).toBe(false);
        }
        expect(classifySubmitFailure(new Error("submit request died on the client's own closing socket (SDK disconnect lag)"))).toEqual({ code: 'transport', ledgerCode: 'closing-socket' });
    });

    it('an unresolved earlier send makes the whole submit ambiguous, whatever the later attempt said', () => {
        const later = Object.assign(new Error('submit connect phase: no connection'), { name: 'SubmitPhaseError', phase: 'connect' });
        const unknown = Object.assign(new Error('submit outcome unknown'), { name: 'SubmitOutcomeUnknownError', cause: later });
        expect(classifySubmitFailure(unknown)).toEqual({ code: 'ambiguous', ledgerCode: 'unresolved-send' });
        const reject = Object.assign(new Error('submit outcome unknown'), { name: 'SubmitOutcomeUnknownError', cause: new Error('1010: Invalid Transaction: Custom error: 196') });
        expect(classifySubmitFailure(reject).code).toBe('ambiguous');
    });

    it('a wait that ended without a reply is ambiguous, never transport: the send may have landed', () => {
        // An RPC or submit timeout after the send: a resend would duplicate a
        // landed transaction (1013) and a rebuild would double-spend.
        expect(classifySubmitFailure(new Error("wallet-worker rpc 'transferToken' timed out after 1000ms"))).toEqual({ code: 'ambiguous', ledgerCode: 'no-reply' });
        expect(classifySubmitFailure(new Error('TimeoutError: no response from ws://relay within 30000ms'))).toEqual({ code: 'ambiguous', ledgerCode: 'no-reply' });
        // a connect timeout is a failed connection: nothing was sent
        expect(classifySubmitFailure(new Error('connect ETIMEDOUT 10.0.0.1:9944'))).toEqual({ code: 'transport' });
        const framed = new Error('boom');
        framed.stack = 'Error: boom\n    at submit (/app/node_modules/wallet.js:1010:27)';
        expect(classifySubmitFailure(framed)).toEqual({ code: 'internal' });
    });

    it('internal for anything else; the closed set is what the protocol lists', () => {
        expect(classifySubmitFailure(new Error('finalized-tx round-trip FAILED at deserialize'))).toEqual({ code: 'internal' });
        expect(classifySubmitFailure(undefined)).toEqual({ code: 'internal' });
        expect(SUBMIT_FAILURE_CODES).toHaveLength(9);
    });

    it('isPreMempoolFailure: the dust guard restores on node rejects and coded races only', () => {
        expect(isPreMempoolFailure({ code: 'pre-mempool-reject', ledgerCode: '1010/188' })).toBe(true);
        expect(isPreMempoolFailure({ code: 'pre-mempool-reject', ledgerCode: '1016' })).toBe(true);
        expect(isPreMempoolFailure({ code: 'pre-mempool-reject', ledgerCode: 'intent-rejected' })).toBe(false);
        expect(isPreMempoolFailure({ code: 'pre-mempool-reject', ledgerCode: 'intent-timeout' })).toBe(false);
        expect(isPreMempoolFailure({ code: 'dust-race', ledgerCode: '1010/196' })).toBe(true);
        expect(isPreMempoolFailure({ code: 'dust-race', ledgerCode: 'pool-invalid' })).toBe(false);
        for (const code of ['transport', 'ambiguous', 'landed-not-applied', 'policy', 'causality', 'internal'] as const) {
            expect(isPreMempoolFailure({ code }), code).toBe(false);
        }
    });

    it('causeMessages walks the cause chain outermost first, bounded and cycle-safe', () => {
        expect(causeMessages(sdkWrapped('1010: Invalid Transaction: Custom error: 196'))).toEqual(['Transaction submission failed', '1010: Invalid Transaction: Custom error: 196']);
        const loop: any = new Error('a'); loop.cause = loop;
        expect(causeMessages(loop)).toEqual([]);
    });
});

describe('coded failures decide on the code, not the wording', () => {
    const stall = 'wallet sync stalled: no progress for 3 min and the wallet state is not readable (state peek timed out or failed on every poll)';

    it('a sync-gate stop is transport "wallet-not-synced", so nothing was sent, although its text says "timed out"', () => {
        expect(classifySubmitFailure(new NightgateError('WALLET_NOT_SYNCED', stall)))
            .toEqual({ code: 'transport', ledgerCode: 'wallet-not-synced' });
        // Without the code the same text stays ambiguous. Only the code says that nothing was sent.
        expect(classifySubmitFailure(new Error(stall)).code).toBe('ambiguous');
    });

    it('finds the code under SDK wrappers', () => {
        const wrapped = new Error('scope failed', { cause: new NightgateError('WALLET_NOT_SYNCED', 'wallet not synced to tip after 180000ms') });
        expect(classifySubmitFailure(wrapped).ledgerCode).toBe('wallet-not-synced');
    });

    it('maps the submit-intent timeout and refusal', () => {
        expect(classifySubmitFailure(new NightgateError('SUBMIT_INTENT_TIMEOUT', 'x'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: 'intent-timeout' });
        expect(classifySubmitFailure(new NightgateError('SUBMIT_INTENT_REJECTED', 'x'))).toEqual({ code: 'pre-mempool-reject', ledgerCode: 'intent-rejected' });
    });

    it('an unresolved earlier send still wins over an inner code', () => {
        const outer: any = new Error('outcome of an earlier send unknown', { cause: new NightgateError('WALLET_NOT_SYNCED', 'x') });
        outer.name = 'SubmitOutcomeUnknownError';
        expect(classifySubmitFailure(outer)).toEqual({ code: 'ambiguous', ledgerCode: 'unresolved-send' });
    });
});
