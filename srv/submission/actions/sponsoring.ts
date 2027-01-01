// Fee sponsoring of caller-built transactions.
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { resolveFeeSponsor } from '../fee-sponsor';
import { getConfiguredFeeSponsorSessions } from '../../utils/session-expiry';
import { getNightgateConfig } from '../../utils/nightgate-config';
import { startJob, type StartJobResult } from '../background-jobs';
import { PLATFORM_POOL_SENTINEL } from '../sponsor-pool';
import { resolveSponsorPolicyForRequest } from '../sponsor-policy';
import { rejectIfMainnetBlocked, runSubmission, takeValueBudget, jobAnswer, type SponsorJobCommand } from './common';
import { NightgateError, isNightgateError, errorMessage } from '../../utils/errors';
import { walletDescribeSwapHalf, walletDescribeTransaction, walletDescribeTransfer } from '../../midnight/wallet-worker-client';
import { transactionBytesOf } from '../../utils/offer-file';
import { expireSwapOffers, isSwapOfferOpen, loadSwapOffer, effectiveSwapOfferStatus } from '../swap-offers';
import { HEX64_RE } from '../../utils/hex-patterns';
import type { SubmissionContext } from './context';
import cds, { type Request } from '@sap/cds';
import { BackgroundJobs } from '#cds-models/midnight';
import { sponsorFinalized, sponsorSwap, sponsorTransfer, sponsorUnbound } from '#cds-models/NightgateService';
import { toBigInt, UINT128_MAX } from '../../utils/numbers';
import { checkRateClass } from '../../utils/rate-classes';

const { SELECT } = cds.ql;

/** True when the worker refused the bytes themselves, not the call. */
function isRefusal(e: unknown): boolean {
    return (isNightgateError(e) && e.code === 'SPONSOR_REFUSED')
        || /not a proven transaction|not a swap half|not a transfer|is empty/.test(errorMessage(e));
}

/**
 * Deserializes the caller's bytes before a job exists, so junk gets a 400 without taking a heavy slot or a budget unit. Returns false after rejecting.
 */
async function rejectUnlessProven(req: Request, describe: () => Promise<unknown>): Promise<boolean> {
    try { await describe(); return true; }
    catch (e) {
        if (isRefusal(e)) { req.reject(400, errorMessage(e)); return false; }
        req.reject(503, `could not check the transaction (${errorMessage(e)})`);
        return false;
    }
}

/** The platform pool pays, or the wallet session a grant is pinned to. Returns undefined when nothing can pay, after rejecting the request. */
function sponsorSessionFor(req: Request): string | undefined {
    const pinned = req.agentGrant?.sponsorSessionId;
    if (pinned && pinned !== PLATFORM_POOL_SENTINEL) return String(pinned);
    if (getConfiguredFeeSponsorSessions(getNightgateConfig()).length === 0) {
        req.reject(503, 'no fee sponsor is configured on this server (NIGHTGATE_FEE_SPONSOR_SESSIONS)');
        return undefined;
    }
    return PLATFORM_POOL_SENTINEL;
}

/** The size and hash of the transaction bytes behind base64 parts. The hash tells two transactions of equal size apart. */
function contentOf(...partsB64: string[]): { bytes: number; contentHash: string } {
    const bytes = Buffer.concat(partsB64.map(b64 => Buffer.from(b64, 'base64')));
    return { bytes: bytes.length, contentHash: bytesToHex(sha256(bytes)) };
}

export function registerSponsoringActions(ctx: Pick<SubmissionContext, 'srv' | 'db'>): void {
    const { srv, db } = ctx;

    const hashed = (...parts: string[]): string => bytesToHex(sha256(Buffer.from(parts.join('\u0000'), 'utf8')));

    /** The key a sponsor job is stored under. Sponsors are shared, so the user is part of it, and for a token its grant. */
    async function scopedKey(caller: string, grantId: string | undefined, sponsor: string, kind: string, key: string): Promise<string> {
        const perUser = hashed(caller, key);
        if (!grantId) return perUser;
        // A job this grant started while its user's grants shared one key keeps that key, so a retry still finds it.
        const earlier = await db.run(SELECT.one.from(BackgroundJobs).columns('ID')
            .where({ sessionId: sponsor, kind, idempotencyKey: perUser, grantId }));
        return earlier ? perUser : hashed('grant', caller, grantId, key);
    }

    // A pinned sponsor is checked only against its database row. Loading its wallet is slow
    // and happens when the job runs. Pool jobs skip this, so one broken pool wallet cannot block requests.
    async function checkPinnedSponsor(req: Request, effectiveSponsor: string): Promise<void> {
        if (effectiveSponsor === PLATFORM_POOL_SENTINEL) return;
        await resolveFeeSponsor({ db, sponsorSessionId: effectiveSponsor, requestingUserId: req.user?.id, config: getNightgateConfig() });
    }

    /** Who starts a sponsor job: the caller, its grant and its scoped idempotency key. */
    async function sponsorJobCaller(req: Request, effectiveSponsor: string, kind: string, idempotencyKey: string | null | undefined) {
        const caller = String(req.user?.id ?? 'anonymous');
        // A deploy stores the new contract address on this grant.
        const grantId = req.agentGrant?.ID ? String(req.agentGrant.ID) : undefined;
        return {
            caller,
            grantId,
            idempotencyKey: idempotencyKey ? await scopedKey(caller, grantId, effectiveSponsor, kind, idempotencyKey) : undefined
        };
    }

    /** What every sponsor job starts from: a checked pinned sponsor and the caller of the job. */
    async function sponsorJobBase(req: Request, effectiveSponsor: string, kind: string, idempotencyKey: string | null | undefined) {
        await checkPinnedSponsor(req, effectiveSponsor);
        return sponsorJobCaller(req, effectiveSponsor, kind, idempotencyKey);
    }

    /** True when the key names a job that did not fail. `startJob` answers such a call with that job and starts none. */
    async function keyNamesJob(sponsor: string, kind: string, scopedIdempotencyKey: string | undefined): Promise<boolean> {
        if (!scopedIdempotencyKey) return false;
        const job = await db.run(SELECT.one.from(BackgroundJobs).columns('status')
            .where({ sessionId: sponsor, kind, idempotencyKey: scopedIdempotencyKey }).orderBy('createdAt desc'));
        return !!job && job.status !== 'failed';
    }

    // A repeated call skipped the checks of a new job. If its earlier job failed meanwhile and
    // released the key, `startJob` began a new one, and the refusal here takes that job back.
    function refuseUncheckedJob(kind: string, repeated: boolean, job: StartJobResult): void {
        if (!repeated || job.deduplicated === true) return;
        throw new NightgateError('JOB_ADMISSION_BUSY', `the earlier ${kind} job under this idempotencyKey failed just now; nothing was submitted, retry in a moment`, { exposeMessage: true });
    }

    srv.on(sponsorFinalized, async (req) => {
        const { finalizedTxB64, idempotencyKey } = req.data;
        if (!finalizedTxB64) return req.reject(400, 'finalizedTxB64 is required');
        // A pool job picks its wallet when it runs, so another wallet can take over if one fails.
        const effectiveSponsor = sponsorSessionFor(req);
        if (!effectiveSponsor) return;
        if (rejectIfMainnetBlocked(req)) return;
        if (!checkRateClass('sponsor', 'sponsor', req)) return;
        if (!await rejectUnlessProven(req, () => walletDescribeTransaction({ txB64: finalizedTxB64 }))) return;

        return runSubmission(req, async () => {
            const { caller, grantId, idempotencyKey: scopedIdempotencyKey } = await sponsorJobBase(req, effectiveSponsor, 'sponsorFinalized', idempotencyKey);
            // The server policy, narrowed by the agent grant. Refuses here, before a job exists.
            resolveSponsorPolicyForRequest(req);
            const job = await startJob({
                kind: 'sponsorFinalized', sessionId: effectiveSponsor, idempotencyKey: scopedIdempotencyKey,
                request: { feeSponsor: effectiveSponsor, caller, ...contentOf(finalizedTxB64) },
                requestedBy: req.user?.id,
                grantId: req.agentGrant?.ID, commandVersion: 1, encryptCommand: true,
                command: { op: 'sponsorFinalized', finalizedTxB64, sponsorSessionId: effectiveSponsor, grantId } satisfies SponsorJobCommand
            });
            // The job belongs to the sponsor session. The caller needs it to poll the job.
            return { ...jobAnswer(job), sessionId: effectiveSponsor };
        });
    });

    srv.on(sponsorUnbound, async (req) => {
        const { unboundTxB64, idempotencyKey } = req.data;
        if (!unboundTxB64) return req.reject(400, 'unboundTxB64 is required');
        const effectiveSponsor = sponsorSessionFor(req);
        if (!effectiveSponsor) return;
        if (rejectIfMainnetBlocked(req)) return;
        if (!checkRateClass('sponsor', 'sponsor', req)) return;
        if (!await rejectUnlessProven(req, () => walletDescribeTransaction({ txB64: unboundTxB64 }))) return;

        return runSubmission(req, async () => {
            const { caller, grantId, idempotencyKey: scopedIdempotencyKey } = await sponsorJobBase(req, effectiveSponsor, 'sponsorUnbound', idempotencyKey);
            resolveSponsorPolicyForRequest(req);
            const job = await startJob({
                kind: 'sponsorUnbound', sessionId: effectiveSponsor, idempotencyKey: scopedIdempotencyKey,
                request: { feeSponsor: effectiveSponsor, caller, ...contentOf(unboundTxB64) },
                requestedBy: req.user?.id,
                grantId: req.agentGrant?.ID, commandVersion: 1, encryptCommand: true,
                command: { op: 'sponsorUnbound', unboundTxB64, sponsorSessionId: effectiveSponsor, grantId } satisfies SponsorJobCommand
            });
            return { ...jobAnswer(job), sessionId: effectiveSponsor };
        });
    });

    srv.on(sponsorTransfer, async (req) => {
        const { transferTxB64, idempotencyKey } = req.data;
        if (!transferTxB64) return req.reject(400, 'transferTxB64 is required');
        const tokenType = String(req.data.tokenType ?? '').trim().toLowerCase();
        if (!HEX64_RE.test(tokenType)) return req.reject(400, 'tokenType must be 64 hex characters (a raw token type)');
        const amount = String(req.data.amount ?? '').trim();
        if (!/^[1-9]\d*$/.test(amount)) return req.reject(400, 'amount must be a positive integer in atoms');
        if (BigInt(amount) > UINT128_MAX) return req.reject(400, 'amount exceeds Uint<128>, the largest amount a token can have');
        let txB64: string;
        try { txB64 = Buffer.from(await transactionBytesOf(transferTxB64)).toString('base64'); }
        catch (e) { return req.reject(400, `transferTxB64: ${errorMessage(e)}`); }
        const effectiveSponsor = sponsorSessionFor(req);
        if (!effectiveSponsor) return;
        if (rejectIfMainnetBlocked(req)) return;
        if (!checkRateClass('sponsor', 'sponsor', req)) return;
        let shape: Awaited<ReturnType<typeof walletDescribeTransfer>> | undefined;
        if (!await rejectUnlessProven(req, async () => { shape = await walletDescribeTransfer({ txB64 }); })) return;
        // An unshielded transfer shows its terms, so the declaration must match them.
        const unshielded = shape?.unshielded;
        if (unshielded && (unshielded.tokenType !== tokenType || unshielded.amount !== amount)) {
            return req.reject(400, `the transfer pays ${unshielded.amount} of token type ${unshielded.tokenType}, declared were ${amount} of ${tokenType}`);
        }
        const { caller, grantId, idempotencyKey: scopedIdempotencyKey } = await sponsorJobCaller(req, effectiveSponsor, 'sponsorTransfer', idempotencyKey);
        // A call that repeats its key is answered with the job it started, which took the budget already.
        const repeated = await keyNamesJob(effectiveSponsor, 'sponsorTransfer', scopedIdempotencyKey);
        if (!repeated && !await takeValueBudget(req, db, tokenType, BigInt(amount))) return;

        return runSubmission(req, async () => {
            await checkPinnedSponsor(req, effectiveSponsor);
            const policy = resolveSponsorPolicyForRequest(req);
            if (policy.allowTransfers !== true) {
                throw new NightgateError('SPONSOR_POLICY_EMPTY', 'transfers are not sponsored here (NIGHTGATE_SPONSOR_ALLOW_TRANSFERS or policy file allowTransfers, and sponsorTransfer in the grant)');
            }
            if (unshielded) {
                if (policy.allowUnshieldedOffers !== true) {
                    throw new NightgateError('SPONSOR_POLICY_EMPTY', 'unshielded transfers are not sponsored here (NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS or policy file allowUnshieldedOffers, and allowUnshieldedOffers on the grant)');
                }
                if (!unshielded.night && !policy.allowedUnshieldedTokenTypes?.includes(tokenType)) {
                    throw new NightgateError('SPONSOR_POLICY_EMPTY', `token type ${tokenType.slice(0, 16)}… is neither NIGHT nor in allowedUnshieldedTokenTypes for this caller`);
                }
            } else if (!policy.allowedTokenTypes?.includes(tokenType)) {
                throw new NightgateError('SPONSOR_POLICY_EMPTY', `token type ${tokenType.slice(0, 16)}… is not in allowedTokenTypes for this caller`);
            }
            const job = await startJob({
                kind: 'sponsorTransfer', sessionId: effectiveSponsor, idempotencyKey: scopedIdempotencyKey,
                request: { feeSponsor: effectiveSponsor, caller, tokenType, amount, ...contentOf(txB64) },
                requestedBy: req.user?.id,
                grantId: req.agentGrant?.ID, commandVersion: 1, encryptCommand: true,
                command: { op: 'sponsorUnbound', transfer: { txB64, tokenType, amount }, sponsorSessionId: effectiveSponsor, grantId } satisfies SponsorJobCommand
            });
            refuseUncheckedJob('sponsorTransfer', repeated, job);
            return { ...jobAnswer(job), sessionId: effectiveSponsor };
        });
    });

    srv.on(sponsorSwap, async (req) => {
        const { makerHalfB64, takerHalfB64, idempotencyKey, offerId } = req.data;
        if (offerId && makerHalfB64) return req.reject(400, 'makerHalfB64 and offerId: one or the other');
        if (!offerId && !makerHalfB64) return req.reject(400, 'makerHalfB64 is required');
        if (!takerHalfB64) return req.reject(400, 'takerHalfB64 is required');
        // Each half may be an offer file or plain base64. The job always stores base64.
        const halves: Record<'makerHalfB64' | 'takerHalfB64', string> = { makerHalfB64: '', takerHalfB64: '' };
        const decoded = async (name: keyof typeof halves, value: string): Promise<boolean> => {
            try { halves[name] = Buffer.from(await transactionBytesOf(value)).toString('base64'); return true; }
            catch (e) { req.reject(400, `${name}: ${errorMessage(e)}`); return false; }
        };
        if (makerHalfB64 && !await decoded('makerHalfB64', makerHalfB64)) return;
        if (!await decoded('takerHalfB64', takerHalfB64)) return;
        const effectiveSponsor = sponsorSessionFor(req);
        if (!effectiveSponsor) return;
        if (rejectIfMainnetBlocked(req)) return;
        if (!checkRateClass('sponsor', 'sponsor', req)) return;
        const { caller, grantId, idempotencyKey: scopedIdempotencyKey } = await sponsorJobCaller(req, effectiveSponsor, 'sponsorSwap', idempotencyKey);
        // A call that repeats its key gets the job it started, also after that job filled the offer. No new take is checked or budgeted.
        const repeated = await keyNamesJob(effectiveSponsor, 'sponsorSwap', scopedIdempotencyKey);
        // The value the caller moves out: what the maker wants, since the caller takes the offer.
        let callerGives: { tokenType: string; amount: string } | undefined;
        if (offerId) {
            if (!repeated) await expireSwapOffers(db);
            const row = await loadSwapOffer(db, offerId);
            if (!row) return req.reject(404, 'swap offer not found');
            if (!repeated && !isSwapOfferOpen(row)) return req.reject(409, `swap offer is ${effectiveSwapOfferStatus(row)}`);
            if (!await decoded('makerHalfB64', row.offer)) return;
            callerGives = { tokenType: row.wantsType, amount: row.wantsAmount };
        }
        if (!repeated) {
            for (const name of offerId ? ['takerHalfB64' as const] : ['makerHalfB64' as const, 'takerHalfB64' as const]) {
                let half: Awaited<ReturnType<typeof walletDescribeSwapHalf>> | undefined;
                if (!await rejectUnlessProven(req, async () => { half = await walletDescribeSwapHalf({ halfB64: halves[name] }); })) return;
                if (name === 'takerHalfB64' && half && !callerGives) callerGives = half.gives;
            }
            if (callerGives && !await takeValueBudget(req, db, callerGives.tokenType, toBigInt(callerGives.amount))) return;
        }

        return runSubmission(req, async () => {
            await checkPinnedSponsor(req, effectiveSponsor);
            const policy = resolveSponsorPolicyForRequest(req);
            if (policy.allowSwaps !== true) {
                throw new NightgateError('SPONSOR_POLICY_EMPTY', 'swaps are not sponsored here (NIGHTGATE_SPONSOR_ALLOW_SWAPS or policy file allowSwaps)');
            }
            if (!policy.allowedTokenTypes?.length) {
                throw new NightgateError('SPONSOR_POLICY_EMPTY', 'a swap needs its token types in allowedTokenTypes, and none is sponsored for this caller');
            }
            const job = await startJob({
                kind: 'sponsorSwap', sessionId: effectiveSponsor, idempotencyKey: scopedIdempotencyKey,
                request: { feeSponsor: effectiveSponsor, caller, ...contentOf(halves.makerHalfB64, halves.takerHalfB64) },
                requestedBy: req.user?.id,
                grantId: req.agentGrant?.ID, commandVersion: 1, encryptCommand: true,
                command: { op: 'sponsorUnbound', swap: { ...halves, ...(offerId ? { offerId } : {}) }, sponsorSessionId: effectiveSponsor, grantId } satisfies SponsorJobCommand
            });
            refuseUncheckedJob('sponsorSwap', repeated, job);
            return { ...jobAnswer(job), sessionId: effectiveSponsor };
        });
    });
}
