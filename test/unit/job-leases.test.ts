/** Lease reclaim and budgeted dispatch of the job poller on a real CAP database. The boot registers the real kinds,
 *  and the tests register one kind again with a gated processor. */
import { test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import cds from '@sap/cds';
import {
    registerBackgroundJobProcessor, declareJobKind, reclaimExpiredLeases, getJobById,
    recoverInterruptedJobs, dropPendingJobsForClosedSessions,
    __pollOnceForTests, __dispatchedJobIdsForTests, __resetForTests
} from '../../srv/submission/background-jobs';
import { declaredJobKindTraits } from '../../srv/submission/job-kinds';
import { fenceBackgroundWork, __resetInstanceLeaseForTests } from '../../srv/utils/instance-lease';
import { BackgroundJobs, type BackgroundJob } from '#cds-models/midnight';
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
