import type { BackgroundJob, PendingSubmission } from '#cds-models/midnight';
import { reconciliationEvidenceOf } from '../../srv/submission/job-reconciliation';
import type { BackgroundJobReconciliationFinalizer } from '../../srv/submission/job-registry';
import type { ReconciliationEvidence } from '../../srv/submission/job-store';
import type { DbRunner } from '../../srv/utils/db-types';

/** Calls a reconciliation finalizer like the reconciler does: `tx` for its writes, deferred work after it returns. */
export async function runFinalizer(
    finalizer: BackgroundJobReconciliationFinalizer, command: unknown, job: BackgroundJob, evidence: ReconciliationEvidence, tx: DbRunner
): Promise<unknown> {
    const later: Array<() => Promise<void>> = [];
    const result = await finalizer(command, job, evidence, tx, (work: () => Promise<void>) => { later.push(work); });
    for (const work of later) await work();
    return result;
}

/** The evidence the reconciler builds from a job's attempt row once the indexer found its transaction. */
export function evidenceFromAttempt(
    job: Pick<BackgroundJob, 'submissionId' | 'txId' | 'txHash'>,
    attempt: Pick<PendingSubmission, 'ID'> & Partial<Pick<PendingSubmission, 'contractAddress' | 'finalizedAt' | 'submitIntentData'>>,
    outcome: { blockHeight: number; txHash?: string }
): ReconciliationEvidence {
    return reconciliationEvidenceOf(job, { contractAddress: null, finalizedAt: null, submitIntentData: null, ...attempt }, outcome);
}

/** Evidence of a transaction the indexer found; `patch` sets what a test cares about. */
export function evidenceOf(patch: Partial<ReconciliationEvidence>): ReconciliationEvidence {
    return { submissionId: null, txId: null, txHash: null, contractAddress: null, circuits: [], finalizedAt: null, blockHeight: 1, coordinates: {}, ...patch };
}
