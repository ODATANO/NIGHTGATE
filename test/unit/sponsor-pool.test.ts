/** srv/submission/sponsor-pool.ts: one dust spend in flight per wallet, rotation over the pool, a cooldown after failures. */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
    pickFreeSponsor, acquireSponsor, releaseSponsor, benchSponsor,
    isRetryableSponsorFailure, __resetSponsorPoolForTests, PLATFORM_POOL_SENTINEL,
    sponsorCandidatesNonExclusive, isPreInclusionReject, isCallNotAppliedFailure, decideSponsorFailure
} from '../../srv/submission/sponsor-pool';
import { WorkerSubmitError } from '../../srv/midnight/wallet-worker-protocol';
import { codedSubmitError } from '../fixtures/worker-errors';
import { NightgateError } from '../../srv/utils/errors';

const isDustRace = (msg: string) => decideSponsorFailure(new Error(msg)).decision === 'dust-rebuild';
const isAmbiguous = (msg: string) => decideSponsorFailure(new Error(msg)).decision === 'ambiguous';
const isGenericInvalid = (msg: string) => decideSponsorFailure(new Error(msg)).generic;
const sponsorHealthFailures = () => [
    new NightgateError('WALLET_NOT_SYNCED', 'wallet not genuinely synced within 180000ms'),
    new NightgateError('FEE_SPONSOR_UNUSABLE', 'No facade for sponsorSessionId=abc', { status: 412 }),
    new NightgateError('FEE_SPONSOR_UNUSABLE', 'Sponsor session expired', { status: 410 }),
    new NightgateError('SPONSOR_DUST_UNAVAILABLE', 'no free dust backing within 30000ms (all backings busy)')
];

const POOL = ['sp-a', 'sp-b', 'sp-c'];

beforeEach(() => __resetSponsorPoolForTests());

describe('sponsor pool', () => {
    it('rotates least-recently-used and never double-leases a wallet', async () => {
        const first = await acquireSponsor(POOL, 0);
        const second = await acquireSponsor(POOL, 0);
        const third = await acquireSponsor(POOL, 0);
        expect(new Set([first, second, third]).size).toBe(3); // all distinct
        await expect(acquireSponsor(POOL, 0)).rejects.toThrow(/busy or cooling/);

        releaseSponsor(second);
        expect(await acquireSponsor(POOL, 0)).toBe(second);
    });

    it('waits for a lease to free up, and refuses once the wait is over', async () => {
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        try {
            for (const id of POOL) { await acquireSponsor([id], 0); }
            const acquiring = acquireSponsor(POOL, 5_000);
            await vi.advanceTimersByTimeAsync(1_000);
            releaseSponsor('sp-b');
            await vi.advanceTimersByTimeAsync(500);
            expect(await acquiring).toBe('sp-b');

            const refused = acquireSponsor(POOL, 2_000).catch((e: Error) => e);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(await refused).toMatchObject({ message: expect.stringMatching(/busy or cooling down/) });
        } finally {
            vi.useRealTimers();
        }
    });

    it('leases a sponsor at the sync gate before one that lags, LRU within each group', async () => {
        const atGate = (id: string) => id !== 'sp-a';
        // sp-a is least recently used but lags: the gate wins over LRU
        expect(pickFreeSponsor(POOL, Date.now(), atGate)).toBe('sp-b');
        const first = await acquireSponsor(POOL, 0, atGate);
        const second = await acquireSponsor(POOL, 0, atGate);
        expect([first, second].sort()).toEqual(['sp-b', 'sp-c']);
        // only the lagging member is left: it is still leased rather than refused
        expect(await acquireSponsor(POOL, 0, atGate)).toBe('sp-a');
    });

    it('without a gate verdict the order stays least-recently-used', () => {
        expect(pickFreeSponsor(POOL, Date.now(), () => false)).toBe('sp-a');
        expect(pickFreeSponsor(POOL)).toBe('sp-a');
    });

    it('a benched sponsor sits out its cooldown', async () => {
        benchSponsor('sp-a', 60_000);
        expect(pickFreeSponsor(['sp-a'])).toBeNull();
        expect(pickFreeSponsor(POOL)).not.toBe('sp-a');
        // and comes back after
        expect(pickFreeSponsor(['sp-a'], Date.now() + 61_000)).toBe('sp-a');
    });

    it('a pause leaves a held sponsor held: only its holder releases it', async () => {
        expect(await acquireSponsor(['sp-a'], 0)).toBe('sp-a');
        benchSponsor('sp-a', 1);
        expect(pickFreeSponsor(['sp-a'], Date.now() + 1000)).toBeNull();
        releaseSponsor('sp-a');
        expect(pickFreeSponsor(['sp-a'], Date.now() + 1000)).toBe('sp-a');
    });

    it('the sentinel is a RESERVED UUID (every carrying surface is Edm.Guid)', () => {
        expect(PLATFORM_POOL_SENTINEL).toBe('00000000-0000-0000-0000-706f6f6c0000');
        expect(PLATFORM_POOL_SENTINEL).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });
});

describe('non-exclusive candidates (unbound path)', () => {
    it('excludes benched sponsors for the cooldown instead of merely sorting them last', () => {
        benchSponsor('sp-a', 60_000);
        expect(sponsorCandidatesNonExclusive(['sp-a', 'sp-b', 'sp-c'])).toEqual(['sp-b', 'sp-c']);
        // a single-member pool whose only sponsor is benched yields NO candidate
        expect(sponsorCandidatesNonExclusive(['sp-a'])).toEqual([]);
        // once the cooldown is over it is back
        expect(sponsorCandidatesNonExclusive(['sp-a'], Date.now() + 61_000)).toEqual(['sp-a']);
    });

    it('orders sponsors at the sync gate first, keeps lagging ones as later candidates, never un-benches', async () => {
        const atGate = (id: string) => id === 'sp-c';
        expect(sponsorCandidatesNonExclusive(['sp-a', 'sp-b', 'sp-c'], Date.now(), atGate)).toEqual(['sp-c', 'sp-a', 'sp-b']);
        benchSponsor('sp-c', 60_000);
        expect(sponsorCandidatesNonExclusive(['sp-a', 'sp-b', 'sp-c'], Date.now(), atGate)).toEqual(['sp-a', 'sp-b']);
    });
});

describe('submit outcome classification', () => {
    it('classifies sponsor-state failures as retryable, caller failures as not', () => {
        for (const err of sponsorHealthFailures()) expect(isRetryableSponsorFailure(err), err.message).toBe(true);
        expect(isRetryableSponsorFailure(new Error('1010: Invalid Transaction: Custom error: 170'))).toBe(true);
        // Without its code the same text decides nothing.
        expect(isRetryableSponsorFailure(new Error('No facade for sponsorSessionId=abc'))).toBe(false);

        for (const msg of [
            'refusing to sponsor: circuit \'sendAllMyMoney\' is not sponsorable',
            'refusing to sponsor: transaction carries a guaranteedUnshieldedOffer alongside its contract calls',
            'finalized-tx round-trip FAILED at deserialize'
        ]) expect(isRetryableSponsorFailure(new Error(msg)), msg).toBe(false);
    });

    it('classifies a 1010/170 as a dust race (rebuild-retry), not a sponsor-health failure', () => {
        // A dust race is retryable AND dust-race: the unbound path rebuilds on the
        // SAME sponsor instead of benching it.
        for (const msg of [
            '1010: Invalid Transaction: Custom error: 170',
            'submit failed: 1010/170',
            'InvalidDustSpendProof',
            // 196 = the spent note's nullifier is already known to the node
            // (two sponsorings on one note); same rebuild.
            '1010: Invalid Transaction: Custom error: 196',
            // The shape the worker RPC boundary delivers (cause chain appended).
            'Transaction submission error <- Transaction submission failed <- 1010: Invalid Transaction: Custom error: 196',
            // Pool status Invalid: the loser reached the pool, the winner consumed the note first.
            'Transaction submission error <- SubmissionError: Transaction submission failed <- TransactionInvalidError: Transaction is invalid and was rejected by the node',
        ]) {
            expect(isDustRace(msg), msg).toBe(true);
            // Only the coded rejects are ALSO sponsor-health retryable (fail over
            // once the dust retries are exhausted); a pool 'Invalid' status is not
            // a sponsor problem and must not bench a healthy sponsor.
            expect(isRetryableSponsorFailure(new Error(msg)), msg).toBe(!/TransactionInvalidError/.test(msg));
        }
        // Digit-boundary: 1700 / 1960 are not our codes.
        expect(isDustRace('Custom error: 1700')).toBe(false);
        // The bare top-level SDK message (what crossed the boundary BEFORE
        // formatErrWithCauses) is NOT a dust race: the code must be visible.
        expect(isDustRace('Transaction submission error')).toBe(false);
        // Sponsor-health failures are retryable but NOT dust races (they fail over).
        for (const err of sponsorHealthFailures()) {
            expect(decideSponsorFailure(err).decision, err.message).not.toBe('dust-rebuild');
            expect(isRetryableSponsorFailure(err), err.message).toBe(true);
        }
        // A non-retryable shape failure is neither.
        expect(isDustRace('circuit \'x\' is not sponsorable')).toBe(false);
    });

    it('a bare pool Invalid is generic; coded rejects and our own markers are not', () => {
        expect(isGenericInvalid('Transaction submission error <- SubmissionError: Transaction submission failed <- TransactionInvalidError: Transaction is invalid and was rejected by the node')).toBe(true);
        expect(isGenericInvalid('1010: Invalid Transaction: Custom error: 196')).toBe(false);
        expect(isGenericInvalid('sponsored transaction 00ab is in block 1 but its contract call did NOT apply (ledger result PARTIAL_SUCCESS, failed segment 1); ...')).toBe(false);
        expect(isGenericInvalid('submit watch timed out after 60000ms without a Finalized status')).toBe(false);
    });

    it('pre-inclusion rejects are rebuildable and clear the hash; not-applied is rebuildable but on-chain; a watch timeout is ambiguous', () => {
        const rejects = [
            '1010: Invalid Transaction: Custom error: 196',
            'Transaction submission error <- SubmissionError: Transaction submission failed <- TransactionInvalidError: Transaction is invalid and was rejected by the node',
            'submit-intent rejected by the main thread: db down',
            'submit-intent was not acknowledged by the main thread within 30s; not broadcasting'
        ];
        for (const m of rejects) {
            expect(isPreInclusionReject(new Error(m)), m).toBe(true);
            expect(isAmbiguous(m), m).toBe(false);
        }
        const notApplied = 'sponsored transaction 00ab is in block 1 but its contract call did NOT apply (ledger result PARTIAL_SUCCESS, failed segment 1); ...';
        expect(isDustRace(notApplied)).toBe(false);  // NOT a dust race: the caller's transcript is stale, terminal for the sponsor job
        expect(isCallNotAppliedFailure(new Error(notApplied))).toBe(true);
        expect(isPreInclusionReject(new Error(notApplied))).toBe(false); // it IS on-chain
        const timeout = 'submit watch timed out after 60000ms without a Finalized status';
        expect(isAmbiguous(timeout)).toBe(true);
        expect(isDustRace(timeout)).toBe(false);  // never rebuild on it
        expect(isPreInclusionReject(new Error(timeout))).toBe(false);
    });
});

describe('decideSponsorFailure (one table for both sponsoring channels)', () => {

    it('branches on the carried code, never on the text', () => {
        // The text would match the sponsor-health regex; the code says policy.
        expect(decideSponsorFailure(codedSubmitError('policy', {}, 'wallet not genuinely synced within 180000ms'))).toEqual({ decision: 'fail', generic: false, preInclusion: false });
        expect(decideSponsorFailure(codedSubmitError('ambiguous'))).toEqual({ decision: 'ambiguous', generic: false, preInclusion: false });
        expect(decideSponsorFailure(codedSubmitError('landed-not-applied'))).toEqual({ decision: 'landed-not-applied', generic: false, preInclusion: false });
        expect(decideSponsorFailure(codedSubmitError('dust-race', { ledgerCode: '1010/170' }))).toEqual({ decision: 'dust-rebuild', generic: false, preInclusion: true });
        expect(decideSponsorFailure(codedSubmitError('dust-race', { ledgerCode: 'pool-invalid' }))).toEqual({ decision: 'dust-rebuild', generic: true, preInclusion: true });
        expect(decideSponsorFailure(codedSubmitError('pre-mempool-reject', { ledgerCode: '1010/188' }))).toEqual({ decision: 'fail', generic: false, preInclusion: true });
        expect(decideSponsorFailure(codedSubmitError('transport'))).toEqual({ decision: 'fail', generic: false, preInclusion: false });
        expect(decideSponsorFailure(codedSubmitError('transport', { ledgerCode: 'not-sent' }))).toEqual({ decision: 'fail', generic: false, preInclusion: true });
        // A send that ended on a closing socket names no ledger code: the request may have left.
        expect(isPreInclusionReject(new Error('disconnected from wss://x: 1000:: Normal Closure'))).toBe(false);
        expect(decideSponsorFailure(codedSubmitError('causality'))).toEqual({ decision: 'fail', generic: false, preInclusion: false });
    });

    it('a dust race is decided as a rebuild, though it is also a retryable sponsor failure', () => {
        const race = new Error('Transaction submission error <- 1010: Invalid Transaction: Custom error: 170');
        expect(isRetryableSponsorFailure(race)).toBe(true);
        expect(decideSponsorFailure(race).decision).toBe('dust-rebuild');
    });

    it('sponsor-health failures fail over by their code', () => {
        for (const err of sponsorHealthFailures()) {
            expect(decideSponsorFailure(err), err.message).toMatchObject({ decision: 'failover', generic: false });
        }
        expect(decideSponsorFailure(new Error("refusing to sponsor: circuit 'x' is not sponsorable")).decision).toBe('fail');
        expect(decideSponsorFailure(new Error('finalized-tx round-trip FAILED at deserialize')).decision).toBe('fail');
    });
});

describe('coded sponsor-health failures', () => {
    it('an unsynced sponsor fails over and nothing was sent', () => {
        // As it arrives from the worker: the classification plus the coded error as cause.
        const err = new WorkerSubmitError({ name: 'NightgateError', message: 'wallet sync stalled (state peek timed out)', causes: [], code: 'transport', ledgerCode: 'wallet-not-synced' });
        err.cause = new NightgateError('WALLET_NOT_SYNCED', 'wallet sync stalled (state peek timed out)');
        expect(decideSponsorFailure(err)).toEqual({ decision: 'failover', generic: false, preInclusion: true });
    });
});
