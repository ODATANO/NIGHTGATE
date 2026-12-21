// Verify functions that read the live contract state from the public indexer.
// They never look at the caller, because they are also served anonymously.

import cds, { type ActionRequest } from '@sap/cds';
import { verifyAttestation, verifyDisclosure, verifyPredicate } from '#cds-models/NightgateService';
import type { PredicateAttestation } from '#cds-models/midnight';
import { resolveContract, getContractRegistration, slotWidthOf, type ResolvedContract } from './contract-registry';
import type { readAttestationStateForContract } from './attestation-state';
import type { readPredicateStateForContract } from './predicate-state';
import type { readDisclosureLevelForContract } from './disclosure-grants';
import { readAttestationStateInWorker, readDisclosureLevelInWorker, readPredicateStateInWorker } from '../midnight/decode-worker-client';
import { indexerTipHeight } from '../midnight/public-data-provider';
import { checkRateClass } from '../utils/rate-classes';
import type { ContractProvidersConfig } from '../midnight/providers';
import {
    resolveNightgateRuntimeConfig,
    type NightgateNetwork,
    VALID_NIGHTGATE_NETWORKS,
    isNightgateNetwork,
    resolveOverrideIndexerEndpoints,
    getNightgateConfig
} from '../utils/nightgate-config';
import { errorMessage, isNightgateError } from '../utils/errors';

export const DEFAULT_ATTESTATION_VAULT_REF = 'attestation-vault';

/** The registered contract name a vault call uses: the given one, else the default vault. */
export function vaultRef(compiledRef: string | null | undefined): string {
    return compiledRef?.length ? compiledRef : DEFAULT_ATTESTATION_VAULT_REF;
}

/** Field count, Merkle path depth and largest field mask of a vault contract. JS bit operations work up to 32 bits, so a width of 32 still fits. */
export function vaultDims(compiledRef: string | null | undefined): { width: number; depth: number; maxMask: number } {
    const width = slotWidthOf(getContractRegistration(vaultRef(compiledRef)));
    return { width, depth: Math.log2(width), maxMask: width === 32 ? 0xffffffff : (1 << width) - 1 };
}

// The circuits take Uint<64>. Checking early avoids an unclear failure during proving.
export const UINT64_MAX = (1n << 64n) - 1n;

/** What is wrong with the form of an integer from a request, or null. JSON rounds a number above 2^53 before any handler sees it, so only text carries such a value. */
function integerFormProblem(raw: unknown, name: string): string | null {
    if (typeof raw === 'number' && Number.isInteger(raw) && !Number.isSafeInteger(raw)) {
        return `${name} is above 2^53 as a JSON number, which is rounded on the way; send it as a decimal string`;
    }
    if (typeof raw === 'string' && !/^-?\d+$/.test(raw.trim())) return `${name} must be an integer (decimal string)`;
    return null;
}

/** A non-negative integer argument up to `max`: the value, or what is wrong with it. */
export function readUnsignedArg(raw: unknown, name: string, max: bigint, exceeds: string): bigint | string {
    if (raw === undefined || raw === null || raw === '') return `${name} is required`;
    const form = integerFormProblem(raw, name);
    if (form) return form;
    let n: bigint;
    try { n = BigInt(raw as string | number | bigint); } catch { return `${name} must be an integer (decimal string)`; }
    if (n < 0n) return `${name} must be a non-negative integer`;
    if (n > max) return `${name} ${exceeds}`;
    return n;
}

export const VALUE_EXCEEDS = 'exceeds Uint<64>';

export type PredicateKind = 'numeric' | 'equality' | 'membership' | 'integrity' | 'diff';
export type ClaimPredicate = NonNullable<PredicateAttestation['predicate']>;

type ParsedAs<P extends ClaimPredicate, K extends PredicateKind, Op extends 0 | 1 | null> = { predicate: P; kind: K; opCode: Op };
/** A predicate name with its kind. Only a numeric predicate has an operator code. */
export type ParsedPredicate =
    | ParsedAs<'lessOrEqual', 'numeric', 0> | ParsedAs<'greaterOrEqual', 'numeric', 1>
    | ParsedAs<'bytesEquality', 'equality', null> | ParsedAs<'setMembership', 'membership', null>
    | ParsedAs<'documentIntegrity', 'integrity', null> | ParsedAs<'documentDiff', 'diff', null>;

/** The single parser for predicate names, so an unknown name never yields a wrong claim. */
export function parsePredicate(literal: unknown): ParsedPredicate | null {
    if (literal === 'lessOrEqual') return { predicate: literal, kind: 'numeric', opCode: 0 };
    if (literal === 'greaterOrEqual') return { predicate: literal, kind: 'numeric', opCode: 1 };
    if (literal === 'bytesEquality') return { predicate: literal, kind: 'equality', opCode: null };
    if (literal === 'setMembership') return { predicate: literal, kind: 'membership', opCode: null };
    if (literal === 'documentIntegrity') return { predicate: literal, kind: 'integrity', opCode: null };
    if (literal === 'documentDiff') return { predicate: literal, kind: 'diff', opCode: null };
    return null;
}

/**
 * Reads the mask as a number. CAP returns Integer64 values as strings, and the mask needs Integer64 because bit 31 does not fit Int32. Null when not an integer.
 */
export function coerceMask(raw: unknown): number | null {
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    return typeof n === 'number' && Number.isInteger(n) ? n : null;
}

/** True when an indexer is configured for the requested network. When false, the verify functions answer "not verified" instead of an error. */
export function liveProviderConfigured(networkOverride?: NightgateNetwork): boolean {
    const { network, submissionEndpoints } = resolveNightgateRuntimeConfig(getNightgateConfig());
    if (networkOverride && networkOverride !== network) {
        const eps = resolveOverrideIndexerEndpoints(networkOverride, getNightgateConfig());
        return Boolean(eps.indexerHttpUrl && eps.indexerWsUrl);
    }
    return Boolean(submissionEndpoints.indexerHttpUrl && submissionEndpoints.indexerWsUrl);
}

export function contractProvidersConfigFromEnv(zkConfigPath: string): ContractProvidersConfig {
    const { submissionEndpoints } = resolveNightgateRuntimeConfig(getNightgateConfig());
    return {
        indexerHttpUrl: submissionEndpoints.indexerHttpUrl,
        indexerWsUrl: submissionEndpoints.indexerWsUrl,
        proofServerUrl: submissionEndpoints.proofServerUrl,
        zkConfigPath
    };
}

/**
 * Provider config for a call that names another network. Only the indexer endpoints change, because reading never proves and contracts are the same on every network.
 */
export function contractProvidersConfigForNetwork(
    zkConfigPath: string,
    networkOverride?: NightgateNetwork
): ContractProvidersConfig {
    const base = contractProvidersConfigFromEnv(zkConfigPath);
    if (!networkOverride) return base;
    const { network } = resolveNightgateRuntimeConfig(getNightgateConfig());
    if (networkOverride === network) return base;
    const eps = resolveOverrideIndexerEndpoints(networkOverride, getNightgateConfig());
    return { ...base, indexerHttpUrl: eps.indexerHttpUrl, indexerWsUrl: eps.indexerWsUrl };
}

/** Parses the optional `network` parameter. An unknown value is rejected, never replaced by the default. */
export function parseVerifyNetworkOverride(
    raw: string | null | undefined,
    req: ActionRequest<unknown, unknown>
): { ok: boolean; network?: NightgateNetwork } {
    if (!raw) return { ok: true };
    if (!isNightgateNetwork(raw)) {
        req.reject(400, `network must be one of: ${VALID_NIGHTGATE_NETWORKS.join(', ')}`);
        return { ok: false };
    }
    return { ok: true, network: raw };
}

export interface VerifyStateDeps {
    contractResolver?: typeof resolveContract;
    attestationStateReader?: typeof readAttestationStateForContract;
    predicateStateReader?: typeof readPredicateStateForContract;
    disclosureLevelReader?: typeof readDisclosureLevelForContract;
    /** Runs first; false means the gate already rejected the request. Default: the rate class `verify`. */
    gate?: (req: ActionRequest<unknown, unknown>) => Promise<boolean> | boolean;
}

const VERIFY_RETRY_AFTER_S = 10;

/** Runs a read of contract state. A failed read reaches the caller as its error, with `Retry-After` when a retry helps. */
export async function runVerify<T>(req: ActionRequest<unknown, unknown>, op: () => Promise<T>): Promise<T> {
    try {
        return await op();
    } catch (err) {
        if (isNightgateError(err)) {
            if (err.retryable) req.http?.res?.set?.('Retry-After', String(VERIFY_RETRY_AFTER_S));
            // CAP hides 5xx messages in production. This one says whether a retry helps, so it stays.
            const upstream = { status: err.status, code: err.code, message: err.message, $sanitize: false };
            return req.reject(upstream);
        }
        return req.reject(500, errorMessage(err));
    }
}

/** Registers the state-verification functions on `srv`. */
export function registerVerifyStateHandlers(srv: cds.ApplicationService, deps: VerifyStateDeps = {}): void {
    const contractResolver = deps.contractResolver ?? resolveContract;
    const attestationStateReader = deps.attestationStateReader ?? readAttestationStateInWorker;
    const predicateStateReader = deps.predicateStateReader ?? readPredicateStateInWorker;
    const disclosureLevelReader = deps.disclosureLevelReader ?? readDisclosureLevelInWorker;
    const gate = deps.gate ?? ((req: ActionRequest<unknown, unknown>) => checkRateClass('verify', 'verify', req));

    /** Where a reader finds the contract: its artifact, the indexer of the asked network and that indexer's newest block. */
    type StateSource = Pick<ResolvedContract, 'artifactPath' | 'artifactDigest'> & { contractProvidersConfig: ContractProvidersConfig; tipHeight: number };

    /** Runs `read` on the contract state at the indexer's newest block. Without an indexer for the network the answer is `negative`. */
    async function readState<N, T>(
        req: ActionRequest<unknown, unknown>,
        data: { contractName?: string | null; network?: string | null },
        negative: N,
        read: (source: StateSource) => Promise<T>
    ): Promise<N | T | undefined> {
        const netParsed = parseVerifyNetworkOverride(data.network, req);
        if (!netParsed.ok) return;
        if (!liveProviderConfigured(netParsed.network)) return negative;
        return runVerify(req, async () => {
            const resolved = await contractResolver(vaultRef(data.contractName));
            const contractProvidersConfig = contractProvidersConfigForNetwork(resolved.zkConfigPath, netParsed.network);
            const tipHeight = await indexerTipHeight(contractProvidersConfig.indexerHttpUrl);
            return read({ artifactPath: resolved.artifactPath, artifactDigest: resolved.artifactDigest, contractProvidersConfig, tipHeight });
        });
    }

    srv.on(verifyAttestation, async (req) => {
        if (!(await gate(req))) return;
        const data = req.data;

        const contractAddress = data.contractAddress;
        if (!contractAddress) return req.reject(400, 'contractAddress is required');
        // With a documentId, a given payloadHash or attesterId must match the document's attestation.
        if (!data.documentId && !(data.attesterId && data.payloadHash)) {
            return req.reject(400, 'attesterId and payloadHash (the record), or documentId (a bound document id), are required');
        }
        const NEGATIVE = { verified: false, attested: false, contentRootOk: false, schemaOk: false, bindingRegistered: false, attesterId: null, payloadHash: null, recordKey: null, documentId: null, blockHeight: null };

        return readState(req, data, NEGATIVE, async (source) => {
            const blockHeight = source.tipHeight;
            const state = await attestationStateReader({
                contractAddress,
                attesterId: data.attesterId ? data.attesterId.toLowerCase() : undefined,
                payloadHash: data.payloadHash ? data.payloadHash.toLowerCase() : undefined,
                documentId: data.documentId ? data.documentId.toLowerCase() : undefined,
                contentRoot: data.contentRoot ?? undefined,
                schemaId: data.schemaId ?? undefined,
                ...source
            });

            if (!state) return { ...NEGATIVE, blockHeight };

            const verified = state.attested
                && (data.contentRoot ? state.contentRootOk : true)
                && (data.schemaId ? state.schemaOk : true);
            return {
                verified,
                attested: state.attested,
                contentRootOk: state.contentRootOk,
                schemaOk: state.schemaOk,
                bindingRegistered: state.bindingRegistered,
                attesterId: state.attesterId,
                payloadHash: state.payloadHash,
                recordKey: state.recordKey,
                documentId: state.documentId,
                blockHeight
            };
        });
    });

    srv.on(verifyPredicate, async (req) => {
        if (!(await gate(req))) return;
        const data = req.data;

        const { contractAddress, attesterId, payloadHash } = data;
        if (!contractAddress) return req.reject(400, 'contractAddress is required');
        if (!attesterId) return req.reject(400, 'attesterId is required (the attester whose record carries the claim)');
        if (!payloadHash) return req.reject(400, 'payloadHash is required');

        const parsed = parsePredicate(data.predicate);
        if (!parsed) return req.reject(400, "predicate must be 'lessOrEqual', 'greaterOrEqual', 'bytesEquality', 'setMembership', 'documentIntegrity' or 'documentDiff'");

        // The claim is looked up from these inputs, so a bad input would just answer false.
        // Validate them per predicate kind to give a clear error instead.
        let thresholdBig: bigint | undefined;
        let op: number | undefined;
        let expectedDigest: string | undefined;
        let setRoot: string | undefined;
        let payloadHashB: string | undefined;
        let allowedMask: number | undefined;
        let k: number | undefined;
        if (parsed.kind === 'integrity' || parsed.kind === 'diff') {
            const { width: verifyWidth, maxMask: verifyMaxMask } = vaultDims(data.contractName);
            if (!data.payloadHashB) {
                return req.reject(400, `payloadHashB is required for predicate '${data.predicate}'`);
            }
            payloadHashB = data.payloadHashB.toLowerCase();
            if (parsed.kind === 'integrity') {
                const coerced = data.allowedMask === undefined || data.allowedMask === null
                    ? null
                    : coerceMask(data.allowedMask);
                if (coerced === null || coerced < 0 || coerced > verifyMaxMask) {
                    return req.reject(400, `allowedMask (integer 0..${verifyMaxMask}) is required for predicate 'documentIntegrity'`);
                }
                allowedMask = coerced;
            } else {
                if (data.k === undefined || data.k === null || !Number.isInteger(data.k) || data.k < 1 || data.k > verifyWidth) {
                    return req.reject(400, `k (integer 1..${verifyWidth}) is required for predicate 'documentDiff'`);
                }
                k = data.k;
            }
        } else if (parsed.kind === 'numeric') {
            if (!data.fieldKey) return req.reject(400, `fieldKey is required for predicate '${data.predicate}'`);
            const threshold = readUnsignedArg(data.threshold, 'threshold', UINT64_MAX, VALUE_EXCEEDS);
            if (typeof threshold === 'string') return req.reject(400, threshold);
            thresholdBig = threshold;
            op = parsed.opCode;
        } else if (parsed.kind === 'equality') {
            if (!data.fieldKey) return req.reject(400, "fieldKey is required for predicate 'bytesEquality'");
            if (!data.expectedDigest) {
                return req.reject(400, "expectedDigest is required for predicate 'bytesEquality'");
            }
            expectedDigest = data.expectedDigest.toLowerCase();
        } else {
            if (!data.fieldKey) return req.reject(400, "fieldKey is required for predicate 'setMembership'");
            if (!data.setRoot) {
                return req.reject(400, "setRoot is required for predicate 'setMembership'");
            }
            setRoot = data.setRoot.toLowerCase();
        }

        const NEGATIVE = { verified: false, proven: false, blockHeight: null };

        return readState(req, data, NEGATIVE, async (source) => {
            const proven = await predicateStateReader({
                contractAddress,
                attesterId: attesterId.toLowerCase(),
                payloadHash: payloadHash.toLowerCase(),
                attesterIdB: data.attesterIdB ? data.attesterIdB.toLowerCase() : undefined,
                fieldKey: data.fieldKey ? data.fieldKey.toLowerCase() : undefined,
                threshold: thresholdBig,
                op,
                expectedDigest,
                setRoot,
                payloadHashB,
                allowedMask,
                k,
                slotWidth: vaultDims(data.contractName).width,
                ...source
            });

            return { verified: proven === true, proven: proven === true, blockHeight: source.tipHeight };
        });
    });

    srv.on(verifyDisclosure, async (req) => {
        if (!(await gate(req))) return;
        const data = req.data;

        const { contractAddress, attesterId, payloadHash, grantee } = data;
        if (!contractAddress) return req.reject(400, 'contractAddress is required');
        if (!attesterId) return req.reject(400, 'attesterId is required (the attester whose record carries the grant)');
        if (!payloadHash) return req.reject(400, 'payloadHash is required');
        if (!grantee) return req.reject(400, 'grantee is required');

        const minLevel = data.minLevel ?? 0;

        const NEGATIVE = { verified: false, granted: false, level: null, blockHeight: null };

        return readState(req, data, NEGATIVE, async (source) => {
            const blockHeight = source.tipHeight;
            const level = await disclosureLevelReader({
                contractAddress,
                attesterId: attesterId.toLowerCase(),
                payloadHash: payloadHash.toLowerCase(),
                grantee: grantee.toLowerCase(),
                ...source
            });

            if (level === null) return { ...NEGATIVE, blockHeight };
            return { verified: level >= minLevel, granted: true, level, blockHeight };
        });
    });
}
