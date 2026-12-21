// Loads Midnight SDK packages once with a dynamic `import()`, because the SDK is ESM only.
// Each thread that imports it keeps its own copy of the loaded modules.

/** Runs `load` on the first call and keeps its result. A failed load is forgotten, so the next call tries again. */
export function once<T>(load: () => Promise<T>): () => Promise<T> {
    let loaded: Promise<T> | undefined;
    return () => {
        if (loaded) return loaded;
        const attempt: Promise<T> = load().catch((err: unknown) => {
            if (loaded === attempt) loaded = undefined;
            throw err;
        });
        loaded = attempt;
        return attempt;
    };
}

export const loadIndexerSdk = once(() => import('@midnightntwrk/midnight-js-indexer-public-data-provider'));

export const loadAddressFormat = once(() => import('@midnightntwrk/wallet-sdk-address-format'));

export const loadUnshieldedWalletSdk = once(() => import('@midnightntwrk/wallet-sdk-unshielded-wallet'));

export const loadCompactRuntime = once(() => import('@midnight-ntwrk/compact-runtime'));

/** First runtime `spec_version` whose blocks carry ledger 9 transactions. Older blocks carry ledger 8 ones. */
export const LEDGER_9_FIRST_SPEC_VERSION = 2_000_000;

/** The ledger of the generation before the fork, for transactions of blocks below `LEDGER_9_FIRST_SPEC_VERSION`. */
export const loadLedger8 = once(() => import('@midnightntwrk/ledger-v8'));

export const loadLedger = once(() => import('@midnightntwrk/ledger-v9'));
