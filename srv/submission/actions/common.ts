// Shared helpers, command types and rate limits for the submission handlers.
// SPDX-License-Identifier: Apache-2.0
import cds from '@sap/cds';
import { Documents, PredicateAttestations, Transactions, TransactionIdentifiers, TransactionResults, type Transaction, type TransactionResult } from '#cds-models/midnight';
import { getArtifactGenerationDigest } from '../contract-registry';
import { resolveNightgateRuntimeConfig, getNightgateConfig, mainnetSubmissionBlockReason } from '../../utils/nightgate-config';
import { WorkflowReconciliationRequiredError, type StartJobResult } from '../background-jobs';
import { UINT64_MAX, integerFormProblem, type ClaimPredicate } from '../verify-state';
import { effectiveSponsorPolicy, getGlobalSponsorPolicy, type SponsorPolicy } from '../sponsor-policy';
import { currentGrantPolicy, consumeValueBudget, refundValueBudget } from '../../sessions/agent-grants';

import { configInt } from '../../utils/config';
import type { DbRunner, TxCapableDb } from '../../utils/db-types';
import type { ActionRequest, Request } from '@sap/cds';
import { isNightgateError, NightgateError, errorMessage } from '../../utils/errors';
import { bareHex, HEX64_RE } from '../../utils/hex-patterns';
import { withLockContentionRetry } from '../db-write-retry';
const { DELETE, SELECT } = cds.ql;

/**
 * Records a workflow step whose transaction is already on chain. If the write keeps failing, the parent job is parked and its re-run repeats only this write.
 */
export async function recordProven(parentJobId: string, txHash: string, write: () => Promise<unknown>): Promise<void> {
    try {
        await withLockContentionRetry(`recordProven(${parentJobId})`, write);
    } catch (err) {
        throw new WorkflowReconciliationRequiredError(
            `Workflow step of job ${parentJobId} is on chain (${txHash}) but recording it failed: ${errorMessage(err)}`
        );
    }
}

/** Reads the sponsor policy when the job runs, so a revoked grant or a tightened policy also applies to queued jobs. */
export async function liveSponsorPolicyForJob(db: DbRunner, command: { grantId?: string | null }): Promise<SponsorPolicy> {
    const grant = command.grantId ? await currentGrantPolicy(db, command.grantId) : null;
    if (command.grantId && !grant) {
        throw new NightgateError('AGENT_GRANT_REVOKED', `agent grant ${command.grantId} is revoked; nothing was sponsored`);
    }
    return effectiveSponsorPolicy(getGlobalSponsorPolicy(), grant);
}

/** The vault contract only accepts a `valid_until` after the block time and at most 5 years ahead. */
export const CLAIM_MAX_LIFETIME_S = 5 * 365 * 24 * 60 * 60;
export function claimDefaultLifetimeS(): number {
    const configured = configInt('NIGHTGATE_CLAIM_LIFETIME_S') ?? 365 * 24 * 60 * 60;
    return Math.min(configured, CLAIM_MAX_LIFETIME_S - 60);
}
/** The expiry of a claim as UNIX seconds: the caller's value, else now plus the default lifetime.
 *  A job stores this value in its command, so every run of the job proves the same expiry. */
export function resolveClaimValidUntil(requested?: number): number {
    return requested ?? Math.floor(Date.now() / 1000) + claimDefaultLifetimeS();
}
export function claimValidUntil(requested?: number): bigint {
    return BigInt(resolveClaimValidUntil(requested));
}
/** Reads an optional caller `validUntil`, a timestamp, as the UNIX seconds the circuit takes. On bad input it returns the error text for a 400. */
export function parseValidUntil(raw: unknown): { validUntil?: number; error?: string } {
    if (raw === undefined || raw === null || raw === '') return {};
    const ms = raw instanceof Date ? raw.getTime() : typeof raw === 'string' ? Date.parse(raw) : NaN;
    if (!Number.isFinite(ms)) return { error: 'validUntil must be a timestamp (ISO 8601)' };
    const v = Math.floor(ms / 1000);
    const now = Math.floor(Date.now() / 1000);
    if (v <= now + 60) return { error: 'validUntil must lie at least a minute in the future' };
    if (v > now + CLAIM_MAX_LIFETIME_S) return { error: 'validUntil may lie at most five years ahead; the vault refuses longer claims' };
    return { validUntil: v };
}

/** Private proof inputs for one circuit call. Proofs that compare two documents use `docPair` and omit `siblings` and `dirs`. */
export type MerkleProofBundle = {
    fieldValue?: string;
    /** Salt of the field, 64 hex chars. Every single-field proof needs it. */
    fieldSalt?: string;
    fieldDigest?: string;
    siblings?: string[];
    dirs?: boolean[];
    setProof?: { siblings: string[]; dirs: boolean[] };
    docPair?: DocPairBundle;
};

/** Same shape as in document-proof.ts. */
export type SchemaSlotWire = { fieldKey: string; kind: number; scale: string };
/** The private field values of one document, used to prove a comparison of two documents. */
export type OpeningWire = { saltSeed: string; slots: Array<{ present: boolean; value?: string; valueDigest?: string }> };

export type DocPairBundle = {
    schema?: SchemaSlotWire[]; openingA?: OpeningWire; openingB?: OpeningWire;
};

export type BatchClaimCommand = {
    predicateAttestationId: string; predicate: ClaimPredicate; unit?: string;
    validUntil?: number;
    /** Missing only for the claims that compare two documents. */
    fieldKey?: string;
    /** Salt of the field. Required for single-field claims. */
    salt?: string;
    // numeric ('lessOrEqual' | 'greaterOrEqual')
    threshold?: string; opCode?: number; value?: string;
    // 'bytesEquality'
    expectedDigest?: string;
    // 'setMembership'
    setRoot?: string; valueDigest?: string; setSiblings?: string[]; setDirs?: boolean[];
    // 'documentIntegrity' and 'documentDiff'. Document A is the batch payloadHash.
    payloadHashB?: string; attesterIdB?: string; allowedMask?: number; k?: number;
    schema?: SchemaSlotWire[]; openingA?: OpeningWire; openingB?: OpeningWire;
    siblings?: string[]; dirs?: boolean[];
};

export type ContractCommandV1 =
    | { op: 'deploy'; contractName: string; initialPrivateState: unknown; sponsorSessionId?: string; recoveryId?: string }
    | { op: 'call'; contractAddress: string; circuit: string; contractName: string; args: unknown[]; initialPrivateState?: unknown; sponsorSessionId?: string; merkleProof?: MerkleProofBundle; mintedTokenType?: string }
    | { op: 'callBatch'; contractAddress: string; calls: Array<{ circuit: string; args: unknown[]; merkleProof?: MerkleProofBundle }>; contractName: string; initialPrivateState?: unknown; sponsorSessionId?: string; merkleProof?: MerkleProofBundle; independentCalls?: boolean; orderedPrefix?: number }
    | { op: 'fieldPredicateWorkflow'; predicateAttestationId: string; validUntil?: number; payloadHash: string; attesterId: string; fieldKey: string; contractAddress: string; contractName: string; predicate: string; threshold: string; opCode: number; unit?: string; value: string; salt: string; siblings: string[]; dirs: boolean[]; contentRoot?: string; schemaId?: string; sponsorSessionId?: string }
    | { op: 'fieldEqualityWorkflow'; predicateAttestationId: string; validUntil?: number; payloadHash: string; attesterId: string; fieldKey: string; contractAddress: string; contractName: string; expectedDigest: string; salt: string; siblings: string[]; dirs: boolean[]; contentRoot?: string; schemaId?: string; sponsorSessionId?: string }
    | { op: 'fieldMembershipWorkflow'; predicateAttestationId: string; validUntil?: number; payloadHash: string; attesterId: string; fieldKey: string; contractAddress: string; contractName: string; setRoot: string; valueDigest: string; salt: string; siblings: string[]; dirs: boolean[]; setSiblings: string[]; setDirs: boolean[]; contentRoot?: string; schemaId?: string; sponsorSessionId?: string }
    | { op: 'fieldPredicateBatchWorkflow'; payloadHash: string; attesterId: string; validUntil?: number; contractAddress: string; contractName: string; contentRoot?: string; schemaId?: string; claims: BatchClaimCommand[]; sponsorSessionId?: string }
    | { op: 'documentIntegrityWorkflow'; predicateAttestationId: string; validUntil?: number; payloadHashA: string; payloadHashB: string; attesterIdA: string; attesterIdB: string; contractAddress: string; contractName: string; allowedMask: number; schema: SchemaSlotWire[]; openingA: OpeningWire; openingB: OpeningWire; contentRootA?: string; contentRootB?: string; schemaId?: string; sponsorSessionId?: string }
    | { op: 'documentDiffWorkflow'; predicateAttestationId: string; validUntil?: number; payloadHashA: string; payloadHashB: string; attesterIdA: string; attesterIdB: string; contractAddress: string; contractName: string; k: number; schema: SchemaSlotWire[]; openingA: OpeningWire; openingB: OpeningWire; contentRootA?: string; contentRootB?: string; schemaId?: string; sponsorSessionId?: string }
    | { op: 'anchorDocument'; anchorId: string; payloadHash: string; metadataHash: string; attesterId?: string; contractAddress: string; contractName: string; sponsorSessionId?: string }
    | { op: 'grantDisclosure'; disclosureGrantId: string; payloadHash: string; attesterId: string; grantee: string; level: number; contractAddress: string; contractName: string; sponsorSessionId?: string }
    | { op: 'revokeDisclosure'; payloadHash: string; attesterId: string; grantee: string; contractAddress: string; contractName: string; sponsorSessionId?: string }
    | { op: 'registerDocument'; documentId: string; ownerId: string; mode?: number; contractAddress: string; contractName: string; sponsorSessionId?: string }
    // Retract mode 0 removes the owner's own attestation. attesterId is the session's and is used for the local database update.
    // Mode 1 removes an expired claim.
    | { op: 'retract'; mode: number; key: string; attesterId?: string; contractAddress: string; contractName: string; sponsorSessionId?: string }
    | { op: 'buildSponsorable'; contractAddress: string; circuit: string; contractName: string; args: unknown[]; sponsorSessionId?: never };

/**
 * A command plus the digest of the contract build it was made for. The name can later point to another build, so the digest is checked before running.
 */
export type ContractCommandV1WithProvenance = ContractCommandV1 & { artifactDigest?: string };

/** The command a sponsor job stores. The executor reads the policy again when it runs. */
export type SponsorJobCommand = Partial<Pick<SponsorPolicy, 'allowedContracts' | 'allowedCircuits' | 'allowDeploy' | 'ownContracts' | 'allowedTokenTypes' | 'allowUnshieldedOffers' | 'allowedUnshieldedTokenTypes'>> & {
    sponsorSessionId: string;
    grantId?: string;
} & (
    | { op: 'sponsorFinalized'; finalizedTxB64: string; unboundTxB64?: never; swap?: never; transfer?: never }
    | { op: 'sponsorUnbound'; unboundTxB64?: string; swap?: { makerHalfB64: string; takerHalfB64: string; offerId?: string }; transfer?: { txB64: string; tokenType: string; amount: string } }
);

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

/** The `args` JSON of a contract call: the array, or what is wrong with it. An absent value is no arguments. */
export function readArgsJson(args: string | null | undefined): unknown[] | string {
    if (!args) return [];
    try {
        const v = JSON.parse(args);
        return Array.isArray(v) ? v : 'args must be a JSON array';
    } catch {
        return 'args must be valid JSON';
    }
}

export const VALUE_EXCEEDS = 'exceeds Uint<64>';

export interface InclusionPath { siblings: string[]; dirs: boolean[] }

/** A 32-byte hash as bare lowercase hex, or undefined when `value` is none. A caller may write it with `0x` and in either case. */
export function readHash32(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const bare = bareHex(value);
    return HEX64_RE.test(bare) ? bare : undefined;
}

/**
 * Checks a fixed-depth Merkle path and returns it with lowercase hashes, or what is wrong. CAP does not check the hex format of `array of Hex64`.
 */
export function readInclusionPath(siblings: unknown, dirs: unknown, depth: number, names: { siblings: string; dirs: string }): InclusionPath | string {
    const sibs = siblings ?? [];
    const ds = dirs ?? [];
    if (!Array.isArray(sibs) || sibs.length !== depth) return `${names.siblings} must be an array of ${depth} hashes`;
    if (!Array.isArray(ds) || ds.length !== depth) return `${names.dirs} must be an array of ${depth} booleans`;
    const hashes = sibs.map(readHash32);
    if (hashes.some(h => h === undefined)) return `${names.siblings} entries must be 64 hex chars (32 bytes)`;
    // Only real booleans. Boolean("false") is true and would give a wrong path.
    if (ds.some(d => typeof d !== 'boolean')) return `${names.dirs} entries must be booleans`;
    return { siblings: hashes as string[], dirs: ds as boolean[] };
}

/** `readInclusionPath` for a request: on bad input it rejects with 400 and returns null. */
export function parseInclusionPath(
    req: ActionRequest<unknown, unknown>, siblings: unknown, dirs: unknown, depth: number, names: { siblings: string; dirs: string }
): InclusionPath | null {
    const path = readInclusionPath(siblings, dirs, depth, names);
    if (typeof path === 'string') { req.reject(400, path); return null; }
    return path;
}

/** `readInclusionPath` that throws the problem, for checks inside a parse loop. */
export function inclusionPathOrThrow(siblings: unknown, dirs: unknown, depth: number, names: { siblings: string; dirs: string }): InclusionPath {
    const path = readInclusionPath(siblings, dirs, depth, names);
    if (typeof path === 'string') throw new Error(path);
    return path;
}

export function validateSchemaSlots(schema: unknown, name: string, width = 16): SchemaSlotWire[] {
    if (!Array.isArray(schema) || schema.length !== width) {
        throw new Error(`${name} must be an array of exactly ${width} slot descriptors`);
    }
    return schema.map((entry: unknown, i: number) => {
        if (!entry || typeof entry !== 'object') throw new Error(`${name}[${i}] must be an object`);
        const d = entry as Record<string, unknown>;
        const fieldKey = readHash32(d.fieldKey);
        if (!fieldKey) throw new Error(`${name}[${i}].fieldKey must be 64 hex chars (32 bytes)`);
        if (d.kind !== 0 && d.kind !== 1 && d.kind !== 2) {
            throw new Error(`${name}[${i}].kind must be 0 (uint), 1 (bytes) or 2 (padding)`);
        }
        let scaleBig: bigint;
        try { scaleBig = BigInt((d.scale ?? '0') as string | number | bigint); } catch { throw new Error(`${name}[${i}].scale must be an integer (decimal string)`); }
        if (scaleBig < 0n || scaleBig > UINT64_MAX) throw new Error(`${name}[${i}].scale must fit Uint<64>`);
        return { fieldKey, kind: d.kind, scale: scaleBig.toString() };
    });
}

export function validateOpening(opening: unknown, name: string, width = 16): OpeningWire {
    if (!opening || typeof opening !== 'object') throw new Error(`${name} must be an object`);
    const o = opening as Record<string, unknown>;
    const saltSeed = readHash32(o.saltSeed);
    if (!saltSeed) throw new Error(`${name}.saltSeed must be 64 hex chars (32 bytes)`);
    if (!Array.isArray(o.slots) || o.slots.length !== width) {
        throw new Error(`${name}.slots must be an array of exactly ${width} slot openings`);
    }
    const slots = o.slots.map((entry: unknown, i: number) => {
        if (!entry || typeof entry !== 'object') throw new Error(`${name}.slots[${i}] must be an object`);
        const s = entry as Record<string, unknown>;
        if (typeof s.present !== 'boolean') throw new Error(`${name}.slots[${i}].present must be a boolean`);
        const out: { present: boolean; value?: string; valueDigest?: string } = { present: s.present };
        if (s.value !== undefined) {
            let v: bigint;
            try { v = BigInt(s.value as string | number | bigint); } catch { throw new Error(`${name}.slots[${i}].value must be an integer (decimal string)`); }
            if (v < 0n || v > UINT64_MAX) throw new Error(`${name}.slots[${i}].value must fit Uint<64>`);
            out.value = v.toString();
        }
        if (s.valueDigest !== undefined) {
            out.valueDigest = readHash32(s.valueDigest);
            if (!out.valueDigest) throw new Error(`${name}.slots[${i}].valueDigest must be 64 hex chars (32 bytes)`);
        }
        if (s.present && out.value === undefined && out.valueDigest === undefined) {
            throw new Error(`${name}.slots[${i}]: a present slot needs value or valueDigest`);
        }
        return out;
    });
    return { saltSeed, slots };
}

/** True when the mask lets every real field change, so the claim is empty. The circuit rejects that, so callers answer 400 before proving. */
export function isVacuousMask(allowedMask: number, schema: SchemaSlotWire[]): boolean {
    return schema.every((s, i) => s.kind === 2 || (allowedMask & (1 << i)) !== 0);
}


/** Checks the schema and both document openings. On bad input it rejects with 400 and returns null. */
export function parseDocPairInputs(
    req: ActionRequest<unknown, unknown>,
    schema: unknown,
    openingA: unknown,
    openingB: unknown,
    width = 16
): { schema: SchemaSlotWire[]; openingA: OpeningWire; openingB: OpeningWire } | null {
    try {
        return {
            schema: validateSchemaSlots(schema, 'schema', width),
            openingA: validateOpening(openingA, 'openingA', width),
            openingB: validateOpening(openingB, 'openingB', width)
        };
    } catch (e: unknown) {
        req.reject(400, errorMessage(e));
        return null;
    }
}

/**
 * WalletFacade config. Throws on an invalid network name, because the server keeps running after a failed init and must not fall back to a default network.
 */
export function facadeConfigFromEnv() {
    const nightgateConfig = getNightgateConfig();
    const { network, nodeUrl, submissionEndpoints, invalidNetwork } = resolveNightgateRuntimeConfig(nightgateConfig);
    if (invalidNetwork) {
        throw new Error(
            `Invalid network "${invalidNetwork}"; refusing to submit against the "${network}" fallback. ` +
            `Fix NIGHTGATE_NETWORK / cds.requires.nightgate.network.`);
    }
    return {
        networkId: network,
        indexerHttpUrl: submissionEndpoints.indexerHttpUrl,
        indexerWsUrl: submissionEndpoints.indexerWsUrl,
        proofServerUrl: submissionEndpoints.proofServerUrl,
        relayUrl: nodeUrl
    };
}

export function recordedNetworkId(): string | null {
    try { return facadeConfigFromEnv().networkId ?? null; } catch { return null; }
}

export function artifactDigestOrNull(compiledRef: string): string | null {
    try { return getArtifactGenerationDigest(compiledRef); } catch { return null; }
}

/** Rejects with 403 and returns true when mainnet submission is not allowed. Call it before any work. */
export function rejectIfMainnetBlocked(req: ActionRequest<unknown, unknown>): boolean {
    const reason = mainnetSubmissionBlockReason(getNightgateConfig());
    if (reason) {
        req.reject?.(403, reason);
        return true;
    }
    return false;
}

/**
 * Runs `insertRows`, then starts the job. The rows are removed again when no job starts or a repeated request reuses an earlier job.
 */
export async function startJobWithRows<R extends StartJobResult>(
    db: DbRunner, entity: typeof Documents | typeof PredicateAttestations, ids: string[],
    insertRows: cds.ConstructedQuery<unknown>, start: () => Promise<R>
): Promise<R> {
    await db.run(insertRows);
    // A failed cleanup leaves rows no job refers to. It must not replace the reason no job started, nor fail a repeated request.
    const drop = async (): Promise<void> => {
        try {
            await db.run(DELETE.from(entity).where({ ID: { in: ids } }));
        } catch (err) {
            cds.log('nightgate').warn(`${ids.length} row(s) of a job that did not start were not removed: ${errorMessage(err)}`);
        }
    };
    let job: R;
    try {
        job = await start();
    } catch (err) {
        await drop();
        throw err;
    }
    if (job.deduplicated) await drop();
    return job;
}

/** What a request took from its grant's value budget, so `runSubmission` can give it back when the request started no job. */
const takenValueBudget = new WeakMap<object, Array<() => Promise<void>>>();

/** A grant's value budget takes the amount a call moves out. Calls without a grant have no budget. Returns false after rejecting. */
export async function takeValueBudget(req: Request, db: DbRunner, tokenType: string, amount: bigint): Promise<boolean> {
    const grantId = req.agentGrant?.ID;
    if (!grantId) return true;
    if (!await consumeValueBudget(db, req, String(grantId), tokenType, amount)) return false;
    if (amount > 0n) {
        const giveBack = (): Promise<void> => refundValueBudget(db, String(grantId), tokenType.toLowerCase(), amount);
        takenValueBudget.set(req, [...(takenValueBudget.get(req) ?? []), giveBack]);
    }
    return true;
}

/** A request with a used idempotency key returns the earlier job and starts none, so its take goes back. */
async function returnValueBudgetOfRepeat(req: object, result: unknown): Promise<void> {
    if ((result as { deduplicated?: unknown } | null | undefined)?.deduplicated !== true) return;
    const taken = takenValueBudget.get(req) ?? [];
    takenValueBudget.delete(req);
    for (const giveBack of taken) {
        await giveBack().catch((err: unknown) => cds.log('nightgate').warn(`value budget not returned for a repeated request: ${errorMessage(err)}`));
    }
}

/** Runs `fn` in one transaction of `db`, commit on return and rollback on throw. A test double without `tx` runs it directly. */
export async function runInOneTransaction<T>(db: TxCapableDb, fn: (tx: DbRunner) => Promise<T>): Promise<T> {
    if (typeof db?.tx === 'function') return db.tx(fn);
    return fn(db);
}

export function setRetryAfter(req: ActionRequest<unknown, unknown>, seconds: number): void {
    try { req.http?.res?.set?.('Retry-After', String(seconds)); } catch { /* header is a courtesy */ }
}

export async function runSubmission<T>(req: ActionRequest<unknown, unknown>, op: () => Promise<T>): Promise<T> {
    try {
        const result = await op();
        await returnValueBudgetOfRepeat(req, result);
        return result;
    } catch (err) {
        if (isNightgateError(err)) {
            if (err.code === 'JOB_ADMISSION_BUSY') setRetryAfter(req, (err as { retryAfterSeconds?: number }).retryAfterSeconds ?? 2);
            return req.reject(err);
        }
        const msg = errorMessage(err);
        return req.reject(500, msg);
    }
}

/** The indexed transaction a value names: its ledger hash, its extrinsic hash or one of its identifiers. A row of an older version may hold an identifier where a hash belongs. */
async function indexedTransactionId(db: DbRunner, bare: string): Promise<string | undefined> {
    const byHash: Pick<Transaction, 'ID'> | null | undefined = await db.run(
        SELECT.one.from(Transactions).columns('ID').where`txHash = ${bare} or extrinsicHash = ${bare}`
    );
    if (byHash?.ID) return byHash.ID;
    const byTxId: { transaction_ID?: string | null } | null | undefined = await db.run(
        SELECT.one.from(TransactionIdentifiers).columns('transaction_ID').where({ txId: bare })
    );
    return byTxId?.transaction_ID ?? undefined;
}

/** True when the indexed transaction this hash or identifier names landed with a success outcome. */
export async function landedOnChain(db: DbRunner, txHash: string | null | undefined): Promise<boolean> {
    const bare = bareHex(txHash);
    if (!bare) return false;
    const transactionId = await indexedTransactionId(db, bare);
    if (!transactionId) return false;
    const result: Pick<TransactionResult, 'status' | 'outcomeSource'> | null | undefined = await db.run(
        SELECT.one.from(TransactionResults).columns('status', 'outcomeSource').where({ transaction_ID: transactionId })
    );
    return result?.status === 'SUCCESS' && result?.outcomeSource === 'substrate-system-events';
}
