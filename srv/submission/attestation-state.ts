// Reads an attestation directly from the live vault contract, by attester id plus payload hash or by a document id bound to it.
// Decoding the state runs in wasm, so this module does not import `@sap/cds` and runs in the decode worker.
import { bytesToHex, hexToBytes } from '../utils/hex';
import { importArtifact } from './artifact-import';
import { buildPublicDataProvider, queryLedger9ContractStateAtTip } from '../midnight/public-data-provider';
import { computeRecordKey, refusedByRuntime, type ContractArtifact } from './predicate-state';

export interface AttestationRecord {
    payload_hash: Uint8Array;
    metadata_hash: Uint8Array;
    owner: Uint8Array;
    document_id: Uint8Array;
}

export interface AttestationLedger {
    attestations:      { member(key: Uint8Array): boolean; lookup(key: Uint8Array): AttestationRecord };
    content_anchors:   { member(key: Uint8Array): boolean; lookup(key: Uint8Array): { root: Uint8Array; schema: Uint8Array } };
    document_bindings: { member(key: Uint8Array): boolean; lookup(key: Uint8Array): Uint8Array };
    document_owners:   { member(key: Uint8Array): boolean; lookup(key: Uint8Array): Uint8Array };
}

/** Hex fields are null when absent. The *Ok flags are false when no value was given to compare. */
export interface AttestationStateResult {
    attested: boolean;
    contentRootOk: boolean;
    schemaOk: boolean;
    /** The document id is registered to this attester. An unregistered id can be taken by anyone first. */
    bindingRegistered: boolean;
    attesterId: string | null;
    payloadHash: string | null;
    /** Key of the attestation entry. Null when the document id was not found. */
    recordKey: string | null;
    documentId: string | null;
    contentRoot: string | null;
    schemaId: string | null;
}

export interface ReadAttestationStateDeps {
    contractAddress: string;
    attesterId?: string;
    payloadHash?: string;
    /** Finds the attestation through the contract's `document_bindings` map. */
    documentId?: string;
    contentRoot?: string;
    schemaId?: string;
    ledger: (state: unknown) => AttestationLedger;
    queryContractState: (contractAddress: string) => Promise<{ data?: unknown } | null>;
}

const ZERO_ID = '00'.repeat(32);

/**
 * A given payloadHash or attesterId must match the attestation found. Null when the contract has no state, so callers answer "not found" instead of a server error.
 */
export async function readAttestationState(
    deps: ReadAttestationStateDeps
): Promise<AttestationStateResult | null> {
    if (!deps.documentId && !(deps.attesterId && deps.payloadHash)) {
        throw new Error('attesterId and payloadHash, or documentId, are required');
    }
    const state = await deps.queryContractState(deps.contractAddress.toLowerCase());
    if (!state) return null;

    const led = deps.ledger(state.data ?? state);
    // An artifact without the map is not a vault.
    if (!(led as Partial<AttestationLedger>).attestations) return null;

    let recordKey: string | null = null;
    if (deps.documentId) {
        const id = hexToBytes(deps.documentId);
        if (led.document_bindings.member(id)) recordKey = bytesToHex(led.document_bindings.lookup(id));
    } else {
        recordKey = await computeRecordKey(deps.attesterId!, deps.payloadHash!);
    }
    const negative: AttestationStateResult = {
        attested: false, contentRootOk: false, schemaOk: false, bindingRegistered: false,
        attesterId: null, payloadHash: null, recordKey, documentId: null, contentRoot: null, schemaId: null
    };
    if (!recordKey) return negative;
    const key = hexToBytes(recordKey);
    if (!led.attestations.member(key)) return negative;
    const record = led.attestations.lookup(key);
    const payloadHash = bytesToHex(record.payload_hash);
    if (deps.payloadHash && payloadHash !== deps.payloadHash.toLowerCase()) return negative;
    if (deps.attesterId && bytesToHex(record.owner) !== deps.attesterId.toLowerCase()) return negative;

    const anchor = led.content_anchors.member(key) ? led.content_anchors.lookup(key) : null;
    const contentRoot = anchor ? bytesToHex(anchor.root) : null;
    const schemaId = anchor ? bytesToHex(anchor.schema) : null;
    const contentRootOk = !!deps.contentRoot && contentRoot === deps.contentRoot.toLowerCase();
    const schemaOk = !!deps.schemaId && schemaId === deps.schemaId.toLowerCase();
    const documentId = bytesToHex(record.document_id);
    const bindingRegistered = documentId !== ZERO_ID
        && led.document_owners.member(record.document_id)
        && bytesToHex(led.document_owners.lookup(record.document_id)) === bytesToHex(record.owner);
    return {
        attested: true,
        contentRootOk,
        schemaOk,
        bindingRegistered,
        attesterId: bytesToHex(record.owner),
        payloadHash,
        recordKey,
        documentId: documentId === ZERO_ID ? null : documentId,
        contentRoot,
        schemaId
    };
}

export interface ReadAttestationStateForContractArgs {
    contractAddress: string;
    attesterId?: string;
    payloadHash?: string;
    documentId?: string;
    contentRoot?: string;
    schemaId?: string;
    artifactPath: string;
    /** Build of the artifact to load. Without it the module at `artifactPath` is imported as is. */
    artifactDigest?: string;
    contractProvidersConfig: import('../midnight/providers').ContractProvidersConfig;
    /** The indexer's newest block, to read the state at. Without it the latest state is read. */
    tipHeight?: number;
}

/** Null without contract state and for a contract that is not a vault. */
export async function readAttestationStateForContract(
    args: ReadAttestationStateForContractArgs
): Promise<AttestationStateResult | null> {
    const publicData = await buildPublicDataProvider(args.contractProvidersConfig);
    const artifact = await importArtifact(args.artifactPath, args.artifactDigest) as ContractArtifact<AttestationLedger>;

    return readAttestationState({
        contractAddress: args.contractAddress,
        attesterId: args.attesterId,
        payloadHash: args.payloadHash,
        documentId: args.documentId,
        contentRoot: args.contentRoot,
        schemaId: args.schemaId,
        ledger: artifact.ledger,
        queryContractState: (addr: string) => queryLedger9ContractStateAtTip(publicData, addr, args.tipHeight)
    }).catch(async (err: unknown) => {
        if (await refusedByRuntime(err)) return null;
        throw err;
    });
}
