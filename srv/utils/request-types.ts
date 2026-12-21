import type { Request } from '@sap/cds';
import type { AgentGrant } from '#cds-models/midnight';
import type { GrantPolicy } from '../submission/sponsor-policy';

/** The agent grant a request runs under. The agent token check sets it. */
export type RequestAgentGrant = Pick<AgentGrant, 'ID' | 'sessionId' | 'userId' | 'sponsorSessionId'> & GrantPolicy;

// Fields NIGHTGATE's before-handlers set on every CAP request.
declare module '@sap/cds' {
    interface Request {
        agentGrant?: RequestAgentGrant;
        /** Settles once the agent token check has set the user. */
        agentPrincipalReady?: Promise<void>;
        /** CAP passes the error to a `failed` handler, and undefined when a nested transaction failed. */
        on(phase: 'failed', handler: (err: Error | undefined) => void): void;
        on(phase: 'succeeded' | 'failed' | 'done', handler: () => void): void;
    }
}

/** Adds a condition to a READ query. CAP types req.query as the plain CQN union, which has no where(). */
export function narrowRead(req: Request, condition: Record<string, unknown>): void {
    const query = req.query as unknown as { where?: (condition: Record<string, unknown>) => unknown } | undefined;
    if (typeof query?.where === 'function') query.where(condition);
}

/** The caller's user id. Rejects with 401 and returns undefined when the request has none.
 *  Session actions must stop on undefined, so a leaked sessionId alone gives no access. */
export function requireUserId(req: Request): string | undefined {
    const uid = req.user?.id;
    if (!uid) { req.reject?.(401, 'authentication required'); return undefined; }
    return String(uid);
}
