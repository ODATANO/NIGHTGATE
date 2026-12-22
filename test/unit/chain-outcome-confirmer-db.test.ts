/** confirmChainOutcomesViaIndexer writing chainStatus on a real CAP database. SQL never matches NULL with `IN`,
 *  while a JavaScript mock would, so a row whose chainStatus is NULL is checked here. */
import { test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import cds from '@sap/cds';
import {
    confirmChainOutcomesViaIndexer,
    reconcileBackgroundJobs,
    registerChainOutcomeConfirmer,
    declareJobKind,
    registerBackgroundJobReconciliationFinalizer,
    __resetForTests
} from '../../srv/submission/background-jobs';
import { createReconciliationFinalizers } from '../../srv/submission/finalizers/reconciliation';
import { JOB_KIND_TRAITS } from '../../srv/submission/job-kinds';
import { chainAbsent } from '../../srv/submission/chain-outcome-confirmer';
import { chainSegmentsOf, storedChainSegments } from '../../srv/submission/job-reconciliation';
import { parseJobJson } from '../../srv/submission/job-json';
import { jobRows } from '../fixtures/job-rows';
import { BackgroundJobs, SyncState, SyncState_, PendingSubmissions, AgentGrants, type PendingSubmission } from '#cds-models/midnight';

cds.test(__dirname + '/../..');

let db: cds.DatabaseService;
const GRANT_ROW = (ID: string, extra: Record<string, unknown> = {}) => ({
    ID, userId: 'op', sessionId: '00000000-0000-4000-8000-000000000001', tokenHash: 'h'.padEnd(64, 'h'),
    allowedActions: '[]', isActive: true, ...extra
});

beforeAll(async () => {
    await cds.connect.to('db');
    db = cds.db;
    // the kind table is declared at processor registration; this suite boots no processors
    for (const [kind, traits] of Object.entries(JOB_KIND_TRAITS)) declareJobKind(kind, traits);
});

// The sponsor kinds settle through their real finalizer. A contract call needs a compiled contract, so it gets one that names its evidence.
function registerFinalizers(): void {
    const unused = () => { throw new Error('not used by the sponsor finalizer'); };
    const { finalizeSponsoredSubmission } = createReconciliationFinalizers({
        db, contractResolver: unused, confirmedDisclosureLevel: unused, heightStamp: unused, notNewerThan: unused, reindexAfterSubmit: unused
    });
    for (const kind of ['sponsorFinalized', 'sponsorUnbound', 'sponsorSwap', 'sponsorTransfer']) registerBackgroundJobReconciliationFinalizer(kind, 1, finalizeSponsoredSubmission);
    registerBackgroundJobReconciliationFinalizer('submitContractCall', 1, async (_command, _job, evidence) => ({ txId: evidence.txId, circuits: evidence.circuits }));
}

const sponsorCommand = (op: 'sponsorUnbound' | 'sponsorFinalized', sponsorSessionId = 'sp-sess') => JSON.stringify({ op, sponsorSessionId });

beforeEach(async () => {
    __resetForTests();
    registerFinalizers();
    await db.run(cds.ql.DELETE.from(BackgroundJobs));
});

afterEach(() => {
    registerChainOutcomeConfirmer(null);
    __resetForTests();
});

test('advances both a pending and a legacy NULL-chainStatus leaf (real SQL NULL semantics)', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'job-pending', kind: 'submitContractCall', status: 'succeeded', txId: '0xpending', chainStatus: 'pending' },
        { ID: 'job-legacy',  kind: 'submitContractCall', status: 'succeeded', txId: '0xlegacy',  chainStatus: null }
    )));
    registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));

    const updated = await confirmChainOutcomesViaIndexer(db);

    // The row whose chainStatus is NULL updates too. An `IN (..., NULL)` guard would miss it.
    expect(updated).toBe(2);
    const rows = await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'chainStatus'));
    const byId = Object.fromEntries(rows.map((r) => [r.ID, r.chainStatus]));
    expect(byId['job-pending']).toBe('success');
    expect(byId['job-legacy']).toBe('success');
});

test('a reorg rollback during the indexer lookup refuses the commit; the next tick records the fresh outcome', async () => {
    await db.run(cds.ql.DELETE.from(SyncState_));
    await db.run(cds.ql.INSERT.into(SyncState).entries({ ID: 'SINGLETON', syncStatus: 'synced', reorgGeneration: 3 }));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'job-race', kind: 'submitContractCall', status: 'succeeded', txId: '00race', chainStatus: 'pending' }
    )));
    // The lookup answers with the OLD fork's block while a rollback bumps the generation.
    registerChainOutcomeConfirmer(async () => {
        await db.run(cds.ql.UPDATE.entity(SyncState).set({ reorgGeneration: 4 }).where({ ID: 'SINGLETON' }));
        return { status: 'success', blockHeight: 900, blockHash: '0xoldfork' };
    });
    expect(await confirmChainOutcomesViaIndexer(db)).toBe(0);
    let row = await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'job-race' }));
    expect(row).toMatchObject({ chainStatus: 'pending', blockHeight: null });
    // Same generation from here on: the fresh outcome commits.
    registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 901, blockHash: '0xnewfork' }));
    expect(await confirmChainOutcomesViaIndexer(db)).toBe(1);
    row = await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'job-race' }));
    expect(row).toMatchObject({ chainStatus: 'success', blockHeight: '901', blockHash: '0xnewfork' });
    await db.run(cds.ql.DELETE.from(SyncState_));
});

test('CAS no-op: does not overwrite a chainStatus resolved between the scan and the write', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'job-resolved', kind: 'submitContractCall', status: 'succeeded', txId: '0xresolved', chainStatus: 'pending' }
    )));
    // The row is resolved while the lookup runs, so the write must match no row.
    registerChainOutcomeConfirmer(async () => {
        await db.run(cds.ql.UPDATE.entity(BackgroundJobs).set({ chainStatus: 'success' }).where({ ID: 'job-resolved' }));
        return { status: 'failure', blockHeight: 4711 };
    });

    const updated = await confirmChainOutcomesViaIndexer(db);

    expect(updated).toBe(0);
    const row = await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'job-resolved' }));
    expect(row?.chainStatus).toBe('success');
});

test('settles every parked job with a hash from the indexer, whatever its kind: success -> succeeded, failure -> failed, not indexed -> stays', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'sp-ok',   kind: 'sponsorUnbound',   status: 'reconciliation_required', txId: '00id-ok', command: sponsorCommand('sponsorUnbound') },
        { ID: 'sp-bad',  kind: 'sponsorFinalized', status: 'reconciliation_required', txId: '00id-bad' },
        { ID: 'sp-wait', kind: 'sponsorUnbound',   status: 'reconciliation_required', txId: '00id-wait' },
        { ID: 'other',   kind: 'submitContractCall', status: 'reconciliation_required', txId: '0xother' }
    )));
    registerChainOutcomeConfirmer(async ({ txId }) =>
        txId === '00id-ok' || txId === '0xother' ? { status: 'success', blockHeight: 4711 } : txId === '00id-bad' ? { status: 'failure', blockHeight: 4711 } : null);

    expect(await confirmChainOutcomesViaIndexer(db)).toBe(3);

    const rows = await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'chainStatus', 'errorCode', 'result'));
    const byId = Object.fromEntries(rows.map((r) => [r.ID, r]));
    expect(byId['sp-ok'].status).toBe('succeeded');
    expect(byId['sp-ok'].chainStatus).toBe('success');
    expect(parseJobJson(byId['sp-ok'].result)).toMatchObject({ reconciled: true, txId: '00id-ok' });
    expect(byId['sp-bad'].status).toBe('failed');
    expect(byId['sp-bad'].chainStatus).toBe('failure');
    expect(byId['sp-bad'].errorCode).toBe('CHAIN_EXECUTION_FAILED');
    expect(byId['sp-wait'].status).toBe('reconciliation_required'); // not indexed yet: stays
    expect(byId['other']).toMatchObject({ status: 'succeeded', chainStatus: 'success' });
});

test('logs one line per parked job it settles, with the code it was parked under, the block and the result', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'log-ok',   kind: 'sponsorUnbound',   status: 'reconciliation_required', errorCode: 'PROCESS_RESTART_RECONCILE', txId: '00log-ok', command: sponsorCommand('sponsorUnbound') },
        { ID: 'log-bad',  kind: 'sponsorFinalized', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00log-bad' },
        { ID: 'log-wait', kind: 'sponsorUnbound',   status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00log-wait' }
    )));
    registerChainOutcomeConfirmer(async ({ txId }) =>
        txId === '00log-ok' ? { status: 'success', blockHeight: 378480 } : txId === '00log-bad' ? { status: 'failure', blockHeight: 378481 } : null);
    const info = vi.spyOn(cds.log('nightgate'), 'info').mockImplementation(() => {});

    await confirmChainOutcomesViaIndexer(db);

    const lines = info.mock.calls.map(call => String(call[0])).filter(line => line.includes('parked as'));
    info.mockRestore();
    expect(lines.sort()).toEqual([
        'sponsorFinalized job log-bad: parked as BROADCAST_UNCONFIRMED, transaction 00log-bad is in block 378481, the job failed with CHAIN_EXECUTION_FAILED',
        'sponsorUnbound job log-ok: parked as PROCESS_RESTART_RECONCILE, transaction 00log-ok is in block 378480, the job succeeded'
    ]);
    const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'errorCode').where({ ID: { in: ['log-ok', 'log-bad', 'log-wait'] } }))).map((r) => [r.ID, r]));
    expect(jobs).toEqual({
        'log-ok': { ID: 'log-ok', status: 'succeeded', errorCode: null },
        'log-bad': { ID: 'log-bad', status: 'failed', errorCode: 'CHAIN_EXECUTION_FAILED' },
        'log-wait': { ID: 'log-wait', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED' }
    });
});

test('logs one line per parked workflow that runs again from its steps or fails with one of them', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'wf-again',   kind: 'proveFieldPredicate', status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' },
        { ID: 'wf-again-a', kind: 'fieldAnchorRoot',     status: 'succeeded', parentJobId: 'wf-again', workflowStep: 'commit' },
        { ID: 'wf-again-b', kind: 'fieldPredicateProof', status: 'succeeded', parentJobId: 'wf-again', workflowStep: 'reveal' },
        { ID: 'wf-lost',    kind: 'proveFieldEquality',  status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' },
        { ID: 'wf-lost-a',  kind: 'fieldAnchorRoot',     status: 'failed', errorCode: 'BROADCAST_NOT_INCLUDED', parentJobId: 'wf-lost', workflowStep: 'commit' },
        { ID: 'wf-open',    kind: 'proveFieldPredicate', status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' },
        { ID: 'wf-open-a',  kind: 'fieldAnchorRoot',     status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', parentJobId: 'wf-open', workflowStep: 'commit' }
    )));
    const info = vi.spyOn(cds.log('nightgate'), 'info').mockImplementation(() => {});

    expect(await reconcileBackgroundJobs(db)).toBe(2);

    const lines = info.mock.calls.map(call => String(call[0])).filter(line => line.includes('parked as'));
    info.mockRestore();
    expect(lines.sort()).toEqual([
        'proveFieldEquality job wf-lost: parked as CHILD_RECONCILIATION_REQUIRED, step commit failed with BROADCAST_NOT_INCLUDED, the job failed with CHILD_FAILED',
        'proveFieldPredicate job wf-again: parked as CHILD_RECONCILIATION_REQUIRED, its 2 step(s) succeeded, the workflow runs again from them'
    ]);
    const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'errorCode').where({ ID: { in: ['wf-again', 'wf-lost', 'wf-open'] } }))).map((r) => [r.ID, r]));
    expect(jobs).toEqual({
        'wf-again': { ID: 'wf-again', status: 'pending', errorCode: null },
        'wf-lost': { ID: 'wf-lost', status: 'failed', errorCode: 'CHILD_FAILED' },
        'wf-open': { ID: 'wf-open', status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' }
    });
});

test('a workflow parked without any step runs again, since nothing of it is on chain', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'wf-none', kind: 'proveFieldPredicate', status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' }
    )));
    const info = vi.spyOn(cds.log('nightgate'), 'info').mockImplementation(() => {});

    expect(await reconcileBackgroundJobs(db)).toBe(1);

    const lines = info.mock.calls.map(call => String(call[0])).filter(line => line.includes('parked as'));
    info.mockRestore();
    expect(lines).toEqual(['proveFieldPredicate job wf-none: parked as CHILD_RECONCILIATION_REQUIRED, it has no step, the workflow runs again']);
    expect(await db.run(cds.ql.SELECT.one.from(BackgroundJobs).columns('status', 'errorCode').where({ ID: 'wf-none' }))).toEqual({ status: 'pending', errorCode: null });
});

test('reconcile-by-identifier also finalizes the attempt PendingSubmissions row and rebuilds the typed result from it', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-ok',  txId: '00id-ok2',  contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL', submittedAt: new Date().toISOString(), status: 'included', sessionId: 'sp-sess' },
        { ID: 'sub-bad', txId: '00id-bad2', contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL', submittedAt: new Date().toISOString(), status: 'pending',  sessionId: 'sp-sess' }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-ok',  kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', txId: '00id-ok2',  submissionId: 'sub-ok', command: sponsorCommand('sponsorUnbound') },
        { ID: 'j-bad', kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', txId: '00id-bad2', submissionId: 'sub-bad' }
    )));
    // the attempt row carries the coordinates the worker announced (JSON in the internal submitIntentData)
    await db.run(cds.ql.UPDATE.entity(PendingSubmissions).set({ submitIntentData: JSON.stringify({ feeSponsor: 'concrete-sponsor', sponsorAccountId: 'acct-1', circuits: ['attest', 'anchorContentRoot'], contractAddress: 'c8f4'.padEnd(64, '0'), note: 'backing-Z' }) }).where({ ID: 'sub-ok' }));
    registerChainOutcomeConfirmer(async ({ txId }) => txId === '00id-ok2' ? { status: 'success', blockHeight: 4711 } : { status: 'failure', blockHeight: 4711 });
    await confirmChainOutcomesViaIndexer(db);
    const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'result'))).map((r) => [r.ID, r]));
    expect(jobs['j-ok'].status).toBe('succeeded');
    // What the action documents, from the announced coordinates. The sponsor is the wallet that paid, not the session the job names.
    expect(parseJobJson(jobs['j-ok'].result)).toEqual({ txId: '00id-ok2', txHash: null, circuits: ['attest', 'anchorContentRoot'], contractAddress: 'c8f4'.padEnd(64, '0'), note: 'backing-Z', feeSponsor: 'concrete-sponsor', reconciled: true });
    expect(jobs['j-bad'].status).toBe('failed');
    const subs = Object.fromEntries((await db.run(cds.ql.SELECT.from(PendingSubmissions).columns('ID', 'status', 'finalizedAt', 'errorCode'))).map((r) => [r.ID, r]));
    expect(subs['sub-ok'].status).toBe('finalized');
    expect(subs['sub-ok'].finalizedAt).toBeTruthy();
    expect(subs['sub-bad'].status).toBe('failed');
    expect(subs['sub-bad'].errorCode).toBe('CHAIN_EXECUTION_FAILED');
});

test('the normal succeeded-confirm pass ALSO finalizes the sponsor attempt row', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-inc', txId: '00id-inc', contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL', submittedAt: new Date().toISOString(), status: 'included', sessionId: 'sp-sess' }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-inc', kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'succeeded', txId: '00id-inc', submissionId: 'sub-inc', chainStatus: 'pending', result: '{"txHash":"00id-inc"}' }
    )));
    registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
    const updated = await confirmChainOutcomesViaIndexer(db);
    expect(updated).toBe(1);
    const job = (await db.run(cds.ql.SELECT.one.from(BackgroundJobs).columns('status', 'chainStatus', 'result').where({ ID: 'j-inc' })));
    expect(job?.chainStatus).toBe('success');
    expect(job?.result).toBe('{"txHash":"00id-inc"}'); // the original result is kept on a succeeded job
    const sub = await db.run(cds.ql.SELECT.one.from(PendingSubmissions).columns('status', 'finalizedAt').where({ ID: 'sub-inc' }));
    expect(sub?.status).toBe('finalized');
    expect(sub?.finalizedAt).toBeTruthy();
});

test('the succeeded-pass confirms every kind with a hash, identifier-keyed or not', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'sp',    kind: 'sponsorUnbound', status: 'succeeded', txId: '00id-sp', chainStatus: 'pending' },
        { ID: 'call',  kind: 'submitContractCall',        status: 'succeeded', txId: '0xcall',  chainStatus: 'pending' }
    )));
    registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
    const updated = await confirmChainOutcomesViaIndexer(db);
    expect(updated).toBe(2);
    const rows = await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'chainStatus'));
    const byId = Object.fromEntries(rows.map((r) => [r.ID, r.chainStatus]));
    expect(byId['sp']).toBe('success');
    expect(byId['call']).toBe('success');
});

test('records the inclusion coordinates on the job and the attempt row (what a reorg rollback reverts by)', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-ev', txId: '00id-ev', actionType: 'CALL', submittedAt: new Date().toISOString(), status: 'included', sessionId: 's' },
        { ID: 'sub-ev-recon', txId: '00id-ev2', actionType: 'CALL', submittedAt: new Date().toISOString(), status: 'included', sessionId: 's' }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-ev', kind: 'submitContractCall', status: 'succeeded', txId: '00id-ev', submissionId: 'sub-ev', chainStatus: 'pending' },
        { ID: 'j-ev-recon', kind: 'sponsorUnbound', sessionId: 's', status: 'reconciliation_required', txId: '00id-ev2', submissionId: 'sub-ev-recon', command: sponsorCommand('sponsorUnbound', 's') }
    )));
    registerChainOutcomeConfirmer(async ({ txId }) => ({
        status: 'success', blockHeight: txId === '00id-ev' ? 2415919 : 2415920, blockHash: `0xblock-${txId}`, txHash: `0xindexer-${txId}`
    }));
    await confirmChainOutcomesViaIndexer(db);
    const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'chainStatus', 'blockHeight', 'blockHash', 'txHash'))).map((r) => [r.ID, r]));
    expect(jobs['j-ev']).toMatchObject({ chainStatus: 'success', blockHeight: '2415919', blockHash: '0xblock-00id-ev', txHash: '0xindexer-00id-ev' });
    expect(jobs['j-ev-recon']).toMatchObject({ status: 'succeeded', blockHeight: '2415920', blockHash: '0xblock-00id-ev2' });
    const subs = Object.fromEntries((await db.run(cds.ql.SELECT.from(PendingSubmissions).columns('ID', 'status', 'blockHeight', 'txHash'))).map((r) => [r.ID, r]));
    expect(subs['sub-ev']).toMatchObject({ status: 'finalized', blockHeight: '2415919', txHash: '0xindexer-00id-ev' });
    expect(subs['sub-ev-recon']).toMatchObject({ status: 'finalized', blockHeight: '2415920' });
});

test('a broadcast the indexer never shows ends failed/BROADCAST_NOT_INCLUDED once the tip is past its ttl; a live ttl, a lagging tip, a bookkeeping-pending row and a workflow parent stay parked', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    const H = 60 * 60 * 1000;
    const now = Date.now();
    const lostTtl = new Date(now - 2 * H).toISOString();
    const sub = (ID: string, txId: string, submittedAt: number, intent: Record<string, unknown>): Partial<PendingSubmission> => ({
        ID, txId, contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL',
        submittedAt: new Date(submittedAt).toISOString(), status: 'pending', sessionId: 'sp-sess', submitIntentData: JSON.stringify(intent)
    });
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        sub('sub-lost',   '00lost',   now - 3 * H, { circuits: ['attest'], ttl: lostTtl }),
        sub('sub-live',   '00live',   now,         { circuits: ['attest'], ttl: new Date(now + 10 * 60_000).toISOString() }),
        sub('sub-legacy', '00legacy', now - 3 * H, { circuits: ['attest'] }),           // announced before the ttl was recorded
        sub('sub-lag',    '00lag',    now - 3 * H, { circuits: ['attest'], ttl: new Date(now - 4 * 60_000).toISOString() }),
        sub('sub-book',   '00book',   now - 3 * H, { circuits: ['attest'], ttl: lostTtl })
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-lost',   kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', errorMessage: 'Broadcast of 00lost is unconfirmed: no status', txId: '00lost',   submissionId: 'sub-lost' },
        { ID: 'j-live',   kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00live',   submissionId: 'sub-live' },
        { ID: 'j-legacy', kind: 'submitContractCall',        sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'EXTERNAL_EXECUTION_FAILED', txId: '00legacy', submissionId: 'sub-legacy' },
        { ID: 'j-lag',    kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00lag',    submissionId: 'sub-lag' },
        { ID: 'j-book',   kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'REJECTED_ATTEMPT_BOOKKEEPING_PENDING', txId: '00book', submissionId: 'sub-book' },
        { ID: 'j-parent', kind: 'proveFieldPredicate',     sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED', txId: '00parent' }
    )));
    // the indexer has none of them (ABSENT, not merely unconfirmable); the answer's own tip is "now" (4 min past j-lag's ttl: inside the 5 min margin)
    registerChainOutcomeConfirmer(async () => chainAbsent(now));
    const warn = vi.spyOn(cds.log('nightgate'), 'warn').mockImplementation(() => {});

    await confirmChainOutcomesViaIndexer(db);

    // one line per job that ended, with the code it was parked under and the result
    const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('parked as')).sort();
    warn.mockRestore();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^sponsorUnbound job j-lost: parked as BROADCAST_UNCONFIRMED, the job failed with BROADCAST_NOT_INCLUDED\. Transaction 00lost was broadcast but never included/);
    expect(lines[1]).toMatch(/^submitContractCall job j-legacy: parked as EXTERNAL_EXECUTION_FAILED, the job failed with BROADCAST_NOT_INCLUDED\. Transaction 00legacy was broadcast but never included/);
    const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'errorCode', 'errorMessage', 'chainStatus', 'finishedAt'))).map((r) => [r.ID, r]));
    expect(jobs['j-lost']).toMatchObject({ status: 'failed', errorCode: 'BROADCAST_NOT_INCLUDED', chainStatus: 'dropped' });
    expect(jobs['j-lost'].finishedAt).toBeTruthy();
    expect(String(jobs['j-lost'].errorMessage)).toMatch(/never included/);
    // the failure that parked the job stays readable next to the verdict
    expect(String(jobs['j-lost'].errorMessage)).toMatch(/Earlier: BROADCAST_UNCONFIRMED: Broadcast of 00lost is unconfirmed: no status$/);
    expect(jobs['j-legacy']).toMatchObject({ status: 'failed', errorCode: 'BROADCAST_NOT_INCLUDED', chainStatus: 'dropped' });
    expect(String(jobs['j-legacy'].errorMessage)).toMatch(/assumed from the submit time/);
    expect(jobs['j-live'].status).toBe('reconciliation_required');
    expect(jobs['j-lag'].status).toBe('reconciliation_required');
    expect(jobs['j-book']).toMatchObject({ status: 'reconciliation_required', errorCode: 'REJECTED_ATTEMPT_BOOKKEEPING_PENDING' });
    expect(jobs['j-parent'].status).toBe('reconciliation_required');
    const subs = Object.fromEntries((await db.run(cds.ql.SELECT.from(PendingSubmissions).columns('ID', 'status', 'errorCode', 'finalizedAt'))).map((r) => [r.ID, r]));
    expect(subs['sub-lost']).toMatchObject({ status: 'failed', errorCode: 'BROADCAST_NOT_INCLUDED' });
    expect(subs['sub-lost'].finalizedAt).toBeTruthy();
    expect(subs['sub-live'].status).toBe('pending');
    expect(subs['sub-lag'].status).toBe('pending');

    // the margin passes: the lagging one ends too, once its lookup pause is over
    registerChainOutcomeConfirmer(async () => chainAbsent(now + 6 * 60_000));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
        vi.setSystemTime(now + 6 * 60_000);
        await confirmChainOutcomesViaIndexer(db);
    } finally {
        vi.useRealTimers();
    }
    const lag = await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-lag' }));
    expect(lag).toMatchObject({ status: 'failed', errorCode: 'BROADCAST_NOT_INCLUDED' });
});

test('a succeeded job whose transaction the indexer never shows gets chainStatus dropped past its ttl and keeps its status', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    const H = 60 * 60 * 1000;
    const now = Date.now();
    const sub = (ID: string, txId: string, ttl: number): Partial<PendingSubmission> => ({
        ID, txId, contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL',
        submittedAt: new Date(now - 3 * H).toISOString(), status: 'pending', sessionId: 'sp-sess',
        submitIntentData: JSON.stringify({ circuits: ['attest'], ttl: new Date(ttl).toISOString() })
    });
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(sub('sub-gone', '00gone', now - 2 * H), sub('sub-fresh', '00fresh', now + 10 * 60_000)));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-gone',  kind: 'sendToken', sessionId: 'sp-sess', status: 'succeeded', chainStatus: 'pending', txId: '00gone',  submissionId: 'sub-gone' },
        { ID: 'j-fresh', kind: 'sendToken', sessionId: 'sp-sess', status: 'succeeded', chainStatus: null,      txId: '00fresh', submissionId: 'sub-fresh' }
    )));
    registerChainOutcomeConfirmer(async () => chainAbsent(now));

    expect(await confirmChainOutcomesViaIndexer(db)).toBe(1);

    const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'errorCode', 'chainStatus', 'chainFinalizedAt'))).map((r) => [r.ID, r]));
    expect(jobs['j-gone']).toMatchObject({ status: 'succeeded', chainStatus: 'dropped', errorCode: 'BROADCAST_NOT_INCLUDED' });
    expect(jobs['j-gone'].chainFinalizedAt).toBeTruthy();
    expect(jobs['j-fresh']).toMatchObject({ status: 'succeeded', chainStatus: null });
    const subs = Object.fromEntries((await db.run(cds.ql.SELECT.from(PendingSubmissions).columns('ID', 'status'))).map((r) => [r.ID, r]));
    expect(subs['sub-gone'].status).toBe('failed');
    expect(subs['sub-fresh'].status).toBe('pending');
});

test('an indexed but not yet confirmable transaction (null lookup: unknown status, no height) is NOT absence: the job stays parked past its ttl', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    const old = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-future', txId: '00future', contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL', submittedAt: old, status: 'pending', sessionId: 'sp-sess', submitIntentData: JSON.stringify({ circuits: ['attest'], ttl: old }) }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-future', kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00future', submissionId: 'sub-future' }
    )));
    // the indexer HAS the transaction, with a status this build cannot classify (a future status / no block height yet)
    registerChainOutcomeConfirmer(async () => null);
    await confirmChainOutcomesViaIndexer(db);
    expect(await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-future' }))).toMatchObject({ status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED' });
    expect((await db.run(cds.ql.SELECT.one.from(PendingSubmissions).where({ ID: 'sub-future' })))?.status).toBe('pending');
});

test("a lost sponsored DEPLOY refunds the grant's deploy reservation exactly once", async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    await db.run(cds.ql.DELETE.from(AgentGrants).where({ ID: 'grant-deploy' }));
    await db.run(cds.ql.INSERT.into(AgentGrants).entries(GRANT_ROW('grant-deploy', { allowDeploy: true, maxDeploys: 1, deploysUsed: 1 })));
    const old = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-deploy', txId: '00deploy', contractAddress: null, circuit: null, actionType: 'DEPLOY', submittedAt: old, status: 'pending', sessionId: 'sp-sess',
          submitIntentData: JSON.stringify({ circuits: [], deployed: ['d1'.padEnd(64, '0')], deployReservation: { grantId: 'grant-deploy', count: 1 }, ttl: old }) }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-deploy', kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00deploy', submissionId: 'sub-deploy' }
    )));
    registerChainOutcomeConfirmer(async () => chainAbsent(Date.now()));
    await confirmChainOutcomesViaIndexer(db);
    expect(await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-deploy' }))).toMatchObject({ status: 'failed', errorCode: 'BROADCAST_NOT_INCLUDED' });
    expect((await db.run(cds.ql.SELECT.one.from(AgentGrants).where({ ID: 'grant-deploy' })))?.deploysUsed).toBe(0); // the budget is free again
    // a second pass changes nothing (the row is closed, the job is terminal)
    await confirmChainOutcomesViaIndexer(db);
    expect((await db.run(cds.ql.SELECT.one.from(AgentGrants).where({ ID: 'grant-deploy' })))?.deploysUsed).toBe(0);
});

test('a workflow parent whose child broadcast was lost ends failed/CHILD_FAILED instead of staying parked', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    const old = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-child', txId: '00child', contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'proveFieldPredicate', actionType: 'CALL', submittedAt: old, status: 'pending', sessionId: 'sp-sess', submitIntentData: JSON.stringify({ channel: 'bound', circuits: ['proveFieldPredicate'], ttl: old }) }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-parent2', kind: 'proveFieldPredicate', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' },
        { ID: 'j-commit',  kind: 'fieldAnchorRoot', sessionId: 'sp-sess', status: 'succeeded', parentJobId: 'j-parent2', workflowStep: 'commit', txId: '00commit' },
        { ID: 'j-reveal',  kind: 'fieldPredicateProof', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', parentJobId: 'j-parent2', workflowStep: 'reveal', txId: '00child', submissionId: 'sub-child' }
    )));
    registerChainOutcomeConfirmer(async ({ txId }) => txId === '00child' ? chainAbsent(Date.now()) : { status: 'success', blockHeight: 1 });
    await confirmChainOutcomesViaIndexer(db);
    expect(await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-reveal' }))).toMatchObject({ status: 'failed', errorCode: 'BROADCAST_NOT_INCLUDED' });
    // the parent reconciler propagates the terminal child failure
    await reconcileBackgroundJobs(db);
    const parent = await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-parent2' }));
    expect(parent).toMatchObject({ status: 'failed', errorCode: 'CHILD_FAILED' });
    expect(String(parent?.errorMessage)).toMatch(/step 'reveal'.*BROADCAST_NOT_INCLUDED/);
    expect(String(parent?.errorMessage)).toMatch(/already on chain: commit/);
    expect(parent?.finishedAt).toBeTruthy();
});

test('an absence whose answer carried no tip gives no verdict: the never-indexed broadcast stays parked', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    const old = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-notip', txId: '00notip', contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL', submittedAt: old, status: 'pending', sessionId: 'sp-sess', submitIntentData: JSON.stringify({ circuits: ['attest'], ttl: old }) }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-notip', kind: 'sponsorUnbound', sessionId: 'sp-sess', status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00notip', submissionId: 'sub-notip' }
    )));
    registerChainOutcomeConfirmer(async () => chainAbsent(null));
    await confirmChainOutcomesViaIndexer(db);
    expect((await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-notip' })))?.status).toBe('reconciliation_required');
    registerChainOutcomeConfirmer(async () => chainAbsent(null));
    await confirmChainOutcomesViaIndexer(db);
    expect((await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-notip' })))?.status).toBe('reconciliation_required');
    // and a tip that is NOT past the ttl + margin (a lagging replica answered) keeps it parked too
    registerChainOutcomeConfirmer(async () => chainAbsent(Date.parse(old) + 60_000));
    await confirmChainOutcomesViaIndexer(db);
    expect((await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'j-notip' })))?.status).toBe('reconciliation_required');
});

test('a batch records which of its calls applied, from the announced segments and the indexer result', async () => {
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    const segments = [{ segment: 1, calls: ['attest'] }, { segment: 2, calls: ['bindDocument'] }];
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        { ID: 'sub-batch', txId: '00batch', contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL', submittedAt: new Date().toISOString(), status: 'included', sessionId: 's',
          submitIntentData: JSON.stringify({ circuits: ['attest', 'bindDocument'], segments }) },
        { ID: 'sub-single', txId: '00single', contractAddress: 'c8f4'.padEnd(64, '0'), circuit: 'attest', actionType: 'CALL', submittedAt: new Date().toISOString(), status: 'included', sessionId: 's',
          submitIntentData: JSON.stringify({ circuits: ['attest'] }) }
    ));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows(
        { ID: 'j-batch', kind: 'submitContractCallBatch', sessionId: 's', status: 'succeeded', txId: '00batch', submissionId: 'sub-batch', chainStatus: 'pending' },
        { ID: 'j-single', kind: 'submitContractCall', sessionId: 's', status: 'succeeded', txId: '00single', submissionId: 'sub-single', chainStatus: 'pending' }
    )));
    registerChainOutcomeConfirmer(async () => ({ status: 'failure', blockHeight: 77, result: 'PARTIAL_SUCCESS', failedSegments: [2] }));
    await confirmChainOutcomesViaIndexer(db);
    const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID', 'status', 'errorCode', 'chainStatus', 'chainSegments'))).map((r) => [r.ID, r]));
    expect(jobs['j-batch']).toMatchObject({ status: 'succeeded', errorCode: null, chainStatus: 'failure' });
    expect(storedChainSegments(jobs['j-batch'].chainSegments)).toEqual([
        { segment: 1, calls: ['attest'], applied: true },
        { segment: 2, calls: ['bindDocument'], applied: false }
    ]);
    expect(jobs['j-single'].chainSegments).toBeNull();
});

test('chainSegmentsOf: success applies all, failure none, bad data gives null', () => {
    const data = JSON.stringify({ segments: [{ segment: 1, calls: ['a'] }, { segment: 3, calls: ['b', 'c'] }] });
    expect(storedChainSegments(chainSegmentsOf(data, { status: 'success', blockHeight: 1, result: 'SUCCESS' }))?.map(s => s.applied)).toEqual([true, true]);
    expect(storedChainSegments(chainSegmentsOf(data, { status: 'failure', blockHeight: 1, result: 'FAILURE' }))?.map(s => s.applied)).toEqual([false, false]);
    // A confirmer without the raw result (older shape): the status decides.
    expect(storedChainSegments(chainSegmentsOf(data, { status: 'success', blockHeight: 1 }))?.map(s => s.applied)).toEqual([true, true]);
    expect(chainSegmentsOf('{not json', { status: 'success', blockHeight: 1 })).toBeNull();
    expect(chainSegmentsOf(JSON.stringify({ circuits: ['a'] }), { status: 'success', blockHeight: 1 })).toBeNull();
    expect(chainSegmentsOf(null, { status: 'success', blockHeight: 1 })).toBeNull();
});
