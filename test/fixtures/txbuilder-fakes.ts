/** Stand-ins for the seams of the txbuilder wallets: sealed handles, the indexer check, the SDK packages,
 *  the address codecs and the wallet SDK of the swap wallet. */

import { vi } from 'vitest';

export type Coin = { type: string; value: bigint };
/** What the swap wallet asks of `initSwap` per output. */
export type SwapOutput = { type: string; amount: bigint; receiverAddress: unknown };

export const TOKEN_A = 'a1'.repeat(32);
export const TOKEN_B = 'b2'.repeat(32);

/** The indexer check before a wallet starts: what it was asked, and the error it throws while `fail` is set. */
export const indexerCheck = {
    calls: [] as Array<[string, string]>,
    fail: null as Error | null,
    reset() { this.calls.length = 0; this.fail = null; }
};

/** api-provider.mjs with the indexer check answered by `indexerCheck`. Its own tests ask a stand-in indexer. */
export function apiProviderWithIndexerCheck<T extends object>(actual: T): T {
    return {
        ...actual,
        assertIndexerAnswers: async (url: string, who: string) => {
            indexerCheck.calls.push([url, who]);
            if (indexerCheck.fail) throw indexerCheck.fail;
        }
    };
}

/** wallet-tx.mjs with plain records as sealed handles: `sealTx` gives `{ sealed, tx, forks }`, `openTx` reads `tx` back. */
export function walletTxWithPlainHandles<T extends object>(actual: T): T {
    return {
        ...actual,
        sealTx: async (stage: string, tx: unknown, forks: unknown) => ({ sealed: stage, tx, forks }),
        openTx: async (handle: { tx: unknown }) => handle.tx,
        shieldedKeysByEpoch: async () => ({ v8: 'keys-v8', v9: 'keys-v9' })
    };
}

const sdkSeam = { sdk: undefined as unknown };

/** wallet-sdk.mjs: every wallet gets the SDK packages last given to `withSdk`. */
export function walletSdkFromSeam() {
    return { loadSwapSdk: async () => sdkSeam.sdk, loadUnshieldedSdk: async () => sdkSeam.sdk };
}

/** Hands `sdk` to the next wallet the test creates and returns its options. */
export function withSdk<T>(sdk: unknown, opts: T): T {
    sdkSeam.sdk = sdk;
    return opts;
}

/** A proven transaction with one guaranteed shielded offer, as the wallet builds a swap half or a transfer. */
export function offerTx(deltas: Array<[string, bigint]> = [], offer: Record<string, unknown> = {}, top: Record<string, unknown> = {}): any {
    return {
        intents: new Map(),
        fallibleOffer: undefined,
        guaranteedOffer: { inputs: [{}], outputs: [{}, {}], transients: [], deltas: new Map(deltas), ...offer },
        // Nothing left over in the segment, as for a transfer that nets to zero.
        imbalances: () => new Map(),
        ...top
    };
}

/** The address codecs of the wallet SDK. A decoded address is `{ data }`, and `decoded` records each decode. */
export function fakeAddressFormat(decoded: unknown[][] = []) {
    const codec = {
        decode: (network: string, repr: { type: string; network: string | symbol; data: Buffer }) => {
            decoded.push([network, repr.type, repr.network, repr.data.length]);
            return { data: repr.data };
        }
    };
    return {
        mainnet: Symbol('Mainnet'),
        MidnightBech32m: class {
            static prefix = 'mn';
            static encode(network: string) { return { toString: () => `mn_shield-addr_${network}1own` }; }
            constructor(readonly type: string, readonly network: string | symbol, readonly data: Buffer) { /* records the parts */ }
        },
        ShieldedAddress: { codec },
        UnshieldedAddress: { codec }
    };
}

export interface ShieldedSdkOptions {
    coins?: Coin[];
    balances?: Record<string, bigint>;
    pendingCoins?: Coin[];
    reservedCoins?: Array<{ coin: Coin; releasableAfter?: Date }>;
    unprovenInputs?: number;   // default the number of coins picked; the inputs the unproven transaction reports
    prove: (unproven: any) => unknown;
}

/** The wallet SDK of the swap wallet. Its `initSwap` picks coins one by one through the coin selection that the swap wallet configures. */
export function fakeShieldedSdk(options: ShieldedSdkOptions) {
    const calls = {
        initSwap: [] as Array<{ inputs: Record<string, bigint>; outputs: SwapOutput[] }>,
        reverted: [] as unknown[],
        restored: [] as string[],
        started: 0,
        stopped: 0,
        proven: [] as unknown[],
        picked: [] as bigint[][],
        order: [] as string[],
        decoded: [] as unknown[][]
    };
    const coins = options.coins ?? [{ type: TOKEN_A, value: 5000n }, { type: TOKEN_B, value: 5000n }];
    let selection: (pool: Coin[], type: string, amount: bigint, context: object) => Coin | undefined = () => undefined;
    const ownAddress = { own: 'address' };
    const state = {
        balances: options.balances ?? { [TOKEN_A]: 5000n },
        availableCoins: coins.map(coin => ({ coin })),
        pendingCoins: (options.pendingCoins ?? []).map(coin => ({ coin, ttl: undefined })),
        reservedCoins: options.reservedCoins ?? []
    };
    const wallet = {
        state: { subscribe: (observer: { next: (s: typeof state) => void }) => { observer.next(state); return { unsubscribe() { /* nothing to release */ } }; } },
        start: vi.fn(async () => { calls.started++; }),
        stop: vi.fn(async () => { calls.stopped++; }),
        getAddress: vi.fn(async () => ownAddress),
        waitForSyncedState: vi.fn(async () => ({})),
        serializeState: vi.fn(async () => '{"saved":true}'),
        balanceTransaction: vi.fn(async (tx: unknown) => {
            calls.order.push('balance');
            return { balanced: tx, picked: selection([...coins], TOKEN_A, 0n, {})?.value };
        }),
        initSwap: vi.fn(async (inputs: Record<string, bigint>, outputs: SwapOutput[]) => {
            calls.order.push('initSwap');
            calls.initSwap.push({ inputs, outputs });
            // A coin pick outside the swap wallet's lane would run here, between the half's picks.
            await new Promise(resolve => setImmediate(resolve));
            const [[type, amount]] = Object.entries(inputs);
            let pool = [...coins];
            let got = 0n;
            const picked: bigint[] = [];
            while (got < amount) {
                const coin = selection(pool, type, amount - got, {});
                if (!coin) throw new Error(`Insufficient Funds: could not balance ${type}`);
                picked.push(coin.value);
                got += coin.value;
                pool = pool.filter(c => c !== coin);
            }
            calls.picked.push(picked);
            return { stage: 'Unproven', tx: { unproven: true, inputs, outputs, guaranteedOffer: { inputs: Array.from({ length: options.unprovenInputs ?? picked.length }) } } };
        }),
        revertTransaction: vi.fn(async (tx: unknown) => { calls.reverted.push(tx); })
    };
    const factory = {
        startWithSeed: vi.fn(async () => wallet),
        restore: vi.fn((saved: string) => { calls.restored.push(saved); return wallet; })
    };
    const sdk = {
        ledger: { ZswapSecretKeys: { fromSeed: () => ({ coinPublicKey: 'c1'.repeat(32), encryptionPublicKey: 'e1'.repeat(32) }) } },
        shielded: { CustomForkingShieldedWallet: vi.fn((_config: unknown, _v1: unknown, _v2: unknown) => factory) },
        shieldedV1: { V1Builder: class { withDefaults() { return this; } } },
        shieldedV2: {
            V2Builder: class {
                withDefaults() { return this; }
                withCoinSelection(make: () => typeof selection) { selection = make(); return this; }
                withMigration() { return this; }
            },
            Migration: { makeCrossLedgerMigration: () => ({}) }
        },
        chainVersion: { makeIndexerChainVersionProbe: () => ({}) },
        shieldedKeysByEpoch: async () => ({ v8: 'keys-v8', v9: 'keys-v9' }),
        abstractions: { InMemoryTransactionHistoryStorage: class { /* storage stand-in */ } },
        facade: { WalletEntrySchema: {}, mergeWalletEntries: () => ({}), DefaultForkSchedule: { v9: 2_000_000n } },
        addressFormat: fakeAddressFormat(calls.decoded),
        deriveRoleSeeds: async () => ({ zswap: new Uint8Array(32), dust: new Uint8Array(32), night: new Uint8Array(32) }),
        provingService: {
            prove: vi.fn(async (unproven: unknown) => {
                calls.proven.push(unproven);
                return options.prove(unproven);
            })
        }
    };
    return { sdk, wallet, factory, calls, ownAddress };
}
