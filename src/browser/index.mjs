// Entry point for browser apps that use a Midnight wallet. Nothing here depends on CAP or Node.
// `CONTRACTS[name].artifactSubpath` names the import path of each compiled contract.

export {
    deriveAttestationSecret,
    generateAttestationSecret,
    sealAttestationSecret,
    openAttestationSecret,
    computeAttesterId,
    buildAttestationVaultWitnesses
} from './witnesses.mjs';

export { FetchZkConfigProvider } from '@midnightntwrk/midnight-js-fetch-zk-config-provider';
export { InMemoryPrivateStateProvider } from './private-state.mjs';
export { createNightgateConnectorProviders, buildProofProvider, resolveManifestUrl } from './providers.mjs';
export { connectContract } from './contract.mjs';
export {
    prepareRevokeDisclosure,
    prepareGrantDisclosure,
    prepareAttest,
    recordKeyOf,
    prepareRegisterDocument,
    prepareBindDocument,
    prepareRetractAttestation,
    preparePurgeExpired,
    DEFAULT_CLAIM_LIFETIME_S,
    prepareAnchorContentRoot,
    prepareProveFieldPredicate,
    prepareProveFieldEquality,
    prepareProveFieldMembership,
    prepareProveFieldsUnchangedExcept,
    prepareProveFieldsDiffer,
    prepareVaultBatch
} from './attestation-vault-calls.mjs';
import { ATTESTATION_VAULT_CIRCUITS } from './attestation-vault-calls.mjs';

// The proof circuits are not listed, because a document holder can prove without the attester's secret key.
const ATTESTER_GATED = ['attest', 'retract', 'grantDisclosure', 'revokeDisclosure', 'registerDocument', 'bindDocument', 'anchorContentRoot'];
const MERKLE_WITNESSED = ['proveFieldPredicate', 'proveFieldEquality', 'proveFieldMembership', 'proveDocumentComparison'];

/** Fixed facts about the shipped contracts. Address and key URL come from the server's `/contract-manifest` route. */
export const CONTRACTS = {
    'attestation-vault': {
        name: 'attestation-vault',
        artifactSubpath: '@odatano/nightgate-tx/attestation-vault',
        circuits: [...ATTESTATION_VAULT_CIRCUITS],
        attesterGated: [...ATTESTER_GATED],
        merkleWitnessed: [...MERKLE_WITNESSED],
        hasPrivateState: false,
        // A document has up to `slotWidth` provable fields, stored as a Merkle tree of depth `merkleDepth`.
        // For a vault with another width, pass `slotWidth` to the prepare helpers and to buildAttestationVaultWitnesses.
        slotWidth: 16,
        merkleDepth: 4
    },
    // The same contract for documents with up to 32 provable fields.
    // A proof that compares two documents only works when both use the same width.
    'attestation-vault-32': {
        name: 'attestation-vault-32',
        artifactSubpath: '@odatano/nightgate-tx/attestation-vault-32',
        circuits: [...ATTESTATION_VAULT_CIRCUITS],
        attesterGated: [...ATTESTER_GATED],
        merkleWitnessed: [...MERKLE_WITNESSED],
        hasPrivateState: false,
        slotWidth: 32,
        merkleDepth: 5
    }
};
