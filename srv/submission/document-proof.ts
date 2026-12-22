// Actions that prepare document proofs and record AI agent outputs on-chain.
// The hashing rules live in `@odatano/contract-kit`.
import cds from '@sap/cds';
import { randomBytes } from 'node:crypto';
import { checkRateClass } from '../utils/rate-classes';
import { getContractRegistration, importRegisteredArtifact } from './contract-registry';
import { vaultDims, vaultRef } from './verify-state';
import {
    blake2b256Hex,
    fromHex32,
    buildMembershipSet,
    membershipPathFor,
    canonicalSetDigests,
    canonicalize,
    buildDocumentContentRoot,
    missingPureCircuits,
    MAX_SET_VALUES,
    type PureCircuits,
    type ProofFieldSpec,
    type BuiltContentRoot
} from '@odatano/contract-kit';
import { BackgroundJobs, type BackgroundJob } from '#cds-models/midnight';
import { isJobObject, parseJobJson } from './job-json';

import { NightgateError, errorMessage, isNightgateError } from '../utils/errors';
import { attestAgentOutput, prepareDocumentProof, prepareMembershipSet, type anchorDocument } from '#cds-models/NightgateService';

const log = cds.log('nightgate:document-proof');

/** Entries a membership allow-list may carry. Every entry is hashed before duplicates are removed, so the raw list is limited too. */
export const MAX_ALLOWED_VALUES = 1024;

/** What is wrong with the entries of a membership allow-list, or null. `name` is the parameter as the caller wrote it. */
export function allowListProblem(list: readonly unknown[], name: string): string | null {
    if (list.some(v => typeof v !== 'string' || v.length === 0)) return `${name} entries must be non-empty strings`;
    if (list.length > MAX_ALLOWED_VALUES) return `${name} supports at most ${MAX_ALLOWED_VALUES} raw entries (${MAX_SET_VALUES} distinct values)`;
    return null;
}

// ---- Pure-circuit loading -------------------------------------------------

export async function loadPureCircuitsFromRegistry(compiledRef: string): Promise<PureCircuits> {
    const reg = getContractRegistration(compiledRef);
    if (!reg) throw new PureCircuitsUnavailableError(`contract '${compiledRef}' is not registered`);
    const mod = await importRegisteredArtifact(compiledRef);
    const pure = mod.pureCircuits ?? mod.default?.pureCircuits;
    const missing = missingPureCircuits(pure);
    if (missing.length > 0) {
        throw new PureCircuitsUnavailableError(`artifact '${compiledRef}' does not export the pure circuits ${missing.join(', ')}`);
    }
    return pure as PureCircuits;
}

export class PureCircuitsUnavailableError extends NightgateError {
    constructor(message: string) { super('PURE_CIRCUITS_UNAVAILABLE', message); }
}

// ---- Handlers -------------------------------------------------------------

const AGENT_OUTPUT_CONTENT_TYPE = 'application/vnd.nightgate.agent-output.v1+json';

/** Reads `producedAt` from agent-output metadata, so the job request records it. */
export function agentOutputProducedAt(contentType: string | null | undefined, metadata: string): string | null {
    if (contentType !== AGENT_OUTPUT_CONTENT_TYPE) return null;
    try {
        const producedAt = JSON.parse(metadata)?.producedAt;
        return typeof producedAt === 'string' ? producedAt : null;
    } catch { return null; }
}

async function recordedProducedAt(sessionId: string, idempotencyKey: string, userId: string | undefined): Promise<string | null> {
    const { SELECT } = cds.ql;
    const job: BackgroundJob | null | undefined = await cds.db.run(
        SELECT.one.from(BackgroundJobs).columns('request')
            .where({ sessionId, kind: 'anchorDocument', idempotencyKey, requestedBy: userId ?? null })
            .orderBy('createdAt desc')
    );
    if (!job?.request) return null;
    try {
        const request = parseJobJson(job.request);
        const producedAt = isJobObject(request) ? request.producedAt : undefined;
        return typeof producedAt === 'string' ? producedAt : null;
    } catch { return null; }
}

export interface DocumentProofHandlerDeps {
    /** For tests. Defaults to loading the registered contract. */
    loadPure?: (compiledRef: string) => Promise<PureCircuits>;
    /** For tests. Defaults to the `producedAt` stored by the earlier job with the same idempotency key. */
    findProducedAt?: (sessionId: string, idempotencyKey: string, userId: string | undefined) => Promise<string | null>;
}

export function registerDocumentProofHandlers(srv: cds.ApplicationService, deps: DocumentProofHandlerDeps = {}): void {
    const loadPure = deps.loadPure ?? loadPureCircuitsFromRegistry;
    const findProducedAt = deps.findProducedAt ?? recordedProducedAt;

    srv.on(prepareDocumentProof, async (req) => {
        if (!checkRateClass('compute', 'compute', req)) return;

        const data = req.data;
        if (!data.document) return req.reject(400, 'document is required');
        // CAP's Map type accepts any JSON value that is not a scalar, so arrays are refused here.
        if (typeof data.document !== 'object' || Array.isArray(data.document)) {
            return req.reject(400, 'document must be a JSON object');
        }
        const document = data.document as Record<string, unknown>;
        if (!data.proofFields?.length) return req.reject(400, 'proofFields is required');
        const specs: ProofFieldSpec[] = data.proofFields.map(f => ({
            field: f.field ?? '',
            ...(f.kind != null ? { kind: f.kind } : {}),
            ...(f.scale != null ? { scale: f.scale } : {})
        }));
        const slotWidth = vaultDims(data.contractName).width;
        if (specs.length > slotWidth) {
            return req.reject(400, `at most ${slotWidth} proof fields (depth-${Math.log2(slotWidth)} tree)`);
        }
        const seenFields = new Set<string>();
        for (let i = 0; i < specs.length; i++) {
            const s = specs[i];
            if (!s || typeof s.field !== 'string' || s.field.length === 0) {
                return req.reject(400, `proofFields[${i}].field must be a non-empty string`);
            }
            if (seenFields.has(s.field)) return req.reject(400, `proofFields[${i}]: duplicate field '${s.field}'`);
            seenFields.add(s.field);
            if (s.kind === 'bytes' && s.scale !== undefined) {
                return req.reject(400, `proofFields[${i}].scale is not applicable to kind 'bytes'`);
            }
        }

        const compiledRef = vaultRef(data.contractName);
        let pure: PureCircuits;
        try {
            pure = await loadPure(compiledRef);
        } catch (err) {
            if (err instanceof PureCircuitsUnavailableError) return req.reject(err);
            throw err;
        }

        const canonicalDocument = canonicalize(document);
        const payloadHash = blake2b256Hex(canonicalDocument);
        // Random by default, so field hashes cannot be guessed by trying values.
        // A caller passes the old seed to rebuild a document already on-chain.
        const saltSeed = data.saltSeed
            ? fromHex32(data.saltSeed)
            : randomBytes(32);
        let built: BuiltContentRoot;
        try {
            built = buildDocumentContentRoot(document, specs, pure, saltSeed, slotWidth);
        } catch (err) {
            return req.reject(400, errorMessage(err));
        }
        // Never log the response. It holds the private proof inputs.
        log.info(`prepared document proof: ${specs.length} fields, ${built.emptyFields.length} empty`);

        return {
            payloadHash,
            canonicalDocument,
            contentRoot: built.contentRoot,
            schemaId: built.schemaId,
            schema: built.schema,
            fields: built.fields.map(f => ({ ...f, value: f.value ?? null, valueDigest: f.valueDigest ?? null })),
            emptyFields: built.emptyFields,
            leaves: built.leaves,
            // Holds the salt seed. Without it nothing can be proven about the stored root.
            // If it leaks, field values can be guessed by trying candidates.
            opening: {
                saltSeed: built.opening.saltSeed,
                slots: built.opening.slots.map(sl => ({ present: sl.present, value: sl.value ?? null, valueDigest: sl.valueDigest ?? null }))
            }
        };
    });

    srv.on(prepareMembershipSet, async (req) => {
        if (!checkRateClass('compute', 'compute', req)) return;

        const data = req.data;
        const allowed = data.allowedValues;
        if (!allowed?.length) return req.reject(400, 'allowedValues is required');
        const listProblem = allowListProblem(allowed, 'allowedValues');
        if (listProblem) return req.reject(400, listProblem);
        // An explicit null is a value left out.
        if (data.value != null && data.valueDigest != null) {
            return req.reject(400, 'pass at most one of value / valueDigest');
        }

        const compiledRef = vaultRef(data.contractName);
        let pure: PureCircuits;
        try {
            pure = await loadPure(compiledRef);
        } catch (err) {
            if (err instanceof PureCircuitsUnavailableError) return req.reject(err);
            throw err;
        }

        try {
            const values = allowed;
            if (data.value == null && data.valueDigest == null) {
                const { setRoot, digests } = buildMembershipSet(values, pure);
                return { setRoot, memberCount: digests.length, setSiblings: [], setDirs: [] };
            }
            const memberDigest = data.valueDigest ?? blake2b256Hex(data.value!);
            const path = membershipPathFor(values, memberDigest, pure);
            if (!path) return req.reject(400, 'value is not in the allowed list');
            // Never log the path. It reveals which list entry matched.
            return {
                setRoot: path.setRoot,
                memberCount: canonicalSetDigests(values).length,
                setSiblings: path.setSiblings,
                setDirs: path.setDirs
            };
        } catch (err) {
            return req.reject(400, errorMessage(err));
        }
    });

    srv.on(attestAgentOutput, async (req) => {
        const data = req.data;

        if (!data.agentId || data.agentId.length > 200) {
            return req.reject(400, 'agentId is required (at most 200 characters)');
        }
        if (!data.inputHash) return req.reject(400, 'inputHash is required');
        if (!data.outputHash) return req.reject(400, 'outputHash is required');
        if (data.modelId && data.modelId.length > 200) return req.reject(400, 'modelId must be at most 200 characters');
        if (!data.sessionId) return req.reject(400, 'sessionId is required');
        if (!data.contractAddress) return req.reject(400, 'contractAddress is required');
        let producedAt: string;
        if (data.producedAt) {
            const t = new Date(data.producedAt);
            if (Number.isNaN(t.getTime())) return req.reject(400, 'producedAt must be a valid ISO-8601 timestamp');
            producedAt = t.toISOString();
        } else {
            // A retry with the same key reuses the first call's time, so the hash stays the same.
            producedAt = (data.idempotencyKey
                ? await findProducedAt(data.sessionId, data.idempotencyKey, req.user?.id)
                : null) ?? new Date().toISOString();
        }

        // Only hashes go on-chain. agentId and modelId are public.
        const envelope: Record<string, unknown> = {
            v: 1,
            agentId: data.agentId,
            inputHash: data.inputHash.toLowerCase(),
            outputHash: data.outputHash.toLowerCase(),
            producedAt
        };
        if (data.modelId) envelope.modelId = data.modelId;
        if (data.policyHash) envelope.policyHash = data.policyHash.toLowerCase();
        const envelopeJson = canonicalize(envelope);
        const payloadHash = blake2b256Hex(envelopeJson);

        // The envelope is sent as metadata, so its hash is stored on-chain.
        try {
            // The typings of `send` list only event, data and headers. CAP also hands `user` and `agentGrant` to the inner request.
            const anchorRequest = {
                event: 'anchorDocument',
                data: {
                    payloadHash,
                    contentType: AGENT_OUTPUT_CONTENT_TYPE,
                    storageRef: data.storageRef?.length ? data.storageRef : `agent-output://${data.agentId}`,
                    metadata: envelopeJson,
                    sessionId: data.sessionId,
                    contractAddress: data.contractAddress,
                    contractName: data.contractName,
                    idempotencyKey: data.idempotencyKey,
                    sponsorSessionId: data.sponsorSessionId
                },
                user: req.user,
                // Already checked for this request. The job is recorded under the same grant.
                agentGrant: req.agentGrant
            };
            const anchored = await srv.send<NonNullable<Awaited<typeof anchorDocument.__returns>>>(anchorRequest);
            return { ...anchored, payloadHash, envelopeJson };
        } catch (err: unknown) {
            // The error of the anchor action keeps its code, status and job.
            if (isNightgateError(err)) return req.reject(err);
            const e = err as { code?: unknown; status?: unknown } | null | undefined;
            const status = Number(e?.status ?? e?.code);
            return req.reject(Number.isInteger(status) && status >= 400 && status < 600 ? status : 500,
                errorMessage(err));
        }
    });
}
