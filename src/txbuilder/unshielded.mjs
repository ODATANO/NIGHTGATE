// Plain transfers of unshielded tokens, NIGHT included: one wallet of the seed builds and signs them.
// The sponsor pays the fee, so the wallet needs no dust.

import { createRequire } from 'node:module';
import { assertIndexerAnswers, indexerUrlsFor } from './api-provider.mjs';
import { decodeOffer, latest, rawTokenTypeOf, refusalOf, revertProven, serialLane } from './swap.mjs';
import { openTx, ledger9Version, readsLedger9, syncedAtLedger9 } from './wallet-tx.mjs';
import { loadUnshieldedSdk } from './wallet-sdk.mjs';

const require = createRequire(import.meta.url);
const { assertSeedHex, bareHex } = require('../../srv/utils/hex-patterns.js');
const { unshieldedTransferShape } = require('../../srv/midnight/transaction-shapes.js');

const midnightAddress = () => require('../../srv/utils/midnight-address.js');
const loadLedger = () => import('@midnightntwrk/ledger-v9');

/** Reads type, amount and recipient of a plain unshielded transfer, by the sponsor's rule. Throws for anything else.
 *  `to` is the address of `networkId` as wallets show it, `toHex` the raw one. */
export async function readUnshieldedTransfer(tx, { networkId = 'mainnet' } = {}) {
    const [ledger, af] = await Promise.all([loadLedger(), import('@midnightntwrk/wallet-sdk-address-format')]);
    const { to: toHex, tokenType, amount, inputs, outputs } = unshieldedTransferShape(tx, ledger.addressFromKey, refusalOf('not an unshielded transfer'));
    const to = af.MidnightBech32m.encode(networkId, new af.UnshieldedAddress(Buffer.from(toHex, 'hex'))).toString();
    return { tokenType, amount, to, toHex, inputs, outputs };
}

/** Creates a wallet that syncs only the seed's unshielded coins and builds transfers for `sponsorTransfer`. The seed never leaves this process.
 *  It needs `indexerHttpUrl` and `indexerWsUrl`, or an `api` with a gateway key to sync through the gateway's indexer. */
export async function createUnshieldedWallet(opts) {
    const { seedHex, networkId = 'mainnet', accountIndex = 0, walletState, ttlMinutes = 30 } = opts ?? {};
    assertSeedHex(seedHex, 'createUnshieldedWallet');
    const { indexerHttpUrl, indexerWsUrl } = indexerUrlsFor(opts, 'createUnshieldedWallet');
    if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) throw new Error(`createUnshieldedWallet: ttlMinutes must be a positive number (got ${String(opts.ttlMinutes)})`);
    await assertIndexerAnswers(indexerHttpUrl, 'createUnshieldedWallet');

    const sdk = await loadUnshieldedSdk();
    const roleSeeds = await sdk.deriveRoleSeeds(new Uint8Array(Buffer.from(seedHex, 'hex')), accountIndex);
    const keystore = sdk.unshielded.createKeystore({ kind: 'schnorr', secret: roleSeeds.night }, networkId);
    const publicKey = sdk.unshielded.PublicKey.fromKeyStore(keystore);
    const night = bareHex(sdk.ledger.nativeToken().raw);

    const configuration = {
        networkId,
        forks: sdk.facade.DefaultForkSchedule,
        indexerClientConnection: { indexerHttpUrl, indexerWsUrl },
        txHistoryStorage: new sdk.abstractions.InMemoryTransactionHistoryStorage(sdk.facade.WalletEntrySchema, sdk.facade.mergeWalletEntries)
    };
    const Wallet = sdk.unshielded.UnshieldedWallet(configuration);
    const wallet = walletState ? Wallet.restore(walletState) : await Wallet.startWithPublicKey(publicKey);
    await wallet.start();

    const state = () => latest(wallet.state, 'wallet state');
    const revertBuilt = (tx, bound) => revertProven(wallet, tx, bound, configuration.forks);
    // One build at a time, so two transfers never pick the same coin.
    const oneAtATime = serialLane();

    const buildTransfer = ({ amount, to, tokenType, bind = true } = {}) => oneAtATime(async () => {
        const type = rawTokenTypeOf(tokenType ?? night, 'tokenType');
        let atoms;
        try { atoms = BigInt(amount); } catch { throw new Error('buildTransfer: amount must be an integer amount in atoms'); }
        if (atoms <= 0n) throw new Error('buildTransfer: amount must be positive');
        if (typeof to !== 'string' || to.trim() === '') throw new Error('buildTransfer: to must be an unshielded address (mn_addr_...)');
        let receiver;
        try {
            receiver = sdk.addressFormat.UnshieldedAddress.codec.decode(networkId, await midnightAddress().parseMidnightAddress(sdk.addressFormat, to));
        } catch (e) {
            throw new Error(`buildTransfer: to is not an unshielded address of ${networkId}: ${e?.message ?? String(e)}`, { cause: e });
        }
        if (to.trim() === publicKey.address) throw new Error('buildTransfer: to is this wallet\'s own address; a sponsor pays only a transfer to another address');
        const current = await state();
        if (!readsLedger9(current, await ledger9Version(configuration.forks))) {
            throw new Error('buildTransfer: the wallet does not read the chain at ledger 9 yet and would build for the ledger before it; await sync() first');
        }
        const free = BigInt(current?.balances?.[type] ?? 0n);
        if (free < atoms) throw new Error(`buildTransfer: sending ${atoms} of ${type.slice(0, 16)} needs more than the ${free} this wallet holds unreserved`);

        const handle = await wallet.transferTransaction([{ type, receiverAddress: receiver, amount: atoms }], new Date(Date.now() + ttlMinutes * 60_000));
        try {
            const signed = await wallet.signUnprovenTransaction(handle, async (payload) => keystore.signData(payload));
            const proven = await sdk.provingService.prove(await openTx(signed));
            const terms = unshieldedTransferShape(proven, sdk.ledger.addressFromKey, refusalOf('not an unshielded transfer'));
            if (terms.tokenType !== type || terms.amount !== atoms || terms.to !== bareHex(receiver.data?.toString('hex'))) {
                throw new Error(`buildTransfer: the wallet built a transfer of ${terms.amount} of ${terms.tokenType.slice(0, 16)} to ${terms.to.slice(0, 16)}, not what was asked`);
            }
            const tx = bind !== false ? proven.bind() : proven;
            const bytes = new Uint8Array(tx.serialize());
            return {
                tx, bound: bind !== false, serializedBytes: bytes.length, txB64: Buffer.from(bytes).toString('base64'),
                terms: { tokenType: type, amount: atoms, to: to.trim() }, inputs: terms.inputs,
                // The wallet keeps the transfer's coins reserved until it lands or `revert` is called.
                revert: () => revertBuilt(tx, bind !== false)
            };
        } catch (e) {
            await wallet.revertTransaction(handle).catch(() => { /* the build error is the one to report */ });
            throw e;
        }
    });

    return {
        /** The wallet's unshielded address. A sender needs it to pay this wallet. */
        address: publicKey.address,
        /** The raw token type of NIGHT, the default of `buildTransfer`. */
        nightTokenType: night,

        async sync() { await syncedAtLedger9(wallet, configuration.forks); },

        /** Balance of the unreserved coins per token type, in the smallest unit. */
        async balances() {
            return Object.fromEntries(Object.entries((await state())?.balances ?? {}).map(([t, v]) => [String(t).toLowerCase(), BigInt(v)]));
        },

        /** The unreserved coins. */
        async coins() {
            return ((await state())?.availableCoins ?? []).map(({ utxo }) => ({ tokenType: String(utxo.type).toLowerCase(), amount: BigInt(utxo.value) }));
        },

        /** The coins the transfers built here keep reserved. */
        async pending() {
            return ((await state())?.pendingCoins ?? []).map(({ utxo }) => ({ tokenType: String(utxo.type).toLowerCase(), amount: BigInt(utxo.value) }));
        },

        /** Builds and signs a fee-free transfer of `amount` of `tokenType` (default NIGHT) to the unshielded address `to`, for `sponsorTransfer`. */
        buildTransfer,

        /** Releases the coins of a transfer whose build-time `revert` is gone: its base64 or bytes. Only for one that did not land. */
        async revert(input) {
            const { tx, bound } = await decodeOffer(input);
            await revertBuilt(tx, bound);
        },

        /** Saves the wallet state. Pass it to `createUnshieldedWallet({ walletState })` to skip a full sync next time. */
        serializeState: () => wallet.serializeState(),

        async close() { try { await wallet.stop(); } catch { /* best effort */ } }
    };
}
