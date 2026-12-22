// Database access for background job rows: status changes, leases and job admission errors.
import { afterLockAttempts, withLockContentionRetry } from './db-write-retry';
import cds from '@sap/cds';
import { AsyncResource } from 'async_hooks';
import { AgentGrants, BackgroundJobs, PendingSubmissions, TransactionIdentifiers, PredicateAttestations, DisclosureGrants, type AgentGrant, type BackgroundJob, type PredicateAttestation } from '#cds-models/midnight';
import { type SubmissionErrorClassification } from './TransactionSubmitter';
import { runtimeInstanceId } from '../utils/runtime-topology';
import { affectedRows, textsOf, type DbRunner } from '../utils/db-types';
import { JOB_ADMISSION_RETRY_AFTER_S, NightgateError, errorMessage, isNodeRejectCode, isTableErrorCode, type JobErrorCode } from '../utils/errors';
import { parseJsonStringList } from '../utils/json-list';
import { RENAMED_JOB_KINDS, currentActionName } from './job-kinds';
import { jobKindTraits, storedCommand } from './job-registry';
import { isJobObject, parseJobJson, safeStringify } from './job-json';
import type { SubmitIntentCoordinates } from './submit-intent';

const { SELECT, UPDATE } = cds.ql;

// Created at load time, outside any request. Code run through it is not tied to
// the current request's database transaction.
const detachedJobScope = new AsyncResource('nightgate.detached-job-work');

export interface ReconciliationEvidence {
    submissionId: string | null;
    txId: string | null;
    txHash: string | null;
    contractAddress: string | null;
    /** The calls of the transaction as the attempt row recorded them at the send, in the order of the command. */
    circuits: string[];
    finalizedAt: string | null;
    blockHeight: number;
    /** What the attempt row recorded before the send. Empty for a job without an attempt row. */
    coordinates: SubmitIntentCoordinates;
}

export class WorkflowReconciliationRequiredError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'WorkflowReconciliationRequiredError';
    }
}

/**
 * Runs `fn` outside the request's transaction, so each query commits on its own. It cannot see the request's uncommitted writes, so call it before the handler writes.
 */
export function runWithoutAmbientTx<T>(fn: () => Promise<T>): Promise<T> {
    return detachedJobScope.runInAsyncScope(fn);
}

/** Where-clause of a job's attempt row: by its id when recorded, else by the transaction's identifier. Without either it matches no row. */
export function attemptRowOf(ref: { submissionId?: string | null; txId?: string | null }): Record<string, unknown> {
    if (ref.submissionId) return { ID: ref.submissionId };
    // A null identifier would read as `txId IS NULL` and match the rows of other jobs. No row has a null key.
    return ref.txId ? { txId: ref.txId } : { ID: null };
}

/** Closes the attempt rows of jobs that ended before they announced a transaction. A row with an identifier stays open for the reconciler. */
export async function closeUnannouncedAttempts(tx: DbRunner, submissionIds: string[], errorCode: JobErrorCode): Promise<void> {
    if (submissionIds.length === 0) return;
    await tx.run(
        UPDATE.entity(PendingSubmissions)
            .set({ status: 'failed', errorCode, errorMessage: 'The job ended before it announced a transaction; nothing was sent.' })
            .where({ ID: { in: submissionIds }, status: 'pending', txId: null })
    );
}

/** Why a workflow fails with its child: the child's error and the steps already on chain. */
export function childFailedMessage(failed: BackgroundJob, siblings: BackgroundJob[]): string {
    const landed = siblings.filter(child => child.status === 'succeeded').map(child => child.workflowStep ?? child.ID);
    return `Child job ${failed.ID} (workflow step '${failed.workflowStep ?? '?'}') failed [${failed.errorCode ?? 'UNKNOWN'}]: ${String(failed.errorMessage ?? 'unknown error').slice(0, 1500)}` +
        (landed.length ? ` Steps already on chain: ${landed.join(', ')}.` : ' No step of this workflow is on chain.') +
        ' A new attempt runs every step again.';
}

export async function getJobById(jobId: string): Promise<BackgroundJob | null> {
    if (!jobId) return null;
    const db = await cds.connect.to('db');
    return await db.run(SELECT.one.from(BackgroundJobs).where({ ID: jobId })) ?? null;
}

/** After this many re-queues a job fails, so a job that stops its owner every time does not run forever. */
export const MAX_REQUEUES = 3;

/** True when a step of this workflow succeeded or may have reached the chain. */
export async function hasCompletedChild(parentJobId: string): Promise<boolean> {
    try {
        const db = await cds.connect.to('db');
        if (!db) return true;
        const children: Array<Pick<BackgroundJob, 'status' | 'txId' | 'txHash'>> | null | undefined = await db.run(
            SELECT.from(BackgroundJobs).columns('status', 'txId', 'txHash').where({ parentJobId })
        );
        if (!Array.isArray(children)) return true;
        return children.some(c => c.status === 'succeeded' || c.status === 'reconciliation_required' || !!c.txId || !!c.txHash);
    } catch (err) {
        // When unsure, assume a step ran. Otherwise a retry could pay for a step that is already on chain.
        cds.log('nightgate').warn(
            `hasCompletedChild(${parentJobId}) could not read child state (${errorMessage(err)}); ` +
            'assuming the workflow is partially executed'
        );
        return true;
    }
}

/** Ends the message of a workflow that is parked because one of its steps is done or on chain. */
export const WORKFLOW_FINISHES_FROM_STEPS = 'A step of this workflow is done or on chain. The workflow finishes from its steps once they are settled; do not submit it again.';

/** True for a workflow with a step done or on chain. Park such a job instead of failing it: a failed job frees its idempotency key for a second, paid run. */
export async function workflowWithCompletedStep(job: Pick<BackgroundJob, 'ID' | 'kind'>): Promise<boolean> {
    return jobKindTraits(job.kind).workflowParent && await hasCompletedChild(job.ID);
}

/** Parks the pending workflows of these sessions that have a step done or on chain. The reconciler finishes them from their steps. */
async function parkWorkflowsWithCompletedStep(db: DbRunner, sessionIds: string[]): Promise<void> {
    const pending: Array<Pick<BackgroundJob, 'ID' | 'kind'>> = await db.run(
        SELECT.from(BackgroundJobs).columns('ID', 'kind').where({ status: 'pending', sessionId: { in: sessionIds } })
    ) ?? [];
    const withStep: string[] = [];
    for (const job of pending) {
        if (await workflowWithCompletedStep(job)) withStep.push(job.ID);
    }
    if (withStep.length === 0) return;
    await db.run(
        UPDATE.entity(BackgroundJobs)
            .set({
                status: 'reconciliation_required',
                errorCode: 'CHILD_RECONCILIATION_REQUIRED',
                errorMessage: 'The server restarted while a step of this workflow was done or on chain. The workflow finishes from its steps once they are settled; do not submit it again.',
                leaseOwner: null,
                heartbeatAt: null
            })
            .where({ ID: { in: withStep }, status: 'pending' })
    );
}

/** Fails pending jobs whose wallet session was closed at restart. Must run before jobs start, since such a job can no longer decrypt its keys.
 *  A workflow with a step done or on chain is parked instead: failing it would invite a second, paid run. */
export async function dropPendingJobsForClosedSessions(sessionIds: string[]): Promise<number> {
    if (sessionIds.length === 0) return 0;
    const db = await cds.connect.to('db');
    let dropped = 0;
    await withLockContentionRetry('dropPendingJobsForClosedSessions', async () => {
        dropped = 0;
        // In chunks, to stay within the driver's parameter limit.
        for (let i = 0; i < sessionIds.length; i += 200) {
            await parkWorkflowsWithCompletedStep(db, sessionIds.slice(i, i + 200));
            const affected = await db.run(
                UPDATE.entity(BackgroundJobs)
                    .set({
                        status: 'failed',
                        errorCode: 'PROCESS_RESTART_SESSION_CLOSED',
                        errorMessage: 'Dropped on restart: the wallet session this job signs with was closed by the restart cleanup, so a replay could no longer decrypt its signing material. Reconnect and submit the action again if it is still wanted.',
                        finishedAt: new Date().toISOString(),
                        leaseOwner: null,
                        heartbeatAt: null
                    })
                    .where({ status: 'pending', sessionId: { in: sessionIds.slice(i, i + 200) } })
            );
            dropped += affectedRows(affected);
        }
    });
    return dropped;
}

const OWNED_ROW_SOURCES = [
    {
        entity: PredicateAttestations,
        kinds: ['proveFieldPredicate', 'proveFieldEquality', 'proveFieldMembership',
            'proveDocumentIntegrity', 'proveDocumentDiff', 'proveClaims'],
        rowIds: (r: Record<string, unknown>) => {
            const claims: unknown[] = Array.isArray(r.claims) ? r.claims : [];
            return [r.predicateAttestationId, ...claims.map(c => (isJobObject(c) ? c.predicateAttestationId : undefined))];
        }
    },
    { entity: DisclosureGrants, kinds: ['grantDisclosure'], rowIds: (r: Record<string, unknown>) => [r.disclosureGrantId] }
] as const;

// A job is stored right after its rows, so a job much newer than the newest row without an owner cannot name one.
const OWNER_BACKFILL_SLACK_MS = 60 * 60 * 1000;

/** Rows without an owner get the user and session of the job that wrote them. Returns how many rows it filled. */
export async function backfillRowOwners(db: DbRunner): Promise<number> {
    let filled = 0;
    for (const source of OWNED_ROW_SOURCES) {
        const unowned: Array<{ ID: string; createdAt?: string | null; modifiedAt?: string | null }> =
            (await db.run(SELECT.from(source.entity).columns('ID', 'createdAt', 'modifiedAt').where({ userId: null }))) ?? [];
        if (unowned.length === 0) continue;
        const open = new Map(unowned.map(r => [r.ID, r.modifiedAt ?? null]));
        const newestMs = unowned.reduce((max, r) => Math.max(max, Date.parse(r.createdAt ?? '') || 0), 0);
        const jobsOf = SELECT.from(BackgroundJobs).columns('ID', 'requestedBy', 'sessionId', 'request', 'command', 'commandEncoding')
            .where({ kind: { in: [...source.kinds] } });
        if (newestMs > 0) jobsOf.and({ createdAt: { '<=': new Date(newestMs + OWNER_BACKFILL_SLACK_MS).toISOString() } });
        const jobs: BackgroundJob[] = (await db.run(jobsOf)) ?? [];
        for (const job of jobs) {
            // A single proof names its row only in the command.
            const named = new Set<unknown>();
            for (const read of [() => parseJobJson(job.request), () => storedCommand(job)]) {
                let fields: unknown = null;
                try { fields = read(); } catch { /* unreadable: nothing to take from it */ }
                for (const id of source.rowIds(isJobObject(fields) ? fields : {})) named.add(id);
            }
            for (const id of named) {
                if (typeof id !== 'string' || !open.has(id)) continue;
                // The row keeps its change time: writing the owner is no change a reader should see.
                const set = { userId: job.requestedBy, sessionId: job.sessionId, modifiedAt: open.get(id) };
                open.delete(id);
                filled += affectedRows(await db.run(UPDATE.entity(source.entity).set(set).where({ ID: id, userId: null })));
            }
        }
    }
    return filled;
}

/** A document diff of an older version kept its `k` in `threshold`. Moves it to `k`. Returns the rows changed. */
export async function moveStoredDiffCounts(db: DbRunner): Promise<number> {
    const rows: Array<Pick<PredicateAttestation, 'ID' | 'threshold'>> = (await db.run(
        SELECT.from(PredicateAttestations).columns('ID', 'threshold').where({ predicate: 'documentDiff', threshold: { '!=': null } })
    )) ?? [];
    let moved = 0;
    for (const row of rows) {
        const set = { k: Number(row.threshold), threshold: null, modifiedAt: UNCHANGED_AT };
        moved += affectedRows(await db.run(UPDATE.entity(PredicateAttestations).set(set).where({ ID: row.ID, predicate: 'documentDiff' })));
    }
    return moved;
}

// A ledger hash has 64 hex characters. A ledger identifier has 66 and starts with 00.
const HASH_SHAPED = '_'.repeat(64);
const ID_SHAPED = `00${'_'.repeat(64)}`;
const UNCHANGED_AT = { xpr: [{ ref: ['modifiedAt'] }] };

/** Tables that record the ledger hash of the transaction that settled a row. Named by entity, because the column differs per table. */
const EVIDENCE_COLUMNS = [
    ['midnight.Documents', 'anchoredTxHash'], ['midnight.PredicateAttestations', 'provenTxHash'],
    ['midnight.DisclosureGrants', 'grantedTxHash'], ['midnight.DisclosureGrants', 'revokedTxHash'], ['midnight.SwapOffers', 'filledTxHash'],
    ['midnight.LearnedTokenTypes', 'txHash']
] as const;

/** Sorts what an older version stored under one name: a ledger hash kept as the identifier moves to `txHash`,
 *  and an identifier kept as a row's evidence becomes the ledger hash where a job or the index knows it. Returns the rows changed. */
export async function sortStoredTxValues(db: DbRunner): Promise<number> {
    let changed = 0;
    const hashFirst = { xpr: [{ func: 'coalesce', args: [{ ref: ['txHash'] }, { ref: ['txId'] }] }] };
    for (const entity of ['midnight.BackgroundJobs', 'midnight.PendingSubmissions']) {
        changed += affectedRows(await db.run(
            UPDATE.entity(entity).set({ txHash: hashFirst, txId: null, modifiedAt: UNCHANGED_AT }).where({ txId: { like: HASH_SHAPED } })
        ));
    }
    for (const [entity, column] of EVIDENCE_COLUMNS) {
        const ids = await textsOf(db, SELECT.distinct.from(entity).columns(column).where({ [column]: { like: ID_SHAPED } }), column);
        for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const hashOf = new Map<string, string>();
            const indexed = await db.run(
                SELECT.from(TransactionIdentifiers).columns(i => { i.txId, i.transaction(t => { t.txHash }) }).where({ txId: { in: chunk } })
            );
            const jobs: Array<Pick<BackgroundJob, 'txId' | 'txHash'>> = await db.run(
                SELECT.from(BackgroundJobs).columns('txId', 'txHash').where({ txId: { in: chunk }, txHash: { '!=': null } })
            );
            for (const known of indexed ?? []) if (known.txId && known.transaction?.txHash) hashOf.set(known.txId, known.transaction.txHash);
            for (const known of jobs ?? []) if (known.txId && known.txHash) hashOf.set(known.txId, known.txHash);
            for (const [txId, txHash] of hashOf) {
                changed += affectedRows(await db.run(UPDATE.entity(entity).set({ [column]: txHash, modifiedAt: UNCHANGED_AT }).where({ [column]: txId })));
            }
        }
    }
    return changed;
}

/** The job codes of an older version and what each is called now. */
export const RENAMED_JOB_CODES: Readonly<Record<string, JobErrorCode>> = {
    TxFailed: 'TX_FAILED', NetworkOrTimeout: 'NETWORK_OR_TIMEOUT', SubmitAmbiguous: 'SUBMIT_AMBIGUOUS', PoolInvalid: 'POOL_INVALID',
    SubmitIntentRejected: 'SUBMIT_INTENT_REJECTED', SubmitIntentTimeout: 'SUBMIT_INTENT_TIMEOUT', SponsorPolicyRefused: 'SPONSOR_REFUSED',
    BatchCausalityViolation: 'BATCH_CAUSALITY_VIOLATION', BatchGasBudgetExceeded: 'BATCH_GAS_BUDGET_EXCEEDED', MalformedResult: 'MALFORMED_RESULT',
    WalletSigningNotAvailable: 'PRECONDITION_FAILED', WALLET_SIGNING_NOT_AVAILABLE: 'PRECONDITION_FAILED',
    UnknownError: 'UNKNOWN_ERROR', ContractTypeError: 'CONTRACT_CONFIG_INVALID',
    IncompleteCallTxPrivateStateConfig: 'CONTRACT_CONFIG_INVALID', IncompleteFindContractPrivateStateConfig: 'CONTRACT_CONFIG_INVALID'
};

/** Gives stored jobs and attempts the current error codes. A code outside the table becomes UNKNOWN_ERROR
 *  and moves to the front of the message. Returns the rows changed. */
export async function renameStoredErrorCodes(db: DbRunner): Promise<number> {
    let changed = 0;
    for (const entity of ['midnight.BackgroundJobs', 'midnight.PendingSubmissions']) {
        const stored = await textsOf(db, SELECT.distinct.from(entity).columns('errorCode').where({ errorCode: { '!=': null } }), 'errorCode');
        for (const code of stored) {
            if (isTableErrorCode(code) || isNodeRejectCode(code)) continue;
            const renamed = RENAMED_JOB_CODES[code] ?? (code.startsWith('OnChainStatus:') ? 'TX_FAILED' : null);
            const named = { xpr: [{ val: `${code}: ` }, '||', { func: 'coalesce', args: [{ ref: ['errorMessage'] }, { val: '' }] }] };
            const set = renamed ? { errorCode: renamed, modifiedAt: UNCHANGED_AT } : { errorCode: 'UNKNOWN_ERROR', errorMessage: named, modifiedAt: UNCHANGED_AT };
            changed += affectedRows(await db.run(UPDATE.entity(entity).set(set).where({ errorCode: code })));
        }
    }
    return changed;
}

/** Brings stored jobs and grants to the current action names. A job of the former kind `retract` takes the name of the action its mode says. Returns the rows changed. */
export async function renameStoredActions(db: DbRunner): Promise<number> {
    let changed = 0;
    for (const [from, to] of Object.entries(RENAMED_JOB_KINDS)) {
        changed += affectedRows(await db.run(UPDATE.entity('midnight.BackgroundJobs').set({ kind: to, modifiedAt: UNCHANGED_AT }).where({ kind: from })));
    }
    const retracts: Array<Pick<BackgroundJob, 'ID' | 'request'>> = (await db.run(SELECT.from(BackgroundJobs).columns('ID', 'request').where({ kind: 'retract' }))) ?? [];
    for (const job of retracts) {
        let mode: unknown = 0;
        try {
            const request = parseJobJson(job.request);
            if (isJobObject(request)) mode = request.mode;
        } catch { /* the default is the common action */ }
        const kind = Number(mode) === 1 ? 'purgeExpired' : 'retractAttestation';
        changed += affectedRows(await db.run(UPDATE.entity('midnight.BackgroundJobs').set({ kind, modifiedAt: UNCHANGED_AT }).where({ ID: job.ID, kind: 'retract' })));
    }
    const grants: Array<Pick<AgentGrant, 'ID' | 'allowedActions'>> = (await db.run(SELECT.from(AgentGrants).columns('ID', 'allowedActions'))) ?? [];
    for (const grant of grants) {
        const actions = parseJsonStringList(grant.allowedActions);
        const current = [...new Set(actions.map(currentActionName))];
        if (current.join('\n') === actions.join('\n')) continue;
        changed += affectedRows(await db.run(
            UPDATE.entity('midnight.AgentGrants').set({ allowedActions: JSON.stringify(current), modifiedAt: UNCHANGED_AT }).where({ ID: grant.ID })
        ));
    }
    return changed;
}

export async function findLatestJob(kind: string, sessionId: string): Promise<Pick<BackgroundJob, 'ID' | 'status'> | null> {
    const db = await cds.connect.to('db');
    const row = await runWithoutAmbientTx(() => db.run(
        SELECT.one.from(BackgroundJobs).columns('ID', 'status')
            .where({ sessionId, kind })
            .orderBy('createdAt desc')
    ));
    return row ? { ID: row.ID, status: row.status } : null;
}

/**
 * Marks older pending or running jobs of `kind` for the session as SUPERSEDED. A running one keeps running, but its result is ignored. Inside a request this commits together with the new job.
 */
export async function supersedeQueuedJobs(kind: string, sessionId: string, excludeJobId?: string): Promise<number> {
    const db = await cds.connect.to('db');
    const where: Record<string, unknown> = { kind, sessionId, status: { in: ['pending', 'running'] } };
    if (excludeJobId) where.ID = { '!=': excludeJobId };
    const buildUpdate = () => UPDATE.entity(BackgroundJobs)
        .set({
            status: 'failed',
            errorCode: 'SUPERSEDED',
            errorMessage: 'Superseded by a newer job of the same kind for this session; the successor job carries the live status.',
            finishedAt: new Date().toISOString(),
            leaseOwner: null,
            heartbeatAt: null
        })
        .where(where);

    let affected: unknown;
    if (cds.context) {
        const runner: DbRunner = db.tx(cds.context);
        // No retry inside the transaction. The savepoint keeps a failed statement
        // from aborting the caller's PostgreSQL transaction.
        const sp = 'nightgate_supersede_sweep';
        await runner.run(`SAVEPOINT ${sp}`);
        try {
            affected = await runner.run(buildUpdate());
        } catch (sweepErr) {
            await runner.run(`ROLLBACK TO SAVEPOINT ${sp}`);
            await runner.run(`RELEASE SAVEPOINT ${sp}`);
            throw sweepErr;
        }
        await runner.run(`RELEASE SAVEPOINT ${sp}`);
    } else {
        affected = await withLockContentionRetry(
            `supersedeQueuedJobs(${kind})`,
            () => db.run(buildUpdate())
        );
    }
    const count = affectedRows(affected);
    if (count > 0) {
        cds.log('nightgate').info(
            `supersedeQueuedJobs(${kind}): marked ${count} predecessor job(s) SUPERSEDED for session ${sessionId.slice(0, 8)}`
        );
    }
    return count;
}

/** The `BackgroundJobs.idempotencyKey` column width. */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

export class IdempotencyKeyInvalidError extends NightgateError {
    constructor() {
        super('IDEMPOTENCY_KEY_INVALID', `idempotencyKey must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`);
    }
}

/** The job that holds an idempotency key. */
export interface ConflictingJob {
    jobId: string;
    status: string;
    chainStatus: string | null;
}

export class IdempotencyConflictError extends NightgateError {
    /** Sent with the error body. Pass `job` only for the caller that started it. */
    declare readonly '@nightgate.job'?: ConflictingJob;

    constructor(idempotencyKey: string, job?: ConflictingJob) {
        super('IDEMPOTENCY_KEY_CONFLICT', `Idempotency key '${idempotencyKey}' was already used with a different request payload.`);
        if (job) this['@nightgate.job'] = job;
    }
}

/** The database was too busy to accept the job. Nothing was written, the caller may resend (503). */
export class JobAdmissionBusyError extends NightgateError {
    readonly retryAfterSeconds = JOB_ADMISSION_RETRY_AFTER_S;
    constructor(kind: string) {
        super('JOB_ADMISSION_BUSY', `the server is busy writing another job and could not admit this ${kind} request; nothing was submitted, retry in a moment`, { exposeMessage: true });
    }
}

export { isUniqueViolation } from '../utils/db-errors';

export async function markRunning(jobId: string): Promise<boolean> {
    const db = await cds.connect.to('db');
    const affected = await withLockContentionRetry(`markRunning(${jobId})`, async () => {
        return db.tx(async (tx) => {
            return tx.run(
                UPDATE.entity(BackgroundJobs)
                    .set({
                        status: 'running',
                        startedAt: new Date().toISOString(),
                        leaseOwner: runtimeInstanceId(),
                        heartbeatAt: new Date().toISOString()
                    })
                    .where({ ID: jobId, status: 'pending' })
            );
        });
    });
    return affectedRows(affected) === 1;
}

export async function markSucceeded(jobId: string, result: unknown): Promise<void> {
    const db = await cds.connect.to('db');
    await withLockContentionRetry(`markSucceeded(${jobId})`, async () => {
        await db.tx(async (tx) => {
            const affected = await tx.run(
                UPDATE.entity(BackgroundJobs)
                    .set({
                        status: 'succeeded',
                        result: safeStringify(result),
                        finishedAt: new Date().toISOString(),
                        leaseOwner: null,
                        heartbeatAt: null
                    })
                    .where({
                        ID: jobId,
                        leaseOwner: runtimeInstanceId(),
                        status: { in: ['running', 'external_execution', 'submitted'] }
                    })
            );
            if (affectedRows(affected) !== 1) throw new Error(`Lease lost before markSucceeded(${jobId})`);
        });
    });
}

export async function markFailed(jobId: string, classification: SubmissionErrorClassification): Promise<void> {
    const db = await cds.connect.to('db');
    try {
        await withLockContentionRetry(`markFailed(${jobId})`, async () => {
            await db.tx(async (tx) => {
                const affected = await tx.run(
                    UPDATE.entity(BackgroundJobs)
                        .set({
                            status: 'failed',
                            errorCode: classification.code.slice(0, 64),
                            errorMessage: classification.message.slice(0, 4000),
                            finishedAt: new Date().toISOString(),
                            leaseOwner: null,
                            heartbeatAt: null
                        })
                        .where({
                            ID: jobId,
                            leaseOwner: runtimeInstanceId(),
                            status: { in: ['running', 'external_execution', 'submitted'] }
                        })
                );
                if (affectedRows(affected) !== 1) throw new Error(`Lease lost before markFailed(${jobId})`);
            });
        });
    } catch (err) {
        // No caller can handle this, so log the real error for the operator.
        cds.log('nightgate').error(
            `markFailed(${jobId}): could not persist the failure status${afterLockAttempts(err)}; ` +
            `the job row keeps its status until the lease reclaimer or a restart settles it. Unpersisted error: ${classification.code}: ${classification.message}`,
            err
        );
    }
}

export async function markReconciliationRequired(jobId: string, classification: Pick<SubmissionErrorClassification, 'code' | 'message'>): Promise<void> {
    const db = await cds.connect.to('db');
    try {
        await withLockContentionRetry(`markReconciliationRequired(${jobId})`, async () => {
            await db.tx(async (tx) => {
                const affected = await tx.run(
                    UPDATE.entity(BackgroundJobs)
                        .set({
                            status: 'reconciliation_required',
                            errorCode: classification.code.slice(0, 64),
                            errorMessage: classification.message.slice(0, 4000),
                            leaseOwner: null,
                            heartbeatAt: null
                        })
                        .where({
                            ID: jobId,
                            leaseOwner: runtimeInstanceId(),
                            status: { in: ['running', 'external_execution', 'submitted'] }
                        })
                );
                if (affectedRows(affected) !== 1) throw new Error(`Lease lost before parent reconciliation update (${jobId})`);
            });
        });
    } catch (writeErr) {
        cds.log('nightgate').error(
            `markReconciliationRequired(${jobId}): could not persist the safety status${afterLockAttempts(writeErr)}; ` +
            `the job row keeps its status until the lease reclaimer or a restart settles it. Unpersisted error: ${classification.code}: ${classification.message}`,
            writeErr
        );
    }
}

const JOB_HEARTBEAT_MS = 30_000;

export function startLeaseHeartbeat(jobId: string): () => void {
    const timer = setInterval(() => {
        void runWithoutAmbientTx(async () => {
            const db = await cds.connect.to('db');
            await db.run(
                UPDATE.entity(BackgroundJobs)
                    .set({
                        heartbeatAt: new Date().toISOString()
                    })
                    .where({ ID: jobId, status: { in: ['running', 'external_execution', 'submitted'] }, leaseOwner: runtimeInstanceId() })
            );
        }).catch(err => cds.log('nightgate').warn(`heartbeat(${jobId}) failed: ${errorMessage(err)}`));
    }, JOB_HEARTBEAT_MS);
    timer.unref?.();
    return () => clearInterval(timer);
}

/**
 * Moves a job from `running` to `external_execution`, after which it may have changed the chain. Allowed once per job, because restart recovery assumes one submission per job.
 */
export async function markJobExternalExecution(jobId: string, submission: { submissionId?: string }): Promise<void> {
    const db = await cds.connect.to('db');
    const affected = await withLockContentionRetry(`markJobExternalExecution(${jobId})`, async () => db.run(
        UPDATE.entity(BackgroundJobs)
            .set({
                status: 'external_execution',
                submissionId: submission.submissionId ?? null,
                externalExecutionAt: new Date().toISOString(),
                heartbeatAt: new Date().toISOString()
            })
            .where({ ID: jobId, status: 'running', leaseOwner: runtimeInstanceId() })
    ));
    if (affectedRows(affected) === 1) return;
    // The job is still ours but already past `running`: this is a second submission.
    const current = await getJobById(jobId);
    if (current && current.leaseOwner === runtimeInstanceId()
        && (current.status === 'external_execution' || current.status === 'submitted')) {
        throw new Error(`markJobExternalExecution(${jobId}): job already crossed the external-effect boundary; a background job may perform at most one external submission.`);
    }
    throw new Error(`Lease lost before markJobExternalExecution(${jobId})`);
}

/**
 * Marks the job submitted with its identifier and hash, inside the caller's transaction. `firstBoundary` means the job comes from `running`. A rebuild updates a job already past it.
 */
export async function markJobBroadcastOn(
    runner: DbRunner,
    jobId: string,
    submission: { submissionId?: string; txId?: string; txHash?: string; firstBoundary?: boolean }
): Promise<void> {
    const now = new Date().toISOString();
    const first = submission.firstBoundary !== false;
    const affected = await runner.run(
        UPDATE.entity(BackgroundJobs)
            .set({
                status: 'submitted',
                submissionId: submission.submissionId ?? null,
                txId: submission.txId ?? null,
                txHash: submission.txHash ?? null,
                chainStatus: 'pending',
                ...(first ? { externalExecutionAt: now } : {}),
                submittedAt: now,
                heartbeatAt: now
            })
            .where(first
                ? { ID: jobId, status: 'running', leaseOwner: runtimeInstanceId() }
                : { ID: jobId, status: { in: ['external_execution', 'submitted'] }, leaseOwner: runtimeInstanceId() })
    );
    if (affectedRows(affected) === 1) return;
    throw new Error(`Lease lost before markJobBroadcastOn(${jobId})${first ? '' : ' (rebuild attempt)'}`);
}

/** Removes a rejected transaction from the job, inside the caller's transaction. Matches only if lease and identifier are unchanged. */
export async function markJobSubmissionRejectedOn(
    runner: DbRunner,
    jobId: string,
    submission: { submissionId?: string; txId?: string }
): Promise<void> {
    const affected = await runner.run(
        UPDATE.entity(BackgroundJobs)
            .set({
                status: 'external_execution',
                txId: null,
                txHash: null,
                chainStatus: null,
                submissionId: submission.submissionId ?? null,
                heartbeatAt: new Date().toISOString()
            })
            .where({ ID: jobId, status: { in: ['external_execution', 'submitted'] }, leaseOwner: runtimeInstanceId(), ...(submission.txId ? { txId: submission.txId } : {}) })
    );
    if (affectedRows(affected) === 1) return;
    throw new Error(`Lease lost (or identifier already moved) before markJobSubmissionRejectedOn(${jobId})`);
}

/** Marks the job submitted. The identifier and the hash stay as announced unless the submission names them. */
export async function markJobSubmitted(jobId: string, submission: { submissionId?: string; txId?: string; txHash?: string }): Promise<void> {
    const db = await cds.connect.to('db');
    const affected = await withLockContentionRetry(`markJobSubmitted(${jobId})`, async () => {
        return db.run(
            UPDATE.entity(BackgroundJobs)
                .set({
                    status: 'submitted',
                    submissionId: submission.submissionId ?? null,
                    ...(submission.txId ? { txId: submission.txId } : {}),
                    ...(submission.txHash ? { txHash: submission.txHash } : {}),
                    chainStatus: 'pending',
                    submittedAt: new Date().toISOString(),
                    heartbeatAt: new Date().toISOString()
                })
                .where({ ID: jobId, status: { in: ['external_execution', 'submitted'] }, leaseOwner: runtimeInstanceId() })
        );
    });
    if (affectedRows(affected) !== 1) throw new Error(`Lease lost before markJobSubmitted(${jobId})`);
}
