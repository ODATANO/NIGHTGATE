/** The provider settings a contract call or a wallet needs. */

export interface ContractProvidersConfig {
    indexerHttpUrl: string;
    indexerWsUrl: string;
    proofServerUrl: string;
    zkConfigPath: string; // absolute; the folder with the contract's keys and zkir
}

/** What a job needs of a session's wallet. Balancing, signing and submitting run in the wallet worker. */
export interface WalletMaterial {
    accountId: string; // keeps each account's private contract state apart
    privateStoragePasswordProvider: () => Promise<string> | string;
    /** Loads the wallet in the worker. Safe to call more than once. */
    ensureFacade: () => Promise<void>;
}

