// Runs contract jobs: deploys, circuit calls, batches and the proof steps of workflows.
import cds from '@sap/cds';
import { assertArtifactGeneration, workerRegistration } from '../contract-registry';
import { resolveFeeSponsor, ensureFeeSponsorFacade } from '../fee-sponsor';
import { coerceCircuitArgs } from '../arg-coercion';
import { getNightgateConfig } from '../../utils/nightgate-config';
import { runChildCommand } from '../background-jobs';
import { isJobObject } from '../job-json';
import { jobKindOp } from '../job-kinds';
import { vaultDims } from '../verify-state';
import { expandAllowedMask, computeRecordKey } from '../predicate-state';
import { PredicateAttestations, BackgroundJobs, type BackgroundJob } from '#cds-models/midnight';
import { currentGrantRow, grantJobScopeViolation } from '../../sessions/agent-grants';
import { hexToBytes } from '../../utils/hex';
import type { JobErrorCode } from '../../utils/errors';
import { recordProven, claimValidUntil, MerkleProofBundle, ContractCommandV1, ContractCommandV1WithProvenance, facadeConfigFromEnv, type BatchClaimCommand } from '../actions/common';
import type { SubmissionContext } from '../actions/context';
import type { CallResult } from '../TransactionSubmitter';
import { createContractLandings, type LandedContractTx } from '../landed-jobs';

const { UPDATE, SELECT } = cds.ql;

/** What a workflow reads from a finished child call. */
type ChildCall = Pick<CallResult, 'txHash'>;

function hasContractName(command: unknown): command is { contractName: string; artifactDigest?: string } {
    return typeof command === 'object' && command !== null && 'contractName' in command && typeof command.contractName === 'string';
}

const CONTRACT_OPS: Readonly<Record<ContractCommandV1['op'], true>> = {
    deploy: true, call: true, callBatch: true, fieldPredicateWorkflow: true, fieldEqualityWorkflow: true,
    fieldMembershipWorkflow: true, fieldPredicateBatchWorkflow: true, documentIntegrityWorkflow: true,
    documentDiffWorkflow: true, anchorDocument: true, grantDisclosure: true, revokeDisclosure: true,
    registerDocument: true, retract: true, buildSponsorable: true
};

/** What the proof steps of a vault workflow share. */
type VaultWorkflow = { contractAddress: string; contractName: string; schemaId?: string; sponsorSessionId?: string };

/** The proof call of one claim of a batch. Document A of a comparison is the batch payload. */
async function claimCall(claim: BatchClaimCommand, recordKey: string, batch: { attesterId: string; validUntil?: number }): Promise<{ circuit: string; args: unknown[]; merkleProof?: MerkleProofBundle }> {
    const validUntil = String(claimValidUntil(batch.validUntil));
    if (claim.predicate === 'documentIntegrity' || claim.predicate === 'documentDiff') {
        const recordKeyB = await computeRecordKey(claim.attesterIdB ?? batch.attesterId, claim.payloadHashB);
        const mode = claim.predicate === 'documentIntegrity' ? ['0', String(claim.allowedMask), '1'] : ['1', '0', String(claim.k)];
        return {
            circuit: 'proveDocumentComparison', args: [recordKey, recordKeyB, ...mode, validUntil],
            merkleProof: { docPair: { schema: claim.schema, openingA: claim.openingA, openingB: claim.openingB } }
        };
    }
    if (claim.predicate === 'bytesEquality') {
        return {
            circuit: 'proveFieldEquality', args: [recordKey, claim.fieldKey, claim.expectedDigest, validUntil],
            merkleProof: { fieldSalt: claim.salt, siblings: claim.siblings, dirs: claim.dirs }
        };
    }
    if (claim.predicate === 'setMembership') {
        return {
            circuit: 'proveFieldMembership', args: [recordKey, claim.fieldKey, claim.setRoot, validUntil],
            merkleProof: {
                fieldDigest: claim.valueDigest, fieldSalt: claim.salt, siblings: claim.siblings, dirs: claim.dirs,
                setProof: { siblings: claim.setSiblings, dirs: claim.setDirs }
            }
        };
    }
    return {
        circuit: 'proveFieldPredicate', args: [recordKey, claim.fieldKey, claim.threshold, String(claim.opCode), validUntil],
        merkleProof: { fieldValue: claim.value, fieldSalt: claim.salt, siblings: claim.siblings, dirs: claim.dirs }
    };
}

/** One claim of a batch as its job result names it. A comparison has no field. */
function claimResult(claim: BatchClaimCommand): Record<string, unknown> {
    const { predicateAttestationId, predicate } = claim;
    switch (claim.predicate) {
        case 'bytesEquality': return { predicateAttestationId, fieldKey: claim.fieldKey, claim: { predicate, expectedDigest: claim.expectedDigest } };
        case 'setMembership': return { predicateAttestationId, fieldKey: claim.fieldKey, claim: { predicate, setRoot: claim.setRoot } };
        case 'documentIntegrity': return { predicateAttestationId, claim: { predicate, payloadHashB: claim.payloadHashB, allowedMask: claim.allowedMask } };
        case 'documentDiff': return { predicateAttestationId, claim: { predicate, payloadHashB: claim.payloadHashB, k: claim.k } };
        default: return { predicateAttestationId, fieldKey: claim.fieldKey, claim: { predicate, threshold: claim.threshold, unit: claim.unit ?? null } };
    }
}

/** The step jobs of the vault workflows. They store their circuit args as text. */
const VAULT_STEP_KINDS: ReadonlySet<string> = new Set([
    'fieldAnchorRoot', 'fieldPredicateProof', 'fieldEqualityProof', 'fieldMembershipProof',
    'documentIntegrityProof', 'documentDiffProof', 'fieldPredicateBatchProof'
]);

/** Converts the text args of a vault step to the circuit's types. The comparison takes its mask as one Boolean per slot. */
function vaultStepArgs(circuit: string, args: unknown[], width: number): unknown[] {
    const bytes = (i: number) => hexToBytes(String(args[i]));
    const uint = (i: number) => BigInt(String(args[i]));
    switch (circuit) {
        case 'anchorContentRoot': return [bytes(0), bytes(1), bytes(2)];
        case 'proveFieldPredicate': return [bytes(0), bytes(1), uint(2), uint(3), uint(4)];
        case 'proveFieldEquality':
        case 'proveFieldMembership': return [bytes(0), bytes(1), bytes(2), uint(3)];
        case 'proveDocumentComparison': return [bytes(0), bytes(1), uint(2), expandAllowedMask(Number(args[3]), width), uint(4), uint(5)];
        default: throw new Error(`vault step circuit '${circuit}' has no argument types`);
    }
}

export function isContractCommand(raw: unknown): raw is ContractCommandV1WithProvenance {
    return typeof raw === 'object' && raw !== null && 'op' in raw && typeof raw.op === 'string'
        && Object.prototype.hasOwnProperty.call(CONTRACT_OPS, raw.op);
}

export function createContractCommandExecutor(ctx: Pick<SubmissionContext, 'db' | 'walletFactory' | 'contractResolver' | 'submitterFactory' | 'argTypesLoader' | 'confirmedDisclosureLevel' | 'heightStamp' | 'notNewerThan' | 'clearPendingDisclosureLevel' | 'reindexAfterSubmit' | 'buildSubmitterDeps'>) {
    const { db, walletFactory, contractResolver, submitterFactory, argTypesLoader, clearPendingDisclosureLevel, reindexAfterSubmit, buildSubmitterDeps } = ctx;
    const recordContractLanding = createContractLandings(ctx);

    const executeContractCommand = async (raw: unknown, job: BackgroundJob): Promise<unknown> => {
        if (!isContractCommand(raw) || job.commandVersion !== 1) {
            throw new Error(`Invalid persisted contract command for job ${job.ID}`);
        }
        const command = raw;
        const expectedOp = jobKindOp(job.kind);
        if (expectedOp === undefined || command.op !== expectedOp) {
            throw new Error(`Persisted command operation '${command.op}' is incompatible with ${job.kind}`);
        }

        // A contract name can later point to another build. Refuse to run if the build
        // differs from the one the command was created for, or if no digest was stored.
        if (hasContractName(command)) {
            assertArtifactGeneration(command.contractName, command.artifactDigest, `Persisted '${command.op}' command of job ${job.ID}`);
        }
        // Read the agent grant again when the job runs. Step jobs carry the parent's grant.
        // A grant revoked, expired or narrowed after the job was queued stops it.
        if (job.grantId) {
            const grant = await currentGrantRow(db, String(job.grantId));
            if (!grant) {
                throw Object.assign(new Error(`agent grant ${job.grantId} is revoked or expired; the job was not executed`), { code: 'AGENT_GRANT_REVOKED' satisfies JobErrorCode });
            }
            let parentKind: string | null = null;
            if (job.parentJobId) {
                const parent: BackgroundJob | null | undefined = await db.run(SELECT.one.from(BackgroundJobs).columns('kind').where({ ID: job.parentJobId }));
                parentKind = parent?.kind ?? null;
            }
            const scope = grantJobScopeViolation(grant, { kind: job.kind, parentJobId: job.parentJobId, parentKind }, command);
            if (scope) {
                throw Object.assign(new Error(`agent grant ${job.grantId}: ${scope}; the job was not executed`), { code: 'AGENT_GRANT_SCOPE' satisfies JobErrorCode });
            }
        }
        // Step jobs get the parent's contract digest. If the name changes between steps,
        // the step fails instead of mixing two contract builds in one workflow.
        const parentArtifactDigest = command.artifactDigest;
        const runChild = (args: Parameters<typeof runChildCommand>[0]): Promise<unknown> => runChildCommand({
            ...args,
            command: hasContractName(args.command) && args.command.artifactDigest === undefined
                ? { ...args.command, artifactDigest: parentArtifactDigest }
                : args.command
        });
        const runChildCall = async (args: Parameters<typeof runChildCommand>[0]): Promise<ChildCall> => {
            const result = await runChild(args);
            if (isJobObject(result) && typeof result.txHash === 'string') return { txHash: result.txHash };
            throw new Error(`Workflow step '${args.step}' of job ${job.ID} finished without a transaction hash`);
        };

        /** Anchors a content root in a transaction of its own, before the proof that reads it. */
        const anchorRoot = (wf: VaultWorkflow, step: string, payloadHash: string, contentRoot: string): Promise<unknown> => runChild({
            parent: job, kind: 'fieldAnchorRoot', step, commandVersion: 1,
            request: { circuit: 'anchorContentRoot', payloadHash },
            command: { op: 'call', contractAddress: wf.contractAddress, circuit: 'anchorContentRoot', contractName: wf.contractName, args: [payloadHash, contentRoot, wf.schemaId], sponsorSessionId: wf.sponsorSessionId } satisfies ContractCommandV1
        });
        /** Records the proof's transaction on the claims. It is on chain, so no row may be missed. */
        const markProven = async (predicateAttestationIds: string[], txHash: string): Promise<void> => {
            const provenAt = new Date().toISOString();
            await recordProven(job.ID, txHash, () => db.run(UPDATE.entity(PredicateAttestations)
                .set({ provenTxHash: txHash, provenAt, modifiedAt: provenAt })
                .where({ ID: { in: predicateAttestationIds } })));
        };
        const proofOf = (wf: VaultWorkflow, txHash: string, circuit: string) =>
            ({ system: 'midnight-compact', circuit, verificationMethod: wf.contractAddress, proofValue: txHash });
        const feeSponsorOf = (wf: VaultWorkflow) => (wf.sponsorSessionId ? { feeSponsor: wf.sponsorSessionId } : {});

        if (command.op === 'fieldPredicateWorkflow') {
            if (command.contentRoot) await anchorRoot(command, 'anchorContentRoot', command.payloadHash, command.contentRoot);
            const proof = await runChildCall({
                parent: job, kind: 'fieldPredicateProof', step: 'proveFieldPredicate', commandVersion: 1,
                request: { circuit: 'proveFieldPredicate', payloadHash: command.payloadHash, fieldKey: command.fieldKey },
                command: {
                    op: 'call', contractAddress: command.contractAddress, circuit: 'proveFieldPredicate', contractName: command.contractName,
                    args: [await computeRecordKey(command.attesterId, command.payloadHash), command.fieldKey, command.threshold, String(command.opCode), String(claimValidUntil(command.validUntil))],
                    merkleProof: { fieldValue: command.value, fieldSalt: command.salt, siblings: command.siblings, dirs: command.dirs }, sponsorSessionId: command.sponsorSessionId
                } satisfies ContractCommandV1
            });
            await markProven([command.predicateAttestationId], proof.txHash);
            return {
                predicateAttestationId: command.predicateAttestationId, payloadHash: command.payloadHash, fieldKey: command.fieldKey,
                claim: { predicate: command.predicate, threshold: command.threshold, unit: command.unit ?? null },
                proof: proofOf(command, proof.txHash, 'proveFieldPredicate'),
                ...feeSponsorOf(command)
            };
        }

        if (command.op === 'fieldEqualityWorkflow') {
            if (command.contentRoot) await anchorRoot(command, 'anchorContentRoot', command.payloadHash, command.contentRoot);
            // The digest is a public circuit argument. Only the Merkle path stays private.
            const proof = await runChildCall({
                parent: job, kind: 'fieldEqualityProof', step: 'proveFieldEquality', commandVersion: 1,
                request: { circuit: 'proveFieldEquality', payloadHash: command.payloadHash, fieldKey: command.fieldKey },
                command: {
                    op: 'call', contractAddress: command.contractAddress, circuit: 'proveFieldEquality', contractName: command.contractName,
                    args: [await computeRecordKey(command.attesterId, command.payloadHash), command.fieldKey, command.expectedDigest, String(claimValidUntil(command.validUntil))],
                    merkleProof: { fieldSalt: command.salt, siblings: command.siblings, dirs: command.dirs }, sponsorSessionId: command.sponsorSessionId
                } satisfies ContractCommandV1
            });
            await markProven([command.predicateAttestationId], proof.txHash);
            return {
                predicateAttestationId: command.predicateAttestationId, payloadHash: command.payloadHash, fieldKey: command.fieldKey,
                claim: { predicate: 'bytesEquality', expectedDigest: command.expectedDigest },
                proof: proofOf(command, proof.txHash, 'proveFieldEquality'),
                ...feeSponsorOf(command)
            };
        }

        if (command.op === 'fieldMembershipWorkflow') {
            if (command.contentRoot) await anchorRoot(command, 'anchorContentRoot', command.payloadHash, command.contentRoot);
            const proof = await runChildCall({
                parent: job, kind: 'fieldMembershipProof', step: 'proveFieldMembership', commandVersion: 1,
                request: { circuit: 'proveFieldMembership', payloadHash: command.payloadHash, fieldKey: command.fieldKey },
                command: {
                    op: 'call', contractAddress: command.contractAddress, circuit: 'proveFieldMembership', contractName: command.contractName,
                    args: [await computeRecordKey(command.attesterId, command.payloadHash), command.fieldKey, command.setRoot, String(claimValidUntil(command.validUntil))],
                    merkleProof: {
                        fieldDigest: command.valueDigest, fieldSalt: command.salt,
                        siblings: command.siblings, dirs: command.dirs,
                        setProof: { siblings: command.setSiblings, dirs: command.setDirs }
                    },
                    sponsorSessionId: command.sponsorSessionId
                } satisfies ContractCommandV1
            });
            await markProven([command.predicateAttestationId], proof.txHash);
            return {
                predicateAttestationId: command.predicateAttestationId, payloadHash: command.payloadHash, fieldKey: command.fieldKey,
                claim: { predicate: 'setMembership', setRoot: command.setRoot },
                proof: proofOf(command, proof.txHash, 'proveFieldMembership'),
                ...feeSponsorOf(command)
            };
        }

        if (command.op === 'documentIntegrityWorkflow' || command.op === 'documentDiffWorkflow') {
            // Each optional contentRoot is stored in its own transaction.
            // The batch action does everything in one transaction.
            if (command.contentRootA) await anchorRoot(command, 'anchorContentRootA', command.payloadHashA, command.contentRootA);
            if (command.contentRootB) await anchorRoot(command, 'anchorContentRootB', command.payloadHashB, command.contentRootB);
            const recordKeyA = await computeRecordKey(command.attesterIdA, command.payloadHashA);
            const recordKeyB = await computeRecordKey(command.attesterIdB, command.payloadHashB);
            const isIntegrity = command.op === 'documentIntegrityWorkflow';
            // One circuit serves both comparisons through a mode argument, because each circuit
            // adds deploy size. The unused mode gets harmless values, mask 0 or k 1.
            const mode = isIntegrity
                ? { kind: 'documentIntegrityProof', step: 'proveDocumentComparison-integrity', name: 'integrity', args: ['0', String(command.allowedMask), '1'] }
                : { kind: 'documentDiffProof', step: 'proveDocumentComparison-diff', name: 'diff', args: ['1', '0', String(command.k)] };
            const proof = await runChildCall({
                parent: job, kind: mode.kind, step: mode.step, commandVersion: 1,
                request: { circuit: 'proveDocumentComparison', mode: mode.name, payloadHashA: command.payloadHashA, payloadHashB: command.payloadHashB },
                command: {
                    op: 'call', contractAddress: command.contractAddress, circuit: 'proveDocumentComparison', contractName: command.contractName,
                    args: [recordKeyA, recordKeyB, ...mode.args, String(claimValidUntil(command.validUntil))],
                    merkleProof: { docPair: { schema: command.schema, openingA: command.openingA, openingB: command.openingB } }, sponsorSessionId: command.sponsorSessionId
                } satisfies ContractCommandV1
            });
            await markProven([command.predicateAttestationId], proof.txHash);
            return {
                predicateAttestationId: command.predicateAttestationId,
                payloadHashA: command.payloadHashA, payloadHashB: command.payloadHashB,
                claim: command.op === 'documentIntegrityWorkflow'
                    ? { predicate: 'documentIntegrity', allowedMask: command.allowedMask }
                    : { predicate: 'documentDiff', k: command.k },
                proof: proofOf(command, proof.txHash, 'proveDocumentComparison'),
                ...feeSponsorOf(command)
            };
        }

        if (command.op === 'fieldPredicateBatchWorkflow') {
            // One transaction. First the optional contentRoot, then one proof call per claim
            // with its own private inputs. A false claim fails during local proving.
            const calls: Array<{ circuit: string; args: unknown[]; merkleProof?: MerkleProofBundle }> = [];
            const recordKey = await computeRecordKey(command.attesterId, command.payloadHash);
            if (command.contentRoot) {
                calls.push({ circuit: 'anchorContentRoot', args: [command.payloadHash, command.contentRoot, command.schemaId] });
            }
            for (const claim of command.claims) calls.push(await claimCall(claim, recordKey, command));
            const proof = await runChildCall({
                parent: job, kind: 'fieldPredicateBatchProof', step: 'proveFieldPredicateBatch', commandVersion: 1,
                request: { circuits: calls.map(c => c.circuit), payloadHash: command.payloadHash, claimCount: command.claims.length },
                // The claims do not depend on each other, so their order is free.
                // Only a contentRoot call in the batch must stay first.
                command: { op: 'callBatch', contractAddress: command.contractAddress, calls, contractName: command.contractName, sponsorSessionId: command.sponsorSessionId, independentCalls: true, orderedPrefix: calls[0]?.circuit === 'anchorContentRoot' ? 1 : 0 } satisfies ContractCommandV1
            });
            await markProven(command.claims.map(c => c.predicateAttestationId), proof.txHash);
            return {
                payloadHash: command.payloadHash,
                claims: command.claims.map(claimResult),
                proof: { system: 'midnight-compact', circuits: [...new Set(calls.map(c => c.circuit).filter(c => c !== 'anchorContentRoot'))], verificationMethod: command.contractAddress, proofValue: proof.txHash },
                ...feeSponsorOf(command)
            };
        }
        const facadeCfg = facadeConfigFromEnv();
        // The resolver checks the digest against the exact copy it loads,
        // so a parallel registerContract cannot swap the contract in between.
        const resolved = await contractResolver(
            command.contractName,
            command.artifactDigest);
        const wallet = await walletFactory({
            sessionId: job.sessionId, db, facadeConfig: facadeCfg, expectedUserId: job.requestedBy
        });
        const sponsor = command.sponsorSessionId
            ? await resolveFeeSponsor({ db, sponsorSessionId: command.sponsorSessionId, requestingUserId: job.requestedBy, config: getNightgateConfig() })
            : null;
        await wallet.ensureFacade();
        if (sponsor) await ensureFeeSponsorFacade(sponsor, facadeCfg);
        const submitter = submitterFactory(buildSubmitterDeps(db, resolved, wallet, sponsor?.accountId));
        const registration = workerRegistration(resolved);

        if (command.op === 'buildSponsorable') {
            // Build, sign and finalize with the caller's keys. No sponsor and no submit.
            const coerced = coerceCircuitArgs(command.args, argTypesLoader(resolved.zkConfigPath, command.circuit));
            const out = await submitter.buildSponsorable({
                contractAddress: command.contractAddress, circuit: command.circuit, args: coerced,
                contractName: command.contractName, registration, sessionId: job.sessionId
            });
            return { ...out, contractAddress: command.contractAddress, circuit: command.circuit };
        }

        // The vault's step jobs store their args as text, so they are converted by circuit.
        // Any other call is converted with the contract's own type info.
        const argsFor = (circuit: string, args: unknown[]): unknown[] => VAULT_STEP_KINDS.has(job.kind)
            ? vaultStepArgs(circuit, args, vaultDims(command.contractName).width)
            : coerceCircuitArgs(args, argTypesLoader(resolved.zkConfigPath, circuit));
        const landedOf = (sent: CallResult, circuits: string[]): Omit<LandedContractTx, 'changedAt'> => ({
            submissionId: sent.submissionId, txId: sent.txId, txHash: sent.txHash, contractAddress: sent.contractAddress,
            status: sent.status, circuits, blockHeight: sent.blockHeight ?? null
        });
        const callCircuit = async (contractAddress: string, circuit: string, args: unknown[]): Promise<Omit<LandedContractTx, 'changedAt'>> => landedOf(await submitter.call({
            contractAddress, circuit, args, contractName: command.contractName, registration, sessionId: job.sessionId
        }), [circuit]);

        let sent: Omit<LandedContractTx, 'changedAt'>;
        switch (command.op) {
            case 'deploy':
                sent = landedOf(await submitter.deploy({
                    contractName: command.contractName, registration, initialPrivateState: command.initialPrivateState, sessionId: job.sessionId,
                    ...(command.recoveryId ? { recoveryId: command.recoveryId } : {})
                }), []);
                break;
            case 'call':
                sent = landedOf(await submitter.call({
                    contractAddress: command.contractAddress, circuit: command.circuit, args: argsFor(command.circuit, command.args),
                    contractName: command.contractName, initialPrivateState: command.initialPrivateState, merkleProof: command.merkleProof,
                    registration, sessionId: job.sessionId
                }), [command.circuit]);
                break;
            case 'callBatch': {
                const batch = await submitter.callBatch({
                    contractAddress: command.contractAddress,
                    calls: command.calls.map(c => ({ circuit: c.circuit, args: argsFor(c.circuit, c.args), merkleProof: c.merkleProof })),
                    contractName: command.contractName, initialPrivateState: command.initialPrivateState, merkleProof: command.merkleProof,
                    registration, sessionId: job.sessionId, independentCalls: command.independentCalls, orderedPrefix: command.orderedPrefix
                });
                sent = landedOf(batch, batch.circuits);
                break;
            }
            case 'anchorDocument':
                sent = await callCircuit(command.contractAddress, 'attest', [hexToBytes(command.payloadHash), hexToBytes(command.metadataHash)]);
                break;
            case 'grantDisclosure':
                try {
                    sent = await callCircuit(command.contractAddress, 'grantDisclosure', [hexToBytes(command.payloadHash), hexToBytes(command.grantee), BigInt(command.level)]);
                } catch (err) {
                    // The chain did not take the change, so the confirmed level stays.
                    await clearPendingDisclosureLevel(command.disclosureGrantId, command.level);
                    throw err;
                }
                break;
            case 'revokeDisclosure':
                sent = await callCircuit(command.contractAddress, 'revokeDisclosure', [hexToBytes(command.payloadHash), hexToBytes(command.grantee)]);
                break;
            case 'registerDocument':
                // Mode 0 registers the id, 1 removes it, 2 hands the registrar role to someone else.
                // In modes 3 and 4 the recovery identity sets a new registrar or a new recovery identity.
                sent = await callCircuit(command.contractAddress, 'registerDocument', [BigInt(command.mode ?? 0), hexToBytes(command.documentId), hexToBytes(command.ownerId)]);
                break;
            case 'retract':
                sent = await callCircuit(command.contractAddress, 'retract', [BigInt(command.mode), hexToBytes(command.key)]);
                break;
        }
        const landing = await recordContractLanding(db, command, job, { ...sent, changedAt: new Date().toISOString() });
        if (landing.reindex) await reindexAfterSubmit(landing.reindex, resolved, sent.blockHeight, job, command.contractName);
        return landing.result;
    };
    return executeContractCommand;
}
