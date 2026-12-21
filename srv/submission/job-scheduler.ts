// Starts background jobs, limits how many run at once, and picks up jobs left behind.
import { SponsorAttemptBookkeepingPendingError, runInJobExecutionContext } from './job-execution-context';
import { isBackgroundFenced } from '../utils/instance-lease';
import cds from '@sap/cds';
import { BackgroundJobs } from '#cds-models/midnight';
import { classifySubmissionError } from './TransactionSubmitter';
import { resolveNightgateRuntimeConfig, getNightgateConfig, DEFAULT_NETWORK, type NightgateNetwork } from '../utils/nightgate-config';
import { isCallNotAppliedFailure } from './sponsor-pool';
import { configMs } from '../utils/config';
import { affectedRows, type TxCapableDb } from '../utils/db-types';
import { jobKindTraits, executePersistedCommand, kindsWithoutProcessor, registeredProcessors } from './job-registry';
import { WorkflowReconciliationRequiredError, MAX_REQUEUES, WORKFLOW_FINISHES_FROM_STEPS, closeUnannouncedAttempts, hasCompletedChild, workflowWithCompletedStep, runWithoutAmbientTx, getJobById, markRunning, markSucceeded, markFailed, markReconciliationRequired, startLeaseHeartbeat, markJobExternalExecution, markJobBroadcastOn, markJobSubmissionRejectedOn, markJobSubmitted } from './job-store';
import { BROADCAST_UNCONFIRMED, BROADCAST_NOT_INCLUDED, markChainFailureAfterBroadcast, settleRejectedSponsorAttempts, triggerChainConfirmPass, reconcileBackgroundJobs, refreshSucceededChainOutcomes, SCAN_PAGE_SIZE } from './job-reconciliation';
import { errorMessage } from '../utils/errors';
import { afterLockAttempts, runInOneTransaction, withLockContentionRetry } from './db-write-retry';

const { SELECT, UPDATE } = cds.ql;

const DEFAULT_CONCURRENCY = { heavy: 4, light: 16, serial: 1 } as const;

class Semaphore {
    private inFlight = 0;
    private waiters: Array<() => void> = [];
    constructor(public readonly max: number) { }

    async acquire(): Promise<void> {
        if (this.inFlight < this.max) {
            this.inFlight++;
            return;
        }
        await new Promise<void>(resolve => this.waiters.push(resolve));
    }

    release(): void {
        const next = this.waiters.shift();
        if (next) {
            next();
        } else {
            this.inFlight = Math.max(0, this.inFlight - 1);
        }
    }

    available(): number {
        return Math.max(0, this.max - this.inFlight - this.waiters.length);
    }
}

const semaphores: Map<string, Semaphore> = new Map();

// All heavy jobs share one limit, since their proofs compete for the same prover.
// Workflow parents get their own limit, because a parent waits for heavy child jobs and must not take a slot they need.
function concurrencyClass(kind: string): { key: string; cap: 'heavy' | 'light' | 'serial' } {
    const traits = jobKindTraits(kind);
    if (traits.serial) return { key: `serial:${kind}`, cap: 'serial' };
    if (traits.workflowParent) return { key: 'workflow', cap: 'heavy' };
    if (traits.heavy) return { key: 'heavy', cap: 'heavy' };
    return { key: `light:${kind}`, cap: 'light' };
}

function getSemaphore(kind: string): Semaphore {
    const { key, cap } = concurrencyClass(kind);
    const cached = semaphores.get(key);
    if (cached) return cached;
    const userCaps: { heavy?: number; light?: number; serial?: number } = cds.env.requires?.nightgate?.jobs?.concurrency || {};
    const configured = userCaps[cap];
    const max = typeof configured === 'number' ? configured : DEFAULT_CONCURRENCY[cap];
    const sem = new Semaphore(max);
    semaphores.set(key, sem);
    return sem;
}

let cachedNetwork: NightgateNetwork | undefined;

function getNetwork(): NightgateNetwork {
    if (!cachedNetwork) {
        try {
            cachedNetwork = resolveNightgateRuntimeConfig(getNightgateConfig()).network;
        } catch {
            cachedNetwork = DEFAULT_NETWORK;
        }
    }
    return cachedNetwork;
}

/**
 * Starts the job once the request's transaction has committed, never on rollback. Must use the same `cds.context` check as startJob's insert. The poller catches any job missed here.
 */
export function scheduleJob(jobId: string, kind: string): void {
    const ctx = cds.context as { on?: (event: string, handler: () => void) => void } | undefined;
    if (!ctx) return dispatchJob(jobId, kind);
    if (typeof ctx.on === 'function') {
        ctx.on('succeeded', () => dispatchJob(jobId, kind));
        return;
    }
    // Only test contexts lack `.on`. A row that is not committed yet cannot be claimed,
    // so the poller starts it later.
    cds.log('nightgate').warn(
        `startJob(${kind}): ambient context without lifecycle events; dispatching job ${jobId} immediately (its row may not be committed yet)`
    );
    dispatchJob(jobId, kind);
}

// Jobs this process is already starting, each with the limit it waits in. The poller skips them.
const dispatching = new Map<string, Semaphore>();

/** Warn when a job waited this long even though a slot was free. */
const CLAIM_LATENCY_WARN_MS = 15_000;

function dispatchJob(jobId: string, kind: string): void {
    if (dispatching.has(jobId)) return;
    // Another process holds the instance lease and will run the job.
    if (isBackgroundFenced()) return;
    const semaphore = getSemaphore(kind);
    dispatching.set(jobId, semaphore);
    const dispatchedAt = Date.now();
    setImmediate(() => void runWithoutAmbientTx(async () => {
        await semaphore.acquire();
        const semaphoreWaitMs = Date.now() - dispatchedAt;
        try {
            const claimed = await markRunning(jobId);
            if (!claimed) {
                cds.log('nightgate').debug(`startJob(${kind}): job ${jobId} was already claimed or is no longer pending; skipping work`);
                return;
            }
            const stopHeartbeat = startLeaseHeartbeat(jobId);
            try {
                const row = await getJobById(jobId);
                if (!row) throw new Error(`Background job ${jobId} disappeared after claim`);
                const queuedMs = row.queuedAt && row.startedAt ? Date.parse(row.startedAt) - Date.parse(row.queuedAt) : NaN;
                if (queuedMs > CLAIM_LATENCY_WARN_MS && semaphoreWaitMs < 1_000) {
                    cds.log('nightgate').warn(`Job ${jobId} (${kind}) started ${Math.round(queuedMs / 1000)}s after it was queued, with a free slot`);
                }
                const result = await runWithoutAmbientTx(() => runInJobExecutionContext(
                    {
                        reportExternalExecution: handle => markJobExternalExecution(jobId, handle),
                        reportSubmitted: handle => markJobSubmitted(jobId, handle),
                        reportBroadcastOn: (runner, handle) => markJobBroadcastOn(runner, jobId, handle),
                        reportSubmissionRejectedOn: (runner, handle) => markJobSubmissionRejectedOn(runner, jobId, handle)
                    },
                    () => executePersistedCommand(row)
                ));
                try {
                    await markSucceeded(jobId, result);
                } catch (persistErr) {
                    const current = await getJobById(jobId);
                    if (current?.status === 'failed' && current.errorCode === 'SUPERSEDED') {
                        cds.log('nightgate').info(`markSucceeded(${jobId}): job was superseded mid-run; discarding its result`);
                    } else {
                        cds.log('nightgate').error(
                            `markSucceeded(${jobId}): could not persist the result${afterLockAttempts(persistErr)} (RESULT_PERSIST_FAILED)`,
                            persistErr
                        );
                        const lost = 'The job work completed but its result could not be persisted (database lock contention or a lost worker lease).';
                        // A failed job frees its idempotency key. A job with something on chain must keep it, so it is parked and settled from the chain.
                        if (current?.txId) {
                            await markReconciliationRequired(jobId, { code: 'RESULT_PERSIST_FAILED', message: `${lost} The reconciler settles it from the indexer by ${current.txId}.` });
                        } else if (await hasCompletedChild(jobId)) {
                            await markReconciliationRequired(jobId, { code: 'CHILD_RECONCILIATION_REQUIRED', message: `${lost} Its steps are done; the workflow finishes from them.` });
                        } else {
                            await markFailed(jobId, { code: 'RESULT_PERSIST_FAILED', message: `${lost} The job announced no transaction, so nothing of it is on chain; submit the action again.` });
                        }
                    }
                }
            } finally {
                stopHeartbeat();
            }
        } catch (err) {
            if (err instanceof WorkflowReconciliationRequiredError) {
                await markReconciliationRequired(jobId, {
                    code: 'CHILD_RECONCILIATION_REQUIRED',
                    message: err.message
                });
            } else {
                const current = await getJobById(jobId);
                const classification = classifySubmissionError(err, getNetwork(), { announced: current?.txId != null });
                if (current?.txId) {
                    cds.log('nightgate').warn(`Job ${jobId} (${current.kind}) failed after announcing ${current.txId.slice(0, 16)}: ${classification.code}: ${classification.message.slice(0, 300)}`);
                } else if (current?.submissionId) {
                    cds.log('nightgate').warn(`Job ${jobId} (${current.kind}) failed after an announced attempt was closed: ${classification.code}: ${classification.message.slice(0, 300)}`);
                }
                // Only a job with a recorded txId can have changed the chain.
                // Without one it simply fails and needs no operator.
                if (current?.status === 'failed' && current.errorCode === 'SUPERSEDED') {
                    cds.log('nightgate').info(
                        `Job ${jobId} errored after being superseded mid-run; keeping SUPERSEDED (dropped: ${classification.code})`
                    );
                } else if (current?.txId && jobKindTraits(current.kind).identifierKeyed && isCallNotAppliedFailure(err)) {
                    // The indexer proved the outcome, so fail the job for good.
                    await markChainFailureAfterBroadcast(jobId, current, err);
                } else if (err instanceof SponsorAttemptBookkeepingPendingError && current?.txId) {
                    // settleRejectedSponsorAttempts looks for this code. The indexer will never resolve it.
                    await markReconciliationRequired(jobId, { code: err.code, message: err.message });
                } else if (current?.txId && classification.code === 'SUBMIT_AMBIGUOUS') {
                    // Not failed yet. The confirmer settles it once the tx shows up or its validity window ends.
                    await markReconciliationRequired(jobId, {
                        code: BROADCAST_UNCONFIRMED,
                        message: `Broadcast of ${current.txId} is unconfirmed: ${classification.message}. The job ends succeeded or failed once the indexer shows the transaction, or failed/${BROADCAST_NOT_INCLUDED} once the indexer tip is past its validity window. Until it fails, it keeps its idempotencyKey.`
                    });
                } else if (current?.txId) {
                    await markReconciliationRequired(jobId, {
                        code: 'EXTERNAL_EXECUTION_FAILED',
                        message: `Execution failed after broadcasting ${current.txId}; verify chain state before retrying. ${classification.message}`
                    });
                } else {
                    await markFailed(jobId, classification);
                }
            }
        } finally {
            dispatching.delete(jobId);
            semaphore.release();
        }
    }).catch(err => cds.log('nightgate').error(`Detached job ${jobId} crashed outside its guarded execution path`, err)));
}

let commandPollTimer: ReturnType<typeof setInterval> | undefined;

let commandPollActive = false;

/** Starts the job poller after the processors and the wallet worker are ready. The atomic `pending -> running` update keeps a job from running twice. */
export async function startBackgroundJobProcessor(): Promise<void> {
    if (commandPollTimer) return;
    const missing = kindsWithoutProcessor();
    if (missing.length > 0) {
        throw new Error(`background-job kinds declared without a processor: ${missing.join(', ')} (srv/submission/job-kinds.ts vs the registrations)`);
    }
    // One poll also runs the settle, reconcile and chain-outcome passes.
    await pollPersistedCommands();
    commandPollTimer = setInterval(() => void pollPersistedCommands().catch(err => {
        cds.log('nightgate').warn(`Background-job poll failed: ${errorMessage(err)}`);
    }), 2000);
    commandPollTimer.unref?.();
}

export function stopBackgroundJobProcessor(): void {
    if (commandPollTimer) clearInterval(commandPollTimer);
    commandPollTimer = undefined;
}

const RECLAIM_COLUMNS = ['ID', 'kind', 'attempt', 'leaseOwner', 'heartbeatAt', 'startedAt'] as const;

/** Re-queues `running` jobs without a recent heartbeat. A heartbeat that arrives meanwhile keeps the job.
 *  A job that may already have submitted is left to reconciliation, because a second run could pay a second fee. */
export async function reclaimExpiredLeases(existingDb?: TxCapableDb): Promise<number> {
    const db = existingDb ?? await cds.connect.to('db');
    const ttlMs = configMs('NIGHTGATE_JOB_LEASE_TTL_MS');
    const cutoff = new Date(Date.now() - ttlMs).toISOString();
    const silent = await db.run(
        SELECT.from(BackgroundJobs).columns(...RECLAIM_COLUMNS).where({ status: 'running', heartbeatAt: { '<': cutoff } }).limit(SCAN_PAGE_SIZE)
    ) ?? [];
    const neverBeat = await db.run(
        SELECT.from(BackgroundJobs).columns(...RECLAIM_COLUMNS).where({ status: 'running', heartbeatAt: null, startedAt: { '<': cutoff } }).limit(SCAN_PAGE_SIZE)
    ) ?? [];
    let reclaimed = 0;
    for (const row of [...silent, ...neverBeat]) {
        const guard = { ID: row.ID, status: 'running', leaseOwner: row.leaseOwner, heartbeatAt: row.heartbeatAt };
        const attempt = row.attempt + 1;
        const overLimit = attempt > MAX_REQUEUES + 1;
        const ended = overLimit ? `its lease expired ${attempt - 1} times` : null;
        const parks = overLimit && await workflowWithCompletedStep(row);
        const since = `no heartbeat from ${row.leaseOwner ?? 'unknown owner'} for more than ${ttlMs} ms`;
        const released = { leaseOwner: null, heartbeatAt: null };
        const patch: Record<string, unknown> = ended === null
            ? { status: 'pending', attempt, startedAt: null, ...released }
            : parks
                ? { status: 'reconciliation_required', errorCode: 'CHILD_RECONCILIATION_REQUIRED', errorMessage: `${since}; ${ended}. ${WORKFLOW_FINISHES_FROM_STEPS}`, ...released }
                : { status: 'failed', errorCode: 'LEASE_EXPIRED', errorMessage: `${since}; ${ended}`.slice(0, 4000), finishedAt: new Date().toISOString(), ...released };
        const affected = await withLockContentionRetry(`reclaimLease(${row.ID})`, () => db.run(
            UPDATE.entity(BackgroundJobs).set(patch).where(guard)
        ));
        if (affectedRows(affected) !== 1) continue;
        reclaimed++;
        const outcome = ended === null ? `re-queued as attempt ${attempt}` : parks ? `parked until its steps are settled, ${ended}` : `failed LEASE_EXPIRED, ${ended}`;
        (ended === null ? cds.log('nightgate').warn : cds.log('nightgate').error).call(cds.log('nightgate'),
            `lease of ${row.kind} job ${row.ID} held by ${row.leaseOwner ?? 'unknown'} expired (no heartbeat since ${row.heartbeatAt ?? row.startedAt}): ${outcome}`);
    }
    return reclaimed + await settleSilentJobsPastRunning(db, cutoff, ttlMs);
}

/** Ends jobs past `running` whose owner went silent. They never run again: without an announced hash nothing was sent, with one the reconciler settles the job from the indexer. */
async function settleSilentJobsPastRunning(db: TxCapableDb, cutoff: string, ttlMs: number): Promise<number> {
    const silent = await db.run(
        SELECT.from(BackgroundJobs).columns('ID', 'kind', 'status', 'txId', 'submissionId', 'leaseOwner', 'heartbeatAt')
            .where({ status: { in: ['external_execution', 'submitted'] }, heartbeatAt: { '<': cutoff } }).limit(SCAN_PAGE_SIZE)
    ) ?? [];
    let settled = 0;
    for (const row of silent) {
        const guard = { ID: row.ID, status: row.status, leaseOwner: row.leaseOwner, heartbeatAt: row.heartbeatAt };
        const since = `no heartbeat from ${row.leaseOwner ?? 'unknown owner'} for more than ${ttlMs} ms`;
        const released = { leaseOwner: null, heartbeatAt: null };
        const patch: Record<string, unknown> = row.txId
            ? { status: 'reconciliation_required', errorCode: 'LEASE_EXPIRED', errorMessage: `${since} after announcing ${row.txId}; the reconciler settles the job from the indexer`, ...released }
            : { status: 'failed', errorCode: 'LEASE_EXPIRED', errorMessage: `${since} before a transaction was announced; nothing of it is on chain`, finishedAt: new Date().toISOString(), ...released };
        const affected = await withLockContentionRetry(`settleSilentJob(${row.ID})`, () => runInOneTransaction(db, async (tx) => {
            const changed = affectedRows(await tx.run(UPDATE.entity(BackgroundJobs).set(patch).where(guard)));
            if (changed === 1 && !row.txId && row.submissionId) await closeUnannouncedAttempts(tx, [row.submissionId], 'LEASE_EXPIRED');
            return changed;
        }));
        if (affected !== 1) continue;
        settled++;
        cds.log('nightgate').error(`${row.kind} job ${row.ID} went silent in ${row.status} (${since}): ${row.txId ? 'parked for reconciliation' : 'failed LEASE_EXPIRED'}`);
    }
    return settled;
}

/** The kinds with a processor, by the limit they share and by command version. */
function startableKinds(): Map<Semaphore, Map<number, string[]>> {
    const byLimit = new Map<Semaphore, Map<number, string[]>>();
    for (const { kind, version } of registeredProcessors()) {
        const semaphore = getSemaphore(kind);
        const byVersion = byLimit.get(semaphore) ?? new Map<number, string[]>();
        byLimit.set(semaphore, byVersion);
        byVersion.set(version, [...(byVersion.get(version) ?? []), kind]);
    }
    return byLimit;
}

async function pollPersistedCommands(): Promise<void> {
    if (commandPollActive) return;
    commandPollActive = true;
    try {
        const db = await cds.connect.to('db');
        await reclaimExpiredLeases(db);
        // One read per limit with free slots. A single window over all pending jobs fills up with jobs that cannot start now and hides the rest.
        for (const [semaphore, kindsByVersion] of startableKinds()) {
            let free = semaphore.available();
            if (free <= 0) continue;
            const starting = [...dispatching].flatMap(([id, limit]) => (limit === semaphore ? [id] : []));
            for (const [commandVersion, kinds] of kindsByVersion) {
                const where = { status: 'pending', commandVersion, kind: { in: kinds }, ...(starting.length ? { ID: { 'not in': starting } } : {}) };
                const rows = await db.run(SELECT.from(BackgroundJobs).columns('ID', 'kind').where(where).orderBy('createdAt asc').limit(free)) ?? [];
                for (const row of rows) scheduleJob(row.ID, row.kind);
                free -= rows.length;
                if (free <= 0) break;
            }
        }
        await settleRejectedSponsorAttempts(db);
        await reconcileBackgroundJobs(db);
        await refreshSucceededChainOutcomes(db);
        triggerChainConfirmPass();
    } finally {
        commandPollActive = false;
    }
}

export function __pollOnceForTests(): Promise<void> { return pollPersistedCommands(); }

/** Test hook: the jobs handed to a slot and not finished yet. */
export function __dispatchedJobIdsForTests(): string[] { return [...dispatching.keys()]; }

/** Test hook. */
export function __resetSchedulerForTests(): void {
    dispatching.clear();
    stopBackgroundJobProcessor();
    semaphores.clear();
    cachedNetwork = undefined;
    commandPollActive = false;
}
