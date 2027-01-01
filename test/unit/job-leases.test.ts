/** Lease reclaim and budgeted dispatch of the job poller on a real CAP database. The boot registers the real kinds,
 *  and the tests register one kind again with a gated processor. */
import { test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import cds from '@sap/cds';
import {
    registerBackgroundJobProcessor, declareJobKind, reclaimExpiredLeases, getJobById,
    recoverInterruptedJobs, dropPendingJobsForClosedSessions, findLatestJob,
    markJobExternalExecution, markJobBroadcastOn, markJobSubmissionRejectedOn, markJobSubmitted,
    startBackgroundJobProcessor, stopBackgroundJobProcessor,
    __pollOnceForTests, __dispatchedJobIdsForTests, __resetForTests
} from '../../srv/submission/background-jobs';
import { closeUnannouncedAttempts, hasCompletedChild, startLeaseHeartbeat } from '../../srv/submission/job-store';
import { reportBroadcastOn, reportSubmissionRejectedOn } from '../../srv/submission/job-execution-context';
import { runtimeInstanceId } from '../../srv/utils/runtime-topology';
import { declaredJobKindTraits, JOB_KIND_TRAITS } from '../../srv/submission/job-kinds';
import { scheduleJob } from '../../srv/submission/job-scheduler';
import { fenceBackgroundWork, __resetInstanceLeaseForTests } from '../../srv/utils/instance-lease';
import { BackgroundJobs, PendingSubmissions, type BackgroundJob, type PendingSubmission } from '#cds-models/midnight';
import type { DbRunner } from '../../srv/utils/db-types';

cds.test(__dirname + '/../..');

let db: cds.DatabaseService;

beforeAll(async () => { await cds.connect.to('db'); db = cds.db; });
beforeEach(async () => {
    __resetForTests();
    await db.run(cds.ql.DELETE.from(BackgroundJobs));
});
afterEach(() => __resetForTests());

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

function row(ID: string, patch: Partial<BackgroundJob>): Partial<BackgroundJob> {
    return {
        ID, kind: 'submitContractCall', sessionId: 'sess-1', status: 'running', attempt: 1,
        commandVersion: 1, command: JSON.stringify({ op: 'call' }), commandEncoding: 'json-v1', requestedBy: 'alice',
        leaseOwner: 'dead-host', startedAt: minutesAgo(30), heartbeatAt: minutesAgo(10),
        ...patch
    };
}

async function statusOf(ID: string) {
    const job = await getJobById(ID);
    return { status: job?.status, attempt: job?.attempt, errorCode: job?.errorCode, leaseOwner: job?.leaseOwner };
}

const until = (cond: () => boolean | Promise<boolean>): Promise<true> => vi.waitUntil(cond, { timeout: 5000, interval: 20 });
const succeededCount = async () => (await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID').where({ status: 'succeeded' }))).length;

test('a running job without a heartbeat for longer than the TTL is re-queued with the next attempt; fresh and submitted rows are handled by their rule', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(
        row('stale', {}),
        row('fresh', { heartbeatAt: minutesAgo(1) }),
        row('never-beat', { heartbeatAt: null }),
        row('past-boundary', { status: 'submitted', txId: 'id-1' }),
        row('silent-before-send', { status: 'external_execution', txId: null }),
        row('fresh-submitted', { status: 'submitted', txId: 'id-2', heartbeatAt: minutesAgo(1) }),
        row('worn-out', { attempt: 4 })
    ));
    const reclaimed = await reclaimExpiredLeases(db);
    expect(reclaimed).toBe(5);
    expect(await statusOf('stale')).toEqual({ status: 'pending', attempt: 2, errorCode: null, leaseOwner: null });
    expect(await statusOf('never-beat')).toEqual({ status: 'pending', attempt: 2, errorCode: null, leaseOwner: null });
    expect((await statusOf('fresh')).status).toBe('running');
    // Past `running` a job is never run again. With an announced hash the reconciler settles it, without one nothing was sent.
    expect(await statusOf('past-boundary')).toEqual({ status: 'reconciliation_required', attempt: 1, errorCode: 'LEASE_EXPIRED', leaseOwner: null });
    expect(await statusOf('silent-before-send')).toEqual({ status: 'failed', attempt: 1, errorCode: 'LEASE_EXPIRED', leaseOwner: null });
    expect((await statusOf('fresh-submitted')).status).toBe('submitted');
    expect(await statusOf('worn-out')).toMatchObject({ status: 'failed', errorCode: 'LEASE_EXPIRED' });
    // idempotent: nothing left to reclaim
    expect(await reclaimExpiredLeases(db)).toBe(0);
});

test('the reclaim is a CAS on owner and heartbeat: a lease renewed between scan and write is kept', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(row('renewed', {})));
    // Simulate the owner heartbeating after the scan: run reclaim against a
    // snapshot whose heartbeat no longer matches the row.
    const before = await getJobById('renewed');
    await db.run(cds.ql.UPDATE.entity(BackgroundJobs).set({ heartbeatAt: new Date().toISOString() }).where({ ID: 'renewed' }));
    // The scan hands back the stale snapshot (as if the heartbeat landed after
    // it); the UPDATE goes to the real database, where the CAS must miss.
    const staleScan = { run: async (q: any) => (q?.SELECT ? [{ ...before }] : db.run(q)) } as unknown as DbRunner;
    const reclaimed = await reclaimExpiredLeases(staleScan);
    expect(reclaimed).toBe(0);
    expect((await statusOf('renewed')).status).toBe('running');
});

test('one poller tick dispatches pending rows up to the free heavy capacity, the rest after completions; a dispatched row is not re-selected', async () => {
    const gates: Array<() => void> = [];
    let running = 0;
    let peak = 0;
    registerBackgroundJobProcessor('submitContractCall', 1, declaredJobKindTraits('submitContractCall'), async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise<void>(r => gates.push(r));
        running--;
        return { ok: true };
    });
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(...ids.map(id => row(id, { status: 'pending', leaseOwner: null, startedAt: null, heartbeatAt: null }))));

    await __pollOnceForTests();
    await until(() => running === 4);
    // A second tick while the four run must not queue the remaining two behind the slots.
    await __pollOnceForTests();
    const claimed = await db.run(cds.ql.SELECT.from(BackgroundJobs).columns('ID').where({ status: 'running' }));
    expect(claimed).toHaveLength(4);
    expect(__dispatchedJobIdsForTests().sort()).toEqual(claimed.map(r => r.ID).sort());
    expect(gates).toHaveLength(4);

    gates.splice(0).forEach(r => r());
    await until(async () => (await succeededCount()) === 4 && __dispatchedJobIdsForTests().length === 0);
    expect(running).toBe(0);
    await __pollOnceForTests();
    await until(() => running === 2);
    gates.splice(0).forEach(r => r());
    await until(async () => (await succeededCount()) === 6);
    expect(peak).toBe(4);
});

test('a fenced process dispatches nothing: the pending row waits for the lease holder', async () => {
    let ran = 0;
    registerBackgroundJobProcessor('submitContractCall', 1, declaredJobKindTraits('submitContractCall'), async () => { ran++; return {}; });
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(row('fenced-1', { status: 'pending', leaseOwner: null, startedAt: null, heartbeatAt: null })));
    fenceBackgroundWork();
    try {
        await __pollOnceForTests();
        expect(__dispatchedJobIdsForTests()).toEqual([]);
        expect(ran).toBe(0);
        expect((await statusOf('fenced-1')).status).toBe('pending');
    } finally {
        __resetInstanceLeaseForTests();
    }
});

test('a restart counts as an attempt: a running job is queued again, and after three restarts it fails', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(
        row('first-restart', {}),
        row('fourth-restart', { attempt: 4 }),
        row('queued', { status: 'pending', leaseOwner: null, startedAt: null, heartbeatAt: null })
    ));
    await recoverInterruptedJobs();
    expect(await statusOf('first-restart')).toEqual({ status: 'pending', attempt: 2, errorCode: null, leaseOwner: null });
    expect(await statusOf('fourth-restart')).toEqual({ status: 'failed', attempt: 4, errorCode: 'LEASE_EXPIRED', leaseOwner: null });
    expect(await statusOf('queued')).toEqual({ status: 'pending', attempt: 1, errorCode: null, leaseOwner: null });
});

test('the cleanup after a restart parks a workflow whose step is done or on chain, and fails the rest', async () => {
    declareJobKind('proveFieldPredicate', declaredJobKindTraits('proveFieldPredicate'));
    const queued: Partial<BackgroundJob> = { status: 'pending', leaseOwner: null, startedAt: null, heartbeatAt: null, sessionId: 'closed' };
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(
        row('parent-step-done', { ...queued, kind: 'proveFieldPredicate' }),
        row('step-done', { ...queued, status: 'succeeded', parentJobId: 'parent-step-done' }),
        row('parent-step-on-chain', { ...queued, kind: 'proveFieldPredicate' }),
        row('step-on-chain', { ...queued, status: 'reconciliation_required', txId: 'id-3', parentJobId: 'parent-step-on-chain' }),
        row('parent-nothing-ran', { ...queued, kind: 'proveFieldPredicate' }),
        row('step-not-started', { ...queued, parentJobId: 'parent-nothing-ran' }),
        // No workflow, so nothing would take it out of the parked state: it fails even with a step done.
        row('plain-job', queued),
        row('step-of-plain-job', { ...queued, status: 'succeeded', parentJobId: 'plain-job' }),
        row('other-session', { ...queued, sessionId: 'open' })
    ));
    expect(await dropPendingJobsForClosedSessions(['closed'])).toBe(3);
    for (const id of ['parent-step-done', 'parent-step-on-chain']) {
        expect(await statusOf(id)).toEqual({ status: 'reconciliation_required', attempt: 1, errorCode: 'CHILD_RECONCILIATION_REQUIRED', leaseOwner: null });
    }
    for (const id of ['parent-nothing-ran', 'step-not-started', 'plain-job']) {
        expect(await statusOf(id)).toMatchObject({ status: 'failed', errorCode: 'PROCESS_RESTART_SESSION_CLOSED' });
    }
    expect((await statusOf('step-done')).status).toBe('succeeded');
    expect((await statusOf('other-session')).status).toBe('pending');
});

/** A job this process holds the lease of. */
const mine = (ID: string, patch: Partial<BackgroundJob> = {}) => row(ID, { leaseOwner: runtimeInstanceId(), heartbeatAt: minutesAgo(1), ...patch });
const TX_A = 'aa'.repeat(32);
const TX_B = 'bb'.repeat(32);
const TX_C = 'cc'.repeat(32);

test('a job enters the call that may reach the chain once, and only under its own lease', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(mine('crossing'), row('foreign', {})));
    await markJobExternalExecution('crossing', { submissionId: 'sub-1' });
    expect(await getJobById('crossing')).toMatchObject({ status: 'external_execution', submissionId: 'sub-1' });
    await expect(markJobExternalExecution('crossing', { submissionId: 'sub-2' })).rejects.toThrow(/at most one external submission/);
    await expect(markJobExternalExecution('foreign', {})).rejects.toThrow('Lease lost before markJobExternalExecution(foreign)');
    await expect(markJobExternalExecution('no-such-job', {})).rejects.toThrow('Lease lost before markJobExternalExecution(no-such-job)');
    expect((await getJobById('crossing'))?.submissionId).toBe('sub-1');
});

test('an announced transaction is written with the step out of `running`, and a rebuild replaces it', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(mine('announce'), row('foreign', { status: 'submitted' })));
    await markJobBroadcastOn(db, 'announce', { submissionId: 'sub-1', txId: TX_A, txHash: TX_B });
    const first = await getJobById('announce');
    expect(first).toMatchObject({ status: 'submitted', submissionId: 'sub-1', txId: TX_A, txHash: TX_B, chainStatus: 'pending' });
    expect(first?.externalExecutionAt).toBeTruthy();

    // The first announcement starts from `running`, so a second one of that form finds no row.
    await expect(markJobBroadcastOn(db, 'announce', { txId: TX_C })).rejects.toThrow(/^Lease lost before markJobBroadcastOn\(announce\)$/);
    await markJobBroadcastOn(db, 'announce', { submissionId: 'sub-2', txId: TX_C, firstBoundary: false });
    const rebuilt = await getJobById('announce');
    expect(rebuilt).toMatchObject({ status: 'submitted', submissionId: 'sub-2', txId: TX_C, txHash: null });
    expect(rebuilt?.externalExecutionAt).toBe(first?.externalExecutionAt);
    await expect(markJobBroadcastOn(db, 'foreign', { txId: TX_C, firstBoundary: false })).rejects.toThrow('Lease lost before markJobBroadcastOn(foreign) (rebuild attempt)');
});

test('a refused transaction is taken off the job only while the job still names it', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(mine('refused', { status: 'submitted', txId: TX_A, txHash: TX_B, chainStatus: 'pending' })));
    await expect(markJobSubmissionRejectedOn(db, 'refused', { txId: TX_C })).rejects.toThrow(/identifier already moved/);
    expect(await getJobById('refused')).toMatchObject({ status: 'submitted', txId: TX_A });

    await markJobSubmissionRejectedOn(db, 'refused', { submissionId: 'sub-1', txId: TX_A });
    expect(await getJobById('refused')).toMatchObject({ status: 'external_execution', submissionId: 'sub-1', txId: null, txHash: null, chainStatus: null });

    // A submit that names no identifier keeps what the job has, here none.
    await markJobSubmitted('refused', { submissionId: 'sub-2' });
    expect(await getJobById('refused')).toMatchObject({ status: 'submitted', submissionId: 'sub-2', txId: null, chainStatus: 'pending' });
    await markJobSubmitted('refused', { txId: TX_C, txHash: TX_B });
    expect(await getJobById('refused')).toMatchObject({ txId: TX_C, txHash: TX_B });
    await db.run(cds.ql.UPDATE.entity(BackgroundJobs).set({ leaseOwner: 'dead-host' }).where({ ID: 'refused' }));
    await expect(markJobSubmitted('refused', {})).rejects.toThrow('Lease lost before markJobSubmitted(refused)');
});

test('the newest job of a kind is found per session', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(
        row('older', { status: 'succeeded', createdAt: minutesAgo(9) }),
        row('newer', { status: 'pending', leaseOwner: null, createdAt: minutesAgo(2) }),
        row('other-kind', { kind: 'deployContract', createdAt: minutesAgo(1) }),
        row('other-session', { sessionId: 'sess-2', createdAt: minutesAgo(1) })
    ));
    expect(await findLatestJob('submitContractCall', 'sess-1')).toEqual({ ID: 'newer', status: 'pending' });
    expect(await findLatestJob('submitContractCall', 'sess-9')).toBeNull();
    expect(await getJobById('')).toBeNull();
});

test('a workflow counts as partly run when a step succeeded, is unsettled or named a transaction', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(
        row('step-failed', { parentJobId: 'wf-none', status: 'failed' }),
        row('step-queued', { parentJobId: 'wf-none', status: 'pending', leaseOwner: null }),
        row('step-done', { parentJobId: 'wf-done', status: 'succeeded' }),
        row('step-unsettled', { parentJobId: 'wf-unsettled', status: 'reconciliation_required' }),
        row('step-announced', { parentJobId: 'wf-announced', status: 'failed', txId: TX_A })
    ));
    expect(await hasCompletedChild('wf-none')).toBe(false);
    expect(await hasCompletedChild('wf-without-steps')).toBe(false);
    for (const parent of ['wf-done', 'wf-unsettled', 'wf-announced']) expect(await hasCompletedChild(parent)).toBe(true);
});

test('a workflow whose steps cannot be read counts as partly run', async () => {
    const warn = vi.spyOn(cds.log('nightgate'), 'warn').mockImplementation(() => {});
    const connect = vi.spyOn(cds.connect as any, 'to').mockRejectedValueOnce(new Error('database is gone'));
    try {
        expect(await hasCompletedChild('wf-unreadable')).toBe(true);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('hasCompletedChild(wf-unreadable) could not read child state (database is gone)'));
    } finally {
        connect.mockRestore();
        warn.mockRestore();
    }
});

test('the attempt rows of a job that ended before it named a transaction are closed, an announced row stays open', async () => {
    const attempt = (ID: string, patch: Partial<PendingSubmission>): Partial<PendingSubmission> =>
        ({ ID, actionType: 'CALL', submittedAt: minutesAgo(3), status: 'pending', ...patch });
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries(
        attempt('silent', {}), attempt('announced', { txId: TX_A }), attempt('included', { status: 'included' }), attempt('other-job', {})
    ));
    await closeUnannouncedAttempts(db, [], 'LEASE_EXPIRED');
    await closeUnannouncedAttempts(db, ['silent', 'announced', 'included'], 'LEASE_EXPIRED');
    const rows: Array<Pick<PendingSubmission, 'ID' | 'status' | 'errorCode'>> = await db.run(
        cds.ql.SELECT.from(PendingSubmissions).columns('ID', 'status', 'errorCode').orderBy('ID')
    );
    expect(rows).toEqual([
        { ID: 'announced', status: 'pending', errorCode: null },
        { ID: 'included', status: 'included', errorCode: null },
        { ID: 'other-job', status: 'pending', errorCode: null },
        { ID: 'silent', status: 'failed', errorCode: 'LEASE_EXPIRED' }
    ]);
    await db.run(cds.ql.DELETE.from(PendingSubmissions));
});

test('the heartbeat renews the lease of a job this process runs, and of no other', async () => {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(mine('beating', { heartbeatAt: minutesAgo(5) }), row('foreign', {})));
    const before = { beating: (await getJobById('beating'))?.heartbeatAt, foreign: (await getJobById('foreign'))?.heartbeatAt };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
        const stops = [startLeaseHeartbeat('foreign'), startLeaseHeartbeat('beating')];
        vi.advanceTimersByTime(30_000);
        stops.forEach(stop => stop());
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        vi.useRealTimers();
    }
    await until(async () => (await getJobById('beating'))?.heartbeatAt !== before.beating);
    expect((await getJobById('foreign'))?.heartbeatAt).toBe(before.foreign);
});

test('a heartbeat that cannot reach the database is logged and the timer goes on', async () => {
    const warn = vi.spyOn(cds.log('nightgate'), 'warn').mockImplementation(() => {});
    const connect = vi.spyOn(cds.connect as any, 'to').mockRejectedValueOnce(new Error('database is gone'));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
        const stop = startLeaseHeartbeat('unreachable');
        vi.advanceTimersByTime(30_000);
        expect(vi.getTimerCount()).toBe(1);
        stop();
    } finally {
        vi.useRealTimers();
    }
    try {
        await until(() => warn.mock.calls.length > 0);
        expect(warn).toHaveBeenCalledWith('heartbeat(unreachable) failed: database is gone');
    } finally {
        connect.mockRestore();
        warn.mockRestore();
    }
});

const queuedRow = (ID: string, patch: Partial<BackgroundJob> = {}) => row(ID, { status: 'pending', leaseOwner: null, startedAt: null, heartbeatAt: null, ...patch });

test('a running job writes an announced transaction, its refusal and the rebuild to its own row', async () => {
    const seen: Array<Partial<BackgroundJob>> = [];
    const snapshot = async () => {
        const job = await getJobById('announcing');
        seen.push({ status: job?.status, submissionId: job?.submissionId, txId: job?.txId });
    };
    registerBackgroundJobProcessor('submitContractCall', 1, declaredJobKindTraits('submitContractCall'), async () => {
        await reportBroadcastOn(db, { submissionId: 'sub-1', txId: TX_A, txHash: TX_B });
        await snapshot();
        await reportSubmissionRejectedOn(db, { submissionId: 'sub-1', txId: TX_A });
        await snapshot();
        await reportBroadcastOn(db, { submissionId: 'sub-2', txId: TX_C, firstBoundary: false });
        return { txId: TX_C };
    });
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(queuedRow('announcing')));
    await __pollOnceForTests();
    await until(async () => (await succeededCount()) === 1);
    expect(seen).toEqual([
        { status: 'submitted', submissionId: 'sub-1', txId: TX_A },
        { status: 'external_execution', submissionId: 'sub-1', txId: null }
    ]);
    expect(await getJobById('announcing')).toMatchObject({ status: 'succeeded', submissionId: 'sub-2', txId: TX_C, leaseOwner: null });
});

test('a job that waited long with a free slot is named in the log', async () => {
    const warn = vi.spyOn(cds.log('nightgate'), 'warn').mockImplementation(() => {});
    try {
        registerBackgroundJobProcessor('submitContractCall', 1, declaredJobKindTraits('submitContractCall'), async () => ({ ok: true }));
        await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(queuedRow('late', { queuedAt: minutesAgo(1) }), queuedRow('prompt', { queuedAt: new Date().toISOString() })));
        await __pollOnceForTests();
        await until(async () => (await succeededCount()) === 2);
        const waits = warn.mock.calls.map(call => String(call[0])).filter(message => /after it was queued, with a free slot/.test(message));
        expect(waits).toHaveLength(1);
        expect(waits[0]).toMatch(/^Job late \(submitContractCall\) started (59|6\d)s after it was queued, with a free slot$/);
    } finally {
        warn.mockRestore();
    }
});

test('the poller refuses to start while a declared kind has no processor, and its first round starts the queued jobs', async () => {
    await expect(startBackgroundJobProcessor()).rejects.toThrow(/background-job kinds declared without a processor: .*submitContractCall/);
    for (const kind of Object.keys(JOB_KIND_TRAITS)) {
        registerBackgroundJobProcessor(kind, 1, declaredJobKindTraits(kind), async () => ({ ok: true }));
    }
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(queuedRow('first-round')));
    try {
        await startBackgroundJobProcessor();
        // A second start keeps the one timer.
        await startBackgroundJobProcessor();
        await until(async () => (await succeededCount()) === 1);
    } finally {
        stopBackgroundJobProcessor();
    }
});

test('a job started inside a transaction is dispatched when that transaction commits, never when it rolls back', async () => {
    registerBackgroundJobProcessor('submitContractCall', 1, declaredJobKindTraits('submitContractCall'), async () => ({ ok: true }));
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(queuedRow('committed'), queuedRow('rolled-back')));

    await expect(cds.tx(async () => {
        scheduleJob('rolled-back', 'submitContractCall');
        throw new Error('the request failed');
    })).rejects.toThrow('the request failed');
    await cds.tx(async () => {
        scheduleJob('committed', 'submitContractCall');
        expect(__dispatchedJobIdsForTests()).toEqual([]);
    });
    await until(async () => (await succeededCount()) === 1);
    expect((await statusOf('committed')).status).toBe('succeeded');
    expect((await statusOf('rolled-back')).status).toBe('pending');
});
