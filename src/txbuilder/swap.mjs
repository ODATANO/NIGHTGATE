// Swaps of private tokens between two wallets, without a contract. Each side builds and proves one half.
// Two matching halves join into one transaction, so both sides trade or neither does. The sponsor pays the fee.
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from 'node:module';
import { assertIndexerAnswers, gatewayIndexerUrls } from './api-provider.mjs';

const require = createRequire(import.meta.url);
const { assertSeedHex, bareHex, HEX64_RE } = require('../../srv/utils/hex-patterns.js');

/** Prefix of an offer file, the text form of a swap half. */
export const SWAP_OFFER_PREFIX = 'swapoffer';

const offerFile = () => require('../../srv/utils/offer-file.js');
const midnightAddress = () => require('../../srv/utils/midnight-address.js');
const loadLedger = () => import('@midnightntwrk/ledger-v9');
import { sealTx, openTx, shieldedKeysByEpoch, syncedAtLedger9 } from './wallet-tx.mjs';

function rawTokenTypeOf(value, name) {
    const type = bareHex(value);
    if (!HEX64_RE.test(type)) throw new Error(`${name} must be a raw token type (64 hex)`);
    return type;
}

function amountOf(value, name) {
    let amount;
    try { amount = BigInt(value); } catch { throw new Error(`${name} must be an integer amount in atoms`); }
    if (amount <= 0n) throw new Error(`${name} must be positive`);
    return amount;
}

function legOf(leg, name) {
    return { tokenType: rawTokenTypeOf(leg?.tokenType, `${name}.tokenType`), amount: amountOf(leg?.amount, `${name}.amount`) };
}

export const sizeOf = (v) => (Array.isArray(v) ? v.length : typeof v?.size === 'number' ? v.size : typeof v?.length === 'number' ? v.length : null);

/** Reads what a swap half gives and wants from the transaction itself.
 *  Throws unless it is a plain half that gives one token type and wants another, as the sponsor requires. */
export function readSwapTerms(tx) {
    const refuse = (why) => { throw new Error(`not a swap half: ${why}`); };
    if (tx?.intents !== undefined && tx?.intents !== null && sizeOf(tx.intents) !== 0) refuse('it carries an intent (a contract call, unshielded value or dust actions)');
    if (tx?.fallibleOffer !== undefined && tx?.fallibleOffer !== null && sizeOf(tx.fallibleOffer) !== 0) refuse('it carries a fallible offer');
    const offer = tx?.guaranteedOffer;
    if (!offer || !Array.isArray(offer.inputs) || !Array.isArray(offer.outputs)) refuse('it carries no guaranteed offer');
    if (sizeOf(offer.transients ?? []) !== 0) refuse('it carries a transient coin');
    if ([...offer.inputs, ...offer.outputs].some((coin) => coin?.contractAddress !== undefined && coin?.contractAddress !== null)) {
        refuse('it carries a contract-owned coin');
    }
    const deltas = typeof offer.deltas?.entries === 'function' ? Array.from(offer.deltas.entries()) : null;
    if (!deltas) refuse('its offer exposes no deltas');
    const gives = deltas.filter(([, v]) => typeof v === 'bigint' && v > 0n);
    const wants = deltas.filter(([, v]) => typeof v === 'bigint' && v < 0n);
    if (gives.length + wants.length !== deltas.length) refuse('its offer exposes a delta that is not a non-zero amount');
    if (gives.length !== 1 || wants.length !== 1) refuse(`it gives ${gives.length} token type(s) and wants ${wants.length}; a half gives one and wants one`);
    const terms = {
        gives: { tokenType: rawTokenTypeOf(gives[0][0], 'the given type'), amount: gives[0][1] },
        wants: { tokenType: rawTokenTypeOf(wants[0][0], 'the wanted type'), amount: -wants[0][1] }
    };
    if (terms.gives.tokenType === terms.wants.tokenType) refuse('it gives and wants the same token type');
    return { ...terms, inputs: offer.inputs.length, outputs: offer.outputs.length };
}

/** A plain transfer as the sponsor accepts it: an offer and nothing else that nets to zero. Throws otherwise; recipient and amount are commitments. */
export function readTransferShape(tx) {
    const refuse = (why) => { throw new Error(`not a transfer: ${why}`); };
    if (tx?.intents !== undefined && tx?.intents !== null && sizeOf(tx.intents) !== 0) refuse('it carries an intent (a contract call, unshielded value or dust actions)');
    if (tx?.fallibleOffer !== undefined && tx?.fallibleOffer !== null && sizeOf(tx.fallibleOffer) !== 0) refuse('it carries a fallible offer');
    const offer = tx?.guaranteedOffer;
    if (!offer || !Array.isArray(offer.inputs) || !Array.isArray(offer.outputs)) refuse('it carries no guaranteed offer');
    if (sizeOf(offer.transients ?? []) !== 0) refuse('it carries a transient coin');
    if ([...offer.inputs, ...offer.outputs].some((coin) => coin?.contractAddress !== undefined && coin?.contractAddress !== null)) refuse('it carries a contract-owned coin');
    if (offer.inputs.length < 1) refuse('it spends no coin');
    if (offer.outputs.length < 1 || offer.outputs.length > 2) refuse(`it creates ${offer.outputs.length} coins; a transfer creates the recipient's coin and at most its change`);
    // The ledger drops zero entries from the deltas, so a transfer shows none.
    if (sizeOf(offer.deltas) !== 0) refuse('it does not net to zero (a net change in a type makes it a swap half)');
    return { inputs: offer.inputs.length, outputs: offer.outputs.length };
}

/** Default limit of coins one half may spend. Matches the sponsor's default. */
export const SWAP_MAX_INPUTS = 4;

const byValue = (a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0);

/** The most one half can give of a token type: the sum of its `maxInputs` largest coins. */
export function spendableWithin(coins, tokenType, maxInputs = SWAP_MAX_INPUTS) {
    return coins.filter((c) => c.type === tokenType).sort(byValue).slice(-maxInputs).reduce((sum, c) => sum + c.value, 0n);
}

/** Picks the smallest coin that still lets the remaining slots cover the rest, and updates `plan`. Undefined when none fits.
 *  Spending small coins first merges them over time, so a half never needs more coins than allowed. */
export function chooseSwapCoin(coins, tokenType, plan) {
    if (plan.slots <= 0 || plan.remaining <= 0n) return undefined;
    const own = coins.filter((c) => c.type === tokenType).sort(byValue);
    for (const coin of own) {
        const rest = plan.remaining - coin.value;
        const others = own.filter((c) => c !== coin);
        const reach = plan.slots > 1 ? others.slice(-(plan.slots - 1)).reduce((sum, c) => sum + c.value, 0n) : 0n;
        if (rest <= 0n || reach >= rest) {
            plan.remaining = rest;
            plan.slots -= 1;
            return coin;
        }
    }
    return undefined;
}

export function sameSwapTerms(terms, expect) {
    const a = { gives: legOf(terms?.gives, 'terms.gives'), wants: legOf(terms?.wants, 'terms.wants') };
    const b = { gives: legOf(expect?.gives, 'expect.gives'), wants: legOf(expect?.wants, 'expect.wants') };
    return a.gives.tokenType === b.gives.tokenType && a.gives.amount === b.gives.amount
        && a.wants.tokenType === b.wants.tokenType && a.wants.amount === b.wants.amount;
}

/** Encodes a transaction as offer file text (`swapoffer1...`). */
export async function encodeOffer(txOrBytes) {
    const bytes = txOrBytes instanceof Uint8Array ? txOrBytes : new Uint8Array(txOrBytes.serialize());
    return offerFile().encodeOfferFile(bytes);
}

/** Decodes an offer file, base64 or bytes into a transaction. `bound` tells whether it is sealed, and offer files always are. */
export async function decodeOffer(input) {
    const bytes = input instanceof Uint8Array ? input : await offerFile().transactionBytesOf(String(input ?? ''));
    const ledger = await loadLedger();
    const errors = [];
    for (const binding of ['binding', 'pre-binding']) {
        try {
            return { tx: ledger.Transaction.deserialize('signature', 'proof', binding, bytes), bound: binding === 'binding', bytes };
        } catch (e) {
            errors.push(`${binding}: ${String(e?.message ?? e).slice(0, 60)}`);
        }
    }
    throw new Error(`not a proven transaction (${bytes.length} bytes; ${errors.join(' | ')})`);
}

export const latest = (observable, what, timeoutMs = 10_000) => new Promise((resolve, reject) => {
    let done = false;
    let timer;
    // The timer ends with the read. A pending one would keep the process alive after `close()`.
    const settle = () => { done = true; clearTimeout(timer); };
    const sub = observable?.subscribe?.({
        next: (v) => { if (!done) { settle(); setImmediate(() => sub?.unsubscribe?.()); resolve(v); } },
        error: (e) => { if (!done) { settle(); reject(e); } }
    });
    if (!sub) { reject(new Error(`${what} is not observable`)); return; }
    if (done) return;
    timer = setTimeout(() => { if (!done) { done = true; try { sub.unsubscribe?.(); } catch { /* gone */ } reject(new Error(`no ${what} within ${timeoutMs} ms`)); } }, timeoutMs);
});

/** Returns the proving service. In `server` mode the proof server sees the coins you spend. */
export async function swapProvingService({ provingMode = 'wasm', proofServerUrl, proverMaterialDir, onProgress } = {}) {
    if (provingMode !== 'wasm' && provingMode !== 'server') throw new Error(`provingMode must be 'wasm' or 'server' (got ${String(provingMode)})`);
    const proving = await import('@midnightntwrk/wallet-sdk-capabilities/proving');
    if (provingMode === 'wasm') {
        const { createProverMaterialProvider } = await import('./prover-material.mjs');
        return proving.makeV9WasmProvingService({ keyMaterialProvider: createProverMaterialProvider({ dir: proverMaterialDir, onProgress }) });
    }
    if (!proofServerUrl) throw new Error("provingMode 'server' requires proofServerUrl (a proof server YOU run; it sees the coins you spend)");
    return proving.makeV9ServerProvingService({ provingServerUrl: new URL(proofServerUrl) });
}

/** Creates a wallet for swapping that syncs only the seed's shielded coins. The seed never leaves this process.
 *  It needs `indexerHttpUrl`, or an `api` with a gateway key to sync through the gateway's indexer. */
export async function createSwapWallet(opts) {
    const { seedHex, networkId = 'mainnet', accountIndex = 0, nodeUrl, walletState } = opts ?? {};
    assertSeedHex(seedHex, 'createSwapWallet');
    let { indexerHttpUrl, indexerWsUrl } = opts ?? {};
    if (!indexerHttpUrl || !indexerWsUrl) {
        const lane = gatewayIndexerUrls(opts?.api);
        if (!lane) throw new Error('createSwapWallet: indexerHttpUrl and indexerWsUrl are required, or api as the connect() options with a gateway key (token: oda_…), which syncs through the gateway');
        ({ indexerHttpUrl, indexerWsUrl } = lane);
    }
    const provingMode = opts.provingMode ?? 'wasm';
    if (provingMode !== 'wasm' && provingMode !== 'server') throw new Error(`createSwapWallet: provingMode must be 'wasm' or 'server' (got ${String(provingMode)})`);
    if (provingMode === 'server' && !opts.proofServerUrl) throw new Error("createSwapWallet: provingMode 'server' requires proofServerUrl (a proof server YOU run; it sees the coins you spend)");
    const maxInputs = opts.maxInputs ?? SWAP_MAX_INPUTS;
    if (!Number.isInteger(maxInputs) || maxInputs < 1) throw new Error(`createSwapWallet: maxInputs must be a positive integer (got ${String(opts.maxInputs)})`);
    await assertIndexerAnswers(indexerHttpUrl, 'createSwapWallet');

    const sdk = opts.sdk ?? {
        ledger: await loadLedger(),
        shielded: await import('@midnightntwrk/wallet-sdk-shielded'),
        shieldedV1: await import('@midnightntwrk/wallet-sdk-shielded/v1'),
        shieldedV2: await import('@midnightntwrk/wallet-sdk-shielded/v2'),
        chainVersion: await import('@midnightntwrk/wallet-sdk-capabilities/chainVersion'),
        shieldedKeysByEpoch,
        abstractions: await import('@midnightntwrk/wallet-sdk-abstractions'),
        facade: await import('@midnightntwrk/wallet-sdk-facade'),
        addressFormat: await import('@midnightntwrk/wallet-sdk-address-format'),
        provingService: await swapProvingService({ provingMode, proofServerUrl: opts.proofServerUrl, proverMaterialDir: opts.proverMaterialDir, onProgress: opts.onProgress }),
        deriveRoleSeeds: require('../../srv/utils/wallet-hd.js').deriveRoleSeeds
    };
    const roleSeeds = await sdk.deriveRoleSeeds(new Uint8Array(Buffer.from(seedHex, 'hex')), accountIndex);
    const keys = sdk.ledger.ZswapSecretKeys.fromSeed(roleSeeds.zswap);

    const configuration = {
        networkId,
        // Where ledger 9 starts on the chain. The SDK's default fits chains that began on it.
        forks: opts.forks ?? sdk.facade.DefaultForkSchedule,
        ...(nodeUrl ? { relayURL: new URL(nodeUrl) } : {}),
        indexerClientConnection: { indexerHttpUrl, indexerWsUrl },
        txHistoryStorage: new sdk.abstractions.InMemoryTransactionHistoryStorage(sdk.facade.WalletEntrySchema, sdk.facade.mergeWalletEntries),
        costParameters: { additionalFeeOverhead: 1n, feeBlocksMargin: 5 }
    };
    // The wallet asks for coins one at a time, so only one half may be built at a time.
    let plan = null;
    const selection = (coins, tokenType) => (plan ? chooseSwapCoin(coins, tokenType, plan) : coins.filter((c) => c.type === tokenType).sort(byValue).at(0));
    // The SDK's shielded wallet spans the change to ledger 9: one variant and one key set per side. Only the ledger 9 side picks coins here.
    const Wallet = sdk.shielded.CustomForkingShieldedWallet(
        { ...configuration, chainVersionProbe: sdk.chainVersion.makeIndexerChainVersionProbe(configuration) },
        { builder: new sdk.shieldedV1.V1Builder().withDefaults(), configuration },
        { builder: new sdk.shieldedV2.V2Builder().withDefaults().withCoinSelection(() => selection).withMigration(() => sdk.shieldedV2.Migration.makeCrossLedgerMigration()), configuration }
    );
    const wallet = walletState ? Wallet.restore(walletState) : await Wallet.startWithSeed(roleSeeds.zswap);
    await wallet.start(await sdk.shieldedKeysByEpoch(roleSeeds.zswap));
    // The wallet hands out and takes back transactions as sealed handles.
    const revertBuilt = async (tx, bound) => wallet.revertTransaction(await sealTx(bound ? 'Finalized' : 'Unbound', tx, configuration.forks));
    const freeCoins = async () => ((await latest(wallet.state, 'wallet state'))?.availableCoins ?? []).map((c) => c.coin);
    let queue = Promise.resolve();
    const oneAtATime = (fn) => {
        const run = queue.then(fn, fn);
        queue = run.catch(() => { /* the caller has the error */ });
        return run;
    };
    // The instance for createTxBuilder({ shieldedWallet }). Its coin picks run in the halves' lane,
    // so a builder's balancing never uses a half's plan and a half never loses a slot to it.
    const shieldedWallet = new Proxy(wallet, {
        get(target, prop) {
            if (prop === 'balanceTransaction' || prop === 'transferTransaction' || prop === 'initSwap') {
                return (...args) => oneAtATime(() => target[prop](...args));
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const ownAddress = await wallet.getAddress();
    const address = sdk.addressFormat.MidnightBech32m.encode(networkId, ownAddress).toString();

    const handover = async (proven, bind) => {
        const tx = bind ? proven.bind() : proven;
        const bytes = new Uint8Array(tx.serialize());
        return {
            tx, bound: bind, serializedBytes: bytes.length,
            halfB64: Buffer.from(bytes).toString('base64'),
            // Only a sealed half has an offer file.
            ...(bind ? { offer: await offerFile().encodeOfferFile(bytes) } : {})
        };
    };

    // A transfer is a swap of a type against itself to another address: the same build, no offer file.
    const buildTransfer = ({ tokenType, amount, to, bind = true } = {}) => oneAtATime(async () => {
        const leg = legOf({ tokenType, amount }, 'transfer');
        if (typeof to !== 'string' || to.trim() === '') throw new Error('buildTransfer: to must be a shielded address (mn_shield-addr_...)');
        let receiver;
        try {
            receiver = sdk.addressFormat.ShieldedAddress.codec.decode(networkId, await midnightAddress().parseMidnightAddress(sdk.addressFormat, to));
        } catch (e) {
            throw new Error(`buildTransfer: to is not a shielded address of ${networkId}: ${e?.message ?? String(e)}`, { cause: e });
        }
        const spendable = spendableWithin(await freeCoins(), leg.tokenType, maxInputs);
        if (spendable < leg.amount) {
            throw new Error(`buildTransfer: sending ${leg.amount} of ${leg.tokenType.slice(0, 16)} needs more than ${maxInputs} coins; the ${maxInputs} largest free coins hold ${spendable}`);
        }
        plan = { remaining: leg.amount, slots: maxInputs };
        let handle;
        try {
            handle = await wallet.initSwap({ [leg.tokenType]: leg.amount }, [{ type: leg.tokenType, receiverAddress: receiver, amount: leg.amount }]);
        } finally {
            plan = null;
        }
        try {
            const unproven = await openTx(handle);
            const inputs = unproven?.guaranteedOffer?.inputs?.length;
            if (Number.isInteger(inputs) && inputs > maxInputs) throw new Error(`buildTransfer: the transfer spends ${inputs} coins, more than the ${maxInputs} a sponsor accepts`);
            const proven = await sdk.provingService.prove(unproven);
            const shape = readTransferShape(proven);
            const tx = bind !== false ? proven.bind() : proven;
            const bytes = new Uint8Array(tx.serialize());
            return {
                tx, bound: bind !== false, serializedBytes: bytes.length, txB64: Buffer.from(bytes).toString('base64'),
                terms: { tokenType: leg.tokenType, amount: leg.amount, to: to.trim() }, inputs: shape.inputs,
                // The wallet keeps the transfer's coins reserved until it lands or `revert` is called.
                revert: () => revertBuilt(tx, bind !== false)
            };
        } catch (e) {
            await wallet.revertTransaction(handle).catch(() => { /* the build error is the one to report */ });
            throw e;
        }
    });

    const buildHalf = ({ give, want, bind = true } = {}) => oneAtATime(async () => {
        const g = legOf(give, 'give');
        const w = legOf(want, 'want');
        if (g.tokenType === w.tokenType) throw new Error('buildHalf: give and want name the same token type');
        const spendable = spendableWithin(await freeCoins(), g.tokenType, maxInputs);
        if (spendable < g.amount) {
            throw new Error(`buildHalf: giving ${g.amount} of ${g.tokenType.slice(0, 16)} needs more than ${maxInputs} coins; the ${maxInputs} largest free coins hold ${spendable}`);
        }
        plan = { remaining: g.amount, slots: maxInputs };
        let handle;
        try {
            handle = await wallet.initSwap({ [g.tokenType]: g.amount }, [{ type: w.tokenType, receiverAddress: ownAddress, amount: w.amount }]);
        } finally {
            plan = null;
        }
        try {
            const unproven = await openTx(handle);
            const inputs = unproven?.guaranteedOffer?.inputs?.length;
            if (Number.isInteger(inputs) && inputs > maxInputs) throw new Error(`buildHalf: the half spends ${inputs} coins, more than the ${maxInputs} a sponsor accepts`);
            const proven = await sdk.provingService.prove(unproven);
            const terms = readSwapTerms(proven);
            if (!sameSwapTerms(terms, { gives: g, wants: w })) {
                throw new Error(`buildHalf: the wallet built a half that gives ${terms.gives.amount} of ${terms.gives.tokenType.slice(0, 16)} for ${terms.wants.amount} of ${terms.wants.tokenType.slice(0, 16)}, not what was asked`);
            }
            const out = await handover(proven, bind !== false);
            // The wallet keeps the half's coins reserved until the swap lands or `revert` is called.
            return { ...out, terms, revert: () => revertBuilt(out.tx, out.bound) };
        } catch (e) {
            await wallet.revertTransaction(handle).catch(() => { /* the build error is the one to report */ });
            throw e;
        }
    });

    return {
        provingMode,
        /** The wallet's shielded address and public keys. A sender needs them to send it a coin. */
        address,
        coinPublicKey: keys.coinPublicKey,
        encryptionPublicKey: keys.encryptionPublicKey,

        async sync() { await syncedAtLedger9(wallet, configuration.forks); },

        maxInputs,

        /** Balance of the free coins per token type, in the smallest unit. */
        async balances() {
            const state = await latest(wallet.state, 'wallet state');
            return Object.fromEntries(Object.entries(state?.balances ?? {}).map(([t, v]) => [String(t).toLowerCase(), BigInt(v)]));
        },

        /** Per token type, what the halves built here bring back once their swaps land: change and wanted coins. Listed until the swap lands or `revert()`. */
        async pendingBalances() {
            const state = await latest(wallet.state, 'wallet state');
            const pending = {};
            for (const { coin } of state?.pendingCoins ?? []) {
                const type = String(coin.type).toLowerCase();
                pending[type] = (pending[type] ?? 0n) + BigInt(coin.value);
            }
            return pending;
        },

        /** The coins the halves and transfers built from this seed keep reserved, with the instant the SDK stops waiting for each. */
        async pending() {
            const state = await latest(wallet.state, 'wallet state');
            return (state?.pendingCoins ?? []).map(({ coin, ttl }) => ({
                tokenType: String(coin.type).toLowerCase(), amount: BigInt(coin.value), ttl: ttl ? new Date(ttl).toISOString() : null
            }));
        },

        /** Releases the coins of a half or transfer whose build-time `revert` is gone: its offer file, base64 or bytes. */
        async revert(input) {
            const { tx, bound } = await decodeOffer(input);
            await revertBuilt(tx, bound);
        },

        /** The unreserved coins, smallest first. */
        async coins() {
            return (await freeCoins()).sort(byValue).map((c) => ({ tokenType: String(c.type).toLowerCase(), amount: c.value }));
        },

        /** The most one half can give of a token type. */
        async spendable(tokenType) {
            return spendableWithin(await freeCoins(), rawTokenTypeOf(tokenType, 'tokenType'), maxInputs);
        },

        /** Builds and proves one half of a swap that gives `give` and receives `want`.
         *  By default the half is sealed and comes with an offer file. With `bind: false` it is unsealed and only base64. */
        buildHalf,

        /** Builds and proves a fee-free transfer of `amount` of `tokenType` to the shielded address `to`, for `sponsorTransfer`. */
        buildTransfer,

        /** Accepts an offer. Checks its terms against `expect` if given and returns both halves for `sponsorSwap`. */
        async takeOffer({ offer, expect } = {}) {
            const maker = await decodeOffer(offer);
            const terms = readSwapTerms(maker.tx);
            if (expect && !sameSwapTerms(terms, expect)) {
                throw new Error(
                    `takeOffer: the offer gives ${terms.gives.amount} of ${terms.gives.tokenType.slice(0, 16)} for ${terms.wants.amount} of ${terms.wants.tokenType.slice(0, 16)}, ` +
                    'which is not what was expected');
            }
            const half = await buildHalf({ give: terms.wants, want: terms.gives, bind: maker.bound });
            return {
                makerHalfB64: Buffer.from(maker.bytes).toString('base64'),
                takerHalfB64: half.halfB64,
                bound: maker.bound,
                terms,
                revert: half.revert
            };
        },

        /** Saves the wallet state. Pass it to `createSwapWallet({ walletState })` to skip a full sync next time. */
        serializeState: () => wallet.serializeState(),

        /** The wallet behind this one, for `createTxBuilder({ shieldedWallet })`: one sync and one view of the coins for swaps and calls. */
        shieldedWallet,

        async close() { try { await wallet.stop(); } catch { /* best effort */ } }
    };
}
