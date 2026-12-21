using { Hex64 } from '../db/types';

/** The answer of verifyAttestation in the Nightgate and the public verify service. */
type AttestationVerification {
    verified          : Boolean not null;
    attested          : Boolean not null; // the payload hash is attested
    contentRootOk     : Boolean not null; // contentRoot matches
    schemaOk          : Boolean not null; // schemaId matches
    bindingRegistered : Boolean not null; // documentId belongs to this attester
    attesterId        : Hex64; // null = no attestation found
    payloadHash       : Hex64; // null = no attestation found
    recordKey         : Hex64; // null = documentId is not bound or no state was read; the key the attestation is stored under on chain
    documentId        : Hex64; // null = no attestation found, or it is bound to no document
    blockHeight       : Integer64; // null = no indexer to read from; the answer holds at this block
}

/** The answer of verifyPredicate in the Nightgate and the public verify service. */
type PredicateVerification {
    verified    : Boolean not null;
    proven      : Boolean not null; // the proof is recorded on chain as true
    blockHeight : Integer64; // null = no indexer to read from; the answer holds at this block
}

/** The answer of verifyDisclosure in the Nightgate and the public verify service. */
type DisclosureVerification {
    verified    : Boolean not null;
    granted     : Boolean not null; // a grant for the grantee is recorded on chain
    level       : Integer; // 0 public, 1 legitimate interest, 2 authority; null = no grant
    blockHeight : Integer64; // null = no indexer to read from; the answer holds at this block
}
