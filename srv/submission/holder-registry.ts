// Reads the holder-registry contract, where a token holder registers a claim key. Showing the secret behind that key proves holding the token.
// Decoding the state runs in wasm, so this module does not import `@sap/cds` and runs in the decode worker.
import { holderClaimKey, holderEntry as kitHolderEntry, hexToBytes32 } from '@odatano/contract-kit';
import { importArtifact } from './artifact-import';
import { buildPublicDataProvider, queryLedger9ContractState } from '../midnight/public-data-provider';
import { refusedByRuntime } from './predicate-state';

export const HOLDER_REGISTRY_REF = 'holder-registry';
export { holderClaimKey };

export interface HolderRegistryLedger {
    holders: { member(key: Uint8Array): boolean };
}

/** The parts of the compiled holder registry that the reads use. */
interface HolderRegistryArtifact {
    ledger: (state: unknown) => Partial<HolderRegistryLedger>;
    pureCircuits: Parameters<typeof kitHolderEntry>[0];
}

/** The registry entry for a token type and claim key, computed by the contract's own code. */
export function holderEntry(artifact: Pick<HolderRegistryArtifact, 'pureCircuits'>, tokenType: string, claimKeyHex: string): string {
    return kitHolderEntry(artifact.pureCircuits, tokenType, claimKeyHex);
}

export interface HolderRegistrationQuery {
    contractAddress: string;
    tokenType: string;
    claimKey: string;
    artifactPath: string;
    /** Build of the artifact to load. Without it the module at `artifactPath` is imported as is. */
    artifactDigest?: string;
    contractProvidersConfig: import('../midnight/providers').ContractProvidersConfig;
}

export interface HolderRegistration {
    registered: boolean;
    entry: string;
}

/** Null when the contract has no state yet, or when the address holds another contract than a holder registry. */
export async function readHolderRegistration(q: HolderRegistrationQuery): Promise<HolderRegistration | null> {
    const publicData = await buildPublicDataProvider(q.contractProvidersConfig);
    const artifact = await importArtifact(q.artifactPath, q.artifactDigest) as HolderRegistryArtifact;
    const state = await queryLedger9ContractState(publicData, q.contractAddress);
    if (!state) return null;
    const entry = holderEntry(artifact, q.tokenType, q.claimKey);
    try {
        const { holders } = artifact.ledger(state.data);
        return holders ? { registered: holders.member(hexToBytes32(entry)) === true, entry } : null;
    } catch (err) {
        if (await refusedByRuntime(err)) return null;
        throw err;
    }
}
