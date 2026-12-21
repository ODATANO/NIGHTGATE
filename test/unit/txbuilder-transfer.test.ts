// `@odatano/nightgate-tx/txbuilder`, plain transfers: the swap wallet builds a fee-free transfer of one
// type to another shielded address for `sponsorTransfer`, and `readTransferShape` checks what the
// sponsor checks. Against a fake wallet SDK; the live path is covered by the probes.

import { describe, it, expect, vi } from 'vitest';
import { bech32m } from '@scure/base';
import { withSdk, offerTx, fakeShieldedSdk, TOKEN_A as A } from '../fixtures/txbuilder-fakes';

vi.mock('@midnightntwrk/ledger-v9', () => ({
    Transaction: { deserialize: () => { throw new Error('not used here'); } },
    ZswapSecretKeys: { fromSeed: () => ({ coinPublicKey: 'c1'.repeat(32), encryptionPublicKey: 'e1'.repeat(32) }) }
}));

vi.mock('../../src/txbuilder/wallet-tx.mjs', async (importOriginal) =>
    (await vi.importActual<typeof import('../fixtures/txbuilder-fakes')>('../fixtures/txbuilder-fakes')).walletTxWithPlainHandles(await importOriginal<object>()));
vi.mock('../../src/txbuilder/api-provider.mjs', async (importOriginal) =>
    (await vi.importActual<typeof import('../fixtures/txbuilder-fakes')>('../fixtures/txbuilder-fakes')).apiProviderWithIndexerCheck(await importOriginal<object>()));
vi.mock('../../src/txbuilder/wallet-sdk.mjs', async () =>
    (await vi.importActual<typeof import('../fixtures/txbuilder-fakes')>('../fixtures/txbuilder-fakes')).walletSdkFromSeam());

const importTxBuilder = () => import('../../src/txbuilder/index.mjs' as string);

/** A proven transfer: one offer and no deltas, as the ledger drops zero entries. */
const transferTx = (offer: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => offerTx([], offer, top);

describe('readTransferShape', () => {
    it('accepts an offer and nothing else that nets to zero', async () => {
        const { readTransferShape } = await importTxBuilder();
        expect(readTransferShape(transferTx())).toEqual({ inputs: 1, outputs: 2 });
    });

    it('refuses intents, fallible offers, transients, contract coins, odd coin counts and a net change', async () => {
        const { readTransferShape } = await importTxBuilder();
        expect(() => readTransferShape(transferTx({}, { intents: new Map([[1, {}]]) }))).toThrow(/carries an intent/);
        expect(() => readTransferShape(transferTx({}, { fallibleOffer: { inputs: [{}] } }))).toThrow(/fallible offer/);
        expect(() => readTransferShape(transferTx({ transients: [{}] }))).toThrow(/transient coin/);
        expect(() => readTransferShape(transferTx({ outputs: [{ contractAddress: 'aa'.repeat(32) }] }))).toThrow(/contract-owned coin/);
        expect(() => readTransferShape(transferTx({ inputs: [] }))).toThrow(/spends no coin/);
        expect(() => readTransferShape(transferTx({ outputs: [{}, {}, {}] }))).toThrow(/carries 3 outputs/);
        expect(() => readTransferShape(transferTx({ deltas: new Map([[A, 5n]]) }))).toThrow(/does not net to zero/);
    });
});

describe('createSwapWallet().buildTransfer', () => {
    const SEED = 'ab'.repeat(64);
    const URLS = { networkId: 'preprod', indexerHttpUrl: 'https://indexer.example/api/v3/graphql', indexerWsUrl: 'wss://indexer.example/api/v3/graphql/ws' };
    // A real shielded address: 64 bytes, 132 characters, beyond the 90-character default of bech32.
    const TO_BYTES = Uint8Array.from({ length: 64 }, (_, i) => i);
    const TO = bech32m.encode('mn_shield-addr_preprod', bech32m.toWords(TO_BYTES), false);
    const BOUND_BYTES = Uint8Array.from({ length: 40 }, (_, i) => i);

    /** The swap wallet's SDK, whose prover returns one transfer of the given offer shape. */
    function fakeSdk(shape: Record<string, unknown> = {}) {
        const proven = transferTx(shape);
        proven.serialize = () => BOUND_BYTES;
        proven.bind = () => ({ ...proven, isBound: true, serialize: () => BOUND_BYTES });
        return fakeShieldedSdk({ prove: () => proven });
    }

    it('asks the wallet for a same-type swap to the decoded recipient and returns the bound bytes', async () => {
        const { createSwapWallet } = await importTxBuilder();
        const { sdk, calls } = fakeSdk();
        const wallet = await createSwapWallet(withSdk(sdk, { ...URLS, seedHex: SEED }));
        const built = await wallet.buildTransfer({ tokenType: A, amount: '700', to: TO });
        expect(calls.decoded).toEqual([['preprod', 'shield-addr', 'preprod', 64]]);
        const outputs = [{ type: A, receiverAddress: { data: Buffer.from(TO_BYTES) }, amount: 700n }];
        expect(calls.initSwap[0]).toEqual({ inputs: { [A]: 700n }, outputs });
        expect(calls.proven).toEqual([{ unproven: true, inputs: { [A]: 700n }, outputs, guaranteedOffer: { inputs: [undefined] } }]);
        expect(built).toMatchObject({ bound: true, serializedBytes: 40, inputs: 1, terms: { tokenType: A, amount: 700n, to: TO } });
        expect(built.txB64).toBe(Buffer.from(BOUND_BYTES).toString('base64'));
        await built.revert();
        expect(calls.reverted).toHaveLength(1);
        const unbound = await wallet.buildTransfer({ tokenType: A, amount: 1n, to: TO, bind: false });
        expect(unbound.bound).toBe(false);
    });

    it('refuses a bad address, an unaffordable amount and a built transaction that is not a transfer', async () => {
        const { createSwapWallet } = await importTxBuilder();
        const { sdk, calls } = fakeSdk();
        const wallet = await createSwapWallet(withSdk(sdk, { ...URLS, seedHex: SEED }));
        await expect(wallet.buildTransfer({ tokenType: A, amount: 1n, to: 'addr_test1xyz' })).rejects.toThrow(/not a shielded address of preprod/);
        await expect(wallet.buildTransfer({ tokenType: A, amount: 1n, to: '' })).rejects.toThrow(/to must be a shielded address/);
        await expect(wallet.buildTransfer({ tokenType: A, amount: 9000n, to: TO })).rejects.toThrow(/needs more than 4 coins/);
        expect(calls.initSwap).toHaveLength(0);

        const odd = fakeSdk({ deltas: new Map([[A, 3n]]) });
        const other = await createSwapWallet(withSdk(odd.sdk, { ...URLS, seedHex: SEED }));
        await expect(other.buildTransfer({ tokenType: A, amount: 5n, to: TO })).rejects.toThrow(/not a transfer: it does not net to zero/);
        // the coins of the failed build go back to the wallet
        expect(odd.calls.reverted).toHaveLength(1);
    });
});
