// Waits for a wallet to read the chain at ledger 9. This builder builds for ledger 9 only.
import { ledger9Version } from '../shared/wallet-tx.mjs';

export { ledger9Version, openTx, sealTx, shieldedKeysByEpoch } from '../shared/wallet-tx.mjs';

/** True when a wallet state reads the chain at ledger 9. Below `version` the wallet builds for the ledger before it. */
export const readsLedger9 = (state, version) => BigInt(state?.protocolVersion ?? 0n) >= BigInt(version);

/**
 * Resolves once the wallet caught up and reads the chain at ledger 9. A wallet catches up a moment before it learns which ledger the chain runs.
 */
export async function syncedAtLedger9(wallet, forks) {
    const version = await ledger9Version(forks);
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (settle, value) => {
            if (done) return;
            done = true;
            setImmediate(() => sub?.unsubscribe?.());
            settle(value);
        };
        const sub = wallet.state.subscribe({
            next: (state) => { if (state.progress.isCompleteWithin(0n) && readsLedger9(state, version)) finish(resolve, state); },
            error: (e) => finish(reject, e)
        });
    });
}

const FACADE_WALLETS = ['shielded', 'unshielded', 'dust'];

/** Resolves once the named sub-wallets of a facade caught up and read the chain at ledger 9; default all three. `forks` comes from the wallet configuration. */
export async function waitForWalletSync(facade, forks, wallets = FACADE_WALLETS) {
    for (const name of wallets) {
        if (!FACADE_WALLETS.includes(name)) throw new Error(`waitForWalletSync: '${name}' is no wallet of a facade (${FACADE_WALLETS.join(', ')})`);
        if (typeof facade?.[name]?.state?.subscribe !== 'function') throw new Error(`waitForWalletSync: the facade has no ${name} wallet`);
    }
    await Promise.all(wallets.map(name => syncedAtLedger9(facade[name], forks)));
}

/** Runs `start`. When it fails, `stop` runs before the error goes on, so a wallet that did start does not keep syncing. */
export async function startOrStop(start, stop) {
    try {
        await start();
    } catch (err) {
        await stop().catch(() => undefined);
        throw err;
    }
}
