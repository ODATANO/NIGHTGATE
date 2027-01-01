/**
 * background-jobs.ts with its scheduler, store and reconciliation, against an in-memory `cds` mock that runs tagged queries on a Map.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'node:crypto';
import type { BackgroundJob } from '#cds-models/midnight';
import { HEX64_RE } from '../../srv/utils/hex-patterns';
import { jobRow } from '../fixtures/job-rows';

// ---- In-memory store -------------------------------------------------------

type Row = BackgroundJob;

const rows = new Map<string, Row>();
const evidenceTables = new Map<string, any[]>([
    ['midnight.PendingSubmissions', []],
    ['midnight.AgentGrants', []]
]);

function putJob(ID: string, patch: Partial<Row> = {}): Row {
    const row = jobRow(ID, patch);
    rows.set(ID, row);
    return row;
}

/** The columns of a finished job of a kind that submits a transaction. */
// A finalizer that names what the evidence carries, so a test sees what the store hands it.
function registerEvidenceFinalizer(kind: string): void {
    registerBackgroundJobReconciliationFinalizer(kind, 1, async (_command, _job, evidence) => ({
        txId: evidence.txId, txHash: evidence.txHash, contractAddress: evidence.contractAddress, circuits: evidence.circuits
    }));
}

function settledJob(patch: Partial<Row> = {}): Partial<Row> {
    const now = new Date().toISOString();
    return { kind: 'submitContractCall', status: 'succeeded', request: '{}', result: '{}', startedAt: now, finishedAt: now, ...patch };
}

// The columns the table declares not null without a default. The database refuses an insert without them.
const REQUIRED_JOB_COLUMNS = ['kind', 'sessionId', 'commandVersion', 'command', 'commandEncoding', 'requestedBy'] as const;

function matchesWhere(row: any, where: Record<string, unknown>): boolean {
    for (const [k, v] of Object.entries(where || {})) {
        if (v && typeof v === 'object' && 'in' in (v as any)) {
            const arr = (v as any).in as unknown[];
            if (!arr.includes(row[k])) return false;
        } else if (v && typeof v === 'object' && '!=' in (v as any)) {
            const excluded = (v as any)['!='];
            if (excluded === null ? row[k] == null : row[k] === excluded) return false;
        } else if (v && typeof v === 'object' && '>' in (v as any)) {
            if (!(row[k] > (v as any)['>'])) return false;
        } else if (v && typeof v === 'object' && '<' in (v as any)) {
            if (row[k] == null || !(row[k] < (v as any)['<'])) return false;
        } else if (v && typeof v === 'object' && '>=' in (v as any)) {
            if (!(row[k] >= (v as any)['>='])) return false;
        } else if (v === null ? row[k] != null : row[k] !== v) {
            return false;
        }
    }
    return true;
}

// The one text condition the job scans add to a where clause. Any other text fails the test.
const ANNOUNCED_ONLY = 'txId is not null or txHash is not null';

function matchesAlso(row: any, also: unknown[] | undefined): boolean {
    for (const condition of also ?? []) {
        if (condition !== ANNOUNCED_ONLY) throw new Error(`the store mock does not know the condition '${String(condition)}'`);
        if (row.txId == null && row.txHash == null) return false;
    }
    return true;
}

// Injects "database is locked" failures into UPDATE queries, optionally only
// for updates that set a specific target status. Simulates the SQLite write
// lock being held by a foreign long commit.
const lockInjector = vi.hoisted(() => ({ failUpdates: 0, matchStatus: null as string | null, failInserts: 0, insertError: null as Error | null }));

// Records db.tx(...) invocations so tests can assert whether a write joined
// the ambient request tx (tx(context) → pinned runner) or ran autocommit.
const txSpy = vi.hoisted(() => (vi.fn()));

const runMock = vi.hoisted(() => (vi.fn(async (q: any) => {
    if (!q || typeof q !== 'object') return undefined;
    const entityName = q.entity?.name ?? String(q.entity ?? '');
    const evidence = evidenceTables.get(entityName);
    if (evidence && (q.kind === 'select' || q.kind === 'selectOne')) {
        const found = evidence.filter(row => matchesWhere(row, q.where));
        return q.kind === 'selectOne' ? (found[0] ?? null) : found;
    }
    if (q.kind === 'selectOne') {
        const found = [...rows.values()].filter(r => matchesWhere(r, q.where));
        if (q.orderBy === 'createdAt desc') {
            found.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
        }
        return found[0] ?? null;
    }
    if (q.kind === 'select') {
        let found = [...rows.values()].filter(r => matchesWhere(r, q.where) && matchesAlso(r, q.also));
        if (q.orderBy === 'ID asc') found.sort((a, b) => a.ID.localeCompare(b.ID));
        if (typeof q.limitValue === 'number') found = found.slice(0, q.limitValue);
        if (Array.isArray(q.columns)) {
            return found.map(r => Object.fromEntries(q.columns.map((c: string) => [c, (r as any)[c]])));
        }
        return found;
    }
    if (q.kind === 'insert') {
        if (lockInjector.failInserts > 0) {
            lockInjector.failInserts--;
            throw new Error('database is locked');
        }
        if (lockInjector.insertError) {
            const failure = lockInjector.insertError;
            lockInjector.insertError = null;
            throw failure;
        }
        const entry = Array.isArray(q.entry) ? q.entry[0] : q.entry;
        // Enforce the (sessionId, kind, idempotencyKey) unique constraint the
        // real DB carries, so the concurrent-collision recovery path is testable.
        // NULL keys never collide (matches SQLite/Postgres NULL-distinct semantics).
        if (entry.idempotencyKey != null) {
            for (const r of rows.values()) {
                if (r.sessionId === (entry.sessionId ?? null)
                    && r.kind === entry.kind
                    && r.idempotencyKey === entry.idempotencyKey) {
                    throw new Error('UNIQUE constraint failed: midnight_BackgroundJobs.sessionId, midnight_BackgroundJobs.kind, midnight_BackgroundJobs.idempotencyKey');
                }
            }
        }
        for (const column of REQUIRED_JOB_COLUMNS) {
            if (entry[column] == null) throw new Error(`NOT NULL constraint failed: midnight_BackgroundJobs.${column}`);
        }
        const given = Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
        const now = new Date().toISOString();
        const row: Row = { ...jobRow(entry.ID), attempt: 0, ...given, createdAt: now, modifiedAt: now };
        rows.set(row.ID, row);
        return undefined;
    }
    if (q.kind === 'update') {
        if (lockInjector.failUpdates > 0 && (!lockInjector.matchStatus || q.set?.status === lockInjector.matchStatus)) {
            lockInjector.failUpdates--;
            throw new Error('database is locked');
        }
        const evidenceTarget = evidenceTables.get(entityName);
        if (evidenceTarget) {
            // Evidence tables are writable too: apply the patch, honouring the `-=` / `+=` operators.
            let n = 0;
            for (const row of evidenceTarget) {
                if (!matchesWhere(row, q.where)) continue;
                for (const [k, v] of Object.entries(q.set ?? {})) {
                    if (v && typeof v === 'object' && '-=' in (v as any)) row[k] = (row[k] ?? 0) - (v as any)['-='];
                    else if (v && typeof v === 'object' && '+=' in (v as any)) row[k] = (row[k] ?? 0) + (v as any)['+='];
                    else row[k] = v;
                }
                n++;
            }
            return n;
        }
        let affected = 0;
        for (const row of rows.values()) {
            if (matchesWhere(row, q.where)) {
                Object.assign(row, q.set, { modifiedAt: new Date().toISOString() });
                affected++;
            }
        }
        return affected;
    }
    return undefined;
})));

// ---- cds mock --------------------------------------------------------------

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog, taggedQl } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const { SELECT, INSERT, UPDATE } = taggedQl();

    // db.tx(fn) calls fn with the same handle. db.tx(context) returns that handle, like CAP's runner of a request transaction.
    const dbHandle: any = {
        run: runMock,
        tx: (arg: any) => {
            txSpy(arg);
            return typeof arg === 'function' ? Promise.resolve(arg(dbHandle)) : dbHandle;
        }
    };

    const cds: any = {
        ql: { SELECT, INSERT, UPDATE },
        connect: { to: vi.fn(async () => dbHandle) },
        log: mockedCdsLog(),
        env: { requires: {} }
    };
    cds.default = cds;
    return cds;
});

vi.mock('../../srv/utils/nightgate-config', () => ({
    resolveNightgateRuntimeConfig: vi.fn(() => ({ network: 'preprod' })),
    getNightgateConfig:      vi.fn(() => ({}))
}));

// classifySubmissionError is the real implementation; it doesn't touch
// modules we'd need to stub. Verified by importing it without further mocks.

import {
    startJob,
    registerBackgroundJobProcessor,
    registerBackgroundJobReconciliationFinalizer,
    runChildCommand,
    WorkflowReconciliationRequiredError,
    getJobById,
    recoverInterruptedJobs,
    dropPendingJobsForClosedSessions,
    supersedeQueuedJobs,
    reconcileBackgroundJobs,
    refreshSucceededChainOutcomes,
    confirmChainOutcomesViaIndexer,
    settleRejectedSponsorAttempts,
    SponsorAttemptBookkeepingPendingError,
    registerChainOutcomeConfirmer,
    __resetForTests,
    __workflowParentKindsForTests,
    declareJobKind
} from '../../srv/submission/background-jobs';
import { JOB_KIND_TRAITS, LIGHT_KIND } from '../../srv/submission/job-kinds';
import { classifySubmissionError } from '../../srv/submission/TransactionSubmitter';
import { __setLockContentionBackoffForTests } from '../../srv/submission/db-write-retry';
import { encrypt as encryptAtRest, getEncryptionKey } from '../../srv/utils/crypto';
import { jobCommandBinding } from '../../srv/utils/envelope-bindings';
import { reportExternalExecution, reportSubmitted } from '../../srv/submission/job-execution-context';

// The function each test job runs, found by the token in its stored command.
const workOf = new Map<string, () => unknown>();

/** Starts a job whose processor runs `work`. The job carries a stored command like every job of the server. */
function startWorkJob(args: Omit<Parameters<typeof startJob>[0], 'command' | 'commandVersion' | 'requestedBy'> & { requestedBy?: string; work: () => unknown }) {
    const { work, requestedBy, ...rest } = args;
    const token = randomUUID();
    workOf.set(token, work);
    registerBackgroundJobProcessor(rest.kind, 1, JOB_KIND_TRAITS[rest.kind] ?? LIGHT_KIND, async (command) => workOf.get((command as { work: string }).work)!());
    return startJob({ ...rest, requestedBy: requestedBy ?? 'alice', commandVersion: 1, command: { op: 'testWork', work: token } });
}

/** Lets a started job run: its dispatch waits for setImmediate, and its body takes a few more turns. */
async function flushJobs(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
}

beforeEach(() => {
    rows.clear();
    workOf.clear();
    for (const table of evidenceTables.values()) table.length = 0;
    runMock.mockClear();
    lockInjector.failUpdates = 0;
    lockInjector.matchStatus = null;
    lockInjector.insertError = null;
    __resetForTests();
    // The production kinds carry their table traits here too (concurrency class, parent set).
    for (const [kind, traits] of Object.entries(JOB_KIND_TRAITS)) declareJobKind(kind, traits);
});

// ---- startJob: admission, dispatch and status transitions -----------------

describe('startJob: admission, dispatch and status transitions', () => {
    test('refuses an idempotency key longer than the column before writing anything', async () => {
        registerBackgroundJobProcessor('keyedKind', 1, LIGHT_KIND, async () => ({ ok: true }));
        const before = rows.size;
        await expect(startJob({
            kind: 'keyedKind', sessionId: 'sess-1', requestedBy: 'alice', idempotencyKey: 'k'.repeat(129),
            request: {}, commandVersion: 1, command: { op: 'x' }
        })).rejects.toMatchObject({ status: 400, code: 'IDEMPOTENCY_KEY_INVALID' });
        expect(rows.size).toBe(before);
        await expect(startJob({
            kind: 'keyedKind', sessionId: 'sess-1', requestedBy: 'alice', idempotencyKey: 'k'.repeat(128),
            request: {}, commandVersion: 1, command: { op: 'x' }
        })).resolves.toMatchObject({ jobId: expect.any(String) });
    });

    test('stamps the agent grant on the row and hands it down to child jobs; other principals leave it null', async () => {
        registerBackgroundJobProcessor('grantedKind', 1, LIGHT_KIND, async () => ({ ok: true }));
        const granted = await startJob({
            kind: 'grantedKind', sessionId: 'sess-1', requestedBy: 'alice', grantId: 'grant-7',
            request: {}, commandVersion: 1, command: { op: 'x' }
        });
        const plain = await startJob({
            kind: 'grantedKind', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { op: 'y' }
        });
        await flushJobs();
        expect(rows.get(granted.jobId)?.grantId).toBe('grant-7');
        expect(rows.get(plain.jobId)?.grantId).toBeNull();

        registerBackgroundJobProcessor('childOfGrant', 1, LIGHT_KIND, async () => ({ txHash: '0xchild' }));
        const parent = {
            ID: 'parent-granted', kind: 'workflow', sessionId: 'sess-1', requestedBy: 'alice', grantId: 'grant-7', commandVersion: 1
        } as any;
        const childPromise = runChildCommand({
            parent, kind: 'childOfGrant', step: 'one', commandVersion: 1, request: {}, command: { op: 'submit' }
        });
        await flushJobs();
        await childPromise;
        const child = [...rows.values()].find(r => r.parentJobId === 'parent-granted');
        expect(child?.grantId).toBe('grant-7');
    });

    test('marks a partially effective workflow for reconciliation instead of failed', async () => {
        registerBackgroundJobProcessor('partialWorkflow', 1, LIGHT_KIND, async () => {
            throw new WorkflowReconciliationRequiredError('step one succeeded; step two failed');
        });
        const ret = await startJob({
            kind: 'partialWorkflow', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { op: 'workflow' }
        });
        await flushJobs();

        expect(rows.get(ret.jobId)).toMatchObject({
            status: 'reconciliation_required',
            errorCode: 'CHILD_RECONCILIATION_REQUIRED',
            errorMessage: 'step one succeeded; step two failed'
        });
    });

    test('an admission that stays locked AFTER a completed step demands reconciliation, not failure', async () => {
        // The parent carries no transaction of its own, so an ordinary error marks
        // it `failed` and the parent reconciler never looks at it again. With
        // step one already on chain, a retry would spend those fees twice.
        const processor = vi.fn(async () => ({ txHash: '0xstep-one' }));
        registerBackgroundJobProcessor('childStep', 1, LIGHT_KIND, processor);
        const parent = {
            ID: 'parent-busy', kind: 'workflow', sessionId: 'sess-1', requestedBy: 'alice', commandVersion: 1
        } as any;

        const firstPromise = runChildCommand({
            parent, kind: 'childStep', step: 'one', commandVersion: 1,
            request: { step: 'one' }, command: { op: 'submit' }
        });
        await flushJobs();
        await firstPromise;

        __setLockContentionBackoffForTests([0, 0, 0, 0, 0]);
        lockInjector.failInserts = 99;
        try {
            await expect(runChildCommand({
                parent, kind: 'childStep', step: 'two', commandVersion: 1,
                request: { step: 'two' }, command: { op: 'submit' }
            })).rejects.toBeInstanceOf(WorkflowReconciliationRequiredError);
        } finally {
            lockInjector.failInserts = 0;
        }
    });

    test('an admission that stays locked with NOTHING done yet fails cleanly', async () => {
        // Nothing was written and nothing submitted, so this is busy, not
        // ambiguous: it must not drag an operator into reconciliation.
        registerBackgroundJobProcessor('childStep', 1, LIGHT_KIND, vi.fn(async () => ({ txHash: '0xnope' })));
        const parent = {
            ID: 'parent-clean', kind: 'workflow', sessionId: 'sess-1', requestedBy: 'alice', commandVersion: 1
        } as any;
        __setLockContentionBackoffForTests([0, 0, 0, 0, 0]);
        lockInjector.failInserts = 99;
        try {
            await expect(runChildCommand({
                parent, kind: 'childStep', step: 'one', commandVersion: 1,
                request: { step: 'one' }, command: { op: 'submit' }
            })).rejects.toMatchObject({ name: 'JobAdmissionBusyError' });
        } finally {
            lockInjector.failInserts = 0;
        }
    });

    test('deduplicates a deterministic workflow child and executes it only once', async () => {
        const processor = vi.fn(async () => ({ txHash: '0xchild' }));
        registerBackgroundJobProcessor('childStep', 1, LIGHT_KIND, processor);
        const parent = {
            ID: 'parent-1', kind: 'workflow', sessionId: 'sess-1', requestedBy: 'alice',
            commandVersion: 1
        } as any;
        const args = {
            parent, kind: 'childStep', step: 'submit-one', commandVersion: 1,
            request: { step: 'submit-one' }, command: { op: 'submit' }
        };
        const firstPromise = runChildCommand(args);
        await flushJobs();
        const first = await firstPromise;
        const second = await runChildCommand(args);

        expect(first).toEqual({ txHash: '0xchild' });
        expect(second).toEqual({ txHash: '0xchild' });
        expect(processor).toHaveBeenCalledTimes(1);
        const children = [...rows.values()].filter(row => row.parentJobId === 'parent-1');
        expect(children).toHaveLength(1);
        expect(children[0]).toMatchObject({ workflowStep: 'submit-one', status: 'succeeded' });
    });
    test('executes a versioned persisted command without an in-memory work closure', async () => {
        const processor = vi.fn(async (command: unknown) => ({ echoed: command }));
        registerBackgroundJobProcessor('durableTest', 1, LIGHT_KIND, processor);
        const ret = await startJob({
            kind: 'durableTest', sessionId: 'sess-1', requestedBy: 'alice',
            request: { value: 7 }, commandVersion: 1, command: { value: 7 }
        });
        await flushJobs();

        expect(processor).toHaveBeenCalledWith({ value: 7 }, expect.objectContaining({
            ID: ret.jobId, commandVersion: 1, requestedBy: 'alice'
        }));
        expect(rows.get(ret.jobId)).toMatchObject({ status: 'succeeded', commandVersion: 1, requestedBy: 'alice' });
    });

    test('encrypts private commands at rest and decrypts only for the processor', async () => {
        const processor = vi.fn(async () => ({ ok: true }));
        registerBackgroundJobProcessor('encryptedTest', 1, LIGHT_KIND, processor);
        const ret = await startJob({
            kind: 'encryptedTest', sessionId: 'sess-1', requestedBy: 'alice',
            request: { secretPresent: true }, commandVersion: 1,
            command: { privateState: 'top-secret-value' }, encryptCommand: true
        });
        const persisted = rows.get(ret.jobId)!;
        expect(persisted.commandEncoding).toBe('aes-gcm-v1');
        expect(persisted.command).not.toContain('top-secret-value');
        await flushJobs();
        expect(processor).toHaveBeenCalledWith({ privateState: 'top-secret-value' }, expect.anything());
    });
    test('returns { jobId, status: "pending" } and inserts a row before the job runs', async () => {
        const work = vi.fn(async () => ({ txId: 'tx-123' }));

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   { receiverAddress: 'addr', amount: '100' },
            work
        });

        expect(ret.status).toBe('pending');
        expect(ret.jobId).toMatch(/^[0-9a-f-]{36}$/i);
        const row = rows.get(ret.jobId)!;
        expect(row).toBeDefined();
        expect(row.status).toBe('pending');
        expect(row.kind).toBe('sendToken');
        expect(row.sessionId).toBe('sess-1');
        expect(row.request).toBe(JSON.stringify({ receiverAddress: 'addr', amount: '100' }));
        expect(row.payloadFingerprint).toMatch(HEX64_RE);
        // The job starts on setImmediate, after this call returned.
        expect(work).not.toHaveBeenCalled();
    });

    test('transitions pending → running → succeeded once the job ran', async () => {
        const work = vi.fn(async () => ({ ok: true, value: 42 }));

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   { receiverAddress: 'addr', amount: '100' },
            work
        });

        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('succeeded');
        expect(row.startedAt).toBeTruthy();
        expect(row.finishedAt).toBeTruthy();
        expect(JSON.parse(row.result!)).toEqual({ ok: true, value: 42 });
        expect(work).toHaveBeenCalledTimes(1);
    });

    test('failure path: row transitions to failed with classified errorCode', async () => {
        const err: any = new Error('Transaction pool full: 1016 Immediately Dropped');
        const work = vi.fn(async () => { throw err; });

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work
        });

        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('failed');
        expect(row.errorCode).toBe('1016');
        expect(row.errorMessage).toMatch(/Transaction pool full/);
        expect(row.finishedAt).toBeTruthy();
    });

    test('an unknown error fails the job as UNKNOWN_ERROR', async () => {
        const work = vi.fn(async () => { throw new Error('something exotic'); });

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work
        });

        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('failed');
        expect(row.errorCode).toBe('UNKNOWN_ERROR');
        expect(row.errorMessage).toContain('something exotic');
    });

    test('BigInt return values serialize cleanly into result', async () => {
        const work = vi.fn(async () => ({ amount: 12345678901234567890n }));

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work
        });

        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('succeeded');
        expect(JSON.parse(row.result!)).toEqual({ amount: '12345678901234567890' });
    });

    test('runs work outside the caller async context', async () => {
        const requestContext = new AsyncLocalStorage<string>();
        let contextSeenByWork: string | undefined;

        const ret = await requestContext.run('request-transaction', () => startWorkJob({
            kind: 'sendToken',
            sessionId: 'sess-1',
            request: {},
            work: async () => {
                contextSeenByWork = requestContext.getStore();
                await Promise.resolve();
                expect(requestContext.getStore()).toBeUndefined();
                return { ok: true };
            }
        }));

        await flushJobs();

        expect(contextSeenByWork).toBeUndefined();
        expect(rows.get(ret.jobId)?.status).toBe('succeeded');
    });

    test('does not execute work when the guarded pending claim affects zero rows', async () => {
        const work = vi.fn(async () => ({ ok: true }));
        const ret = await startWorkJob({ kind: 'sendToken', sessionId: 'sess-1', request: {}, work });
        Object.assign(rows.get(ret.jobId)!, { status: 'running', leaseOwner: 'another-worker' });

        await flushJobs();

        expect(work).not.toHaveBeenCalled();
        expect(rows.get(ret.jobId)).toMatchObject({ status: 'running', leaseOwner: 'another-worker' });
    });

    test('throws when kind or sessionId is missing', async () => {
        const base = { request: {}, requestedBy: 'alice', commandVersion: 1, command: { op: 'x' } };
        await expect(startJob({ ...base, kind: '', sessionId: 'x' })).rejects.toThrow(/kind/);
        await expect(startJob({ ...base, kind: 'k', sessionId: '' })).rejects.toThrow(/sessionId/);
    });
});

// ---- the external-effect boundary -------------------------------------------

describe('the external-effect boundary and live failures', () => {
    test('persists an external submission handle before the work completes', async () => {
        let release!: () => void;
        const ret = await startWorkJob({
            kind: 'deployContract',
            sessionId: 'sess-1',
            request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-1' });
                await reportSubmitted({ submissionId: 'sub-1', txId: '00abc' });
                // A later report with the hash alone keeps the identifier announced before.
                await reportSubmitted({ submissionId: 'sub-1', txHash: '0xabc' });
                await new Promise<void>(resolve => { release = resolve; });
                return { ok: true };
            }
        });
        await flushJobs();

        expect(rows.get(ret.jobId)).toMatchObject({
            status: 'submitted', submissionId: 'sub-1', txId: '00abc', txHash: '0xabc'
        });
        release();
        await flushJobs();
        expect(rows.get(ret.jobId)?.status).toBe('succeeded');
    });

    test('a SECOND reportExternalExecution in one job hits the one-external-submission invariant, not "Lease lost"', async () => {
        let secondCallError: unknown;
        await startWorkJob({
            kind: 'deployContract', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-first' });
                try {
                    await reportExternalExecution({ submissionId: 'sub-second' });
                } catch (err) {
                    secondCallError = err;
                    throw err;
                }
                return { ok: true };
            }
        });
        await flushJobs();
        expect(String((secondCallError as Error)?.message)).toMatch(/at most one external submission/);
        expect(String((secondCallError as Error)?.message)).not.toMatch(/Lease lost/);
    });

    test('a genuinely lost lease at the external-effect boundary reports "Lease lost"', async () => {
        let boundaryError: unknown;
        const ret = await startWorkJob({
            kind: 'deployContract', sessionId: 'sess-1', request: {},
            work: async () => {
                // Simulate another worker taking over before the boundary.
                rows.get(ret.jobId)!.leaseOwner = 'some-other-worker';
                try {
                    await reportExternalExecution({ submissionId: 'sub-stolen' });
                } catch (err) {
                    boundaryError = err;
                    throw err;
                }
                return { ok: true };
            }
        });
        await flushJobs();
        expect(String((boundaryError as Error)?.message)).toMatch(/Lease lost before markJobExternalExecution/);
    });

    test('routes a pre-broadcast live failure (no txId) to failed, not reconciliation', async () => {
        const ret = await startWorkJob({
            kind: 'deployContract', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-nobroadcast' });
                throw new Error('proof generation failed'); // no txId recorded -> no chain effect
            }
        });
        await flushJobs();
        expect(rows.get(ret.jobId)?.status).toBe('failed');
    });

    test('routes a live failure after an announced txId to reconciliation', async () => {
        const ret = await startWorkJob({
            kind: 'deployContract', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-ambiguous' });
                await reportSubmitted({ submissionId: 'sub-ambiguous', txId: '0xmaybe' });
                throw new Error('connection closed after broadcast');
            }
        });
        await flushJobs();
        expect(rows.get(ret.jobId)).toMatchObject({
            status: 'reconciliation_required',
            errorCode: 'EXTERNAL_EXECUTION_FAILED',
            txId: '0xmaybe'
        });
    });

    test('parks an ambiguous submit (no node status, not on the indexer) under BROADCAST_UNCONFIRMED, not the failure code', async () => {
        const ret = await startWorkJob({
            kind: 'sponsorUnbound', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-unconfirmed' });
                await reportSubmitted({ submissionId: 'sub-unconfirmed', txId: '00unconfirmed' });
                // The worker RPC delivers its submit failure code on the error.
                throw Object.assign(new Error('submit watch timed out after 75000ms without a Finalized status'), { code: 'ambiguous' });
            }
        });
        await flushJobs();
        const row = rows.get(ret.jobId)!;
        expect(row).toMatchObject({ status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00unconfirmed' });
        expect(String(row.errorMessage)).toMatch(/BROADCAST_NOT_INCLUDED/);
    });

    test('reads a timeout by the announcement: retryable before it, unconfirmed after it', async () => {
        const before = await startWorkJob({
            kind: 'deployContract', sessionId: 'sess-1', request: {},
            work: async () => { throw new Error('request timeout'); }
        });
        const after = await startWorkJob({
            kind: 'sponsorUnbound', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-timeout' });
                await reportSubmitted({ submissionId: 'sub-timeout', txId: '00timedout' });
                throw new Error('request timeout');
            }
        });
        await flushJobs();
        expect(rows.get(before.jobId)).toMatchObject({ status: 'failed', errorCode: 'NETWORK_OR_TIMEOUT' });
        expect(rows.get(after.jobId)).toMatchObject({ status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED', txId: '00timedout' });
    });
});

// ---- reconciliation of parked jobs ------------------------------------------

describe('reconciliation of parked jobs', () => {
    test('every workflow parent kind is reconciled as a parent (none falls through to the leaf path)', () => {
        // A parent row carries no transaction; the leaf sweep would skip it forever.
        // Every handler kind whose executor drives runChild must be listed.
        const parents = __workflowParentKindsForTests();
        for (const kind of [
            'proveFieldPredicate', 'proveClaims',
            'proveFieldEquality', 'proveFieldMembership',
            'proveDocumentIntegrity', 'proveDocumentDiff'
        ]) {
            expect(parents.has(kind), kind).toBe(true);
        }
    });

    test('resolves a reconciliation job from the indexer confirmer and records the inclusion coordinates', async () => {
        const ret = await startWorkJob({
            kind: 'deployContract', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-final' });
                await reportSubmitted({ submissionId: 'sub-final', txId: '00final' });
                throw new Error('reply lost');
            }
        });
        await flushJobs();
        evidenceTables.get('midnight.PendingSubmissions')!.push({
            ID: 'sub-final', txId: '00final', contractAddress: '0xcontract', status: 'included'
        });
        registerEvidenceFinalizer('deployContract');
        // The crawler cannot correlate the job (it indexes extrinsic hashes);
        // the confirmer answers by the ledger identifier the job stores.
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711, blockHash: '0xb4711', txHash: '0xi1' }));
        try {
            expect(await reconcileBackgroundJobs()).toBe(0);
            expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        } finally {
            registerChainOutcomeConfirmer(null);
        }
        expect(rows.get(ret.jobId)).toMatchObject({ status: 'succeeded', errorCode: null, chainStatus: 'success', blockHeight: 4711, blockHash: '0xb4711', txId: '00final', txHash: '0xi1' });
        expect(JSON.parse(rows.get(ret.jobId)!.result!)).toMatchObject({ reconciled: true, txId: '00final', txHash: '0xi1', contractAddress: '0xcontract' });
        expect(evidenceTables.get('midnight.PendingSubmissions')![0]).toMatchObject({ status: 'finalized', blockHeight: 4711, txHash: '0xi1' });
    });

    test('a PROVEN on-chain failure of an identifier-keyed job (call did NOT apply) fails terminally WITH the confirmer block height, never reconciliation_required', async () => {
        registerChainOutcomeConfirmer(async () => ({ status: 'failure', blockHeight: 42, blockHash: '0xb42' }));
        registerBackgroundJobProcessor('sponsorUnbound', 1, JOB_KIND_TRAITS.sponsorUnbound, async () => {
            await reportExternalExecution({ submissionId: 'sub-partial' });
            await reportSubmitted({ submissionId: 'sub-partial', txId: '00partial' });
            // What the worker RPC hands the main thread: the code and the height ride as data.
            const err: any = new Error('sponsored transaction 00partial is in block 42 but its contract call did NOT apply (ledger result PARTIAL_SUCCESS)');
            err.name = 'TxFailedError';
            err.code = 'landed-not-applied'; err.blockHeight = 42;
            throw err;
        });
        const ret = await startJob({
            kind: 'sponsorUnbound', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { unboundTxB64: 'x' }
        });
        await flushJobs();
        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('failed');
        expect(row.errorCode).toBe('CHAIN_EXECUTION_FAILED');
        expect((row as any).chainStatus).toBe('failure');
        // The rollback coordinate: without it a reorg could never revert this failure.
        expect((row as any).blockHeight).toBe(42);
        expect(row.txId).toBe('00partial');
        expect(row.leaseOwner).toBeNull();
    });

    test('a proven on-chain failure parks for the reconciliation pass when no confirmer answers (no evidence without generation-checked coordinates)', async () => {
        registerChainOutcomeConfirmer(null);
        registerBackgroundJobProcessor('sponsorUnbound', 1, JOB_KIND_TRAITS.sponsorUnbound, async () => {
            await reportExternalExecution({ submissionId: 'sub-noheight' });
            await reportSubmitted({ submissionId: 'sub-noheight', txId: '00noheight' });
            const err: any = new Error('sponsored transaction 00noheight is in block ? but its contract call did NOT apply');
            err.name = 'TxFailedError';
            err.code = 'landed-not-applied';
            throw err;
        });
        const ret = await startJob({
            kind: 'sponsorUnbound', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { unboundTxB64: 'x' }
        });
        await flushJobs();
        expect(rows.get(ret.jobId)).toMatchObject({ status: 'reconciliation_required', errorCode: 'CHAIN_EXECUTION_FAILED_UNCONFIRMED', txId: '00noheight' });
        expect((rows.get(ret.jobId) as any).blockHeight ?? null).toBeNull();
    });

    // A rejected sponsoring attempt whose bookkeeping could not commit parks under a persisted
    // marker; the settle pass re-runs that bookkeeping until it commits.
    test('a rejected attempt whose bookkeeping failed parks under REJECTED_ATTEMPT_BOOKKEEPING_PENDING, and the settle pass closes row, refunds the grant and fails the job', async () => {
        registerBackgroundJobProcessor('sponsorUnbound', 1, JOB_KIND_TRAITS.sponsorUnbound, async () => {
            await reportExternalExecution({ submissionId: 'sub-unbooked' });
            await reportSubmitted({ submissionId: 'sub-unbooked', txId: '00rejected' });
            throw new SponsorAttemptBookkeepingPendingError('close/refund/hash could not be committed', { submissionId: 'sub-unbooked', txId: '00rejected', grantId: 'grant-1', refund: 1 });
        });
        const ret = await startJob({
            kind: 'sponsorUnbound', sessionId: 'sponsor-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { unboundTxB64: 'x', grantId: 'grant-1' }
        });
        await flushJobs();
        expect(rows.get(ret.jobId)).toMatchObject({ status: 'reconciliation_required', errorCode: 'REJECTED_ATTEMPT_BOOKKEEPING_PENDING', txId: '00rejected' });

        // the durable state the settle pass works from: the open attempt row with its reservation, and the grant
        evidenceTables.get('midnight.PendingSubmissions')!.push({
            ID: 'sub-unbooked', txId: '00rejected', status: 'pending',
            submitIntentData: JSON.stringify({ deployed: ['cc'.repeat(32)], deployReservation: { grantId: 'grant-1', count: 1 } })
        });
        evidenceTables.get('midnight.AgentGrants')!.push({ ID: 'grant-1', deploysUsed: 1, maxDeploys: 1 });

        expect(await settleRejectedSponsorAttempts()).toBe(1);
        const job = rows.get(ret.jobId)!;
        expect(job).toMatchObject({ status: 'failed', errorCode: 'SPONSOR_ATTEMPT_REJECTED', txId: null });
        expect(job.errorMessage).toMatch(/rejected before inclusion/);
        expect(evidenceTables.get('midnight.PendingSubmissions')!.find(r => r.ID === 'sub-unbooked')).toMatchObject({ status: 'failed', errorCode: 'REJECTED' });
        expect(evidenceTables.get('midnight.AgentGrants')!.find(r => r.ID === 'grant-1')?.deploysUsed).toBe(0);
        // idempotent: nothing left to settle, nothing refunded twice
        expect(await settleRejectedSponsorAttempts()).toBe(0);
        expect(await settleRejectedSponsorAttempts()).toBe(0);
        expect(evidenceTables.get('midnight.AgentGrants')!.find(r => r.ID === 'grant-1')?.deploysUsed).toBe(0);
    });

    test('the settle pass refunds NOTHING for an attempt row that was already closed, and still fails the parked job', async () => {
        putJob('job-unbooked-closed', {
            kind: 'sponsorUnbound', sessionId: 'sponsor-1', status: 'reconciliation_required', request: '{}',
            errorCode: 'REJECTED_ATTEMPT_BOOKKEEPING_PENDING', errorMessage: 'x', startedAt: new Date().toISOString(),
            submissionId: 'sub-closed', txId: '00closed'
        });
        evidenceTables.get('midnight.PendingSubmissions')!.push({
            ID: 'sub-closed', txId: '00closed', status: 'failed', errorCode: 'REJECTED',
            submitIntentData: JSON.stringify({ deployReservation: { grantId: 'grant-2', count: 1 } })
        });
        evidenceTables.get('midnight.AgentGrants')!.push({ ID: 'grant-2', deploysUsed: 1, maxDeploys: 1 });
        expect(await settleRejectedSponsorAttempts()).toBe(1);
        expect(rows.get('job-unbooked-closed')).toMatchObject({ status: 'failed', errorCode: 'SPONSOR_ATTEMPT_REJECTED', txId: null });
        expect(evidenceTables.get('midnight.AgentGrants')!.find(r => r.ID === 'grant-2')?.deploysUsed).toBe(1);
    });

    test('keeps the job in reconciliation when its projection finalizer fails', async () => {
        registerBackgroundJobProcessor('projectionLeaf', 1, LIGHT_KIND, async () => {
            await reportExternalExecution({ submissionId: 'sub-projection' });
            await reportSubmitted({ submissionId: 'sub-projection', txId: '00projection' });
            throw new Error('reply lost');
        });
        registerBackgroundJobReconciliationFinalizer('projectionLeaf', 1, async () => {
            throw new Error('projection database unavailable');
        });
        const ret = await startJob({
            kind: 'projectionLeaf', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { resourceId: 'r1' }
        });
        await flushJobs();
        evidenceTables.get('midnight.PendingSubmissions')!.push({ ID: 'sub-projection', txId: '00projection', status: 'included' });
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 1 }));
        try {
            expect(await confirmChainOutcomesViaIndexer()).toBe(0);
            expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        } finally {
            registerChainOutcomeConfirmer(null);
        }
        expect(rows.get(ret.jobId)?.status).toBe('reconciliation_required');
    });

    test('keeps a job open while the indexer has not confirmed its identifier', async () => {
        const ret = await startWorkJob({
            kind: 'submitContractCall', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-open' });
                await reportSubmitted({ submissionId: 'sub-open', txId: '00open' });
                throw new Error('reply lost');
            }
        });
        await flushJobs();
        evidenceTables.get('midnight.PendingSubmissions')!.push({ ID: 'sub-open', txId: '00open', status: 'included' });
        expect(await reconcileBackgroundJobs()).toBe(0);
        registerChainOutcomeConfirmer(async () => null);
        try {
            expect(await confirmChainOutcomesViaIndexer()).toBe(0);
            expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        } finally {
            registerChainOutcomeConfirmer(null);
        }
        expect(rows.get(ret.jobId)?.status).toBe('reconciliation_required');
        expect(evidenceTables.get('midnight.PendingSubmissions')![0]).toMatchObject({ status: 'included' });
    });

    test('keeps workflow success separate from a later canonical chain failure', async () => {
        const ret = await startWorkJob({
            kind: 'submitContractCall', sessionId: 'sess-1', request: {},
            work: async () => {
                await reportExternalExecution({ submissionId: 'sub-chain-fail' });
                await reportSubmitted({ submissionId: 'sub-chain-fail', txId: '00chainfail' });
                return { txId: '00chainfail', status: 'included' };
            }
        });
        await flushJobs();
        evidenceTables.get('midnight.PendingSubmissions')!.push({ ID: 'sub-chain-fail', txId: '00chainfail', status: 'included' });
        registerChainOutcomeConfirmer(async () => ({ status: 'failure', blockHeight: 77, blockHash: '0xb77', txHash: '0xi77' }));
        try {
            expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        } finally {
            registerChainOutcomeConfirmer(null);
        }
        expect(rows.get(ret.jobId)).toMatchObject({ status: 'succeeded', chainStatus: 'failure', blockHeight: 77, blockHash: '0xb77' });
        expect(rows.get(ret.jobId)?.chainFinalizedAt).toBeTruthy();
        expect(evidenceTables.get('midnight.PendingSubmissions')![0]).toMatchObject({ status: 'failed', errorCode: 'CHAIN_EXECUTION_FAILED', blockHeight: 77 });
    });

    test('requeues a reconciliation parent only after every durable child succeeded', async () => {
        putJob('parent-ready', { kind: 'proveFieldPredicate', status: 'reconciliation_required' });
        putJob('child-a', { kind: 'fieldAnchorRoot', status: 'succeeded', parentJobId: 'parent-ready', workflowStep: 'commitValue' });
        putJob('child-b', { kind: 'fieldPredicateProof', status: 'succeeded', parentJobId: 'parent-ready', workflowStep: 'provePredicate' });

        putJob('parent-waiting', { kind: 'proveFieldPredicate', status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' });
        putJob('child-c', { kind: 'fieldAnchorRoot', status: 'succeeded', parentJobId: 'parent-waiting', workflowStep: 'commitValue' });
        putJob('child-d', { kind: 'fieldPredicateProof', status: 'reconciliation_required', parentJobId: 'parent-waiting', workflowStep: 'provePredicate' });

        expect(await reconcileBackgroundJobs()).toBe(1);
        expect(rows.get('parent-ready')).toMatchObject({ status: 'pending', errorCode: null, errorMessage: null });
        expect(rows.get('parent-waiting')).toMatchObject({ status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED' });
    });
});

describe('bounded background scans remain fair beyond one page', () => {
    const putRow = (ID: string, patch: Partial<Row>): Row => putJob(ID, settledJob(patch));

    // The next pass a minute later, when the shared lookup budget has refilled.
    const laterPass = (): void => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 60_000); };
    afterEach(() => { vi.useRealTimers(); });

    test('advances past 100 unresolved reconciliation rows', async () => {
        for (let i = 0; i < 101; i++) {
            putRow(`recon-${String(i).padStart(3, '0')}`, {
                status: 'reconciliation_required', result: null,
                submissionId: i === 100 ? 'sub-late' : `sub-open-${i}`,
                txId: i === 100 ? '00late' : `00open${i}`
            });
        }
        evidenceTables.get('midnight.PendingSubmissions')!.push({ ID: 'sub-late', txId: '00late', status: 'included' });
        registerEvidenceFinalizer('submitContractCall');
        registerChainOutcomeConfirmer(async (ref) => ref.txId === '00late' ? { status: 'success', blockHeight: 5 } : null);
        try {
            expect(await confirmChainOutcomesViaIndexer()).toBe(0);
            laterPass();
            expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        } finally {
            registerChainOutcomeConfirmer(null);
        }
        expect(rows.get('recon-100')).toMatchObject({ status: 'succeeded', chainStatus: 'success', blockHeight: 5 });
    });

    test('advances past 100 unresolved pending chain outcomes', async () => {
        for (let i = 0; i < 101; i++) {
            putRow(`chain-${String(i).padStart(3, '0')}`, {
                chainStatus: 'pending', submissionId: i === 100 ? 'sub-late' : `sub-open-${i}`,
                txId: i === 100 ? '00late' : `00open${i}`
            });
        }
        evidenceTables.get('midnight.PendingSubmissions')!.push({ ID: 'sub-late', txId: '00late', status: 'included' });
        registerChainOutcomeConfirmer(async (ref) => ref.txId === '00late' ? { status: 'success', blockHeight: 6 } : null);
        try {
            expect(await confirmChainOutcomesViaIndexer()).toBe(0);
            laterPass();
            expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        } finally {
            registerChainOutcomeConfirmer(null);
        }
        expect(rows.get('chain-100')).toMatchObject({ chainStatus: 'success', blockHeight: 6 });
    });

    test('advances past 100 unresolved workflow parents', async () => {
        for (let i = 0; i < 101; i++) {
            putRow(`parent-${String(i).padStart(3, '0')}`, {
                kind: 'proveFieldPredicate', chainStatus: 'pending', txId: null
            });
        }
        putRow('child-late', {
            kind: 'fieldPredicateProof', parentJobId: 'parent-100', chainStatus: 'success', txId: '0xchild'
        });

        expect(await refreshSucceededChainOutcomes()).toBe(0);
        expect(await refreshSucceededChainOutcomes()).toBe(1);
        expect(rows.get('parent-100')).toMatchObject({ chainStatus: 'success' });
    });

    test('a workflow parent whose children all ended and one was dropped is dropped, not pending forever', async () => {
        putRow('parent-drop', { kind: 'proveFieldPredicate', chainStatus: 'pending', txId: null });
        putRow('child-ok', { kind: 'fieldPredicateProof', parentJobId: 'parent-drop', chainStatus: 'success', txId: '0xok' });
        putRow('child-gone', { kind: 'fieldPredicateProof', parentJobId: 'parent-drop', chainStatus: 'dropped', txId: '0xgone' });
        expect(await refreshSucceededChainOutcomes()).toBe(1);
        expect(rows.get('parent-drop')).toMatchObject({ chainStatus: 'dropped' });
    });
});

// ---- Crawler-free chain-outcome confirmation -------------------------------

describe('confirmChainOutcomesViaIndexer: crawler-free chainStatus advance', () => {
    const putSucceeded = (ID: string, patch: Partial<Row>): Row => putJob(ID, settledJob({ chainStatus: 'pending', ...patch }));

    afterEach(() => registerChainOutcomeConfirmer(null));

    test('is a no-op when no confirmer is registered', async () => {
        putSucceeded('job-noconfirmer', { txId: '0xaaa' });
        expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        expect(rows.get('job-noconfirmer')?.chainStatus).toBe('pending');
    });

    test('advances a pending leaf to success without the crawler tables', async () => {
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
        putSucceeded('job-ok', { txId: '0xok' });
        // evidenceTables intentionally empty: no PendingSubmissions / Transactions needed.
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(rows.get('job-ok')).toMatchObject({ status: 'succeeded', chainStatus: 'success' });
        expect(rows.get('job-ok')?.chainFinalizedAt).toBeTruthy();
    });

    test('advances a legacy (null chainStatus) leaf to failure, keeping status succeeded', async () => {
        registerChainOutcomeConfirmer(async () => ({ status: 'failure', blockHeight: 4711 }));
        putSucceeded('job-legacy', { txId: '0xfail', chainStatus: null });
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(rows.get('job-legacy')).toMatchObject({ status: 'succeeded', chainStatus: 'failure' });
    });

    test('finalizes the attempt row with the outcome (without the crawler nothing else moves it past included)', async () => {
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
        putSucceeded('job-row', { txId: 'bare1', submissionId: 'sub-row' });
        evidenceTables.get('midnight.PendingSubmissions')!.push({ ID: 'sub-row', txId: 'bare1', status: 'included' });
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(evidenceTables.get('midnight.PendingSubmissions')![0]).toMatchObject({ status: 'finalized' });
        expect(evidenceTables.get('midnight.PendingSubmissions')![0].finalizedAt).toBeTruthy();

        registerChainOutcomeConfirmer(async () => ({ status: 'failure', blockHeight: 4711 }));
        putSucceeded('job-row-fail', { txId: 'bare2' });
        evidenceTables.get('midnight.PendingSubmissions')!.push({ ID: 'sub-row-fail', txId: 'bare2', status: 'included' });
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(evidenceTables.get('midnight.PendingSubmissions')![1]).toMatchObject({ status: 'failed', errorCode: 'CHAIN_EXECUTION_FAILED' });
    });

    test('leaves the job pending when the tx is not yet finalized (null outcome)', async () => {
        registerChainOutcomeConfirmer(async () => null);
        putSucceeded('job-pending', { txId: '0xnotyet' });
        expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        expect(rows.get('job-pending')?.chainStatus).toBe('pending');
    });

    test('asks again about a job without an outcome only after a pause that doubles per lookup', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const start = Date.now();
            const confirmer = vi.fn(async () => null);
            registerChainOutcomeConfirmer(confirmer);
            putSucceeded('job-wait', { txId: '0xwait' });
            const passAt = async (ms: number) => { vi.setSystemTime(start + ms); await confirmChainOutcomesViaIndexer(); };
            await passAt(0);
            await passAt(2_000);
            expect(confirmer).toHaveBeenCalledTimes(1);
            await passAt(5_000);
            expect(confirmer).toHaveBeenCalledTimes(2);
            await passAt(14_000);
            expect(confirmer).toHaveBeenCalledTimes(2);
            await passAt(15_000);
            expect(confirmer).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a lookup that throws pauses the job the same way', async () => {
        const confirmer = vi.fn(async () => { throw new Error('403 Forbidden'); });
        registerChainOutcomeConfirmer(confirmer);
        putSucceeded('job-403', { txId: '0x403' });
        await confirmChainOutcomesViaIndexer();
        await confirmChainOutcomesViaIndexer();
        expect(confirmer).toHaveBeenCalledTimes(1);
    });

    test('failed lookups pause a job at most a minute, and a later answer starts the normal backoff from the start', async () => {
        const start = Date.now();
        vi.useFakeTimers({ toFake: ['Date'], now: start });
        try {
        let failing = true;
        const confirmer = vi.fn(async () => { if (failing) throw new Error('403 Forbidden'); return null; });
        registerChainOutcomeConfirmer(confirmer);
        putSucceeded('job-outage', { txId: '0xfeed' });
        // An hour of outage, far longer than the doubling needs to reach its cap.
        for (let elapsed = 0; elapsed < 3_600_000; elapsed += 30_000) {
            vi.setSystemTime(start + elapsed);
            await confirmChainOutcomesViaIndexer();
        }
        const during = confirmer.mock.calls.length;
        expect(during).toBeGreaterThanOrEqual(55);
        failing = false;
        vi.setSystemTime(start + 3_600_000 + 60_000);
        await confirmChainOutcomesViaIndexer();
        expect(confirmer).toHaveBeenCalledTimes(during + 1);
        vi.setSystemTime(start + 3_600_000 + 60_000 + 4_000);
        await confirmChainOutcomesViaIndexer();
        expect(confirmer).toHaveBeenCalledTimes(during + 1);
        vi.setSystemTime(start + 3_600_000 + 60_000 + 5_000);
        await confirmChainOutcomesViaIndexer();
        expect(confirmer).toHaveBeenCalledTimes(during + 2);
        } finally {
            vi.useRealTimers();
        }
    });

    test('spends at most the shared lookup budget per pass over all jobs', async () => {
        vi.stubEnv('NIGHTGATE_CHAIN_CONFIRM_LOOKUPS_PER_MINUTE', '60');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const confirmer = vi.fn(async () => null);
            registerChainOutcomeConfirmer(confirmer);
            for (let i = 0; i < 50; i++) putSucceeded(`job-budget-${String(i).padStart(2, '0')}`, { txId: `0xb${i}` });
            await confirmChainOutcomesViaIndexer();
            expect(confirmer).toHaveBeenCalledTimes(10);
            await confirmChainOutcomesViaIndexer();
            expect(confirmer).toHaveBeenCalledTimes(10);
        } finally {
            vi.useRealTimers();
        }
    });

    test('resolves a BOUND kind parked in reconciliation_required with an identifier (crawler off: no other evidence exists)', async () => {
        registerEvidenceFinalizer('submitContractCall');
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
        putJob('job-recon-bound', {
            kind: 'submitContractCall', status: 'reconciliation_required', request: '{}', chainStatus: 'pending',
            errorCode: 'EXTERNAL_EXECUTION_FAILED', errorMessage: 'watch timed out',
            txId: '00bound'.padEnd(64, '0'), command: JSON.stringify({ op: 'call' })
        });
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(rows.get('job-recon-bound')).toMatchObject({ status: 'succeeded', chainStatus: 'success', errorCode: null });
        expect(JSON.parse(rows.get('job-recon-bound')!.result as string)).toEqual({ txId: '00bound'.padEnd(64, '0'), txHash: null, contractAddress: null, circuits: [], reconciled: true });
    });

    test('a landed job whose kind has no finalizer stays parked, so its table writes are not skipped', async () => {
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
        putJob('job-recon-none', {
            kind: 'submitContractCall', status: 'reconciliation_required', request: '{}', chainStatus: 'pending',
            errorCode: 'EXTERNAL_EXECUTION_FAILED', errorMessage: 'watch timed out',
            txId: '00none'.padEnd(64, '0'), command: JSON.stringify({ op: 'call' })
        });
        expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        expect(rows.get('job-recon-none')).toMatchObject({ status: 'reconciliation_required', result: null });
    });

    // The crawler-free path resolves identifier-keyed sponsor jobs from reconciliation_required too;
    // a reconciled success runs the kind's registered finalizer and reports its result.
    test('runs the registered finalizer for a reconciled identifier-keyed job and persists its result', async () => {
        const finalizer = vi.fn(async (_cmd: unknown, _job: unknown, evidence: any) => ({ txId: evidence.txId, txHash: evidence.txHash, deployed: ['cc'.repeat(32)] }));
        registerBackgroundJobReconciliationFinalizer('sponsorUnbound', 1, finalizer);
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711, txHash: 'ee'.repeat(32) }));
        putJob('job-recon-deploy', {
            kind: 'sponsorUnbound', sessionId: 'sponsor-1', status: 'reconciliation_required', request: '{}', chainStatus: 'pending', errorCode: 'PROCESS_RESTART_RECONCILE', errorMessage: 'x',
            txId: '00recon'.padEnd(64, '0'), command: JSON.stringify({ op: 'sponsorUnbound', grantId: 'grant-1' })
        });
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(finalizer).toHaveBeenCalledTimes(1);
        expect(finalizer.mock.calls[0][0]).toEqual({ op: 'sponsorUnbound', grantId: 'grant-1' });
        // The evidence names the job's identifier and the hash the indexer reported.
        expect(finalizer.mock.calls[0][2]).toMatchObject({ txId: '00recon'.padEnd(64, '0'), txHash: 'ee'.repeat(32) });
        const row = rows.get('job-recon-deploy')!;
        expect(row).toMatchObject({ status: 'succeeded', chainStatus: 'success' });
        expect(JSON.parse(String(row.result))).toMatchObject({ deployed: ['cc'.repeat(32)], txId: '00recon'.padEnd(64, '0'), txHash: 'ee'.repeat(32), reconciled: true });
    });

    test('decrypts a bound aes-gcm command for the reconciliation finalizer', async () => {
        const finalizer = vi.fn(async (_cmd: unknown, _job: unknown, _evidence: unknown) => ({}));
        registerBackgroundJobReconciliationFinalizer('sponsorUnbound', 1, finalizer);
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
        const command = encryptAtRest(JSON.stringify({ op: 'sponsorUnbound', grantId: 'grant-enc' }), getEncryptionKey(), jobCommandBinding('job-recon-enc'));
        putJob('job-recon-enc', {
            kind: 'sponsorUnbound', sessionId: 'sponsor-1', status: 'reconciliation_required', request: '{}', chainStatus: 'pending', errorCode: 'BROADCAST_UNCONFIRMED', errorMessage: 'x',
            txId: '00encr'.padEnd(64, '0'), commandEncoding: 'aes-gcm-v1', command
        });
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(finalizer.mock.calls[0][0]).toEqual({ op: 'sponsorUnbound', grantId: 'grant-enc' });
        expect(rows.get('job-recon-enc')).toMatchObject({ status: 'succeeded', chainStatus: 'success' });
    });

    test('a throwing finalizer keeps a reconciled identifier-keyed job in reconciliation_required', async () => {
        registerBackgroundJobReconciliationFinalizer('sponsorUnbound', 1, async () => { throw new Error('grant write failed'); });
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
        putJob('job-recon-throw', { kind: 'sponsorUnbound', sessionId: 'sponsor-1', status: 'reconciliation_required', request: '{}', chainStatus: 'pending', txId: '00throw'.padEnd(64, '0'), command: JSON.stringify({ op: 'sponsorUnbound' }) });
        expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        expect(rows.get('job-recon-throw')?.status).toBe('reconciliation_required');
    });

    test('the finalizer writes through the job transaction and its deferred work runs only after a commit', async () => {
        const afterCommitted = vi.fn(async () => undefined);
        const afterThrown = vi.fn(async () => undefined);
        let seenTx: unknown;
        registerBackgroundJobReconciliationFinalizer('sponsorUnbound', 1, async (cmd: any, _job, _evidence, tx, afterCommit) => {
            seenTx = tx;
            afterCommit(cmd.op === 'throw' ? afterThrown : afterCommitted);
            if (cmd.op === 'throw') throw new Error('grant write failed');
            return {};
        });
        registerChainOutcomeConfirmer(async () => ({ status: 'success', blockHeight: 4711 }));
        putJob('job-recon-tx', { kind: 'sponsorUnbound', sessionId: 'sponsor-1', status: 'reconciliation_required', request: '{}', chainStatus: 'pending', txId: '00txok'.padEnd(64, '0'), command: JSON.stringify({ op: 'ok' }) });
        // Each transaction gets its own handle, so the test sees which one carried a write.
        const db: any = await ((await import('@sap/cds')) as any).default.connect.to('db');
        const txs: Array<{ run: ReturnType<typeof vi.fn> }> = [];
        const passThrough = db.tx;
        db.tx = (arg: any) => {
            if (typeof arg !== 'function') return passThrough(arg);
            const tx = { run: vi.fn((q: any) => db.run(q)), tx: db.tx };
            txs.push(tx);
            return Promise.resolve(arg(tx));
        };
        try {
            expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        } finally {
            db.tx = passThrough;
        }
        const jobTx = txs.find(tx => tx.run.mock.calls.some(([q]) => q?.kind === 'update' && (q.entity?.name ?? String(q.entity)) === 'midnight.BackgroundJobs' && q.where?.ID === 'job-recon-tx'));
        expect(jobTx).toBeDefined();
        expect(seenTx).toBe(jobTx);
        expect(afterCommitted).toHaveBeenCalledTimes(1);

        putJob('job-recon-tx-throw', { kind: 'sponsorUnbound', sessionId: 'sponsor-1', status: 'reconciliation_required', request: '{}', chainStatus: 'pending', txId: '00txno'.padEnd(64, '0'), command: JSON.stringify({ op: 'throw' }) });
        await confirmChainOutcomesViaIndexer();
        await confirmChainOutcomesViaIndexer();
        expect(rows.get('job-recon-tx-throw')?.status).toBe('reconciliation_required');
        expect(afterThrown).not.toHaveBeenCalled();
    });

    test('skips workflow parents (chainStatus is aggregated from children)', async () => {
        const confirmer = vi.fn(async () => ({ status: 'success' as const, blockHeight: 4711 }));
        registerChainOutcomeConfirmer(confirmer);
        putSucceeded('parent-job', { kind: 'proveFieldPredicate', txId: '0xparent' });
        expect(await confirmChainOutcomesViaIndexer()).toBe(0);
        expect(confirmer).not.toHaveBeenCalled();
        expect(rows.get('parent-job')?.chainStatus).toBe('pending');
    });

    test('continues past a throwing confirmer without failing the whole pass', async () => {
        registerChainOutcomeConfirmer(async (ref) => {
            if (ref.txId === '0xthrow') throw new Error('lookup blew up');
            return { status: 'success', blockHeight: 4711 };
        });
        putSucceeded('job-throw', { txId: '0xthrow' });
        putSucceeded('job-after', { txId: '0xafter' });
        expect(await confirmChainOutcomesViaIndexer()).toBe(1);
        expect(rows.get('job-throw')?.chainStatus).toBe('pending');
        expect(rows.get('job-after')?.chainStatus).toBe('success');
    });
});

// ---- Idempotency -----------------------------------------------------------

describe('startJob: idempotency', () => {
    test('reusing an idempotencyKey on a succeeded job returns the same jobId + result', async () => {
        const work1 = vi.fn(async () => ({ txId: 'tx-AAA' }));
        const first = await startWorkJob({
            kind:           'sendToken',
            sessionId:      'sess-1',
            idempotencyKey: 'idem-1',
            request:        {},
            work:           work1
        });
        await flushJobs();

        const work2 = vi.fn(async () => ({ txId: 'tx-BBB-should-not-be-called' }));
        const second = await startWorkJob({
            kind:           'sendToken',
            sessionId:      'sess-1',
            idempotencyKey: 'idem-1',
            request:        {},
            work:           work2
        });
        await flushJobs();

        expect(second.jobId).toBe(first.jobId);
        expect(second.status).toBe('succeeded');
        expect(second.result).toEqual({ txId: 'tx-AAA' });
        expect(work2).not.toHaveBeenCalled();
    });

    test('reusing an idempotencyKey on a pending/running job returns the same jobId without starting it again', async () => {
        let resolveWork!: (v: any) => void;
        const work1 = vi.fn(() => new Promise<any>(r => { resolveWork = r; }));
        const first = await startWorkJob({
            kind:           'sendToken',
            sessionId:      'sess-1',
            idempotencyKey: 'idem-2',
            request:        {},
            work:           work1
        });
        await flushJobs();
        // work1 has started but not resolved, so the row should be 'running'
        expect(rows.get(first.jobId)?.status).toBe('running');

        const work2 = vi.fn(async () => ({ should: 'not be called' }));
        const second = await startWorkJob({
            kind:           'sendToken',
            sessionId:      'sess-1',
            idempotencyKey: 'idem-2',
            request:        {},
            work:           work2
        });

        expect(second.jobId).toBe(first.jobId);
        expect(work2).not.toHaveBeenCalled();

        // Cleanup: let work1 resolve so the job finishes.
        resolveWork({});
        await flushJobs();
    });

    test('rejects reuse of an idempotency key with a different payload', async () => {
        await startWorkJob({
            kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-drift',
            request: { amount: '1' }, work: async () => ({ ok: true })
        });

        await expect(startWorkJob({
            kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-drift',
            request: { amount: '2' }, work: async () => ({ ok: true })
        })).rejects.toMatchObject({
            name: 'IdempotencyConflictError', status: 409, code: 'IDEMPOTENCY_KEY_CONFLICT',
            message: expect.stringMatching(/different request payload/)
        });
    });

    test('the conflict names the job to the caller that started it, and to nobody else', async () => {
        const first = await startWorkJob({
            kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-named', requestedBy: 'operator', grantId: 'grant-a',
            request: { amount: '1' }, work: async () => ({ ok: true })
        });
        await flushJobs();
        const again = async (caller: { requestedBy?: string; grantId?: string | null }): Promise<Record<string, unknown>> => {
            try {
                await startWorkJob({
                    kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-named', ...caller,
                    request: { amount: '2' }, work: async () => ({ ok: true })
                });
            } catch (e) { return e as Record<string, unknown>; }
            throw new Error('expected a conflict');
        };

        const own = await again({ requestedBy: 'operator', grantId: 'grant-a' });
        expect(own).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', status: 409 });
        expect(own['@nightgate.job']).toEqual({ jobId: first.jobId, status: 'succeeded', chainStatus: null });

        const others = [{ requestedBy: 'operator', grantId: 'grant-b' }, { requestedBy: 'operator' }, { requestedBy: 'someone-else', grantId: 'grant-a' }, {}];
        for (const caller of others) {
            const err = await again(caller);
            expect(err).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
            expect('@nightgate.job' in err).toBe(false);
        }
    });

    test('deduplicates generated resource IDs using a stable semantic payload', async () => {
        const first = await startWorkJob({
            kind: 'anchorDocument', sessionId: 'sess-1', idempotencyKey: 'anchor-1',
            request: { payloadHash: 'abc', documentId: 'doc-1' },
            idempotencyPayload: { payloadHash: 'abc' },
            work: async () => ({ ok: true })
        });
        const second = await startWorkJob({
            kind: 'anchorDocument', sessionId: 'sess-1', idempotencyKey: 'anchor-1',
            request: { payloadHash: 'abc', documentId: 'doc-2' },
            idempotencyPayload: { payloadHash: 'abc' },
            work: async () => ({ ok: true })
        });

        expect(second).toMatchObject({
            jobId: first.jobId,
            deduplicated: true,
            originalRequest: { payloadHash: 'abc', documentId: 'doc-1' }
        });
    });

    test('a failed job releases its idempotency key: the retry is a new job, with the same or another payload', async () => {
        // Idempotency stops a double submit. A retry after an error must not be stopped, even when it is rebuilt differently.
        const work1 = vi.fn(async () => { throw new Error('boom'); });
        const first = await startWorkJob({
            kind:           'sendToken',
            sessionId:      'sess-1',
            idempotencyKey: 'idem-3',
            request:        { amount: '1' },
            work:           work1
        });
        await flushJobs();
        expect(rows.get(first.jobId)?.status).toBe('failed');

        const work2 = vi.fn(async () => ({ ok: true }));
        const second = await startWorkJob({
            kind:           'sendToken',
            sessionId:      'sess-1',
            idempotencyKey: 'idem-3',
            request:        { amount: '2' },
            work:           work2
        });
        await flushJobs();

        expect(second.jobId).not.toBe(first.jobId);
        expect(work2).toHaveBeenCalledTimes(1);
        expect(rows.get(second.jobId)).toMatchObject({ status: 'succeeded', idempotencyKey: 'idem-3' });
        expect(rows.get(first.jobId)).toMatchObject({ status: 'failed', idempotencyKey: null });

        // The key now belongs to the succeeded job again: a repeat returns it, a different payload conflicts.
        const third = await startWorkJob({ kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-3', request: { amount: '2' }, work: async () => ({ ok: true }) });
        expect(third.jobId).toBe(second.jobId);
        await expect(startWorkJob({ kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-3', request: { amount: '3' }, work: async () => ({ ok: true }) }))
            .rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });

    test('a parked job keeps its idempotency key: a transaction may be on chain', async () => {
        const first = await startWorkJob({
            kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-parked',
            request: { amount: '1' }, work: async () => ({ ok: true })
        });
        await flushJobs();
        Object.assign(rows.get(first.jobId)!, { status: 'reconciliation_required', errorCode: 'BROADCAST_UNCONFIRMED' });

        const again = await startWorkJob({
            kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-parked',
            request: { amount: '1' }, work: async () => ({ ok: true })
        });
        expect(again).toMatchObject({ jobId: first.jobId, status: 'reconciliation_required' });
        await expect(startWorkJob({
            kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: 'idem-parked',
            request: { amount: '2' }, work: async () => ({ ok: true })
        })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
        expect(rows.get(first.jobId)?.idempotencyKey).toBe('idem-parked');
    });

    test('a failed workflow step keeps its key: a replayed parent finds the failure instead of paying again', async () => {
        const failing = vi.fn(async () => { throw new Error('chain execution failed'); });
        const first = await startWorkJob({
            kind: 'callContract', sessionId: 'sess-1', idempotencyKey: 'workflow:parent-1:call',
            request: { step: 'call' }, work: failing, parentJobId: 'parent-1', workflowStep: 'call'
        });
        await flushJobs();
        expect(rows.get(first.jobId)?.status).toBe('failed');

        const rerun = vi.fn(async () => ({ ok: true }));
        const again = await startWorkJob({
            kind: 'callContract', sessionId: 'sess-1', idempotencyKey: 'workflow:parent-1:call',
            request: { step: 'call' }, work: rerun, parentJobId: 'parent-1', workflowStep: 'call'
        });
        await flushJobs();
        expect(again).toMatchObject({ jobId: first.jobId, status: 'failed', deduplicated: true });
        expect(rerun).not.toHaveBeenCalled();
        expect(rows.get(first.jobId)?.idempotencyKey).toBe('workflow:parent-1:call');
    });

    test('different sessionIds with the same key do not collide', async () => {
        const a = await startWorkJob({
            kind: 'sendToken', sessionId: 'sess-A', idempotencyKey: 'shared',
            request: {}, work: async () => ({ from: 'A' })
        });
        const b = await startWorkJob({
            kind: 'sendToken', sessionId: 'sess-B', idempotencyKey: 'shared',
            request: {}, work: async () => ({ from: 'B' })
        });
        await flushJobs();

        expect(a.jobId).not.toBe(b.jobId);
        expect(JSON.parse(rows.get(a.jobId)!.result!)).toEqual({ from: 'A' });
        expect(JSON.parse(rows.get(b.jobId)!.result!)).toEqual({ from: 'B' });
    });

    test('a concurrent duplicate that collides on INSERT resolves to the winner job', async () => {
        const key = 'idem-concurrent';
        const winnerRow: any = {
            ID: 'winner-job', kind: 'sendToken', sessionId: 'sess-1', status: 'pending',
            idempotencyKey: key, request: JSON.stringify({ a: 1 }), payloadFingerprint: null,
            result: null, errorCode: null, errorMessage: null, startedAt: null, queuedAt: null,
            externalExecutionAt: null, submittedAt: null, finishedAt: null, attempt: 0,
            leaseOwner: null, heartbeatAt: null, submissionId: null, txId: null, txHash: null,
            createdAt: new Date().toISOString(), modifiedAt: new Date().toISOString()
        };

        // Simulate the race: the winner's row is invisible to the loser's first
        // dedupe SELECT and appears only once the loser's INSERT has collided.
        let winnerVisible = false;
        const base = runMock.getMockImplementation()!;
        runMock.mockImplementation(async (q: any) => {
            if (q && typeof q === 'object' && q.kind === 'insert' && q.entry?.idempotencyKey === key) {
                winnerVisible = true;
                throw new Error('UNIQUE constraint failed: midnight_BackgroundJobs.idempotencyKey');
            }
            if (q && typeof q === 'object' && q.kind === 'selectOne' && q.where?.idempotencyKey === key) {
                return winnerVisible ? winnerRow : null;
            }
            return base(q);
        });

        try {
            const work = vi.fn(async () => ({ ok: true }));
            const ret = await startWorkJob({
                kind: 'sendToken', sessionId: 'sess-1', idempotencyKey: key,
                request: { a: 1 }, work
            });
            expect(ret).toMatchObject({ jobId: 'winner-job', deduplicated: true });
            await flushJobs();
            expect(work).not.toHaveBeenCalled(); // the loser must never run the work
        } finally {
            runMock.mockImplementation(base);
        }
    });
});

// ---- Concurrency caps ----------------------------------------------------------

/** Job work that counts how many jobs run at once and holds each one at a gate until a release. */
function gatedWork() {
    const gates: Array<() => void> = [];
    const inFlight = { count: 0, peak: 0 };
    return {
        inFlight,
        gates,
        work: () => vi.fn(async () => {
            inFlight.count++;
            inFlight.peak = Math.max(inFlight.peak, inFlight.count);
            await new Promise<void>(release => gates.push(release));
            inFlight.count--;
            return { done: true };
        }),
        releaseOne(): void { gates.shift()!(); },
        releaseHeld(): void { gates.splice(0).forEach(release => release()); },
        /** Releases until no job is held, also the queued ones a release lets start. */
        async releaseAll(): Promise<void> {
            for (let idle = 0; idle < 2;) {
                if (gates.length === 0) idle++;
                else { idle = 0; gates.splice(0).forEach(release => release()); }
                await flushJobs();
            }
        }
    };
}

describe('startJob: concurrency caps', () => {
    test('heavy kinds share one cap of 4 across kinds', async () => {
        const probe = gatedWork();
        for (const kind of ['deployContract', 'submitContractCall', 'anchorDocument', 'sendToken', 'grantDisclosure', 'fieldEqualityProof']) {
            await startWorkJob({ kind, sessionId: `sess-${kind}`, request: {}, work: probe.work() });
        }
        await flushJobs();
        expect(probe.inFlight).toEqual({ count: 4, peak: 4 });
        probe.releaseHeld();
        await flushJobs();
        expect(probe.inFlight.count).toBe(2);
        await probe.releaseAll();
    });

    test('workflow parents holding every parent slot leave the heavy cap free for their children', async () => {
        const parentGates: Array<() => void> = [];
        const childGates: Array<() => void> = [];
        let parentsRunning = 0;
        let childrenRunning = 0;
        for (let i = 0; i < 4; i++) {
            await startWorkJob({
                kind: 'proveFieldEquality', sessionId: `p-${i}`, request: {},
                work: vi.fn(async () => { parentsRunning++; await new Promise<void>(r => parentGates.push(r)); })
            });
        }
        for (let i = 0; i < 4; i++) {
            await startWorkJob({
                kind: 'fieldEqualityProof', sessionId: `c-${i}`, request: {},
                work: vi.fn(async () => { childrenRunning++; await new Promise<void>(r => childGates.push(r)); })
            });
        }
        await flushJobs();
        expect(parentsRunning).toBe(4);
        expect(childrenRunning).toBe(4);
        [...parentGates, ...childGates].forEach(r => r());
        await flushJobs();
        expect(parentGates.length + childGates.length).toBe(8);
    });

    test('heavy kind: jobs beyond the cap of 4 are queued, not run in parallel', async () => {
        const probe = gatedWork();
        const jobIds: string[] = [];
        for (let i = 0; i < 7; i++) {
            jobIds.push((await startWorkJob({ kind: 'deployContract', sessionId: `sess-${i}`, request: {}, work: probe.work() })).jobId);
        }
        await flushJobs();
        expect(probe.inFlight).toEqual({ count: 4, peak: 4 });

        // Each finished job lets exactly one queued job take its slot.
        for (let finished = 1; finished <= 7; finished++) {
            probe.releaseOne();
            await flushJobs();
            expect(probe.inFlight.count, `after ${finished} finished`).toBe(Math.min(4, 7 - finished));
        }
        for (const id of jobIds) {
            expect(rows.get(id)?.status).toBe('succeeded');
        }
        expect(probe.inFlight.peak).toBe(4);
    });

    test('proof-generating child kinds and caller-side builds run under the heavy cap of 4', async () => {
        for (const kind of ['fieldEqualityProof', 'fieldMembershipProof', 'documentIntegrityProof', 'documentDiffProof', 'buildSponsorable']) {
            __resetForTests();
            const probe = gatedWork();
            for (let i = 0; i < 6; i++) {
                await startWorkJob({ kind, sessionId: `sess-${i}`, request: {}, work: probe.work() });
            }
            await flushJobs();
            expect(probe.inFlight, kind).toEqual({ count: 4, peak: 4 });
            await probe.releaseAll();
            expect(probe.inFlight, kind).toEqual({ count: 0, peak: 4 });
        }
    });

    test('light kind defaults to cap of 16', async () => {
        const probe = gatedWork();
        for (let i = 0; i < 20; i++) {
            // An undeclared kind is light.
            await startWorkJob({ kind: 'lightKindTest', sessionId: `sess-${i}`, request: {}, work: probe.work() });
        }
        await flushJobs();
        expect(probe.inFlight).toEqual({ count: 16, peak: 16 });
        await probe.releaseAll();
        expect(probe.inFlight).toEqual({ count: 0, peak: 16 });
    });

    // All wallets sync on one worker thread, so parallel prewarms only delay each other.
    test('prewarm is capped at ONE concurrent job', async () => {
        const probe = gatedWork();
        for (let i = 0; i < 4; i++) {
            await startWorkJob({ kind: 'connectWalletForSigning', sessionId: `prewarm-sess-${i}`, request: {}, work: probe.work() });
        }
        await flushJobs();
        expect(probe.inFlight).toEqual({ count: 1, peak: 1 });

        // Releasing the running one admits exactly the next, never a burst.
        probe.releaseOne();
        await flushJobs();
        expect(probe.inFlight).toEqual({ count: 1, peak: 1 });

        await probe.releaseAll();
        expect(probe.inFlight).toEqual({ count: 0, peak: 1 });
    });
});

// ---- getJobById ------------------------------------------------------------

describe('getJobById', () => {
    test('returns null for unknown id', async () => {
        expect(await getJobById('does-not-exist')).toBeNull();
        expect(await getJobById('')).toBeNull();
    });

    test('returns the row for a known id', async () => {
        const r = await startWorkJob({
            kind: 'sendToken', sessionId: 'sess-X',
            request: { foo: 'bar' },
            work: async () => ({ ok: true })
        });
        await flushJobs();

        const fetched = await getJobById(r.jobId);
        expect(fetched).not.toBeNull();
        expect(fetched!.ID).toBe(r.jobId);
        expect(fetched!.status).toBe('succeeded');
    });
});

// ---- deferred dispatch on the ambient request tx ---------------------------

describe('scheduleJob commit hook (ambient request context)', () => {
    test('defers the work until the context fires succeeded, then runs it', async () => {
        const processor = vi.fn(async () => ({ ok: true }));
        registerBackgroundJobProcessor('deferredDispatchTest', 1, LIGHT_KIND, processor);
        const cdsMock: any = ((await import('@sap/cds')) as any).default;
        const hooks: Record<string, () => void> = {};
        cdsMock.context = { id: 'req-hook', on: vi.fn((ev: string, cb: () => void) => { hooks[ev] = cb; }) };
        let jobId: string;
        try {
            const ret = await startJob({
                kind: 'deferredDispatchTest', sessionId: 'sess-1', requestedBy: 'alice',
                request: {}, commandVersion: 1, command: { op: 'noop' }
            });
            jobId = ret.jobId;
            await flushJobs();
            // Row inserted, but the request tx has not committed yet: the work
            // must not have started.
            expect(rows.get(jobId)!.status).toBe('pending');
            expect(processor).not.toHaveBeenCalled();
            expect(cdsMock.context.on).toHaveBeenCalledWith('succeeded', expect.any(Function));
        } finally {
            cdsMock.context = undefined;
        }

        hooks['succeeded']!();
        await flushJobs();
        expect(processor).toHaveBeenCalledTimes(1);
        expect(rows.get(jobId!)!.status).toBe('succeeded');
    });

    test('a truthy context without on() dispatches immediately and warns (mock-context shape)', async () => {
        const processor = vi.fn(async () => ({ ok: true }));
        registerBackgroundJobProcessor('bareContextDispatchTest', 1, LIGHT_KIND, processor);
        const cdsMock: any = ((await import('@sap/cds')) as any).default;
        const log = cdsMock.log('nightgate');
        log.warn.mockClear();
        cdsMock.context = { id: 'req-bare' };
        try {
            const ret = await startJob({
                kind: 'bareContextDispatchTest', sessionId: 'sess-1', requestedBy: 'alice',
                request: {}, commandVersion: 1, command: { op: 'noop' }
            });
            await flushJobs();
            // Mock contexts autocommit their writes, so immediate dispatch is
            // correct here; the warn documents that the commit signal is missing.
            expect(processor).toHaveBeenCalledTimes(1);
            expect(rows.get(ret.jobId)!.status).toBe('succeeded');
            expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('ambient context without lifecycle events'));
        } finally {
            cdsMock.context = undefined;
        }
    });

    test('a rolled-back request never runs the work: the job starts only on succeeded, not on failed', async () => {
        const processor = vi.fn(async () => ({ ok: true }));
        registerBackgroundJobProcessor('rolledBackDispatchTest', 1, LIGHT_KIND, processor);
        const cdsMock: any = ((await import('@sap/cds')) as any).default;
        const handlers = new Map<string, Array<() => void>>();
        cdsMock.context = { id: 'req-rollback', on: (event: string, handler: () => void) => handlers.set(event, [...(handlers.get(event) ?? []), handler]) };
        try {
            const ret = await startJob({
                kind: 'rolledBackDispatchTest', sessionId: 'sess-1', requestedBy: 'alice',
                request: {}, commandVersion: 1, command: { op: 'noop' }
            });
            // The rollback removes the row and fires failed.
            rows.delete(ret.jobId);
            for (const handler of handlers.get('failed') ?? []) handler();
            await flushJobs();
            expect(handlers.get('succeeded')).toHaveLength(1);
            expect(processor).not.toHaveBeenCalled();
        } finally {
            cdsMock.context = undefined;
        }
    });
});

// ---- restart hygiene ---------------------------------------------------------

describe('supersedeQueuedJobs (prewarm boot hygiene)', () => {
    const seed = (id: string, over: Partial<Row>): Row => putJob(id, { kind: 'connectWalletForSigning', ...over });

    test('marks pending + running predecessors SUPERSEDED; successor, terminal rows, other kinds/sessions untouched', async () => {
        seed('old-pending', { status: 'pending' });
        seed('old-running', { status: 'running', leaseOwner: 'other-instance' });
        seed('done', { status: 'succeeded' });
        seed('other-kind', { kind: 'sendToken', status: 'pending' });
        seed('other-session', { sessionId: 'sess-2', status: 'pending' });
        seed('successor', { status: 'pending' });

        const count = await supersedeQueuedJobs('connectWalletForSigning', 'sess-1', 'successor');

        expect(count).toBe(2);
        expect(rows.get('old-pending')).toMatchObject({ status: 'failed', errorCode: 'SUPERSEDED' });
        expect(rows.get('old-running')).toMatchObject({
            status: 'failed', errorCode: 'SUPERSEDED', leaseOwner: null, heartbeatAt: null
        });
        expect(rows.get('old-pending')!.finishedAt).toBeTruthy();
        expect(rows.get('successor')!.status).toBe('pending');
        expect(rows.get('done')!.status).toBe('succeeded');
        expect(rows.get('other-kind')!.status).toBe('pending');
        expect(rows.get('other-session')!.status).toBe('pending');
    });

    test('inside an ambient request tx, the sweep joins that tx instead of acquiring a second connection', async () => {
        const cdsMock: any = ((await import('@sap/cds')) as any).default;
        seed('old-pending', { status: 'pending' });
        txSpy.mockClear();
        cdsMock.context = { id: 'req-1' };
        try {
            const count = await supersedeQueuedJobs('connectWalletForSigning', 'sess-1');
            expect(count).toBe(1);
            // The UPDATE must run on db.tx(cds.context) - a detached write
            // would wait for a second pool connection while the request tx
            // pins one (deadlock at pool.max=1).
            expect(txSpy).toHaveBeenCalledWith(cdsMock.context);
        } finally {
            cdsMock.context = undefined;
        }
        expect(rows.get('old-pending')).toMatchObject({ status: 'failed', errorCode: 'SUPERSEDED' });
    });

    test('a failed ambient-tx sweep rolls back to its savepoint and rethrows (request tx stays usable)', async () => {
        const cdsMock: any = ((await import('@sap/cds')) as any).default;
        seed('old-pending', { status: 'pending' });
        cdsMock.context = { id: 'req-2' };
        lockInjector.failUpdates = 1;
        lockInjector.matchStatus = 'failed';
        try {
            await expect(supersedeQueuedJobs('connectWalletForSigning', 'sess-1'))
                .rejects.toThrow('database is locked');
        } finally {
            cdsMock.context = undefined;
        }
        // Without ROLLBACK TO SAVEPOINT a failed statement leaves a PostgreSQL
        // tx aborted and the caller's best-effort catch would mask a connect
        // whose seed write and job insert can no longer commit.
        const rawStatements = runMock.mock.calls.map(c => c[0]).filter((q: any) => typeof q === 'string');
        expect(rawStatements).toContain('SAVEPOINT nightgate_supersede_sweep');
        expect(rawStatements).toContain('ROLLBACK TO SAVEPOINT nightgate_supersede_sweep');
        expect(rawStatements).toContain('RELEASE SAVEPOINT nightgate_supersede_sweep');
        expect(rows.get('old-pending')!.status).toBe('pending');
    });

    test('a job superseded while still pending is never claimed (clean skip, no work run)', async () => {
        const processor = vi.fn(async () => ({ ready: true }));
        registerBackgroundJobProcessor('prewarmSkipTest', 1, LIGHT_KIND, processor);

        const ret = await startJob({
            kind: 'prewarmSkipTest', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { op: 'prewarm' }
        });
        // Supersede BEFORE the detached dispatch runs: markRunning's
        // pending-only claim then finds a failed row and skips the work.
        await supersedeQueuedJobs('prewarmSkipTest', 'sess-1');
        await flushJobs();

        expect(processor).not.toHaveBeenCalled();
        expect(rows.get(ret.jobId)).toMatchObject({ status: 'failed', errorCode: 'SUPERSEDED' });
    });

    test('a job superseded mid-run stays SUPERSEDED; its late completion is discarded quietly', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        registerBackgroundJobProcessor('prewarmMidRunTest', 1, LIGHT_KIND, async () => { await gate; return { ready: true }; });

        const ret = await startJob({
            kind: 'prewarmMidRunTest', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { op: 'prewarm' }
        });
        await flushJobs();
        expect(rows.get(ret.jobId)!.status).toBe('running');

        expect(await supersedeQueuedJobs('prewarmMidRunTest', 'sess-1')).toBe(1);
        release();
        await flushJobs();

        // No RESULT_PERSIST_FAILED, no resurrection: the row stays SUPERSEDED
        // and the late result is dropped.
        expect(rows.get(ret.jobId)).toMatchObject({
            status: 'failed', errorCode: 'SUPERSEDED', result: null
        });
    });

    test('a job that ERRORS after being superseded mid-run also stays SUPERSEDED', async () => {
        let releaseWithError!: () => void;
        const gate = new Promise<void>((_, reject) => { releaseWithError = () => reject(new Error('sync gate timed out')); });
        registerBackgroundJobProcessor('prewarmMidRunErrTest', 1, LIGHT_KIND, async () => { await gate; });

        const ret = await startJob({
            kind: 'prewarmMidRunErrTest', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { op: 'prewarm' }
        });
        await flushJobs();
        expect(rows.get(ret.jobId)!.status).toBe('running');

        expect(await supersedeQueuedJobs('prewarmMidRunErrTest', 'sess-1')).toBe(1);
        releaseWithError();
        await flushJobs();

        expect(rows.get(ret.jobId)).toMatchObject({ status: 'failed', errorCode: 'SUPERSEDED' });
    });
});

describe('recoverInterruptedJobs', () => {
    test('after a restart a pending job waits, a running one runs again, and one past its boundary without an identifier fails', async () => {
        const now = new Date().toISOString();
        putJob('p1', { status: 'pending' });
        putJob('d1', { status: 'running', startedAt: now });
        putJob('e1', { status: 'external_execution', startedAt: now });
        putJob('s1', { status: 'succeeded', result: '{"ok":true}', startedAt: now, finishedAt: now });
        putJob('f1', { status: 'failed', errorCode: 'OldErr', errorMessage: 'old', startedAt: now, finishedAt: now });

        const count = await recoverInterruptedJobs();
        expect(count).toBe(3);

        expect(rows.get('p1')).toMatchObject({ status: 'pending', errorCode: null, finishedAt: null });
        expect(rows.get('d1')).toMatchObject({ status: 'pending', leaseOwner: null, errorCode: null, attempt: 2 });
        // external_execution WITHOUT an identifier: every worker submit path announces
        // its identifier and waits for the ack before sending, so nothing was
        // broadcast; fails plainly (an identifier would have parked it for reconciliation).
        expect(rows.get('e1')!.status).toBe('failed');
        expect(rows.get('e1')!.errorCode).toBe('PROCESS_RESTART_BEFORE_BROADCAST');
        expect(rows.get('e1')!.errorMessage).toMatch(/Nothing of it is on chain, so the call may be sent again\.$/);

        expect(rows.get('s1')!.status).toBe('succeeded');
        expect(rows.get('f1')!.errorCode).toBe('OldErr');
    });

    test('returns 0 and is a no-op when no rows are in flight', async () => {
        expect(await recoverInterruptedJobs()).toBe(0);
    });

    test('external_execution WITHOUT an identifier fails plainly for every kind (nothing announced = nothing broadcast); with one it parks for reconciliation', async () => {
        const sent = { status: 'external_execution', startedAt: new Date().toISOString() } as const;
        putJob('rej', { ...sent, kind: 'sponsorUnbound' });
        putJob('amb', { ...sent, kind: 'sponsorUnbound', txId: '00ambiguous' });
        putJob('oth', { ...sent, kind: 'sendToken' });
        // An older job whose ledger hash the start moved from txId to txHash was sent.
        putJob('hash', { ...sent, kind: 'submitContractCall', txHash: 'ab'.repeat(32) });
        await recoverInterruptedJobs();
        expect(rows.get('hash')).toMatchObject({ status: 'reconciliation_required', errorCode: 'PROCESS_RESTART_RECONCILE' });
        expect(rows.get('rej')!.status).toBe('failed');
        expect(rows.get('rej')!.errorCode).toBe('PROCESS_RESTART_BEFORE_BROADCAST');
        expect(rows.get('amb')!.status).toBe('reconciliation_required'); // has an identifier: may be on-chain
        expect(rows.get('amb')!.errorCode).toBe('PROCESS_RESTART_RECONCILE');
        expect(rows.get('oth')!.status).toBe('failed'); // bound kinds announce too
        expect(rows.get('oth')!.errorCode).toBe('PROCESS_RESTART_BEFORE_BROADCAST');
    });

    // An ungraceful stop leaves `connectWalletForSigning` rows in `running`;
    // replaying them at boot would time-share the ONE worker thread (all wallet
    // facades live there) with the wallet the host actually wants.
    test('drops session-bound prewarm jobs terminally instead of re-queuing them', async () => {
        const now = new Date().toISOString();
        putJob('c1', { kind: 'connectWalletForSigning', status: 'running', command: '{"op":"prewarm"}', startedAt: now, leaseOwner: 'inst-1' });
        putJob('c2', { kind: 'connectWalletForSigning', status: 'pending', command: '{"op":"prewarm"}' });
        // A funds-moving command with the same shape still returns to the queue.
        putJob('d1', { kind: 'sendToken', status: 'running', command: '{"op":"sendToken"}', startedAt: now });

        expect(await recoverInterruptedJobs()).toBe(3);

        for (const id of ['c1', 'c2']) {
            expect(rows.get(id)).toMatchObject({
                status: 'failed',
                errorCode: 'PROCESS_RESTART_SESSION_JOB_DROPPED',
                leaseOwner: null
            });
            expect(rows.get(id)!.finishedAt).toBeTruthy();
        }
        expect(rows.get('d1')).toMatchObject({ status: 'pending', errorCode: null });
    });

    test('survives transient lock contention on the recovery UPDATE', async () => {
        __setLockContentionBackoffForTests([0, 0, 0, 0, 0]);
        putJob('e1', { status: 'external_execution', startedAt: new Date().toISOString() });

        lockInjector.failUpdates = 2;
        lockInjector.matchStatus = 'failed';

        const count = await recoverInterruptedJobs();
        expect(count).toBe(1);
        expect(lockInjector.failUpdates).toBe(0);
        expect(rows.get('e1')!.status).toBe('failed');
        expect(rows.get('e1')!.errorCode).toBe('PROCESS_RESTART_BEFORE_BROADCAST');
    });
});

describe('dropPendingJobsForClosedSessions', () => {
    // A queued job of a session closed at start would fail later with "Session not found".
    // It fails at once with a restart code instead.
    test('dropPendingJobsForClosedSessions fails pending jobs of closed sessions only', async () => {
        putJob('p1', { kind: 'sendToken', sessionId: 'dead-1', leaseOwner: 'inst-0' });
        putJob('p2', { kind: 'registerForDustGeneration', sessionId: 'dead-2' });
        // The fee-sponsor session is not in the list, so its queued job stays.
        putJob('p3', { kind: 'sendToken', sessionId: 'sponsor-1' });
        // A job that may have reached the chain is settled from chain evidence, never from the session.
        putJob('p4', { kind: 'sendToken', status: 'reconciliation_required', sessionId: 'dead-1' });

        expect(await dropPendingJobsForClosedSessions(['dead-1', 'dead-2'])).toBe(2);

        for (const id of ['p1', 'p2']) {
            expect(rows.get(id)).toMatchObject({
                status: 'failed',
                errorCode: 'PROCESS_RESTART_SESSION_CLOSED',
                leaseOwner: null
            });
            expect(rows.get(id)!.finishedAt).toBeTruthy();
        }
        expect(rows.get('p3')).toMatchObject({ status: 'pending', errorCode: null });
        expect(rows.get('p4')).toMatchObject({ status: 'reconciliation_required' });
        expect(await dropPendingJobsForClosedSessions([])).toBe(0);
    });
});

// ---- the admission insert of a job with an idempotency key ----------------

describe('the admission insert of a keyed job', () => {
    const UNIQUE = 'UNIQUE constraint failed: midnight_BackgroundJobs.sessionId, midnight_BackgroundJobs.kind, midnight_BackgroundJobs.idempotencyKey';
    const INSERTED = ['SAVEPOINT nightgate_job_insert', 'RELEASE SAVEPOINT nightgate_job_insert'];
    const ROLLED_BACK = ['SAVEPOINT nightgate_job_insert', 'ROLLBACK TO SAVEPOINT nightgate_job_insert', 'RELEASE SAVEPOINT nightgate_job_insert'];
    const keyed = () => startWorkJob({ kind: 'sendToken', sessionId: 'sess-tx', idempotencyKey: 'key-1', request: { amount: '1' }, work: async () => ({ ok: true }) });
    const rawStatements = () => runMock.mock.calls.map(c => c[0]).filter((q: unknown) => typeof q === 'string');

    beforeEach(() => { __setLockContentionBackoffForTests([0, 0, 0, 0, 0]); });
    afterEach(() => { lockInjector.failInserts = 0; });

    describe('inside a request transaction', () => {
        let cdsMock: any;
        beforeEach(async () => {
            cdsMock = ((await import('@sap/cds')) as any).default;
            cdsMock.context = { id: 'req-keyed' };
            txSpy.mockClear();
        });
        afterEach(() => { cdsMock.context = undefined; });

        test('runs between a savepoint and its release on the runner of the request', async () => {
            const started = await keyed();
            expect(started).toStrictEqual({ jobId: expect.any(String), status: 'pending', deduplicated: false });
            expect(txSpy).toHaveBeenCalledWith(cdsMock.context);
            expect(rawStatements()).toEqual(INSERTED);
            expect(rows.get(started.jobId)).toMatchObject({ kind: 'sendToken', idempotencyKey: 'key-1' });
            await flushJobs();
        });

        test('a lost lock rolls back to the savepoint and the insert runs again', async () => {
            lockInjector.failInserts = 2;
            const started = await keyed();
            expect(rawStatements()).toEqual([...ROLLED_BACK, ...ROLLED_BACK, ...INSERTED]);
            expect(rows.has(started.jobId)).toBe(true);
            await flushJobs();
        });

        test('a lock that stays is a busy answer after the last attempt, every attempt rolled back', async () => {
            lockInjector.failInserts = 99;
            await expect(keyed()).rejects.toMatchObject({ name: 'JobAdmissionBusyError', code: 'JOB_ADMISSION_BUSY', status: 503 });
            expect(rawStatements()).toEqual(Array.from({ length: 5 }, () => ROLLED_BACK).flat());
            expect(rows.size).toBe(0);
        });

        test('a parallel request that inserted the key first is answered with its job, and the transaction stays usable', async () => {
            const first = await keyed();
            runMock.mockClear();
            // The quick check ran before the other request committed, so it finds nothing.
            runMock.mockImplementationOnce(async () => null);
            const second = await keyed();
            expect(second).toMatchObject({ jobId: first.jobId, deduplicated: true, originalRequest: { amount: '1' } });
            expect(rawStatements()).toEqual(ROLLED_BACK);
            expect(rows.size).toBe(1);
            await flushJobs();
        });

        test('a key conflict whose job is gone again and any other failure are rethrown after the rollback', async () => {
            for (const failure of [new Error(UNIQUE), new Error('NOT NULL constraint failed: midnight_BackgroundJobs.request')]) {
                runMock.mockClear();
                lockInjector.insertError = failure;
                await expect(keyed()).rejects.toBe(failure);
                expect(rawStatements()).toEqual(ROLLED_BACK);
            }
            expect(rows.size).toBe(0);
        });
    });

    describe('outside a transaction', () => {
        test('a lock that stays is a busy answer, and no savepoint is used', async () => {
            lockInjector.failInserts = 99;
            await expect(keyed()).rejects.toMatchObject({ name: 'JobAdmissionBusyError', status: 503 });
            expect(rawStatements()).toEqual([]);
        });

        test('a key conflict whose job is gone again is rethrown', async () => {
            const failure = new Error(UNIQUE);
            lockInjector.insertError = failure;
            await expect(keyed()).rejects.toBe(failure);
        });

        test('a job without a key rethrows an insert failure that is no lost lock', async () => {
            const failure = new Error('NOT NULL constraint failed: midnight_BackgroundJobs.request');
            lockInjector.insertError = failure;
            await expect(startWorkJob({ kind: 'sendToken', sessionId: 'sess-tx', request: {}, work: async () => ({ ok: true }) })).rejects.toBe(failure);
            expect(rows.size).toBe(0);
        });
    });
});

// A long foreign commit can hold the SQLite write lock past busy_timeout. The status writes then fail with
// "database is locked" and retry, so no job row is left in a state that never ends.

describe('status-write contention hardening', () => {
    beforeEach(() => {
        // Backoff without waiting; the schedule only skips zero entries.
        __setLockContentionBackoffForTests([0, 0, 0, 0, 0]);
    });

    test('the ADMISSION insert survives transient lock contention (job still starts)', async () => {
        // The admission insert is retried like a status write.
        lockInjector.failInserts = 2;
        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-adm',
            request:   {},
            work:      async () => ({ txId: 'tx-after-locked-insert' })
        });
        await flushJobs();
        expect(lockInjector.failInserts).toBe(0);
        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('succeeded');
        expect(JSON.parse(row.result!)).toEqual({ txId: 'tx-after-locked-insert' });
    });

    test('an admission that stays locked is a 503, not a raw lock error', async () => {
        // Nothing was written and nothing submitted, so the answer is busy,
        // send it again: a 503, not a raw lock error.
        lockInjector.failInserts = 99;
        try {
            await expect(startWorkJob({
                kind:      'sponsorUnbound',
                sessionId: 'sess-busy',
                request:   {},
                work:      async () => ({ txId: 'never-reached' })
            })).rejects.toMatchObject({
                name: 'JobAdmissionBusyError', status: 503,
                // Wire contract of a busy reject: stable code, Retry-After hint, no production
                // sanitisation (CAP strips every 5xx message under NODE_ENV=production).
                code: 'JOB_ADMISSION_BUSY', retryAfterSeconds: 2, $sanitize: false
            });
        } finally {
            lockInjector.failInserts = 0;
        }
    });

    test('markSucceeded survives transient lock contention (2 lost races)', async () => {
        lockInjector.failUpdates = 2;
        lockInjector.matchStatus = 'succeeded';

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work:      async () => ({ txId: 'tx-locked-then-fine' })
        });
        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('succeeded');
        expect(JSON.parse(row.result!)).toEqual({ txId: 'tx-locked-then-fine' });
        expect(lockInjector.failUpdates).toBe(0);
    });

    test('markFailed survives transient lock contention and persists the real classification', async () => {
        lockInjector.failUpdates = 2;
        lockInjector.matchStatus = 'failed';

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work:      async () => { throw new Error('Transaction pool full: 1016 Immediately Dropped'); }
        });
        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('failed');
        expect(row.errorCode).toBe('1016');
    });

    test('markReconciliationRequired survives transient lock contention', async () => {
        lockInjector.failUpdates = 2;
        lockInjector.matchStatus = 'reconciliation_required';

        registerBackgroundJobProcessor('partialWorkflow', 1, LIGHT_KIND, async () => {
            throw new WorkflowReconciliationRequiredError('first chain step already succeeded');
        });
        const ret = await startJob({
            kind: 'partialWorkflow', sessionId: 'sess-1', requestedBy: 'alice',
            request: {}, commandVersion: 1, command: { op: 'workflow' }
        });
        await flushJobs();

        expect(rows.get(ret.jobId)).toMatchObject({
            status: 'reconciliation_required',
            errorCode: 'CHILD_RECONCILIATION_REQUIRED'
        });
        expect(lockInjector.failUpdates).toBe(0);
    });

    test('markSucceeded exhausted: job ends failed:RESULT_PERSIST_FAILED instead of stranded running', async () => {
        // Lost races enough to exhaust the succeeded write (the budget is
        // LOCK_CONTENTION_ATTEMPTS); the fallback markFailed write (status
        // 'failed') must go through.
        lockInjector.failUpdates = 5;
        lockInjector.matchStatus = 'succeeded';

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work:      async () => ({ done: true })
        });
        await flushJobs();

        // The job announced no transaction, so it ends failed and frees its key.
        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('failed');
        expect(row.errorCode).toBe('RESULT_PERSIST_FAILED');
        expect(row.errorMessage).toMatch(/announced no transaction, so nothing of it is on chain/);
    });

    test('markSucceeded exhausted while steps cannot be read: a job that is no workflow still ends failed', async () => {
        lockInjector.failUpdates = 5;
        lockInjector.matchStatus = 'succeeded';
        const run = runMock.getMockImplementation()!;
        runMock.mockImplementation(async (q: any) => {
            if (q?.kind === 'select' && q.where?.parentJobId) throw new Error('database is locked');
            return run(q);
        });
        try {
            const ret = await startWorkJob({ kind: 'sendToken', sessionId: 'sess-1', request: {}, work: async () => ({ done: true }) });
            await flushJobs();
            // Parked, it would wait for steps it never has.
            expect(rows.get(ret.jobId)).toMatchObject({ status: 'failed', errorCode: 'RESULT_PERSIST_FAILED' });
        } finally {
            runMock.mockImplementation(run);
        }
    });

    // A failed job frees its idempotency key and is never looked up on the chain. After a broadcast neither may happen.
    test('markSucceeded exhausted after a broadcast: the job is parked for reconciliation', async () => {
        lockInjector.failUpdates = 5;
        lockInjector.matchStatus = 'succeeded';

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work:      async () => {
                for (const running of rows.values()) if (running.status === 'running') running.txId = '00announced';
                return { txId: 'tx-landed-on-chain' };
            }
        });
        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('reconciliation_required');
        expect(row.errorCode).toBe('RESULT_PERSIST_FAILED');
        expect(row.errorMessage).toMatch(/settles it from the indexer by 00announced/);
    });

    test('markSucceeded exhausted for a workflow with a step done: the workflow is parked and finishes from its steps', async () => {
        lockInjector.failUpdates = 5;
        lockInjector.matchStatus = 'succeeded';

        const ret = await startWorkJob({
            kind:      'proveFieldPredicate',
            sessionId: 'sess-1',
            request:   {},
            work:      async () => {
                const parent = [...rows.values()].find(r => r.kind === 'proveFieldPredicate' && r.status === 'running')!;
                rows.set('step-done', { ...parent, ID: 'step-done', kind: 'fieldAnchorRoot', status: 'succeeded', parentJobId: parent.ID });
                return { done: true };
            }
        });
        await flushJobs();

        // Failed, it would free its key for a second run that pays for the step again.
        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('reconciliation_required');
        expect(row.errorCode).toBe('CHILD_RECONCILIATION_REQUIRED');
        expect(row.errorMessage).toMatch(/Its steps are done; the workflow finishes from them/);
    });

    test('markFailed exhausted: logs and returns without throwing; row stays non-terminal', async () => {
        // All 'failed' writes lose the lock, including the fallback. The
        // function must swallow the failure (nothing upstream can act on it);
        // the row remains 'running' until restart recovery sweeps it.
        lockInjector.failUpdates = 99;
        lockInjector.matchStatus = 'failed';

        const ret = await startWorkJob({
            kind:      'sendToken',
            sessionId: 'sess-1',
            request:   {},
            work:      async () => { throw new Error('boom'); }
        });
        await flushJobs();

        const row = rows.get(ret.jobId)!;
        expect(row.status).toBe('running');
        expect(row.finishedAt).toBeNull();
        const log = ((await import('@sap/cds')) as any).default.log('nightgate');
        expect(log.error).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^markFailed\\(${ret.jobId}\\): could not persist the failure status.*UNKNOWN_ERROR: boom$`)), expect.anything());
    });

    test('non-lock errors in a status write are NOT retried', async () => {
        // A genuine defect must surface immediately instead of burning the
        // retry budget. Inject a non-lock failure into the succeeded write.
        let updateCalls = 0;
        const original = runMock.getMockImplementation()!;
        runMock.mockImplementation(async (q: any) => {
            if (q?.kind === 'update' && q.set?.status === 'succeeded') {
                updateCalls++;
                throw new Error('no such column: bogus');
            }
            return original(q);
        });
        try {
            const ret = await startWorkJob({ kind: 'sendToken', sessionId: 'sess-1', request: {}, work: async () => ({ ok: true }) });
            await flushJobs();

            // The write was attempted exactly once, and the RESULT_PERSIST_FAILED fallback still ended the job.
            expect(updateCalls).toBe(1);
            expect(rows.get(ret.jobId)).toMatchObject({ status: 'failed', errorCode: 'RESULT_PERSIST_FAILED' });
        } finally {
            runMock.mockImplementation(original);
        }
    });
});

describe('startJob: commands it refuses to store', () => {
    test('a job needs a command with a positive version, an owner and a registered processor', async () => {
        registerBackgroundJobProcessor('storedKind', 1, LIGHT_KIND, async () => ({ ok: true }));
        const base = { kind: 'storedKind', sessionId: 'sess-1', requestedBy: 'alice', request: {}, command: { op: 'x' } };
        await expect(startJob({ ...base, commandVersion: 0 })).rejects.toThrow(/commandVersion must be a positive integer/);
        await expect(startJob({ ...base, commandVersion: 1.5 })).rejects.toThrow(/commandVersion must be a positive integer/);
        await expect(startJob({ ...base, commandVersion: 1, requestedBy: '' })).rejects.toThrow(/requestedBy is required/);
        await expect(startJob({ ...base, commandVersion: 1, command: undefined })).rejects.toThrow(/command is required/);
        await expect(startJob({ ...base, commandVersion: 2 })).rejects.toThrow(/no command processor registered for 'storedKind' v2/);
        expect(rows.size).toBe(0);
    });

    test('a command that names a contract the registry does not know is not stored', async () => {
        registerBackgroundJobProcessor('contractKind', 1, LIGHT_KIND, async () => ({ ok: true }));
        await expect(startJob({
            kind: 'contractKind', sessionId: 'sess-1', requestedBy: 'alice', request: {},
            commandVersion: 1, command: { op: 'call', contractName: 'no-such-contract' }
        })).rejects.toThrow(/no-such-contract/);
        expect(rows.size).toBe(0);
    });

    test('a command that already carries a digest keeps it', async () => {
        registerBackgroundJobProcessor('pinnedKind', 1, LIGHT_KIND, async () => ({ ok: true }));
        const job = await startJob({
            kind: 'pinnedKind', sessionId: 'sess-1', requestedBy: 'alice', request: {},
            commandVersion: 1, command: { op: 'call', contractName: 'no-such-contract', artifactDigest: 'd'.repeat(64) }
        });
        expect(JSON.parse(String(rows.get(job.jobId)?.command)).artifactDigest).toBe('d'.repeat(64));
    });
});

type StepError = Error & { code?: string; step?: string };

describe('workflow steps that do not succeed', () => {
    const parentOf = (id: string) => ({ ID: id, kind: 'workflow', sessionId: 'sess-1', requestedBy: 'alice', commandVersion: 1 }) as any;

    test('a failed step fails the parent with CHILD_FAILED, and a second run of the parent does not run the step again', async () => {
        const processor = vi.fn(async () => { throw new Error('1010: Invalid Transaction: Custom error: 188'); });
        registerBackgroundJobProcessor('failingStep', 1, LIGHT_KIND, processor);
        const args = { parent: parentOf('p-failed'), kind: 'failingStep', step: 'one', commandVersion: 1, request: {}, command: { op: 'submit' } };

        const first = runChildCommand(args).catch((e: unknown) => e);
        await flushJobs();
        const err = await first as StepError;
        expect(err.code).toBe('CHILD_FAILED');
        expect(err.message).toMatch(/step 'one'.*A new attempt runs every step again\.$/);
        // The parent keeps the code although the message quotes the node's reject.
        expect(classifySubmissionError(err, 'preprod').code).toBe('CHILD_FAILED');

        const again = await runChildCommand(args).catch((e: unknown) => e) as StepError;
        expect(again.code).toBe('CHILD_FAILED');
        expect(processor).toHaveBeenCalledTimes(1);
        expect([...rows.values()].filter(r => r.parentJobId === 'p-failed')).toHaveLength(1);
    });

    test('a step parked for reconciliation parks the parent too', async () => {
        registerBackgroundJobProcessor('parkedStep', 1, LIGHT_KIND, async () => {
            throw new WorkflowReconciliationRequiredError('sent, outcome unknown');
        });
        const pending = runChildCommand({ parent: parentOf('p-parked'), kind: 'parkedStep', step: 'send', commandVersion: 1, request: {}, command: { op: 'submit' } }).catch((e: unknown) => e);
        await flushJobs();
        const err = await pending as StepError;
        expect(err).toBeInstanceOf(WorkflowReconciliationRequiredError);
        expect(err.name).toBe('ChildReconciliationRequiredError');
        expect(err.step).toBe('send');
    });

    test('a step still running at the deadline parks the parent instead of failing it', async () => {
        let release: () => void = () => undefined;
        registerBackgroundJobProcessor('slowStep', 1, LIGHT_KIND, () => new Promise(resolve => { release = () => resolve({ ok: true }); }));
        vi.stubEnv('NIGHTGATE_CHILD_JOB_WAIT_TIMEOUT_MS', '1');
        try {
            const pending = runChildCommand({ parent: parentOf('p-slow'), kind: 'slowStep', step: 'wait', commandVersion: 1, request: {}, command: { op: 'submit' } }).catch((e: unknown) => e);
            await flushJobs();
            const err = await pending as StepError;
            expect(err).toBeInstanceOf(WorkflowReconciliationRequiredError);
            expect(err.message).toMatch(/Timed out waiting for child job .* at workflow step 'wait'/);
        } finally {
            release();
            await flushJobs();
        }
    });
});
