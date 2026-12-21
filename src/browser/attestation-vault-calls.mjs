/** The circuits of the attestation vault, the same for both widths. */
export const ATTESTATION_VAULT_CIRCUITS = [
    'anchorContentRoot', 'attest', 'bindDocument', 'grantDisclosure', 'proveDocumentComparison', 'proveFieldEquality',
    'proveFieldMembership', 'proveFieldPredicate', 'registerDocument', 'retract', 'revokeDisclosure'
];

export {
    DEFAULT_CLAIM_LIFETIME_S,
    prepareRevokeDisclosure,
    prepareGrantDisclosure,
    prepareAttest,
    prepareRegisterDocument,
    prepareBindDocument,
    prepareRetractAttestation,
    preparePurgeExpired,
    recordKeyOf,
    prepareAnchorContentRoot,
    prepareProveFieldPredicate,
    prepareProveFieldEquality,
    prepareProveFieldMembership,
    prepareProveFieldsUnchangedExcept,
    prepareProveFieldsDiffer,
    prepareVaultBatch
} from '@odatano/contract-kit';
