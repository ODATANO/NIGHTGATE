// What a job records once its transaction is on chain: its table rows and its result.
// The executor records them after a normal send and the reconciler after a lost one, so both give the same result.
import cds from '@sap/cds';
import { Documents, DisclosureGrants, type BackgroundJob } from '#cds-models/midnight';
import { recordPlatformMint } from './platform-mints';
import { recordDeployedContracts } from '../sessions/agent-grants';
import { fillSwapOffer, closeSwapOffersByNullifiers } from './swap-offers';
import { errorMessage } from '../utils/errors';
import type { DbRunner } from '../utils/db-types';
import type { ContractCommandV1 } from './actions/common';
import type { SubmissionContext } from './actions/context';
import type { SubmissionStatus } from './TransactionSubmitter';
import type { DeclaredTransfer, SwapTerms, UnshieldedMove } from './submit-intent';

const { UPDATE } = cds.ql;

/** The contract commands that send one transaction of their own. */
export type SendingContractCommand = Extract<ContractCommandV1, {
    op: 'deploy' | 'call' | 'callBatch' | 'anchorDocument' | 'grantDisclosure' | 'revokeDisclosure' | 'registerDocument' | 'retract'
}>;

const SENDING_CONTRACT_OPS: ReadonlySet<string> = new Set<SendingContractCommand['op']>([
    'deploy', 'call', 'callBatch', 'anchorDocument', 'grantDisclosure', 'revokeDisclosure', 'registerDocument', 'retract'
]);

export function isSendingContractCommand(command: ContractCommandV1): command is SendingContractCommand {
    return SENDING_CONTRACT_OPS.has(command.op);
}

/** A contract transaction on chain. `status` is the status of its attempt row. `changedAt` is the time written to its table rows. */
export interface LandedContractTx {
    submissionId: string | null;
    txId: string | null;
    txHash: string | null;
    contractAddress: string;
    status: SubmissionStatus;
    circuits: string[];
    blockHeight: number | null;
    changedAt: string;
}

export interface ContractLanding {
    result: Record<string, unknown>;
    /** The contract whose disclosure grants are read again from its state after the write, or null. */
    reindex: string | null;
}

export function createContractLandings(ctx: Pick<SubmissionContext, 'confirmedDisclosureLevel' | 'heightStamp' | 'notNewerThan'>) {
    const { confirmedDisclosureLevel, heightStamp, notNewerThan } = ctx;

    /** Writes the rows of a landed contract job on `runner` and builds its result. */
    return async function recordContractLanding(
        runner: DbRunner, command: SendingContractCommand, job: Pick<BackgroundJob, 'grantId'>, landed: LandedContractTx
    ): Promise<ContractLanding> {
        const { submissionId, txId, txHash, contractAddress, status, blockHeight, changedAt } = landed;
        const feeSponsor = command.sponsorSessionId ? { feeSponsor: command.sponsorSessionId } : {};
        const only = (result: Record<string, unknown>): ContractLanding => ({ result, reindex: null });
        switch (command.op) {
            case 'deploy':
                return only({ submissionId, txId, txHash, contractAddress, status, ...feeSponsor });
            case 'call': {
                const tokenType = command.mintedTokenType;
                if (tokenType) await recordPlatformMint(runner, [tokenType], { grantId: job.grantId ?? null, sponsorSessionId: command.sponsorSessionId ?? null, txHash });
                return only({ submissionId, txId, txHash, contractAddress, status, ...(tokenType ? { tokenType } : {}), ...feeSponsor });
            }
            case 'callBatch':
                return only({ submissionId, txId, txHash, contractAddress, circuits: landed.circuits, status, ...feeSponsor });
            case 'anchorDocument':
                await runner.run(UPDATE.entity(Documents).set({ anchoredTxHash: txHash, anchoredAt: changedAt, modifiedAt: changedAt }).where({ ID: command.anchorId }));
                return only({ anchorId: command.anchorId, attestationId: command.payloadHash, attesterId: command.attesterId ?? null, txId, txHash, anchoredAt: changedAt, ...feeSponsor });
            case 'grantDisclosure':
                await runner.run(notNewerThan(UPDATE.entity(DisclosureGrants)
                    .set(confirmedDisclosureLevel(command.level, txHash, changedAt, blockHeight))
                    .where({ ID: command.disclosureGrantId }), blockHeight));
                return {
                    result: { disclosureGrantId: command.disclosureGrantId, payloadHash: command.payloadHash, grantee: command.grantee, level: command.level, txId, txHash, ...feeSponsor },
                    reindex: command.contractAddress
                };
            case 'revokeDisclosure':
                await runner.run(notNewerThan(UPDATE.entity(DisclosureGrants)
                    .set({ revokedTxHash: txHash, isActive: false, modifiedAt: changedAt, ...heightStamp(blockHeight) })
                    .where({ contractAddress: command.contractAddress, attesterId: command.attesterId, payloadHash: command.payloadHash, grantee: command.grantee }), blockHeight));
                return {
                    result: { payloadHash: command.payloadHash, grantee: command.grantee, txId, txHash, ...feeSponsor },
                    reindex: command.contractAddress
                };
            case 'registerDocument':
                return only({ documentId: command.documentId, ownerId: command.ownerId, mode: command.mode ?? 0, contractAddress: command.contractAddress, txId, txHash, ...feeSponsor });
            case 'retract': {
                const result = { mode: command.mode, key: command.key, contractAddress: command.contractAddress, txId, txHash, ...feeSponsor };
                if (command.mode !== 0) return only(result);
                // Retracting the attestation also removed its disclosure grants on chain.
                await runner.run(notNewerThan(UPDATE.entity(DisclosureGrants)
                    .set({ isActive: false, revokedTxHash: txHash, modifiedAt: changedAt, ...heightStamp(blockHeight) })
                    .where({ contractAddress: command.contractAddress, attesterId: command.attesterId, payloadHash: command.key, isActive: true }), blockHeight));
                return { result, reindex: command.contractAddress };
            }
        }
    };
}

/** A sponsored transaction on chain, as the worker answered or as its attempt row recorded before the send. */
export interface LandedSponsoredTx {
    txId: string | null;
    txHash: string | null;
    circuits: string[];
    contractAddress: string;
    note?: string;
    deployed?: string[];
    maintained?: string[];
    minted?: string[];
    nullifiers?: string[];
    swap?: SwapTerms;
    transfer?: DeclaredTransfer;
    unshielded?: UnshieldedMove[];
}

export interface SponsoredOrigin {
    grantId: string | null;
    /** As the job stored it. When the platform pool pays, this is the pool's placeholder. */
    sponsorSessionId: string | null;
    offerId: string | null;
}

/** Records the mints and deploys of a landed sponsored transaction. Returns the closing of the offers it spent, which never fails the job. */
export async function recordSponsoredLanding(runner: DbRunner, landed: LandedSponsoredTx, origin: SponsoredOrigin): Promise<(db: DbRunner) => Promise<void>> {
    if (landed.minted?.length) await recordPlatformMint(runner, landed.minted, { grantId: origin.grantId, sponsorSessionId: origin.sponsorSessionId, txHash: landed.txHash });
    if (origin.grantId && landed.deployed?.length) await recordDeployedContracts(runner, origin.grantId, landed.deployed);
    return async (db) => {
        try {
            if (origin.offerId) await fillSwapOffer(db, origin.offerId, landed.txHash);
            if (landed.nullifiers?.length) await closeSwapOffersByNullifiers(db, landed.nullifiers, landed.txHash);
        } catch (e) {
            cds.log('nightgate').warn(`swap offers of ${landed.txHash ?? landed.txId ?? 'the landed swap'} not closed: ${errorMessage(e)}`);
        }
    };
}

/** The result of a sponsor job. `feeSponsor` is the wallet that paid. */
export function sponsoredResult(landed: LandedSponsoredTx, feeSponsor: string): Record<string, unknown> {
    const { txId, txHash, circuits, contractAddress, note, deployed, maintained, minted, swap, transfer, unshielded } = landed;
    return {
        txId, txHash, circuits, contractAddress,
        ...(note ? { note } : {}),
        ...(deployed?.length ? { deployed } : {}),
        ...(maintained?.length ? { maintained } : {}),
        ...(minted?.length ? { minted } : {}),
        ...(swap ? { swap } : {}),
        ...(transfer ? { transfer } : {}),
        ...(unshielded?.length ? { unshielded } : {}),
        feeSponsor
    };
}
