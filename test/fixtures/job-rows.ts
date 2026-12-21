import type { BackgroundJob } from '#cds-models/midnight';

/** The columns every stored job has. A test that writes job rows directly starts from these. */
export const JOB_ROW_DEFAULTS = {
    sessionId: 'sess-1', requestedBy: 'alice', commandVersion: 1, command: '{}', commandEncoding: 'json-v1'
} as const satisfies Partial<BackgroundJob>;

/** Job rows for a direct insert, each completed with the columns every stored job has. */
export function jobRows<T extends Partial<BackgroundJob>>(...rows: Array<T | T[]>): Array<Omit<typeof JOB_ROW_DEFAULTS, keyof T> & T> {
    return rows.flat().map(row => ({ ...JOB_ROW_DEFAULTS, ...(row as T) }));
}

/** A complete job as the database returns it, as `startJob` writes it; `patch` sets the columns a test cares about. */
export function jobRow(ID: string, patch: Partial<BackgroundJob> = {}): BackgroundJob {
    const now = new Date().toISOString();
    return {
        ID, kind: 'sendToken', status: 'pending', idempotencyKey: null, request: null, payloadFingerprint: null, ...JOB_ROW_DEFAULTS,
        grantId: null, parentJobId: null, workflowStep: null, result: null, errorCode: null, errorMessage: null,
        startedAt: null, queuedAt: null, externalExecutionAt: null, submittedAt: null, finishedAt: null,
        attempt: 1, maxAttempts: 1, leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null, submissionId: null,
        txId: null, txHash: null, chainStatus: null, chainFinalizedAt: null, blockHeight: null, blockHash: null,
        chainSegments: null, createdAt: now, createdBy: null, modifiedAt: now, modifiedBy: null, ...patch
    };
}
