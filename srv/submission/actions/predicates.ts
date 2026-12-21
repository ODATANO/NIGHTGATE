// Actions that prove facts about document fields, and comparisons between two documents.
import cds, { type ActionRequest } from '@sap/cds';
import { isNightgateNetwork } from '../../utils/nightgate-config';
import { startJob } from '../background-jobs';
import { vaultRef, vaultDims, parsePredicate, coerceMask, liveProviderConfigured, runVerify } from '../verify-state';
import type { SetPureCircuits } from '../set-root';
import { PredicateAttestations, type PredicateAttestation } from '#cds-models/midnight';
import {
    startJobWithRows, parseValidUntil, resolveClaimValidUntil, facadeConfigFromEnv, rejectIfMainnetBlocked, runSubmission, landedOnChain,
    invalidArgument, readRequestInput, type ContractCommandV1, type BatchClaimTerms, type BatchClaimCommand, type FieldClaim
} from './common';
import {
    ACTION_PARAMS, batchEntryParams, readHash, readFieldClaim, readNumericTerms, readExpectedDigest, readMembershipTerms, membershipSet,
    readDocumentPair, readAllowedMask, readDiffCount, claimColumns, claimRow, type ClaimFields, type ClaimOwner, type MembershipTerms
} from './claim-terms';
import type { SubmissionContext } from './context';
import { proveDocumentDiff, proveDocumentIntegrity, proveFieldEquality, proveFieldMembership, proveFieldPredicate, proveClaims, verifyPredicateAttestation, type BatchClaim, type IssuedClaim } from '#cds-models/NightgateService';
import { checkRateClass } from '../../utils/rate-classes';
import { MAX_BATCH_CALLS } from '../../../src/shared/batch-call-scope.mjs';

const { INSERT, SELECT } = cds.ql;

/** A checked batch claim. A membership claim may name its set by the raw list, which becomes the set before the job starts. */
type ParsedClaim = Exclude<BatchClaimTerms, { predicate: 'setMembership' }> | (FieldClaim & { predicate: 'setMembership' } & MembershipTerms);

type VaultDims = ReturnType<typeof vaultDims>;

type SingleProveKind = 'proveFieldPredicate' | 'proveFieldEquality' | 'proveFieldMembership' | 'proveDocumentIntegrity' | 'proveDocumentDiff';

/** What a single prove action stores with its job, apart from the row id and the fee sponsor. */
type ClaimJobParts = { request: Record<string, unknown>; idempotencyPayload: Record<string, unknown>; command: ContractCommandV1 };

function readValidUntil(raw: unknown): number | undefined {
    const { validUntil, error } = parseValidUntil(raw);
    if (error) throw invalidArgument(error);
    return validUntil;
}

/** The wallet session a claim job runs on and the vault it writes to. */
function readTarget(data: { sessionId?: string | null; contractAddress?: string | null; contractName?: string | null }) {
    if (!data.sessionId) throw invalidArgument('sessionId is required');
    if (!data.contractAddress) throw invalidArgument('contractAddress is required');
    return { sessionId: data.sessionId, contractAddress: data.contractAddress, compiledRef: vaultRef(data.contractName) };
}

type FieldActionInput = {
    validUntil?: unknown; payloadHash?: string | null; fieldKey?: string | null; fieldSalt?: string | null; siblings?: unknown; dirs?: unknown;
    contentRoot?: string | null; schemaId?: string | null; sessionId?: string | null; contractAddress?: string | null; contractName?: string | null;
};

/** The inputs every single prove action on one field checks the same way. */
function readFieldAction(data: FieldActionInput) {
    const validUntil = readValidUntil(data.validUntil);
    const payloadHash = readHash(data.payloadHash, 'payloadHash');
    const field = readFieldClaim({ fieldKey: data.fieldKey, salt: data.fieldSalt, siblings: data.siblings, dirs: data.dirs },
        vaultDims(data.contractName).depth, ACTION_PARAMS, 'fieldSalt');
    if (data.contentRoot && !data.schemaId) throw invalidArgument('schemaId is required when contentRoot is supplied (anchorContentRoot anchors both)');
    return { validUntil, payloadHash, field, ...readTarget(data) };
}

type PairActionInput = {
    validUntil?: unknown; payloadHashA?: string | null; payloadHashB?: string | null; attesterIdB?: string | null; schema?: unknown;
    openingA?: unknown; openingB?: unknown; contentRootA?: string | null; contentRootB?: string | null; schemaId?: string | null;
    sessionId?: string | null; contractAddress?: string | null; contractName?: string | null;
};

/** The inputs both single prove actions on two documents check the same way. */
function readPairAction(data: PairActionInput) {
    const validUntil = readValidUntil(data.validUntil);
    const payloadHashA = readHash(data.payloadHashA, 'payloadHashA');
    const dims = vaultDims(data.contractName);
    const pair = readDocumentPair(data, payloadHashA, 'payloadHashA', dims.width, ACTION_PARAMS);
    if ((data.contentRootA || data.contentRootB) && !data.schemaId) {
        throw invalidArgument('schemaId is required when anchoring a content root (anchorContentRoot anchors both)');
    }
    return { validUntil, payloadHashA, pair, dims, ...readTarget(data) };
}

/** One entry of proveClaims, checked as the single action of its predicate checks its inputs. */
function readBatchClaim(entry: BatchClaim, i: number, payloadHash: string, dims: VaultDims): ParsedClaim {
    const p = batchEntryParams(i);
    if (!entry || typeof entry !== 'object') throw invalidArgument(`claims[${i}] must be an object`);
    const parsed = parsePredicate(entry.predicate);
    if (!parsed) throw invalidArgument(`${p.name('predicate')} must be 'lessOrEqual', 'greaterOrEqual', 'bytesEquality', 'setMembership', 'documentIntegrity' or 'documentDiff'`);
    if (parsed.kind === 'integrity' || parsed.kind === 'diff') {
        // A contentRoot sent with the batch belongs to document A. Document B's root must already be on-chain.
        const pair = readDocumentPair(entry, payloadHash, 'payloadHash', dims.width, p);
        if (parsed.kind === 'integrity') return { ...pair, predicate: parsed.predicate, allowedMask: readAllowedMask(entry.allowedMask, pair.schema, dims, p) };
        return { ...pair, predicate: parsed.predicate, k: readDiffCount(entry.k, dims.width, p) };
    }
    const field = readFieldClaim(entry, dims.depth, p, 'salt');
    if (parsed.kind === 'equality') return { ...field, predicate: parsed.predicate, expectedDigest: readExpectedDigest(entry, p) };
    if (parsed.kind === 'membership') return { ...field, predicate: parsed.predicate, ...readMembershipTerms(entry, p) };
    return { ...field, ...readNumericTerms(entry, parsed, p) };
}

function claimOwner(req: ActionRequest<unknown, unknown>, target: ReturnType<typeof readTarget>, payloadHash: string, attesterId: string): ClaimOwner {
    return {
        payloadHash, attesterId, contractAddress: target.contractAddress, contractName: target.compiledRef,
        userId: req.user?.id ?? null, sessionId: target.sessionId
    };
}

export function registerPredicateActions(ctx: Pick<SubmissionContext, 'srv' | 'db' | 'walletFactory' | 'contractResolver' | 'pureCircuitsLoader' | 'verifyPredicateViaState' | 'resolveAttester' | 'resolveSponsorForRequest'>): void {
    const { srv, db, walletFactory, contractResolver, pureCircuitsLoader, verifyPredicateViaState, resolveAttester, resolveSponsorForRequest } = ctx;

    /** The mainnet switch and the prove rate class, for one claim. */
    function admitClaim(req: ActionRequest<unknown, unknown>, sessionId: string): boolean {
        if (rejectIfMainnetBlocked(req)) return false;
        return checkRateClass('prove', sessionId, req);
    }

    /** Writes the row of one claim and starts its job. A repeated request answers the row of the first job. */
    function startClaimJob(
        req: ActionRequest<unknown, unknown>, kind: SingleProveKind, target: ReturnType<typeof readTarget>,
        data: { idempotencyKey?: string | null; sponsorSessionId?: string | null },
        row: ReturnType<typeof claimRow>, parts: (feeSponsor: string | undefined) => ClaimJobParts
    ) {
        return runSubmission(req, async () => {
            const facadeConfig = facadeConfigFromEnv();
            await contractResolver(target.compiledRef);
            await walletFactory({ sessionId: target.sessionId, db, facadeConfig, expectedUserId: req.user?.id });
            const feeSponsor = (await resolveSponsorForRequest(req, data.sponsorSessionId))?.sponsorSessionId;
            const { request, idempotencyPayload, command } = parts(feeSponsor);
            const job = await startJobWithRows(db, PredicateAttestations, [row.ID], INSERT.into(PredicateAttestations).entries(row), () => startJob({
                kind,
                sessionId: target.sessionId,
                idempotencyKey: data.idempotencyKey,
                request: { ...request, predicateAttestationId: row.ID, feeSponsor: feeSponsor ?? null },
                idempotencyPayload: { ...idempotencyPayload, feeSponsor: feeSponsor ?? null },
                requestedBy: req.user?.id,
                grantId: req.agentGrant?.ID,
                commandVersion: 1,
                encryptCommand: true,
                command
            }));
            return { jobId: job.jobId, status: job.status, predicateAttestationId: job.originalRequest?.predicateAttestationId ?? row.ID };
        });
    }

    srv.on(proveFieldPredicate, async (req) => {
        const data = req.data;
        const input = await readRequestInput(req, () => {
            const parsed = parsePredicate(data.predicate);
            if (parsed?.kind !== 'numeric') {
                throw invalidArgument("predicate must be 'lessOrEqual' or 'greaterOrEqual' (use proveFieldEquality / proveFieldMembership for the bytes kinds)");
            }
            const action = readFieldAction(data);
            return { ...action, terms: { ...action.field, ...readNumericTerms(data, parsed, ACTION_PARAMS) } };
        });
        if (!input || !admitClaim(req, input.sessionId)) return;
        const { terms, payloadHash } = input;

        const attesterId = await resolveAttester(req, input.sessionId, data.attesterId, Boolean(data.contentRoot));
        if (!attesterId) return;
        const row = claimRow(cds.utils.uuid(), terms, claimOwner(req, input, payloadHash, attesterId), new Date().toISOString());
        return startClaimJob(req, 'proveFieldPredicate', input, data, row, (feeSponsor) => ({
            request: { payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, predicate: data.predicate, threshold: terms.threshold },
            idempotencyPayload: {
                payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, predicate: data.predicate,
                threshold: terms.threshold, unit: data.unit ?? null, value: data.value, fieldSalt: data.fieldSalt,
                contentRoot: data.contentRoot, schemaId: data.schemaId, siblings: terms.siblings, dirs: terms.dirs,
                validUntil: input.validUntil ?? null
            },
            command: {
                op: 'fieldPredicateWorkflow', predicateAttestationId: row.ID, validUntil: resolveClaimValidUntil(input.validUntil),
                payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, contractName: input.compiledRef,
                predicate: terms.predicate, threshold: terms.threshold, opCode: terms.opCode, unit: terms.unit, value: terms.value, salt: terms.salt,
                siblings: terms.siblings, dirs: terms.dirs, contentRoot: data.contentRoot?.toLowerCase(), schemaId: data.schemaId?.toLowerCase(),
                sponsorSessionId: feeSponsor
            } satisfies ContractCommandV1
        }));
    });

    srv.on(proveFieldEquality, async (req) => {
        const data = req.data;
        const input = await readRequestInput(req, () => {
            const action = readFieldAction(data);
            return { ...action, terms: { ...action.field, predicate: 'bytesEquality' as const, expectedDigest: readExpectedDigest(data, ACTION_PARAMS) } };
        });
        if (!input || !admitClaim(req, input.sessionId)) return;
        const { terms, payloadHash } = input;

        // No operator or threshold here. The claim is the expected digest itself.
        const attesterId = await resolveAttester(req, input.sessionId, data.attesterId, Boolean(data.contentRoot));
        if (!attesterId) return;
        const row = claimRow(cds.utils.uuid(), terms, claimOwner(req, input, payloadHash, attesterId), new Date().toISOString());
        return startClaimJob(req, 'proveFieldEquality', input, data, row, (feeSponsor) => ({
            request: { payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, predicate: terms.predicate, expectedDigest: terms.expectedDigest },
            idempotencyPayload: {
                payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, predicate: terms.predicate,
                expectedDigest: terms.expectedDigest, fieldSalt: data.fieldSalt, contentRoot: data.contentRoot, schemaId: data.schemaId,
                siblings: terms.siblings, dirs: terms.dirs, validUntil: input.validUntil ?? null
            },
            command: {
                op: 'fieldEqualityWorkflow', predicateAttestationId: row.ID, validUntil: resolveClaimValidUntil(input.validUntil),
                payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, contractName: input.compiledRef,
                expectedDigest: terms.expectedDigest, salt: terms.salt, siblings: terms.siblings, dirs: terms.dirs,
                contentRoot: data.contentRoot?.toLowerCase(), schemaId: data.schemaId?.toLowerCase(), sponsorSessionId: feeSponsor
            } satisfies ContractCommandV1
        }));
    });

    srv.on(proveFieldMembership, async (req) => {
        const data = req.data;
        // The set is built before the rate class counts, so a value missing from the list costs no budget.
        const input = await readRequestInput(req, async () => {
            const action = readFieldAction(data);
            const membership = readMembershipTerms(data, ACTION_PARAMS);
            const set = await membershipSet(membership, () => pureCircuitsLoader(action.compiledRef), ACTION_PARAMS);
            return { ...action, terms: { ...action.field, predicate: 'setMembership' as const, valueDigest: membership.valueDigest, ...set } };
        });
        if (!input || !admitClaim(req, input.sessionId)) return;
        const { terms, payloadHash } = input;
        const { valueDigest } = terms;

        // Only the set root is public. The value digest and the paths stay private proof inputs.
        const attesterId = await resolveAttester(req, input.sessionId, data.attesterId, Boolean(data.contentRoot));
        if (!attesterId) return;
        const row = claimRow(cds.utils.uuid(), terms, claimOwner(req, input, payloadHash, attesterId), new Date().toISOString());
        return startClaimJob(req, 'proveFieldMembership', input, data, row, (feeSponsor) => ({
            request: { payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, predicate: terms.predicate, setRoot: terms.setRoot },
            idempotencyPayload: {
                payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, predicate: terms.predicate,
                setRoot: terms.setRoot, valueDigest, fieldSalt: data.fieldSalt, contentRoot: data.contentRoot, schemaId: data.schemaId,
                siblings: terms.siblings, dirs: terms.dirs, validUntil: input.validUntil ?? null
            },
            command: {
                op: 'fieldMembershipWorkflow', predicateAttestationId: row.ID, validUntil: resolveClaimValidUntil(input.validUntil),
                payloadHash, attesterId, fieldKey: terms.fieldKey, contractAddress: input.contractAddress, contractName: input.compiledRef,
                setRoot: terms.setRoot, valueDigest, salt: terms.salt, siblings: terms.siblings, dirs: terms.dirs,
                setSiblings: terms.setSiblings, setDirs: terms.setDirs,
                contentRoot: data.contentRoot?.toLowerCase(), schemaId: data.schemaId?.toLowerCase(), sponsorSessionId: feeSponsor
            } satisfies ContractCommandV1
        }));
    });

    srv.on(proveDocumentIntegrity, async (req) => {
        const data = req.data;
        const input = await readRequestInput(req, () => {
            const action = readPairAction(data);
            return { ...action, allowedMask: readAllowedMask(data.allowedMask, action.pair.schema, action.dims, ACTION_PARAMS) };
        });
        if (!input || !admitClaim(req, input.sessionId)) return;
        const { payloadHashA, pair, allowedMask } = input;

        // Document A is stored in the payloadHash column.
        const attesterIdA = await resolveAttester(req, input.sessionId, data.attesterIdA, Boolean(data.contentRootA));
        if (!attesterIdA) return;
        const attesterIdB = await resolveAttester(req, input.sessionId, pair.attesterIdB ?? attesterIdA, Boolean(data.contentRootB));
        if (!attesterIdB) return;
        const terms = { ...pair, attesterIdB, predicate: 'documentIntegrity' as const, allowedMask };
        const row = claimRow(cds.utils.uuid(), terms, claimOwner(req, input, payloadHashA, attesterIdA), new Date().toISOString());
        return startClaimJob(req, 'proveDocumentIntegrity', input, data, row, (feeSponsor) => ({
            request: {
                payloadHashA, payloadHashB: pair.payloadHashB, attesterIdA, attesterIdB, contractAddress: input.contractAddress,
                predicate: terms.predicate, allowedMask
            },
            idempotencyPayload: {
                payloadHashA, payloadHashB: pair.payloadHashB, attesterIdA, attesterIdB, contractAddress: input.contractAddress,
                predicate: terms.predicate, allowedMask, schema: pair.schema, openingA: pair.openingA, openingB: pair.openingB,
                contentRootA: data.contentRootA?.toLowerCase() ?? null, contentRootB: data.contentRootB?.toLowerCase() ?? null,
                schemaId: data.schemaId?.toLowerCase() ?? null, validUntil: input.validUntil ?? null
            },
            command: {
                op: 'documentIntegrityWorkflow', predicateAttestationId: row.ID, validUntil: resolveClaimValidUntil(input.validUntil),
                payloadHashA, payloadHashB: pair.payloadHashB, attesterIdA, attesterIdB,
                contractAddress: input.contractAddress, contractName: input.compiledRef, allowedMask,
                schema: pair.schema, openingA: pair.openingA, openingB: pair.openingB,
                contentRootA: data.contentRootA?.toLowerCase(), contentRootB: data.contentRootB?.toLowerCase(),
                schemaId: data.schemaId?.toLowerCase(), sponsorSessionId: feeSponsor
            } satisfies ContractCommandV1
        }));
    });

    srv.on(proveDocumentDiff, async (req) => {
        const data = req.data;
        const input = await readRequestInput(req, () => {
            const action = readPairAction(data);
            return { ...action, k: readDiffCount(data.k, action.dims.width, ACTION_PARAMS) };
        });
        if (!input || !admitClaim(req, input.sessionId)) return;
        const { payloadHashA, pair, k } = input;

        const attesterIdA = await resolveAttester(req, input.sessionId, data.attesterIdA, Boolean(data.contentRootA));
        if (!attesterIdA) return;
        const attesterIdB = await resolveAttester(req, input.sessionId, pair.attesterIdB ?? attesterIdA, Boolean(data.contentRootB));
        if (!attesterIdB) return;
        const terms = { ...pair, attesterIdB, predicate: 'documentDiff' as const, k };
        const row = claimRow(cds.utils.uuid(), terms, claimOwner(req, input, payloadHashA, attesterIdA), new Date().toISOString());
        return startClaimJob(req, 'proveDocumentDiff', input, data, row, (feeSponsor) => ({
            request: {
                payloadHashA, payloadHashB: pair.payloadHashB, attesterIdA, attesterIdB, contractAddress: input.contractAddress,
                predicate: terms.predicate, k
            },
            idempotencyPayload: {
                payloadHashA, payloadHashB: pair.payloadHashB, attesterIdA, attesterIdB, contractAddress: input.contractAddress,
                predicate: terms.predicate, k, schema: pair.schema, openingA: pair.openingA, openingB: pair.openingB,
                contentRootA: data.contentRootA?.toLowerCase() ?? null, contentRootB: data.contentRootB?.toLowerCase() ?? null,
                schemaId: data.schemaId?.toLowerCase() ?? null, validUntil: input.validUntil ?? null
            },
            command: {
                op: 'documentDiffWorkflow', predicateAttestationId: row.ID, validUntil: resolveClaimValidUntil(input.validUntil),
                payloadHashA, payloadHashB: pair.payloadHashB, attesterIdA, attesterIdB,
                contractAddress: input.contractAddress, contractName: input.compiledRef, k,
                schema: pair.schema, openingA: pair.openingA, openingB: pair.openingB,
                contentRootA: data.contentRootA?.toLowerCase(), contentRootB: data.contentRootB?.toLowerCase(),
                schemaId: data.schemaId?.toLowerCase(), sponsorSessionId: feeSponsor
            } satisfies ContractCommandV1
        }));
    });

    srv.on(proveClaims, async (req) => {
        const data = req.data;
        const input = await readRequestInput(req, () => {
            const validUntil = readValidUntil(data.validUntil);
            const payloadHash = readHash(data.payloadHash, 'payloadHash');
            if (data.contentRoot && !data.schemaId) throw invalidArgument('schemaId is required when contentRoot is supplied (anchorContentRoot anchors both)');
            const target = readTarget(data);
            if (!data.claims?.length) throw invalidArgument('claims is required');
            // Storing the contentRoot in the same transaction uses one of its calls.
            const maxClaims = data.contentRoot ? MAX_BATCH_CALLS - 1 : MAX_BATCH_CALLS;
            if (data.claims.length > maxClaims) {
                throw invalidArgument(`claims supports at most ${maxClaims} entries per batch` + (data.contentRoot ? ` (the contentRoot anchor occupies one of the ${MAX_BATCH_CALLS} call slots)` : ''));
            }
            const dims = vaultDims(data.contractName);
            return { validUntil, payloadHash, ...target, parsedClaims: data.claims.map((entry, i) => readBatchClaim(entry, i, payloadHash, dims)) };
        });
        if (!input) return;
        const { payloadHash, compiledRef } = input;

        // Build the sets first. Duplicate removal needs the set root, and a value
        // missing from the list must not count against the rate limit.
        let pure: Promise<SetPureCircuits> | undefined;
        const loadPure = () => (pure ??= pureCircuitsLoader(compiledRef));
        const claims = await readRequestInput(req, async () => {
            const built: BatchClaimTerms[] = [];
            for (const [i, c] of input.parsedClaims.entries()) {
                if (c.predicate !== 'setMembership') { built.push(c); continue; }
                const set = await membershipSet(c, loadPure, batchEntryParams(i));
                built.push({ fieldKey: c.fieldKey, salt: c.salt, siblings: c.siblings, dirs: c.dirs, predicate: c.predicate, valueDigest: c.valueDigest, ...set });
            }
            return built;
        });
        if (!claims) return;

        if (rejectIfMainnetBlocked(req)) return;
        const attesterId = await resolveAttester(req, input.sessionId, data.attesterId, Boolean(data.contentRoot));
        if (!attesterId) return;
        // A comparison without `attesterIdB` reads document B under the batch attester. Naming it makes equal claims equal.
        for (const c of claims) {
            if (c.predicate === 'documentIntegrity' || c.predicate === 'documentDiff') c.attesterIdB ??= attesterId;
        }

        // Drop duplicate claims. Proving one twice only costs time.
        // The tuple has the same fields as the claim stored on-chain.
        const seenTuples = new Set<string>();
        const uniqueClaims: BatchClaimTerms[] = [];
        for (const c of claims) {
            const tuple = c.predicate === 'bytesEquality' ? `${c.fieldKey}|eq|${c.expectedDigest}`
                : c.predicate === 'setMembership' ? `${c.fieldKey}|set|${c.setRoot}`
                : c.predicate === 'documentIntegrity' ? `${c.attesterIdB}|${c.payloadHashB}|integ|${c.allowedMask}`
                : c.predicate === 'documentDiff' ? `${c.attesterIdB}|${c.payloadHashB}|diff|${c.k}`
                : `${c.fieldKey}|${c.threshold}|${c.opCode}`;
            if (seenTuples.has(tuple)) continue;
            seenTuples.add(tuple);
            uniqueClaims.push(c);
        }
        const droppedDuplicates = claims.length - uniqueClaims.length;

        // Each claim counts against the rate limit, so a batch cannot bypass it.
        if (!checkRateClass('prove', input.sessionId, req, uniqueClaims.length)) return;

        const insertedAt = new Date().toISOString();
        const rowedClaims: BatchClaimCommand[] = uniqueClaims.map(c => ({ ...c, predicateAttestationId: cds.utils.uuid() }));
        const owner = claimOwner(req, input, payloadHash, attesterId);
        const insertRows = INSERT.into(PredicateAttestations).entries(rowedClaims.map(c => claimRow(c.predicateAttestationId, c, owner, insertedAt)));

        return runSubmission(req, async () => {
            const facadeCfg = facadeConfigFromEnv();
            await contractResolver(compiledRef);
            await walletFactory({ sessionId: input.sessionId, db, facadeConfig: facadeCfg, expectedUserId: req.user?.id });
            const sponsor = await resolveSponsorForRequest(req, data.sponsorSessionId);

            const publicClaims = rowedClaims.map((c): IssuedClaim => {
                const { fieldKey, threshold, unit, expectedDigest, setRoot, payloadHashB, allowedMask, k } = claimColumns(c);
                return { predicateAttestationId: c.predicateAttestationId, fieldKey, predicate: c.predicate, threshold, unit, expectedDigest, setRoot, payloadHashB, allowedMask, k };
            });
            const job = await startJobWithRows(db, PredicateAttestations, rowedClaims.map(c => c.predicateAttestationId), insertRows, () => startJob({
                kind: 'proveClaims',
                sessionId: input.sessionId,
                idempotencyKey: data.idempotencyKey,
                request: {
                    payloadHash,
                    attesterId,
                    contractAddress: input.contractAddress,
                    claimCount: rowedClaims.length,
                    claims: publicClaims,
                    feeSponsor: sponsor?.sponsorSessionId ?? null
                },
                idempotencyPayload: {
                    payloadHash,
                    attesterId,
                    contractAddress: input.contractAddress,
                    contentRoot: data.contentRoot?.toLowerCase() ?? null,
                    schemaId: data.schemaId?.toLowerCase() ?? null,
                    claims: uniqueClaims.map((claim) => {
                        const c: ClaimFields = claim;
                        return {
                            fieldKey: c.fieldKey, predicate: c.predicate, threshold: c.threshold, unit: c.unit ?? null,
                            value: c.value, expectedDigest: c.expectedDigest,
                            setRoot: c.setRoot, valueDigest: c.valueDigest,
                            salt: c.salt, siblings: c.siblings, dirs: c.dirs,
                            payloadHashB: c.payloadHashB, attesterIdB: c.attesterIdB === attesterId ? undefined : c.attesterIdB, allowedMask: c.allowedMask, k: c.k,
                            schema: c.schema, openingA: c.openingA, openingB: c.openingB
                        };
                    }),
                    validUntil: input.validUntil ?? null,
                    feeSponsor: sponsor?.sponsorSessionId ?? null
                },
                requestedBy: req.user?.id,
                grantId: req.agentGrant?.ID,
                commandVersion: 1,
                encryptCommand: true,
                command: {
                    op: 'fieldPredicateBatchWorkflow', validUntil: resolveClaimValidUntil(input.validUntil),
                    payloadHash,
                    attesterId,
                    contractAddress: input.contractAddress,
                    contractName: compiledRef,
                    contentRoot: data.contentRoot?.toLowerCase(), schemaId: data.schemaId?.toLowerCase(),
                    claims: rowedClaims,
                    sponsorSessionId: sponsor?.sponsorSessionId
                } satisfies ContractCommandV1
            }));

            // A repeated request reuses the first job and returns its rows.
            const stableClaims = job.deduplicated
                ? (job.originalRequest?.claims ?? publicClaims)
                : publicClaims;
            return {
                jobId: job.jobId, status: job.status,
                claims: stableClaims,
                droppedDuplicates
            };
        });
    });

    srv.on(verifyPredicateAttestation, async (req) => {
        const { predicateAttestationId } = req.data;
        if (!predicateAttestationId) return req.reject(400, 'predicateAttestationId is required');
        if (!checkRateClass('read', 'read', req)) return;

        const row: PredicateAttestation | null | undefined = await db.run(
            SELECT.one.from(PredicateAttestations).where({ ID: predicateAttestationId })
        );
        if (!row) return req.reject(404, `PredicateAttestation ${predicateAttestationId} not found`);

        const provenOk = Boolean(row.provenTxHash);
        // Inclusion in a block is only reported. The verdict comes from the live state,
        // because a claim can expire or be removed after it landed.
        let included = false;
        if (provenOk) {
            included = await landedOnChain(db, row.provenTxHash);
        }

        const rowNetwork = isNightgateNetwork(row.network) ? row.network : undefined;
        let stateChecked = false;
        let current = false;
        if (liveProviderConfigured(rowNetwork) && row.contractAddress && row.payloadHash) {
            const reading = await runVerify(req, () => verifyPredicateViaState(row));
            stateChecked = reading !== null;
            current = reading === true;
        }

        // A field the predicate does not use is null, never 0 or empty text: both would read as a claim.
        const kind = parsePredicate(row.predicate)?.kind;
        const twoDocuments = kind === 'integrity' || kind === 'diff';
        return {
            verified: stateChecked && current,
            included,
            stateChecked,
            contractAddress: row.contractAddress ?? null,
            attesterId: row.attesterId ?? null,
            payloadHash: row.payloadHash ?? null,
            fieldKey: row.fieldKey ?? null,
            predicate: row.predicate ?? null,
            threshold: kind === 'numeric' ? row.threshold ?? null : null,
            unit: kind === 'numeric' ? row.unit ?? null : null,
            expectedDigest: kind === 'equality' ? row.expectedDigest ?? null : null,
            setRoot: kind === 'membership' ? row.setRoot ?? null : null,
            attesterIdB: twoDocuments ? row.attesterIdB ?? null : null,
            payloadHashB: twoDocuments ? row.payloadHashB ?? null : null,
            // Some database drivers return Integer64 columns as strings.
            allowedMask: kind === 'integrity' && row.allowedMask !== null && row.allowedMask !== undefined ? coerceMask(row.allowedMask) : null,
            k: kind === 'diff' ? row.k ?? null : null,
            provenTxHash: row.provenTxHash ?? null,
            provenAt: row.provenAt ?? null
        };
    });
}
