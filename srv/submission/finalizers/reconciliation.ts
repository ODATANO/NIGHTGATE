// Writes a job's table rows and result once its transaction is proven to be on chain without its executor finishing.
import { isSponsorJobCommand } from '../actions/common';
import { isContractCommand } from '../executors/contract-command';
import { createContractLandings, isSendingContractCommand, recordSponsoredLanding, sponsoredResult } from '../landed-jobs';
import { jobKindOp } from '../job-kinds';
import type { SubmissionContext } from '../actions/context';
import { errorMessage } from '../../utils/errors';
import type { BackgroundJobReconciliationFinalizer } from '../job-registry';

export function createReconciliationFinalizers(ctx: Pick<SubmissionContext, 'db' | 'contractResolver' | 'confirmedDisclosureLevel' | 'heightStamp' | 'notNewerThan' | 'reindexAfterSubmit'>) {

    const { db, contractResolver, reindexAfterSubmit } = ctx;
    const recordContractLanding = createContractLandings(ctx);

    const finalizeSponsoredSubmission: BackgroundJobReconciliationFinalizer = async (raw, job, evidence, tx, afterCommit) => {
        if (!isSponsorJobCommand(raw)) throw new Error(`Job ${job.ID} has no sponsor command to finalize`);
        const { coordinates } = evidence;
        const landed = {
            txId: evidence.txId, txHash: evidence.txHash, circuits: evidence.circuits, contractAddress: evidence.contractAddress ?? '',
            note: coordinates.note, deployed: coordinates.deployed, maintained: coordinates.maintained, minted: coordinates.minted,
            nullifiers: coordinates.nullifiers, swap: coordinates.swap, transfer: coordinates.transfer, unshielded: coordinates.unshielded
        };
        const closeOffers = await recordSponsoredLanding(tx, landed, {
            grantId: raw.grantId ?? null, sponsorSessionId: raw.sponsorSessionId, offerId: raw.swap?.offerId ?? null
        });
        afterCommit(() => closeOffers(db));
        // The attempt row names the wallet that paid. The command may name only the platform pool.
        return sponsoredResult(landed, coordinates.feeSponsor ?? raw.sponsorSessionId);
    };

    const finalizeContract: BackgroundJobReconciliationFinalizer = async (raw, job, evidence, tx, afterCommit) => {
        if (!isContractCommand(raw) || !isSendingContractCommand(raw)) throw new Error(`Job ${job.ID} has no contract command that sends a transaction`);
        if (jobKindOp(job.kind) !== raw.op) throw new Error(`Persisted command operation '${raw.op}' is incompatible with ${job.kind}`);
        const command = raw;
        // No digest check: the transaction is on chain, whatever build the contract name points to now.
        const landing = await recordContractLanding(tx, command, job, {
            submissionId: evidence.submissionId, txId: evidence.txId, txHash: evidence.txHash,
            contractAddress: evidence.contractAddress ?? ('contractAddress' in command ? command.contractAddress : ''),
            status: 'finalized',
            circuits: evidence.circuits.length ? evidence.circuits : command.op === 'callBatch' ? command.calls.map(c => c.circuit) : command.op === 'call' ? [command.circuit] : [],
            blockHeight: evidence.blockHeight,
            changedAt: evidence.finalizedAt ?? new Date().toISOString()
        });
        const { reindex } = landing;
        // The state rebuild reads through its own connection, so it runs after the commit.
        if (reindex) {
            afterCommit(async () => {
                const resolved = await contractResolver(command.contractName, command.artifactDigest, { stateRead: true }).catch(err => {
                    throw new Error(`disclosure reindex of ${reindex.slice(0, 16)} skipped, run reindexDisclosures: ${errorMessage(err)}`);
                });
                await reindexAfterSubmit(reindex, resolved, evidence.blockHeight, job, command.contractName);
            });
        }
        return landing.result;
    };

    return { finalizeSponsoredSubmission, finalizeContract };
}
