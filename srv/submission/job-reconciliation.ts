// Settles jobs with an open outcome: after a restart, after a send whose result was lost, and by checking sent transactions against the indexer.
import { REJECTED_ATTEMPT_BOOKKEEPING_PENDING } from './job-execution-context';
import cds from '@sap/cds';
import { BackgroundJobs, PendingSubmissions, type PendingSubmission, type BackgroundJob } from '#cds-models/midnight';
import { parseSubmitIntent, type SubmitIntentCoordinates } from './submit-intent';
import { isChainOutcome, isChainAbsent, type ChainOutcome, type ChainLookup, type TxRef } from './chain-outcome-confirmer';
import { configMs, configNumber } from '../utils/config';
import { carriedSubmitFailure } from '../midnight/wallet-worker-protocol';
import { readReorgGeneration, lockReorgGeneration } from './reorg-generation';
import { affectedRows, type DbRunner, type DbService } from '../utils/db-types';
import { kindsWithTrait, jobKindTraits, runReconciliationFinalizer } from './job-registry';
import { safeStringify } from './job-json';
import { attemptRowOf, childFailedMessage, closeUnannouncedAttempts, ReconciliationEvidence, markReconciliationRequired, MAX_REQUEUES, WORKFLOW_FINISHES_FROM_STEPS, workflowWithCompletedStep } from './job-store';
import { errorMessage } from '../utils/errors';
import { runtimeInstanceId } from '../utils/runtime-topology';
import { afterLockAttempts, runInOneTransaction, withLockContentionRetry } from './db-write-retry';
import { deployRefund, maintenanceRefund } from '../sessions/deploy-refund';

const { SELECT, UPDATE } = cds.ql;

/** Sorts out jobs left by a restart without risking that a transaction is sent twice. */
export async function recoverInterruptedJobs(): Promise<number> {
    const db = await cds.connect.to('db');
    const found = await db.run(
        SELECT.from(BackgroundJobs)
            .columns('ID', 'kind', 'status', 'attempt', 'submissionId', 'txId', 'txHash')
            .where({ status: { in: ['pending', 'running', 'external_execution', 'submitted'] } })
    );
    const stuck = Array.isArray(found) ? found : [];
    if (stuck.length === 0) return 0;
    await withLockContentionRetry('recoverInterruptedJobs', async () => {
        // Must run before the re-queue below. A session-bound job only filled in-process
        // state, which died with the process.
        await db.run(
            UPDATE.entity(BackgroundJobs)
                .set({
                    status: 'failed',
                    errorCode: 'PROCESS_RESTART_SESSION_JOB_DROPPED',
                    errorMessage: 'Dropped on restart: this job only warms in-process session state, and the caller that requested it did not survive the restart. Call the action again if a warm session is still wanted.',
                    finishedAt: new Date().toISOString(),
                    leaseOwner: null,
                    heartbeatAt: null
                })
                .where({ status: { in: ['pending', 'running'] }, kind: { in: kindsWithTrait('sessionBound') } })
        );
        // A `running` job has not sent anything yet, so it can run again. Each restart counts as an attempt:
        // a job that takes the process down every time ends after MAX_REQUEUES.
        const released = { startedAt: null, leaseOwner: null, heartbeatAt: null };
        for (const row of stuck.filter(j => j.status === 'running')) {
            const attempt = row.attempt + 1;
            const interrupted = `Interrupted by a restart ${attempt - 1} times while running`;
            const patch = attempt <= MAX_REQUEUES + 1
                ? { status: 'pending' as const, attempt, errorCode: null, errorMessage: null, ...released }
                : await workflowWithCompletedStep(row)
                    ? { status: 'reconciliation_required' as const, errorCode: 'CHILD_RECONCILIATION_REQUIRED', errorMessage: `${interrupted}. ${WORKFLOW_FINISHES_FROM_STEPS}`, ...released }
                    : { status: 'failed' as const, errorCode: 'LEASE_EXPIRED', errorMessage: `${interrupted}; it is not started again.`, finishedAt: new Date().toISOString(), ...released };
            await db.run(UPDATE.entity(BackgroundJobs).set(patch).where({ ID: row.ID, status: 'running' }));
        }
        // Every send path stores the identifier or the hash before sending. Without either nothing was sent.
        const unannounced = stuck.filter(j => j.status === 'external_execution' && !j.txId && !j.txHash).flatMap(j => (j.submissionId ? [j.submissionId] : []));
        await runInOneTransaction(db, async (tx) => {
            await tx.run(
                UPDATE.entity(BackgroundJobs)
                    .set({
                        status: 'failed',
                        errorCode: 'PROCESS_RESTART_BEFORE_BROADCAST',
                        errorMessage: 'The process restarted before this job announced a transaction for broadcast, or after its last attempt was rejected. Nothing of it is on chain, so the call may be sent again.',
                        finishedAt: new Date().toISOString(),
                        leaseOwner: null, heartbeatAt: null
                    })
                    .where({ status: 'external_execution', txId: null, txHash: null })
            );
            await closeUnannouncedAttempts(tx, unannounced, 'PROCESS_RESTART_BEFORE_BROADCAST');
        });
        await db.run(
            UPDATE.entity(BackgroundJobs)
                .set({
                    status: 'reconciliation_required',
                    errorCode: 'PROCESS_RESTART_RECONCILE',
                    errorMessage: 'Execution was interrupted after an external effect may have occurred. Verify submission/chain state before retrying.',
                    leaseOwner: null,
                    heartbeatAt: null
                })
                .where({ status: { in: ['external_execution', 'submitted'] } })
        );
    });
    return stuck.length;
}

export const SCAN_PAGE_SIZE = 100;

let reconciliationCursor: string | undefined;

let parentPendingCursor: string | undefined;

let parentUnsetCursor: string | undefined;

let confirmerPendingCursor: string | undefined;

let confirmerUnsetCursor: string | undefined;

type ChainOutcomeConfirmer = (ref: TxRef) => Promise<ChainLookup>;

/** What did not apply of a landed transaction, by the indexer's result. */
function notApplied(outcome: ChainOutcome): string {
    return outcome.result === 'PARTIAL_SUCCESS'
        ? 'part of it did not apply (PARTIAL_SUCCESS); chainSegments names the failed parts'
        : `its contract call did not apply (${outcome.result ?? 'FAILURE'})`;
}

/** The block columns the chain's outcome writes on a job and on its attempt row. */
function chainEvidencePatch(outcome: ChainOutcome): Partial<Pick<BackgroundJob & PendingSubmission, 'blockHeight' | 'blockHash' | 'txHash'>> {
    return {
        blockHeight: Number.isInteger(outcome.blockHeight) ? outcome.blockHeight : null,
        blockHash: outcome.blockHash ?? null,
        ...(outcome.txHash ? { txHash: outcome.txHash } : {})
    };
}

/** Closes a job's attempt row on the chain's outcome. A row that is already closed keeps its status. */
function closeAttemptOn(attempt: Record<string, unknown>, outcome: ChainOutcome, now: string) {
    return UPDATE.entity(PendingSubmissions).set({
        status: outcome.status === 'success' ? 'finalized' : 'failed',
        finalizedAt: now,
        ...chainEvidencePatch(outcome),
        ...(outcome.status === 'failure' ? { errorCode: 'CHAIN_EXECUTION_FAILED', errorMessage: notApplied(outcome) } : {})
    }).where({ ...attempt, status: { in: ['pending', 'included'] } });
}

/** One part of a batch transaction, as `BackgroundJobs.chainSegments` stores it. */
export interface ChainSegment { segment: number; calls: string[]; applied: boolean }

const isChainSegment = (v: unknown): v is ChainSegment =>
    typeof v === 'object' && v !== null && 'segment' in v && 'calls' in v && 'applied' in v
    && Number.isInteger(v.segment) && Array.isArray(v.calls) && v.calls.every(c => typeof c === 'string') && typeof v.applied === 'boolean';

/** The stored parts of a job, null when it has none or the text is no list of parts. */
export function storedChainSegments(stored: string | null | undefined): ChainSegment[] | null {
    if (!stored) return null;
    try {
        const parsed: unknown = JSON.parse(stored);
        return Array.isArray(parsed) && parsed.every(isChainSegment) ? parsed : null;
    } catch {
        return null;
    }
}

/** Which calls of a batch applied on chain, from the call names stored per transaction part and the parts the indexer reports as failed.
 *  Null when nothing was stored. */
export function chainSegmentsOf(submitIntentData: string | null | undefined, outcome: ChainOutcome): string | null {
    const segments = parseSubmitIntent(submitIntentData).segments;
    if (!segments?.length) return null;
    const failed = new Set(outcome.failedSegments ?? []);
    // FAILURE means the guaranteed part failed and nothing applied. SUCCESS means everything applied.
    const applied = (segment: number): boolean =>
        outcome.result === 'SUCCESS' || (outcome.result === undefined && outcome.status === 'success')
            ? true
            : outcome.result === 'PARTIAL_SUCCESS' ? !failed.has(segment) : false;
    const stored: ChainSegment[] = segments.map(s => ({ segment: s.segment, calls: s.calls, applied: applied(s.segment) }));
    return JSON.stringify(stored);
}

let chainOutcomeConfirmer: ChainOutcomeConfirmer | null = null;

let confirmerReconcileCursor: string | undefined;

let chainConfirmActive = false;

const CHAIN_CONFIRM_CONCURRENCY = 8;

const CHAIN_CONFIRM_BACKOFF_START_MS = 5000;

const CHAIN_CONFIRM_BACKOFF_ENTRIES = 10_000;

// A failed lookup says nothing about the job, so its pause stays short. The shared budget bounds the load in an outage.
const CHAIN_CONFIRM_ERROR_PAUSE_MAX_MS = 60_000;

// Per job: lookups without an outcome so far and when to ask next. In memory, because only one server instance runs.
const confirmBackoff = new Map<string, { misses: number; failures: number; nextAt: number }>();

function dueForLookup(jobId: string, now: number): boolean {
    return (confirmBackoff.get(jobId)?.nextAt ?? 0) <= now;
}

const doubledPause = (count: number, maxMs: number): number =>
    Math.min(CHAIN_CONFIRM_BACKOFF_START_MS * 2 ** Math.min(count - 1, 30), maxMs, configMs('NIGHTGATE_CHAIN_CONFIRM_BACKOFF_MAX_MS'));

function pauseJob(jobId: string, entry: { misses: number; failures: number; nextAt: number }): void {
    confirmBackoff.delete(jobId);
    confirmBackoff.set(jobId, entry);
    // Drops the entry touched longest ago. A job that left the scan another way keeps no entry forever.
    if (confirmBackoff.size > CHAIN_CONFIRM_BACKOFF_ENTRIES) confirmBackoff.delete(confirmBackoff.keys().next().value!);
}

function noteNoOutcome(jobId: string, now: number): void {
    const misses = (confirmBackoff.get(jobId)?.misses ?? 0) + 1;
    pauseJob(jobId, { misses, failures: 0, nextAt: now + doubledPause(misses, Number.POSITIVE_INFINITY) });
}

function noteLookupFailed(jobId: string, now: number): void {
    const held = confirmBackoff.get(jobId);
    const failures = (held?.failures ?? 0) + 1;
    pauseJob(jobId, { misses: held?.misses ?? 0, failures, nextAt: now + doubledPause(failures, CHAIN_CONFIRM_ERROR_PAUSE_MAX_MS) });
}

// Shared lookup budget over all jobs, refilled per minute. A pass holds at most ten seconds' worth.
const lookupBudget = { tokens: Number.NaN, at: 0 };

function availableLookups(now: number): number {
    const perMinute = configNumber('NIGHTGATE_CHAIN_CONFIRM_LOOKUPS_PER_MINUTE');
    const capacity = Math.max(1, Math.ceil(perMinute / 6));
    const before = Number.isNaN(lookupBudget.tokens) ? capacity : lookupBudget.tokens;
    lookupBudget.tokens = Math.min(capacity, before + (now - lookupBudget.at) * perMinute / 60_000);
    lookupBudget.at = now;
    return Math.floor(lookupBudget.tokens);
}

// Keeps the jobs that are due, up to the budget, and spends the budget on them.
function takeDueJobs(jobs: BackgroundJob[], now: number): BackgroundJob[] {
    const due = jobs.filter(job => dueForLookup(job.ID, now)).slice(0, availableLookups(now));
    lookupBudget.tokens -= due.length;
    return due;
}

/** Error code of a parked job whose sent transaction is neither found on chain nor known to be missing. */
export const BROADCAST_UNCONFIRMED = 'BROADCAST_UNCONFIRMED';

/** Final error code once the indexer is past the transaction's ttl and still does not know it. */
export const BROADCAST_NOT_INCLUDED = 'BROADCAST_NOT_INCLUDED';

/** For a send without a stored ttl, as every wallet job is. The ledger refuses a ttl further ahead than this. */
const LONGEST_BROADCAST_TTL_MS = 60 * 60 * 1000;

// Marks a job never included once the indexer that reported it missing is past its ttl plus a margin. A parked job fails.
// Only that indexer's tip counts. A lagging replica must not turn a landed transaction into a lost one, or the caller would pay twice.
async function finalizeLostBroadcast(
    db: DbService, job: BackgroundJob, tipMs: number | null, generation: number,
    fromStatus: 'reconciliation_required' | 'succeeded' = 'reconciliation_required'
): Promise<number> {
    if (tipMs === null || job.errorCode === REJECTED_ATTEMPT_BOOKKEEPING_PENDING || jobKindTraits(job.kind).workflowParent) return 0;
    const submission: PendingSubmission | null | undefined = await db.run(SELECT.one.from(PendingSubmissions).where(attemptRowOf(job)));
    const coordinates = parseSubmitIntent(submission?.submitIntentData);
    const reservation = coordinates.deployReservation;
    const recorded = coordinates.ttl ? Date.parse(coordinates.ttl) : NaN;
    const submittedAt = Date.parse(String(submission?.submittedAt ?? job.submittedAt ?? ''));
    const ttlMs = Number.isFinite(recorded) ? recorded : Number.isFinite(submittedAt) ? submittedAt + LONGEST_BROADCAST_TTL_MS : NaN;
    if (!Number.isFinite(ttlMs)) return 0;
    const margin = configMs('NIGHTGATE_BROADCAST_EXPIRY_MARGIN_MS');
    if (tipMs <= ttlMs + margin) return 0;
    const now = new Date().toISOString();
    const ttlIso = new Date(ttlMs).toISOString();
    const message = `Transaction ${job.txId ?? job.txHash} was broadcast but never included: the indexer tip (${new Date(tipMs).toISOString()}) is past its validity window (ttl ${ttlIso}${Number.isFinite(recorded) ? '' : ', assumed from the submit time'}) and the indexer does not know it. Nothing of it is on chain; ${fromStatus === 'succeeded' ? 'the job keeps its idempotencyKey, so a new attempt needs a new one' : 'its idempotencyKey is free for a new attempt'}.`;
    const earlier = job.errorCode ? ` Earlier: ${job.errorCode}${job.errorMessage ? `: ${String(job.errorMessage).slice(0, 1000)}` : ''}` : '';
    return withLockContentionRetry(`finalizeLostBroadcast(${job.ID})`, () => db.tx(async (tx) => {
        if (await lockReorgGeneration(tx) !== generation) return 0;
        const errorFields = { chainStatus: 'dropped' as const, errorCode: BROADCAST_NOT_INCLUDED, errorMessage: (message + earlier).slice(0, 4000) };
        const affected = affectedRows(await tx.run(fromStatus === 'succeeded'
            ? UPDATE.entity(BackgroundJobs).set({ ...errorFields, chainFinalizedAt: now })
                .where({ ID: job.ID, status: 'succeeded', chainStatus: job.chainStatus ?? null })
            : UPDATE.entity(BackgroundJobs).set({ ...errorFields, status: 'failed', finishedAt: now })
                .where({ ID: job.ID, status: 'reconciliation_required' })));
        let rowClosed = 0;
        if (affected === 1 && submission?.ID) {
            // An `included` row is closed too: the block that held the transaction is gone.
            rowClosed = affectedRows(await tx.run(UPDATE.entity(PendingSubmissions).set({
                status: 'failed', finalizedAt: now, errorCode: BROADCAST_NOT_INCLUDED,
                errorMessage: `not included before ttl ${ttlIso}`
            }).where({ ID: submission.ID, status: { in: ['pending', 'included'] } })));
        }
        if (rowClosed === 1) await refundReservations(tx, coordinates);
        const parked = fromStatus === 'reconciliation_required' ? `parked as ${job.errorCode ?? 'unknown'}, the job failed with ${BROADCAST_NOT_INCLUDED}. ` : '';
        if (affected === 1) cds.log('nightgate').warn(`${job.kind} job ${job.ID}: ${parked}${message}${rowClosed === 1 && reservation ? ` (refunded ${reservation.count} deploy reservation(s) on grant ${reservation.grantId.slice(0, 8)})` : ''}`);
        return affected;
    }));
}

/** Books the deploys and maintenance updates of an attempt back on its grant. Only the transaction that closes the open row may call it, so it runs once. */
async function refundReservations(tx: DbRunner, coordinates: SubmitIntentCoordinates): Promise<void> {
    const { deployReservation, maintenanceReservation } = coordinates;
    if (deployReservation) await tx.run(deployRefund(deployReservation.grantId, deployReservation.count));
    if (maintenanceReservation) await tx.run(maintenanceRefund(maintenanceReservation.grantId, maintenanceReservation.count));
}

/** What a finalizer gets to rebuild a landed job: the job's coordinates, its attempt row and the indexer's answer. */
export function reconciliationEvidenceOf(
    job: Pick<BackgroundJob, 'submissionId' | 'txId' | 'txHash'>,
    submission: Pick<PendingSubmission, 'ID' | 'contractAddress' | 'finalizedAt' | 'submitIntentData'> | null | undefined,
    outcome: Pick<ChainOutcome, 'blockHeight' | 'txHash'>
): ReconciliationEvidence {
    const coordinates = parseSubmitIntent(submission?.submitIntentData);
    return {
        submissionId: submission?.ID ?? job.submissionId ?? null,
        txId: job.txId ?? null,
        txHash: outcome.txHash ?? job.txHash ?? null,
        contractAddress: coordinates.contractAddress ?? submission?.contractAddress ?? null,
        circuits: coordinates.circuits ?? [],
        finalizedAt: submission?.finalizedAt ?? null,
        blockHeight: outcome.blockHeight,
        coordinates
    };
}

// Finishes a job and its attempt row in one transaction. A `succeeded` job only moves chainStatus forward.
// A job settled after a lost send gets its result from the kind's finalizer, built as in a normal run.
async function finalizeJobFromChain(
    db: DbService, job: BackgroundJob, outcome: ChainOutcome,
    opts: { fromStatus: 'reconciliation_required' | 'in_flight' | 'succeeded'; chainStatusWas?: string | null; generation: number }
): Promise<number> {
    const status = outcome.status;
    const evidence = chainEvidencePatch(outcome);
    const now = new Date().toISOString();
    const submission: PendingSubmission | null | undefined = await db.run(SELECT.one.from(PendingSubmissions).where(attemptRowOf(job)));
    const terminal = opts.fromStatus === 'reconciliation_required' || opts.fromStatus === 'in_flight';
    // The executor did not finish, so its table writes and its result come from the finalizer.
    const runsFinalizer = terminal && status === 'success';
    const reconciliationEvidence = reconciliationEvidenceOf(job, submission, outcome);
    const segments = chainSegmentsOf(submission?.submitIntentData, outcome);
    const jobPatchFor = (finalizedResult: unknown): Partial<BackgroundJob> => ({
        ...(terminal
            ? (status === 'success'
                ? { status: 'succeeded', chainStatus: 'success', chainFinalizedAt: now, errorCode: null, errorMessage: null, finishedAt: now, result: safeStringify(finalizedResult) }
                : { status: 'failed', chainStatus: 'failure', chainFinalizedAt: now, finishedAt: now,
                    errorCode: 'CHAIN_EXECUTION_FAILED', errorMessage: `Transaction ${job.txId ?? job.txHash} is on-chain but ${notApplied(outcome)}` })
            : { chainStatus: status, chainFinalizedAt: now }),
        ...evidence,
        ...(segments ? { chainSegments: segments } : {}),
        ...(opts.fromStatus === 'in_flight' ? { leaseOwner: null, heartbeatAt: null } : {})
    });
    const jobWhere: Record<string, unknown> = opts.fromStatus === 'reconciliation_required'
        ? { ID: job.ID, status: 'reconciliation_required' }
        : opts.fromStatus === 'in_flight'
            ? { ID: job.ID, leaseOwner: runtimeInstanceId(), status: { in: ['running', 'external_execution', 'submitted'] } }
            : { ID: job.ID, status: 'succeeded', chainStatus: opts.chainStatusWas ?? null };
    let deferred: Array<() => Promise<void>> = [];
    const affected = await withLockContentionRetry(`finalizeJobFromChain(${job.ID})`, () => db.tx(async (tx) => {
        deferred = [];
        // A chain rollback since the lookup means the outcome may be from the old fork.
        if (await lockReorgGeneration(tx) !== opts.generation) return 0;
        // The job kind's result writer shares this transaction. If it throws, the job stays parked.
        let finalizedResult: unknown;
        if (runsFinalizer) {
            const fromFinalizer = await runReconciliationFinalizer(job, reconciliationEvidence, tx, work => { deferred.push(work); });
            finalizedResult = { ...fromFinalizer, reconciled: true };
        }
        const changed = affectedRows(await tx.run(UPDATE.entity(BackgroundJobs).set(jobPatchFor(finalizedResult)).where(jobWhere)));
        if (changed === 1 && submission?.ID) {
            await tx.run(closeAttemptOn({ ID: submission.ID }, outcome, now));
        }
        return changed;
    }));
    if (affected === 1) {
        for (const work of deferred) {
            await work().catch(err => cds.log('nightgate').warn(`job ${job.ID}: follow-up after reconciliation failed: ${errorMessage(err)}`));
        }
    }
    return affected;
}

let settleRejectedCursor: string | undefined;

/** Finishes the cleanup for rejected sends whose database writes failed earlier. One transaction per job, safe to repeat. */
export async function settleRejectedSponsorAttempts(existingDb?: DbService): Promise<number> {
    const db = existingDb ?? await cds.connect.to('db');
    const page = await scanBackgroundJobPage(db, {
        status: 'reconciliation_required', errorCode: REJECTED_ATTEMPT_BOOKKEEPING_PENDING
    }, settleRejectedCursor);
    settleRejectedCursor = page.cursor;
    let settled = 0;
    for (const job of page.rows) {
        try {
            const submission: PendingSubmission | null | undefined = job.submissionId
                ? await db.run(SELECT.one.from(PendingSubmissions).where({ ID: job.submissionId }))
                : (job.txId ? await db.run(SELECT.one.from(PendingSubmissions).where({ txId: job.txId, status: 'pending' })) : null);
            const coordinates = parseSubmitIntent(submission?.submitIntentData);
            const reservation = coordinates.deployReservation;
            const now = new Date().toISOString();
            const affected = await withLockContentionRetry(`settleRejectedSponsorAttempt(${job.ID})`, () => db.tx(async (tx) => {
                let rowClosed = 0;
                if (submission?.ID) {
                    rowClosed = affectedRows(await tx.run(
                        UPDATE.entity(PendingSubmissions)
                            .set({ status: 'failed', errorCode: 'REJECTED', errorMessage: 'rejected before inclusion; bookkeeping settled by the reconciler' })
                            .where({ ID: submission.ID, status: 'pending' })
                    ));
                }
                if (rowClosed === 1) await refundReservations(tx, coordinates);
                return affectedRows(await tx.run(
                    UPDATE.entity(BackgroundJobs)
                        .set({
                            status: 'failed', txId: null, txHash: null, chainStatus: null, finishedAt: now,
                            errorCode: 'SPONSOR_ATTEMPT_REJECTED',
                            errorMessage: `The sponsoring attempt was rejected before inclusion (nothing is on chain) and its bookkeeping was settled by the reconciler. ${String(job.errorMessage ?? '').slice(0, 1500)}`
                        })
                        .where({ ID: job.ID, status: 'reconciliation_required', errorCode: REJECTED_ATTEMPT_BOOKKEEPING_PENDING })
                ));
            }));
            if (affected === 1) {
                settled++;
                cds.log('nightgate').info(`settled the rejected sponsoring attempt of job ${job.ID}${reservation ? ` (refunded ${reservation.count} deploy reservation(s) on grant ${reservation.grantId.slice(0, 8)}…)` : ''}`);
            }
        } catch (err) {
            cds.log('nightgate').warn(`could not settle the rejected sponsoring attempt of job ${job.ID} this tick: ${errorMessage(err)}`);
        }
    }
    return settled;
}

export function registerChainOutcomeConfirmer(confirmer: ChainOutcomeConfirmer | null): void {
    chainOutcomeConfirmer = confirmer;
}

// Runs at most once at a time and in the background, so slow indexer lookups do not stall the job poller.
export function triggerChainConfirmPass(): void {
    if (!chainOutcomeConfirmer || chainConfirmActive) return;
    chainConfirmActive = true;
    void confirmChainOutcomesViaIndexer()
        .catch(err => cds.log('nightgate').warn(
            `Chain-outcome confirm pass failed: ${errorMessage(err)}`))
        .finally(() => { chainConfirmActive = false; });
}

/**
 * Reads one page and moves past every row read, including rows that keep failing, then wraps. Cursors live in memory, which is enough because only one server instance runs.
 */
async function scanBackgroundJobPage(
    db: DbRunner,
    where: Record<string, unknown>,
    cursor: string | undefined,
    announced = false
): Promise<{ rows: BackgroundJob[]; cursor: string | undefined }> {
    const select = async (after?: string): Promise<BackgroundJob[]> => {
        const q = SELECT.from(BackgroundJobs).where(after ? { ...where, ID: { '>': after } } : where);
        // A job stored before both values were kept may carry only one of them.
        if (announced) q.and('txId is not null or txHash is not null');
        return db.run(q.orderBy('ID asc').limit(SCAN_PAGE_SIZE)) as Promise<BackgroundJob[]>;
    };

    let rows = await select(cursor);
    if (rows.length === 0 && cursor) rows = await select();
    return {
        rows,
        cursor: rows.length > 0 ? rows[rows.length - 1].ID : undefined
    };
}

/**
 * Re-queues parked workflow jobs once all their child jobs succeeded. The re-run builds the result without sending again. Other jobs settle only through the indexer check.
 */
export async function reconcileBackgroundJobs(existingDb?: DbRunner): Promise<number> {
    const db = existingDb ?? await cds.connect.to('db');
    // Only workflow parents are settled here. Identifier-keyed jobs settle through the chain-outcome pass.
    const page = await scanBackgroundJobPage(
        db, { status: 'reconciliation_required', kind: { in: kindsWithTrait('workflowParent') } }, reconciliationCursor
    );
    reconciliationCursor = page.cursor;
    let resolved = 0;

    for (const job of page.rows) {
        const children = await db.run(SELECT.from(BackgroundJobs).where({ parentJobId: job.ID }));
        // A workflow parked without any step did nothing, so it runs again like one whose steps all succeeded.
        const untouched = children.length === 0 && !job.txId && !job.txHash;
        if (untouched || (children.length > 0 && children.every(child => child.status === 'succeeded'))) {
            const requeued = affectedRows(await withLockContentionRetry(`requeueReconciledParent(${job.ID})`, () => db.run(
                UPDATE.entity(BackgroundJobs).set({
                    status: 'pending', errorCode: null, errorMessage: null,
                    startedAt: null, leaseOwner: null, heartbeatAt: null
                }).where({ ID: job.ID, status: 'reconciliation_required' })
            )));
            resolved += requeued;
            if (requeued === 1) {
                cds.log('nightgate').info(`${job.kind} job ${job.ID}: parked as ${job.errorCode ?? 'unknown'}, ${untouched ? 'it has no step, the workflow runs again' : `its ${children.length} step(s) succeeded, the workflow runs again from them`}`);
            }
            continue;
        }
        // A failed child can never run again under its fixed step key, so the parent fails too.
        const failedChild = children.find(child => child.status === 'failed');
        if (failedChild) {
            const failed = affectedRows(await withLockContentionRetry(`failReconciledParent(${job.ID})`, () => db.run(
                UPDATE.entity(BackgroundJobs).set({
                    status: 'failed', errorCode: 'CHILD_FAILED', finishedAt: new Date().toISOString(),
                    errorMessage: childFailedMessage(failedChild, children)
                }).where({ ID: job.ID, status: 'reconciliation_required' })
            )));
            resolved += failed;
            if (failed === 1) {
                cds.log('nightgate').info(`${job.kind} job ${job.ID}: parked as ${job.errorCode ?? 'unknown'}, step ${failedChild.workflowStep ?? failedChild.ID} failed with ${failedChild.errorCode ?? 'UNKNOWN'}, the job failed with CHILD_FAILED`);
            }
        }
    }
    return resolved;
}

export async function refreshSucceededChainOutcomes(existingDb?: DbRunner): Promise<number> {
    const db = existingDb ?? await cds.connect.to('db');
    let updated = 0;

    const pendingParents = await scanBackgroundJobPage(db, {
        status: 'succeeded', kind: { in: kindsWithTrait('workflowParent') }, chainStatus: 'pending'
    }, parentPendingCursor);
    parentPendingCursor = pendingParents.cursor;
    const unsetParents = await scanBackgroundJobPage(db, {
        status: 'succeeded', kind: { in: kindsWithTrait('workflowParent') }, chainStatus: null
    }, parentUnsetCursor);
    parentUnsetCursor = unsetParents.cursor;
    const parents = [...pendingParents.rows, ...unsetParents.rows];
    for (const parent of parents) {
        const children = await db.run(SELECT.from(BackgroundJobs).where({ parentJobId: parent.ID }));
        if (children.length === 0) continue;
        const aggregate = children.some(child => child.chainStatus === 'failure') ? 'failure'
            : children.every(child => child.chainStatus === 'success') ? 'success'
                : children.some(child => child.chainStatus === 'dropped') && children.every(child => child.chainStatus === 'success' || child.chainStatus === 'dropped') ? 'dropped'
                    : 'pending';
        if (parent.chainStatus === aggregate) continue;
        const affected = await withLockContentionRetry(`refreshParentChainOutcome(${parent.ID})`, () => db.run(
            UPDATE.entity(BackgroundJobs).set({
                chainStatus: aggregate,
                chainFinalizedAt: aggregate === 'pending' ? null : new Date().toISOString()
            }).where({ ID: parent.ID, status: 'succeeded' })
        ));
        updated += affectedRows(affected);
    }
    return updated;
}

/**
 * Looks up each job's transaction in the indexer, moves `chainStatus` forward and settles parked jobs. Stores the block height, which a chain rollback uses to revert.
 */
export async function confirmChainOutcomesViaIndexer(existingDb?: DbService): Promise<number> {
    const confirmer = chainOutcomeConfirmer;
    if (!confirmer) return 0;
    const db = existingDb ?? await cds.connect.to('db');
    const pendingPage = await scanBackgroundJobPage(db, {
        status: 'succeeded', chainStatus: 'pending'
    }, confirmerPendingCursor, true);
    confirmerPendingCursor = pendingPage.cursor;
    const unsetPage = await scanBackgroundJobPage(db, {
        status: 'succeeded', chainStatus: null
    }, confirmerUnsetCursor, true);
    confirmerUnsetCursor = unsetPage.cursor;
    // Every parked job with a hash is settled here, because only the indexer can prove the outcome.
    const reconcilePage = await scanBackgroundJobPage(db, {
        status: 'reconciliation_required'
    }, confirmerReconcileCursor, true);
    confirmerReconcileCursor = reconcilePage.cursor;
    let updated = 0;
    // Counted for the warning at the end of the pass; the per-job detail stays at debug level.
    let lookupErrors = 0;
    let writeErrors = 0;
    // Rollback counter read before the lookups. Each write compares it again under the row lock.
    let generation = await readReorgGeneration(db);
    for (const job of takeDueJobs(reconcilePage.rows, Date.now())) {
        let outcome: ChainLookup;
        try { outcome = await confirmer(job); } catch (err) {
            lookupErrors++;
            noteLookupFailed(job.ID, Date.now());
            cds.log('nightgate').debug(`Reconciliation lookup for ${job.kind} job ${job.ID} deferred: ${errorMessage(err)}`);
            continue;
        }
        if (!isChainOutcome(outcome)) {
            noteNoOutcome(job.ID, Date.now());
            // Only a clear "not found" counts. A transaction that is found but not yet confirmed may land.
            if (isChainAbsent(outcome)) {
                try { updated += await finalizeLostBroadcast(db, job, outcome.asOfMs, generation); } catch (err) {
                    writeErrors++;
                    cds.log('nightgate').debug(`Lost-broadcast finalization of ${job.kind} job ${job.ID} deferred: ${errorMessage(err)}`);
                }
            }
            continue;
        }
        confirmBackoff.delete(job.ID);
        try {
            const settled = await finalizeJobFromChain(db, job, outcome, { fromStatus: 'reconciliation_required', generation });
            updated += settled;
            if (settled === 1) {
                cds.log('nightgate').info(`${job.kind} job ${job.ID}: parked as ${job.errorCode ?? 'unknown'}, transaction ${job.txId ?? job.txHash} is in block ${outcome.blockHeight}, the job ${outcome.status === 'success' ? 'succeeded' : 'failed with CHAIN_EXECUTION_FAILED'}`);
            }
        } catch (err) {
            writeErrors++;
            cds.log('nightgate').debug(`Crawler-free reconciliation of ${job.kind} job ${job.ID} deferred: ${errorMessage(err)}`);
        }
    }
    const jobs = takeDueJobs([...pendingPage.rows, ...unsetPage.rows]
        .filter(job => !jobKindTraits(job.kind).workflowParent), Date.now());
    generation = await readReorgGeneration(db);
    let staleGeneration = 0;
    await mapWithConcurrency(jobs, CHAIN_CONFIRM_CONCURRENCY, async job => {
        let outcome: ChainLookup;
        try {
            outcome = await confirmer(job);
        } catch {
            lookupErrors++;
            noteLookupFailed(job.ID, Date.now());
            return;
        }
        if (!isChainOutcome(outcome)) {
            noteNoOutcome(job.ID, Date.now());
            if (isChainAbsent(outcome)) {
                try {
                    const n = await finalizeLostBroadcast(db, job, outcome.asOfMs, generation, 'succeeded');
                    updated += n;
                } catch {
                    writeErrors++;
                }
            }
            return;
        }
        const found = outcome;
        confirmBackoff.delete(job.ID);
        // Update only if chainStatus is still the value read. `IN (...)` would never match a NULL.
        try {
            if (jobKindTraits(job.kind).identifierKeyed) {
                // Not `updated += await f()`. That reads `updated` before the await
                // and loses parallel increments.
                const n = await finalizeJobFromChain(db, job, outcome, { fromStatus: 'succeeded', chainStatusWas: job.chainStatus ?? null, generation });
                updated += n;
            } else {
                const now = new Date().toISOString();
                const evidence = chainEvidencePatch(outcome);
                const attempt = await db.run(SELECT.one.from(PendingSubmissions).columns('submitIntentData')
                    .where(attemptRowOf(job)));
                const segments = chainSegmentsOf(attempt?.submitIntentData, outcome);
                // One transaction, because a finished job leaves the scan and its attempt row must not stay behind.
                const n: number = await withLockContentionRetry(`confirmChainOutcome(${job.ID})`, () => db.tx(async (tx): Promise<number> => {
                    // A chain rollback since the lookup means the outcome may be from the old fork.
                    if (await lockReorgGeneration(tx) !== generation) { staleGeneration++; return 0; }
                    const affected = affectedRows(await tx.run(
                        UPDATE.entity(BackgroundJobs).set({
                            chainStatus: found.status,
                            chainFinalizedAt: now,
                            ...evidence,
                            ...(segments ? { chainSegments: segments } : {})
                        }).where({ ID: job.ID, status: 'succeeded', chainStatus: job.chainStatus ?? null })
                    ));
                    if (affected === 1) {
                        await tx.run(closeAttemptOn(attemptRowOf(job), found, now));
                    }
                    return affected;
                }));
                updated += n;
            }
        } catch {
            writeErrors++;
        }
    });
    if (staleGeneration > 0) {
        cds.log('nightgate').info(`Crawler-free chain confirm: ${staleGeneration} outcome(s) read before a reorg rollback were not recorded; next tick looks again`);
    }
    if (lookupErrors > 0 || writeErrors > 0) {
        cds.log('nightgate').warn(
            `Crawler-free chain confirm: ${lookupErrors} lookup and ${writeErrors} write error(s) over ${jobs.length + reconcilePage.rows.length} job(s) this pass`
        );
    }
    return updated;
}

/**
 * Runs at most `limit` items at once and resolves when all finished. Errors are swallowed per item, so the caller's run-once guard covers the whole pass.
 */
async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            try { await fn(items[next++]); } catch { /* per-item backstop; fn owns its errors */ }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Fails the job right away when the worker saw the transaction in a block without the call applied. */
export async function markChainFailureAfterBroadcast(jobId: string, current: BackgroundJob, err: unknown): Promise<void> {
    // The worker's check ignores chain rollbacks. So ask the indexer again with the rollback
    // counter read first, or park the job for the next pass.
    const db = await cds.connect.to('db');
    const carried = carriedSubmitFailure(err)?.blockHeight;
    const generation = await readReorgGeneration(db);
    let outcome: ChainLookup;
    try { outcome = chainOutcomeConfirmer ? await chainOutcomeConfirmer(current) : null; } catch { outcome = null; }
    if (!isChainOutcome(outcome)) {
        await markReconciliationRequired(jobId, {
            code: 'CHAIN_EXECUTION_FAILED_UNCONFIRMED',
            message: `Transaction ${current.txId ?? current.txHash} is on-chain and its contract call did not apply` +
                (Number.isInteger(carried) ? ` (worker saw block ${carried})` : '') +
                `; the indexer confirmer finalizes it with generation-checked coordinates`
        });
        return;
    }
    try {
        const affected = await finalizeJobFromChain(db, current, outcome, { fromStatus: 'in_flight', generation });
        if (affected !== 1) {
            await markReconciliationRequired(jobId, { code: 'CHAIN_EXECUTION_FAILED_UNCONFIRMED', message: `Transaction ${current.txId ?? current.txHash}: terminal chain-failure write refused (lease or reorg generation changed); the reconciliation pass finalizes it` });
            return;
        }
    } catch (writeErr) {
        cds.log('nightgate').error(
            `markChainFailureAfterBroadcast(${jobId}): could not persist the terminal status${afterLockAttempts(writeErr)}; ` +
            `the job row keeps its status until the lease reclaimer or a restart settles it (identifier ${current.txId ?? current.txHash}).`,
            writeErr
        );
    }
}

/** Test hook. Resets scan cursors and the confirmer. */
export function __resetReconciliationForTests(): void {
    confirmerReconcileCursor = undefined;
    reconciliationCursor = undefined;
    parentPendingCursor = undefined;
    parentUnsetCursor = undefined;
    confirmerPendingCursor = undefined;
    confirmerUnsetCursor = undefined;
    settleRejectedCursor = undefined;
    chainOutcomeConfirmer = null;
    chainConfirmActive = false;
    confirmBackoff.clear();
    lookupBudget.tokens = Number.NaN;
    lookupBudget.at = 0;
}
