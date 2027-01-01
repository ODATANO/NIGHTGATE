/** `sponsorFinalized` pays for whatever bytes it gets. An idempotency key dedupes on the transaction, not its size,
 *  and the allow-list travels with the job. */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

const startJobCalls = vi.hoisted(() => [] as any[]);
const workerCalls = vi.hoisted(() => [] as any[]);
/** The ledger hash the fixtures give a transaction, so a test can tell it from the identifier. */
const H = (txId: string): string => `hash-of-${txId}`;
const workerImpl = vi.hoisted(() => ({ fn: async (_args: any): Promise<any> => ({ txId: '00aa', txHash: H('00aa'), circuits: ['attest'], contractAddress: 'c' }) }));
vi.mock('../../srv/submission/background-jobs', async (importOriginal) => ({
    // the real error class + marker: the processor throws it, the runner persists its code
    SponsorAttemptBookkeepingPendingError: (await importOriginal<any>()).SponsorAttemptBookkeepingPendingError,
    REJECTED_ATTEMPT_BOOKKEEPING_PENDING: 'REJECTED_ATTEMPT_BOOKKEEPING_PENDING',
    startJob: vi.fn(async (args: any) => { startJobCalls.push(args); return { jobId: 'job-1', status: 'pending' }; }),
    runChildCommand: vi.fn(),
    ...(await vi.importActual<typeof import('../fixtures/job-registrations')>('../fixtures/job-registrations')).jobRegistrations
}));
const unboundWorkerCalls = vi.hoisted(() => [] as any[]);
const unboundWorkerImpl = vi.hoisted(() => ({ fn: async (_args: any): Promise<any> => ({ txId: '00bb', txHash: H('00bb'), circuits: ['attest'], contractAddress: 'c', note: 'b' }) }));
const unboundIntentHooks = vi.hoisted(() => [] as any[]);
// The request-path byte check: ok by default, a test makes it refuse or fail.
const describeImpl = vi.hoisted(() => ({
    tx: async (_args: any): Promise<any> => ({ bytes: 600, bound: true }),
    half: async (_args: any): Promise<any> => ({ gives: { tokenType: 'a', amount: '1' }, wants: { tokenType: 'b', amount: '1' }, bound: false, inputs: 1, nullifiers: [] }),
    transfer: async (_args: any): Promise<any> => ({ bound: true, inputs: 1, outputs: 2, nullifiers: [] })
}));
const boundIntentHooks = vi.hoisted(() => [] as any[]);
vi.mock('../../srv/midnight/wallet-worker-client', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    walletDescribeTransaction: vi.fn(async (args: any) => describeImpl.tx(args)),
    walletDescribeSwapHalf: vi.fn(async (args: any) => describeImpl.half(args)),
    walletDescribeTransfer: vi.fn(async (args: any) => describeImpl.transfer(args)),
    walletSponsorFinalizedTx: vi.fn(async (args: any, onSubmitIntent?: any) => { workerCalls.push(args); boundIntentHooks.push(onSubmitIntent); return workerImpl.fn(args); }),
    walletSponsorUnboundTx: vi.fn(async (args: any, onSubmitIntent?: any) => { unboundWorkerCalls.push(args); unboundIntentHooks.push(onSubmitIntent); return unboundWorkerImpl.fn(args); })
}));
const boundaryCalls = vi.hoisted(() => [] as any[]);
vi.mock('../../srv/submission/job-execution-context', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    reportExternalExecution: vi.fn(async (h: any) => { boundaryCalls.push(['external_execution', h]); }),
    reportSubmitted: vi.fn(async (h: any) => { boundaryCalls.push(['submitted', h]); }),
    reportSubmissionRejectedOn: vi.fn(async (runner: any, h: any) => { boundaryCalls.push(['rejected', { ...h, runner }]); }),
    // one statement on the attempt transaction: first crossing = external_execution + submitted, a rebuild = submitted
    reportBroadcastOn: vi.fn(async (_runner: any, h: any) => { if (h.firstBoundary) boundaryCalls.push(['external_execution', h]); boundaryCalls.push(['submitted', h]); })
}));
const grantBudget = vi.hoisted(() => ({
    reserve: vi.fn(async (_db: any, _grantId: string, _n: number) => true),
    reserveMaintenance: vi.fn(async (_db: any, _grantId: string, _n: number) => true),
    record: vi.fn(async () => undefined),
    minted: vi.fn(async () => undefined),
    consumeValue: vi.fn(async (..._a: any[]) => true)
}));
const platform = vi.hoisted(() => ({ policy: { allowedContracts: [], allowedCircuits: [], allowedTokenTypes: [], allowDeploy: true } as Record<string, unknown> }));
vi.mock('../../srv/sessions/agent-grants', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    reserveDeployBudget: (...a: any[]) => (grantBudget.reserve as any)(...a),
    reserveMaintenanceBudget: (...a: any[]) => (grantBudget.reserveMaintenance as any)(...a),
    recordDeployedContracts: (...a: any[]) => (grantBudget.record as any)(...a),
    recordMintedTokenTypes: (...a: any[]) => (grantBudget.minted as any)(...a),
    consumeValueBudget: (...a: any[]) => grantBudget.consumeValue(...a),
    // The executors re-resolve the grant's policy per job; these tests cover
    // the budget bookkeeping under a deploy-capable grant.
    currentGrantPolicy: vi.fn(async () => ({ allowedContracts: [], allowedCircuits: [], deployedContracts: [], allowedTokenTypes: [], allowDeploy: true }))
}));
vi.mock('../../srv/submission/sponsor-policy', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    getGlobalSponsorPolicy: () => platform.policy
}));
// The offer board as the sponsoring path sees it: one row to fill, what a landed swap closed.
const board = vi.hoisted(() => ({ row: null as any, closed: [] as any[], byNullifier: [] as any[] }));
vi.mock('../../srv/submission/swap-offers', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    expireSwapOffers: vi.fn(async () => 0),
    loadSwapOffer: vi.fn(async (_db: any, id: string) => (board.row && board.row.ID === id ? board.row : null)),
    fillSwapOffer: vi.fn(async (_db: any, id: string, txHash: string | null) => { board.closed.push({ id, status: 'filled', txHash }); return true; }),
    requireOpenSwapOffer: vi.fn(async (_runner: any, id: string) => {
        const status = board.row && board.row.ID === id ? board.row.status : 'unknown';
        if (status !== 'open') throw Object.assign(new Error(`swap offer ${id} is ${status}, so the swap was not sent`), { code: 'GONE' });
    }),
    closeSwapOffersByNullifiers: vi.fn(async (_db: any, nullifiers: string[], txHash: string | null) => { board.byNullifier.push({ nullifiers, txHash }); return []; })
}));
vi.mock('../../srv/submission/learned-token-types', () => ({
    recordLearnedTokenTypes: vi.fn(async () => []),
    sharedLearnedTokenTypes: () => []
}));
vi.mock('../../srv/submission/fee-sponsor', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    resolveFeeSponsor: vi.fn(async () => ({ sponsorSessionId: 'sponsor-1', accountId: 'acct-1' })),
    ensureFeeSponsorFacade: vi.fn(async () => undefined)
}));
const syncGate = vi.hoisted(() => ({ atGate: (_id: string): boolean => false }));
vi.mock('../../srv/submission/sponsor-sync-gate', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    sponsorAtSyncGate: (id: string) => syncGate.atGate(id)
}));
import { registerSubmissionHandlers } from '../../srv/submission/handlers';
import { encodeOfferFile } from '../../srv/utils/offer-file';
import {
    __resetSponsorPoolForTests, pickFreeSponsor,
    acquireSponsor, releaseSponsor, PLATFORM_POOL_SENTINEL, sponsorCandidatesNonExclusive } from '../../srv/submission/sponsor-pool';
import { resolveFeeSponsor } from '../../srv/submission/fee-sponsor';
import { startJob } from '../../srv/submission/background-jobs';
import { expireSwapOffers, loadSwapOffer } from '../../srv/submission/swap-offers';
import { walletDescribeSwapHalf } from '../../srv/midnight/wallet-worker-client';
import { reportBroadcastOn, reportSubmissionRejectedOn } from '../../srv/submission/job-execution-context';
import { evidenceFromAttempt, runFinalizer } from '../fixtures/run-finalizer';
import { jobRow } from '../fixtures/job-rows';
import { finalizerOf, processorOf, processorVersionsOf } from '../fixtures/job-registrations';
import { NightgateError } from '../../srv/utils/errors';
import { deployRefund } from '../../srv/sessions/deploy-refund';
import { fakeRequest, fakeService, requestGrant } from '../fixtures/fake-request';
import type { RequestAgentGrant } from '../../srv/utils/request-types';

/** A request under an agent grant pinned to one sponsor wallet session. */
function grantReq(data: Record<string, unknown>, grant: Partial<RequestAgentGrant> = {}) {
    const req = fakeRequest(data);
    req.agentGrant = requestGrant({ sponsorSessionId: 'sponsor-1', ...grant });
    return req;
}
// db.run captures PendingSubmissions writes (one row per broadcast attempt).
const dbWrites: any[] = [];
/** The transaction runner that staged each committed write. */
const stagedOn = new Map<any, any>();
const fakeDbRows = { next: null as any };
const fakeDb = {
    run: vi.fn(async (q: any) => { dbWrites.push(q); if (q?.SELECT) { const r = fakeDbRows.next; fakeDbRows.next = null; return r; } return 1; }),
    // Staged transaction: writes reach dbWrites when the callback returns (commit), a throw drops them (rollback).
    tx: vi.fn(async (fn: (tx: any) => Promise<unknown>) => {
        const staged: any[] = [];
        const runner = { run: async (q: any) => { staged.push(q); return 1; } };
        const out = await fn(runner);
        for (const q of staged) stagedOn.set(q, runner);
        dbWrites.push(...staged);
        return out;
    })
};
/** Committed statements that give reserved deploys back to a grant. */
function deployRefunds(): any[] {
    return dbWrites.filter((q) => q?.UPDATE?.entity?.ref?.[0] === 'midnight.AgentGrants' && q.UPDATE.with?.deploysUsed?.xpr?.[1] === '-');
}
function setup() {
    const srv = fakeService();
    registerSubmissionHandlers(srv, fakeDb as any, {
        resolveContractImpl: vi.fn(),
        walletMaterialFactory: vi.fn(),
        submitterFactory: vi.fn()
    } as any);
    return srv;
}

/** The fee sponsor answers for whichever session the pool picked. */
function sponsorPerSession(): void {
    vi.mocked(resolveFeeSponsor).mockImplementation(async ({ sponsorSessionId }: any) => ({ sponsorSessionId, accountId: `acct-${sponsorSessionId}` } as any));
}

const DEFAULTS = { worker: workerImpl.fn, unboundWorker: unboundWorkerImpl.fn, describe: { ...describeImpl }, policy: platform.policy, atGate: syncGate.atGate };

// Every test starts from the same doubles, so none depends on what an earlier test left behind.
beforeEach(() => {
    vi.resetAllMocks();
    for (const list of [startJobCalls, workerCalls, unboundWorkerCalls, unboundIntentHooks, boundIntentHooks, boundaryCalls, dbWrites, board.closed, board.byNullifier]) list.length = 0;
    stagedOn.clear();
    fakeDbRows.next = null;
    board.row = null;
    workerImpl.fn = DEFAULTS.worker;
    unboundWorkerImpl.fn = DEFAULTS.unboundWorker;
    Object.assign(describeImpl, DEFAULTS.describe);
    platform.policy = DEFAULTS.policy;
    syncGate.atGate = DEFAULTS.atGate;
    __resetSponsorPoolForTests();
});

/** Two DIFFERENT transactions that serialize to the SAME number of base64 chars. */
const TX_A = Buffer.from(new Uint8Array(600).fill(0xa1)).toString('base64');
const TX_B = Buffer.from(new Uint8Array(600).fill(0xb2)).toString('base64');

describe('sponsorFinalized', () => {
    beforeEach(() => { vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined); });

    test('rejects without finalizedTxB64', async () => {
        const srv = setup();
        const r1 = fakeRequest({});
        await srv.handlers['sponsorFinalized'](r1);
        expect(r1.reject).toHaveBeenCalledWith(400, expect.stringMatching(/finalizedTxB64/));
    });

    test('bytes that are not a proven transaction answer 400 before a job exists, a worker outage 503', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1');
        const srv = setup();
        const junk = fakeRequest({ finalizedTxB64: 'AAAA' });
        describeImpl.tx = async () => { throw new Error('refusing to sponsor: not a proven transaction (expected header)'); };
        await srv.handlers['sponsorFinalized'](junk);
        expect(junk.reject).toHaveBeenCalledWith(400, expect.stringMatching(/not a proven transaction/));
        expect(startJobCalls).toHaveLength(0);

        const down = fakeRequest({ finalizedTxB64: TX_A });
        describeImpl.tx = async () => { throw new Error('wallet worker is not running'); };
        await srv.handlers['sponsorFinalized'](down);
        expect(down.reject).toHaveBeenCalledWith(503, expect.stringMatching(/could not check the transaction/));
        expect(startJobCalls).toHaveLength(0);

        describeImpl.tx = async () => ({ bytes: 600, bound: true });
        await srv.handlers['sponsorFinalized'](fakeRequest({ finalizedTxB64: TX_A }));
        expect(startJobCalls).toHaveLength(1);
    });

    test('the request names no payer: the pool pays, a grant pinned to a wallet session pays from it', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1');
        const srv = setup();
        const pool: any = await srv.handlers['sponsorFinalized'](fakeRequest({ finalizedTxB64: TX_A }));
        expect(pool.sessionId).toBe(PLATFORM_POOL_SENTINEL);

        const pinned: any = await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A }));
        expect(pinned.sessionId).toBe('sponsor-1');
        expect(startJobCalls[1].command).toMatchObject({ sponsorSessionId: 'sponsor-1' });

        const pinnedToPool: any = await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A }, { sponsorSessionId: PLATFORM_POOL_SENTINEL }));
        expect(pinnedToPool.sessionId).toBe(PLATFORM_POOL_SENTINEL);
    });

    test('fingerprints the transaction CONTENT, so equal-length bodies do not dedupe', async () => {
        // A length-only fingerprint would make these two requests identical
        // and hand the second caller the first one's job, reporting a
        // different transaction than the one submitted.
        expect(TX_A.length).toBe(TX_B.length);
        expect(TX_A).not.toBe(TX_B);

        const srv = setup();
        await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A, idempotencyKey: 'same-key' }));
        await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_B, idempotencyKey: 'same-key' }));

        expect(startJobCalls).toHaveLength(2);
        expect(startJobCalls[0].request).not.toEqual(startJobCalls[1].request);
        expect(startJobCalls[0].request.contentHash).toBe(bytesToHex(sha256(Buffer.from(TX_A, 'base64'))));
        expect(startJobCalls[1].request.contentHash).toBe(bytesToHex(sha256(Buffer.from(TX_B, 'base64'))));
    });

    test('the request records the size of the decoded transaction, not of its base64 text', async () => {
        const srv = setup();
        await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A }));
        expect(startJobCalls[0].request.bytes).toBe(Buffer.from(TX_A, 'base64').length);
        expect(startJobCalls[0].request.bytes).toBeLessThan(TX_A.length);
    });

    test('the same transaction under the same key keeps one fingerprint', async () => {
        const srv = setup();
        await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A, idempotencyKey: 'same-key' }));
        await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A, idempotencyKey: 'same-key' }));
        expect(startJobCalls[0].request).toEqual(startJobCalls[1].request);
    });

    describe('the key a sponsor job is stored under', () => {
        const keyOf = (...parts: string[]) => bytesToHex(sha256(Buffer.from(parts.join('\u0000'), 'utf8')));
        /** The lookups of an earlier job in this test, as text. */
        const jobLookups = () => dbWrites
            .filter(q => JSON.stringify(q?.SELECT?.from ?? '').includes('BackgroundJobs')).map(q => JSON.stringify(q.SELECT.where));
        const underGrant = (grantId: string) => grantReq({ finalizedTxB64: TX_A, idempotencyKey: 'order-1' }, { ID: grantId });

        test('two grants of one user do not share a key', async () => {
            const srv = setup();
            await srv.handlers['sponsorFinalized'](underGrant('g1'));
            await srv.handlers['sponsorFinalized'](underGrant('g2'));
            expect(startJobCalls.map(job => job.idempotencyKey)).toEqual([
                keyOf('grant', 'test-user', 'g1', 'order-1'), keyOf('grant', 'test-user', 'g2', 'order-1')
            ]);
        });

        test('a caller without a token keeps the key of its user', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
            const srv = setup();
            await srv.handlers['sponsorFinalized'](fakeRequest({ finalizedTxB64: TX_A, idempotencyKey: 'order-1' }));
            expect(startJobCalls[0].idempotencyKey).toBe(keyOf('test-user', 'order-1'));
            expect(jobLookups()).toEqual([]);
        });

        test('a grant that started a job under the key of its user keeps that key, so a retry finds the job', async () => {
            const srv = setup();
            fakeDbRows.next = { ID: 'earlier-job' };
            await srv.handlers['sponsorFinalized'](underGrant('g1'));
            expect(startJobCalls[0].idempotencyKey).toBe(keyOf('test-user', 'order-1'));
            const [asked] = jobLookups();
            expect(asked).toContain(keyOf('test-user', 'order-1'));
            expect(asked).toContain('"g1"');
            expect(asked).toContain('sponsorFinalized');
        });
    });

    test('returns the SPONSOR session the job is keyed by', async () => {
        const srv = setup();
        const out: any = await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A }));
        expect(out).toMatchObject({ jobId: 'job-1', status: 'pending', sessionId: 'sponsor-1' });
    });

    test('pool jobs are keyed under the SENTINEL: stable idempotency identity', async () => {
        // Keying under whichever member is free would make a retry with the
        // same idempotencyKey land under a DIFFERENT session and start a
        // second job.
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        const srv = setup();
        const out1: any = await srv.handlers['sponsorFinalized'](fakeRequest({ finalizedTxB64: TX_A, idempotencyKey: 'k1' }));
        const out2: any = await srv.handlers['sponsorFinalized'](fakeRequest({ finalizedTxB64: TX_A, idempotencyKey: 'k1' }));
        expect(out1.sessionId).toBe(PLATFORM_POOL_SENTINEL);
        expect(out2.sessionId).toBe(PLATFORM_POOL_SENTINEL);
        expect(startJobCalls[0].sessionId).toBe(PLATFORM_POOL_SENTINEL);
        expect(startJobCalls[1].sessionId).toBe(PLATFORM_POOL_SENTINEL);
        expect(startJobCalls[0].request).toEqual(startJobCalls[1].request); // identical dedupe identity
    });

    test('a broken pool member does not block ADMISSION (no resolve before startJob)', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'dead-1,pool-2');
        const srv = setup();
        const callsBefore = (resolveFeeSponsor as any).mock.calls.length;
        const req = fakeRequest({ finalizedTxB64: TX_A });
        const out: any = await srv.handlers['sponsorFinalized'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(out.sessionId).toBe(PLATFORM_POOL_SENTINEL);
        // deferred to the processor: admission resolved NO sponsor
        expect((resolveFeeSponsor as any).mock.calls.length).toBe(callsBefore);
    });

    test('without a pool and without a pinned grant nothing can pay: 503', async () => {
        const srv = setup();
        const req = fakeRequest({ finalizedTxB64: TX_A });
        await srv.handlers['sponsorFinalized'](req);
        expect(req.reject).toHaveBeenCalledWith(503, expect.stringMatching(/no fee sponsor is configured/));
        expect(startJobCalls).toHaveLength(0);
    });

    test('a fully busy pool QUEUES until a lease frees up instead of failing instantly', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        sponsorPerSession();
        setup();
        await acquireSponsor(['pool-1'], 0);
        await acquireSponsor(['pool-2'], 0);
        const processor = processorOf('sponsorFinalized');
        vi.useFakeTimers({ fakeNodeBuiltins: true });
        try {
            const running = processor(
                { op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL },
                jobRow('j', { sessionId: PLATFORM_POOL_SENTINEL, requestedBy: 'test-user' })
            ) as Promise<any>;
            await vi.advanceTimersByTimeAsync(1_000);
            expect(workerCalls).toEqual([]);
            releaseSponsor('pool-2');
            await vi.advanceTimersByTimeAsync(500);
            expect((await running).txId).toBe('00aa');
            expect(workerCalls).toEqual([expect.objectContaining({ sponsorSessionId: 'acct-pool-2' })]);
        } finally {
            vi.useRealTimers();
        }
    });

    test('the LAST failing sponsor is benched too, so the next job skips it', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1');
        vi.stubEnv('NIGHTGATE_SPONSOR_LEASE_WAIT_MS', '0');
        setup();
        const processor = processorOf('sponsorFinalized');
        workerImpl.fn = async () => { throw new NightgateError('WALLET_NOT_SYNCED', 'wallet not genuinely synced within 180000ms'); };
        await expect(processor(
            { op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL },
            jobRow('j', { sessionId: PLATFORM_POOL_SENTINEL, requestedBy: 'test-user' })
        )).rejects.toThrow(/genuinely synced/);
        expect(pickFreeSponsor(['pool-1'])).toBeNull(); // benched, not merely released
    });

    test('a pool member whose RESOLUTION fails (FeeSponsorError) fails over too', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'dead-1,pool-2');
        setup();
        (resolveFeeSponsor as any).mockImplementationOnce(async () => {
            throw new NightgateError('FEE_SPONSOR_UNUSABLE', 'Sponsor session has no signing key.', { status: 412 });
        });
        const processor = processorOf('sponsorFinalized');
        const out: any = await processor(
            { op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL },
            jobRow('j', { sessionId: PLATFORM_POOL_SENTINEL, requestedBy: 'test-user' })
        );
        expect(out.txId).toBe('00aa'); // second member landed
    });

    test('the processor fails over to the next pool sponsor on a retryable failure', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        setup();
        const processor = processorOf('sponsorFinalized');
        let calls = 0;
        workerImpl.fn = async () => {
            if (++calls === 1) throw new NightgateError('WALLET_NOT_SYNCED', 'wallet not genuinely synced within 180000ms');
            return { txId: '00bb', txHash: H('00bb'), circuits: ['attest'], contractAddress: 'c' };
        };
        const out: any = await processor(
            { op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL },
            jobRow('j', { sessionId: 'pool-1', requestedBy: 'test-user' })
        );
        expect(out.txId).toBe('00bb');
        expect(calls).toBe(2); // first candidate failed retryably, second landed
    });

    test('a NON-retryable failure does not burn the rest of the pool', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        setup();
        const processor = processorOf('sponsorFinalized');
        let calls = 0;
        workerImpl.fn = async () => { calls++; throw new Error("refusing to sponsor: circuit 'evil' is not sponsorable"); };
        await expect(processor(
            { op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL },
            jobRow('j', { sessionId: 'pool-1', requestedBy: 'test-user' })
        )).rejects.toThrow(/not sponsorable/);
        expect(calls).toBe(1); // policy refusals fail identically everywhere; no retry
    });

    test('an explicit sponsor stays exact: no failover across the pool', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        setup();
        const processor = processorOf('sponsorFinalized');
        let calls = 0;
        workerImpl.fn = async () => { calls++; throw new NightgateError('WALLET_NOT_SYNCED', 'wallet not genuinely synced within 180000ms'); };
        await expect(processor(
            { op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: 'pool-1' },
            jobRow('j', { sessionId: 'pool-1', requestedBy: 'test-user' })
        )).rejects.toThrow(/genuinely synced/);
        expect(calls).toBe(1);
    });

    test('the persisted command carries no policy: the executor reads it when the job runs', async () => {
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS', '0xVAULT, 0xOTHER');
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_CIRCUITS', 'attest');
        const srv = setup();
        await srv.handlers['sponsorFinalized'](grantReq({ finalizedTxB64: TX_A }));
        expect(startJobCalls[0].command).toEqual({ op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: 'sponsor-1', grantId: 'g1' });
        expect(startJobCalls[0].encryptCommand).toBe(true);
    });
});

// Admission resolves floor ∩ grant: an empty intersection refuses with 403 and starts no job.
describe('per-grant sponsor policy', () => {
    test('a grant inside the platform floor is admitted, and its job stores no list of its own', async () => {
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS', '0xVAULT,0xOTHER');
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_CIRCUITS', 'attest,anchorContentRoot');
        const srv = setup();
        const req: any = grantReq({ finalizedTxB64: TX_A });
        req.agentGrant = { ...req.agentGrant, allowedContracts: ['0xOTHER'], allowedCircuits: ['attest'] };
        await srv.handlers['sponsorFinalized'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(startJobCalls[0].command).toEqual({ op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: 'sponsor-1', grantId: 'g1' });
    });

    test('an unrestricted floor admits what the grant lists (onboarding = issuing the grant)', async () => {
        const srv = setup();
        const req: any = grantReq({ unboundTxB64: TX_B });
        req.agentGrant = { ...req.agentGrant, allowedContracts: ['0xCUSTOMER'], allowedCircuits: [] };
        await srv.handlers['sponsorUnbound'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(startJobCalls[0].command).toEqual({ op: 'sponsorUnbound', unboundTxB64: TX_B, sponsorSessionId: 'sponsor-1', grantId: 'g1' });
    });

    test('grant ∩ floor empty: 403 SPONSOR_POLICY_EMPTY at admission, no job started', async () => {
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS', '0xVAULT');
        const srv = setup();
        const req: any = grantReq({ finalizedTxB64: TX_A });
        req.agentGrant = { ...req.agentGrant, allowedContracts: ['0xELSEWHERE'], allowedCircuits: [] };
        await srv.handlers['sponsorFinalized'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 403, code: 'SPONSOR_POLICY_EMPTY' }));
        expect(startJobCalls).toHaveLength(0);
    });
});

describe('sponsorUnbound (parallel channel)', () => {
    beforeEach(() => { vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined); });

    test('starts its job under the command version its processor is registered with', async () => {
        // The version slot carries the command version, never a value from the environment.
        // Otherwise every job fails with "no command processor registered".
        const srv = setup();
        const req = grantReq({ unboundTxB64: TX_A });
        await srv.handlers['sponsorUnbound'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(startJobCalls).toHaveLength(1);
        expect(startJobCalls[0].kind).toBe('sponsorUnbound');
        expect(processorVersionsOf('sponsorUnbound')).toEqual([startJobCalls[0].commandVersion]);
        expect(startJobCalls[0].commandVersion).toBe(1);
    });

    test('both sponsor actions start a replayable job under the version of its processor', async () => {
        const srv = setup();
        for (const [action, data] of [
            ['sponsorFinalized', { finalizedTxB64: TX_A }],
            ['sponsorUnbound', { unboundTxB64: TX_A }]
        ] as const) {
            await srv.handlers[action](grantReq(data));
        }
        expect(startJobCalls.map(call => call.kind)).toEqual(['sponsorFinalized', 'sponsorUnbound']);
        for (const call of startJobCalls) {
            expect(call.command, `command of ${call.kind}`).toBeDefined();
            expect(processorVersionsOf(call.kind), `processor versions of ${call.kind}`).toEqual([call.commandVersion]);
        }
    });
});

describe('which pool member a pool job gets', () => {
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-a,pool-b,pool-c,pool-d');
        sponsorPerSession();
    });

    test('concurrent pool jobs go to DIFFERENT wallets (LRU touch happens before the first await)', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        // The worker holds every sponsoring until all four reached it, like a real prove and submit.
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        unboundWorkerImpl.fn = async () => { await held; return { txId: '00bb', txHash: H('00bb'), circuits: ['attest'], contractAddress: 'c', note: 'b' }; };
        const command = { op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL, allowedContracts: [], allowedCircuits: [] };
        const job = jobRow('j', { requestedBy: 'u' });
        const running = Promise.all([proc(command, job), proc(command, job), proc(command, job), proc(command, job)]);
        try {
            await vi.waitFor(() => expect(unboundWorkerCalls).toHaveLength(4));
        } finally {
            release();
        }
        await running;
        expect(unboundWorkerCalls.map((c) => c.sponsorSessionId).sort()).toEqual(['acct-pool-a', 'acct-pool-b', 'acct-pool-c', 'acct-pool-d']);
    });

    test('pool jobs go to a member at the sync gate before a lagging one, on both sponsoring paths', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        syncGate.atGate = (id) => id === 'pool-2';
        setup();
        const unbound = processorOf('sponsorUnbound');
        await unbound({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL, allowedContracts: [], allowedCircuits: [] }, jobRow('j1', { sessionId: PLATFORM_POOL_SENTINEL, requestedBy: 'u' }));
        expect(vi.mocked(resolveFeeSponsor).mock.calls[0][0]).toMatchObject({ sponsorSessionId: 'pool-2' });

        __resetSponsorPoolForTests(); // pool-1 is least recently used again
        const bound = processorOf('sponsorFinalized');
        vi.mocked(resolveFeeSponsor).mockClear();
        await bound({ op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL }, jobRow('j2', { sessionId: PLATFORM_POOL_SENTINEL, requestedBy: 'u' }));
        expect(vi.mocked(resolveFeeSponsor).mock.calls[0][0]).toMatchObject({ sponsorSessionId: 'pool-2' });
    });
});

describe('sponsorUnbound external-effect boundary', () => {
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_RETRIES', '2');
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_BACKOFF_MS', '0');
        sponsorPerSession();
    });
    const inserts = () => dbWrites.filter((q) => q?.INSERT?.into?.ref?.[0]?.endsWith?.('PendingSubmissions') || JSON.stringify(q).includes('PendingSubmissions') && q?.INSERT);
    const updates = () => dbWrites.filter((q) => q?.UPDATE);

    test('the pre-broadcast submit-intent hook records external_execution + the txHash BEFORE the worker sends', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        // The worker would call the hook with the identifier right before broadcasting.
        unboundWorkerImpl.fn = async () => {
            const hook = unboundIntentHooks.at(-1);
            await hook({ txId: '00deadbeef'.padEnd(64, '0'), txHash: H('00deadbeef'.padEnd(64, '0')) });
            return { txId: '00deadbeef'.padEnd(64, '0'), txHash: H('00deadbeef'.padEnd(64, '0')), circuits: ['attest'], contractAddress: 'c', note: 'b' };
        };
        await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { requestedBy: 'u' }));
        expect(boundaryCalls[0][0]).toBe('external_execution');
        expect(boundaryCalls[0][1].submissionId).toMatch(/[0-9a-f-]{36}/);
        expect(boundaryCalls[1][0]).toBe('submitted');
        expect(boundaryCalls[1][1]).toMatchObject({ txId: '00deadbeef'.padEnd(64, '0'), submissionId: boundaryCalls[0][1].submissionId });
        expect(inserts().length).toBe(1); // one PendingSubmissions row for the one attempt
    });

    test('a rebuild-retry after a broadcast crosses the boundary ONCE and gets its own PendingSubmissions row', async () => {
        // Attempt 1 broadcasts and the ledger answers 196, a dust race. Attempt 2 is rebuilt and broadcasts a new identifier.
        // External execution is reported once, and every attempt reports submitted with its identifier.
        setup();
        const proc = processorOf('sponsorUnbound');
        let n = 0;
        unboundWorkerImpl.fn = async () => {
            n++;
            const hook = unboundIntentHooks.at(-1);
            await hook({ txId: `00attempt${n}`.padEnd(64, '0'), txHash: H(`00attempt${n}`.padEnd(64, '0')) });
            if (n === 1) throw new Error('Transaction submission error <- RpcError: 1010: Invalid Transaction: Custom error: 196');
            return { txId: `00attempt${n}`.padEnd(64, '0'), txHash: H(`00attempt${n}`.padEnd(64, '0')), circuits: ['attest'], contractAddress: 'c', note: 'b' };
        };
        const out: any = await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { requestedBy: 'u' }));
        expect(out.txId).toBe('00attempt2'.padEnd(64, '0'));
        expect(boundaryCalls.filter((c) => c[0] === 'external_execution').length).toBe(1);
        const submitted = boundaryCalls.filter((c) => c[0] === 'submitted').map((c) => c[1].txId);
        expect(submitted).toEqual(['00attempt1'.padEnd(64, '0'), '00attempt2'.padEnd(64, '0')]);
        expect(inserts().length).toBe(2); // one PendingSubmissions row per attempt
        // a 196 is a pre-inclusion reject: the attempt row is REJECTED and the
        // job's hash was taken off (reportSubmissionRejected) before the rebuild
        expect(JSON.stringify(updates())).toMatch(/REJECTED/);
        expect(boundaryCalls.filter((c) => c[0] === 'rejected').map((c) => c[1].txId)).toEqual(['00attempt1'.padEnd(64, '0')]);
    });

    test('an exhausted run of pre-inclusion rejects ends with the hash removed (plain failed, not reconciliation)', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        let n = 0;
        unboundWorkerImpl.fn = async () => {
            n++;
            await unboundIntentHooks.at(-1)({ txId: `00rej${n}`.padEnd(64, '0'), txHash: H(`00rej${n}`.padEnd(64, '0')) });
            throw new Error('Transaction submission error <- RpcError: 1010: Invalid Transaction: Custom error: 196');
        };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/Custom error: 196/);
        expect(n).toBe(3); // 1 + DUST_RETRIES(2)
        // every attempt's hash was reported rejected -> the job row carries no hash at the end
        expect(boundaryCalls.filter((c) => c[0] === 'rejected').length).toBe(3);
        expect(boundaryCalls.filter((c) => c[0] === 'external_execution').length).toBe(1);
    });

    test('an AMBIGUOUS outcome (watch timed out, indexer silent) is NOT rebuilt: it propagates with the hash in place for reconciliation', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        let n = 0;
        unboundWorkerImpl.fn = async () => {
            n++;
            await unboundIntentHooks.at(-1)({ txId: '00ambiguous'.padEnd(64, '0'), txHash: H('00ambiguous'.padEnd(64, '0')) });
            throw new Error('submit watch timed out after 60000ms without a Finalized status');
        };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/submit watch timed out/);
        expect(n).toBe(1); // exactly ONE broadcast, no second transaction
        expect(boundaryCalls.filter((c) => c[0] === 'rejected').length).toBe(0); // hash stays: may be on-chain
        expect(JSON.stringify(updates())).not.toMatch(/REJECTED/);
    });

    test('a call that landed but did NOT apply (PARTIAL_SUCCESS) is TERMINAL: no sponsor-side rebuild, hash kept, attempt row left open', async () => {
        // The CALLER's transcript is stale, so re-attaching fresh dust to the
        // same caller bytes cannot help: every rebuild retry would be
        // rejected at admission with 1010.
        setup();
        const proc = processorOf('sponsorUnbound');
        let n = 0;
        unboundWorkerImpl.fn = async () => {
            n++;
            await unboundIntentHooks.at(-1)({ txId: `00partial${n}`.padEnd(64, '0'), txHash: H(`00partial${n}`.padEnd(64, '0')) });
            throw new Error('sponsored transaction 00partial1 is in block 42 but its contract call did NOT apply (ledger result PARTIAL_SUCCESS, failed segment 7); the sponsor paid the fee, the call must be rebuilt against the current contract state');
        };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/did NOT apply/);
        expect(n).toBe(1); // exactly one broadcast, no sponsor-side rebuild
        expect(boundaryCalls.filter((c) => c[0] === 'rejected').length).toBe(0); // it IS on-chain: hash stays
        expect(updates()).toEqual([]);
    });
});

describe('sponsorUnbound dust-retry policy', () => {
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_RETRIES', '2');
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_BACKOFF_MS', '0');
        sponsorPerSession();
    });

    test('a coded dust race that outlives the retries fails the job WITHOUT benching the sponsor', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = async () => { throw new Error('Transaction submission error <- RpcError: 1010: Invalid Transaction: Custom error: 196'); };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/Custom error: 196/);
        expect(unboundWorkerCalls.length).toBe(3); // 1 + 2 retries
        // NOT benched: the sponsor is still a candidate right away.
        expect(sponsorCandidatesNonExclusive(['sponsor-1'])).toEqual(['sponsor-1']);
    });

    test('a GENERIC pool Invalid gets at most one rebuild (proof-cost bound), then fails without benching', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = async () => { throw new Error('Transaction submission error <- SubmissionError: Transaction submission failed <- TransactionInvalidError: Transaction is invalid and was rejected by the node'); };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/TransactionInvalidError/);
        expect(unboundWorkerCalls.length).toBe(2); // 1 + ONE rebuild, despite DUST_RETRIES=2
        expect(sponsorCandidatesNonExclusive(['sponsor-1'])).toEqual(['sponsor-1']);
    });
});

describe('sponsorFinalized external-effect boundary', () => {
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
        sponsorPerSession();
    });

    test('the BOUND sponsor path announces its identifier before broadcasting: external_execution + submitted + a PendingSubmissions row', async () => {
        setup();
        const proc = processorOf('sponsorFinalized');
        workerImpl.fn = async () => {
            const hook = boundIntentHooks.at(-1);
            expect(typeof hook).toBe('function'); // the processor passes the hook
            await hook({ txId: '00bound'.padEnd(64, '0'), txHash: H('00bound'.padEnd(64, '0')) });
            return { txId: '00bound'.padEnd(64, '0'), txHash: H('00bound'.padEnd(64, '0')), circuits: ['attest'], contractAddress: 'c' };
        };
        const out: any = await proc({ op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { sessionId: 'sponsor-1', requestedBy: 'u' }));
        expect(out.txId).toBe('00bound'.padEnd(64, '0'));
        expect(boundaryCalls.map((c) => c[0])).toEqual(['external_execution', 'submitted']);
        expect(boundaryCalls[1][1]).toMatchObject({ txId: '00bound'.padEnd(64, '0') });
        expect(dbWrites.filter((q) => q?.INSERT).length).toBe(1);
    });

    test('a bound failover after a pre-inclusion reject closes the attempt row REJECTED and clears the hash before trying the next sponsor', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        setup();
        const proc = processorOf('sponsorFinalized');
        let n = 0;
        workerImpl.fn = async () => {
            n++;
            await boundIntentHooks.at(-1)({ txId: `00b${n}`.padEnd(64, '0'), txHash: H(`00b${n}`.padEnd(64, '0')) });
            if (n === 1) throw new Error('1010: Invalid Transaction: Custom error: 170');
            return { txId: `00b${n}`.padEnd(64, '0'), txHash: H(`00b${n}`.padEnd(64, '0')), circuits: ['attest'], contractAddress: 'c' };
        };
        const out: any = await proc({ op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL }, jobRow('j', { sessionId: 'pool-1', requestedBy: 'u' }));
        expect(out.txId).toBe('00b2'.padEnd(64, '0'));
        expect(boundaryCalls.filter((c) => c[0] === 'external_execution').length).toBe(1);
        expect(boundaryCalls.filter((c) => c[0] === 'rejected').map((c) => c[1].txId)).toEqual(['00b1'.padEnd(64, '0')]);
        expect(JSON.stringify(dbWrites.filter((q) => q?.UPDATE))).toMatch(/REJECTED/);
    });

    // The worker went away after the announcement. Nothing proves the transaction is in no block.
    test('a bound attempt that fails after the announcement without proof of exclusion stays open: no close, no second sponsor', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        setup();
        const proc = processorOf('sponsorFinalized');
        workerImpl.fn = async () => {
            await boundIntentHooks.at(-1)({ txId: '00gone'.padEnd(64, '0'), txHash: H('00gone'.padEnd(64, '0')) });
            throw new Error('wallet-worker exited (code=1) with in-flight calls');
        };
        await expect(proc({ op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL }, jobRow('j', { sessionId: 'pool-1', requestedBy: 'u' })))
            .rejects.toThrow(/wallet-worker exited/);
        expect(workerCalls).toHaveLength(1);
        expect(dbWrites.filter((q) => q?.UPDATE)).toEqual([]);
        expect(boundaryCalls.filter((c) => c[0] === 'rejected')).toEqual([]);
    });
});

describe('submit-intent persistence', () => {
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_RETRIES', '0');
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_BACKOFF_MS', '0');
        sponsorPerSession();
    });

    test('the attempt row stores the WORKER-inspected coordinates and the CONCRETE sponsor (not the pool sentinel)', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = async () => {
            await unboundIntentHooks.at(-1)({
                txId: '00coords'.padEnd(64, '0'), txHash: H('00coords'.padEnd(64, '0')), contractAddress: 'dd'.repeat(32), circuits: ['anchorContentRoot'], note: 'backing-Q', sponsorAccountId: 'acct-pool-1'
            });
            return { txId: '00coords'.padEnd(64, '0'), txHash: H('00coords'.padEnd(64, '0')), circuits: ['anchorContentRoot'], contractAddress: 'dd'.repeat(32), note: 'backing-Q' };
        };
        // allow-list names a DIFFERENT contract/circuit first: the row must carry what was inspected, not the list head
        await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL, allowedContracts: ['aa'.repeat(32), 'dd'.repeat(32)], allowedCircuits: ['attest', 'anchorContentRoot'] }, jobRow('j', { sessionId: PLATFORM_POOL_SENTINEL, requestedBy: 'u' }));
        const insert: any = dbWrites.find((q) => q?.INSERT);
        const row = insert.INSERT.entries[0];
        expect(row.contractAddress).toBe('dd'.repeat(32));
        expect(row.circuit).toBe('anchorContentRoot');
        expect(row.finalizedTxData).toBeUndefined(); // public snapshot field untouched
        const coords = JSON.parse(row.submitIntentData);
        expect(coords).toMatchObject({ feeSponsor: 'pool-1', sponsorAccountId: 'acct-pool-1', circuits: ['anchorContentRoot'], contractAddress: 'dd'.repeat(32), note: 'backing-Q' });
        expect(coords.feeSponsor).not.toBe(PLATFORM_POOL_SENTINEL);
    });

    test('when the job transition fails inside the attempt transaction, NOTHING is persisted and the intent is nacked', async () => {
        // Row, reservation and job transition are one transaction: a lost lease rolls the row
        // back, no pending row to close, no rejected identifier to report, the job failed before its first boundary.
        setup();
        const proc = processorOf('sponsorUnbound');
        vi.mocked(reportBroadcastOn as any).mockRejectedValueOnce(new Error('Lease lost before markJobBroadcastOn(j)'));
        unboundWorkerImpl.fn = async () => {
            // the worker: announce -> the hook throws -> the worker nacks and does not broadcast
            await unboundIntentHooks.at(-1)({ txId: '00nack'.padEnd(64, '0'), txHash: H('00nack'.padEnd(64, '0')) });
            throw new Error('unreachable: the hook must have thrown');
        };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [] }, jobRow('j', { sessionId: 'sponsor-1', requestedBy: 'u' })))
            .rejects.toThrow(/Lease lost/);
        expect(dbWrites.filter((q) => q?.INSERT).length).toBe(0);
        expect(dbWrites.filter((q) => q?.UPDATE).length).toBe(0);
        expect(boundaryCalls.filter((c) => c[0] === 'submitted').length).toBe(0);
        expect(boundaryCalls.filter((c) => c[0] === 'rejected').length).toBe(0);
    });
});

// A sponsored deploy reserves the grant's lifetime budget at the submit-intent, before the ack that
// lets the worker broadcast: exhausted budget = nack, a rejected attempt refunds, success records the address.
describe('sponsored deploy budget is reserved at the submit-intent', () => {
    const NEW_ADDR = 'cc'.repeat(32);
    const withDeployIntent = (n: number, address = NEW_ADDR) => async () => {
        const hook = unboundIntentHooks.at(-1);
        const txId = `00deploy${n}`.padEnd(64, '0');
        try {
            await hook({ txId, txHash: H(txId), contractAddress: address, circuits: ['<deploy>'], note: 'b', sponsorAccountId: 'acct-sponsor-1', deployed: [address] });
        } catch (e) {
            // a nack: no broadcast, the reason travels
            throw new Error(`submit-intent rejected by the main thread: ${(e as Error).message}`, { cause: e });
        }
        return { txId, txHash: H(txId), circuits: ['<deploy>'], contractAddress: address, note: 'b', deployed: [address] };
    };
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_RETRIES', '0');
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_BACKOFF_MS', '0');
        sponsorPerSession();
    });

    test('the attempt row and the reservation are ONE transaction; the row carries grant + deployed addresses', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = withDeployIntent(1);
        await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' }));
        expect(fakeDb.tx).toHaveBeenCalledTimes(1);
        // the reservation ran on the transaction's runner, not on the service
        const runner = grantBudget.reserve.mock.calls[0][0];
        expect(runner).not.toBe(fakeDb);
        expect(typeof runner.run).toBe('function');
        const insert: any = dbWrites.find((q) => q?.INSERT);
        const row = insert.INSERT.entries[0];
        expect(row.actionType).toBe('DEPLOY');
        const coords = JSON.parse(row.submitIntentData);
        expect(coords.deployed).toEqual([NEW_ADDR]);
        expect(coords.deployReservation).toEqual({ grantId: 'grant-1', count: 1 });
    });

    // The deploy is on chain. Closing its attempt row or building again would lose it or pay twice.
    test('a failure of the bookkeeping after a landed deploy is not handled as a failed attempt', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        const worker = vi.fn(withDeployIntent(1));
        unboundWorkerImpl.fn = worker;
        grantBudget.record.mockRejectedValueOnce(new Error('database is locked'));
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/bookkeeping after a landed transaction failed: database is locked/);
        expect(worker).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(dbWrites.filter((q: any) => q?.UPDATE))).not.toMatch(/REJECTED/);
    });

    // The worker went away after the announcement. Nothing proves the deploy is in no block.
    test('a failure after the announcement without proof of exclusion keeps the attempt row open and the reservation booked', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        const worker = vi.fn(async () => {
            const txId = '00deploy9'.padEnd(64, '0');
            await unboundIntentHooks.at(-1)({ txId, txHash: H(txId), contractAddress: NEW_ADDR, circuits: ['<deploy>'], note: 'b', sponsorAccountId: 'acct-sponsor-1', deployed: [NEW_ADDR] });
            throw new Error('wallet-worker exited (code=1) with in-flight calls');
        });
        unboundWorkerImpl.fn = worker;
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/wallet-worker exited/);
        expect(worker).toHaveBeenCalledTimes(1);
        expect(dbWrites.filter((q: any) => q?.UPDATE)).toEqual([]);
        expect(deployRefunds()).toEqual([]);
        expect(boundaryCalls.filter((c) => c[0] === 'rejected')).toEqual([]);
    });

    test('the reconciliation finalizer records the deployed address from the attempt row (no process memory needed)', async () => {
        setup();
        const finalize = finalizerOf('sponsorUnbound');
        expect(finalizerOf('sponsorFinalized')).toBe(finalize);
        const job = jobRow('j', { kind: 'sponsorUnbound', sessionId: 'sponsor-1', submissionId: 'sub-1', txId: '00late'.padEnd(64, '0') });
        const attempt = {
            ID: 'sub-1', txId: '00late'.padEnd(64, '0'), contractAddress: NEW_ADDR,
            submitIntentData: JSON.stringify({ feeSponsor: 'sponsor-1', circuits: ['<deploy>'], contractAddress: NEW_ADDR, deployed: [NEW_ADDR], deployReservation: { grantId: 'grant-1', count: 1 } })
        };
        const out = await runFinalizer(finalize, { op: 'sponsorUnbound', grantId: 'grant-1', sponsorSessionId: 'sponsor-1' }, job,
            evidenceFromAttempt(job, attempt, { blockHeight: 7, txHash: H('00late'.padEnd(64, '0')) }), fakeDb);
        expect(grantBudget.record).toHaveBeenCalledWith(expect.anything(), 'grant-1', [NEW_ADDR]);
        expect(out).toEqual({
            txId: '00late'.padEnd(64, '0'), txHash: H('00late'.padEnd(64, '0')), circuits: ['<deploy>'], contractAddress: NEW_ADDR, deployed: [NEW_ADDR], feeSponsor: 'sponsor-1'
        });
        // a plain call reconciles without touching any grant
        grantBudget.record.mockClear();
        const plainJob = jobRow('j2', { kind: 'sponsorUnbound', sessionId: 'sponsor-1', submissionId: 'sub-2', txId: '00plain'.padEnd(64, '0') });
        const plain = await runFinalizer(finalize, { op: 'sponsorUnbound', grantId: 'grant-1', sponsorSessionId: 'sponsor-1' }, plainJob,
            evidenceFromAttempt(plainJob, { ID: 'sub-2', submitIntentData: JSON.stringify({ circuits: ['attest'], contractAddress: 'dd'.repeat(32) }) }, { blockHeight: 7 }), fakeDb);
        expect(grantBudget.record).not.toHaveBeenCalled();
        expect(plain).not.toHaveProperty('deployed');
    });

    // A maintenance update reserves its own budget in the same transaction as its attempt row.
    const withMaintenanceIntent = (address = NEW_ADDR) => async () => {
        const hook = unboundIntentHooks.at(-1);
        const txId = '00maint'.padEnd(64, '0');
        try {
            await hook({ txId, txHash: H(txId), contractAddress: address, circuits: ['<maintenance>'], note: 'b', sponsorAccountId: 'acct-sponsor-1', maintained: [address] });
        } catch (e) {
            throw new Error(`submit-intent rejected by the main thread: ${(e as Error).message}`, { cause: e });
        }
        return { txId, txHash: H(txId), circuits: ['<maintenance>'], contractAddress: address, note: 'b', maintained: [address] };
    };

    test('a maintenance update reserves the maintenance budget, not the deploy budget, and the row names it', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = withMaintenanceIntent();
        await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' }));
        expect(grantBudget.reserveMaintenance).toHaveBeenCalledWith(expect.anything(), 'grant-1', 1);
        expect(grantBudget.reserve).not.toHaveBeenCalled();
        const row = (dbWrites.find((q) => q?.INSERT) as any).INSERT.entries[0];
        expect(JSON.parse(row.submitIntentData)).toMatchObject({ maintained: [NEW_ADDR], maintenanceReservation: { grantId: 'grant-1', count: 1 } });
    });

    test('an exhausted maintenance budget nacks the intent', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        grantBudget.reserveMaintenance.mockResolvedValue(false);
        unboundWorkerImpl.fn = withMaintenanceIntent();
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/maintenance budget of the grant is exhausted/);
        expect(boundaryCalls.filter((c) => c[0] === 'submitted').length).toBe(0);
    });

    test('reserves BEFORE the boundary is crossed and records the address after inclusion', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        const order: string[] = [];
        grantBudget.reserve.mockImplementation(async () => { order.push('reserve'); return true; });
        vi.mocked(reportBroadcastOn).mockImplementationOnce(async (_runner: any, h: any) => { order.push('submitted'); boundaryCalls.push(['submitted', h]); });
        unboundWorkerImpl.fn = withDeployIntent(1);
        const out: any = await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' }));
        expect(grantBudget.reserve).toHaveBeenCalledWith(expect.anything(), 'grant-1', 1);
        expect(order).toEqual(['reserve', 'submitted']);
        expect(out.deployed).toEqual([NEW_ADDR]);
        expect(grantBudget.record).toHaveBeenCalledWith(expect.anything(), 'grant-1', [NEW_ADDR]);
        expect(deployRefunds()).toEqual([]);
    });

    test('an exhausted budget nacks the intent: nothing broadcast, no attempt row, no failover, no record', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        setup();
        const proc = processorOf('sponsorUnbound');
        grantBudget.reserve.mockResolvedValue(false);
        let attempts = 0;
        unboundWorkerImpl.fn = async () => { attempts++; return withDeployIntent(attempts)(); };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: PLATFORM_POOL_SENTINEL, allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { sessionId: PLATFORM_POOL_SENTINEL, requestedBy: 'u' })))
            .rejects.toThrow(/deploy budget of the grant is exhausted/);
        expect(attempts).toBe(1); // a policy fact, not a sponsor-health failure: no failover to pool-2
        expect(boundaryCalls.filter((c) => c[0] === 'submitted')).toHaveLength(0);
        expect(dbWrites.filter((q) => q?.INSERT)).toHaveLength(0);
        expect(grantBudget.record).not.toHaveBeenCalled();
        expect(deployRefunds()).toEqual([]);
    });

    test('a pre-inclusion reject after the reservation gives the budget back', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = async () => {
            await withDeployIntent(1)();
            throw new Error('Transaction submission error <- RpcError: 1010: Invalid Transaction: Custom error: 196');
        };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/196/);
        expect(grantBudget.reserve).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(deployRefunds())).toBe(JSON.stringify([deployRefund('grant-1', 1)]));
        expect(grantBudget.record).not.toHaveBeenCalled();
    });

    test('row, reservation and job transition are one transaction: a lost lease rolls all of it back', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        vi.mocked(reportBroadcastOn as any).mockRejectedValueOnce(new Error('Lease lost before markJobBroadcastOn(j)'));
        unboundWorkerImpl.fn = withDeployIntent(1);
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/Lease lost/);
        // the reservation ran inside the transaction that was rolled back ...
        expect(grantBudget.reserve).toHaveBeenCalledTimes(1);
        // ... so nothing reached the database and nothing needs a refund
        expect(dbWrites.filter((q) => q?.INSERT)).toHaveLength(0);
        expect(deployRefunds()).toEqual([]);
        expect(grantBudget.record).not.toHaveBeenCalled();
    });

    test('closing a rejected attempt refunds in the SAME transaction as the row update', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = async () => {
            await withDeployIntent(1)();
            throw new Error('Transaction submission error <- RpcError: 1010: Invalid Transaction: Custom error: 196');
        };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/196/);
        expect(fakeDb.tx).toHaveBeenCalledTimes(2); // the attempt, then its close + refund
        const [refund] = deployRefunds();
        const closedRow = dbWrites.find((q) => q?.UPDATE && JSON.stringify(q).includes('REJECTED'));
        expect(closedRow).toBeDefined();
        expect(stagedOn.get(refund)).toBeDefined();
        expect(stagedOn.get(refund)).toBe(stagedOn.get(closedRow));
    });

    test('row close, refund and the job hash-CAS commit in ONE transaction', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = async () => {
            await withDeployIntent(1)();
            throw new Error('Transaction submission error <- RpcError: 1010: Invalid Transaction: Custom error: 196');
        };
        await expect(proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })))
            .rejects.toThrow(/196/);
        const rejected = boundaryCalls.filter((c) => c[0] === 'rejected');
        expect(rejected).toHaveLength(1);
        // the hash-CAS ran on the same staged runner as the refund, not on the service
        expect(rejected[0][1].runner).not.toBe(fakeDb);
        expect(stagedOn.get(deployRefunds()[0])).toBe(rejected[0][1].runner);
        expect(rejected[0][1].txId).toBe('00deploy1'.padEnd(64, '0'));
    });

    test('when closing a rejected attempt fails for good, the retry loop STOPS instead of rebuilding on an open attempt', async () => {
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_RETRIES', '2');
        setup();
        const proc = processorOf('sponsorUnbound');
        vi.mocked(reportSubmissionRejectedOn as any).mockRejectedValue(new Error('Lease lost (or hash already moved) before markJobSubmissionRejectedOn(j)'));
        let attempts = 0;
        unboundWorkerImpl.fn = async () => {
            attempts++;
            await withDeployIntent(attempts)();
            throw new Error('Transaction submission error <- RpcError: 1010: Invalid Transaction: Custom error: 196');
        };
        const failure: any = await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' })).catch((e) => e);
        expect(failure).toBeInstanceOf(Error);
        expect(failure.message).toMatch(/could not be committed/);
        // the persisted marker the settle pass looks for, with its details
        expect(failure.code).toBe('REJECTED_ATTEMPT_BOOKKEEPING_PENDING');
        expect(failure.details).toMatchObject({ txId: '00deploy1'.padEnd(64, '0'), grantId: 'grant-1', refund: 1 });
        expect(failure.details.submissionId).toMatch(/[0-9a-f-]{36}/);
        expect(attempts).toBe(1); // no rebuild after a failed close
        // the close transaction was rolled back: no REJECTED row update reached the database
        expect(JSON.stringify(dbWrites.filter((q) => q?.UPDATE))).not.toMatch(/REJECTED/);
    });

    test('a plain call under a deploy-capable grant reserves nothing', async () => {
        setup();
        const proc = processorOf('sponsorUnbound');
        unboundWorkerImpl.fn = async () => {
            const hook = unboundIntentHooks.at(-1);
            await hook({ txId: '00call'.padEnd(64, '0'), txHash: H('00call'.padEnd(64, '0')), contractAddress: 'dd'.repeat(32), circuits: ['attest'], note: 'b', deployed: [] });
            return { txId: '00call'.padEnd(64, '0'), txHash: H('00call'.padEnd(64, '0')), circuits: ['attest'], contractAddress: 'dd'.repeat(32), note: 'b', deployed: [] };
        };
        await proc({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', allowedContracts: [], allowedCircuits: [], allowDeploy: true, grantId: 'grant-1' }, jobRow('j', { requestedBy: 'u' }));
        expect(grantBudget.reserve).not.toHaveBeenCalled();
        expect(grantBudget.record).not.toHaveBeenCalled();
    });
});

describe('sponsorSwap', () => {
    const T1 = 'ab'.repeat(32);
    const T2 = 'cd'.repeat(32);
    const closed = { allowedContracts: [], allowedCircuits: [], allowedTokenTypes: [], allowDeploy: true };
    const HALVES = { makerHalfB64: TX_A, takerHalfB64: TX_B };
    const swapTerms = { gives: { tokenType: T1, amount: '10' }, wants: { tokenType: T2, amount: '3' } };

    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1');
        // The action reads the floor from the environment, the executor through the policy module.
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_SWAPS', 'true');
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_TOKEN_TYPES', `${T1},${T2}`);
        platform.policy = { ...closed, allowedTokenTypes: [T1, T2], allowSwaps: true };
        unboundWorkerImpl.fn = async () => ({ txId: '00cc', txHash: H('00cc'), circuits: ['<swap>'], contractAddress: '', note: 'b', swap: swapTerms });
        describeImpl.half = async () => ({ gives: { tokenType: T1, amount: '10' }, wants: { tokenType: T2, amount: '3' }, bound: false, inputs: 1, nullifiers: [] });
    });

    test('the halves are checked before a job exists: the taker half always, the maker half unless it is from the board', async () => {
        const srv = setup();
        const checked: string[] = [];
        describeImpl.half = async (args: any) => { checked.push(args.halfB64); if (args.halfB64 === TX_B) throw new Error('refusing to sponsor: the half is not a proven transaction (3B)'); return { gives: { tokenType: T1, amount: '10' }, wants: { tokenType: T2, amount: '3' }, bound: false, inputs: 1, nullifiers: [] }; };
        const direct = fakeRequest({ ...HALVES });
        await srv.handlers['sponsorSwap'](direct);
        expect(direct.reject).toHaveBeenCalledWith(400, expect.stringMatching(/not a proven transaction/));
        expect(checked).toEqual([TX_A, TX_B]);
        expect(startJobCalls).toHaveLength(0);

        checked.length = 0;
        describeImpl.half = async (args: any) => { checked.push(args.halfB64); return { gives: { tokenType: T1, amount: '10' }, wants: { tokenType: T2, amount: '3' }, bound: true, inputs: 1, nullifiers: [] }; };
        board.row = { ID: 'offer-1', offer: TX_A, status: 'open', expiresAt: null };
        const viaBoard = fakeRequest({ offerId: 'offer-1', takerHalfB64: TX_B });
        await srv.handlers['sponsorSwap'](viaBoard);
        expect(viaBoard.reject).not.toHaveBeenCalled();
        expect(checked).toEqual([TX_B]);
        expect(startJobCalls).toHaveLength(1);
    });

    test('both halves are required', async () => {
        const srv = setup();
        const a = fakeRequest({ ...HALVES, makerHalfB64: '' });
        await srv.handlers['sponsorSwap'](a);
        expect(a.reject).toHaveBeenCalledWith(400, 'makerHalfB64 is required');
        const b = fakeRequest({ ...HALVES, takerHalfB64: undefined });
        await srv.handlers['sponsorSwap'](b);
        expect(b.reject).toHaveBeenCalledWith(400, 'takerHalfB64 is required');
        expect(startJobCalls).toHaveLength(0);
    });

    test('starts a job on the unbound channel that carries the halves and no policy of its own', async () => {
        const srv = setup();
        const req = fakeRequest(HALVES);
        await srv.handlers['sponsorSwap'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(startJobCalls).toHaveLength(1);
        expect(startJobCalls[0]).toMatchObject({ kind: 'sponsorSwap', sessionId: PLATFORM_POOL_SENTINEL, commandVersion: 1, encryptCommand: true });
        expect(startJobCalls[0].command).toEqual({ op: 'sponsorUnbound', swap: { makerHalfB64: TX_A, takerHalfB64: TX_B }, sponsorSessionId: PLATFORM_POOL_SENTINEL, grantId: undefined });
        expect(processorVersionsOf('sponsorSwap')).toEqual([1]);
        // keyed on both halves: the same maker half with another taker half is another job
        const other = fakeRequest({ ...HALVES, takerHalfB64: TX_A });
        await srv.handlers['sponsorSwap'](other);
        expect(startJobCalls[1].request.contentHash).not.toBe(startJobCalls[0].request.contentHash);
    });

    test('takes a half as offer file text or as base64; the job carries base64 either way', async () => {
        const srv = setup();
        const text = await encodeOfferFile(new Uint8Array(Buffer.from(TX_A, 'base64')));
        const req = fakeRequest({ ...HALVES, makerHalfB64: text.toUpperCase() });
        await srv.handlers['sponsorSwap'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(startJobCalls[0].command.swap).toEqual({ makerHalfB64: TX_A, takerHalfB64: TX_B });
        // the same halves in the other form are the same job
        await srv.handlers['sponsorSwap'](fakeRequest(HALVES));
        expect(startJobCalls[1].request.contentHash).toBe(startJobCalls[0].request.contentHash);
    });

    test('a damaged offer file is 400 naming the half, before anything else', async () => {
        const srv = setup();
        const text = await encodeOfferFile(new Uint8Array(Buffer.from(TX_A, 'base64')));
        const damaged = fakeRequest({ ...HALVES, takerHalfB64: text.slice(0, -1) + (text.at(-1) === 'q' ? 'p' : 'q') });
        await srv.handlers['sponsorSwap'](damaged);
        expect(damaged.reject).toHaveBeenCalledWith(400, 'takerHalfB64: not a valid offer file: Invalid checksum');
        const neither = fakeRequest({ ...HALVES, makerHalfB64: 'hello world!' });
        await srv.handlers['sponsorSwap'](neither);
        expect(neither.reject).toHaveBeenCalledWith(400, 'makerHalfB64: neither an offer file nor base64');
        expect(startJobCalls).toHaveLength(0);
    });

    test('refuses before a job exists while the platform sponsors no swaps or no token type', async () => {
        const srv = setup();
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_SWAPS', undefined);
        const noSwaps = fakeRequest(HALVES);
        await srv.handlers['sponsorSwap'](noSwaps);
        expect(noSwaps.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'SPONSOR_POLICY_EMPTY', message: expect.stringMatching(/swaps are not sponsored here/) }));
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_SWAPS', 'true');
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_TOKEN_TYPES', undefined);
        const noTypes = fakeRequest(HALVES);
        await srv.handlers['sponsorSwap'](noTypes);
        expect(noTypes.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'SPONSOR_POLICY_EMPTY', message: expect.stringMatching(/none is sponsored for this caller/) }));
        expect(startJobCalls).toHaveLength(0);
    });

    test('names the maker half by offerId: the board\'s half fills, a closed or unknown offer is refused first', async () => {
        const srv = setup();
        board.row = { ID: 'offer-1', offer: TX_A, status: 'open', expiresAt: null };
        const req = fakeRequest({ takerHalfB64: TX_B, offerId: 'offer-1' });
        await srv.handlers['sponsorSwap'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(startJobCalls[0].command.swap).toEqual({ makerHalfB64: TX_A, takerHalfB64: TX_B, offerId: 'offer-1' });

        const both = fakeRequest({ makerHalfB64: TX_A, takerHalfB64: TX_B, offerId: 'offer-1' });
        await srv.handlers['sponsorSwap'](both);
        expect(both.reject).toHaveBeenCalledWith(400, 'makerHalfB64 and offerId: one or the other');
        const unknown = fakeRequest({ takerHalfB64: TX_B, offerId: 'offer-9' });
        await srv.handlers['sponsorSwap'](unknown);
        expect(unknown.reject).toHaveBeenCalledWith(404, 'swap offer not found');
        board.row = { ID: 'offer-1', offer: TX_A, status: 'filled', expiresAt: null };
        const filled = fakeRequest({ takerHalfB64: TX_B, offerId: 'offer-1' });
        await srv.handlers['sponsorSwap'](filled);
        expect(filled.reject).toHaveBeenCalledWith(409, 'swap offer is filled');
        board.row = { ID: 'offer-1', offer: TX_A, status: 'open', expiresAt: '2001-01-01T00:00:00.000Z' };
        const expired = fakeRequest({ takerHalfB64: TX_B, offerId: 'offer-1' });
        await srv.handlers['sponsorSwap'](expired);
        expect(expired.reject).toHaveBeenCalledWith(409, 'swap offer is expired');
        expect(startJobCalls).toHaveLength(1);
    });

    test('a repeated idempotencyKey gets the job it started, also after that job filled the offer', async () => {
        const srv = setup();
        board.row = { ID: 'offer-1', offer: TX_A, status: 'filled', expiresAt: null, wantsType: T2, wantsAmount: '3' };
        const take = () => fakeRequest({ takerHalfB64: TX_B, offerId: 'offer-1', idempotencyKey: 'take-1' });
        // The key names the job that landed and filled the offer.
        fakeDbRows.next = { status: 'succeeded' };
        vi.mocked(startJob).mockImplementationOnce(async (args: any) => { startJobCalls.push(args); return { jobId: 'job-first', status: 'succeeded', deduplicated: true, result: { txId: '00aa' }, originalRequest: args.request }; });
        const repeat = take();
        const out = await srv.handlers['sponsorSwap'](repeat);
        expect(repeat.reject).not.toHaveBeenCalled();
        // The earlier job's result and stored request stay on the server.
        expect(out).toStrictEqual({ jobId: 'job-first', status: 'succeeded', deduplicated: true, sessionId: PLATFORM_POOL_SENTINEL });
        // Same halves as the first call, so `startJob` sees the same payload. Nothing of a new take ran.
        expect(startJobCalls[0].command.swap).toEqual({ makerHalfB64: TX_A, takerHalfB64: TX_B, offerId: 'offer-1' });
        expect(expireSwapOffers).not.toHaveBeenCalled();
        expect(walletDescribeSwapHalf).not.toHaveBeenCalled();

        // No job under the key, or one that failed and released it: this is a new take of a closed offer.
        for (const earlier of [null, { status: 'failed' }]) {
            fakeDbRows.next = earlier;
            const fresh = take();
            await srv.handlers['sponsorSwap'](fresh);
            expect(fresh.reject).toHaveBeenCalledWith(409, 'swap offer is filled');
        }
        expect(startJobCalls).toHaveLength(1);
    });

    test('a repeated key whose job failed in the meantime starts no unchecked job: 503, retry', async () => {
        const srv = setup();
        board.row = { ID: 'offer-1', offer: TX_A, status: 'filled', expiresAt: null, wantsType: T2, wantsAmount: '3' };
        fakeDbRows.next = { status: 'running' };
        // `startJob` found the key released and began a new job.
        vi.mocked(startJob).mockImplementationOnce(async (args: any) => { startJobCalls.push(args); return { jobId: 'job-new', status: 'pending', deduplicated: false }; });
        const req = fakeRequest({ takerHalfB64: TX_B, offerId: 'offer-1', idempotencyKey: 'take-1' });
        await srv.handlers['sponsorSwap'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'JOB_ADMISSION_BUSY', status: 503, retryable: true }));
    });

    test('a grant pays the value of a take once: the repeat under the same key takes no budget', async () => {
        const srv = setup();
        board.row = { ID: 'offer-1', offer: TX_A, status: 'open', expiresAt: null, wantsType: T2, wantsAmount: '3' };
        const take = () => grantReq({ takerHalfB64: TX_B, offerId: 'offer-1', idempotencyKey: 'take-2' });
        // The reads of a grant's call: the job that keeps the user's key, then the job under the scoped key.
        const jobUnderKey = (job: unknown) => {
            fakeDb.run.mockImplementationOnce(async () => null).mockImplementationOnce(async () => job);
        };
        jobUnderKey(null);
        const first = take();
        await srv.handlers['sponsorSwap'](first);
        expect(grantBudget.consumeValue).toHaveBeenCalledTimes(1);
        expect(grantBudget.consumeValue).toHaveBeenCalledWith(fakeDb, first, 'g1', T2, 3n);

        jobUnderKey({ status: 'pending' });
        await srv.handlers['sponsorSwap'](take());
        expect(grantBudget.consumeValue).toHaveBeenCalledTimes(1);
    });

    test('the rate class is counted before the board is read or written', async () => {
        const srv = setup();
        board.row = { ID: 'offer-1', offer: TX_A, status: 'open', expiresAt: null, wantsType: T2, wantsAmount: '3' };
        vi.stubEnv('NIGHTGATE_SPONSOR_RATE_LIMIT', '1');
        const asLooper = () => fakeRequest({ takerHalfB64: TX_B, offerId: 'offer-1' }, { user: { id: 'looping-user' } });
        await srv.handlers['sponsorSwap'](asLooper());
        vi.mocked(expireSwapOffers).mockClear();
        vi.mocked(loadSwapOffer).mockClear();
        fakeDb.run.mockClear();
        const refused = asLooper();
        await srv.handlers['sponsorSwap'](refused);
        expect(refused.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limit/i));
        expect(expireSwapOffers).not.toHaveBeenCalled();
        expect(loadSwapOffer).not.toHaveBeenCalled();
        expect(fakeDb.run).not.toHaveBeenCalled();
    });

    test('a landed swap closes the offer it filled and the halves sharing its nullifiers', async () => {
        setup();
        board.row = { ID: 'offer-1', status: 'open' };
        const N = ['11'.repeat(32), '22'.repeat(32)];
        unboundWorkerImpl.fn = async () => ({ txId: '00ee', txHash: H('00ee'), circuits: ['<swap>'], contractAddress: '', note: 'b', swap: swapTerms, nullifiers: N });
        const proc = processorOf('sponsorSwap');
        const executed = await proc({ op: 'sponsorUnbound', swap: { makerHalfB64: TX_A, takerHalfB64: TX_B, offerId: 'offer-1' }, sponsorSessionId: 'sponsor-1' }, jobRow('j', { kind: 'sponsorSwap', requestedBy: 'u' }));
        expect(board.closed).toEqual([{ id: 'offer-1', status: 'filled', txHash: H('00ee') }]);
        expect(board.byNullifier).toEqual([{ nullifiers: N, txHash: H('00ee') }]);
        // The intent carries the nullifiers, so a reconciled attempt closes the same rows. The offer comes from the command.
        const intentCall = unboundIntentHooks.at(-1);
        dbWrites.length = 0;
        await intentCall({ txId: '00ee', txHash: H('00ee'), circuits: ['<swap>'], contractAddress: '', note: 'b', nullifiers: N, swap: swapTerms });
        const row = dbWrites.find((q: any) => q?.INSERT)?.INSERT?.entries?.[0];
        expect(JSON.parse(row.submitIntentData)).toMatchObject({ nullifiers: N, swap: swapTerms });

        board.closed.length = 0; board.byNullifier.length = 0;
        const job = jobRow('j-rec', { kind: 'sponsorSwap', sessionId: 'sponsor-1', submissionId: 'sub-swap', txId: '00ee' });
        const reconciled = await runFinalizer(finalizerOf('sponsorSwap'),
            { op: 'sponsorUnbound', swap: { makerHalfB64: TX_A, takerHalfB64: TX_B, offerId: 'offer-1' }, sponsorSessionId: 'sponsor-1' }, job,
            evidenceFromAttempt(job, { ID: 'sub-swap', submitIntentData: row.submitIntentData }, { blockHeight: 9, txHash: H('00ee') }), fakeDb);
        expect(board.closed).toEqual([{ id: 'offer-1', status: 'filled', txHash: H('00ee') }]);
        expect(board.byNullifier).toEqual([{ nullifiers: N, txHash: H('00ee') }]);
        // The executor's result and the finalizer's are the same.
        expect(reconciled).toEqual(executed);
    });

    test('a take waiting in the queue is stopped when its offer was retired: nothing is proven, nothing is sent', async () => {
        setup();
        board.row = { ID: 'offer-1', status: 'retired' };
        const proc = processorOf('sponsorSwap');
        await expect(proc({ op: 'sponsorUnbound', swap: { makerHalfB64: TX_A, takerHalfB64: TX_B, offerId: 'offer-1' }, sponsorSessionId: 'sponsor-1' }, jobRow('j-r', { kind: 'sponsorSwap', requestedBy: 'u' })))
            .rejects.toThrow('swap offer offer-1 is retired, so the swap was not sent');
        expect(unboundWorkerCalls).toEqual([]);
    });

    test('an offer retired while the swap is being built stops it at the last moment before the send', async () => {
        setup();
        board.row = { ID: 'offer-1', status: 'open' };
        const proc = processorOf('sponsorSwap');
        // The worker asks to send. The poster retired in the meantime, so the server refuses and no attempt is recorded.
        unboundWorkerImpl.fn = async () => {
            board.row = { ID: 'offer-1', status: 'retired' };
            dbWrites.length = 0;
            await unboundIntentHooks.at(-1)({ txId: '00ff', txHash: H('00ff'), circuits: ['<swap>'] });
            return { txId: '00ff', txHash: H('00ff'), circuits: ['<swap>'], contractAddress: '', note: 'b', swap: swapTerms };
        };
        await expect(proc({ op: 'sponsorUnbound', swap: { makerHalfB64: TX_A, takerHalfB64: TX_B, offerId: 'offer-1' }, sponsorSessionId: 'sponsor-1' }, jobRow('j-l', { kind: 'sponsorSwap', requestedBy: 'u' })))
            .rejects.toThrow('swap offer offer-1 is retired, so the swap was not sent');
        expect(dbWrites.some((q: any) => q?.INSERT)).toBe(false);
    });

    test('the executor hands the worker the halves under the policy in force when the job runs', async () => {
        setup();
        const proc = processorOf('sponsorSwap');
        const out: any = await proc({ op: 'sponsorUnbound', swap: { makerHalfB64: TX_A, takerHalfB64: TX_B }, sponsorSessionId: 'sponsor-1' }, jobRow('j', { kind: 'sponsorSwap', requestedBy: 'u' }));
        expect(unboundWorkerCalls).toHaveLength(1);
        expect(unboundWorkerCalls[0]).toMatchObject({ swap: { makerHalfB64: TX_A, takerHalfB64: TX_B }, allowSwaps: true, allowedTokenTypes: [T1, T2] });
        expect(unboundWorkerCalls[0]).not.toHaveProperty('unboundTxB64');
        expect(out).toMatchObject({ txId: '00cc', swap: swapTerms, feeSponsor: 'sponsor-1' });

        // closed after the job was queued: the worker is told so and refuses
        platform.policy = { ...closed, allowedTokenTypes: [T1, T2] };
        await proc({ op: 'sponsorUnbound', swap: { makerHalfB64: TX_A, takerHalfB64: TX_B }, sponsorSessionId: 'sponsor-1' }, jobRow('j2', { kind: 'sponsorSwap', requestedBy: 'u' }));
        expect(unboundWorkerCalls[1].allowSwaps).toBe(false);
    });
});

describe('sponsorTransfer', () => {
    const T1 = 'ab'.repeat(32);
    const NIGHT = '00'.repeat(32);
    const CREDIT = 'cc'.repeat(32);
    const TO = 'b2'.repeat(32);
    const closed = { allowedContracts: [], allowedCircuits: [], allowedTokenTypes: [], allowDeploy: true };
    const shielded = { bound: true, inputs: 1, outputs: 2, nullifiers: [] };
    const unshielded = (tokenType = NIGHT, amount = '10') => ({ bound: true, inputs: 1, outputs: 2, nullifiers: [], unshielded: { tokenType, amount, to: TO, night: tokenType === NIGHT } });
    const send = (tokenType: string, amount = '10') => fakeRequest({ transferTxB64: TX_A, tokenType, amount });

    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1');
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_TRANSFERS', 'true');
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_TOKEN_TYPES', T1);
        platform.policy = { ...closed, allowedTokenTypes: [T1], allowTransfers: true };
        describeImpl.transfer = async () => shielded;
    });

    test('a shielded transfer starts a job with the declared terms; its type must be listed', async () => {
        const srv = setup();
        const req = send(T1);
        await srv.handlers['sponsorTransfer'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(startJobCalls[0]).toMatchObject({ kind: 'sponsorTransfer', sessionId: PLATFORM_POOL_SENTINEL });
        expect(startJobCalls[0].command).toMatchObject({ op: 'sponsorUnbound', transfer: { txB64: TX_A, tokenType: T1, amount: '10' } });
        const unlisted = send(CREDIT);
        await srv.handlers['sponsorTransfer'](unlisted);
        expect(unlisted.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'SPONSOR_POLICY_EMPTY', message: expect.stringMatching(/not in allowedTokenTypes/) }));
        expect(startJobCalls).toHaveLength(1);
    });

    test('an amount above what a token can hold is refused before a job exists', async () => {
        const srv = setup();
        const most = send(T1, String(2n ** 128n - 1n));
        await srv.handlers['sponsorTransfer'](most);
        expect(most.reject).not.toHaveBeenCalledWith(400, expect.stringMatching(/Uint<128>/));
        const over = send(T1, String(2n ** 128n));
        await srv.handlers['sponsorTransfer'](over);
        expect(over.reject).toHaveBeenCalledWith(400, 'amount exceeds Uint<128>, the largest amount a token can have');
        expect(startJobCalls.filter(job => job.request?.amount === String(2n ** 128n))).toHaveLength(0);
    });

    test('a grant pays the value of a transfer once: the repeat under the same key takes no budget', async () => {
        const srv = setup();
        const pay = () => grantReq({ transferTxB64: TX_A, tokenType: T1, amount: '10', idempotencyKey: 'pay-1' });
        // The reads of a grant's call: the job that keeps the user's key, then the job under the scoped key.
        const jobUnderKey = (job: unknown) => {
            fakeDb.run.mockImplementationOnce(async () => null).mockImplementationOnce(async () => job);
        };
        grantBudget.consumeValue.mockClear();
        jobUnderKey(null);
        const first = pay();
        await srv.handlers['sponsorTransfer'](first);
        expect(grantBudget.consumeValue).toHaveBeenCalledTimes(1);
        expect(grantBudget.consumeValue).toHaveBeenCalledWith(fakeDb, first, 'g1', T1, 10n);

        jobUnderKey({ status: 'succeeded' });
        await srv.handlers['sponsorTransfer'](pay());
        expect(grantBudget.consumeValue).toHaveBeenCalledTimes(1);
    });

    test('a repeat whose earlier job failed meanwhile starts nothing and asks for a retry', async () => {
        const srv = setup();
        fakeDbRows.next = { status: 'running' };
        // The earlier job failed and freed the key between the read and the start, so startJob began a new one.
        vi.mocked(startJob).mockImplementationOnce(async (args: any) => { startJobCalls.push(args); return { jobId: 'job-2', status: 'pending', deduplicated: false }; });
        const req = fakeRequest({ transferTxB64: TX_A, tokenType: T1, amount: '10', idempotencyKey: 'pay-1' });
        await srv.handlers['sponsorTransfer'](req);
        expect(startJobCalls).toHaveLength(1);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'JOB_ADMISSION_BUSY', status: 503, message: expect.stringMatching(/failed just now; nothing was submitted/) }));
        expect(req.http.res.set).toHaveBeenCalledWith('Retry-After', '2');
    });

    test('an unshielded transfer shows its terms: a declaration that differs is 400 before a job exists', async () => {
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS', 'true');
        describeImpl.transfer = async () => unshielded();
        const srv = setup();
        const amount = send(NIGHT, '11');
        await srv.handlers['sponsorTransfer'](amount);
        expect(amount.reject).toHaveBeenCalledWith(400, `the transfer pays 10 of token type ${NIGHT}, declared were 11 of ${NIGHT}`);
        const type = send(T1);
        await srv.handlers['sponsorTransfer'](type);
        expect(type.reject).toHaveBeenCalledWith(400, expect.stringMatching(/declared were 10 of abab/));
        expect(startJobCalls).toHaveLength(0);
    });

    test('an unshielded transfer needs the right to move unshielded tokens; NIGHT needs no list entry', async () => {
        describeImpl.transfer = async () => unshielded();
        const srv = setup();
        const off = send(NIGHT);
        await srv.handlers['sponsorTransfer'](off);
        expect(off.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'SPONSOR_POLICY_EMPTY', message: expect.stringMatching(/unshielded transfers are not sponsored here/) }));
        expect(startJobCalls).toHaveLength(0);

        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS', 'true');
        const on = send(NIGHT);
        await srv.handlers['sponsorTransfer'](on);
        expect(on.reject).not.toHaveBeenCalled();
        expect(startJobCalls[0].command).toMatchObject({ op: 'sponsorUnbound', transfer: { txB64: TX_A, tokenType: NIGHT, amount: '10' } });
        expect(startJobCalls[0].request).toMatchObject({ tokenType: NIGHT, amount: '10' });
    });

    test('another unshielded token type must be listed for unshielded offers', async () => {
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS', 'true');
        describeImpl.transfer = async () => unshielded(CREDIT);
        const srv = setup();
        const unlisted = send(CREDIT);
        await srv.handlers['sponsorTransfer'](unlisted);
        expect(unlisted.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'SPONSOR_POLICY_EMPTY', message: expect.stringMatching(/neither NIGHT nor in allowedUnshieldedTokenTypes/) }));
        vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_UNSHIELDED_TOKEN_TYPES', CREDIT);
        const listed = send(CREDIT);
        await srv.handlers['sponsorTransfer'](listed);
        expect(listed.reject).not.toHaveBeenCalled();
        expect(startJobCalls).toHaveLength(1);
    });

    test('bytes that are no transfer answer 400 before a job exists', async () => {
        describeImpl.transfer = async () => { throw new Error('not a transfer: the transfer pays two addresses; a transfer pays one'); };
        const srv = setup();
        const req = send(NIGHT);
        await srv.handlers['sponsorTransfer'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/pays two addresses/));
        expect(startJobCalls).toHaveLength(0);
    });

    test('the executor hands the worker the transfer under the rights in force when the job runs', async () => {
        setup();
        platform.policy = { ...closed, allowTransfers: true, allowUnshieldedOffers: true, allowedUnshieldedTokenTypes: [CREDIT] };
        const terms = { tokenType: NIGHT, amount: '10', to: 'mn_addr_preview1x' };
        unboundWorkerImpl.fn = async () => ({ txId: '00dd', txHash: H('00dd'), circuits: ['<transfer>'], contractAddress: '', note: 'b', transfer: terms });
        const proc = processorOf('sponsorTransfer');
        const command = { op: 'sponsorUnbound', transfer: { txB64: TX_A, tokenType: NIGHT, amount: '10' }, sponsorSessionId: 'sponsor-1' };
        const out: any = await proc(command, jobRow('j', { kind: 'sponsorTransfer', requestedBy: 'u' }));
        expect(unboundWorkerCalls[0]).toMatchObject({ transfer: command.transfer, allowTransfers: true, allowUnshieldedOffers: true, allowedUnshieldedTokenTypes: [CREDIT] });
        expect(out).toMatchObject({ txId: '00dd', transfer: terms, feeSponsor: 'sponsor-1' });

        platform.policy = { ...closed, allowTransfers: true };
        await proc(command, jobRow('j2', { kind: 'sponsorTransfer', requestedBy: 'u' }));
        expect(unboundWorkerCalls[1].allowUnshieldedOffers).toBe(false);
    });
});

describe('minted token types are recorded on the grant', () => {
    const M = 'ef'.repeat(32);
    beforeEach(() => { vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined); });

    test('after a landed mint, on both channels; a job without a grant records nothing', async () => {
        setup();
        unboundWorkerImpl.fn = async () => ({ txId: '00dd', txHash: H('00dd'), circuits: ['mint'], contractAddress: 'c', note: 'b', minted: [M] });
        await processorOf('sponsorUnbound')({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', grantId: 'grant-1' }, jobRow('j', { kind: 'sponsorUnbound', requestedBy: 'u' }));
        expect(grantBudget.minted).toHaveBeenCalledWith(expect.anything(), 'grant-1', [M]);
        expect(unboundWorkerCalls[0]).toMatchObject({ unboundTxB64: TX_A });
        expect(unboundWorkerCalls[0]).not.toHaveProperty('swap');

        grantBudget.minted.mockClear();
        workerImpl.fn = async () => ({ txId: '00ee', txHash: H('00ee'), circuits: ['mint'], contractAddress: 'c', minted: [M] });
        await processorOf('sponsorFinalized')({ op: 'sponsorFinalized', finalizedTxB64: TX_A, sponsorSessionId: 'sponsor-1', grantId: 'grant-1' }, jobRow('j2', { kind: 'sponsorFinalized', requestedBy: 'u' }));
        expect(grantBudget.minted).toHaveBeenCalledWith(expect.anything(), 'grant-1', [M]);

        grantBudget.minted.mockClear();
        await processorOf('sponsorUnbound')({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1' }, jobRow('j3', { kind: 'sponsorUnbound', requestedBy: 'u' }));
        expect(grantBudget.minted).not.toHaveBeenCalled();
        workerImpl.fn = async () => ({ txId: '00aa', txHash: H('00aa'), circuits: ['attest'], contractAddress: 'c' });
        unboundWorkerImpl.fn = async () => ({ txId: '00bb', txHash: H('00bb'), circuits: ['attest'], contractAddress: 'c', note: 'b' });
    });

    test('the attempt row carries the types, and the reconciliation finalizer records them from it', async () => {
        setup();
        dbWrites.length = 0;
        unboundWorkerImpl.fn = async () => {
            await unboundIntentHooks.at(-1)({ txId: '00ff'.padEnd(64, '0'), txHash: H('00ff'.padEnd(64, '0')), contractAddress: 'c', circuits: ['mint'], minted: [M] });
            return { txId: '00ff'.padEnd(64, '0'), txHash: H('00ff'.padEnd(64, '0')), circuits: ['mint'], contractAddress: 'c', note: 'b', minted: [M] };
        };
        await processorOf('sponsorUnbound')({ op: 'sponsorUnbound', unboundTxB64: TX_A, sponsorSessionId: 'sponsor-1', grantId: 'grant-1' }, jobRow('j', { kind: 'sponsorUnbound', sessionId: 'sponsor-1', requestedBy: 'u' }));
        const row = dbWrites.map((q: any) => q?.INSERT?.entries?.[0]).find((e: any) => e?.submitIntentData);
        expect(JSON.parse(row.submitIntentData)).toMatchObject({ minted: [M], circuits: ['mint'] });
        unboundWorkerImpl.fn = async () => ({ txId: '00bb', txHash: H('00bb'), circuits: ['attest'], contractAddress: 'c', note: 'b' });

        grantBudget.minted.mockClear();
        const finalize = finalizerOf('sponsorSwap');
        expect(finalize).toBe(finalizerOf('sponsorUnbound'));
        const job = jobRow('j', { kind: 'sponsorUnbound', sessionId: 'sponsor-1', submissionId: 'sub-1', txId: '00ff'.padEnd(64, '0') });
        await runFinalizer(finalize, { op: 'sponsorUnbound', grantId: 'grant-1', sponsorSessionId: 'sponsor-1' }, job,
            evidenceFromAttempt(job, { ID: 'sub-1', submitIntentData: row.submitIntentData }, { blockHeight: 7, txHash: H('00ff'.padEnd(64, '0')) }), fakeDb);
        expect(grantBudget.minted).toHaveBeenCalledWith(expect.anything(), 'grant-1', [M]);
    });
});
