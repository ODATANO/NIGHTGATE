// Indexer answers built from real state bytes, for tests that replace the public data provider.
import type { ContractStateReader } from '../../srv/midnight/public-data-provider';
import type { ContractProvidersConfig } from '../../srv/midnight/providers';
import { LEDGER_9_FIRST_SPEC_VERSION } from '../../srv/midnight/sdk-loader';

export type StateRead = Awaited<ReturnType<ContractStateReader['queryContractState']>>;

/** Provider settings for a replaced public data provider, so no request leaves the process. */
export const OFFLINE_PROVIDERS_CONFIG: ContractProvidersConfig = {
    indexerHttpUrl: 'http://indexer.test',
    indexerWsUrl: 'ws://indexer.test',
    proofServerUrl: 'http://proof.test',
    zkConfigPath: '/zk'
};

/** Builders for what the indexer answers on a contract state that ledger 9 or ledger 8 wrote. */
export async function stateReads() {
    const MJ = await import('@midnightntwrk/midnight-js-types');
    const L9 = await import('@midnightntwrk/ledger-v9');
    const L8 = await import('@midnightntwrk/ledger-v8');
    return {
        ledger9: (bytes: Uint8Array): NonNullable<StateRead> => ({
            protocolVersion: LEDGER_9_FIRST_SPEC_VERSION,
            contractState: MJ.SerializedContractState.fromBytes('v9', bytes),
            ledgerParameters: MJ.SerializedLedgerParameters.fromBytes('v9', L9.LedgerParameters.initialParameters().serialize())
        }),
        /** An empty contract state from before the fork. */
        ledger8: (): NonNullable<StateRead> => ({
            protocolVersion: LEDGER_9_FIRST_SPEC_VERSION - 1,
            contractState: MJ.SerializedContractState.fromBytes('v8', new L8.ContractState().serialize()),
            ledgerParameters: MJ.SerializedLedgerParameters.fromBytes('v8', L8.LedgerParameters.initialParameters().serialize())
        })
    };
}
