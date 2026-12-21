// The presync tool builds its wallets with this too, so a state it saves restores in the worker.
import type * as AbstractionsSdk from '@midnightntwrk/wallet-sdk-abstractions';
import type * as FacadeSdk from '@midnightntwrk/wallet-sdk-facade';
import type { UnshieldedKeystore } from '@midnightntwrk/wallet-sdk-unshielded-wallet';
import type { SerializedBlobs, WalletSdk } from './context';
import { WALLET_COST_PARAMETERS } from '../../../src/shared/wallet-costs.mjs';

export interface WalletEndpoints {
    networkId: FacadeSdk.DefaultConfiguration['networkId'];
    relayUrl: string;
    indexerHttpUrl: string;
    indexerWsUrl: string;
    proofServerUrl: string;
}

/** The resolved configuration of a server wallet. `provers` takes the place of the proof server for the wallet's own proofs. */
export function walletConfiguration(
    sdk: { facade: typeof FacadeSdk; abstractions: typeof AbstractionsSdk },
    endpoints: WalletEndpoints,
    provers?: FacadeSdk.DefaultConfiguration['provers']
) {
    return sdk.facade.WalletFacade.resolveConfiguration({
        networkId: endpoints.networkId,
        provingServerUrl: new URL(endpoints.proofServerUrl),
        ...(provers ? { provers } : {}),
        relayURL: new URL(endpoints.relayUrl),
        indexerClientConnection: { indexerHttpUrl: endpoints.indexerHttpUrl, indexerWsUrl: endpoints.indexerWsUrl },
        txHistoryStorage: new sdk.abstractions.InMemoryTransactionHistoryStorage(sdk.facade.WalletEntrySchema, sdk.facade.mergeWalletEntries),
        costParameters: WALLET_COST_PARAMETERS
    });
}

/** The facade of a server wallet, built from the saved state of each part `restore` has and from the seeds for the rest. It is not started. */
export function initWalletFacade(
    sdk: Pick<WalletSdk, 'facade' | 'shielded' | 'unshielded' | 'dust' | 'ledger'>,
    configuration: FacadeSdk.ResolvedConfiguration,
    seeds: { shielded: Uint8Array; dust: Uint8Array },
    keystore: UnshieldedKeystore,
    restore?: SerializedBlobs
) {
    const { ShieldedWallet } = sdk.shielded;
    const { UnshieldedWallet, PublicKey } = sdk.unshielded;
    const { DustWallet } = sdk.dust;
    return sdk.facade.WalletFacade.init({
        configuration,
        shielded: () => restore?.shielded
            ? ShieldedWallet(configuration).restore(restore.shielded)
            : ShieldedWallet(configuration).startWithSeed(seeds.shielded),
        unshielded: () => restore?.unshielded
            ? UnshieldedWallet(configuration).restore(restore.unshielded)
            : UnshieldedWallet(configuration).startWithPublicKey(PublicKey.fromKeyStore(keystore)),
        dust: () => restore?.dust
            ? DustWallet(configuration).restore(restore.dust)
            : DustWallet(configuration).startWithSeed(seeds.dust, sdk.ledger.LedgerParameters.initialParameters().dust)
    });
}
