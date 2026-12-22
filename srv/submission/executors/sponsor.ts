// Job executors that pay the fees of a caller's transaction and submit it.
import cds from '@sap/cds';
import { resolveFeeSponsor, ensureFeeSponsorFacade } from '../fee-sponsor';
import { getConfiguredFeeSponsorSessions } from '../../utils/session-expiry';
import { getNightgateConfig } from '../../utils/nightgate-config';
import { SponsorAttemptBookkeepingPendingError } from '../background-jobs';
import { reportSubmissionRejectedOn, reportBroadcastOn } from '../job-execution-context';
import { PendingSubmissions, type BackgroundJob, type PendingSubmission } from '#cds-models/midnight';
import { walletSponsorFinalizedTx, walletSponsorUnboundTx, type SubmitIntentInfo } from '../../midnight/wallet-worker-client';
import { PLATFORM_POOL_SENTINEL, acquireSponsor, releaseSponsor, benchSponsor, decideSponsorFailure, sponsorCandidatesNonExclusive, touchSponsor } from '../sponsor-pool';
import { reserveDeployBudget, reserveMaintenanceBudget } from '../../sessions/agent-grants';
import { deployRefund, maintenanceRefund } from '../../sessions/deploy-refund';
import { requireOpenSwapOffer } from '../swap-offers';
import { recordSponsoredLanding, sponsoredResult, type LandedSponsoredTx } from '../landed-jobs';
import { sponsorAtSyncGate } from '../sponsor-sync-gate';
import { configMs, configNumber } from '../../utils/config';
import type { DbRunner } from '../../utils/db-types';
import { liveSponsorPolicyForJob, facadeConfigFromEnv, isSponsorJobCommand, type SponsorJobCommand } from '../actions/common';
import type { SponsorPolicy } from '../sponsor-policy';
import type { SubmissionContext } from '../actions/context';
import type { SubmitIntentCoordinates } from '../submit-intent';
import { errorMessage } from '../../utils/errors';
import { runInOneTransaction, withLockContentionRetry } from '../db-write-retry';
import { setTimeout as sleep } from 'node:timers/promises';

const { INSERT, UPDATE } = cds.ql;

/** The transaction landed and only the bookkeeping after it failed. It must not be handled like a failed attempt. */
class LandedBookkeepingError extends Error {
    constructor(cause: unknown) {
        super(`bookkeeping after a landed transaction failed: ${errorMessage(cause)}`, { cause });
        this.name = 'LandedBookkeepingError';
    }
}

export function createSponsorExecutors(ctx: Pick<SubmissionContext, 'db'>) {
    const { db } = ctx;

    /**
     * Tracks the broadcast attempts of one sponsoring job. Each attempt gets its own PendingSubmissions row. A new attempt starts only after the previous row was closed as REJECTED.
     */
    const sponsorAttemptLedger = (db: DbRunner, job: BackgroundJob, command: SponsorJobCommand, feeSponsorSessionId: () => string) => {
        let boundaryCrossed = false;
        let currentSubmissionId: string | null = null;
        let currentTxId: string | null = null;
        // Survives rebuilds. Refunded only when the attempt is known not to be on chain.
        let reservedDeploys = 0;
        let reservedMaintenance = 0;
        /** Closes the announced attempt. Call it only after a failure that proves the transaction is in no block. */
        const rejectAttempt = async (why: string) => {
            if (!currentSubmissionId) return;
            // Closing the row, the refund and removing the transaction from the job are one transaction.
            // If that fails, the job stops rather than rebuilding while the old attempt is open.
            const refund = reservedDeploys > 0 && command?.grantId ? reservedDeploys : 0;
            const maintenanceBack = reservedMaintenance > 0 && command?.grantId ? reservedMaintenance : 0;
            const rowId = currentSubmissionId;
            const rowTxId = currentTxId ?? undefined;
            try {
                await withLockContentionRetry(`rejectSponsorAttempt(${job.ID})`, () => runInOneTransaction(db, async (tx) => {
                    await tx.run(UPDATE.entity(PendingSubmissions).set({ status: 'failed', errorCode: 'REJECTED', errorMessage: why.slice(0, 500) }).where({ ID: rowId }));
                    if (refund > 0) await tx.run(deployRefund(String(command.grantId), refund));
                    if (maintenanceBack > 0) await tx.run(maintenanceRefund(String(command.grantId), maintenanceBack));
                    await reportSubmissionRejectedOn(tx, { submissionId: rowId, txId: rowTxId });
                }));
            } catch (e) {
                cds.log('nightgate').error(`sponsor attempt ${rowId} of job ${job.ID} could not be closed as REJECTED${refund > 0 ? ` (deploy reservation of ${refund} NOT refunded)` : ''}; not retrying: ${errorMessage(e)}`);
                // settleRejectedSponsorAttempts finishes the cleanup later, based on this error.
                // The normal reconciliation cannot, because the transaction never reached a mempool.
                throw new SponsorAttemptBookkeepingPendingError(
                    `sponsoring attempt ${rowId} was rejected before inclusion but its bookkeeping (close, refund, hash) could not be committed: ${errorMessage(e)}. Settled by the reconciler. Original failure: ${why.slice(0, 200)}`,
                    { submissionId: rowId, txId: rowTxId, grantId: refund > 0 ? String(command.grantId) : undefined, refund });
            }
            if (refund > 0) reservedDeploys = 0;
            if (maintenanceBack > 0) reservedMaintenance = 0;
            currentSubmissionId = null; currentTxId = null;
        };
        /** True when the failed attempt announced a transaction and the failure does not prove it is in no block. Such an attempt keeps its open row and is never rebuilt. */
        const mayStillLand = (verdict: { preInclusion: boolean }): boolean => currentSubmissionId !== null && !verdict.preInclusion;
        // Called just before the worker broadcasts. It stores what the worker chose,
        // so the result can be reconstructed from the attempt row after a crash.
        const onSubmitIntent = () => async (intent: SubmitIntentInfo) => {
            const submissionId = cds.utils.uuid();
            const deployed = (intent?.deployed ?? []).map(String).filter(Boolean);
            const grantId = command?.grantId ? String(command.grantId) : null;
            // A deploy reserves the grant's deploy budget before the worker may broadcast.
            // The reservation is written in the same transaction as the attempt row.
            const need = grantId && deployed.length > reservedDeploys ? deployed.length - reservedDeploys : 0;
            // A maintenance update reserves its own budget the same way.
            const maintained = (intent?.maintained ?? []).map(String).filter(Boolean);
            const needMaintenance = grantId && maintained.length > reservedMaintenance ? maintained.length - reservedMaintenance : 0;
            const coordinates = {
                feeSponsor: feeSponsorSessionId(), sponsorAccountId: intent?.sponsorAccountId ?? null,
                circuits: intent?.circuits ?? [], contractAddress: intent?.contractAddress ?? null,
                ...(intent?.note ? { note: intent.note } : {}),
                ...(intent?.ttl ? { ttl: intent.ttl } : {}),
                ...(intent?.segments?.length ? { segments: intent.segments } : {}),
                ...(deployed.length ? { deployed } : {}),
                ...(maintained.length ? { maintained } : {}),
                ...(intent?.minted?.length ? { minted: intent.minted } : {}),
                ...(intent?.nullifiers?.length ? { nullifiers: intent.nullifiers } : {}),
                ...(intent?.unshielded?.length ? { unshielded: intent.unshielded } : {}),
                ...(intent?.transfer ? { transfer: intent.transfer } : {}),
                ...(intent?.swap ? { swap: intent.swap } : {}),
                ...(grantId && deployed.length ? { deployReservation: { grantId, count: deployed.length } } : {}),
                ...(grantId && maintained.length ? { maintenanceReservation: { grantId, count: maintained.length } } : {})
            } satisfies SubmitIntentCoordinates;
            const actionType: PendingSubmission['actionType'] = deployed.length ? 'DEPLOY' : maintained.length ? 'UPDATE' : 'CALL';
            const row = {
                ID: submissionId, txId: intent.txId, txHash: intent.txHash, contractAddress: intent?.contractAddress ?? null, circuit: intent?.circuits?.[0] ?? null,
                actionType, submittedAt: new Date().toISOString(), status: 'pending' as const, sessionId: job.sessionId,
                submitIntentData: JSON.stringify(coordinates)
            };
            // The job's status change is in the same transaction. After a crash the job is
            // either still running with nothing reserved, or submitted with all of it saved.
            let budgetExhausted: Error | null = null;
            // The last moment a retired offer can still stop its take. A refusal here means nothing is sent.
            let offerClosed: Error | null = null;
            await withLockContentionRetry(`sponsorAttempt(${job.ID})`, () => runInOneTransaction(db, async (tx) => {
                if (command.swap?.offerId) {
                    await requireOpenSwapOffer(tx, command.swap.offerId).catch((e: Error) => { offerClosed = e; throw e; });
                }
                await tx.run(INSERT.into(PendingSubmissions).entries(row));
                if (grantId && need > 0) {
                    const ok = await reserveDeployBudget(tx, grantId, need);
                    if (!ok) {
                        budgetExhausted = new Error(`deploy budget of the grant is exhausted or the grant no longer allows deploys (${deployed.length} deploy(s) in this transaction); not broadcasting`);
                        throw budgetExhausted;
                    }
                }
                if (grantId && needMaintenance > 0) {
                    const ok = await reserveMaintenanceBudget(tx, grantId, needMaintenance);
                    if (!ok) {
                        budgetExhausted = new Error('maintenance budget of the grant is exhausted or the grant no longer allows maintenance updates; not broadcasting');
                        throw budgetExhausted;
                    }
                }
                await reportBroadcastOn(tx, { submissionId, txId: intent.txId, txHash: intent.txHash, firstBoundary: !boundaryCrossed });
            })).catch((e) => { throw offerClosed ?? budgetExhausted ?? e; });
            boundaryCrossed = true;
            if (grantId && deployed.length) reservedDeploys = deployed.length;
            if (grantId && maintained.length) reservedMaintenance = maintained.length;
            currentSubmissionId = submissionId; currentTxId = intent.txId;
        };
        const markIncluded = async (out: { contractAddress?: string; circuits?: string[] }) => {
            if (!currentSubmissionId) return;
            try { await db.run(UPDATE.entity(PendingSubmissions).set({ status: 'included', contractAddress: out.contractAddress ?? null, circuit: out.circuits?.[0] ?? null }).where({ ID: currentSubmissionId })); } catch { /* best effort */ }
        };
        return { rejectAttempt, mayStillLand, onSubmitIntent, markIncluded, lastTxId: () => currentTxId };
    };

    /** Sponsor wallets to try, in order. A named sponsor is never swapped for another, since grants pin it. */
    const sponsorCandidates = (command: SponsorJobCommand, fromPool: (pool: string[]) => string[]): string[] => {
        if (command.sponsorSessionId !== PLATFORM_POOL_SENTINEL) return [String(command.sponsorSessionId)];
        const pool = getConfiguredFeeSponsorSessions(getNightgateConfig());
        if (pool.length === 0) throw new Error('platform sponsor pool is empty (NIGHTGATE_FEE_SPONSOR_SESSIONS)');
        return fromPool(pool);
    };

    const sponsorAttempt = async <T extends { contractAddress?: string; circuits?: string[] }>(
        sessionId: string,
        command: SponsorJobCommand,
        job: BackgroundJob,
        facadeCfg: ReturnType<typeof facadeConfigFromEnv>,
        ledger: ReturnType<typeof sponsorAttemptLedger>,
        setActive: (sponsorSessionId: string) => void,
        send: (sponsorAccountId: string, policy: SponsorPolicy) => Promise<T>
    ): Promise<{ sponsorSessionId: string; out: T }> => {
        const sponsor = await resolveFeeSponsor({ db, sponsorSessionId: sessionId, requestingUserId: job.requestedBy, config: getNightgateConfig() });
        await ensureFeeSponsorFacade(sponsor, facadeCfg);
        setActive(sponsor.sponsorSessionId);
        const policy = await liveSponsorPolicyForJob(db, command);
        const out = await send(sponsor.accountId, policy);
        await ledger.markIncluded(out);
        return { sponsorSessionId: sponsor.sponsorSessionId, out };
    };

    const policyArgs = (policy: SponsorPolicy) => ({
        allowedContracts: policy.allowedContracts,
        allowedCircuits: policy.allowedCircuits,
        contractCircuits: policy.contractCircuits,
        allowDeploy: policy.allowDeploy === true,
        ownContracts: policy.ownContracts,
        allowMaintenance: policy.allowMaintenance === true,
        maintainableContracts: policy.maintainableContracts,
        allowedTokenTypes: policy.allowedTokenTypes,
        allowContractMints: policy.allowContractMints === true,
        allowUnshieldedOffers: policy.allowUnshieldedOffers === true,
        allowedUnshieldedTokenTypes: policy.allowedUnshieldedTokenTypes
    });

    // Records what a landed transaction produced and builds the job result.
    // A failed record leaves the attempt as it is, so the job is settled from the chain and the finalizer records it again.
    const recordAfterLanding = async (command: SponsorJobCommand, out: LandedSponsoredTx, feeSponsor: string): Promise<Record<string, unknown>> => {
        let closeOffers: (db: DbRunner) => Promise<void>;
        try {
            closeOffers = await recordSponsoredLanding(db, out, { grantId: command.grantId ?? null, sponsorSessionId: command.sponsorSessionId, offerId: command.swap?.offerId ?? null });
        } catch (e) {
            throw new LandedBookkeepingError(e);
        }
        await closeOffers(db);
        return sponsoredResult(out, feeSponsor);
    };

    // Sponsors a transaction the caller already finalized and bound.
    const executeSponsorFinalized = async (raw: unknown, job: BackgroundJob): Promise<unknown> => {
        if (!isSponsorJobCommand(raw) || raw.op !== 'sponsorFinalized') throw new Error(`Invalid persisted sponsor command for job ${job.ID}`);
        const command = raw;
        let activeSponsorSessionId = String(command.sponsorSessionId ?? job.sessionId);
        const ledger = sponsorAttemptLedger(db, job, command, () => activeSponsorSessionId);
        const facadeCfg = facadeConfigFromEnv();

        let candidates = sponsorCandidates(command, pool => [...pool]);
        cds.log('nightgate').info(`sponsorFinalized job: ${command.finalizedTxB64?.length ?? 0} b64 chars, candidates ${candidates.map(c => c.slice(0, 8)).join('>')}`);

        const waitMs = configMs('NIGHTGATE_SPONSOR_LEASE_WAIT_MS');
        const cooldownMs = configMs('NIGHTGATE_SPONSOR_COOLDOWN_MS');
        const dustRetries = configNumber('NIGHTGATE_SPONSOR_DUST_RETRIES');
        const dustBackoffMs = configMs('NIGHTGATE_SPONSOR_DUST_BACKOFF_MS');
        // One deadline for all waits, so a busy pool makes the job wait instead of failing.
        const deadline = Date.now() + waitMs;
        let lastErr: unknown;
        while (candidates.length > 0) {
            let sessionId: string;
            try {
                sessionId = await acquireSponsor(candidates, Math.max(0, deadline - Date.now()), sponsorAtSyncGate);
            } catch (e) {
                throw lastErr ?? e; // no sponsor became free before the deadline
            }
            let outcome: 'next' | undefined;
            for (let attempt = 0; attempt <= dustRetries && outcome === undefined; attempt++) {
                try {
                    const { sponsorSessionId, out } = await sponsorAttempt(sessionId, command, job, facadeCfg, ledger,
                        id => { activeSponsorSessionId = id; },
                        (accountId, policy) => walletSponsorFinalizedTx({
                            sponsorSessionId: accountId,
                            finalizedTxB64: command.finalizedTxB64,
                            networkId: facadeCfg.networkId,
                            ...policyArgs(policy)
                        }, ledger.onSubmitIntent()));
                    releaseSponsor(sessionId);
                    return await recordAfterLanding(command, out, sponsorSessionId);
                } catch (e) {
                    if (e instanceof LandedBookkeepingError) throw e;
                    lastErr = e;
                    const verdict = decideSponsorFailure(e);
                    // The tx may be on chain. The job runner checks the chain and settles the job.
                    if (verdict.decision === 'ambiguous' || verdict.decision === 'landed-not-applied' || ledger.mayStillLand(verdict)) { releaseSponsor(sessionId); throw e; }
                    try {
                        await ledger.rejectAttempt(errorMessage(e));
                    } catch (closeErr) {
                        releaseSponsor(sessionId);
                        throw closeErr;
                    }
                    if (verdict.decision === 'dust-rebuild') {
                        const budget = verdict.generic ? Math.min(1, dustRetries) : dustRetries;
                        if (attempt < budget) {
                            cds.log('nightgate').warn(`sponsor ${sessionId.slice(0, 8)} hit a dust race, rebuild-retry ${attempt + 1}/${budget} on the same sponsor: ${errorMessage(e).slice(-120)}`);
                            await sleep(dustBackoffMs);
                            continue;
                        }
                        // No rebuilds left. A known dust race may pass with another wallet.
                        // A generic pool rejection points at the caller's transaction.
                        if (verdict.generic) { releaseSponsor(sessionId); throw e; }
                    } else if (verdict.decision === 'fail') {
                        releaseSponsor(sessionId);
                        cds.log('nightgate').warn(`sponsor ${sessionId.slice(0, 8)} failed, not retrying: ${errorMessage(e).slice(0, 200)}`);
                        throw e; // would fail the same way with every sponsor
                    }
                    // Pause this sponsor so the next job skips it too.
                    releaseSponsor(sessionId);
                    benchSponsor(sessionId, cooldownMs);
                    cds.log('nightgate').warn(`sponsor ${sessionId.slice(0, 8)} failed over (${errorMessage(e).slice(0, 120)})`);
                    candidates = candidates.filter(c => c !== sessionId);
                    outcome = 'next';
                }
            }
        }
        throw lastErr ?? new Error('no sponsor candidate available');
    };

    // Sponsors a caller's transaction that is not yet bound.
    // Many jobs can share one wallet, because the worker locks single dust notes.
    // This loop only spreads the load and moves to the next wallet on failure.
    const executeSponsorUnbound = async (raw: unknown, job: BackgroundJob): Promise<unknown> => {
        if (!isSponsorJobCommand(raw) || raw.op !== 'sponsorUnbound') throw new Error(`Invalid persisted sponsor command for job ${job.ID}`);
        const command = raw;
        const facadeCfg = facadeConfigFromEnv();

        // Checked before any proof is computed, and again right before the send.
        if (command.swap?.offerId) await requireOpenSwapOffer(db, command.swap.offerId);
        const candidates = sponsorCandidates(command, pool => sponsorCandidatesNonExclusive(pool, Date.now(), sponsorAtSyncGate));
        const cooldownMs = configMs('NIGHTGATE_SPONSOR_COOLDOWN_MS');
        // A dust race says nothing about the sponsor's health. Wait, then rebuild with
        // the same sponsor once its dust wallet has caught up. Only other retryable
        // failures pause the sponsor and move on.
        const dustRetries = configNumber('NIGHTGATE_SPONSOR_DUST_RETRIES');
        const dustBackoffMs = configMs('NIGHTGATE_SPONSOR_DUST_BACKOFF_MS');
        const size = command.swap
            ? (command.swap.makerHalfB64?.length ?? 0) + (command.swap.takerHalfB64?.length ?? 0)
            : command.transfer ? (command.transfer.txB64?.length ?? 0) : command.unboundTxB64?.length ?? 0;
        cds.log('nightgate').info(`${job.kind} job: ${size} b64 chars, candidates ${candidates.map(c => c.slice(0, 8)).join('>')}`);

        let lastErr: unknown;
        let activeSponsorSessionId = String(command.sponsorSessionId ?? job.sessionId);
        const ledger = sponsorAttemptLedger(db, job, command, () => activeSponsorSessionId);
        const { rejectAttempt, onSubmitIntent } = ledger;
        for (const sessionId of candidates) {
            // Mark the wallet as used before the first await. Otherwise jobs started at
            // the same moment would all pick the same wallet.
            touchSponsor(sessionId);
            for (let attempt = 0; attempt <= dustRetries; attempt++) {
                try {
                    const { sponsorSessionId, out } = await sponsorAttempt(sessionId, command, job, facadeCfg, ledger,
                        id => { activeSponsorSessionId = id; },
                        (accountId, policy) => walletSponsorUnboundTx({
                            sponsorSessionId: accountId,
                            ...(command.swap
                                ? { swap: command.swap, allowSwaps: policy.allowSwaps === true }
                                : command.transfer
                                    ? { transfer: command.transfer, allowTransfers: policy.allowTransfers === true }
                                    : { unboundTxB64: command.unboundTxB64 }),
                            networkId: facadeCfg.networkId,
                            ...policyArgs(policy)
                        }, onSubmitIntent()));
                    return await recordAfterLanding(command, out, sponsorSessionId);
                } catch (e) {
                    if (e instanceof LandedBookkeepingError) throw e;
                    lastErr = e;
                    const verdict = decideSponsorFailure(e);
                    const attemptHash = (ledger.lastTxId() ?? '?').slice(0, 16);
                    if (verdict.decision === 'ambiguous') {
                        // The tx may still land, so a rebuild could pay twice.
                        // The chain confirmer settles the job later.
                        cds.log('nightgate').warn(`unbound sponsor ${sessionId.slice(0, 8)}: ambiguous submit outcome of ${attemptHash}, leaving the job for reconciliation: ${errorMessage(e).slice(0, 120)}`);
                        throw e;
                    }
                    if (verdict.decision === 'landed-not-applied') {
                        // The tx landed but its contract call failed on outdated state.
                        // Only the caller can fix that, so the job fails.
                        cds.log('nightgate').warn(`unbound sponsor ${sessionId.slice(0, 8)}: sponsored call landed but did not apply (caller transcript stale); not retrying: ${errorMessage(e).slice(0, 120)}`);
                        throw e;
                    }
                    if (ledger.mayStillLand(verdict)) {
                        cds.log('nightgate').warn(`unbound sponsor ${sessionId.slice(0, 8)}: ${attemptHash} was announced and the failure does not prove it is in no block, leaving the job for reconciliation: ${errorMessage(e).slice(0, 200)}`);
                        throw e;
                    }
                    await rejectAttempt(errorMessage(e));
                    if (verdict.decision === 'dust-rebuild') {
                        // A generic pool rejection gets one rebuild only, since the caller's tx may be the cause.
                        const budget = verdict.generic ? Math.min(1, dustRetries) : dustRetries;
                        if (attempt < budget) {
                            cds.log('nightgate').warn(`unbound sponsor ${sessionId.slice(0, 8)} hit a dust race with ${attemptHash} (1010/170|171|196 or pool Invalid), rebuild-retry ${attempt + 1}/${budget}: ${errorMessage(e).slice(-120)}`);
                            await sleep(dustBackoffMs);
                            continue; // rebuild the dust payment with the same sponsor
                        }
                        // No rebuilds left. A generic pool rejection points at the caller's tx.
                        if (verdict.generic) throw e;
                        // A known dust race may pass with another wallet. It says nothing about this sponsor's health, so it is not paused.
                        cds.log('nightgate').warn(`unbound sponsor ${sessionId.slice(0, 8)}: dust race after ${budget} rebuilds, moving to the next sponsor: ${errorMessage(e).slice(-120)}`);
                        break;
                    }
                    if (verdict.decision === 'fail') {
                        cds.log('nightgate').warn(`unbound sponsor ${sessionId.slice(0, 8)} failed, not retrying: ${errorMessage(e).slice(0, 200)}`);
                        throw e;
                    }
                    benchSponsor(sessionId, cooldownMs);
                    cds.log('nightgate').warn(`unbound sponsor ${sessionId.slice(0, 8)} failed over (${errorMessage(e).slice(0, 120)})`);
                    break; // fail over to the next candidate
                }
            }
        }
        throw lastErr ?? new Error('no sponsor candidate available');
    };
    return { executeSponsorFinalized, executeSponsorUnbound };
}
