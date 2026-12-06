// Writes a job's database results once its transaction is proven to be on chain.
// SPDX-License-Identifier: Apache-2.0
import cds from '@sap/cds';
import { assertArtifactGeneration } from '../contract-registry';
import { Documents, DisclosureGrants, PendingSubmissions, type PendingSubmission } from '#cds-models/midnight';
import { parseSubmitIntent } from '../submit-intent';
import { recordDeployedContracts } from '../../sessions/agent-grants';
import { recordPlatformMint } from '../platform-mints';
import { fillSwapOffer, closeSwapOffersByNullifiers } from '../swap-offers';
import { ContractCommandV1, ContractCommandV1WithProvenance } from '../actions/common';
import type { SubmissionContext } from '../actions/context';
import { errorMessage } from '../../utils/errors';
import type { BackgroundJobReconciliationFinalizer } from '../job-registry';
import { attemptRowOf } from '../job-store';

const { UPDATE, SELECT } = cds.ql;

/** Result writers for jobs whose transaction landed but whose send outcome was lost. */
export function createReconciliationFinalizers(ctx: Pick<SubmissionContext, 'db' | 'contractResolver' | 'confirmedDisclosureLevel' | 'heightStamp' | 'notNewerThan' | 'reindexAfterSubmit'>) {

    const { db, contractResolver, confirmedDisclosureLevel, heightStamp, notNewerThan, reindexAfterSubmit } = ctx;

    const finalizeSponsoredSubmission: BackgroundJobReconciliationFinalizer = async (raw, job, evidence, tx, afterCommit) => {
        const command = raw as { grantId?: string; sponsorSessionId?: string };
        const submission: PendingSubmission | null | undefined = await tx.run(SELECT.one.from(PendingSubmissions).where(attemptRowOf(evidence)));
        const coordinates = parseSubmitIntent(submission?.submitIntentData);
        const deployed: string[] = Array.isArray(coordinates.deployed) ? coordinates.deployed.map(String) : [];
        const grantId = coordinates.deployReservation?.grantId ?? command?.grantId;
        if (deployed.length && grantId) await recordDeployedContracts(tx, String(grantId), deployed);
        const minted: string[] = Array.isArray(coordinates.minted) ? coordinates.minted.map(String) : [];
        if (minted.length) await recordPlatformMint(tx, minted, { grantId: grantId ? String(grantId) : null, sponsorSessionId: command?.sponsorSessionId ?? null, txHash: evidence.txHash });
        const nullifiers: string[] = Array.isArray(coordinates.nullifiers) ? coordinates.nullifiers.map(String) : [];
        // The swap is already on chain. A failed write to the offer board must not fail the job.
        afterCommit(async () => {
            try {
                if (coordinates.offerId) await fillSwapOffer(db, String(coordinates.offerId), evidence.txHash);
                if (nullifiers.length) await closeSwapOffersByNullifiers(db, nullifiers, evidence.txHash);
            } catch (e) {
                cds.log('nightgate').warn(`swap offers of ${evidence.txHash} not closed: ${errorMessage(e)}`);
            }
        });
        return {
            reconciled: true, ...evidence, status: 'finalized',
            circuits: Array.isArray(coordinates.circuits) ? coordinates.circuits : [],
            contractAddress: coordinates.contractAddress ?? evidence.contractAddress ?? '',
            ...(coordinates.note ? { note: coordinates.note } : {}),
            ...(deployed.length ? { deployed } : {}),
            ...(coordinates.unshielded?.length ? { unshielded: coordinates.unshielded } : {}),
            ...(coordinates.transfer ? { transfer: coordinates.transfer } : {}),
            feeSponsor: coordinates.feeSponsor ?? command?.sponsorSessionId ?? job.sessionId
        };
    };

    const finalizeFactoryMint: BackgroundJobReconciliationFinalizer = async (raw, job, evidence, tx) => {
        const command = raw as Extract<ContractCommandV1, { op: 'call' }>;
        const tokenType = command?.mintedTokenType;
        if (tokenType) await recordPlatformMint(tx, [tokenType], { grantId: job.grantId ?? null, sponsorSessionId: command.sponsorSessionId ?? null, txHash: evidence.txHash });
        return {
            reconciled: true, txId: evidence.txId, txHash: evidence.txHash, status: 'finalized',
            contractAddress: command?.contractAddress ?? evidence.contractAddress ?? '',
            ...(tokenType ? { tokenType } : {}),
            ...(command?.sponsorSessionId ? { feeSponsor: command.sponsorSessionId } : {})
        };
    };

    const finalizeContractProjection: BackgroundJobReconciliationFinalizer = async (raw, job, evidence, tx, afterCommit) => {
        const command = raw as ContractCommandV1WithProvenance;

        if (typeof command.contractName === 'string') {
            assertArtifactGeneration(
                command.contractName,
                command.artifactDigest,
                `Reconciled '${command.op}' command of job ${job.ID}`);
        }
        const changedAt = evidence.finalizedAt ?? new Date().toISOString();
        const landed = evidence.blockHeight;
        // The state rebuild reads through its own connection, so it runs after the commit.
        const reindexLater = (contractAddress: string) => afterCommit(async () => {
            const resolved = await contractResolver(command.contractName, command.artifactDigest).catch(err => {
                throw new Error(`disclosure reindex of ${contractAddress.slice(0, 16)} skipped, run reindexDisclosures: ${errorMessage(err)}`);
            });
            await reindexAfterSubmit(contractAddress, resolved, landed, job, command.contractName);
        });
        if (command.op === 'anchorDocument') {
            await tx.run(UPDATE.entity(Documents).set({
                anchoredTxHash: evidence.txHash, anchoredAt: changedAt, modifiedAt: changedAt
            }).where({ ID: command.anchorId }));
            return {
                reconciled: true, anchorId: command.anchorId,
                attestationId: command.payloadHash, txId: evidence.txId, txHash: evidence.txHash, anchoredAt: changedAt,
                ...(command.sponsorSessionId ? { feeSponsor: command.sponsorSessionId } : {})
            };
        }
        if (command.op === 'grantDisclosure' || command.op === 'revokeDisclosure') {
            const isGrant = command.op === 'grantDisclosure';
            if (isGrant) {
                await tx.run(notNewerThan(UPDATE.entity(DisclosureGrants)
                    .set(confirmedDisclosureLevel(command.level, evidence.txHash, changedAt, landed))
                    .where({ ID: command.disclosureGrantId }), landed));
            } else {
                await tx.run(notNewerThan(UPDATE.entity(DisclosureGrants).set({
                    revokedTxHash: evidence.txHash, isActive: false, modifiedAt: changedAt, ...heightStamp(landed)
                }).where({
                    contractAddress: command.contractAddress,
                    attesterId: command.attesterId,
                    payloadHash: command.payloadHash,
                    grantee: command.grantee
                }), landed));
            }
            reindexLater(command.contractAddress);
            return {
                reconciled: true,
                ...(isGrant ? { disclosureGrantId: command.disclosureGrantId, level: command.level } : {}),
                payloadHash: command.payloadHash, grantee: command.grantee, txId: evidence.txId, txHash: evidence.txHash
            };
        }
        if (command.op === 'registerDocument') {
            return {
                reconciled: true, documentId: command.documentId, ownerId: command.ownerId, mode: command.mode ?? 0,
                contractAddress: command.contractAddress, txId: evidence.txId, txHash: evidence.txHash,
                ...(command.sponsorSessionId ? { feeSponsor: command.sponsorSessionId } : {})
            };
        }
        if (command.op === 'retract') {
            if (command.mode === 0) {
                // Same database update the executor makes after a normal submit.
                await tx.run(notNewerThan(UPDATE.entity(DisclosureGrants).set({ isActive: false, revokedTxHash: evidence.txHash, modifiedAt: changedAt, ...heightStamp(landed) }).where({ contractAddress: command.contractAddress, attesterId: command.attesterId, payloadHash: command.key, isActive: true }), landed));
                reindexLater(command.contractAddress);
            }
            return {
                reconciled: true, mode: command.mode, key: command.key,
                contractAddress: command.contractAddress, txId: evidence.txId, txHash: evidence.txHash,
                ...(command.sponsorSessionId ? { feeSponsor: command.sponsorSessionId } : {})
            };
        }
        if (command.op === 'callBatch') {
            return {
                reconciled: true,
                submissionId: evidence.submissionId,
                txId: evidence.txId, txHash: evidence.txHash,
                contractAddress: evidence.contractAddress ?? command.contractAddress,
                circuits: command.calls.map(c => c.circuit),
                status: 'finalized',
                ...(command.sponsorSessionId ? { feeSponsor: command.sponsorSessionId } : {})
            };
        }
        throw new Error(`Unsupported projection finalizer operation '${String((raw as { op?: unknown } | null)?.op)}'`);
    };

    return { finalizeSponsoredSubmission, finalizeContractProjection, finalizeFactoryMint };
}
