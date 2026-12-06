/**
 * SPDX-License-Identifier: Apache-2.0
 */
import cds from '@sap/cds';
import { JOB_KINDS, jobKindOp, jobKindsOf } from '../submission/job-kinds';
import { WalletSessions, type WalletSession, type BackgroundJob } from '#cds-models/midnight';
import { getEncryptionKey, decrypt } from '../utils/crypto';
import { walletSessionViewingKeyBinding, walletSessionSeedBinding } from '../utils/envelope-bindings';
import { evictWalletFacade } from '../submission/wallet-facade-builder';
import { withKeyedLock } from '../utils/keyed-lock';
import { deriveAccountId, deriveStoragePassword } from '../submission/wallet-material-factory';
import { registerNightUtxosForDust, deregisterNightUtxosFromDust } from '../submission/dust-registration';
import { sendToken } from '../submission/token-ops';
import { getOrBuildWalletFacade } from '../submission/wallet-facade-builder';
import { walletWaitForSyncedState } from '../midnight/wallet-worker-client';
import { resolveNightgateRuntimeConfig, getNightgateConfig } from '../utils/nightgate-config';
import { runWithoutAmbientTx } from '../submission/background-jobs';
import { reportExternalExecution, reportBroadcastOn, reportSubmissionRejectedOn } from '../submission/job-execution-context';
import { isPreInclusionReject } from '../submission/sponsor-pool';
import { resolveFeeSponsor, ensureFeeSponsorFacade } from '../submission/fee-sponsor';
import { isSessionExpired } from '../utils/session-expiry';
import { configMs } from '../utils/config';
import type { DbRunner, Row } from '../utils/db-types';
import { SessionNotFoundError, errorMessage, type NightgateError } from '../utils/errors';

const { SELECT } = cds.ql;
const log = cds.log('nightgate:sessions');

// Hard upper limit for the prewarm wait. Normally the wait ends earlier when sync stops making progress.
const PREWARM_SYNC_TIMEOUT_MS = configMs('NIGHTGATE_PREWARM_SYNC_TIMEOUT_MS');

const PREWARM_STALL_MS = configMs('NIGHTGATE_PREWARM_STALL_MS');

type WalletCommand =
    | { op: 'prewarm' }
    | { op: 'registerDust'; dustReceiverAddress?: string }
    | { op: 'deregisterDust'; sponsorSessionId?: string }
    | { op: 'sendToken'; receiverAddress: string; amount: string; ttlIso?: string; tokenType?: string };

export const WALLET_COMMAND_KINDS: readonly string[] = jobKindsOf('wallet');

export async function executeWalletCommand(raw: unknown, job: BackgroundJob, db: DbRunner): Promise<unknown> {
    const command = raw as WalletCommand;
    if (!command || typeof command.op !== 'string' || !job.sessionId || !job.requestedBy) {
        throw new Error(`Invalid persisted wallet command for job ${job.ID}`);
    }
    if (job.commandVersion !== 1 || JOB_KINDS[job.kind]?.executor !== 'wallet' || jobKindOp(job.kind) !== command.op) {
        throw new Error(`Persisted command ${job.kind} v${job.commandVersion} has incompatible operation '${command.op}'`);
    }
    const session = await db.run(
        SELECT.one.from(WalletSessions).where({ sessionId: job.sessionId, isActive: true, userId: job.requestedBy })
    );
    if (!session) throw new SessionNotFoundError(job.sessionId);
    if (isSessionExpired(job.sessionId, session.expiresAt)) throw new Error('Session expired');
    if (!session.encryptedViewingKey || !session.encryptedSeedKey) throw new Error('Session no longer has signing material');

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
                    cds.log('nightgate').warn(`rejected identifier ${rejected.slice(0, 16)} could not be taken off job ${job.ID}; it stays for reconciliation: ${errorMessage(e)}`);
                }
            }
            throw err;
        }
    };
    if (command.op === 'registerDust') {
        await reportExternalExecution({});
        const result = await withRejectBookkeeping(() => registerNightUtxosForDust({
            cacheKey: accountId,
            dustReceiverAddress: command.dustReceiverAddress || undefined,
            onSubmitIntent
        }));
        return { ...result, txId: result.txId ?? '' };
    }
    if (command.op === 'deregisterDust') {
        const sponsor = command.sponsorSessionId
            ? await resolveFeeSponsor({ db, sponsorSessionId: command.sponsorSessionId, requestingUserId: job.requestedBy, config: getNightgateConfig() })
            : null;
        if (sponsor) await ensureFeeSponsorFacade(sponsor, facadeConfig);
        await reportExternalExecution({});
        const result = await withRejectBookkeeping(() => deregisterNightUtxosFromDust({ cacheKey: accountId, sponsorCacheKey: sponsor?.accountId, onSubmitIntent }));
        return { txId: result.txId ?? '', deregisteredCount: result.deregisteredCount, totalNightUtxos: result.totalNightUtxos, ...(sponsor ? { feeSponsor: sponsor.sponsorSessionId } : {}) };
    }
    if (command.op === 'sendToken') {
        await reportExternalExecution({});
        const result = await withRejectBookkeeping(() => sendToken({ cacheKey: accountId, receiverAddress: command.receiverAddress, amount: command.amount, ttlIso: command.ttlIso, tokenType: command.tokenType, onSubmitIntent }));
        return { txId: result.txId, toLedger: result.toLedger, amount: result.amount, receiverAddress: result.receiverAddress };
    }
    throw new Error(`Unsupported wallet command operation: ${(command as { op: unknown }).op}`);
}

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
    if (!session.encryptedSeedKey) return { ok: false, status: 412, msg: 'Session has no signing key. Call connectWalletForSigning first.' };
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

/** Drops the wallet from memory unless another session uses it. Never throws. Call after deactivating your own rows, or two parallel disconnects both keep it. */
export async function evictFacadeUnlessShared(
    db: DbRunner,
    session: { sessionId: string; encryptedViewingKey?: string | null; viewingKeyHash?: string | null; userId?: string | null },
    context: string
): Promise<void> {
    try {
        if (!session.encryptedViewingKey) return;
        const viewingKey = decrypt(session.encryptedViewingKey, getEncryptionKey(), walletSessionViewingKeyBinding(session.sessionId));
        const accountId = deriveAccountId(viewingKey);
        await withKeyedLock(accountId, async () => {
            if (session.viewingKeyHash && await hasLiveSessionForWallet(db, session.viewingKeyHash, session.userId)) {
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
