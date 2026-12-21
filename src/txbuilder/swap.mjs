// Swaps of private tokens between two wallets, without a contract. Each side builds and proves one half.
// Two matching halves join into one transaction, so both sides trade or neither does. The sponsor pays the fee.

import { createRequire } from 'node:module';
import { assertIndexerAnswers, indexerUrlsFor } from './api-provider.mjs';
import { sealTx, openTx, syncedAtLedger9 } from './wallet-tx.mjs';
import { loadSwapSdk } from './wallet-sdk.mjs';
import { WALLET_COST_PARAMETERS } from '../shared/wallet-costs.mjs';

const require = createRequire(import.meta.url);
const { assertSeedHex, bareHex, HEX64_RE } = require('../../srv/utils/hex-patterns.js');
const { deserializeProven, shieldedTransferShape, swapHalfShape } = require('../../srv/midnight/transaction-shapes.js');

/** Prefix of an offer file, the text form of a swap half. */
export const SWAP_OFFER_PREFIX = 'swapoffer';

const offerFile = () => require('../../srv/utils/offer-file.js');
const midnightAddress = () => require('../../srv/utils/midnight-address.js');
const loadLedger = () => import('@midnightntwrk/ledger-v9');

/** A raw token type as 64 lowercase hex characters. Throws for anything else; `name` is what the message calls the value. */
export function rawTokenTypeOf(value, name) {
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

/** Throws `<what>: it <why>`, the form of every shape refusal here. */
export const refusalOf = (what) => (why) => { throw new Error(`${what}: it ${why}`); };

/** Reads what a swap half gives and wants from the transaction itself, by the sponsor's rule.
 *  A sponsor also limits the coins a half spends. That limit is its own setting, so the caller checks it. */
export function readSwapTerms(tx) {
    const { give, want, inputs, outputs } = swapHalfShape(tx, refusalOf('not a swap half'));
    return { gives: { tokenType: give[0], amount: give[1] }, wants: { tokenType: want[0], amount: want[1] }, inputs, outputs };
}

/** A plain transfer as the sponsor accepts it: an offer and nothing else that nets to zero. Throws otherwise; recipient and amount are commitments. */
export function readTransferShape(tx) {
    return shieldedTransferShape(tx, refusalOf('not a transfer'));
}

/** Default limit of coins one half may spend: the sponsor's default of NIGHTGATE_SPONSOR_MAX_INPUTS. */
export const SWAP_MAX_INPUTS = require('../../srv/utils/config-table.js').configSpec('NIGHTGATE_SPONSOR_MAX_INPUTS').default;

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
    const out = deserializeProven(await loadLedger(), bytes);
    if ('tx' in out) return { ...out, bytes };
    throw new Error(`not a proven transaction (${bytes.length} bytes; ${out.failures.map(([binding, error]) => `${binding}: ${error.slice(0, 60)}`).join(' | ')})`);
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

/** Releases what a proven transaction reserved in a wallet or a facade. `bound` tells whether the transaction is sealed. */
export async function revertProven(wallet, tx, bound, forks) {
    await wallet.revertTransaction(await sealTx(bound ? 'Finalized' : 'Unbound', tx, forks));
}

/** A lane that runs its tasks one at a time, in the order given. A failed task does not hold up the next. */
export function serialLane() {
    let queue = Promise.resolve();
    return (fn) => {
        const run = queue.then(fn, fn);
        queue = run.catch(() => { /* the caller has the error */ });
        return run;
    };
}

/** Creates a wallet for swapping that syncs only the seed's shielded coins. The seed never leaves this process.
 *  It needs `indexerHttpUrl` and `indexerWsUrl`, or an `api` with a gateway key to sync through the gateway's indexer. */
export async function createSwapWallet(opts) {
    const { seedHex, networkId = 'mainnet', accountIndex = 0, nodeUrl, walletState } = opts ?? {};
    assertSeedHex(seedHex, 'createSwapWallet');
    const { indexerHttpUrl, indexerWsUrl } = indexerUrlsFor(opts, 'createSwapWallet');
    const provingMode = opts.provingMode ?? 'wasm';
    if (provingMode !== 'wasm' && provingMode !== 'server') throw new Error(`createSwapWallet: provingMode must be 'wasm' or 'server' (got ${String(provingMode)})`);
    if (provingMode === 'server' && !opts.proofServerUrl) throw new Error("createSwapWallet: provingMode 'server' requires proofServerUrl (a proof server YOU run; it sees the coins you spend)");
    const maxInputs = opts.maxInputs ?? SWAP_MAX_INPUTS;
    if (!Number.isInteger(maxInputs) || maxInputs < 1) throw new Error(`createSwapWallet: maxInputs must be a positive integer (got ${String(opts.maxInputs)})`);
    await assertIndexerAnswers(indexerHttpUrl, 'createSwapWallet');

    const sdk = await loadSwapSdk({ provingMode, proofServerUrl: opts.proofServerUrl, proverMaterialDir: opts.proverMaterialDir, onProgress: opts.onProgress });
    const roleSeeds = await sdk.deriveRoleSeeds(new Uint8Array(Buffer.from(seedHex, 'hex')), accountIndex);
    const keys = sdk.ledger.ZswapSecretKeys.fromSeed(roleSeeds.zswap);

    const configuration = {
        networkId,
        forks: sdk.facade.DefaultForkSchedule,
        ...(nodeUrl ? { relayURL: new URL(nodeUrl) } : {}),
        indexerClientConnection: { indexerHttpUrl, indexerWsUrl },
        txHistoryStorage: new sdk.abstractions.InMemoryTransactionHistoryStorage(sdk.facade.WalletEntrySchema, sdk.facade.mergeWalletEntries),
        costParameters: WALLET_COST_PARAMETERS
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
    const revertBuilt = (tx, bound) => revertProven(wallet, tx, bound, configuration.forks);
    const freeCoins = async () => ((await latest(wallet.state, 'wallet state'))?.availableCoins ?? []).map((c) => c.coin);
    const oneAtATime = serialLane();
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

    // Builds and proves one offer that spends `give` and creates `outputs`. `check` reads the proven transaction, `shape` makes the answer.
    // `says` carries the words of the two error messages: the caller's name, its verb and what it builds.
    const buildOffer = async (says, give, outputs, bind, check, shape) => {
        const spendable = spendableWithin(await freeCoins(), give.tokenType, maxInputs);
        if (spendable < give.amount) {
            throw new Error(`${says.who}: ${says.doing} ${give.amount} of ${give.tokenType.slice(0, 16)} needs more than ${maxInputs} coins; the ${maxInputs} largest free coins hold ${spendable}`);
        }
        plan = { remaining: give.amount, slots: maxInputs };
        let handle;
        try {
            handle = await wallet.initSwap({ [give.tokenType]: give.amount }, outputs);
        } finally {
            plan = null;
        }
        try {
            const unproven = await openTx(handle);
            const inputs = unproven?.guaranteedOffer?.inputs?.length;
            if (Number.isInteger(inputs) && inputs > maxInputs) throw new Error(`${says.who}: the ${says.what} spends ${inputs} coins, more than the ${maxInputs} a sponsor accepts`);
            const proven = await sdk.provingService.prove(unproven);
            const read = check(proven);
            const tx = bind ? proven.bind() : proven;
            const bytes = new Uint8Array(tx.serialize());
            const built = { tx, bound: bind, serializedBytes: bytes.length };
            // The wallet keeps the coins reserved until the transaction lands or `revert` is called.
            return { ...(await shape(built, bytes, read)), revert: () => revertBuilt(tx, bind) };
        } catch (e) {
            await wallet.revertTransaction(handle).catch(() => { /* the build error is the one to report */ });
            throw e;
        }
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
        const says = { who: 'buildTransfer', doing: 'sending', what: 'transfer' };
        return buildOffer(says, leg, [{ type: leg.tokenType, receiverAddress: receiver, amount: leg.amount }], bind !== false, readTransferShape, (built, bytes, shape) => ({
            ...built, txB64: Buffer.from(bytes).toString('base64'),
            terms: { tokenType: leg.tokenType, amount: leg.amount, to: to.trim() }, inputs: shape.inputs
        }));
    });

    const buildHalf = ({ give, want, bind = true } = {}) => oneAtATime(async () => {
        const g = legOf(give, 'give');
        const w = legOf(want, 'want');
        if (g.tokenType === w.tokenType) throw new Error('buildHalf: give and want name the same token type');
        const says = { who: 'buildHalf', doing: 'giving', what: 'half' };
        const asAsked = (proven) => {
            const terms = readSwapTerms(proven);
            if (!sameSwapTerms(terms, { gives: g, wants: w })) {
                throw new Error(`buildHalf: the wallet built a half that gives ${terms.gives.amount} of ${terms.gives.tokenType.slice(0, 16)} for ${terms.wants.amount} of ${terms.wants.tokenType.slice(0, 16)}, not what was asked`);
            }
            return terms;
        };
        return buildOffer(says, g, [{ type: w.tokenType, receiverAddress: ownAddress, amount: w.amount }], bind !== false, asAsked, async (built, bytes, terms) => ({
            ...built, halfB64: Buffer.from(bytes).toString('base64'),
            // Only a sealed half has an offer file.
            ...(built.bound ? { offer: await offerFile().encodeOfferFile(bytes) } : {}),
            terms
        }));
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

        /** The coins the halves and transfers built from this seed keep reserved, with the instant the SDK releases each. Null until the sync saw the booking. */
        async pending() {
            const state = await latest(wallet.state, 'wallet state');
            return (state?.reservedCoins ?? []).map(({ coin, releasableAfter }) => ({
                tokenType: String(coin.type).toLowerCase(), amount: BigInt(coin.value), ttl: releasableAfter ? new Date(releasableAfter).toISOString() : null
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
            if (terms.inputs > maxInputs) throw new Error(`takeOffer: the offer spends ${terms.inputs} coins, more than the ${maxInputs} a sponsor accepts`);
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
