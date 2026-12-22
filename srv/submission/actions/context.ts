// Shared helpers and collaborators for the submission actions and job executors.
import cds, { type ActionRequest } from '@sap/cds';
import { TransactionSubmitter, type TransactionSubmitterDeps } from '../TransactionSubmitter';
import { resolveContract, type ResolvedContract } from '../contract-registry';
import { attesterIdForSession, SessionNotFoundError, type WalletMaterialFactory } from '../wallet-material-factory';
import { resolveFeeSponsor, type ResolvedFeeSponsor } from '../fee-sponsor';
import { loadCircuitArgTypes } from '../arg-coercion';
import { resolveNightgateRuntimeConfig, type NightgateNetwork, isNightgateNetwork, getNightgateConfig } from '../../utils/nightgate-config';
import type { WalletMaterial } from '../../midnight/providers';
import { startJob } from '../background-jobs';
import { reindexDisclosuresForContract } from '../disclosure-indexer';
import { readAttestationStateForContract } from '../attestation-state';
import { vaultRef, vaultDims, contractProvidersConfigFromEnv, contractProvidersConfigForNetwork } from '../verify-state';
import { readPredicateStateForContract } from '../predicate-state';
import { loadPureCircuitsFromRegistry } from '../document-proof';
import { DisclosureGrants, type BackgroundJob, type DisclosureGrant, type PredicateAttestation } from '#cds-models/midnight';
import { configMs } from '../../utils/config';
import type { DbRunner } from '../../utils/db-types';
import type { TokenFactoryOps } from '../token-factory';
import { errorMessage, isNightgateError, type JobErrorCode } from '../../utils/errors';
import { setTimeout as sleep } from 'node:timers/promises';

const { UPDATE } = cds.ql;

export interface SubmissionDeps {
    srv: cds.ApplicationService;
    db: DbRunner;
    walletFactory: WalletMaterialFactory;
    attesterIdResolver: typeof attesterIdForSession;
    contractResolver: typeof resolveContract;
    submitterFactory: (deps: TransactionSubmitterDeps) => TransactionSubmitter;
    argTypesLoader: typeof loadCircuitArgTypes;
    disclosureReindexer: typeof reindexDisclosuresForContract;
    attestationStateReader: typeof readAttestationStateForContract;
    predicateStateReader: typeof readPredicateStateForContract;
    pureCircuitsLoader: typeof loadPureCircuitsFromRegistry;
    tokenFactory: TokenFactoryOps;
}

/** Checks stored proofs against the live contract state, without the local block index. */
export function createStateVerifiers(deps: Pick<SubmissionDeps, 'contractResolver' | 'attestationStateReader' | 'predicateStateReader'>) {
    const { contractResolver, attestationStateReader, predicateStateReader } = deps;

    // Null when the contract files are no longer the recorded build, so a changed contract never reports a match.
    async function resolveRecordedBuild(name: string, recordedDigest: string | null | undefined): Promise<ResolvedContract | null> {
        try {
            return await contractResolver(name, recordedDigest ?? undefined, { stateRead: true });
        } catch (err) {
            if (isNightgateError(err) && err.code === 'ARTIFACT_GENERATION_MISMATCH') return null;
            throw err;
        }
    }

    /** Whether the live contract holds the attester's entry for this document hash. Null when the contract files are no
     *  longer the recorded build, so the state was not read. A state that cannot be read throws. */
    async function verifyDocumentViaState(
        contractAddress: string,
        attesterId: string,
        payloadHash: string,
        contractName?: string | null,
        networkOverride?: NightgateNetwork,
        recordedArtifactDigest?: string | null
    ): Promise<boolean | null> {
        const resolved = await resolveRecordedBuild(vaultRef(contractName), recordedArtifactDigest);
        if (!resolved) return null;
        const state = await attestationStateReader({
            contractAddress,
            attesterId,
            payloadHash,
            artifactPath: resolved.artifactPath,
            artifactDigest: resolved.artifactDigest,
            contractProvidersConfig: contractProvidersConfigForNetwork(resolved.zkConfigPath, networkOverride)
        });
        return Boolean(state?.attested);
    }

    /** Whether the claim stored in this row is set on-chain. Null when the row lacks what the claim key needs or the
     *  contract files are no longer the recorded build, so the state was not read. A state that cannot be read throws. */
    async function verifyPredicateViaState(row: PredicateAttestation): Promise<boolean | null> {
        const bytesKind = row.predicate === 'bytesEquality' || row.predicate === 'setMembership';
        const docKind = row.predicate === 'documentIntegrity' || row.predicate === 'documentDiff';
        if (!row.attesterId) return null;
        const threshold = bytesKind || docKind || row.threshold == null ? undefined : BigInt(row.threshold);
        if (!bytesKind && !docKind && threshold === undefined) return null;
        // Use the contract and network recorded when the proof was made.
        // A later re-registration then cannot change the result.
        const rowRef = vaultRef(row.contractName);
        const resolved = await resolveRecordedBuild(rowRef, row.artifactDigest);
        if (!resolved) return null;
        const proven = await predicateStateReader({
            contractAddress: row.contractAddress,
            attesterId: row.attesterId,
            payloadHash: row.payloadHash,
            threshold,
            op: (bytesKind || docKind) ? undefined : Number(row.op),
            fieldKey: row.fieldKey || undefined,
            expectedDigest: row.predicate === 'bytesEquality' ? (row.expectedDigest || undefined) : undefined,
            setRoot: row.predicate === 'setMembership' ? (row.setRoot || undefined) : undefined,
            payloadHashB: docKind ? (row.payloadHashB || undefined) : undefined,
            attesterIdB: docKind ? (row.attesterIdB || undefined) : undefined,
            allowedMask: row.predicate === 'documentIntegrity' ? Number(row.allowedMask) : undefined,
            k: row.predicate === 'documentDiff' ? row.k ?? undefined : undefined,
            slotWidth: vaultDims(rowRef).width,
            artifactPath: resolved.artifactPath,
            artifactDigest: resolved.artifactDigest,
            contractProvidersConfig: contractProvidersConfigForNetwork(resolved.zkConfigPath, isNightgateNetwork(row.network) ? row.network : undefined)
        });
        return proven === true;
    }

    return { verifyDocumentViaState, verifyPredicateViaState };
}

export type StateVerifiers = ReturnType<typeof createStateVerifiers>;

/** The stored command of a `reindexDisclosures` job. `startJob` adds the digest of the artifact. */
interface ReindexDisclosuresCommand {
    op: 'reindexDisclosures';
    contractAddress: string;
    contractName: string;
    atHeight: number | null;
    artifactDigest?: string;
}

function isReindexDisclosuresCommand(raw: unknown): raw is ReindexDisclosuresCommand {
    return typeof raw === 'object' && raw !== null && 'op' in raw && raw.op === 'reindexDisclosures'
        && 'contractAddress' in raw && typeof raw.contractAddress === 'string'
        && 'contractName' in raw && typeof raw.contractName === 'string';
}

/** Keeps the DisclosureGrants table in line with the chain after a grant or revoke lands. */
export function createDisclosureProjection(deps: Pick<SubmissionDeps, 'db' | 'contractResolver' | 'disclosureReindexer'>) {
    const { db, contractResolver, disclosureReindexer } = deps;

    /** `isActive` is not set here. The reindex reads it from the ledger right after. */
    function confirmedDisclosureLevel(level: number, txHash: string | null, changedAt: string, landedHeight: number | null): Partial<DisclosureGrant> {
        return { level, pendingLevel: null, grantedTxHash: txHash, revokedTxHash: null, modifiedAt: changedAt, ...heightStamp(landedHeight) };
    }

    function heightStamp(height: number | null): Partial<DisclosureGrant> {
        return Number.isInteger(height) && (height as number) >= 0 ? { changedAtHeight: height } : {};
    }

    /**
     * Limits an update to rows not changed at or after `height`, so an older confirmation never overwrites a newer one. Without a height only unstamped rows match.
     */
    function notNewerThan<Q extends { and(...conditions: unknown[]): Q }>(query: Q, height: number | null): Q {
        return Number.isInteger(height) && (height as number) >= 0
            ? query.and('(changedAtHeight is null or changedAtHeight <', height, ')')
            : query.and('changedAtHeight is null');
    }

    /** Clears the pending level after the chain rejected it. Matching on `pendingLevel` leaves a newer request untouched. */
    async function clearPendingDisclosureLevel(disclosureGrantId: string, level: number): Promise<void> {
        try {
            await db.run(UPDATE.entity(DisclosureGrants)
                .set({ pendingLevel: null, modifiedAt: new Date().toISOString() })
                .where({ ID: disclosureGrantId, pendingLevel: level }));
        } catch {
            /* Best effort. Access checks never read this marker. */
        }
    }

    function runDisclosureReindex(contractAddress: string, resolved: ResolvedContract, atHeight: number | null): ReturnType<SubmissionDeps['disclosureReindexer']> {
        return disclosureReindexer({
            db,
            contractAddress,
            artifactPath: resolved.artifactPath,
            artifactDigest: resolved.artifactDigest,
            contractProvidersConfig: contractProvidersConfigFromEnv(resolved.zkConfigPath),
            atHeight
        });
    }

    /** Reindexes after a landed grant or revoke. On failure a `reindexDisclosures` job retries it under the same session. */
    async function reindexAfterSubmit(contractAddress: string, resolved: ResolvedContract, atHeight: number | null, origin: BackgroundJob, contractName: string): Promise<void> {
        try {
            await runDisclosureReindex(contractAddress, resolved, atHeight);
            return;
        } catch (err) {
            cds.log('nightgate').warn(`disclosure reindex of ${contractAddress.slice(0, 16)} after job ${origin.ID} failed, queuing a retry job: ${errorMessage(err).slice(0, 200)}`);
        }
        try {
            await startJob({
                kind: 'reindexDisclosures',
                sessionId: origin.sessionId,
                idempotencyKey: `reindex:${contractAddress.toLowerCase()}:${atHeight ?? 'tip'}:${origin.ID}`,
                request: { contractAddress, atHeight, afterJob: origin.ID },
                requestedBy: origin.requestedBy,
                grantId: origin.grantId ?? undefined,
                commandVersion: 1,
                encryptCommand: false,
                command: { op: 'reindexDisclosures', contractAddress, contractName, atHeight } satisfies ReindexDisclosuresCommand
            });
        } catch (err) {
            cds.log('nightgate').error(`could not queue the reindexDisclosures retry for ${contractAddress.slice(0, 16)}; run reindexDisclosures by hand: ${errorMessage(err).slice(0, 200)}`);
        }
    }

    async function executeReindexDisclosures(command: unknown, job: BackgroundJob): Promise<unknown> {
        if (!isReindexDisclosuresCommand(command)) throw new Error(`Persisted command of job ${job.ID} is no reindexDisclosures command`);
        const resolved = await contractResolver(command.contractName, command.artifactDigest, { stateRead: true });
        const windowMs = configMs('NIGHTGATE_DISCLOSURE_REINDEX_RETRY_MS');
        const startedAt = Date.now();
        let lastError: unknown;
        for (let attempt = 1; ; attempt++) {
            try {
                const result = await runDisclosureReindex(command.contractAddress, resolved, command.atHeight);
                return { reindexed: true, attempts: attempt, indexed: result.indexed, deactivated: result.deactivated, snapshotHeight: result.snapshotHeight ?? null };
            } catch (err) {
                lastError = err;
            }
            const elapsed = Date.now() - startedAt;
            const backoff = Math.min(15_000 * 2 ** (attempt - 1), 300_000, Math.max(1, windowMs / 4));
            if (elapsed + backoff > windowMs) break;
            await sleep(backoff);
        }
        throw Object.assign(new Error(`disclosure reindex of ${command.contractAddress.slice(0, 16)} still failing after ${Math.round((Date.now() - startedAt) / 1000)} s; run reindexDisclosures once the indexer answers: ${errorMessage(lastError).slice(0, 200)}`), { code: 'DISCLOSURE_REINDEX_FAILED' satisfies JobErrorCode });
    }

    return { confirmedDisclosureLevel, heightStamp, notNewerThan, clearPendingDisclosureLevel, runDisclosureReindex, reindexAfterSubmit, executeReindexDisclosures };
}

export type DisclosureProjection = ReturnType<typeof createDisclosureProjection>;

export function createSubmissionSupport(deps: Pick<SubmissionDeps, 'db' | 'attesterIdResolver'>) {
    const { db, attesterIdResolver } = deps;

    /**
     * The attester id a prove action uses, which is the session's own unless the caller names one. A new content root can only be stored under the session's own id, because the contract keys it by caller.
     */
    async function resolveAttester(req: ActionRequest<unknown, unknown>, sessionId: string | null | undefined, requested: string | null | undefined, anchorsRoot: boolean): Promise<string | null> {
        let own: string;
        try {
            own = await attesterIdResolver({ sessionId: sessionId!, db, expectedUserId: req.user?.id });
        } catch (err) {
            if (err instanceof SessionNotFoundError) { req.reject(err); return null; }
            throw err;
        }
        const attesterId = requested ? requested.toLowerCase() : own;
        if (anchorsRoot && attesterId !== own) {
            req.reject(400, "a content root can only be anchored under the session's own attester id; omit attesterId or drop contentRoot");
            return null;
        }
        return attesterId;
    }

    function buildSubmitterDeps(resolved: ResolvedContract, wallet: WalletMaterial, sponsorAccountId?: string): TransactionSubmitterDeps {
        return {
            contractProvidersConfig: contractProvidersConfigFromEnv(resolved.zkConfigPath),
            walletMaterial: wallet,
            db,
            network: resolveNightgateRuntimeConfig(getNightgateConfig()).network,
            sponsorAccountId
        };
    }

    async function resolveSponsorForRequest(
        req: ActionRequest<unknown, unknown>,
        sponsorSessionId: string | null | undefined
    ): Promise<ResolvedFeeSponsor | null> {
        if (!sponsorSessionId) return null;
        return resolveFeeSponsor({
            db,
            sponsorSessionId,
            requestingUserId: req.user?.id,
            config: getNightgateConfig()
        });
    }

    return { resolveAttester, buildSubmitterDeps, resolveSponsorForRequest };
}

export type SubmissionSupport = ReturnType<typeof createSubmissionSupport>;

export type SubmissionContext = SubmissionDeps & StateVerifiers & DisclosureProjection & SubmissionSupport;
