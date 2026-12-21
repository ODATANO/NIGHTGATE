/** The witness factory per contract, the vault check and the derived secrets. The witnesses themselves are tested with the circuits. */

import type { WitnessContext } from '@midnight-ntwrk/compact-runtime';
import { buildAttestationVaultWitnesses, getContractWitnessFactory, isVaultLineage, deriveTokenFactoryIssuerSecret, deriveAttestationSecret } from '../../srv/submission/contract-witnesses';

/** The context a circuit hands a witness. Only the private state matters to these witnesses. */
function witnessContext(privateState: unknown): WitnessContext<unknown, unknown> {
    return { privateState, ledger: undefined, contractAddress: '' };
}

describe('getContractWitnessFactory', () => {
    test('both vault packages get the vault witnesses', () => {
        expect(getContractWitnessFactory('attestation-vault')).toBe(buildAttestationVaultWitnesses);
        expect(getContractWitnessFactory('attestation-vault-32')).toBe(buildAttestationVaultWitnesses);
    });

    test('a name that only starts like a contract package, or no package at all, gets no witnesses', () => {
        for (const name of ['token-factory-preprod', 'attestation-vault-demo', 'attestation-vault-v2-alias', 'counter', 'does-not-exist', '', 'toString', 'constructor', undefined]) {
            expect(getContractWitnessFactory(name), String(name)).toBeUndefined();
        }
    });

    test('returns the factory witnesses for token-factory: issuerSecret answers the secret and throws without one', () => {
        const factory = getContractWitnessFactory('token-factory')!;
        expect(typeof factory).toBe('function');
        const secret = new Uint8Array(32).fill(9);
        const witnesses = factory({ issuerSecret: secret });
        expect(witnesses.issuerSecret(witnessContext('ps'))).toEqual(['ps', secret]);
        const vacant = getContractWitnessFactory('token-factory')!({});
        expect(() => vacant.issuerSecret(witnessContext(null))).toThrow(/issuerSecret/);
    });
});

describe('isVaultLineage', () => {
    test('only the two vault packages take the deployer\'s attester id in their constructor', () => {
        expect(['attestation-vault', 'attestation-vault-32'].map(isVaultLineage)).toEqual([true, true]);
        expect(['attestation-vault-demo', 'token-factory', 'counter', undefined].map(isVaultLineage)).toEqual([false, false, false, false]);
    });
});

describe('deriveTokenFactoryIssuerSecret', () => {
    test('the issuer secret is deterministic per seed and distinct from the vault secret', () => {
        const seed = new Uint8Array(32).fill(1);
        const a = deriveTokenFactoryIssuerSecret(seed);
        expect(a).toHaveLength(32);
        expect(Buffer.from(a).equals(Buffer.from(deriveTokenFactoryIssuerSecret(seed)))).toBe(true);
        expect(Buffer.from(a).equals(Buffer.from(deriveAttestationSecret(seed)))).toBe(false);
        expect(Buffer.from(a).equals(Buffer.from(deriveTokenFactoryIssuerSecret(new Uint8Array(32).fill(2))))).toBe(false);
    });
});
