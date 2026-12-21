import cds from '@sap/cds';
import { JOB_KINDS, jobKindOp, jobKindsOf } from '../submission/job-kinds';
import { WalletSessions, type WalletSession, type BackgroundJob } from '#cds-models/midnight';
import { getEncryptionKey, decrypt } from '../utils/crypto';
import { walletSessionViewingKeyBinding, walletSessionSeedBinding } from '../utils/envelope-bindings';
import { evictWalletFacade, getOrBuildWalletFacade } from '../submission/wallet-facade-builder';
import { withKeyedLock } from '../utils/keyed-lock';
import { deriveAccountId, deriveStoragePassword, forgetSessionDerivations } from '../submission/wallet-material-factory';
import { forgetSponsorAccounts } from '../submission/sponsor-sync-gate';
import { walletWaitForSyncedState, walletRegisterDustGeneration, walletDeregisterDustGeneration, walletTransferToken } from '../midnight/wallet-worker-client';
import { resolveNightgateRuntimeConfig, getNightgateConfig } from '../utils/nightgate-config';
import { runWithoutAmbientTx } from '../submission/background-jobs';
import { reportExternalExecution, reportBroadcastOn, reportSubmissionRejectedOn } from '../submission/job-execution-context';
import { isPreInclusionReject } from '../submission/sponsor-pool';
import { resolveFeeSponsor, ensureFeeSponsorFacade } from '../submission/fee-sponsor';
import { isSessionExpired } from '../utils/session-expiry';
import { configMs } from '../utils/config';
import type { DbRunner, Row } from '../utils/db-types';
import { SessionNotFoundError, errorMessage, signingKeyMissing, type NightgateError } from '../utils/errors';
import { receiverKind } from '../utils/midnight-address';
import type { BackgroundJobReconciliationFinalizer } from '../submission/job-registry';

const { SELECT } = cds.ql;
const log = cds.log('nightgate:sessions');

// Hard upper limit for the prewarm wait. Normally the wait ends earlier when sync stops making progress.
const PREWARM_SYNC_TIMEOUT_MS = configMs('NIGHTGATE_PREWARM_SYNC_TIMEOUT_MS');

const PREWARM_STALL_MS = configMs('NIGHTGATE_PREWARM_STALL_MS');

/** The command a wallet job stores. A send without an expiry stores `ttlIso` as null. */
export type WalletCommand =
    | { op: 'prewarm' }
    | { op: 'registerDust'; dustReceiverAddress?: string }
    | { op: 'deregisterDust'; sponsorSessionId?: string }
    | { op: 'sendToken'; receiverAddress: string; amount: string; ttlIso?: string | null; tokenType?: string };
type SendTokenCommand = Extract<WalletCommand, { op: 'sendToken' }>;

export const WALLET_COMMAND_KINDS: readonly string[] = jobKindsOf('wallet');

const WALLET_OPS: Readonly<Record<WalletCommand['op'], true>> = { prewarm: true, registerDust: true, deregisterDust: true, sendToken: true };

/** True for a stored command with a wallet `op`. A send also needs its receiver and amount as text. */
function isWalletCommand(raw: unknown): raw is WalletCommand {
    if (typeof raw !== 'object' || raw === null || !('op' in raw) || typeof raw.op !== 'string') return false;
    if (!Object.prototype.hasOwnProperty.call(WALLET_OPS, raw.op)) return false;
    if (raw.op !== 'sendToken') return true;
    return 'receiverAddress' in raw && typeof raw.receiverAddress === 'string' && 'amount' in raw && typeof raw.amount === 'string';
}

export async function executeWalletCommand(raw: unknown, job: BackgroundJob, db: DbRunner): Promise<unknown> {
    if (!isWalletCommand(raw)) {
        throw new Error(`Invalid persisted wallet command for job ${job.ID}`);
    }
    const command = raw;
    if (job.commandVersion !== 1 || JOB_KINDS[job.kind]?.executor !== 'wallet' || jobKindOp(job.kind) !== command.op) {
        throw new Error(`Persisted command ${job.kind} v${job.commandVersion} has incompatible operation '${command.op}'`);
    }
    const session = await db.run(
        SELECT.one.from(WalletSessions).where({ sessionId: job.sessionId, isActive: true, userId: job.requestedBy })
    );
    if (!session || !session.encryptedViewingKey || isSessionExpired(job.sessionId, session.expiresAt)) throw new SessionNotFoundError(job.sessionId);
    if (!session.encryptedSeedKey) throw signingKeyMissing();

    const encKey = getEncryptionKey();
    const viewingKey = decrypt(session.encryptedViewingKey, encKey, walletSessionViewingKeyBinding(session.sessionId));
    const seedHex = decrypt(session.encryptedSeedKey, encKey, walletSessionSeedBinding(session.sessionId));
    const accountId = deriveAccountId(viewingKey);
    const syncPass = deriveStoragePassword(viewingKey);
    const { network, nodeUrl, submissionEndpoints } = resolveNightgateRuntimeConfig(getNightgateConfig());
    const facadeConfig = {
        networkId: network,
        indexerHttpUrl: submissionEndpoints.indexerHttpUrl,
        indexerWsUrl: submissionEndpoints.indexerWsUrl,
        proofServerUrl: submissionEndpoints.proofServerUrl,
        relayUrl: nodeUrl,
        syncStatePassphrase: syncPass,
        accountIndex: session.accountIndex ?? 0
    };
    await getOrBuildWalletFacade(accountId, { seedHex, ...facadeConfig });

    if (command.op === 'prewarm') {
        await walletWaitForSyncedState(accountId, PREWARM_SYNC_TIMEOUT_MS, PREWARM_STALL_MS);
        return { ready: true };
    }
    // Store each transaction id on the job before it is sent. If the node rejects it
    // before inclusion, the id is removed again. So the job's txId may be on chain.
    let announced: string | null = null;
    const onSubmitIntent = async ({ txId, txHash }: { txId: string; txHash: string }) => { await reportBroadcastOn(db, { txId, txHash, firstBoundary: false }); announced = txId; };
    const withRejectBookkeeping = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
            return await work();
        } catch (err) {
            const rejected = announced;
            if (rejected && isPreInclusionReject(err)) {
                try {
                    await reportSubmissionRejectedOn(db, { txId: rejected });
                    announced = null;
                } catch (e) {
                    log.warn(`rejected identifier ${rejected.slice(0, 16)} could not be taken off job ${job.ID}; it stays for reconciliation: ${errorMessage(e)}`);
                }
            }
            throw err;
        }
    };
    if (command.op === 'registerDust') {
        await reportExternalExecution({});
        const result = await withRejectBookkeeping(() => walletRegisterDustGeneration({
            sessionId: accountId,
            dustReceiverAddress: command.dustReceiverAddress || undefined
        }, onSubmitIntent));
        return { ...result, txId: result.txId ?? '' };
    }
    if (command.op === 'deregisterDust') {
        const sponsor = command.sponsorSessionId
            ? await resolveFeeSponsor({ db, sponsorSessionId: command.sponsorSessionId, requestingUserId: job.requestedBy, config: getNightgateConfig() })
            : null;
        if (sponsor) await ensureFeeSponsorFacade(sponsor, facadeConfig);
        await reportExternalExecution({});
        const result = await withRejectBookkeeping(() => walletDeregisterDustGeneration({ sessionId: accountId, sponsorSessionId: sponsor?.accountId }, onSubmitIntent));
        return { txId: result.txId ?? '', deregisteredCount: result.deregisteredCount, totalNightUtxos: result.totalNightUtxos, ...(sponsor ? { feeSponsor: sponsor.sponsorSessionId } : {}) };
    }
    await reportExternalExecution({});
    const result = await withRejectBookkeeping(() => walletTransferToken({
        sessionId: accountId, receiverAddress: command.receiverAddress, amount: command.amount, ttlIso: command.ttlIso ?? undefined, tokenType: command.tokenType
    }, onSubmitIntent));
    return sentTokenResult(command, result.txId);
}

/** The result of a landed send. The kind of the address names the ledger it paid from, by the rule the worker sends by. */
function sentTokenResult(command: SendTokenCommand, txId: string | null): Record<string, unknown> {
    return { txId, toLedger: receiverKind(command.receiverAddress), amount: command.amount, receiverAddress: command.receiverAddress };
}

/** The result of a wallet job whose transaction is on chain while its executor did not finish. The counts the wallet takes at the send are lost then. */
export const finalizeWalletJob: BackgroundJobReconciliationFinalizer = async (raw, job, evidence) => {
    if (!isWalletCommand(raw)) throw new Error(`Job ${job.ID} has no wallet command to finalize`);
    if (jobKindOp(job.kind) !== raw.op) throw new Error(`Persisted command operation '${raw.op}' is incompatible with ${job.kind}`);
    switch (raw.op) {
        case 'sendToken': return sentTokenResult(raw, evidence.txId);
        case 'registerDust': return { txId: evidence.txId, txHash: evidence.txHash, changed: true };
        case 'deregisterDust': return { txId: evidence.txId, ...(raw.sponsorSessionId ? { feeSponsor: raw.sponsorSessionId } : {}) };
        case 'prewarm': throw new Error(`Job ${job.ID} sends no transaction, so it has nothing to finalize`);
    }
};

/** A refused session check. With `error` it is answered as that error, else with the status and the text. */
type SessionRefusal = { ok: false; status: number; msg: string; error?: NightgateError };

export function rejectSession(req: Pick<cds.Request, 'reject'>, refusal: SessionRefusal): never {
    return refusal.error ? req.reject(refusal.error) : req.reject(refusal.status, refusal.msg);
}

/** Checks the user's active signing session without decrypting it; others read as 404. Reads outside the request tx, so no connection is held. */
export async function checkSigningSession(
    db: DbRunner,
    sessionId: string,
    /** `undefined` skips the owner check. Use it only for a configured platform fee sponsor. */
    userId: string | undefined,
    /** Use only for a configured platform fee sponsor, which does not expire. */
    ignoreExpiry = false
): Promise<{ ok: true; session: Row<WalletSession, 'sessionId'>; encryptedViewingKey: string } | SessionRefusal> {
    const where: Record<string, unknown> = { sessionId, isActive: true };
    if (userId !== undefined) where.userId = userId;
    const session: Row<WalletSession, 'sessionId'> | null | undefined = await runWithoutAmbientTx(() => db.run(
        SELECT.one.from(WalletSessions).where(where)
    ));
    if (!session) {
        const error = new SessionNotFoundError(sessionId);
        return { ok: false, status: error.status, msg: error.message, error };
    }
    if (!session.encryptedViewingKey) return { ok: false, status: 404, msg: 'Session has no viewing key' };
    if (!session.encryptedSeedKey) {
        const error = signingKeyMissing();
        return { ok: false, status: error.status, msg: error.message, error };
    }
    if (!ignoreExpiry && isSessionExpired(sessionId, session.expiresAt)) {
        return { ok: false, status: 410, msg: 'Session expired' };
    }
    return { ok: true, session, encryptedViewingKey: session.encryptedViewingKey };
}

/** `checkSigningSession`, then the session's accountId. It does not see writes the request has not committed yet. */
export async function loadSigningSessionAccountId(
    db: DbRunner, sessionId: string, userId: string | undefined, ignoreExpiry = false
): Promise<{ ok: true; accountId: string } | SessionRefusal> {
    const checked = await checkSigningSession(db, sessionId, userId, ignoreExpiry);
    if (!checked.ok) return checked;
    let viewingKey: string;
    try {
        viewingKey = decrypt(checked.encryptedViewingKey, getEncryptionKey(), walletSessionViewingKeyBinding(checked.session.sessionId));
    } catch {
        return { ok: false, status: 500, msg: 'Failed to decrypt session keys (ENCRYPTION_KEY mismatch?)' };
    }
    return { ok: true, accountId: deriveAccountId(viewingKey) };
}

/** True if another live session needs this wallet: the same user's, or another user's with a signing key. Deactivate your own rows first. */
async function hasLiveSessionForWallet(
    db: DbRunner,
    viewingKeyHash: string | null | undefined,
    userId: string | null | undefined
): Promise<boolean> {
    if (!viewingKeyHash || !userId) return false;
    // Expiry is checked in code, because platform fee sponsors never expire and SQL cannot tell.
    const rows: WalletSession[] = await runWithoutAmbientTx(() => db.run(
        SELECT.from(WalletSessions)
            .columns('sessionId', 'expiresAt', 'userId', 'encryptedSeedKey')
            .where({ viewingKeyHash, isActive: true })
    ));
    if (!Array.isArray(rows)) return false;
    return rows.some((r: Pick<WalletSession, 'sessionId' | 'expiresAt' | 'userId' | 'encryptedSeedKey'>) => (r.userId === userId || !!r.encryptedSeedKey) && !isSessionExpired(r.sessionId, r.expiresAt));
}

/** The columns of a closed session: inactive, with the time it was closed, without key material. */
export function closedSession(): Pick<WalletSession, 'isActive' | 'disconnectedAt' | 'encryptedViewingKey' | 'encryptedSeedKey'> {
    return { isActive: false, disconnectedAt: new Date().toISOString(), encryptedViewingKey: null, encryptedSeedKey: null };
}

/** Drops what memory keeps for sessions just closed: the values derived from their seeds and their sponsor account. */
export function forgetClosedSessions(sessionIds: readonly string[]): void {
    forgetSessionDerivations(sessionIds);
    forgetSponsorAccounts(sessionIds);
}

/** Drops the session's wallet from memory, also when other sessions use it. Never throws.
 *  It holds the build lock, so a build in progress cannot put the wallet back. `inUse` may keep the wallet. */
export async function evictSessionFacade(
    session: { sessionId: string; encryptedViewingKey?: string | null },
    context: string,
    inUse?: () => Promise<boolean>
): Promise<void> {
    try {
        if (!session.encryptedViewingKey) return;
        const viewingKey = decrypt(session.encryptedViewingKey, getEncryptionKey(), walletSessionViewingKeyBinding(session.sessionId));
        const accountId = deriveAccountId(viewingKey);
        await withKeyedLock(accountId, async () => {
            if (inUse && await inUse()) {
                log.info(`${context}: keeping facade ${accountId.slice(0, 16)} (another active session keeps this wallet)`);
                return;
            }
            log.info(`${context}: evicting facade ${accountId.slice(0, 16)}`);
            await evictWalletFacade(accountId);
        });
    } catch (err) {
        // Best effort: a facade left loaded only costs memory until the worker restarts.
        log.warn(`${context}: facade eviction failed: ${errorMessage(err)}`);
    }
}

/** Drops the wallet from memory unless another session uses it. Never throws. Call after deactivating your own rows, or two parallel disconnects both keep it. */
export function evictFacadeUnlessShared(
    db: DbRunner,
    session: { sessionId: string; encryptedViewingKey?: string | null; viewingKeyHash?: string | null; userId?: string | null },
    context: string
): Promise<void> {
    return evictSessionFacade(session, context, async () => !!session.viewingKeyHash && hasLiveSessionForWallet(db, session.viewingKeyHash, session.userId));
}
