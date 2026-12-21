// Checks of the terms of one claim, shared by the single prove actions and proveClaims, and the row of a claim.
import type { PredicateAttestation } from '#cds-models/midnight';
import { blake2b256Hex } from '../hashing';
import { membershipPathFor, SET_DEPTH, type MembershipPath, type SetPureCircuits } from '../set-root';
import { allowListProblem } from '../document-proof';
import { UINT64_MAX, VALUE_EXCEEDS, readUnsignedArg, coerceMask, type ClaimPredicate, type ParsedPredicate } from '../verify-state';
import { errorMessage } from '../../utils/errors';
import {
    invalidArgument, readHash32, inclusionPathOrThrow, validateSchemaSlots, validateOpening, isVacuousMask, recordedNetworkId, artifactDigestOrNull,
    type FieldClaim, type DocumentPairClaim, type BatchClaimTerms, type SchemaSlotWire
} from './common';

/** How a refusal names a parameter: by itself in a single action, under its entry in proveClaims. */
export interface ClaimParams {
    name(param: string): string;
    /** A refusal about the claim as a whole. */
    about(message: string): string;
}

export const ACTION_PARAMS: ClaimParams = { name: param => param, about: message => message };

export function batchEntryParams(i: number): ClaimParams {
    return { name: param => `claims[${i}].${param}`, about: message => `claims[${i}]: ${message}` };
}

/** A required 32-byte hash as bare lowercase hex. */
export function readHash(raw: unknown, name: string, hint = ''): string {
    if (raw == null || raw === '') throw invalidArgument(`${name} is required${hint}`);
    const hash = readHash32(raw);
    if (!hash) throw invalidArgument(`${name} must be 64 hex chars (32 bytes)`);
    return hash;
}

function readOptionalHash(raw: unknown, name: string): string | undefined {
    if (raw == null) return undefined;
    const hash = readHash32(raw);
    if (!hash) throw invalidArgument(`${name} must be 64 hex chars (32 bytes)`);
    return hash;
}

function nonEmptyText(raw: unknown): string | undefined {
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

type FieldInput = { fieldKey?: string | null; salt?: string | null; siblings?: unknown; dirs?: unknown };

/** The field key, the salt and the path to the leaf of a claim on one field. */
export function readFieldClaim(input: FieldInput, depth: number, p: ClaimParams, saltName: 'salt' | 'fieldSalt'): FieldClaim {
    const fieldKey = readHash(input.fieldKey, p.name('fieldKey'));
    const salt = readHash(input.salt, p.name(saltName), ' (prepareDocumentProof returns it per field)');
    const path = inclusionPathOrThrow(input.siblings, input.dirs, depth, { siblings: p.name('siblings'), dirs: p.name('dirs') });
    return { fieldKey, salt, siblings: path.siblings, dirs: path.dirs };
}

type NumericPredicate = Extract<ParsedPredicate, { kind: 'numeric' }>;

export function readNumericTerms(input: { value?: unknown; threshold?: unknown; unit?: string | null }, parsed: NumericPredicate, p: ClaimParams) {
    const value = readUnsignedArg(input.value, p.name('value'), UINT64_MAX, VALUE_EXCEEDS);
    if (typeof value === 'string') throw invalidArgument(value);
    const threshold = readUnsignedArg(input.threshold, p.name('threshold'), UINT64_MAX, VALUE_EXCEEDS);
    if (typeof threshold === 'string') throw invalidArgument(threshold);
    return { predicate: parsed.predicate, opCode: parsed.opCode, value: value.toString(), threshold: threshold.toString(), unit: nonEmptyText(input.unit) };
}

/** The digest a bytesEquality claim proves. A value is hashed as the exact string, as prepareDocumentProof hashes text fields. */
export function readExpectedDigest(input: { expectedValue?: string | null; expectedDigest?: string | null }, p: ClaimParams): string {
    const value = nonEmptyText(input.expectedValue);
    const digest = nonEmptyText(input.expectedDigest);
    if ((value === undefined) === (digest === undefined)) throw invalidArgument(p.about('pass exactly one of expectedValue / expectedDigest'));
    return value === undefined ? readHash(digest, p.name('expectedDigest')) : blake2b256Hex(value);
}

/** The terms of a membership claim. The set is an allow-list, or the root of a set with the path to the value. */
export type MembershipTerms = { valueDigest: string } & ({ allowedValues: string[] } | MembershipPath);

type MembershipInput = {
    value?: string | null; valueDigest?: string | null; allowedValues?: string[] | null;
    setRoot?: string | null; setSiblings?: unknown; setDirs?: unknown;
};

export function readMembershipTerms(input: MembershipInput, p: ClaimParams): MembershipTerms {
    const value = nonEmptyText(input.value);
    const digest = nonEmptyText(input.valueDigest);
    if ((value === undefined) === (digest === undefined)) throw invalidArgument(p.about('pass exactly one of value / valueDigest'));
    const valueDigest = value === undefined ? readHash(digest, p.name('valueDigest')) : blake2b256Hex(value);
    const allowedValues = input.allowedValues;
    const hasSetPath = Boolean(input.setRoot || input.setSiblings || input.setDirs);
    if (allowedValues != null && hasSetPath) throw invalidArgument(p.about('pass either allowedValues or setRoot + setSiblings + setDirs, not both'));
    if (allowedValues != null) {
        if (allowedValues.length === 0) throw invalidArgument(`${p.name('allowedValues')} must be a non-empty list of non-empty strings`);
        const problem = allowListProblem(allowedValues, p.name('allowedValues'));
        if (problem) throw invalidArgument(problem);
        return { valueDigest, allowedValues };
    }
    if (!(input.setRoot && input.setSiblings && input.setDirs)) throw invalidArgument(p.about('allowedValues or setRoot + setSiblings + setDirs is required'));
    const setRoot = readHash(input.setRoot, p.name('setRoot'));
    const path = inclusionPathOrThrow(input.setSiblings, input.setDirs, SET_DEPTH, { siblings: p.name('setSiblings'), dirs: p.name('setDirs') });
    return { valueDigest, setRoot, setSiblings: path.siblings, setDirs: path.dirs };
}

/** The set of a membership claim. An allow-list becomes the canonical set with the path to the value. */
export async function membershipSet(terms: MembershipTerms, loadPure: () => Promise<SetPureCircuits>, p: ClaimParams): Promise<MembershipPath> {
    if (!('allowedValues' in terms)) return { setRoot: terms.setRoot, setSiblings: terms.setSiblings, setDirs: terms.setDirs };
    const pure = await loadPure();
    let member: MembershipPath | null;
    try {
        member = membershipPathFor(terms.allowedValues, terms.valueDigest, pure);
    } catch (err) {
        throw invalidArgument(p.about(errorMessage(err)));
    }
    if (!member) throw invalidArgument(p.about('value is not in the allowed list'));
    return member;
}

type DocumentPairInput = { payloadHashB?: string | null; attesterIdB?: string | null; schema?: unknown; openingA?: unknown; openingB?: unknown };

/** Document B of a comparison, the schema both share and both openings. `aName` is the parameter that holds document A. */
export function readDocumentPair(input: DocumentPairInput, payloadHashA: string, aName: string, width: number, p: ClaimParams): DocumentPairClaim {
    const payloadHashB = readHash(input.payloadHashB, p.name('payloadHashB'));
    if (payloadHashB === payloadHashA) throw invalidArgument(`${p.name('payloadHashB')} must differ from ${aName}`);
    return {
        payloadHashB,
        attesterIdB: readOptionalHash(input.attesterIdB, p.name('attesterIdB')),
        schema: validateSchemaSlots(input.schema, p.name('schema'), width),
        openingA: validateOpening(input.openingA, p.name('openingA'), width),
        openingB: validateOpening(input.openingB, p.name('openingB'), width)
    };
}

/** The slots a documentIntegrity claim lets differ. A mask that frees every real slot claims nothing. */
export function readAllowedMask(raw: unknown, schema: SchemaSlotWire[], dims: { width: number; maxMask: number }, p: ClaimParams): number {
    const name = p.name('allowedMask');
    if (raw == null) throw invalidArgument(`${name} is required`);
    const mask = coerceMask(raw);
    if (mask === null || mask < 0 || mask > dims.maxMask) throw invalidArgument(`${name} must be an integer in 0..${dims.maxMask} (packed ${dims.width}-bit slot mask)`);
    if (isVacuousMask(mask, schema)) throw invalidArgument(`${name} frees every real (non-padding) schema slot; the claim would be vacuous`);
    return mask;
}

/** The minimum number of differing slots of a documentDiff claim. */
export function readDiffCount(raw: unknown, width: number, p: ClaimParams): number {
    const name = p.name('k');
    if (raw == null) throw invalidArgument(`${name} is required`);
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > width) throw invalidArgument(`${name} must be an integer in 1..${width} (minimum differing slots)`);
    return raw;
}

/** Every field a claim can carry, each one optional, for code that writes all of them. */
export type ClaimFields = { predicate: ClaimPredicate } & Partial<FieldClaim & DocumentPairClaim & {
    value: string; threshold: string; opCode: 0 | 1; unit: string; expectedDigest: string; valueDigest: string;
    setRoot: string; setSiblings: string[]; setDirs: boolean[]; allowedMask: number; k: number;
}>;

/** The row columns of a claim. A column its predicate does not use is null. */
export function claimColumns(claim: BatchClaimTerms) {
    const c: ClaimFields = claim;
    return {
        fieldKey: c.fieldKey ?? null, op: c.opCode ?? null, threshold: c.threshold ?? null, unit: c.unit ?? null,
        expectedDigest: c.expectedDigest ?? null, setRoot: c.setRoot ?? null, payloadHashB: c.payloadHashB ?? null,
        attesterIdB: c.attesterIdB ?? null, allowedMask: c.allowedMask ?? null, k: c.k ?? null
    };
}

/** Who stores a claim, about which document, in which contract. */
export type ClaimOwner = Pick<PredicateAttestation, 'payloadHash' | 'attesterId' | 'contractAddress' | 'contractName' | 'userId' | 'sessionId'> & { contractName: string };

/** The row of a claim whose proof is not on chain yet. */
export function claimRow(ID: string, claim: BatchClaimTerms, owner: ClaimOwner, createdAt: string) {
    return {
        ID, ...owner, predicate: claim.predicate, ...claimColumns(claim),
        network: recordedNetworkId(), artifactDigest: artifactDigestOrNull(owner.contractName),
        provenTxHash: null, provenAt: null, createdAt, modifiedAt: createdAt
    };
}
