/** srv/midnight/wallet-worker.ts in the test thread. `parentPort` is a fake, MessageChannel is real, and the SDK packages are stubbed,
 *  so `init` builds a fake facade through the real buildFacade. The bodies of the facade operations run in the live e2e scripts. */

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeParentPort } = await vi.importActual<typeof import('../fixtures/fake-parent-port')>('../fixtures/fake-parent-port');
    return workerThreadsWithFakeParentPort(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});
// The submit watch is read at module load: 3 s here instead of the 75 s default,
// so the watchdog test runs in seconds while every other submit in this file resolves well within it.
process.env.NIGHTGATE_SUBMIT_WATCH_TIMEOUT_MS = '3000';
process.env.NIGHTGATE_SUBMIT_INTENT_ACK_TIMEOUT_MS = '1000';
// The fakes below have no phases; the outer backstop (connect + request + watch + min(10 s, watch)) is what bounds a hung fake.
process.env.NIGHTGATE_SUBMIT_CONNECT_TIMEOUT_MS = '500';
process.env.NIGHTGATE_SUBMIT_REQUEST_TIMEOUT_MS = '500';
// The indexer visibility wait after the awaited status is 0 here, because the fake indexer never knows a transaction.
// The test 'the ledger result is checked after Finalized too' turns it on.
process.env.NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS = '0';
// evict awaits the main thread's ack of its final save (bounded); the fake
// parent port acks nothing unless a test says so, so keep the bound short.
process.env.NIGHTGATE_RESTORE_SAVE_ACK_TIMEOUT_MS = '50';

// ---- SDK seams --------------------------------------------------------------

vi.mock('../../srv/utils/wallet-hd', async () => ({
    ...(await vi.importActual<typeof import('../../srv/utils/wallet-hd')>('../../srv/utils/wallet-hd')),
    deriveRoleSeeds: vi.fn(async () => ({
        zswap: new Uint8Array(32).fill(1),
        dust: new Uint8Array(32).fill(2),
        night: new Uint8Array(32).fill(3)
    }))
}));

const verifyCollapsedDustInHelper = vi.hoisted(() => vi.fn(async (): Promise<{ ok: true } | { ok: false; reason: string }> => ({ ok: true })));
vi.mock('../../srv/midnight/worker/dust-verify', () => ({ verifyCollapsedDustInHelper }));

vi.mock('../../srv/submission/contract-witnesses', () => ({
    deriveAttestationSecret: vi.fn(() => new Uint8Array(32).fill(9)),
    deriveTokenFactoryIssuerSecret: vi.fn(() => new Uint8Array(32).fill(8)),
    getContractWitnessFactory: vi.fn(),
    // The fake artifact is no vault, so a deploy gets no constructor arguments.
    isVaultLineage: () => false
}));

const zswapClear = vi.hoisted(() => (vi.fn()));
// Ledger seams the unbound sponsor path crosses (deserialize the caller tx,
// assemble the dust-only intent); overridden per test.
const ledgerTx = vi.hoisted(() => ({
    deserialize: vi.fn(),
    fromParts: vi.fn((..._a: any[]) => ({ addIntent: (segment: any, intent: any) => ({ dustUnproven: true, segment, intent }) }))
}));
// The wallet SDK passes transactions as handles. A fake handle serializes to a token
// that `Transaction.deserialize` maps back to the sealed object.
const walletTx = vi.hoisted(() => {
    const sealed = new WeakMap<Uint8Array, unknown>();
    const handles = new WeakSet<object>();
    const adopt = vi.fn((stage: string, tx: any, protocolVersion: unknown) => {
        const bytes = new Uint8Array([0xfe]);
        sealed.set(bytes, tx);
        const handle = { stage, tx, protocolVersion, serialize: () => bytes };
        handles.add(handle);
        return handle;
    });
    return { sealed, adopt, is: (v: unknown) => typeof v === 'object' && v !== null && handles.has(v) };
});
// The ledger 9 Transaction class: the sponsor checks that a proven dust spend is an instance of it.
const LedgerTxClass = vi.hoisted(() => class FakeLedgerTransaction {
    static deserialize(...a: any[]) {
        const bytes = a[3];
        if (bytes instanceof Uint8Array && walletTx.sealed.has(bytes)) return walletTx.sealed.get(bytes);
        return ledgerTx.deserialize(...a);
    }
    static fromParts(...a: any[]) { return ledgerTx.fromParts(...a); }
});
/** A fake ledger 9 transaction with the given members. */
/** The fake facade balances whatever it is given, so the unbound transaction of a test carries nothing. */
const UNBOUND_TX: any = {};

function v9Tx<T extends object>(members: T): T {
    return Object.assign(Object.create(LedgerTxClass.prototype), members);
}
/** The caller bytes read only as an unbound transaction: the bound read fails, as for real pre-binding bytes. */
/** The arguments that sponsor one vault `attest` call from the given wallet. The bytes are a stand-in, the ledger is mocked. */
function sponsorArgs(sponsorSessionId: string) {
    return { sponsorSessionId, unboundTxB64: Buffer.from('caller-tx').toString('base64'), networkId: 'preprod', allowedContracts: ['aa'.repeat(32)], allowedCircuits: ['attest'] };
}

function mockUnboundCaller(make: () => unknown) {
    ledgerTx.deserialize.mockImplementation((...a: any[]) => {
        if (a[2] === 'binding') throw new Error('not a bound transaction');
        return make();
    });
}
/** Seals a fake transaction like the facade returns it. */
function handleOf(tx: any, stage = 'Finalized') {
    return walletTx.adopt(stage, tx, 9_000_000n);
}
/** Matches the handle a bare transaction was sealed into. */
function sealedHandle(tx: unknown, stage = 'Finalized') {
    return expect.objectContaining({ stage, tx });
}
vi.mock('@midnightntwrk/ledger-v9', () => ({
    ZswapSecretKeys: {
        fromSeed: vi.fn(() => ({ coinPublicKey: 'cpk', encryptionPublicKey: 'epk', clear: zswapClear }))
    },
    DustSecretKey: { fromSeed: vi.fn(() => ({ dustKey: true })) },
    LedgerParameters: {
        initialParameters: vi.fn(() => ({ dust: { dustParams: true } })),
        deserialize: vi.fn((bytes: Uint8Array) => ({ ofTipBlock: Buffer.from(bytes).toString('hex') }))
    },
    nativeToken: vi.fn(() => ({ raw: 'night-raw-type' })),
    Transaction: LedgerTxClass,
    Intent: { new: vi.fn(() => ({})) },
    DustActions: class { constructor(..._a: any[]) { /* stub */ } }
}));
/** The dust keys a fresh dust wallet starts with, one per ledger generation. */
const DUST_KEYS_BY_EPOCH = { v8: { v8DustKey: true }, v9: { dustKey: true } };
vi.mock('@midnightntwrk/ledger-v8', () => ({
    ZswapSecretKeys: { fromSeed: vi.fn(() => ({ v8ZswapKeys: true })) },
    DustSecretKey: { fromSeed: vi.fn(() => ({ v8DustKey: true })) }
}));

// Receiver-address parsing + address encoding go through the real
// parseReceiverAddress/encodeAddressString; only the SDK codec is stubbed.
vi.mock('@midnightntwrk/wallet-sdk-address-format', () => ({
    mainnet: Symbol('Mainnet'),
    MidnightBech32m: class {
        static prefix = 'mn';
        static encode = vi.fn((_net: string, addr: any) => ({ toString: () => `enc:${JSON.stringify(addr)}` }));
        constructor(readonly type: string, readonly network: string | symbol, readonly data: Buffer) { /* records the parts */ }
        decode() { return { decoded: `${this.type}:${this.data.length}` }; }
    },
    ShieldedAddress: class {},
    UnshieldedAddress: class {},
    DustAddress: class {}
}));

// Contract-path SDK seams (loadContractsSdk + buildWorkerContractProviders).
const findDeployedContract = vi.hoisted(() => (vi.fn()));
const ContractTypeError = vi.hoisted(() => class ContractTypeError extends Error {});
const deployContractSdk = vi.hoisted(() => (vi.fn()));
vi.mock('@midnightntwrk/midnight-js-contracts', () => ({ findDeployedContract, deployContract: deployContractSdk, ContractTypeError }));
// The scope of a batch has its own tests. Here the worker's part around it is the subject.
const runBatchInScopeMock = vi.hoisted(() => (vi.fn()));
vi.mock('../../src/shared/batch-call-scope.mjs', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../src/shared/batch-call-scope.mjs')>()),
    runBatchInScope: runBatchInScopeMock
}));
// Query methods findDeployedContract hits per call; tracked so the
// withFindContractQueryCache tests can count underlying indexer fetches.
const publicDataMethods = vi.hoisted(() => ({
    watchForDeployTxData: vi.fn(async () => ({ deployTxData: true })),
    queryDeployContractState: vi.fn(async () => ({ deployState: true })),
    queryContractState: vi.fn(async () => ({ currentState: true })),
    queryZSwapAndContractState: vi.fn(async () => ({ zswapAndState: true }))
}));
vi.mock('@midnightntwrk/midnight-js-indexer-public-data-provider', () => ({
    indexerPublicDataProvider: vi.fn(() => ({ tag: 'publicData', ...publicDataMethods }))
}));
const proveTxMock = vi.hoisted(() => (vi.fn(async () => ({ proven: true }))));
const httpClientProofProvider = vi.hoisted(() => (vi.fn(() => ({ tag: 'http-proof', proveTx: proveTxMock }))));
vi.mock('@midnightntwrk/midnight-js-http-client-proof-provider', () => ({ httpClientProofProvider }));
vi.mock('@midnightntwrk/midnight-js-node-zk-config-provider', () => ({
    NodeZkConfigProvider: vi.fn().mockImplementation(function (dir: string) { return { tag: 'zkConfig', directory: dir }; } as any)
}));
vi.mock('@midnightntwrk/compact-js', () => ({
    CompiledContract: {
        make: vi.fn(() => ({ pipe: vi.fn(() => ({ compiled: true })) })),
        withVacantWitnesses: vi.fn(),
        withWitnesses: vi.fn(() => vi.fn()),
        withCompiledFileAssets: vi.fn(() => vi.fn())
    },
    parseContractKeyLocation: vi.fn(() => undefined),
    hashVerifierKey: vi.fn(() => 'vk-hash')
}));

const shieldedStart = vi.hoisted(() => (vi.fn(() => 'sh-fresh')));
const shieldedRestore = vi.hoisted(() => (vi.fn(() => 'sh-restored')));
vi.mock('@midnightntwrk/wallet-sdk-shielded', () => ({
    ShieldedWallet: vi.fn(() => ({ startWithSeed: shieldedStart, restore: shieldedRestore }))
}));

const unshieldedStart = vi.hoisted(() => (vi.fn(() => 'un-fresh')));
const unshieldedRestore = vi.hoisted(() => (vi.fn(() => 'un-restored')));
vi.mock('@midnightntwrk/wallet-sdk-unshielded-wallet', () => ({
    UnshieldedWallet: vi.fn(() => ({ startWithPublicKey: unshieldedStart, restore: unshieldedRestore })),
    createKeystore: vi.fn(() => ({
        keystore: true,
        signData: vi.fn(() => 'night-signature'),
        getPublicKey: vi.fn(() => 'night-verifying-key')
    })),
    PublicKey: { fromKeyStore: vi.fn(() => 'night-pub') }
}));

const dustStart = vi.hoisted(() => (vi.fn(() => 'du-fresh')));
const dustRestore = vi.hoisted(() => (vi.fn(() => 'du-restored')));
vi.mock('@midnightntwrk/wallet-sdk-dust-wallet', () => ({
    DustWallet: vi.fn(() => ({ startWithSeed: dustStart, restore: dustRestore }))
}));
// CoreWallet.spendCoins (unbound sponsor build): functional, returns the spends
// and an updated wallet the worker discards.
const spendCoins = vi.hoisted(() => (vi.fn((_state: any, _sk: any, coins: any[]) =>
    [coins.map((c: any) => ({ oldNullifier: `nul-${c.token.backingNight}` })), { updated: true }])));
// The fixtures carry the ledger 9 core state at `walletState.state`. A sponsor fixture's core
// lists its free notes through `availableNotes`, which the coins capability reads.
vi.mock('@midnightntwrk/wallet-sdk-dust-wallet/v2', () => ({
    CoreWallet: { spendCoins },
    coreStateOf: (ws: any) => (ws?.state && typeof ws.state === 'object' ? { _tag: 'Some', value: ws.state } : { _tag: 'None' }),
    CoinsAndBalances: {
        makeDefaultCoinsAndBalancesCapability: () => ({ getAvailableCoins: (core: any, at: Date) => core?.availableNotes?.(at) ?? [] })
    },
    Keys: { makeDefaultKeysCapability: () => ({}) }
}));
/** A dust wallet state whose core state lists `notes` as free. */
function dustStateOf(notes: (at: Date) => unknown[]) {
    return { state: { availableNotes: notes } };
}

vi.mock('@midnightntwrk/wallet-sdk-abstractions', () => ({
    InMemoryTransactionHistoryStorage: class { constructor(..._a: any[]) { /* stub */ } },
    WalletTransaction: { adopt: walletTx.adopt, is: walletTx.is }
}));

const makeV9WasmProvingService = vi.hoisted(() => (vi.fn((..._args: any[]): any => ({ wasmProver: true }))));
vi.mock('@midnightntwrk/wallet-sdk-capabilities/proving', () => ({
    makeV9WasmProvingService
}));
// Dedicated per-submit node clients of the unbound sponsor path: each
// makeDefaultSubmissionService call is one client with its own socket.
const submitServices = vi.hoisted(() => [] as Array<{ submitTransaction: any; close: any }>);
const makeDefaultSubmissionService = vi.hoisted(() => (vi.fn((_cfg: any): any => {
    const svc = { submitTransaction: vi.fn(async (_tx: any, _status: string) => undefined), close: vi.fn(async () => undefined) };
    submitServices.push(svc);
    return svc;
})));
vi.mock('@midnightntwrk/wallet-sdk-capabilities/submission', () => ({
    makeDefaultSubmissionService
}));

// wasm mode shares one key-material provider via wasm-proof-provider's
// loadDeps; stub its ESM imports so no real SDK loads in unit tests.
vi.mock('@midnightntwrk/zkir-v2', () => ({ provingProvider: vi.fn(() => ({})) }));
vi.mock('@midnightntwrk/zkir-v3', () => ({ provingProvider: vi.fn(() => ({})) }));
vi.mock('@midnightntwrk/midnight-js-types', () => ({
    zkConfigToProvingKeyMaterial: vi.fn(),
    createLedger9ProofProvider: vi.fn((pp: any) => ({ proveTx: vi.fn(), from: pp })),
    // The real factories narrow `{ version: 'v9', tx }`; the fakes pass the call straight through.
    createLedger9WalletProvider: (impl: any) => ({ supportedEras: ['v9'], ...impl }),
    createLedger9MidnightProvider: (submitTx: any) => ({ supportedEras: ['v9'], submitTx })
}));
const sharedKeyProvider = vi.hoisted(() => ({ lookupKey: vi.fn(), getParams: vi.fn() }));
vi.mock('@midnightntwrk/wallet-sdk-prover-client/effect', () => ({
    WasmProver: { makeV9KeyMaterialProvider: () => sharedKeyProvider }
}));

// The facade mock invokes the shielded/unshielded/dust factory closures like
// the real WalletFacade.init does, so buildFacade's restore-vs-fresh selection
// actually executes.
const facadeState = vi.hoisted(() => ({
    current: { dust: { progress: { appliedIndex: '0', isConnected: false } } } as any
}));
const facadeInit = vi.hoisted(() => (vi.fn()));
vi.mock('@midnightntwrk/wallet-sdk-facade', () => ({
    WalletFacade: { init: facadeInit, resolveConfiguration: (c: any) => ({ ...c, forks: { v9: 9_000_000n } }) },
    // Same test as the real one: a recipe is an object with one of the three recipe types.
    BalancingRecipe: {
        isRecipe: (v: any) => typeof v === 'object' && v !== null && ['FINALIZED_TRANSACTION', 'UNBOUND_TRANSACTION', 'UNPROVEN_TRANSACTION'].includes(v.type)
    },
    WalletEntrySchema: { schema: true },
    mergeWalletEntries: vi.fn()
}));

// getDustStreamTip probes the indexer via a one-shot graphql-transport-ws
// subscription; this fake speaks just enough of the protocol.
const wsTip = vi.hoisted(() => ({ maxId: '100' as string | null, block: null as { height: string; timestamp: number } | null }));
vi.mock('ws', () => {
    class FakeWebSocket {
        private handlers: Record<string, Array<(...a: any[]) => void>> = {};
        constructor(_url: string, _proto: string) {
            setImmediate(() => this.emit('open'));
        }
        on(ev: string, fn: (...a: any[]) => void) { (this.handlers[ev] ??= []).push(fn); return this; }
        emit(ev: string, ...args: any[]) { for (const fn of this.handlers[ev] ?? []) fn(...args); }
        send(raw: string) {
            const m = JSON.parse(raw);
            if (m.type === 'connection_init') {
                setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ type: 'connection_ack' }))));
            } else if (m.type === 'subscribe') {
                // Answers under the field the query names: a ledger-event stream (dust or zswap) or blocks.
                const field = /subscription \{ (\w+)/.exec(String(m.payload?.query))?.[1] ?? 'dustLedgerEvents';
                const answer = field === 'blocks'
                    ? (wsTip.block == null ? { type: 'error' } : { type: 'next', payload: { data: { blocks: wsTip.block } } })
                    : (wsTip.maxId == null ? { type: 'error' } : { type: 'next', payload: { data: { [field]: { id: 0, maxId: wsTip.maxId } } } });
                setImmediate(() => this.emit('message', Buffer.from(JSON.stringify(answer))));
            }
        }
        close() { this.emit('close'); }
    }
    return { default: FakeWebSocket, WebSocket: FakeWebSocket };
});

import { FEE_BLOCKS_MARGIN } from '../../src/shared/wallet-costs.mjs';
import { MessageChannel } from 'node:worker_threads';
import type { InspectedTx } from '../../srv/midnight/worker/sponsor';

type SegmentIntent = NonNullable<InspectedTx['intents']> extends ReadonlyMap<number, infer I> ? I : never;
import { bech32m } from '@scure/base';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { computeArtifactGenerationDigest } from '../../srv/submission/artifact-digest';
import { fakeParentPort, answerFromStore, type PostedMessage } from '../fixtures/fake-parent-port';
import { callWorker } from '../fixtures/worker-call';

// The worker reads a contract only from the snapshot of its digest, so the stand-in contract carries one.
const SNAPSHOT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-dispatch-snap-'));
process.env.NIGHTGATE_ARTIFACT_SNAPSHOT_DIR = SNAPSHOT_ROOT;
afterAll(() => { fs.rmSync(SNAPSHOT_ROOT, { recursive: true, force: true }); });
const FAKE_FILES = {
    artifactPath: path.resolve(process.cwd(), 'test/fixtures/fake-contract-artifact.mjs'),
    privateStateId: 'fakePrivateState',
    zkConfigPath: path.resolve(process.cwd(), 'test/fixtures')
};
const FAKE_REGISTRATION = { ...FAKE_FILES, artifactDigest: computeArtifactGenerationDigest(FAKE_FILES) };

const addressOf = (prefix: string, bytes: number) => bech32m.encode(prefix, bech32m.toWords(new Uint8Array(bytes).fill(1)), false);
const UNSHIELDED_RECEIVER = addressOf('mn_addr_preprod', 32);
const SHIELDED_RECEIVER = addressOf('mn_shield-addr_preprod', 64);
const DUST_ADDRESS = addressOf('mn_dust_preprod', 32);

function makeFakeFacade() {
    const facade: any = {
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        shielded: { serializeState: vi.fn(async () => 'BLOB-SH') },
        unshielded: { serializeState: vi.fn(async () => 'BLOB-UN') },
        dust: { serializeState: vi.fn(async () => 'BLOB-DU'), getAddress: vi.fn(async () => DUST_ADDRESS) },
        state: () => ({
            subscribe(obs: any) { obs.next({ activeProtocolVersion: 9_000_000, ...facadeState.current }); return { unsubscribe() { /* noop */ } }; }
        }),
        waitForSyncedState: vi.fn(async () => undefined),
        revert: vi.fn(async () => undefined),
        transferTransaction: vi.fn(async () => ({ type: 'UNPROVEN_TRANSACTION', transaction: handleOf({ unproven: true }, 'Unproven') })),
        signRecipe: vi.fn(async (r: any) => r),
        // identifiers(): every submit announces the last one before broadcasting; it is the txId
        finalizeRecipe: vi.fn(async () => handleOf({ finalized: true, identifiers: () => ['tx-hash-fixture'], transactionHash: () => 'ledger-hash' })),
        // Never used by the worker (the facade's submit hangs until its socket closes); asserted absent.
        submitTransaction: vi.fn(async () => 'never'),
        calculateTransactionFee: vi.fn(async () => 42n),
        registerNightUtxosForDustGeneration: vi.fn(async () => ({ type: 'UNPROVEN_TRANSACTION', transaction: handleOf({ reg: true }, 'Unproven') })),
        deregisterFromDustGeneration: vi.fn(async () => ({ type: 'UNPROVEN_TRANSACTION', transaction: handleOf({ dereg: true }, 'Unproven') })),
        balanceUnprovenTransaction: vi.fn(async () => ({ type: 'UNPROVEN_TRANSACTION', transaction: handleOf({ balanced: true }, 'Unproven') })),
        // Proves the sponsor's dust spend. Tests that sponsor replace it.
        provingService: { prove: vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-proven-default'], transactionHash: () => 'ledger-hash' }) }) })) }
    };
    return facade;
}

/** An indexer whose newest block is 500, made at `timestampMs`, or at the time of each read when it is left out. */
function stubIndexerTip(timestampMs?: number): void {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: { block: { height: '500', timestamp: timestampMs ?? Date.now() } } }) })));
}

/** A fresh indexer tip and a wallet at the tip of the dust stream, so the strict sync check passes at once. */
function withSyncedWallet(state: Record<string, unknown> = {}): void {
    stubIndexerTip();
    facadeState.current = { ...state, dust: { progress: { appliedIndex: '100', isConnected: true } } };
    wsTip.maxId = '100';
}

/** Runs a call on a wallet far behind the tip, with the clock moved past the sync wait. */
async function callBehindTip(method: string, args: Record<string, unknown>): Promise<any> {
    facadeState.current = { dust: { progress: { appliedIndex: '10', isConnected: true } } };
    wsTip.maxId = '100000';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
        const pending = rpc(method, { ...args, syncTimeoutMs: 1000 });
        await vi.advanceTimersByTimeAsync(8000);
        return await pending;
    } finally {
        vi.useRealTimers();
    }
}

/** Every dedicated submit client, pooled and future, answers with `impl` until the returned restore runs. */
function withSubmit(impl: (tx: any, status: string, ctx: any) => Promise<any>): () => void {
    for (const svc of submitServices) svc.submitTransaction.mockImplementation(impl);
    makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
        const svc = { submitTransaction: vi.fn(impl), close: vi.fn(async () => undefined) };
        submitServices.push(svc);
        return svc;
    });
    return () => {
        makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
            const svc = { submitTransaction: vi.fn(async (_tx: any, _status: string) => undefined), close: vi.fn(async () => undefined) };
            submitServices.push(svc);
            return svc;
        });
        for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
    };
}

/** Sends issued to the dedicated clients so far. */
function submitCount(): number {
    return submitServices.reduce((n, svc) => n + svc.submitTransaction.mock.calls.length, 0);
}

/** Arguments of the most recent send across all clients. */
function lastSubmitArgs(): any[] {
    let bestOrder = -1;
    let bestArgs: any[] = [];
    for (const svc of submitServices) {
        for (const [i, args] of svc.submitTransaction.mock.calls.entries()) {
            const order = svc.submitTransaction.mock.invocationCallOrder[i];
            if (order > bestOrder) { bestOrder = order; bestArgs = args; }
        }
    }
    return bestArgs;
}

/** Init a fresh session and hand back its fake facade for stubbing. */
async function initSession(sessionId: string) {
    const reply = await rpc('init', { ...INIT_ARGS, sessionId });
    expect(reply.ok).toBe(true);
    const facade = await facadeInit.mock.results.at(-1)!.value;
    return facade;
}

// Submit intents the worker announced before broadcasting (txId per call),
// and an optional hook to nack them (tests the "no ack -> no broadcast" rule).
const submitIntents: string[] = [];
let submitIntentHook: ((txId: string) => Promise<void>) | undefined;
const toWorker = (message: unknown) => fakeParentPort.emit('message', message);

/** Drive the worker's dispatcher exactly like wallet-worker-client does. */
function rpc(method: string, args: unknown): Promise<any> {
    return callWorker<any>(toWorker, method, args, (notice, port) => {
        if (notice.kind !== 'submit-intent') return;
        // Like wallet-worker-client: persist (hook), then ack/nack.
        submitIntents.push(String(notice.txId));
        Promise.resolve().then(() => submitIntentHook?.(String(notice.txId)))
            .then(() => port.postMessage({ kind: 'submit-intent-ack', txId: notice.txId, ok: true }))
            .catch((e) => port.postMessage({ kind: 'submit-intent-ack', txId: notice.txId, ok: false, error: String(e?.message ?? e) }));
    }).reply;
}

/** The last sync progress snapshot the worker pushed for a session. */
function lastPushed(sessionId: string) {
    return fakeParentPort.posted.filter(m => m.kind === 'sync-progress' && m.sessionId === sessionId).at(-1)?.snapshot;
}

function stateSaves(): PostedMessage[] {
    return fakeParentPort.posted.filter(m => m.kind === 'state-save');
}

/** Acknowledges every save that carries dust at once. Returns the undo. */
function autoAckDustSaves(): () => void {
    return fakeParentPort.ackStateSaves({ only: save => Boolean(save.blobs?.dust) });
}

const INIT_ARGS = {
    sessionId: 'session-aaaaaaaaaaaaaaaaaaaaaaaa',
    seedHex: 'ab'.repeat(64),
    networkId: 'preprod' as const,
    indexerHttpUrl: 'http://indexer.test/api/v4/graphql',
    indexerWsUrl: 'ws://indexer.test/api/v4/graphql/ws',
    proofServerUrl: 'http://localhost:6300',
    relayUrl: 'ws://relay.test'
};

type WorkerModule = typeof import('../../srv/midnight/wallet-worker');
let workerExports: WorkerModule;
let messagesOnLoad: unknown[] = [];
let classifySubmitFailure: (err: unknown) => { code: string; ledgerCode?: string };

beforeAll(async () => {
    // Several suites below advance fake time in 30 s steps for the save
    // tick; pin the interval to that (NIGHTGATE_SAVE_INTERVAL_MS, default
    // 60 s). Read per facade at startPeriodicSave time.
    process.env.NIGHTGATE_SAVE_INTERVAL_MS = '30000';
    facadeInit.mockImplementation(async (opts: any) => {
        // Real WalletFacade.init calls the sub-wallet factories; do the same
        // so the restore-vs-fresh closures in buildFacade are exercised.
        opts.shielded();
        opts.unshielded();
        opts.dust();
        return makeFakeFacade();
    });
    workerExports = await import('../../srv/midnight/wallet-worker.js');
    messagesOnLoad = [...fakeParentPort.posted];
    ({ classifySubmitFailure } = await import('../../srv/midnight/submit-error-classification.js'));
    // The pool's real client is the phased submit service over the SDK node
    // client (phased-submit.test.ts covers its phases); this suite injects the
    // plain `{ submitTransaction, close }` fakes below the phases.
    workerExports.__submitClientPoolForTests.setServiceFactory((relayURL: URL) => makeDefaultSubmissionService({ relayURL }));
    // The settle window after a client's creation and use is a socket-lag guard, not behaviour under test.
    workerExports.__submitClientPoolForTests.setSettleMs(0);
});

beforeEach(() => {
    workerExports.__submitClientPoolForTests.reset();
    fakeParentPort.reset();
    fakeParentPort.answerPrivateState = answerFromStore({});
    ledgerTx.deserialize.mockReset();
    facadeState.current = { dust: { progress: { appliedIndex: '0', isConnected: false } } };
    wsTip.maxId = '100';
});

describe('boot handshake', () => {
    it('announces readiness to the main thread when the module loads', () => {
        expect(messagesOnLoad).toContainEqual({ kind: 'ready' });
    });
});

describe('dispatcher', () => {
    it('replies with a structured error for an unknown method', async () => {
        const reply = await rpc('definitely-not-a-method', {});
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/Unknown method: definitely-not-a-method/);
        expect(reply.error.name).toBe('Error');
        // Not a submitting method: no classification rides along.
        expect(reply.error.code).toBeUndefined();
        expect(reply.error.causes).toEqual([]);
    });

    it('a cancel on the reply port stops the call at its next wait point', async () => {
        const { handlers } = await import('../../srv/midnight/worker/rpc.js');
        const { throwIfRpcCancelled } = await import('../../srv/midnight/worker/cancellation.js');
        let polls = 0;
        handlers.__waitProbe = async () => {
            for (;;) { throwIfRpcCancelled('probe wait'); polls++; await new Promise(r => setTimeout(r, 5)); }
        };
        try {
            const call = callWorker<any>(toWorker, '__waitProbe', {});
            await vi.waitUntil(() => polls > 0);
            call.port.postMessage({ kind: 'cancel' });
            const msg = await call.reply;
            expect(msg.ok).toBe(false);
            expect(msg.error.name).toBe('RpcCancelledError');
            expect(polls).toBeGreaterThan(0);
        } finally {
            delete handlers.__waitProbe;
        }
    });

    it('carries our coded error across the boundary', async () => {
        const { handlers } = await import('../../srv/midnight/worker/rpc.js');
        const { NightgateError } = await import('../../srv/utils/errors.js');
        handlers.__codedProbe = async () => { throw new Error('outer', { cause: new NightgateError('WALLET_NOT_SYNCED', 'not at tip', { info: { behind: 3 } }) }); };
        try {
            const reply = await rpc('__codedProbe', {});
            expect(reply.ok).toBe(false);
            expect(reply.error.nightgate).toEqual({ name: 'NightgateError', code: 'WALLET_NOT_SYNCED', status: 503, retryable: true, message: 'not at tip', info: { behind: 3 } });
        } finally {
            delete handlers.__codedProbe;
        }
    });

    it('warns (via the log push) on malformed messages instead of crashing', () => {
        fakeParentPort.emit('message', { kind: 'rpc' /* no port */ });
        fakeParentPort.emit('message', { kind: 'something-else' });
        const logs = fakeParentPort.posted
            .filter(m => m.kind === 'log' && /unexpected message/.test(m.message));
        expect(logs.length).toBe(2);
    });

    it('ignores a state-save-ack for an unknown session', async () => {
        await expect(workerExports.handleMessage({ kind: 'state-save-ack', sessionId: 'ghost', seq: 1 })).resolves.toBeUndefined();
    });
});

describe('init', () => {
    it('builds a facade through the real wiring and reports the pinned SDK version', async () => {
        const reply = await rpc('init', INIT_ARGS);
        expect(reply.ok).toBe(true);
        expect(reply.result.facadeReady).toBe(true);
        expect(reply.result.alreadyExisted).toBe(false);
        expect(typeof reply.result.sdkVersion).toBe('string');
        expect(reply.result.sdkVersion.length).toBeGreaterThan(0);
        // Fresh start (no restore blobs) → the startWith* factories ran.
        expect(shieldedStart).toHaveBeenCalled();
        expect(unshieldedStart).toHaveBeenCalled();
        expect(dustStart).toHaveBeenCalled();
    });

    it('is idempotent per sessionId (cache hit)', async () => {
        await initSession('session-idempotent-aaaaaaaaaa');
        const reply = await rpc('init', { ...INIT_ARGS, sessionId: 'session-idempotent-aaaaaaaaaa' });
        expect(reply.ok).toBe(true);
        expect(reply.result.alreadyExisted).toBe(true);
    });

    it('restores sub-wallets from blobs when provided', async () => {
        const reply = await rpc('init', {
            ...INIT_ARGS,
            sessionId: 'session-restore-bbbbbbbbbbbb',
            restoreBlobs: { shielded: 'sh-blob', unshielded: 'un-blob', dust: 'du-blob' }
        });
        expect(reply.ok).toBe(true);
        expect(shieldedRestore).toHaveBeenCalledWith('sh-blob');
        expect(unshieldedRestore).toHaveBeenCalledWith('un-blob');
        expect(dustRestore).toHaveBeenCalledWith('du-blob');
    });

    it('cold-starts the dust sub-wallet when NIGHTGATE_DUST_COLD_START=true', async () => {
        vi.stubEnv('NIGHTGATE_DUST_COLD_START', 'true');
        dustRestore.mockClear();
        dustStart.mockClear();
        const reply = await rpc('init', {
            ...INIT_ARGS,
            sessionId: 'session-coldstart-cccccccccc',
            restoreBlobs: { dust: 'du-blob' }
        });
        expect(reply.ok).toBe(true);
        expect(dustRestore).not.toHaveBeenCalled();
        expect(dustStart).toHaveBeenCalled();
    });

    it('configures no wasm prover by default (facade uses its server prover)', async () => {
        facadeInit.mockClear();
        const reply = await rpc('init', { ...INIT_ARGS, sessionId: 'session-provedefault-dddddd' });
        expect(reply.ok).toBe(true);
        expect(facadeInit.mock.calls[0][0].configuration.provers).toBeUndefined();
    });

    it('NIGHTGATE_PROVING_MODE=wasm configures the ledger-9 wasm prover with the SHARED key provider', async () => {
        vi.stubEnv('NIGHTGATE_PROVING_MODE', 'wasm');
        facadeInit.mockClear();
        const reply = await rpc('init', { ...INIT_ARGS, sessionId: 'session-provewasm-eeeeeeee' });
        expect(reply.ok).toBe(true);
        // The per-worker shared key provider must be passed, otherwise the
        // SDK builds a fresh key cache per session.
        expect(facadeInit.mock.calls[0][0].configuration.provers)
            .toEqual({ v9: { kind: 'wasm', keyMaterialProvider: sharedKeyProvider } });
    });

    it('an unknown NIGHTGATE_PROVING_MODE falls back to server and warns', async () => {
        vi.stubEnv('NIGHTGATE_PROVING_MODE', 'gpu');
        facadeInit.mockClear();
        const reply = await rpc('init', { ...INIT_ARGS, sessionId: 'session-provebogus-ffffff' });
        expect(reply.ok).toBe(true);
        expect(facadeInit.mock.calls[0][0].configuration.provers).toBeUndefined();
        const warns = fakeParentPort.posted
            .filter(m => m.kind === 'log' && m.level === 'warn' && /NIGHTGATE_PROVING_MODE: 'gpu' is not one of/.test(m.message));
        expect(warns.length).toBe(1);
    });
});

describe('evict', () => {
    it('evict pushes a final save, clears the keys, stops the facade', async () => {
        const facade = await initSession('session-evict-final-aaaaaaaa');
        fakeParentPort.posted.length = 0;
        zswapClear.mockClear();
        const reply = await rpc('evict', { sessionId: 'session-evict-final-aaaaaaaa' });
        expect(reply.ok).toBe(true);
        expect(reply.result.evicted).toBe(true);
        expect(zswapClear).toHaveBeenCalled();
        expect(facade.stop).toHaveBeenCalled();
        const saves = stateSaves();
        expect(saves.length).toBe(1);
        expect(saves[0]).toMatchObject({
            sessionId: 'session-evict-final-aaaaaaaa',
            blobs: { shielded: 'BLOB-SH', unshielded: 'BLOB-UN', dust: 'BLOB-DU' }
        });
    });

    it('evict of an unknown session reports evicted=false', async () => {
        const reply = await rpc('evict', { sessionId: 'ghost-session-xxxxxxxxxxxxx' });
        expect(reply.ok).toBe(true);
        expect(reply.result.evicted).toBe(false);
    });

    it('evict waits for the main thread to ack the final save before replying', async () => {
        await initSession('session-evict-acked-aaaaaaaa');
        fakeParentPort.posted.length = 0;
        const undoAck = fakeParentPort.ackStateSaves({ only: save => save.sessionId === 'session-evict-acked-aaaaaaaa', delayMs: 5 });
        try {
            const reply = await rpc('evict', { sessionId: 'session-evict-acked-aaaaaaaa', awaitSaveAck: true });
            expect(reply.result.evicted).toBe(true);
            expect(fakeParentPort.acks).toEqual([{ sessionId: 'session-evict-acked-aaaaaaaa', seq: expect.any(Number) }]);
            const timeouts = fakeParentPort.posted
                .filter(m => m.kind === 'log' && /final-save failed/.test(m.message));
            expect(timeouts).toEqual([]);
        } finally {
            undoAck();
        }
    });

    it('wipes the seeds when stopping the wallet fails', async () => {
        const SESSION = 'session-evict-stopfail-aaaaa';
        const facade = await initSession(SESSION);
        const seeds = Object.values(workerExports.requireFacade(SESSION).walletSeeds) as Uint8Array[];
        for (const seed of seeds) seed.fill(7);
        facade.stop.mockRejectedValueOnce(new Error('stop boom'));
        const reply = await rpc('evict', { sessionId: SESSION });
        expect(reply.ok).toBe(true);
        expect(seeds).toHaveLength(3);
        for (const seed of seeds) expect([...seed].every((b) => b === 0)).toBe(true);
    });

    it('shutdown evicts every facade, closes admission and reports the count', async () => {
        await initSession('session-shutdown-1-aaaaaaaaaa');
        await initSession('session-shutdown-2-aaaaaaaaaa');
        fakeParentPort.posted.length = 0;
        const undoAck = fakeParentPort.ackStateSaves({ delayMs: 2 });
        const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-held-'));
        const holders = () => fs.readdirSync(path.join(snapshot, '.holders'));
        workerExports.holdSnapshot(snapshot);
        expect(holders()).toHaveLength(1);
        try {
            const reply = await rpc('shutdown', {});
            expect(reply.ok).toBe(true);
            // the thread ends: its holder file must not keep the snapshot for the rest of the process
            expect(holders()).toEqual([]);
            // every facade this file has left alive goes, incl. the two above
            expect(reply.result.failed).toBe(0);
            expect(reply.result.evicted).toBeGreaterThanOrEqual(2);
            const saved = stateSaves().map(m => m.sessionId);
            expect(saved).toContain('session-shutdown-1-aaaaaaaaaa');
            expect(saved).toContain('session-shutdown-2-aaaaaaaaaa');
            // admission is closed: the main thread terminates the worker next
            const refused = await rpc('evict', { sessionId: 'session-shutdown-1-aaaaaaaaaa' });
            expect(refused.ok).toBe(false);
            expect(refused.error?.name).toBe('WORKER_ROTATING');
        } finally {
            fs.rmSync(snapshot, { recursive: true, force: true });
            undoAck();
            workerExports.__resetRotationForTests();
            // shutdown evicted EVERY facade, incl. the file's default session
            // that later describes rely on; bring it back.
            await initSession(INIT_ARGS.sessionId);
        }
    });
});

describe('waitForSyncedState (genuine sync gate)', () => {
    it('latches once appliedIndex reaches the dust stream tip and the indexer is fresh', async () => {
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100'; // gap 5 <= SYNC_TIP_GAP (8)
            const reply = await rpc('waitForSyncedState', { sessionId: INIT_ARGS.sessionId, timeoutMs: 30_000 });
            expect(reply.ok).toBe(true);
            expect(reply.result).toEqual({ synced: true });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('rejects with a diagnostic when the deadline passes before catch-up', async () => {
        stubIndexerTip();
        try {
            const reply = await rpc('waitForSyncedState', { sessionId: INIT_ARGS.sessionId, timeoutMs: 0 });
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/wallet not synced to tip after 0ms: still/);
            expect(reply.error.message).toMatch(/no stall detected\), retry later or allow a longer wait$/);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    // An index that does not move for stallMs fails as stalled while the absolute ceiling is far away; the last snapshot stays readable.
    it('fails as STALLED when appliedIndex does not advance within stallMs, before the ceiling', async () => {
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '10', isConnected: true } } };
            wsTip.maxId = '100000'; // far from the tip, so caughtUp never latches
            fakeParentPort.posted.length = 0;
            const reply = await rpc('waitForSyncedState', { sessionId: INIT_ARGS.sessionId, timeoutMs: 60_000, stallMs: 1 });
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/wallet sync stalled: no progress for \d+ min/);
            expect(reply.error.message).toMatch(/appliedIndex stuck at 10/);
            expect(reply.error.message).not.toMatch(/not synced to tip after/);
            const pushed = lastPushed(INIT_ARGS.sessionId);
            expect(pushed).toMatchObject({ appliedIndex: '10', caughtUp: false });
            expect(typeof pushed.lastProgressAt).toBe('string');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    // A state observable that cannot be read (peek timeout or error on every poll) counts as no progress.
    it('fails as STALLED when the wallet state is not readable for stallMs', async () => {
        stubIndexerTip();
        const saved = facadeState.current;
        Object.defineProperty(facadeState, 'current', { configurable: true, get() { throw new Error('state observable dead'); } });
        try {
            wsTip.maxId = '100000';
            const reply = await rpc('waitForSyncedState', { sessionId: INIT_ARGS.sessionId, timeoutMs: 60_000, stallMs: 1 });
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/wallet sync stalled: no progress for \d+ min and the wallet state is not readable/);
            expect(reply.error.message).not.toMatch(/not synced to tip after/);
        } finally {
            delete (facadeState as any).current;
            (facadeState as any).current = saved;
            vi.unstubAllGlobals();
        }
    });

    it('stallMs <= 0 disables the stall bound (ceiling only)', async () => {
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '10', isConnected: true } } };
            wsTip.maxId = '100000';
            // The index stands still for the whole wait, so only the ceiling can end it.
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            const pending = rpc('waitForSyncedState', { sessionId: INIT_ARGS.sessionId, timeoutMs: 5000, stallMs: 0 });
            await vi.advanceTimersByTimeAsync(8000);
            const reply = await pending;
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/not synced to tip after 5000ms/);
            expect(reply.error.message).not.toMatch(/stalled/);
        } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });

    it('fails cleanly for an unknown session', async () => {
        const reply = await rpc('waitForSyncedState', { sessionId: 'ghost-session-xxxxxxxxxxxxx' });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/No facade for sessionId/);
    });
});

describe('periodic save + ack protocol', () => {
    it('pushes on tick, skips unchanged only after the ack confirmed the save', async () => {
        // The save interval must be ARMED under fake timers, so this test
        // inits its own session inside the fake-timer scope. Pinned to 30 s
        // here (NIGHTGATE_SAVE_INTERVAL_MS; the default is 60 s).
        vi.useFakeTimers();
        const SESSION = 'session-savetick-dddddddddd';
        try {
            const initReply = await rpc('init', { ...INIT_ARGS, sessionId: SESSION });
            expect(initReply.ok).toBe(true);
            fakeParentPort.posted.length = 0;

            // Tick 1: blobs present, nothing confirmed yet → push.
            await vi.advanceTimersByTimeAsync(30_000);
            const saves = stateSaves();
            expect(saves.length).toBe(1);
            expect(saves[0].sessionId).toBe(SESSION);
            expect(saves[0].blobs.shielded).toBe('BLOB-SH');

            // Tick 2 WITHOUT ack: still unconfirmed → re-pushed.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(stateSaves().length).toBe(2);

            // Ack the last push, then tick again: unchanged → skipped.
            const last = stateSaves().at(-1)!;
            fakeParentPort.emit('message', {
                kind: 'state-save-ack', sessionId: SESSION, seq: last.seq
            });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(stateSaves().length).toBe(2);
        } finally {
            await rpc('evict', { sessionId: SESSION });
            vi.useRealTimers();
        }
    });

    it('a save tick that hangs holds the lane for a bounded time, then the other wallets are saved', async () => {
        vi.useFakeTimers();
        const HUNG = 'session-savehang-aaaaaaaaaa';
        const OTHER = 'session-saveother-bbbbbbbb';
        let finishHung: () => void = () => undefined;
        try {
            facadeInit.mockImplementationOnce(async (opts: any) => {
                opts.shielded(); opts.unshielded(); opts.dust();
                const facade = makeFakeFacade();
                facade.shielded.serializeState.mockImplementationOnce(() => new Promise<string>((resolve) => { finishHung = () => resolve('BLOB-SH'); }));
                return facade;
            });
            expect((await rpc('init', { ...INIT_ARGS, sessionId: HUNG })).ok).toBe(true);
            expect((await rpc('init', { ...INIT_ARGS, sessionId: OTHER })).ok).toBe(true);
            fakeParentPort.posted.length = 0;

            // Both ticks are due. The first one hangs in serializeState and holds the lane.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(stateSaves().filter(m => m.sessionId === OTHER)).toHaveLength(0);
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            expect(stateSaves().some(m => m.sessionId === OTHER)).toBe(true);
        } finally {
            finishHung();
            await vi.advanceTimersByTimeAsync(0);
            // The final saves of the evicts wait for an ack, which nothing sends under fake time.
            const undoAck = fakeParentPort.ackStateSaves();
            try {
                await rpc('evict', { sessionId: OTHER });
                await rpc('evict', { sessionId: HUNG });
            } finally {
                undoAck();
                vi.useRealTimers();
            }
        }
    });

    it('pushes only changed sub-blobs and merges partial acks into the confirmed state', async () => {
        vi.useFakeTimers();
        const SESSION = 'session-partial-eeeeeeeeee';
        try {
            const facade = await initSession(SESSION);
            fakeParentPort.posted.length = 0;

            // Tick 1: nothing confirmed yet → the full triple goes out. Ack it.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(stateSaves().length).toBe(1);
            expect(stateSaves()[0].blobs).toEqual({
                shielded: 'BLOB-SH', unshielded: 'BLOB-UN', dust: 'BLOB-DU'
            });
            fakeParentPort.emit('message', {
                kind: 'state-save-ack', sessionId: SESSION, seq: stateSaves()[0].seq
            });

            // Only dust changes (the steady-state case) → the push must carry
            // dust alone, shielded/unshielded stay preserved server-side.
            facade.dust.serializeState.mockResolvedValue('BLOB-DU-2');
            await vi.advanceTimersByTimeAsync(30_000);
            expect(stateSaves().length).toBe(2);
            expect(stateSaves()[1].blobs).toEqual({ dust: 'BLOB-DU-2' });

            // Ack the dust-only push: the merge must keep shielded/unshielded
            // confirmed, so the next unchanged tick pushes NOTHING.
            fakeParentPort.emit('message', {
                kind: 'state-save-ack', sessionId: SESSION, seq: stateSaves()[1].seq
            });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(stateSaves().length).toBe(2);
        } finally {
            await rpc('evict', { sessionId: SESSION });
            vi.useRealTimers();
        }
    });

    it('evict pushes only sub-blobs not yet confirmed saved', async () => {
        vi.useFakeTimers();
        const SESSION = 'session-evictdiff-ffffffff';
        try {
            const facade = await initSession(SESSION);
            fakeParentPort.posted.length = 0;

            // Confirm the full triple, then let only dust move on.
            await vi.advanceTimersByTimeAsync(30_000);
            fakeParentPort.emit('message', {
                kind: 'state-save-ack', sessionId: SESSION, seq: stateSaves()[0].seq
            });
            facade.dust.serializeState.mockResolvedValue('BLOB-DU-FINAL');
            const before = stateSaves().length;

            const reply = await rpc('evict', { sessionId: SESSION });
            expect(reply.ok).toBe(true);
            expect(reply.result.evicted).toBe(true);
            const finalSave = stateSaves().at(-1)!;
            expect(stateSaves().length).toBe(before + 1);
            expect(finalSave.blobs).toEqual({ dust: 'BLOB-DU-FINAL' });
        } finally {
            vi.useRealTimers();
        }
    });
});

// ---- describeTxDust (the Custom-error-117 attribution dump) ----------------

describe('describeTxDust', () => {
    const dust = (spends: number, regs: number, ctime: any = new Date('2026-07-14T10:00:00Z')) => ({
        spends: Array(spends).fill({}),
        registrations: Array(regs).fill({}),
        ctime
    });

    /** The transactions here are fakes that carry only their dust sections. */
    const describeTxDust = (tx: any) => workerExports.describeTxDust(tx);

    it('reports "no intents" for transactions without an intents map', () => {
        expect(describeTxDust(undefined)).toEqual({ summary: 'no intents', emptyDustActions: false });
        expect(describeTxDust({ intents: {} })).toEqual({ summary: 'no intents', emptyDustActions: false });
    });

    it('summarizes every segment and flags an EMPTY DustActions section', () => {
        const tx = {
            intents: new Map<any, any>([
                [0, { dustActions: dust(2, 1) }],
                [1, {}], // no dust section at all: legal
                [2, { dustActions: dust(0, 0) }] // the 117 trigger
            ])
        };
        const r = describeTxDust(tx);
        expect(r.emptyDustActions).toBe(true);
        expect(r.summary).toContain('seg=0 dust{spends=2 regs=1 ctime=2026-07-14T10:00:00.000Z}');
        expect(r.summary).toContain('seg=1 dust=none');
        expect(r.summary).toContain('seg=2 dust{spends=0 regs=0');
    });

    it('does NOT flag sections that spend or register dust', () => {
        const tx = { intents: new Map<any, any>([[0, { dustActions: dust(1, 0) }]]) };
        expect(describeTxDust(tx).emptyDustActions).toBe(false);
    });

    it('stringifies non-Date ctimes and never throws (diagnostics must not break submits)', () => {
        const tx = { intents: new Map<any, any>([[0, { dustActions: dust(1, 0, 12345n) }]]) };
        expect(describeTxDust(tx).summary).toContain('ctime=12345');

        const evil = { intents: { entries() { throw new Error('boom'); } } };
        const r = describeTxDust(evil);
        expect(r).toEqual({ summary: expect.stringContaining('dump failed: boom'), emptyDustActions: false });
    });
});

// ---- revertRecipeBestEffort / feeOfDiscardedRecipe: the estimate guards ----

describe('revertRecipeBestEffort / feeOfDiscardedRecipe', () => {
    function warns(): string[] {
        return fakeParentPort.posted
            .filter(m => m.kind === 'log' && m.level === 'warn')
            .map(m => m.message);
    }
    /** A fake entry: the fake facade and the fork version the recipe helpers read. */
    const entryOf = (facade: any): any => ({ facade, walletConfiguration: { forks: { v9: 9_000_000n } } });

    it('feeOfDiscardedRecipe prices via calculateTransactionFee (NOT the hang-prone estimateTransactionFee) and ALWAYS reverts', async () => {
        const facade = makeFakeFacade();
        facade.calculateTransactionFee = vi.fn(async () => 42n);
        facade.estimateTransactionFee = vi.fn(async () => { throw new Error('must not be called: uncapped runSync loop'); });
        const recipe: any = { type: 'UNPROVEN_TRANSACTION', transaction: { tx: true } };

        const fee = await workerExports.feeOfDiscardedRecipe(entryOf(facade), recipe, 'test-site');
        expect(fee).toBe(42n);
        expect(facade.calculateTransactionFee).toHaveBeenCalledWith(recipe.transaction);
        expect(facade.estimateTransactionFee).not.toHaveBeenCalled();
        expect(facade.revert).toHaveBeenCalledWith(recipe);
    });

    it('feeOfDiscardedRecipe reverts the recipe even when the fee computation fails', async () => {
        const facade = makeFakeFacade();
        facade.calculateTransactionFee = vi.fn(async () => { throw new Error('fee boom'); });
        const recipe: any = { type: 'UNPROVEN_TRANSACTION', transaction: {} };

        await expect(workerExports.feeOfDiscardedRecipe(entryOf(facade), recipe, 'test-site')).rejects.toThrow('fee boom');
        expect(facade.revert).toHaveBeenCalledWith(recipe);
    });

    it('revertRecipeBestEffort swallows revert failures with a warn (revert must never mask the original error)', async () => {
        const facade = makeFakeFacade();
        facade.revert = vi.fn(async () => { throw new Error('revert boom'); });

        const recipe: any = { type: 'UNPROVEN_TRANSACTION' };
        await expect(workerExports.revertRecipeBestEffort(entryOf(facade), recipe, 'test-site')).resolves.toBe(false);
        expect(warns().some(m => /test-site: recipe revert failed.*revert boom/.test(m))).toBe(true);
        await expect(workerExports.revertRecipeBestEffort(entryOf(makeFakeFacade()), recipe, 'test-site')).resolves.toBe(true);
    });

    it('revertRecipeBestEffort seals a bare finalized transaction and passes recipes and handles through', async () => {
        const facade = makeFakeFacade();
        const bare: any = { finalized: true };
        const handle: any = handleOf({ other: true });
        const recipe: any = { type: 'FINALIZED_TRANSACTION' };
        await workerExports.revertRecipeBestEffort(entryOf(facade), bare, 'test-site');
        await workerExports.revertRecipeBestEffort(entryOf(facade), handle, 'test-site');
        await workerExports.revertRecipeBestEffort(entryOf(facade), recipe, 'test-site');
        expect(facade.revert.mock.calls.map((c: any[]) => c[0])).toEqual([sealedHandle(bare), handle, recipe]);
    });

    it('revertRecipeBestEffort no-ops on a missing recipe', async () => {
        const facade = makeFakeFacade();
        await workerExports.revertRecipeBestEffort(entryOf(facade), undefined, 'test-site');
        expect(facade.revert).not.toHaveBeenCalled();
    });
});

// ---- buildWorkerWalletProvider: the 117 guard around balance/submit --------

describe('buildWorkerWalletProvider', () => {
    const DUST_OK = { spends: [{}], registrations: [], ctime: new Date() };
    const DUST_EMPTY = { spends: [], registrations: [], ctime: new Date() };

    /** A facade entry around the fake facade, and the fake finalized transaction its recipe turns into. */
    function makeEntry(finalizedDust: any): { entry: any; facade: any; finalized: any } {
        const finalized = { intents: new Map<any, any>([[0, { dustActions: finalizedDust }]]), identifiers: () => ['0xsubmitted'], transactionHash: () => 'ledger-hash' };
        const facade = makeFakeFacade();
        facade.balanceUnboundTransaction = vi.fn(async () => ({ type: 'UNBOUND_TRANSACTION', recipe: true }));
        facade.finalizeRecipe = vi.fn(async () => handleOf(finalized));
        return {
            entry: {
                sessionId: 'session-provider-test-aaaaaa',
                facade,
                walletConfiguration: { relayURL: new URL('ws://relay.test'), forks: { v9: 9_000_000n } },
                walletSeeds: { shielded: new Uint8Array(32).fill(1), unshielded: new Uint8Array(32).fill(3), dust: new Uint8Array(32).fill(2) },
                sdkVersion: 'test',
                zswapKeys: { coinPublicKey: 'cpk', encryptionPublicKey: 'epk' },
                dustKey: { dust: true },
                unshieldedKeystore: {},
                networkId: 'preprod',
                indexerHttpUrl: 'http://indexer.test/api/v4/graphql',
                attestationSecret: new Uint8Array(32)
            },
            facade,
            finalized
        };
    }

    it('exposes the zswap public keys', () => {
        const { entry } = makeEntry(DUST_OK);
        const provider = workerExports.buildWorkerWalletProvider(entry);
        expect(provider.getCoinPublicKey()).toBe('cpk');
        expect(provider.getEncryptionPublicKey()).toBe('epk');
    });

    it('a batch announces its call names per segment with the identifier', async () => {
        const { entry, finalized } = makeEntry(DUST_OK);
        finalized.identifiers = () => ['tx-batch-1']; finalized.transactionHash = () => 'ledger-hash';
        finalized.intents = new Map<number, any>([
            [1, { actions: [{ entryPoint: 'attest', guaranteedTranscript: {} }] }],
            [2, { actions: [{ entryPoint: 'bindDocument', fallibleTranscript: {} }] }]
        ]);
        const { port1, port2 } = new MessageChannel();
        const seen: any[] = [];
        port2.on('message', (m: any) => {
            if (m?.kind === 'submit-intent') {
                seen.push(m);
                port2.postMessage({ kind: 'submit-intent-ack', txId: m.txId, ok: true });
            }
        });
        const restoreSubmit = withSubmit(async () => undefined);
        try {
            const provider = workerExports.buildWorkerWalletProvider(entry, { replyPort: port1, contractAddress: 'c'.repeat(64), circuits: ['attest', 'bindDocument'] });
            await provider.submitTx(finalized);
            expect(seen[0].segments).toEqual([{ segment: 1, calls: ['attest'] }, { segment: 2, calls: ['bindDocument'] }]);
        } finally {
            restoreSubmit();
            port1.close(); port2.close();
        }
    });

    it('a deploy announces the address of the contract it creates, read from the tx', async () => {
        const { entry, finalized } = makeEntry(DUST_OK);
        finalized.identifiers = () => ['tx-deploy-1']; finalized.transactionHash = () => 'ledger-hash';
        finalized.intents = new Map<number, any>([[1, { actions: [{ address: 'ab'.repeat(32), initialState: {} }] }]]);
        const { port1, port2 } = new MessageChannel();
        const seen: any[] = [];
        port2.on('message', (m: any) => {
            if (m?.kind === 'submit-intent') {
                seen.push(m);
                port2.postMessage({ kind: 'submit-intent-ack', txId: m.txId, ok: true });
            }
        });
        const restoreSubmit = withSubmit(async () => undefined);
        try {
            const provider = workerExports.buildWorkerWalletProvider(entry, { replyPort: port1, note: 'deploy', circuits: ['<deploy>'] });
            await provider.submitTx(finalized);
            expect(seen[0].contractAddress).toBe('ab'.repeat(32));
        } finally {
            restoreSubmit();
            port1.close(); port2.close();
        }
    });

    it('submitTx announces the identifier on the reply port, then sends on a dedicated client (bound channel)', async () => {
        const { entry, facade, finalized } = makeEntry(DUST_OK);
        finalized.identifiers = () => ['tx-bound-1']; finalized.transactionHash = () => 'ledger-hash';
        const { port1, port2 } = new MessageChannel();
        const seen: any[] = [];
        const order: string[] = [];
        port2.on('message', (m: any) => {
            if (m?.kind === 'submit-intent') {
                seen.push(m); order.push('intent');
                port2.postMessage({ kind: 'submit-intent-ack', txId: m.txId, ok: true });
            }
        });
        const restoreSubmit = withSubmit(async (tx: any, status: string, ctx: any) => {
            order.push('send');
            expect(tx).toBe(finalized);
            expect(status).toBe(workerExports.submitWaitStage());
            expect(ctx).toMatchObject({ identifier: 'tx-bound-1', correlation: 'submit' });
        });
        try {
            const provider = workerExports.buildWorkerWalletProvider(entry, { replyPort: port1, contractAddress: 'c'.repeat(64), circuits: ['increment'] });
            await expect(provider.submitTx(finalized)).resolves.toBe('tx-bound-1');
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({ txId: 'tx-bound-1', txHash: 'ledger-hash', contractAddress: 'c'.repeat(64), circuits: ['increment'] });
            expect(order).toEqual(['intent', 'send']);
            // The facade's own submit is never used: it would hold the worker until the node socket closes.
            expect(facade.submitTransaction).not.toHaveBeenCalled();
            expect(facade.revert).not.toHaveBeenCalled();
        } finally {
            restoreSubmit();
            port1.close(); port2.close();
        }
    });

    it('a nacked intent is never broadcast: the tx is reverted and the dust snapshot restored', async () => {
        const { entry, facade, finalized } = makeEntry(DUST_OK);
        finalized.identifiers = () => ['tx-bound-2']; finalized.transactionHash = () => 'ledger-hash';
        entry.preSubmitDustSnapshot = 'du-blob';
        facade.dust.stop = vi.fn(async () => undefined);
        dustRestore.mockClear();
        const { port1, port2 } = new MessageChannel();
        port2.on('message', (m: any) => {
            if (m?.kind === 'submit-intent') port2.postMessage({ kind: 'submit-intent-ack', txId: m.txId, ok: false, error: 'db down: cannot record txHash' });
        });
        const submitsBefore = submitCount();
        try {
            const provider = workerExports.buildWorkerWalletProvider(entry, { replyPort: port1, note: 'transfer' });
            const err: any = await provider.submitTx(finalized).then(() => null, (e: unknown) => e);
            expect(err?.message).toMatch(/submit-intent rejected.*cannot record txHash/);
            expect(err?.code).toBe('SUBMIT_INTENT_REJECTED');
            expect(submitCount()).toBe(submitsBefore);
            expect(facade.revert).toHaveBeenCalledWith(sealedHandle(finalized));
            expect(dustRestore).toHaveBeenCalledWith('du-blob');
        } finally {
            port1.close(); port2.close();
        }
    });

    it('without a reply port submitTx sends directly (no handshake to wait for)', async () => {
        const { entry, finalized } = makeEntry(DUST_OK);
        const provider = workerExports.buildWorkerWalletProvider(entry);
        const submitsBefore = submitCount();
        await expect(provider.submitTx(finalized)).resolves.toBe('0xsubmitted');
        expect(submitCount() - submitsBefore).toBe(1);
    });

    it('balanceTx waits for genuine sync, balances with the session keys and returns the finalized tx', async () => {
        withSyncedWallet();
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            const provider = workerExports.buildWorkerWalletProvider(entry);
            const tx: any = { unbound: true };

            const result = await provider.balanceTx(tx);
            expect(result).toBe(finalized);
            expect(facade.balanceUnboundTransaction).toHaveBeenCalledWith(sealedHandle(tx, 'Unbound'), { ttl: expect.any(Date) });
            // Default ttl is ~1h out.
            const ttl = (facade.balanceUnboundTransaction as any).mock.calls[0][1].ttl as Date;
            expect(ttl.getTime()).toBeGreaterThan(Date.now() + 50 * 60 * 1000);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('balanceTx honours an explicit ttl', async () => {
        withSyncedWallet();
        try {
            const { entry, facade } = makeEntry(DUST_OK);
            const provider = workerExports.buildWorkerWalletProvider(entry);
            const ttl = new Date(Date.now() + 5 * 60 * 1000);
            await provider.balanceTx(UNBOUND_TX, ttl);
            expect((facade.balanceUnboundTransaction as any).mock.calls[0][1].ttl).toBe(ttl);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('balanceTx FAILS FAST on an empty DustActions section instead of submitting a 117 candidate, and reverts the dead finalized tx', async () => {
        withSyncedWallet();
        try {
            const { entry, facade, finalized } = makeEntry(DUST_EMPTY);
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await expect(provider.balanceTx(UNBOUND_TX)).rejects.toThrow(/EMPTY DustActions section.*117 NotNormalized/s);
            expect(facade.revert).toHaveBeenCalledWith(sealedHandle(finalized));
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('balanceTx reverts the recipe when finalizeRecipe fails (base-tx coins would stay pending otherwise)', async () => {
        withSyncedWallet();
        try {
            const { entry, facade } = makeEntry(DUST_OK);
            facade.finalizeRecipe = vi.fn(async () => { throw new Error('prove boom'); });
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await expect(provider.balanceTx(UNBOUND_TX)).rejects.toThrow('prove boom');
            expect(facade.revert).toHaveBeenCalledWith({ type: 'UNBOUND_TRANSACTION', recipe: true });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('submitTx dumps the dust sections, warns on empty DustActions and still submits', async () => {
        const { entry } = makeEntry(DUST_OK);
        const provider = workerExports.buildWorkerWalletProvider(entry);
        const emptyTx: any = { intents: new Map<any, any>([[0, { dustActions: DUST_EMPTY }]]), identifiers: () => ['0xempty'], transactionHash: () => 'ledger-hash' };

        const result = await provider.submitTx(emptyTx);
        expect(result).toBe('0xempty');
        expect(lastSubmitArgs()[0]).toBe(emptyTx);

        const warns = fakeParentPort.posted
            .filter(m => m.kind === 'log' && m.level === 'warn' && /EMPTY DustActions/.test(m.message));
        expect(warns.length).toBe(1);
    });

    // ---- dust wedge protection ---------------------------------------------

    it('balanceTx arms the pre-build dust snapshot; a successful submit disarms it', async () => {
        withSyncedWallet();
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            expect(entry.preSubmitDustSnapshot).toBe('BLOB-DU');
            await provider.submitTx(finalized);
            expect(entry.preSubmitDustSnapshot).toBeUndefined();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('submitTx swaps in a dust wallet restored from the pre-build snapshot on a pre-mempool reject', async () => {
        withSyncedWallet();
        const undoAck = autoAckDustSaves();
        let restoreSubmit: () => void = () => undefined;
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            const oldDust = facade.dust;
            oldDust.stop = vi.fn(async () => undefined);
            const freshDust = { start: vi.fn(async () => undefined), stop: vi.fn() };
            dustRestore.mockReturnValueOnce(freshDust as any);
            restoreSubmit = withSubmit(async () => { throw new Error('1014: Priority is too low'); });

            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            await expect(provider.submitTx(finalized)).rejects.toThrow('1014');

            expect(dustRestore).toHaveBeenCalledWith('BLOB-DU');
            expect(freshDust.start).toHaveBeenCalledWith(DUST_KEYS_BY_EPOCH);
            expect(facade.dust).toBe(freshDust);
            expect(oldDust.stop).toHaveBeenCalled();
            expect(entry.preSubmitDustSnapshot).toBeUndefined();

            // The clean snapshot is saved at once, so a crash before the next tick never restores the wedged state.
            // The push carries the new dust epoch, and its acknowledgement counts as a stored restore.
            const restorePush = stateSaves().at(-1)!;
            expect(restorePush.sessionId).toBe(entry.sessionId);
            expect(restorePush.blobs).toEqual({ dust: 'BLOB-DU' });
            expect(entry.dustEpoch).toBe(1);
            expect(entry.dustRestoresPersisted).toBe(1);
            // The facade's rule: a failed submit frees the booked spends (the dust note is the snapshot's job).
            expect(facade.revert).toHaveBeenCalledWith(sealedHandle(finalized));
        } finally {
            restoreSubmit();
            undoAck();
            vi.unstubAllGlobals();
        }
    });

    it('a restore whose persist is never acked completes (in-memory protection) but does NOT count as durable', async () => {
        withSyncedWallet();
        let restoreSubmit: () => void = () => undefined;
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            facade.dust.stop = vi.fn(async () => undefined);
            const freshDust = { start: vi.fn(async () => undefined), stop: vi.fn() };
            dustRestore.mockReturnValueOnce(freshDust as any);
            restoreSubmit = withSubmit(async () => { throw new Error('1014: Priority is too low'); });

            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            await expect(provider.submitTx(finalized)).rejects.toThrow('1014');

            expect(facade.dust).toBe(freshDust);
            expect(entry.dustRestoresPersisted ?? 0).toBe(0);
            const warns = fakeParentPort.posted
                .filter(m => m.kind === 'log' && m.level === 'warn' && /persist NOT confirmed/.test(m.message));
            expect(warns.length).toBe(1);
        } finally {
            restoreSubmit();
            vi.unstubAllGlobals();
        }
    });

    it('a DELAYED persist ack is awaited: the durable counter moves only once the ack lands', async () => {
        withSyncedWallet();
        vi.stubEnv('NIGHTGATE_RESTORE_SAVE_ACK_TIMEOUT_MS', '60000');
        let restoreSubmit: () => void = () => undefined;
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            facade.dust.stop = vi.fn(async () => undefined);
            const freshDust = { start: vi.fn(async () => undefined), stop: vi.fn() };
            dustRestore.mockReturnValueOnce(freshDust as any);
            restoreSubmit = withSubmit(async () => { throw new Error('1014: Priority is too low'); });

            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const pushesBefore = stateSaves().length;
            let settled = false;
            const pendingSubmit = provider.submitTx(finalized).finally(() => { settled = true; });
            pendingSubmit.catch(() => { /* asserted below */ });

            const restorePush = await vi.waitFor(() => {
                const push = stateSaves().slice(pushesBefore).find(m => m.blobs?.dust === 'BLOB-DU');
                if (!push) throw new Error('no save of the restored dust wallet yet');
                return push;
            });
            expect(facade.dust).toBe(freshDust);
            expect(entry.dustRestoresPersisted ?? 0).toBe(0);
            expect(settled).toBe(false);

            fakeParentPort.emit('message', { kind: 'state-save-ack', sessionId: restorePush.sessionId, seq: restorePush.seq });
            await expect(pendingSubmit).rejects.toThrow('1014');
            expect(entry.dustRestoresPersisted).toBe(1);
        } finally {
            restoreSubmit();
            vi.stubEnv('NIGHTGATE_RESTORE_SAVE_ACK_TIMEOUT_MS', '50');
            vi.unstubAllGlobals();
        }
    });

    it('submitTx does NOT restore dust on a failure that may have reached the mempool', async () => {
        withSyncedWallet();
        let restoreSubmit: () => void = () => undefined;
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            const oldDust = facade.dust;
            dustRestore.mockClear();
            restoreSubmit = withSubmit(async () => { throw new Error('TxFailedError: status was not success'); });

            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            await expect(provider.submitTx(finalized)).rejects.toThrow('TxFailedError');

            expect(dustRestore).not.toHaveBeenCalled();
            expect(facade.dust).toBe(oldDust);
            expect(entry.preSubmitDustSnapshot).toBeUndefined();
        } finally {
            restoreSubmit();
            vi.unstubAllGlobals();
        }
    });

    it('a failed pre-build snapshot only disarms the protection, the build proceeds', async () => {
        withSyncedWallet();
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            facade.dust.serializeState = vi.fn(async () => { throw new Error('serialize boom'); });
            const provider = workerExports.buildWorkerWalletProvider(entry);
            const result = await provider.balanceTx(UNBOUND_TX);
            expect(result).toBe(finalized);
            expect(entry.preSubmitDustSnapshot).toBeUndefined();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    // A failed connect and a send that died are resent with the same bytes after an indexer probe.
    // A request or watch timeout is looked up on the indexer. A node refusal is final.

    const TRANSPORT_ERR = 'disconnected from wss://rpc.preprod.midnight.network/: 1000:: Normal Closure';
    const RESET_ERR = 'read ECONNRESET';
    const phaseError = (phase: string, message: string) => Object.assign(new Error(message), { name: 'SubmitPhaseError', phase });

    function withIndexer(landed: boolean) {
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => ({
            ok: true, status: 200,
            json: async () => String(init?.body ?? '').includes('transactions(')
                ? { data: { transactions: landed ? [{ block: { height: '7' }, transactionResult: { status: 'SUCCESS', segments: [] } }] : [] } }
                : { data: { block: { height: '500', timestamp: Date.now() } } }
        })));
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        wsTip.maxId = '100';
    }
    function withFastResend(): void {
        vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_BACKOFF_MS', '0');
        vi.stubEnv('NIGHTGATE_SUBMIT_LANDED_PROBE_MS', '0');
    }
    function logsMatching(re: RegExp): string[] {
        return fakeParentPort.posted
            .filter(m => m.kind === 'log' && re.test(m.message)).map(m => m.message);
    }
    /** A send that fails `failures` times with the given errors, then lands. */
    function sendFailingWith(...errors: Error[]) {
        let n = 0;
        return withSubmit(async () => {
            const err = errors[n++];
            if (err) throw err;
        });
    }

    it('submitTx resends the SAME transaction after a transport failure instead of failing the job', async () => {
        withIndexer(false);
        withFastResend();
        const restoreSubmit = sendFailingWith(new Error(RESET_ERR));
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xfirst', '0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(2);
            expect(lastSubmitArgs()[0]).toBe(finalized);
            expect(entry.preSubmitDustSnapshot).toBeUndefined();
            expect(logsMatching(/resending the SAME transaction \(no rebuild, no re-proving\)/).length).toBe(1);
            // a landed send keeps its booked spends
            expect(facade.revert).not.toHaveBeenCalled();
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it("a send that dies on the client's own closing socket is retried once without a resend log", async () => {
        withIndexer(false);
        withFastResend();
        const restoreSubmit = sendFailingWith(new Error(TRANSPORT_ERR));
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(2);
            expect(logsMatching(/died on the client's own closing socket/).length).toBe(1);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a resend after the closing socket that the node refuses is looked up on the indexer and lands, no dust race', async () => {
        withIndexer(true);
        withFastResend();
        const restoreSubmit = sendFailingWith(new Error(TRANSPORT_ERR), new Error('1010: Invalid Transaction: Custom error: 196'));
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(2);
            expect(logsMatching(/is in block 7 .*although the resend was refused/).length).toBe(1);
            expect(logsMatching(/died on the client's own closing socket/)[0]).toMatch(/0xtxid/);
            expect(facade.revert).not.toHaveBeenCalled();
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a refused resend after the closing socket with the identifier unknown to the indexer is an unknown outcome, never a dust race', async () => {
        withIndexer(false);
        withFastResend();
        const restoreSubmit = sendFailingWith(new Error(TRANSPORT_ERR), new Error('1010: Invalid Transaction: Custom error: 196'));
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            await expect(provider.submitTx(finalized)).rejects.toMatchObject({ name: 'SubmitOutcomeUnknownError', identifier: '0xtxid' });
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('with resends disabled a send that died on the closing socket is an unknown outcome', async () => {
        withIndexer(false);
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', '0');
        const restoreSubmit = sendFailingWith(new Error(TRANSPORT_ERR));
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).rejects.toMatchObject({ name: 'SubmitOutcomeUnknownError' });
            expect(submitCount() - submitsBefore).toBe(1);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a connect-phase failure (nothing sent) is resent up to NIGHTGATE_SUBMIT_TRANSPORT_RETRIES times', async () => {
        withIndexer(false);
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', '2');
        const restoreSubmit = sendFailingWith(phaseError('connect', 'submit connect phase: no connection'), phaseError('connect', 'submit connect phase: no connection'));
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(3);
            expect(logsMatching(/connect phase failed, nothing sent/).length).toBe(2);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('connect failures that exhaust the retries restore the dust snapshot: nothing was ever sent', async () => {
        withIndexer(false);
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', '1');
        dustRestore.mockClear();
        const restoreSubmit = withSubmit(async () => { throw phaseError('connect', 'submit connect phase: no connection'); });
        const undoAck = autoAckDustSaves();
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            facade.dust.stop = vi.fn(async () => undefined);
            const freshDust = { start: vi.fn(async () => undefined), stop: vi.fn() };
            dustRestore.mockReturnValueOnce(freshDust as any);
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).rejects.toThrow(/connect phase/);
            expect(submitCount() - submitsBefore).toBe(2);
            expect(dustRestore).toHaveBeenCalledWith('BLOB-DU');
            expect(facade.dust).toBe(freshDust);
            expect(facade.revert).toHaveBeenCalledWith(sealedHandle(finalized));
        } finally {
            undoAck(); restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('connect failures after a send that died are AMBIGUOUS, not "not sent": the earlier bytes may land', async () => {
        withIndexer(false);
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', '1');
        dustRestore.mockClear();
        const restoreSubmit = sendFailingWith(new Error(RESET_ERR), phaseError('connect', 'submit connect phase: no connection'), phaseError('connect', 'submit connect phase: no connection'));
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const oldDust = facade.dust;
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const outcome = provider.submitTx(finalized);
            await expect(outcome).rejects.toMatchObject({ name: 'SubmitOutcomeUnknownError', identifier: '0xtxid' });
            await expect(outcome).rejects.toThrow(/earlier send of 0xtxid may have reached the node/);
            const err = await outcome.catch((e: unknown) => e);
            expect(classifySubmitFailure(err)).toEqual({ code: 'ambiguous', ledgerCode: 'unresolved-send' });
            // the dust note may be spent on the node: no restore, snapshot disarmed
            expect(dustRestore).not.toHaveBeenCalled();
            expect(facade.dust).toBe(oldDust);
            expect(entry.preSubmitDustSnapshot).toBeUndefined();
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a resend refused with a dust-race code after an unresolved send is AMBIGUOUS: no rebuild, no dust restore', async () => {
        withIndexer(false);
        withFastResend();
        dustRestore.mockClear();
        const restoreSubmit = sendFailingWith(new Error(RESET_ERR), new Error('1010: Invalid Transaction: Custom error: 196'));
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const oldDust = facade.dust;
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            const outcome = provider.submitTx(finalized);
            await expect(outcome).rejects.toMatchObject({ name: 'SubmitOutcomeUnknownError' });
            const err = await outcome.catch((e: unknown) => e);
            expect(classifySubmitFailure(err).code).toBe('ambiguous');
            expect(submitCount() - submitsBefore).toBe(2);
            expect(dustRestore).not.toHaveBeenCalled();
            expect(facade.dust).toBe(oldDust);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('transport failures that exhaust the resends are AMBIGUOUS: every one of them may have reached the node', async () => {
        withIndexer(false);
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', '1');
        const restoreSubmit = withSubmit(async () => { throw new Error(RESET_ERR); });
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const err = await provider.submitTx(finalized).catch((e: unknown) => e);
            expect((err as Error).name).toBe('SubmitOutcomeUnknownError');
            expect(classifySubmitFailure(err).code).toBe('ambiguous');
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('the ledger result is checked after Finalized too: in a block but not applied is a TxFailedError', async () => {
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_WAIT', 'finalized');
        vi.stubEnv('NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS', '5000');
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => ({
            ok: true, status: 200,
            json: async () => String(init?.body ?? '').includes('transactions(')
                ? { data: { transactions: [{ block: { height: '13' }, transactionResult: { status: 'PARTIAL_SUCCESS', segments: [{ id: 2, success: false }] } }] } }
                : { data: { block: { height: '500', timestamp: Date.now() } } }
        })));
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        wsTip.maxId = '100';
        const restoreSubmit = withSubmit(async (_tx: any, status: string) => { expect(status).toBe('Finalized'); });
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const outcome = provider.submitTx(finalized);
            await expect(outcome).rejects.toThrow(/TxFailedError: transaction 0xtxid is in block 13 but its call did NOT apply \(ledger result PARTIAL_SUCCESS, failed segment 2\)/);
            await expect(outcome).rejects.toMatchObject({ blockHeight: 13 });
        } finally {
            vi.stubEnv('NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS', '0');
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it.each([
        ['no ledger result', null],
        ['a status this code does not know', { status: 'SOMETHING_NEW', segments: [] }]
    ])('a transaction in a block with %s is neither applied nor failed: the wait ends and the send counts as landed', async (_name, transactionResult) => {
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS', '100');
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => ({
            ok: true, status: 200,
            json: async () => String(init?.body ?? '').includes('transactions(')
                ? { data: { transactions: [{ block: { height: '14' }, transactionResult }] } }
                : { data: { block: { height: '500', timestamp: Date.now() } } }
        })));
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        wsTip.maxId = '100';
        const restoreSubmit = withSubmit(async () => undefined);
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(logsMatching(/the indexer shows no ledger result for it after 100ms; reporting landed anyway/).length).toBe(1);
        } finally {
            vi.stubEnv('NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS', '0');
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a transaction the indexer already has after a lost reply is reported as submitted, not resent', async () => {
        withIndexer(true);
        withFastResend();
        const restoreSubmit = withSubmit(async () => { throw new Error(RESET_ERR); });
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(1);
            expect(logsMatching(/is in block 7 .*although the submit reply was lost/).length).toBe(1);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a request-phase timeout (sent, no status) is resolved by the indexer, never resent', async () => {
        withIndexer(true);
        withFastResend();
        const restoreSubmit = withSubmit(async () => { throw phaseError('request', 'submit request phase: no status from the node within 30000ms'); });
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(1);
            expect(logsMatching(/is in block 7 .*although the watch saw no/).length).toBe(1);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a landed transaction whose call did NOT apply is a TxFailed with the block height, never a success', async () => {
        withFastResend();
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => ({
            ok: true, status: 200,
            json: async () => String(init?.body ?? '').includes('transactions(')
                ? { data: { transactions: [{ block: { height: '11' }, transactionResult: { status: 'PARTIAL_SUCCESS', segments: [{ id: 1, success: false }] } }] } }
                : { data: { block: { height: '500', timestamp: Date.now() } } }
        })));
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        wsTip.maxId = '100';
        dustRestore.mockClear();
        const restoreSubmit = withSubmit(async () => { throw new Error(RESET_ERR); });
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            const outcome = provider.submitTx(finalized);
            await expect(outcome).rejects.toThrow(/TxFailedError: transaction 0xtxid is in block 11 but its call did NOT apply \(ledger result PARTIAL_SUCCESS, failed segment 1\)/);
            await expect(outcome).rejects.toMatchObject({ name: 'TxFailedError', blockHeight: 11 });
            expect(submitCount() - submitsBefore).toBe(1);
            // The tx is in a block and spent its fee: no dust restore, and the sync settles the booked coins.
            expect(dustRestore).not.toHaveBeenCalled();
            expect(entry.preSubmitDustSnapshot).toBeUndefined();
            expect(facade.revert).not.toHaveBeenCalled();
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    describe('coins of a send with an unknown outcome', () => {
        // Set per test: the tx expires shortly after the test starts.
        let TTL: Date;
        // After the failed send a tip read waits here, so each test sets its state before the expiry check reads.
        let tipHeld: Promise<void>;
        let releaseTip: () => void;
        beforeEach(() => { TTL = new Date(Date.now() + 40); tipHeld = Promise.resolve(); releaseTip = () => undefined; });
        /** An indexer whose newest block is `tipAt` and which has the tx or not. */
        function indexerAt(tipAt: () => number, has: () => boolean) {
            vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => {
                const forTx = String(init?.body ?? '').includes('transactions(');
                if (!forTx) await tipHeld;
                return {
                    ok: true, status: 200,
                    json: async () => forTx
                        ? { data: { transactions: has() ? [{ block: { height: '9' }, transactionResult: { status: 'SUCCESS', segments: [] } }] : [] } }
                        : { data: { block: { height: '500', timestamp: tipAt() } } }
                };
            }));
            facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
            wsTip.maxId = '100';
        }
        /** A wallet whose send got no answer and is not on the indexer, with a tx that expires at TTL. */
        async function unknownOutcome() {
            vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_BACKOFF_MS', '0');
            vi.stubEnv('NIGHTGATE_SUBMIT_LANDED_PROBE_MS', '0');
            vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', '0');
            workerExports.__expiredReleaseForTests.setRecheckMs(20);
            const made = makeEntry(DUST_OK);
            made.finalized.identifiers = () => ['0xtxid']; made.finalized.transactionHash = () => 'ledger-hash';
            made.finalized.intents.get(0).ttl = TTL;
            workerExports.facades.set(made.entry.sessionId, made.entry);
            const restoreSubmit = withSubmit(async () => { throw new Error('disconnected from ws://relay.test: 1006:: Abnormal Closure'); });
            try {
                const provider = workerExports.buildWorkerWalletProvider(made.entry);
                await provider.balanceTx(UNBOUND_TX);
                await expect(provider.submitTx(made.finalized)).rejects.toThrow(/submit outcome unknown/);
                tipHeld = new Promise<void>((resolve) => { releaseTip = resolve; });
            } finally {
                restoreSubmit();
            }
            return made;
        }
        const freedLines = () => fakeParentPort.posted
            .filter(m => m.kind === 'log' && /reserved coins are free again/.test(m.message));
        /** How often the indexer was asked for its tip or for the tx. */
        const asks = (what: 'tip' | 'tx') => vi.mocked(fetch).mock.calls
            .filter(([, init]) => String(init?.body ?? '').includes('transactions(') === (what === 'tx')).length;
        /** Resolves once the expiry check has asked the indexer `n` more times. */
        async function asked(n: number, what: 'tip' | 'tx'): Promise<void> {
            const from = asks(what);
            await vi.waitUntil(() => asks(what) >= from + n, { timeout: 2000 });
        }
        afterEach(() => {
            releaseTip();
            workerExports.facades.delete('session-provider-test-aaaaaa');
            workerExports.__expiredReleaseForTests.setRecheckMs(30_000);
            vi.unstubAllGlobals();
        });

        it('stay reserved while the tx may still land, and are freed once the chain is past its expiry without it', async () => {
            let tip = TTL.getTime() - 60_000;
            indexerAt(() => tip, () => false);
            const { facade, finalized } = await unknownOutcome();
            expect(facade.revert).not.toHaveBeenCalled();

            // The wall clock is past the expiry, the chain is not: still reserved.
            releaseTip();
            await asked(2, 'tip');
            expect(facade.revert).not.toHaveBeenCalled();

            tip = TTL.getTime() + 1;
            await vi.waitFor(() => expect(facade.revert).toHaveBeenCalledWith(sealedHandle(finalized)), { timeout: 2000 });
            expect(facade.revert).toHaveBeenCalledTimes(1);
            await vi.waitFor(() => expect(freedLines()).toHaveLength(1));
        });

        it('are not reported as free when the release failed', async () => {
            indexerAt(() => TTL.getTime() + 60_000, () => false);
            const { facade } = await unknownOutcome();
            facade.revert.mockRejectedValue(new Error('revert boom'));
            releaseTip();
            await vi.waitUntil(() => fakeParentPort.posted.some(m => m.kind === 'log' && /expired: recipe revert failed/.test(m.message)), { timeout: 2000 });
            expect(facade.revert).toHaveBeenCalled();
            expect(freedLines()).toEqual([]);
        });

        it('are left to the sync when the tx landed after all', async () => {
            let landed = false;
            indexerAt(() => TTL.getTime() + 60_000, () => landed);
            const { facade } = await unknownOutcome();
            landed = true;
            releaseTip();
            await asked(1, 'tx');
            expect(facade.revert).not.toHaveBeenCalled();
        });

        it('are not touched for a wallet that was unloaded meanwhile', async () => {
            indexerAt(() => TTL.getTime() + 60_000, () => false);
            const { entry, facade } = await unknownOutcome();
            const tipAsksAtUnload = asks('tip');
            const lookups = vi.spyOn(workerExports.facades, 'get');
            workerExports.facades.delete(entry.sessionId);
            // The check looks the wallet up first and stops there.
            await vi.waitUntil(() => lookups.mock.calls.some(([id]) => id === entry.sessionId), { timeout: 2000 });
            lookups.mockRestore();
            expect(facade.revert).not.toHaveBeenCalled();
            expect(asks('tip')).toBe(tipAsksAtUnload);
        });

        it('wait for an indexer that gives no answer', async () => {
            let down = false;
            const realTip = TTL.getTime() + 60_000;
            vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => {
                const forTx = String(init?.body ?? '').includes('transactions(');
                if (!forTx) await tipHeld;
                if (forTx && down) throw new Error('ECONNREFUSED');
                return { ok: true, status: 200, json: async () => forTx ? { data: { transactions: [] } } : { data: { block: { height: '500', timestamp: realTip } } } };
            }));
            facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
            wsTip.maxId = '100';
            const { facade, finalized } = await unknownOutcome();
            down = true;
            releaseTip();
            await asked(2, 'tx');
            expect(facade.revert).not.toHaveBeenCalled();
            down = false;
            await vi.waitFor(() => expect(facade.revert).toHaveBeenCalledWith(sealedHandle(finalized)), { timeout: 2000 });
        });
    });

    it('an unanswered send below the phases is ambiguous: never resent, never rebuilt (it may have landed)', async () => {
        withIndexer(false);
        withFastResend();
        try {
            for (const msg of ['TimeoutError: submitAndWatch timed out', 'no reply from node within 60000ms', 'request timeout']) {
                const restoreSubmit = withSubmit(async () => { throw new Error(msg); });
                try {
                    const { entry, finalized } = makeEntry(DUST_OK);
                    finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
                    const provider = workerExports.buildWorkerWalletProvider(entry);
                    await provider.balanceTx(UNBOUND_TX);
                    const submitsBefore = submitCount();
                    await expect(provider.submitTx(finalized)).rejects.toThrow(msg);
                    // one send only: a resend of a landed transaction is a 1013 duplicate
                    expect(submitCount() - submitsBefore).toBe(1);
                } finally {
                    restoreSubmit();
                }
            }
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('a resend refused as already imported resolves once the indexer has the transaction', async () => {
        withIndexer(false);
        withFastResend();
        const restoreSubmit = sendFailingWith(new Error(RESET_ERR), new Error('1013: Transaction Already Imported'));
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            let lookups = 0;
            (globalThis.fetch as any).mockImplementation(async (_url: any, init: any) => ({
                ok: true, status: 200,
                json: async () => String(init?.body ?? '').includes('transactions(')
                    ? { data: { transactions: ++lookups >= 2 ? [{ block: { height: '12' }, transactionResult: { status: 'SUCCESS', segments: [] } }] : [] } }
                    : { data: { block: { height: '500', timestamp: Date.now() } } }
            }));
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(2);
            expect(logsMatching(/is in block 12 .*although the resend was refused/).length).toBe(1);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a resend that the node rejects is checked against the indexer before the reject propagates', async () => {
        withFastResend();
        let lookups = 0;
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => ({
            ok: true, status: 200,
            json: async () => String(init?.body ?? '').includes('transactions(')
                ? { data: { transactions: ++lookups >= 2 ? [{ block: { height: '9' }, transactionResult: { status: 'SUCCESS', segments: [] } }] : [] } }
                : { data: { block: { height: '500', timestamp: Date.now() } } }
        })));
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        wsTip.maxId = '100';
        dustRestore.mockClear();
        const restoreSubmit = sendFailingWith(new Error(RESET_ERR), new Error('1010: Invalid Transaction: Custom error: 196'));
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).resolves.toBe('0xtxid');
            expect(submitCount() - submitsBefore).toBe(2);
            // the earlier send landed: no dust restore, the snapshot is simply disarmed
            expect(dustRestore).not.toHaveBeenCalled();
            expect(entry.preSubmitDustSnapshot).toBeUndefined();
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a node reject after connect failures alone is final without an indexer lookup: no earlier send exists', async () => {
        withFastResend();
        let lookups = 0;
        vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => ({
            ok: true, status: 200,
            json: async () => {
                if (!String(init?.body ?? '').includes('transactions(')) return { data: { block: { height: '500', timestamp: Date.now() } } };
                lookups++;
                return { data: { transactions: [] } };
            }
        })));
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        wsTip.maxId = '100';
        const restoreSubmit = sendFailingWith(phaseError('connect', 'submit connect phase: no connection'), new Error('1010: Invalid Transaction: Custom error: 139'));
        const undoAck = autoAckDustSaves();
        try {
            const { entry, facade, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            facade.dust.stop = vi.fn(async () => undefined);
            dustRestore.mockReturnValueOnce({ start: vi.fn(async () => undefined), stop: vi.fn() } as any);
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            const submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).rejects.toThrow(/1010/);
            expect(submitCount() - submitsBefore).toBe(2);
            expect(lookups).toBe(0);
            expect(facade.revert).toHaveBeenCalledWith(sealedHandle(finalized));
        } finally {
            undoAck(); restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('resends are bounded (NIGHTGATE_SUBMIT_TRANSPORT_RETRIES) and a node reject is never resent', async () => {
        withIndexer(false);
        withFastResend();
        vi.stubEnv('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', '1');
        let restoreSubmit = withSubmit(async () => { throw new Error(RESET_ERR); });
        try {
            const { entry, finalized } = makeEntry(DUST_OK);
            finalized.identifiers = () => ['0xtxid']; finalized.transactionHash = () => 'ledger-hash';
            const provider = workerExports.buildWorkerWalletProvider(entry);
            await provider.balanceTx(UNBOUND_TX);
            let submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).rejects.toThrow(/may have reached the node.*ECONNRESET/);
            expect(submitCount() - submitsBefore).toBe(2);

            restoreSubmit();
            restoreSubmit = withSubmit(async () => { throw new Error('1010: Invalid Transaction: Custom error: 170'); });
            await provider.balanceTx(UNBOUND_TX);
            submitsBefore = submitCount();
            await expect(provider.submitTx(finalized)).rejects.toThrow(/170/);
            expect(submitCount() - submitsBefore).toBe(1);
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('isSubmitTransportFailure: socket/connection failures only, never a node reject', () => {
        const f = workerExports.isSubmitTransportFailure;
        expect(f(new Error(TRANSPORT_ERR))).toBe(true);
        expect(f(new Error('disconnected from wss://x/: 1006:: Abnormal Closure'))).toBe(true);
        expect(f(new Error('read ECONNRESET'))).toBe(true);
        expect(f(new Error('WebSocket is not connected'))).toBe(true);
        // a wait that ended without a reply is ambiguous, not transport: no resend
        expect(f(new Error('TimeoutError: submitAndWatch timed out'))).toBe(false);
        expect(f(new Error('no reply from node'))).toBe(false);
        expect(f(new Error('1013: Transaction Already Imported'))).toBe(false);
        expect(f(new Error('1010: Invalid Transaction: Custom error: 170'))).toBe(false);
        expect(f(new Error('1014: Priority is too low'))).toBe(false);
        expect(f(new Error('TxFailedError: status was not success'))).toBe(false);
        // the SDK wrapper with the transport line only in the cause chain
        const wrapped = new Error('Transaction submission error');
        (wrapped as any).cause = new Error(TRANSPORT_ERR);
        expect(f(wrapped)).toBe(true);
    });
});

// A restored sub-wallet whose saved offset lags its state makes the ledger refuse every replayed event, and the SDK retries forever.
// The worker replaces such a sub-wallet and saves the fresh state. A healthy one stays.

describe('snapshot replay', () => {
    const DUST_CAUSE = 'received an event with a timestamp prior to the time already synced to (synced to: Timestamp(2), event time: Timestamp(1))';
    const SHIELDED_CAUSE = 'values inserted non-linearly into zswap commitment tree; expected to insert index 24, but received 20.';
    const RESTORE = { restoreBlobs: { shielded: 'SNAP-SH', unshielded: 'SNAP-UN', dust: 'SNAP-DU' } };
    /** A fake wallet state: only the progress the replay check reads. */
    const stuckState: any = { dust: { progress: { appliedIndex: '10', isConnected: true } }, shielded: { progress: { appliedIndex: '5' } } };

    function sdkApplyError(cause: string): Error {
        const err = new Error('Error while applying sync update');
        (err as any).cause = new Error(cause);
        return err;
    }

    async function initRestored(sessionId: string) {
        const reply = await rpc('init', { ...INIT_ARGS, ...RESTORE, sessionId });
        expect(reply.ok).toBe(true);
        return workerExports.requireFacade(sessionId);
    }

    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_SNAPSHOT_REPLAY_RESET_MS', '60000');
        delete workerExports.lastReplayRejection.dust;
        delete workerExports.lastReplayRejection.shielded;
        workerExports.streamTipCache.clear();
    });

    it('marks the sub-wallets a facade restored', async () => {
        const entry = await initRestored('session-replay-mark-hhhhhhhh');
        expect(entry.restoredSubWallets).toEqual({ shielded: true, dust: true });
        await rpc('evict', { sessionId: 'session-replay-mark-hhhhhhhh' });
    });

    it('replaces a stuck restored dust sub-wallet and persists the fresh state', async () => {
        const SESSION = 'session-replay-dust-iiiiiiii';
        const entry = await initRestored(SESSION);
        const oldDust = entry.facade.dust;
        oldDust.stop = vi.fn(async () => undefined);
        const freshDust = { start: vi.fn(async () => undefined), stop: vi.fn(), serializeState: vi.fn(async () => 'BLOB-DU-FRESH') };
        dustStart.mockReturnValueOnce(freshDust as any);
        const undo = fakeParentPort.ackStateSaves();
        try {
            const t0 = 1_000_000;
            workerExports.noteConsoleErrorArgs([sdkApplyError(DUST_CAUSE)], t0);
            expect(await workerExports.checkSnapshotReplay(SESSION, entry, stuckState, t0)).toBe(false);
            workerExports.noteConsoleErrorArgs([sdkApplyError(DUST_CAUSE)], t0 + 60_000);
            expect(await workerExports.checkSnapshotReplay(SESSION, entry, stuckState, t0 + 60_000)).toBe(true);
        } finally {
            undo();
        }
        expect(entry.facade.dust).toBe(freshDust);
        expect(freshDust.start).toHaveBeenCalledWith(DUST_KEYS_BY_EPOCH);
        expect(oldDust.stop).toHaveBeenCalled();
        expect(entry.dustEpoch).toBe(1);
        expect(entry.restoredSubWallets).toEqual({ shielded: true, dust: false });
        expect(stateSaves().some(m => m.sessionId === SESSION && m.blobs.dust === 'BLOB-DU-FRESH')).toBe(true);
        expect(entry.lastSavedBlobs?.dust).toBe('BLOB-DU-FRESH');
        await rpc('evict', { sessionId: SESSION });
    });

    it('replaces a stuck restored shielded sub-wallet against the zswap stream tip', async () => {
        const SESSION = 'session-replay-shld-jjjjjjjj';
        const entry = await initRestored(SESSION);
        entry.facade.shielded.stop = vi.fn(async () => undefined);
        const freshShielded = { start: vi.fn(async () => undefined), stop: vi.fn(), serializeState: vi.fn(async () => 'BLOB-SH-FRESH') };
        shieldedStart.mockReturnValueOnce(freshShielded as any);
        const undo = fakeParentPort.ackStateSaves();
        try {
            const t0 = 2_000_000;
            workerExports.noteConsoleErrorArgs([sdkApplyError(SHIELDED_CAUSE)], t0);
            await workerExports.checkSnapshotReplay(SESSION, entry, stuckState, t0);
            workerExports.noteConsoleErrorArgs([sdkApplyError(SHIELDED_CAUSE)], t0 + 61_000);
            expect(await workerExports.checkSnapshotReplay(SESSION, entry, stuckState, t0 + 61_000)).toBe(true);
        } finally {
            undo();
        }
        expect(entry.facade.shielded).toBe(freshShielded);
        expect(freshShielded.start).toHaveBeenCalledWith({ v8: { v8ZswapKeys: true }, v9: entry.zswapKeys });
        expect(entry.shieldedEpoch).toBe(1);
        // the dust sub-wallet saw no dust rejection and stays restored
        expect(entry.restoredSubWallets).toEqual({ shielded: false, dust: true });
        expect(stateSaves().some(m => m.sessionId === SESSION && m.blobs.shielded === 'BLOB-SH-FRESH')).toBe(true);
        await rpc('evict', { sessionId: SESSION });
    });

    it('leaves a restored sub-wallet alone once it advanced, rejection or not', async () => {
        const SESSION = 'session-replay-okay-kkkkkkkk';
        const entry = await initRestored(SESSION);
        const t0 = 3_000_000;
        workerExports.noteConsoleErrorArgs([sdkApplyError(DUST_CAUSE)], t0);
        await workerExports.checkSnapshotReplay(SESSION, entry, stuckState, t0);
        const moved = { ...stuckState, dust: { progress: { appliedIndex: '11', isConnected: true } } };
        expect(await workerExports.checkSnapshotReplay(SESSION, entry, moved, t0 + 30_000)).toBe(false);
        expect(entry.restoredSubWallets?.dust).toBe(false);
        workerExports.noteConsoleErrorArgs([sdkApplyError(DUST_CAUSE)], t0 + 90_000);
        expect(await workerExports.checkSnapshotReplay(SESSION, entry, moved, t0 + 90_000)).toBe(false);
        expect(entry.dustEpoch ?? 0).toBe(0);
        await rpc('evict', { sessionId: SESSION });
    });

    it('does not replace a stuck sub-wallet without a rejection of its kind, or with the window off', async () => {
        const SESSION = 'session-replay-none-llllllll';
        const entry = await initRestored(SESSION);
        const t0 = 4_000_000;
        const dustOnly: any = { dust: stuckState.dust };
        workerExports.noteConsoleErrorArgs([sdkApplyError(SHIELDED_CAUSE)], t0 + 60_000);
        await workerExports.checkSnapshotReplay(SESSION, entry, dustOnly, t0);
        expect(await workerExports.checkSnapshotReplay(SESSION, entry, dustOnly, t0 + 60_000)).toBe(false);
        vi.stubEnv('NIGHTGATE_SNAPSHOT_REPLAY_RESET_MS', '0');
        workerExports.noteConsoleErrorArgs([sdkApplyError(DUST_CAUSE)], t0 + 120_000);
        expect(await workerExports.checkSnapshotReplay(SESSION, entry, dustOnly, t0 + 120_000)).toBe(false);
        expect(entry.dustEpoch ?? 0).toBe(0);
        await rpc('evict', { sessionId: SESSION });
    });

    it('applySaveAck drops a shielded blob acked under a stale epoch', () => {
        const entry: any = {
            pendingSaves: new Map([[9, { blobs: { shielded: 'OLD-SH', unshielded: 'UN-9' }, shieldedEpoch: 0, dustEpoch: 0 }]]),
            shieldedEpoch: 1
        };
        workerExports.applySaveAck(entry, 9);
        expect(entry.lastSavedBlobs).toEqual({ unshielded: 'UN-9' });
        expect(entry.pendingSaves.size).toBe(0);
    });
});

describe('progress watch tick', () => {
    afterEach(() => { vi.unstubAllGlobals(); });

    it('pushes the sync gate verdict for an idle facade', async () => {
        const SESSION = 'session-watch-push-mmmmmmmm';
        await initSession(SESSION);
        const entry = workerExports.requireFacade(SESSION);
        workerExports.streamTipCache.clear();
        wsTip.maxId = '100';
        facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
        stubIndexerTip(Date.now());
        // the label of a finished prewarm wait must not stick to the idle reports
        workerExports.syncProgress.set(SESSION, { ...workerExports.syncProgress.get(SESSION)!, label: 'prewarm', updatedAt: new Date().toISOString() });

        await workerExports.progressWatchTick(SESSION, entry, Date.now() + 120_000);
        expect(lastPushed(SESSION)).toMatchObject({ caughtUp: true, appliedIndex: '95', streamTip: '100', blockHeight: '500', indexerFresh: true, label: 'idle' });

        // a stale indexer fails the gate the same way it fails a job
        stubIndexerTip(Date.now() - 3_600_000);
        await workerExports.progressWatchTick(SESSION, entry, Date.now() + 240_000);
        const last = lastPushed(SESSION);
        expect(last).toMatchObject({ caughtUp: false, indexerFresh: false, indexerError: null });
        expect(last.indexerTipAgeMs).toBeGreaterThanOrEqual(3_600_000);

        // a refused tip read with nothing to fall back on says why instead of passing for a stale indexer
        workerExports.indexerTipCache.clear();
        stubIndexerTipRefused();
        await workerExports.progressWatchTick(SESSION, entry, Date.now() + 360_000);
        expect(lastPushed(SESSION)).toMatchObject({ caughtUp: false, indexerFresh: false, indexerError: 'HTTP 403', indexerTipAgeMs: null });
        await rpc('evict', { sessionId: SESSION });
    });

    it('an idle facade reports on every tick, a recent sync wait report skips one', async () => {
        const SESSION = 'session-watch-every-mmmmmmmm';
        await initSession(SESSION);
        const entry = workerExports.requireFacade(SESSION);
        workerExports.streamTipCache.clear();
        wsTip.maxId = '100';
        facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
        stubIndexerTip(Date.now());
        const pushes = () => fakeParentPort.posted.filter(m => m.kind === 'sync-progress' && m.sessionId === SESSION).length;
        try {
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 120_000);
            const afterFirst = pushes();
            const idleAt = Date.parse(workerExports.syncProgress.get(SESSION)!.updatedAt);
            await workerExports.progressWatchTick(SESSION, entry, idleAt + workerExports.PROGRESS_WATCH_MS - 1);
            expect(pushes() - afterFirst).toBe(1);

            const waitAt = new Date().toISOString();
            workerExports.syncProgress.set(SESSION, { ...workerExports.syncProgress.get(SESSION)!, label: 'prewarm', updatedAt: waitAt });
            await workerExports.progressWatchTick(SESSION, entry, Date.parse(waitAt) + workerExports.PROGRESS_WATCH_MS - 1);
            expect(pushes() - afterFirst).toBe(1);
        } finally {
            await rpc('evict', { sessionId: SESSION });
        }
    });

    it('logs a change of the indexer check once, and its recovery', async () => {
        const SESSION = 'session-watch-liveness-mmmmmm';
        await initSession(SESSION);
        const entry = workerExports.requireFacade(SESSION);
        stubIndexerTip(Date.now());
        const lines = () => fakeParentPort.posted
            .filter(m => m.kind === 'log' && /indexer check/.test(m.message) && m.message.includes(SESSION.slice(0, 16)));
        const tickWith = async (indexerLiveness: unknown, minutes: number) => {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } }, unshielded: { progress: { indexerLiveness } } };
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + minutes * 120_000);
        };

        await tickWith({ _tag: 'Unknown' }, 1);
        await tickWith({ _tag: 'InSync', indexerHeight: 1n, finalizedHeight: 1n }, 2);
        expect(lines()).toEqual([]);

        await tickWith({ _tag: 'Unavailable', consecutiveFailures: 1, lastError: 'WebSocket is not connected' }, 3);
        await tickWith({ _tag: 'Unavailable', consecutiveFailures: 2, lastError: 'WebSocket is not connected' }, 4);
        expect(lines()).toHaveLength(1);
        expect(lines()[0]).toMatchObject({ level: 'warn', message: expect.stringContaining('WebSocket is not connected') });

        await tickWith({ _tag: 'InSync', indexerHeight: 2n, finalizedHeight: 2n }, 5);
        expect(lines()).toHaveLength(2);
        expect(lines()[1]).toMatchObject({ level: 'info', message: expect.stringContaining('in sync again') });

        await tickWith({ _tag: 'Behind', indexerHeight: 1n, finalizedHeight: 31n, lag: 30n }, 6);
        expect(lines()[2]).toMatchObject({ level: 'warn', message: expect.stringContaining('30 blocks behind') });
        await rpc('evict', { sessionId: SESSION });
    });

    function stubIndexerTipRefused() {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403, json: async () => { throw new SyntaxError('Unexpected token <'); } })));
    }

    // The HTTP query and the subscription fail independently at the indexer's edge.
    it('a refused HTTP tip read falls back to the blocks subscription', async () => {
        const SESSION = 'session-watch-wstip-qqqqqqqq';
        await initSession(SESSION);
        const entry = workerExports.requireFacade(SESSION);
        workerExports.streamTipCache.clear();
        workerExports.indexerTipCache.clear();
        wsTip.maxId = '100';
        wsTip.block = { height: '501', timestamp: Date.now() };
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        stubIndexerTipRefused();
        try {
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 120_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: true, indexerFresh: true, indexerError: null, blockHeight: '501' });
        } finally {
            wsTip.block = null;
            await rpc('evict', { sessionId: SESSION });
        }
    });

    it('a failed tip read reuses the last successful read within the grace window, timestamp still ageing', async () => {
        const SESSION = 'session-watch-grace-rrrrrrrr';
        await initSession(SESSION);
        const entry = workerExports.requireFacade(SESSION);
        workerExports.streamTipCache.clear();
        workerExports.indexerTipCache.clear();
        wsTip.maxId = '100';
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        try {
            stubIndexerTip(Date.now() - 20_000);
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 120_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: true, indexerError: null, blockHeight: '500' });

            // http times out, no subscription answer: the read from a moment ago still counts
            vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); }));
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 240_000);
            const reused = lastPushed(SESSION);
            expect(reused).toMatchObject({ caughtUp: true, indexerFresh: true, indexerError: 'timeout', blockHeight: '500' });
            expect(reused.indexerTipAgeMs).toBeGreaterThanOrEqual(20_000);

            // the cached read ages past the freshness bound like a live one would
            workerExports.indexerTipCache.set(entry.indexerHttpUrl, { tip: { height: 500n, timestampMs: Date.now() - 3_600_000, error: null, via: 'http' }, at: Date.now() });
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 360_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: false, indexerFresh: false, indexerError: 'timeout' });

            // grace 0: nothing is reused
            vi.stubEnv('NIGHTGATE_INDEXER_TIP_GRACE_MS', '0');
            workerExports.indexerTipCache.set(entry.indexerHttpUrl, { tip: { height: 500n, timestampMs: Date.now(), error: null, via: 'http' }, at: Date.now() });
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 480_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: false, indexerFresh: false, indexerError: 'timeout', indexerTipAgeMs: null });
        } finally {
            workerExports.indexerTipCache.clear();
            await rpc('evict', { sessionId: SESSION });
        }
    });

    it('pushes the dust figures with the verdict', async () => {
        const SESSION = 'session-watch-dust-pppppppp';
        await initSession(SESSION);
        const entry = workerExports.requireFacade(SESSION);
        entry.dustRestoresPersisted = 2;
        workerExports.streamTipCache.clear();
        wsTip.maxId = '100';
        facadeState.current = {
            dust: {
                progress: { appliedIndex: '100', isConnected: true },
                balance: () => 7000n,
                totalCoins: [{}, {}, {}],
                pendingCoins: [{}],
                availableCoins: [{}, {}]
            },
            unshielded: { totalCoins: [{ meta: { registeredForDustGeneration: true } }, { meta: {} }] }
        };
        stubIndexerTip(Date.now());
        try {
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 120_000);
            const pushed = lastPushed(SESSION);
            expect(pushed.dust).toMatchObject({
                balance: '7000', availableNotes: 2, pendingNotes: 1, restoreCount: 2,
                registeredNightUtxos: 1, totalNightUtxos: 2
            });
            expect(Number.isFinite(Date.parse(pushed.dust.at))).toBe(true);
        } finally {
            await rpc('evict', { sessionId: SESSION });
        }
    });

    it('keeps the last stream tip through a failed read inside the grace window, and drops it after', async () => {
        const SESSION = 'session-watch-grace-nnnnnnnn';
        await initSession(SESSION);
        const entry = workerExports.requireFacade(SESSION);
        workerExports.streamTipCache.clear();
        wsTip.maxId = '100';
        facadeState.current = { dust: { progress: { appliedIndex: '100', isConnected: true } } };
        stubIndexerTip(Date.now());
        try {
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 120_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: true, streamTip: '100' });

            // the one-shot subscription fails: the tip from a moment ago still counts
            wsTip.maxId = null;
            workerExports.streamTipCache.set(workerExports.streamTipKey(entry.indexerHttpUrl, 'dust'), { tip: 100n, at: Date.now() - 20_000 });
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 240_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: true, streamTip: '100', behindEvents: '0' });

            // past the grace window the tip is unknown again and the gate closes
            workerExports.streamTipCache.set(workerExports.streamTipKey(entry.indexerHttpUrl, 'dust'), { tip: 100n, at: Date.now() - 400_000 });
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 360_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: false, streamTip: '-1', behindEvents: null });

            // grace off: a failed read is unknown at once
            vi.stubEnv('NIGHTGATE_STREAM_TIP_GRACE_MS', '0');
            workerExports.streamTipCache.set(workerExports.streamTipKey(entry.indexerHttpUrl, 'dust'), { tip: 100n, at: Date.now() - 20_000 });
            await workerExports.progressWatchTick(SESSION, entry, Date.now() + 480_000);
            expect(lastPushed(SESSION)).toMatchObject({ caughtUp: false, streamTip: '-1' });
        } finally {
            wsTip.maxId = '100';
            await rpc('evict', { sessionId: SESSION });
        }
    });
});

describe('dust snapshot collapse on save', () => {
    const emitting = (value: unknown) => ({ subscribe: ({ next }: any) => { next(value); return { unsubscribe: () => undefined }; } });
    /** The sub-wallets here are fakes that carry only what a save reads. */
    const collect = (wallets: any, skip?: Parameters<WorkerModule['collectSerializedStates']>[1], deadline?: number) =>
        workerExports.collectSerializedStates(wallets, skip, deadline);

    const NIGHT = 'a8ccef598a65df79c2546a61c85a52c1ec0684a0195858e9149dec6446ece151';
    const ledgerState = (opts: { collapsed?: Array<[bigint, bigint]> } = {}): any => ({
        utxos: [{ backingNight: NIGHT }],
        syncTime: new Date('2026-10-07T10:00:00Z'),
        toString: () => `DustLocalState { generating_tree_first_free: 4, night_indices: {InitialNonce(${NIGHT}): 1}, dust_utxos: {} }`,
        collapseGenerationTree: (lo: bigint, hi: bigint) => ledgerState({ collapsed: [...(opts.collapsed ?? []), [lo, hi]] }),
        serialize: () => new Uint8Array([(opts.collapsed ?? []).length]),
        generatingTreeRoot: () => 7n,
        commitmentTreeRoot: () => 9n,
        walletBalance: () => 5n
    });
    const fullBlob = JSON.stringify({ publicKey: 'pk', state: 'aabbccdd', offset: '1' });
    const walletStateWith = (appliedIndex: string) => ({
        serialize: () => fullBlob,
        progress: { appliedIndex },
        totalCoins: [{}],
        pendingCoins: [],
        state: { state: ledgerState() }
    });
    const warnCount = () => fakeParentPort.posted.filter(m => m.kind === 'log' && /uncollapsed/.test(m.message)).length;

    beforeEach(() => { verifyCollapsedDustInHelper.mockReset().mockResolvedValue({ ok: true }); });

    it('uses serializeState while the flag is off', async () => {
        const dust = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting({}) };
        const out = await collect({ dust });
        expect(out.blobs.dust).toBe('BLOB-DU');
        expect(out.dustCollapse).toBeUndefined();
        expect(dust.serializeState).toHaveBeenCalledTimes(1);
    });

    it('falls back to serializeState when the collapse path fails, warning once per reason', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        // The fallback warns once per reason across the module, so the reason here is one no other test produces.
        const walletState = { serialize: () => '{"state":"aa"}', state: { state: { toString: () => { throw new Error('dust state unreadable in the once-per-reason test'); }, utxos: [] } } };
        const dust = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting(walletState) };
        const warnsBefore = warnCount();
        const first = await collect({ dust });
        expect(first.blobs.dust).toBe('BLOB-DU');
        expect(first.dustCollapse).toMatchObject({ outcome: 'uncollapsed', verifyMs: null });
        expect((await collect({ dust })).blobs.dust).toBe('BLOB-DU');
        expect(warnCount() - warnsBefore).toBe(1);
        expect(dust.serializeState).toHaveBeenCalledTimes(2);
        expect(verifyCollapsedDustInHelper).not.toHaveBeenCalled();
    });

    it('collapses on the wallet thread, verifies in the helper and returns the collapsed blob with its key', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        const dust = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting(walletStateWith('100')) };
        const out = await collect({ dust });
        expect(verifyCollapsedDustInHelper).toHaveBeenCalledTimes(1);
        const [bytes, expectation] = verifyCollapsedDustInHelper.mock.calls[0] as any;
        expect([...bytes]).toEqual([2]);
        expect(expectation).toEqual({ generatingTreeRoot: '7', commitmentTreeRoot: '9', balance: '5', utxoCount: 1, syncTimeMs: Date.parse('2026-10-07T10:00:00Z') });
        expect(JSON.parse(out.blobs.dust!)).toEqual({ publicKey: 'pk', state: '02', offset: '1' });
        expect(out.dustKey).toBe('100:1:0');
        expect(out.dustCollapse).toMatchObject({ outcome: 'collapsed', fullBytes: 4, bytes: 1 });
        expect(out.dustCollapse?.verifyMs).toBeGreaterThanOrEqual(0);
        expect(dust.serializeState).not.toHaveBeenCalled();
    });

    it('a save with a deadline leaves the dust part out when the check cannot finish in time, and never saves the full blob', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        const dust = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting(walletStateWith('100')) };
        const shielded = { serializeState: vi.fn(async () => 'BLOB-SH') };

        // The last check took longer than the stop has left: it is not even started.
        const tooSlow = await collect({ shielded, dust }, { lastDustVerifyMs: 47_000 }, Date.now() + 15_000);
        expect(tooSlow.blobs).toEqual({ shielded: 'BLOB-SH' });
        expect(tooSlow.dustCollapse).toMatchObject({ outcome: 'skipped' });
        expect(verifyCollapsedDustInHelper).not.toHaveBeenCalled();

        // A check that fits is run and its collapsed blob saved.
        const fits = await collect({ shielded, dust }, { lastDustVerifyMs: 200 }, Date.now() + 15_000);
        expect(JSON.parse(fits.blobs.dust!)).toEqual({ publicKey: 'pk', state: '02', offset: '1' });

        // A check that was started and does not answer by the deadline is left behind.
        verifyCollapsedDustInHelper.mockReset().mockImplementation(() => new Promise(() => undefined));
        const started = Date.now();
        const hung = await collect({ shielded, dust }, { lastDustVerifyMs: 10 }, Date.now() + 3_200);
        expect(hung.blobs).toEqual({ shielded: 'BLOB-SH' });
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(dust.serializeState).not.toHaveBeenCalled();
    });

    it('a save with a deadline leaves out a part that does not answer and still returns the others', async () => {
        const shielded = { serializeState: vi.fn(async () => 'BLOB-SH') };
        const hanging = { serializeState: vi.fn(() => new Promise<string>(() => undefined)) };
        let started = Date.now();
        const out = await collect({ shielded, unshielded: hanging, dust: hanging }, undefined, Date.now() + 3_200);
        expect(out.blobs).toEqual({ shielded: 'BLOB-SH' });
        expect(Date.now() - started).toBeLessThan(2_000);

        // A dust state that never emits is cut as well, and no full blob is saved in its place.
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        const silent = { serializeState: vi.fn(async () => 'BLOB-DU'), state: { subscribe: () => ({ unsubscribe: () => undefined }) } };
        started = Date.now();
        const cut = await collect({ shielded, dust: silent }, undefined, Date.now() + 3_200);
        expect(cut.blobs).toEqual({ shielded: 'BLOB-SH' });
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(silent.serializeState).not.toHaveBeenCalled();
    });

    it('skips the dust part entirely while the key equals the confirmed save of the same wallet epoch', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        const walletState = walletStateWith('100');
        const serialize = vi.spyOn(walletState, 'serialize');
        const dust = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting(walletState) };
        const skip = { dustEpoch: 1, lastSavedDustKey: { epoch: 1, key: '100:1:0' } };
        const out = await collect({ dust }, skip);
        expect(out.blobs.dust).toBeUndefined();
        expect(out.dustKey).toBeUndefined();
        expect(out.dustCollapse).toMatchObject({ outcome: 'skipped' });
        expect(serialize).not.toHaveBeenCalled();
        expect(verifyCollapsedDustInHelper).not.toHaveBeenCalled();

        // Another epoch (the dust wallet was replaced) or another key collapses again.
        expect((await collect({ dust }, { dustEpoch: 2, lastSavedDustKey: { epoch: 1, key: '100:1:0' } })).blobs.dust).toBeDefined();
        expect((await collect({ dust }, { dustEpoch: 1, lastSavedDustKey: { epoch: 1, key: '101:1:0' } })).blobs.dust).toBeDefined();
    });

    it('saves the full snapshot when the helper refuses or runs past its budget, warning once per reason', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        const dust = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting(walletStateWith('100')) };
        const warnsBefore = warnCount();

        verifyCollapsedDustInHelper.mockResolvedValue({ ok: false, reason: 'collapsed state does not restore to the same roots, balance and UTXOs' });
        const refused = await collect({ dust });
        expect(refused.blobs.dust).toBe(fullBlob);
        expect(refused.dustKey).toBe('100:1:0');
        expect(refused.dustCollapse).toMatchObject({ outcome: 'uncollapsed', fullBytes: 4, bytes: 4 });

        verifyCollapsedDustInHelper.mockRejectedValue(new Error("dust-verify-worker rpc 'verifyCollapsedDust' timed out after 30000ms"));
        const late = await collect({ dust });
        expect(late.blobs.dust).toBe(fullBlob);
        expect(late.dustCollapse).toMatchObject({ outcome: 'uncollapsed' });
        await collect({ dust });

        // One warning per distinct reason: the refusal and the timeout.
        expect(warnCount() - warnsBefore).toBe(2);
        expect(dust.serializeState).not.toHaveBeenCalled();
    });

    it('a save with a deadline leaves the dust part out when the check refuses or the collapse throws, and says so', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        const shielded = { serializeState: vi.fn(async () => 'BLOB-SH') };
        const leftOut = () => fakeParentPort.posted.filter(m => m.kind === 'log' && /left out of the final save/.test(m.message)).length;
        const before = leftOut();

        verifyCollapsedDustInHelper.mockResolvedValue({ ok: false, reason: 'collapsed state does not restore in the final-save test' });
        const dust = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting(walletStateWith('100')) };
        const refused = await collect({ shielded, dust }, { lastDustVerifyMs: 10 }, Date.now() + 15_000);
        expect(refused.blobs).toEqual({ shielded: 'BLOB-SH' });
        expect(refused.dustKey).toBeUndefined();
        expect(refused.dustCollapse).toMatchObject({ outcome: 'uncollapsed' });

        const unreadable = { serialize: () => '{"state":"aa"}', state: { state: { toString: () => { throw new Error('dust state unreadable in the final-save test'); }, utxos: [] } } };
        const throwing = { serializeState: vi.fn(async () => 'BLOB-DU'), state: emitting(unreadable) };
        const thrown = await collect({ shielded, dust: throwing }, undefined, Date.now() + 15_000);
        expect(thrown.blobs).toEqual({ shielded: 'BLOB-SH' });
        expect(thrown.dustCollapse).toMatchObject({ outcome: 'uncollapsed' });

        expect(dust.serializeState).not.toHaveBeenCalled();
        expect(throwing.serializeState).not.toHaveBeenCalled();
        expect(leftOut() - before).toBe(2);
    });

    it('save ticks of several wallets run one at a time, and a tick whose predecessor still runs is skipped', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        vi.useFakeTimers();
        const A = 'session-lane-a-aaaaaaaaaaaaaa';
        const B = 'session-lane-b-bbbbbbbbbbbbbb';
        const resolvers: Array<(v: { ok: true }) => void> = [];
        verifyCollapsedDustInHelper.mockImplementation(() => new Promise(resolve => { resolvers.push(resolve); }));
        try {
            const facadeA = await initSession(A);
            const facadeB = await initSession(B);
            facadeA.dust.state = emitting(walletStateWith('100'));
            facadeB.dust.state = emitting(walletStateWith('200'));
            fakeParentPort.posted.length = 0;

            // Both timers fire together: only the first wallet's check reaches the helper.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(verifyCollapsedDustInHelper).toHaveBeenCalledTimes(1);
            expect(stateSaves()).toHaveLength(0);

            // The next timer round finds both ticks still queued or running and skips.
            await vi.advanceTimersByTimeAsync(30_000);
            expect(verifyCollapsedDustInHelper).toHaveBeenCalledTimes(1);

            resolvers[0]({ ok: true });
            await vi.advanceTimersByTimeAsync(0);
            expect(verifyCollapsedDustInHelper).toHaveBeenCalledTimes(2);
            expect(stateSaves().map((s: any) => s.sessionId)).toEqual([A]);

            resolvers[1]({ ok: true });
            await vi.advanceTimersByTimeAsync(0);
            expect(stateSaves().map((s: any) => s.sessionId)).toEqual([A, B]);

            // Free again: the next round ticks both.
            await vi.advanceTimersByTimeAsync(30_000);
            resolvers[2]({ ok: true });
            await vi.advanceTimersByTimeAsync(0);
            resolvers[3]({ ok: true });
            await vi.advanceTimersByTimeAsync(0);
            expect(verifyCollapsedDustInHelper).toHaveBeenCalledTimes(4);
        } finally {
            verifyCollapsedDustInHelper.mockReset().mockResolvedValue({ ok: true });
            await rpc('evict', { sessionId: A });
            await rpc('evict', { sessionId: B });
            vi.useRealTimers();
        }
    });

    it('the save tick reports the collapse to the main thread and remembers the key on the ack', async () => {
        vi.stubEnv('NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', 'true');
        vi.useFakeTimers();
        const SESSION = 'session-collapse-tick-kkkkkk';
        try {
            const facade = await initSession(SESSION);
            facade.dust.state = emitting(walletStateWith('100'));
            fakeParentPort.posted.length = 0;

            await vi.advanceTimersByTimeAsync(30_000);
            const stats = fakeParentPort.posted.filter(m => m.kind === 'save-stats' && m.sessionId === SESSION);
            expect(stats).toHaveLength(1);
            expect(stats[0].dust).toMatchObject({ outcome: 'collapsed' });
            const save = stateSaves().at(-1)!;
            expect(JSON.parse(save.blobs.dust).state).toBe('02');

            fakeParentPort.emit('message', { kind: 'state-save-ack', sessionId: SESSION, seq: save.seq });
            expect(workerExports.requireFacade(SESSION).lastSavedDustKey).toEqual({ epoch: 0, key: '100:1:0' });

            // Unchanged: the next tick skips the collapse and pushes nothing.
            fakeParentPort.posted.length = 0;
            await vi.advanceTimersByTimeAsync(30_000);
            expect(stateSaves()).toHaveLength(0);
            const skipped = fakeParentPort.posted.filter(m => m.kind === 'save-stats' && m.sessionId === SESSION);
            expect(skipped.at(-1)?.dust).toMatchObject({ outcome: 'skipped' });
            expect(verifyCollapsedDustInHelper).toHaveBeenCalledTimes(1);
        } finally {
            await rpc('evict', { sessionId: SESSION });
            vi.useRealTimers();
        }
    });
});

describe('dust save epoch guard', () => {
    it('applySaveAck drops a dust blob acked under a stale epoch but merges the rest', () => {
        const entry: any = {
            pendingSaves: new Map([[7, { blobs: { shielded: 'SH-7', dust: 'POISON' }, dustEpoch: 0, shieldedEpoch: 0, dustKey: '1:1:0' }]]),
            dustEpoch: 1,
            lastSavedBlobs: { unshielded: 'UN-0' },
            lastSavedDustKey: { epoch: 1, key: '9:9:9' }
        };
        workerExports.applySaveAck(entry, 7);
        expect(entry.lastSavedBlobs).toEqual({ unshielded: 'UN-0', shielded: 'SH-7' });
        expect(entry.pendingSaves.size).toBe(0);
        // The stale dust save does not touch the key of the current wallet either.
        expect(entry.lastSavedDustKey).toEqual({ epoch: 1, key: '9:9:9' });
    });

    it('applySaveAck merges a dust blob acked under the current epoch and remembers its key', () => {
        const entry: any = {
            pendingSaves: new Map([[8, { blobs: { dust: 'CLEAN' }, dustEpoch: 1, shieldedEpoch: 0, dustKey: '100:2:0' }]]),
            dustEpoch: 1
        };
        workerExports.applySaveAck(entry, 8);
        expect(entry.lastSavedBlobs).toEqual({ dust: 'CLEAN' });
        expect(entry.lastSavedDustKey).toEqual({ epoch: 1, key: '100:2:0' });
    });

    it('applySaveAck forgets the key when a dust save without one lands (a restore re-save)', () => {
        const entry: any = {
            pendingSaves: new Map([[9, { blobs: { dust: 'RESTORED' }, dustEpoch: 2, shieldedEpoch: 0 }]]),
            dustEpoch: 2,
            lastSavedDustKey: { epoch: 1, key: '100:2:0' }
        };
        workerExports.applySaveAck(entry, 9);
        expect(entry.lastSavedBlobs).toEqual({ dust: 'RESTORED' });
        expect(entry.lastSavedDustKey).toBeUndefined();
    });

    it('tick collects poisoned -> restore pushes clean -> the late tick push carries no dust', async () => {
        vi.useFakeTimers();
        const SESSION = 'session-epochrace-gggggggg';
        const undoAck = autoAckDustSaves();
        try {
            const facade = await initSession(SESSION);
            fakeParentPort.posted.length = 0;

            // The 30s tick starts collecting while the dust serialize hangs:
            // this is the in-flight save of the soon-poisoned state.
            let releaseCollect!: (v: string) => void;
            facade.dust.serializeState.mockImplementationOnce(
                () => new Promise<string>(res => { releaseCollect = res; })
            );
            await vi.advanceTimersByTimeAsync(30_000);

            // Meanwhile a submission arms the clean pre-build snapshot and
            // dies pre-mempool: the restore swaps the dust wallet, bumps the
            // epoch and pushes the snapshot.
            const freshDust = { start: vi.fn(async () => undefined), stop: vi.fn(), serializeState: vi.fn(async () => 'BLOB-DU') };
            dustRestore.mockReturnValueOnce(freshDust as any);
            const restoreSubmit = withSubmit(async () => { throw new Error('1014: Priority is too low'); });
            withSyncedWallet();
            const reply = await rpc('transferToken', {
                sessionId: SESSION,
                receiverAddress: UNSHIELDED_RECEIVER,
                amount: '10'
            });
            restoreSubmit();
            expect(reply.ok).toBe(false);
            const restorePush = stateSaves().at(-1)!;
            expect(restorePush.blobs).toEqual({ dust: 'BLOB-DU' });

            // The stale collect finally returns the poisoned blob: the tick
            // detects the epoch change and pushes WITHOUT the dust part.
            releaseCollect('POISONED');
            await vi.advanceTimersByTimeAsync(0);
            const lateSaves = stateSaves().filter(s => s.seq > restorePush.seq);
            expect(lateSaves.length).toBeGreaterThan(0);
            for (const s of lateSaves) expect(s.blobs.dust).toBeUndefined();
        } finally {
            await rpc('evict', { sessionId: SESSION });
            undoAck();
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });

    it('a dust wallet replaced while the tick reads the wallet state for its log line is not saved from the old collect', async () => {
        vi.useFakeTimers();
        const SESSION = 'session-epochrace-hhhhhhhh';
        try {
            const facade = await initSession(SESSION);
            const entry = workerExports.requireFacade(SESSION);
            fakeParentPort.posted.length = 0;
            // The sync-state line is due on the first tick. Its state read hangs until released.
            let release: (() => void) | undefined;
            const emitting = facade.state;
            facade.state = () => ({
                subscribe(obs: any) {
                    release = () => obs.next({ activeProtocolVersion: 9_000_000, ...facadeState.current });
                    return { unsubscribe() { /* noop */ } };
                }
            });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(release).toBeDefined();
            expect(stateSaves()).toEqual([]);

            // A restore replaces the dust wallet in that window.
            entry.dustEpoch = (entry.dustEpoch ?? 0) + 1;
            facade.state = emitting;
            release!();
            await vi.advanceTimersByTimeAsync(0);
            const saves = stateSaves();
            expect(saves).toHaveLength(1);
            expect(saves[0].blobs).toEqual({ shielded: 'BLOB-SH', unshielded: 'BLOB-UN' });
        } finally {
            await rpc('evict', { sessionId: SESSION });
            vi.useRealTimers();
        }
    });
});

describe('isRejectedBeforePool', () => {
    it.each([
        ['1010: Invalid Transaction', true],
        ['1013: Transaction Already Imported', false],
        ['Error: 1014: Priority is too low', true],
        ['1016 Immediately Dropped', true],
        ['transaction is invalid transaction with bad proof', true],
        ['TxFailedError: on-chain status was not success', false],
        ['ECONNRESET while submitting', false],
        ['some 21014 lookalike', false]
    ])('%s -> %s', (message, expected) => {
        expect(workerExports.isRejectedBeforePool(new Error(message))).toBe(expected);
    });

    it('finds the node reject buried in the SDK error wrappers (FiberFailure > SubmissionError > cause)', () => {
        // Mirrors the SDK's structure: generic outer message, the
        // Substrate code only in the nested cause.
        const rpcErr = new Error('1010: Invalid Transaction: Custom error: 182');
        const submissionErr: any = new Error('Transaction submission error');
        submissionErr._tag = 'SubmissionError';
        submissionErr.cause = rpcErr;
        expect(workerExports.isRejectedBeforePool(submissionErr)).toBe(true);

        const benign: any = new Error('Transaction submission error');
        benign.cause = new Error('socket hang up');
        expect(workerExports.isRejectedBeforePool(benign)).toBe(false);
    });

    it('does not read a stack frame :1010:27 as a reject (a post-broadcast error must not restore dust)', () => {
        const err = new Error('proving pipeline crashed');
        err.stack = 'Error: proving pipeline crashed\n    at prove (C:/app/proof-provider.js:1010:27)\n    at submit (C:/app/wallet.js:1016:3)';
        expect(workerExports.isRejectedBeforePool(err)).toBe(false);

        const nested: any = new Error('outer wrapper');
        nested.cause = err; // nested stacks render as escaped one-line strings
        expect(workerExports.isRejectedBeforePool(nested)).toBe(false);
    });
});

// ---- buildSponsoredWalletProvider: two-phase fee sponsoring ----------------

describe('buildSponsoredWalletProvider', () => {
    const DUST_OK = { spends: [{}], registrations: [], ctime: new Date() };
    const DUST_EMPTY = { spends: [], registrations: [], ctime: new Date() };

    /** The caller facade balances the kinds other than dust, signs and finalizes. The sponsor facade adds the dust and finalizes again.
     *  Each step returns its own marker, so order and facade can be checked. */
    /** A caller entry and a sponsor entry around fake facades, and the fake transactions they pass. */
    function makePair(sponsorFinalDust: any = DUST_OK) {
        const callerFinalized: any = { name: 'caller-finalized', intents: new Map<any, any>([[0, {}]]) };
        const sponsorFinalized: any = { name: 'sponsor-finalized', intents: new Map<any, any>([[0, { dustActions: sponsorFinalDust }]]), identifiers: () => ['0xsponsored'], transactionHash: () => 'ledger-hash' };
        // The handle the caller's finalize returns, which the sponsor balances.
        const callerHandle = handleOf(callerFinalized);

        const callerSigned = { type: 'UNBOUND_TRANSACTION', name: 'caller-signed' };
        const callerFacade = makeFakeFacade();
        callerFacade.balanceUnboundTransaction = vi.fn(async () => CALLER_RECIPE);
        callerFacade.signRecipe = vi.fn(async () => callerSigned);
        callerFacade.finalizeRecipe = vi.fn(async () => callerHandle);
        callerFacade.submitTransaction = vi.fn(async () => { throw new Error('caller must never submit a sponsored tx'); });

        const sponsorFacade = makeFakeFacade();
        sponsorFacade.balanceFinalizedTransaction = vi.fn(async () => SPONSOR_RECIPE);
        sponsorFacade.finalizeRecipe = vi.fn(async () => handleOf(sponsorFinalized));

        const caller: any = {
            facade: callerFacade,
            walletConfiguration: { relayURL: new URL('ws://relay.test'), forks: { v9: 9_000_000n } },
            sdkVersion: 'test',
            zswapKeys: { coinPublicKey: 'caller-cpk', encryptionPublicKey: 'caller-epk' },
            dustKey: { caller: true },
            unshieldedKeystore: { signData: vi.fn(() => 'caller-sig') },
            walletSeeds: { shielded: new Uint8Array(32), unshielded: new Uint8Array(32), dust: new Uint8Array(32) },
            networkId: 'preprod',
            indexerHttpUrl: 'http://indexer.test/api/v4/graphql',
            attestationSecret: new Uint8Array(32)
        };
        const sponsor: any = {
            facade: sponsorFacade,
            walletConfiguration: { relayURL: new URL('ws://relay.test'), forks: { v9: 9_000_000n } },
            sdkVersion: 'test',
            zswapKeys: { coinPublicKey: 'sponsor-cpk', encryptionPublicKey: 'sponsor-epk' },
            dustKey: { sponsor: true },
            unshieldedKeystore: { signData: vi.fn(() => 'sponsor-sig') },
            walletSeeds: { shielded: new Uint8Array(32), unshielded: new Uint8Array(32), dust: new Uint8Array(32) },
            networkId: 'preprod',
            indexerHttpUrl: 'http://indexer.test/api/v4/graphql',
            attestationSecret: new Uint8Array(32)
        };
        return { caller, sponsor, callerFacade, sponsorFacade, callerFinalized, callerHandle, sponsorFinalized, callerSigned };
    }
    const CALLER_RECIPE = { type: 'UNBOUND_TRANSACTION', name: 'caller-recipe' };
    const SPONSOR_RECIPE = { type: 'FINALIZED_TRANSACTION', name: 'sponsor-recipe' };

    it('exposes the CALLER identity (the sponsor only pays, it does not own the tx)', () => {
        const { caller, sponsor } = makePair();
        const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
        expect(provider.getCoinPublicKey()).toBe('caller-cpk');
        expect(provider.getEncryptionPublicKey()).toBe('caller-epk');
    });

    it('balanceTx runs the two-phase choreography with a shared TTL', async () => {
        withSyncedWallet();
        try {
            const { caller, sponsor, callerFacade, sponsorFacade, callerHandle, sponsorFinalized, callerSigned } = makePair();
            const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
            const tx: any = { unbound: true };

            const result = await provider.balanceTx(tx);
            expect(result).toBe(sponsorFinalized);

            // Phase 1: caller balances ONLY shielded/unshielded.
            expect(callerFacade.balanceUnboundTransaction).toHaveBeenCalledWith(
                sealedHandle(tx, 'Unbound'),
                { ttl: expect.any(Date), tokenKindsToBalance: ['shielded', 'unshielded'] }
            );
            expect(callerFacade.signRecipe).toHaveBeenCalledWith(CALLER_RECIPE, expect.any(Function));
            // The signer is async and signs with the caller's key.
            await expect(callerFacade.signRecipe.mock.calls[0][1](new Uint8Array([1]))).resolves.toBe('caller-sig');
            expect(callerFacade.finalizeRecipe).toHaveBeenCalledWith(callerSigned);

            // Phase 2: sponsor balances ONLY dust on the caller-finalized handle.
            expect(sponsorFacade.balanceFinalizedTransaction).toHaveBeenCalledWith(
                callerHandle,
                { ttl: expect.any(Date), tokenKindsToBalance: ['dust'] }
            );

            // Both phases share ONE ttl instance.
            const callerTtl = (callerFacade.balanceUnboundTransaction as any).mock.calls[0][1].ttl;
            const sponsorTtl = (sponsorFacade.balanceFinalizedTransaction as any).mock.calls[0][1].ttl;
            expect(sponsorTtl).toBe(callerTtl);

            // The sponsor never re-signs; only its own dust balancing is proven.
            expect(sponsorFacade.finalizeRecipe).toHaveBeenCalledWith(SPONSOR_RECIPE);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('balanceTx honours an explicit ttl in both phases', async () => {
        withSyncedWallet();
        try {
            const { caller, sponsor, callerFacade, sponsorFacade } = makePair();
            const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
            const ttl = new Date(Date.now() + 5 * 60 * 1000);
            await provider.balanceTx(UNBOUND_TX, ttl);
            expect((callerFacade.balanceUnboundTransaction as any).mock.calls[0][1].ttl).toBe(ttl);
            expect((sponsorFacade.balanceFinalizedTransaction as any).mock.calls[0][1].ttl).toBe(ttl);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('NIGHTGATE_SPONSORED_CALLER_SYNC=skip bypasses the CALLER sync only', async () => {
        withSyncedWallet();
        vi.stubEnv('NIGHTGATE_SPONSORED_CALLER_SYNC', 'skip');
        try {
            const { caller, sponsor, sponsorFacade } = makePair();
            // waitForGenuineSync reads state via facade.state(); spy on both.
            const callerState = vi.fn(caller.facade.state);
            const sponsorState = vi.fn(sponsor.facade.state);
            caller.facade.state = callerState;
            sponsor.facade.state = sponsorState;

            await workerExports.buildSponsoredWalletProvider(caller, sponsor).balanceTx(UNBOUND_TX);
            expect(callerState).not.toHaveBeenCalled();       // caller sync skipped
            expect(sponsorState).toHaveBeenCalled();          // sponsor sync stays mandatory
            expect(sponsorFacade.balanceFinalizedTransaction).toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('balanceTx FAILS FAST when the sponsored tx still has an empty DustActions section, reverting BOTH facades', async () => {
        withSyncedWallet();
        try {
            const { caller, sponsor, callerFacade, sponsorFacade, callerFinalized, sponsorFinalized } = makePair(DUST_EMPTY);
            const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
            await expect(provider.balanceTx(UNBOUND_TX)).rejects.toThrow(/EMPTY DustActions section.*117 NotNormalized/s);
            expect(sponsorFacade.revert).toHaveBeenCalledWith(sealedHandle(sponsorFinalized));
            expect(callerFacade.revert).toHaveBeenCalledWith(sealedHandle(callerFinalized));
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('balanceTx reverts the caller recipe when the caller-side sign/finalize fails and never reaches the sponsor', async () => {
        withSyncedWallet();
        try {
            const { caller, sponsor, callerFacade, sponsorFacade } = makePair();
            callerFacade.finalizeRecipe = vi.fn(async () => { throw new Error('caller prove boom'); });
            const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
            await expect(provider.balanceTx(UNBOUND_TX)).rejects.toThrow('caller prove boom');
            expect(callerFacade.revert).toHaveBeenCalledWith(CALLER_RECIPE);
            expect(sponsorFacade.balanceFinalizedTransaction).not.toHaveBeenCalled();
            expect(sponsorFacade.revert).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('balanceTx reverts the sponsor recipe AND the stranded caller-finalized tx when the sponsor-side finalize fails', async () => {
        withSyncedWallet();
        try {
            const { caller, sponsor, callerFacade, sponsorFacade, callerFinalized } = makePair();
            sponsorFacade.finalizeRecipe = vi.fn(async () => { throw new Error('sponsor prove boom'); });
            const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
            await expect(provider.balanceTx(UNBOUND_TX)).rejects.toThrow('sponsor prove boom');
            expect(sponsorFacade.revert).toHaveBeenCalledWith(SPONSOR_RECIPE);
            expect(callerFacade.revert).toHaveBeenCalledWith(sealedHandle(callerFinalized));
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('submitTx sends through the SPONSOR on a dedicated client and leaves the caller untouched', async () => {
        const { caller, sponsor, callerFacade, sponsorFacade, sponsorFinalized } = makePair();
        const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
        const result = await provider.submitTx(sponsorFinalized);
        expect(result).toBe('0xsponsored');
        expect(lastSubmitArgs()[0]).toBe(sponsorFinalized);
        expect(callerFacade.submitTransaction).not.toHaveBeenCalled();
        expect(sponsorFacade.submitTransaction).not.toHaveBeenCalled();
        expect(callerFacade.revert).not.toHaveBeenCalled();
    });

    it('a send the node refused frees the CALLER-finalized tx from the preceding balanceTx and the sponsor\'s dust spend', async () => {
        withSyncedWallet();
        const restoreSubmit = withSubmit(async () => { throw new Error('1010: Invalid Transaction: Custom error: 139'); });
        try {
            const { caller, sponsor, callerFacade, sponsorFacade, callerFinalized, sponsorFinalized } = makePair();
            const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);

            await provider.balanceTx(UNBOUND_TX);
            await expect(provider.submitTx(sponsorFinalized)).rejects.toThrow('1010');
            expect(callerFacade.revert).toHaveBeenCalledWith(sealedHandle(callerFinalized));
            expect(sponsorFacade.revert).toHaveBeenCalledWith(sealedHandle(sponsorFinalized));
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a send that may still land keeps the coins of both wallets reserved', async () => {
        withSyncedWallet();
        const restoreSubmit = withSubmit(async () => { throw new Error('relay boom'); });
        try {
            const { caller, sponsor, callerFacade, sponsorFacade, sponsorFinalized } = makePair();
            const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);

            await provider.balanceTx(UNBOUND_TX);
            await expect(provider.submitTx(sponsorFinalized)).rejects.toThrow('relay boom');
            expect(callerFacade.revert).not.toHaveBeenCalled();
            expect(sponsorFacade.revert).not.toHaveBeenCalled();
        } finally {
            restoreSubmit(); vi.unstubAllGlobals();
        }
    });

    it('a refused send without a preceding balanceTx falls back to reverting the submitted tx on the caller facade', async () => {
        const { caller, sponsor, callerFacade, sponsorFinalized } = makePair();
        const restoreSubmit = withSubmit(async () => { throw new Error('1010: Invalid Transaction: Custom error: 139'); });
        const provider = workerExports.buildSponsoredWalletProvider(caller, sponsor);
        try {
            await expect(provider.submitTx(sponsorFinalized)).rejects.toThrow('1010');
            expect(callerFacade.revert).toHaveBeenCalledWith(sealedHandle(sponsorFinalized));
        } finally {
            restoreSubmit();
        }
    });
});

describe('sponsored dispatch guards', () => {
    it('submitContractCall rejects when the sponsor facade is not initialised', async () => {
        const reply = await rpc('submitContractCall', {
            sessionId: INIT_ARGS.sessionId,
            sponsorSessionId: 'ghost-sponsor-xxxxxxxxxxxxxx',
            proxyId: 'p1',
            contractName: 'c',
            registration: { artifactPath: 'a', privateStateId: 'ps', zkConfigPath: 'zk' },
            contractAddress: '00'.repeat(32),
            circuit: 'attest',
            args: [],
            indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i', proofServerUrl: 'http://p',
            networkId: 'preprod'
        });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/No facade for sponsorSessionId=ghost-sponsor-xx/);
    });

    it('deregisterDustGeneration rejects when the sponsor facade is not initialised', async () => {
        const reply = await rpc('deregisterDustGeneration', {
            sessionId: INIT_ARGS.sessionId,
            sponsorSessionId: 'ghost-sponsor-xxxxxxxxxxxxxx'
        });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/No facade for sponsorSessionId=ghost-sponsor-xx/);
    });
});

// ---- transferToken (token-type selection + ledger routing) -----------------

describe('transferToken', () => {
    beforeEach(() => withSyncedWallet());
    afterEach(() => vi.unstubAllGlobals());

    it('a wallet behind the tip is refused before a transfer is built', async () => {
        const facade = await initSession('session-transfer-behind-aaa');
        const reply = await callBehindTip('transferToken', { sessionId: 'session-transfer-behind-aaa', receiverAddress: UNSHIELDED_RECEIVER, amount: '1' });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/wallet not synced to tip after 1000ms/);
        expect(facade.transferTransaction).not.toHaveBeenCalled();
    });

    it('defaults to NIGHT and routes an mn_addr_ receiver to the unshielded ledger', async () => {
        const facade = await initSession('session-transfer-night-aaaa');
        const reply = await rpc('transferToken', {
            sessionId: 'session-transfer-night-aaaa',
            receiverAddress: UNSHIELDED_RECEIVER,
            amount: '1234'
        });
        expect(reply.ok).toBe(true);
        expect(reply.result.txId).toBe('tx-hash-fixture');
        expect(reply.result.toLedger).toBe('unshielded');

        const outputs = facade.transferTransaction.mock.calls[0][0];
        expect(outputs[0].type).toBe('unshielded');
        expect(outputs[0].outputs[0].type).toBe('night-raw-type');
        expect(outputs[0].outputs[0].amount).toBe(1234n);
        // Unshielded spends are signature-authorized: signRecipe must run.
        expect(facade.signRecipe).toHaveBeenCalled();
        expect(facade.finalizeRecipe).toHaveBeenCalled();
        expect(lastSubmitArgs()[0]).toMatchObject({ finalized: true });
        expect(facade.transferTransaction.mock.calls[0][1]).toEqual({ ttl: expect.any(Date) });
        // The signer is async, as the final facade takes it.
        await expect(facade.signRecipe.mock.calls[0][1](new Uint8Array([1]))).resolves.toBe('night-signature');
        expect(facade.submitTransaction).not.toHaveBeenCalled();
        expect(facade.revert).not.toHaveBeenCalled();
    });

    it('tokenType overrides the NIGHT raw type', async () => {
        const facade = await initSession('session-transfer-token-bbbb');
        const custom = 'ab'.repeat(32);
        const reply = await rpc('transferToken', {
            sessionId: 'session-transfer-token-bbbb',
            receiverAddress: SHIELDED_RECEIVER,
            amount: '5',
            tokenType: custom
        });
        expect(reply.ok).toBe(true);
        const outputs = facade.transferTransaction.mock.calls[0][0];
        expect(outputs[0].type).toBe('shielded');
        expect(outputs[0].outputs[0].type).toBe(custom);
    });

    it('releases the booked inputs when signing fails', async () => {
        const facade = await initSession('session-transfer-signfail-dd');
        facade.signRecipe = vi.fn(async () => { throw new Error('Signer callback failed'); });
        const reply = await rpc('transferToken', {
            sessionId: 'session-transfer-signfail-dd',
            receiverAddress: UNSHIELDED_RECEIVER,
            amount: '1'
        });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/Signer callback failed/);
        expect(facade.revert).toHaveBeenCalledWith(await facade.transferTransaction.mock.results[0].value);
    });

    it('rejects a receiver with a foreign prefix', async () => {
        await initSession('session-transfer-badaddr-cc');
        const reply = await rpc('transferToken', {
            sessionId: 'session-transfer-badaddr-cc',
            receiverAddress: 'addr_test1qq' + 'x'.repeat(50),
            amount: '1'
        });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/Unsupported receiver address prefix/);
    });
});

// ---- getBalance + estimateTransferFee --------------------------------------

describe('getBalance / estimateTransferFee', () => {
    it('getBalance maps NIGHT balances, dust balance and UTXO counts from the synced state', async () => {
        const facade = await initSession('session-balance-dddddddddd');
        facade.waitForSyncedState.mockResolvedValue({
            shielded: { balances: { 'night-raw-type': 111n, ['aa'.repeat(32)]: 420_000_000n, ['bb'.repeat(32)]: 0n } },
            unshielded: {
                balances: { 'night-raw-type': 222n },
                totalCoins: [
                    { meta: { registeredForDustGeneration: true } },
                    { meta: { registeredForDustGeneration: false } },
                    {}
                ]
            },
            // dust.balance lives on the SYNCED FacadeState, not facade.dust:
            // exactly the wrong-object trap the implementation comment warns
            // about, so the fixture models the correct location.
            dust: {
                balance: vi.fn(() => 333n),
                progress: {},
                totalCoins: [{ generatedNow: 300n }, { generatedNow: 33n }],
                pendingCoins: [{ generatedNow: 44n }, { noGeneratedNowField: true }]
            }
        });
        const reply = await rpc('getBalance', { sessionId: 'session-balance-dddddddddd' });
        expect(reply.ok).toBe(true);
        expect(reply.result).toEqual({
            shieldedNight: '111',
            unshieldedNight: '222',
            // every other shielded token type with a balance, raw type -> atoms
            shieldedTokens: [{ tokenType: 'aa'.repeat(32), amount: '420000000' }],
            dustBalance: '333',
            registeredNightUtxoCount: 1,
            totalNightUtxoCount: 3,
            dustUtxoCount: 2,
            // `totalCoins` counts pending notes as well. Both notes here are committed to a spend, so none is free.
            dustAvailableCount: 0,
            dustPendingCount: 2,
            dustPendingValue: '44',
            dustRestoreCount: 0
        });
    });

    it('getBalance takes the SDK own available-note list over the subtraction', async () => {
        const facade = await initSession('session-avail-ffffffffff');
        facade.waitForSyncedState.mockResolvedValue({
            shielded: { balances: {} },
            unshielded: { balances: {}, totalCoins: [], availableCoins: [] },
            dust: {
                balance: vi.fn(() => 500n),
                progress: {},
                // Deliberately inconsistent with the difference (5 - 2 = 3):
                // the SDK's own list wins, because the arithmetic is a fallback
                // for SDK versions that do not expose one.
                totalCoins: [{}, {}, {}, {}, {}],
                availableCoins: [{}],
                pendingCoins: [{}, {}]
            }
        });
        const reply = await rpc('getBalance', { sessionId: 'session-avail-ffffffffff' });
        expect(reply.ok).toBe(true);
        expect(reply.result).toMatchObject({ dustUtxoCount: 5, dustAvailableCount: 1, dustPendingCount: 2 });
    });

    it('estimateTransferFee prices via calculateTransactionFee and ALWAYS reverts the recipe', async () => {
        const facade = await initSession('session-estimate-eeeeeeee');
        const submitsBefore = submitCount();
        const reply = await rpc('estimateTransferFee', {
            sessionId: 'session-estimate-eeeeeeee',
            receiverAddress: UNSHIELDED_RECEIVER,
            amount: '10'
        });
        expect(reply.ok).toBe(true);
        expect(reply.result).toEqual({ fee: '42', toLedger: 'unshielded' });
        expect(facade.calculateTransactionFee).toHaveBeenCalled();
        expect(facade.revert).toHaveBeenCalledWith(await facade.transferTransaction.mock.results[0].value);
        expect(submitCount()).toBe(submitsBefore);
    });

    it('estimateTransferFee waits for a submit of the same wallet before it reserves anything', async () => {
        const facade = await initSession('session-estimate-locked00');
        let finishSubmit!: () => void;
        const submit = workerExports.withSessionLocks(['session-estimate-locked00'], () => new Promise<void>((r) => { finishSubmit = r; }));
        const submitGate = workerExports.sessionChains.get('session-estimate-locked00');
        const estimate = rpc('estimateTransferFee', { sessionId: 'session-estimate-locked00', receiverAddress: UNSHIELDED_RECEIVER, amount: '10' });
        // The estimate has queued behind the submit once the lock names its gate.
        await vi.waitUntil(() => workerExports.sessionChains.get('session-estimate-locked00') !== submitGate);
        expect(facade.transferTransaction).not.toHaveBeenCalled();
        finishSubmit();
        await submit;
        expect((await estimate).ok).toBe(true);
        expect(facade.transferTransaction).toHaveBeenCalledTimes(1);
    });
});

describe('classified failure payload of a submitting method', () => {
    beforeEach(() => withSyncedWallet());
    afterEach(() => vi.unstubAllGlobals());

    beforeEach(() => { vi.stubEnv('NIGHTGATE_DUST_REGISTER_SETTLE_MS', '0'); });

    it('carries the code, ledger code, retryability and cause chain as data', async () => {
        const facade = await initSession('session-classified-aaaaaaaa');
        facade.waitForSyncedState.mockResolvedValue({ unshielded: { availableCoins: [{ id: 'c1' }], totalCoins: [{ id: 'c1' }] } });
        // SDK shape: generic wrappers on top, the node's line in the innermost cause.
        const node = new Error('1010: Invalid Transaction: Custom error: 196');
        const submission = new Error('Transaction submission failed', { cause: node });
        const fiber = new Error('Transaction submission error', { cause: submission });
        facade.registerNightUtxosForDustGeneration.mockRejectedValueOnce(fiber);
        const reply = await rpc('registerDustGeneration', { sessionId: 'session-classified-aaaaaaaa' });
        expect(reply.ok).toBe(false);
        expect(reply.error).toMatchObject({ code: 'dust-race', ledgerCode: '1010/196' });
        expect(reply.error).not.toHaveProperty('retryable');
        expect(reply.error.causes).toEqual(['Transaction submission failed', '1010: Invalid Transaction: Custom error: 196']);
        expect(reply.error.message).toMatch(/Custom error: 196/);
    });
});

describe('registerDustGeneration / deregisterDustGeneration', () => {
    beforeEach(() => withSyncedWallet());
    afterEach(() => vi.unstubAllGlobals());
    // The post-submit settle observation polls in real time; off by default here, one test turns it on.
    beforeEach(() => { vi.stubEnv('NIGHTGATE_DUST_REGISTER_SETTLE_MS', '0'); });

    it('a wallet behind the tip is refused before a registration or a deregistration is built', async () => {
        const facade = await initSession('session-dustreg-behind-kk');
        facade.waitForSyncedState.mockResolvedValue({
            unshielded: { availableCoins: [{ id: 'c1' }], totalCoins: [{ id: 'c1' }, { id: 'c2', meta: { registeredForDustGeneration: true } }] }
        });
        const register = await callBehindTip('registerDustGeneration', { sessionId: 'session-dustreg-behind-kk' });
        expect(register.ok).toBe(false);
        expect(register.error.message).toMatch(/wallet not synced to tip after 1000ms/);
        expect(facade.registerNightUtxosForDustGeneration).not.toHaveBeenCalled();

        const deregister = await callBehindTip('deregisterDustGeneration', { sessionId: 'session-dustreg-behind-kk' });
        expect(deregister.ok).toBe(false);
        expect(deregister.error.message).toMatch(/wallet not synced to tip after 1000ms/);
        expect(facade.deregisterFromDustGeneration).not.toHaveBeenCalled();
    });

    it('registers exactly the UNREGISTERED subset of available coins', async () => {
        const facade = await initSession('session-dustreg-ffffffff');
        const unreg1 = { id: 'c1', meta: { registeredForDustGeneration: false } };
        const unreg2 = { id: 'c2' };
        const reg = { id: 'c3', meta: { registeredForDustGeneration: true } };
        // SDK shape: the registered coin is not in availableCoins; the total counts it.
        facade.waitForSyncedState.mockResolvedValue({
            unshielded: { availableCoins: [unreg1, unreg2], totalCoins: [reg, unreg1, unreg2] }
        });
        const reply = await rpc('registerDustGeneration', { sessionId: 'session-dustreg-ffffffff' });
        expect(reply.ok).toBe(true);
        expect(reply.result.registeredCount).toBe(2);
        expect(reply.result.totalNightUtxos).toBe(3);
        expect(reply.result.txId).toBe('tx-hash-fixture');
        // outcome fields: applied receiver echoed, before-count from the full coin set, no observation window = not settled, count unknown
        expect(reply.result).toMatchObject({
            changed: true, reason: null, dustReceiverAddress: expect.any(String),
            registeredUtxosBefore: 1, registeredUtxosAfter: null, settled: false, consolidated: null
        });
        const [coins] = facade.registerNightUtxosForDustGeneration.mock.calls[0];
        expect(coins).toEqual([unreg1, unreg2]);
    });

    it('reports the RESULTING registered-UTXO count once the tx applies locally, flagging consolidation', async () => {
        vi.stubEnv('NIGHTGATE_DUST_REGISTER_SETTLE_MS', '5000');
        const facade = await initSession('session-dustreg-settle-hh');
        const inputs = Array.from({ length: 9 }, (_, i) => ({ id: `n${i}` }));
        facade.waitForSyncedState.mockResolvedValue({
            unshielded: { availableCoins: inputs, totalCoins: inputs }
        });
        // Nine inputs, two registered UTXOs after consolidation.
        withSyncedWallet({
            unshielded: { totalCoins: [{ meta: { registeredForDustGeneration: true } }, { meta: { registeredForDustGeneration: true } }] }
        });
        const reply = await rpc('registerDustGeneration', { sessionId: 'session-dustreg-settle-hh' });
        expect(reply.ok).toBe(true);
        expect(reply.result).toMatchObject({
            changed: true, registeredCount: 9, registeredUtxosBefore: 0, registeredUtxosAfter: 2,
            settled: true, consolidated: true
        });
        expect(reply.result.message).toMatch(/consolidated/i);
    });

    // SDK shape: `availableCoins` excludes registered UTXOs; a fully registered wallet has
    // an empty available set and its coins in totalCoins. The reason comes from the full set.
    it('returns a no-op result when every coin is already registered (empty availableCoins, registered totalCoins)', async () => {
        const facade = await initSession('session-dustreg-noop-gggg');
        facade.waitForSyncedState.mockResolvedValue({
            unshielded: { availableCoins: [], totalCoins: [{ meta: { registeredForDustGeneration: true } }] }
        });
        const reply = await rpc('registerDustGeneration', { sessionId: 'session-dustreg-noop-gggg' });
        expect(reply.ok).toBe(true);
        expect(reply.result).toMatchObject({
            txId: null, registeredCount: 0, totalNightUtxos: 1,
            changed: false, reason: 'already-registered', dustReceiverAddress: null, settled: true
        });
        expect(facade.registerNightUtxosForDustGeneration).not.toHaveBeenCalled();
    });

    // Registration binds the address: a different receiver on a registered wallet changes nothing and is not echoed.
    it('a different receiver on an already-registered wallet: changed=false, receiver NOT echoed, deregister hint', async () => {
        const facade = await initSession('session-dustreg-recv-iiii');
        facade.waitForSyncedState.mockResolvedValue({
            unshielded: { availableCoins: [], totalCoins: [{ meta: { registeredForDustGeneration: true } }] }
        });
        const reply = await rpc('registerDustGeneration', {
            sessionId: 'session-dustreg-recv-iiii', dustReceiverAddress: 'mn_dust_other_receiver'
        });
        expect(reply.ok).toBe(true);
        expect(reply.result).toMatchObject({ changed: false, reason: 'already-registered', dustReceiverAddress: null });
        expect(reply.result.requestedReceiver).toEqual(expect.any(String));
        expect(reply.result.message).toMatch(/NOT applied/);
        expect(reply.result.message).toMatch(/deregisterFromDustGeneration/);
        expect(facade.registerNightUtxosForDustGeneration).not.toHaveBeenCalled();
    });

    it('no unshielded NIGHT at all: reason no-night-utxos', async () => {
        const facade = await initSession('session-dustreg-empty-jjjj');
        facade.waitForSyncedState.mockResolvedValue({ unshielded: { availableCoins: [], totalCoins: [] } });
        const reply = await rpc('registerDustGeneration', { sessionId: 'session-dustreg-empty-jjjj' });
        expect(reply.ok).toBe(true);
        expect(reply.result).toMatchObject({ changed: false, reason: 'no-night-utxos', registeredCount: 0, totalNightUtxos: 0 });
        expect(reply.result.message).not.toMatch(/already/);
    });

    it('deregister no-ops when totalCoins holds nothing registered', async () => {
        const facade = await initSession('session-dustdereg-noop-ii');
        facade.waitForSyncedState.mockResolvedValue({
            unshielded: { totalCoins: [{ meta: { registeredForDustGeneration: false } }] }
        });
        const reply = await rpc('deregisterDustGeneration', { sessionId: 'session-dustdereg-noop-ii' });
        expect(reply.ok).toBe(true);
        expect(reply.result).toMatchObject({ txId: null, deregisteredCount: 0, totalNightUtxos: 1 });
        expect(facade.deregisterFromDustGeneration).not.toHaveBeenCalled();
    });

    it('deregisters the REGISTERED subset of totalCoins and balances the fee-less recipe with dust', async () => {
        const facade = await initSession('session-dustdereg-hhhhhh');
        const reg1 = { id: 'r1', meta: { registeredForDustGeneration: true } };
        const unreg = { id: 'r2', meta: { registeredForDustGeneration: false } };
        facade.waitForSyncedState.mockResolvedValue({
            unshielded: { totalCoins: [reg1, unreg] }
        });
        const reply = await rpc('deregisterDustGeneration', { sessionId: 'session-dustdereg-hhhhhh' });
        expect(reply.ok).toBe(true);
        expect(reply.result).toMatchObject({ deregisteredCount: 1, totalNightUtxos: 2, txId: 'tx-hash-fixture' });
        const [coins] = facade.deregisterFromDustGeneration.mock.calls[0];
        expect(coins).toEqual([reg1]);
        // The recipe is fee-less by design; the caller must balance ['dust']
        // (otherwise node error 138) and must NOT re-sign (error 192).
        const recipe = await facade.deregisterFromDustGeneration.mock.results[0].value;
        const [balancedTx, balanceOpts] = facade.balanceUnprovenTransaction.mock.calls[0];
        expect(balancedTx).toBe(recipe.transaction);
        expect(balanceOpts.tokenKindsToBalance).toEqual(['dust']);
        expect(facade.signRecipe).not.toHaveBeenCalled();
    });

    describe('a sponsored deregistration whose send fails', () => {
        const CALLER = 'session-dustdereg-caller-kk';
        const SPONSOR = 'session-dustdereg-sponsor-k';
        let undoAck: () => void;
        beforeEach(() => { undoAck = autoAckDustSaves(); });
        afterEach(async () => {
            undoAck();
            submitIntentHook = undefined;
            await rpc('evict', { sessionId: CALLER });
            await rpc('evict', { sessionId: SPONSOR });
        });

        /** The caller holds one registered UTXO, the sponsor pays the fee. Returns the reply and both wallets. */
        async function deregisterSponsored() {
            const caller = await initSession(CALLER);
            const sponsor = await initSession(SPONSOR);
            caller.waitForSyncedState.mockResolvedValue({ unshielded: { totalCoins: [{ id: 'r1', meta: { registeredForDustGeneration: true } }] } });
            const reply = await rpc('deregisterDustGeneration', { sessionId: CALLER, sponsorSessionId: SPONSOR });
            const recipe = await caller.deregisterFromDustGeneration.mock.results[0].value;
            return { reply, caller, sponsor, recipe };
        }

        it("frees the caller's NIGHT at once when the node refused the transaction", async () => {
            const restoreSubmit = withSubmit(async () => { throw new Error('1010: Invalid Transaction: Custom error: 139'); });
            try {
                const { reply, caller, sponsor, recipe } = await deregisterSponsored();
                expect(reply.ok).toBe(false);
                expect(reply.error.message).toMatch(/1010/);
                expect(caller.revert).toHaveBeenCalledWith(recipe);
                expect(sponsor.revert).toHaveBeenCalled();
            } finally {
                restoreSubmit();
            }
        });

        it("frees the caller's NIGHT at once when the transaction was never sent", async () => {
            submitIntentHook = async () => { throw new Error('job row not written'); };
            const submitsBefore = submitCount();
            const { reply, caller, recipe } = await deregisterSponsored();
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/submit-intent rejected/);
            expect(submitCount()).toBe(submitsBefore);
            expect(caller.revert).toHaveBeenCalledWith(recipe);
        });

        it("keeps the caller's NIGHT reserved when the transaction may still land", async () => {
            const restoreSubmit = withSubmit(async () => { throw new Error('relay boom'); });
            try {
                const { reply, caller, sponsor } = await deregisterSponsored();
                expect(reply.ok).toBe(false);
                expect(caller.revert).not.toHaveBeenCalled();
                expect(sponsor.revert).not.toHaveBeenCalled();
            } finally {
                restoreSubmit();
            }
        });
    });
});

// ---- submitContractCall: first-contact private-state seeding guard ----------

describe('submitContractCall private-state seeding', () => {
    const REGISTRATION = FAKE_REGISTRATION;

    function callArgs(sessionId: string) {
        return {
            sessionId,
            proxyId: 'proxy-seed-test',
            contractName: 'fake-artifact',
            registration: REGISTRATION,
            contractAddress: 'ab'.repeat(32),
            circuit: 'increment',
            args: [],
            indexerHttpUrl: 'http://indexer.seed-test/api/v4/graphql',
            indexerWsUrl: 'ws://indexer.seed-test/api/v4/graphql/ws',
            proofServerUrl: 'http://proof.seed-test:6300',
            networkId: 'preprod'
        };
    }

    let privateStates: Record<string, unknown>;
    beforeEach(() => {
        privateStates = {};
        fakeParentPort.answerPrivateState = answerFromStore(privateStates);
        findDeployedContract.mockReset();
        findDeployedContract.mockResolvedValue({
            callTx: { increment: vi.fn(async () => ({ public: { txId: 'id-cc-fixture', txHash: 'tx-cc-fixture', status: 'SUCCESS' } })) }
        });
    });

    it('seeds initialPrivateState ONLY when this wallet has no stored state', async () => {
        await initSession('session-seed-fresh-jjjjjj');
        const reply = await rpc('submitContractCall', {
            ...callArgs('session-seed-fresh-jjjjjj'),
            initialPrivateState: { seeded: true }
        });
        expect(reply.ok).toBe(true);
        expect(reply.result).toEqual({ txId: 'id-cc-fixture', txHash: 'tx-cc-fixture', onChainStatus: 'SUCCESS', blockHeight: null });

        const opts = findDeployedContract.mock.calls[0][1];
        expect(opts.initialPrivateState).toEqual({ seeded: true });

        // The probe reads the state of THIS contract: every call names the address.
        expect(fakeParentPort.posted.find(m => m.kind === 'private-state-rpc' && m.method === 'get')?.args).toEqual(['ab'.repeat(32), 'fakePrivateState']);
    });

    it('NEVER passes initialPrivateState when state already exists (it would overwrite it)', async () => {
        privateStates['fakePrivateState'] = { existing: 'state' };
        await initSession('session-seed-existing-kkkk');
        const reply = await rpc('submitContractCall', {
            ...callArgs('session-seed-existing-kkkk'),
            initialPrivateState: { seeded: true }
        });
        expect(reply.ok).toBe(true);
        const opts = findDeployedContract.mock.calls[0][1];
        expect('initialPrivateState' in opts).toBe(false);
    });

    it('fails cleanly when the circuit does not exist on the deployed contract', async () => {
        await initSession('session-seed-nocircuit-ll');
        findDeployedContract.mockResolvedValue({ callTx: {} });
        const reply = await rpc('submitContractCall', callArgs('session-seed-nocircuit-ll'));
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/Circuit 'increment' not found/);
    });

    it('names the way out when the keys of a contract from before ledger 9 do not match', async () => {
        await initSession('session-prefork-mismatch');
        const original = new ContractTypeError('verifier keys mismatched');
        findDeployedContract.mockRejectedValue(original);
        publicDataMethods.watchForDeployTxData.mockResolvedValueOnce({ era: 'v8' } as never);
        const reply = await rpc('submitContractCall', { ...callArgs('session-prefork-mismatch'), contractAddress: 'c1'.repeat(32) });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/deployed before ledger 9/);
        expect(reply.error.message).toMatch(/@odatano\/nightgate-tx/);
        expect(reply.error.message).toMatch(/sponsorUnbound/);
    });

    it('keeps the error of a key mismatch on a contract from after ledger 9', async () => {
        await initSession('session-postfork-mismatch');
        findDeployedContract.mockRejectedValue(new ContractTypeError('verifier keys mismatched'));
        publicDataMethods.watchForDeployTxData.mockResolvedValueOnce({ era: 'v9' } as never);
        const reply = await rpc('submitContractCall', { ...callArgs('session-postfork-mismatch'), contractAddress: 'c2'.repeat(32) });
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/verifier keys mismatched/);
        expect(reply.error.message).not.toMatch(/ledger 9/);
    });

    function timingLogs(): string[] {
        return fakeParentPort.posted
            .filter(m => m.kind === 'log' && /submitContractCall timing:/.test(m.message))
            .map(m => m.message);
    }

    it('logs a phase-timing breakdown incl. circuitToProve/prove when the call proves', async () => {
        await initSession('session-timing-mmmmmm');
        // The circuit call routes a proof request through the (wrapped)
        // proofProvider handed to findDeployedContract, like the real SDK.
        findDeployedContract.mockImplementation(async (providers: any) => ({
            callTx: {
                increment: vi.fn(async () => {
                    await providers.proofProvider.proveTx({ unproven: true });
                    return { public: { txHash: 'tx-timing', status: 'SUCCESS' } };
                })
            }
        }));
        fakeParentPort.posted.length = 0;
        proveTxMock.mockClear();
        const reply = await rpc('submitContractCall', callArgs('session-timing-mmmmmm'));
        expect(reply.ok).toBe(true);
        expect(proveTxMock).toHaveBeenCalledWith({ unproven: true });

        const lines = timingLogs();
        expect(lines.length).toBe(1);
        for (const phase of ['init', 'compile', 'providers', 'stateProbe', 'findContract',
            'circuitToProve', 'prove', 'callTotal', 'total']) {
            expect(lines[0]).toMatch(new RegExp(`${phase}=\\d+ms`));
        }
        expect(lines[0]).toContain('fake-artifact.increment');
    });

    it('logs the partial phase breakdown when a phase throws', async () => {
        await initSession('session-timing-fail-nnnn');
        findDeployedContract.mockRejectedValue(new Error('indexer unreachable'));
        fakeParentPort.posted.length = 0;
        const reply = await rpc('submitContractCall', callArgs('session-timing-fail-nnnn'));
        expect(reply.ok).toBe(false);

        const lines = timingLogs();
        expect(lines.length).toBe(1);
        // Phases up to the probe completed; the failed find and the call
        // never produced entries.
        expect(lines[0]).toMatch(/stateProbe=\d+ms/);
        expect(lines[0]).not.toMatch(/findContract=/);
        expect(lines[0]).not.toMatch(/callTotal=/);
    });
});

// ---- deployContract and submitContractCallBatch ------------------------------

const CONTRACT_ENDPOINTS = {
    proxyId: 'proxy-contract-test', contractName: 'fake-artifact', registration: FAKE_REGISTRATION,
    indexerHttpUrl: 'http://indexer.contract-test/api/v4/graphql', indexerWsUrl: 'ws://indexer.contract-test/api/v4/graphql/ws',
    proofServerUrl: 'http://proof.contract-test:6300', networkId: 'preprod'
};

describe('deployContract', () => {
    const deployArgs = (sessionId: string, extra: Record<string, unknown> = {}) => ({ ...CONTRACT_ENDPOINTS, sessionId, initialPrivateState: { counter: 0 }, ...extra });
    beforeEach(() => { deployContractSdk.mockReset(); findDeployedContract.mockReset(); });

    it('deploys with the wallet of the session and returns what the SDK reports about the landed transaction', async () => {
        await initSession('session-deploy-aaaaaaaa');
        deployContractSdk.mockResolvedValue({ deployTxData: { public: { txId: 'id-deploy', txHash: 'tx-deploy', contractAddress: 'c0'.repeat(32), status: 'SucceedEntirely' } } });
        const reply = await rpc('deployContract', deployArgs('session-deploy-aaaaaaaa'));
        expect(reply).toEqual({ ok: true, result: { txId: 'id-deploy', txHash: 'tx-deploy', contractAddress: 'c0'.repeat(32), onChainStatus: 'SucceedEntirely' } });

        const [providers, options] = deployContractSdk.mock.calls[0];
        // A contract without constructor arguments gets an empty list, never `undefined`.
        expect(options).toMatchObject({ privateStateId: 'fakePrivateState', initialPrivateState: { counter: 0 }, args: [] });
        expect(options.compiledContract).toBeDefined();
        expect(providers.config).toEqual({ networkId: 'preprod', ttlSeconds: 3600 });
        expect(providers.walletProvider).toBeDefined();
        expect(providers.midnightProvider).toBeDefined();
        // A deploy has no contract to find.
        expect(findDeployedContract).not.toHaveBeenCalled();
        const logs = fakeParentPort.posted.filter(m => m.kind === 'log').map(m => m.message);
        expect(logs).toContain('deployContract: starting fake-artifact sess=session-deploy-a');
        expect(logs).toContain(`deployContract: done addr=${'c0'.repeat(8)} status=SucceedEntirely`);
    });

    it('answers empty fields when the SDK reports nothing about the transaction', async () => {
        await initSession('session-deploy-bbbbbbbb');
        deployContractSdk.mockResolvedValue({});
        const reply = await rpc('deployContract', deployArgs('session-deploy-bbbbbbbb'));
        expect(reply).toEqual({ ok: true, result: { txId: '', txHash: '', contractAddress: '', onChainStatus: '' } });
    });

    it('refuses a sponsor without a wallet in this worker, and passes on a failed deploy', async () => {
        await initSession('session-deploy-cccccccc');
        const ghost = await rpc('deployContract', deployArgs('session-deploy-cccccccc', { sponsorSessionId: 'ghost-sponsor-xxxxxxxxxxxxxx' }));
        expect(ghost.ok).toBe(false);
        expect(ghost.error.message).toMatch(/No facade for sponsorSessionId=ghost-sponsor-xx/);
        expect(deployContractSdk).not.toHaveBeenCalled();

        deployContractSdk.mockRejectedValue(new Error('constructor argument 0 is not Bytes<32>'));
        const failed = await rpc('deployContract', deployArgs('session-deploy-cccccccc'));
        expect(failed.ok).toBe(false);
        expect(failed.error.message).toMatch(/constructor argument 0 is not Bytes<32>/);
    });
});

describe('submitContractCallBatch', () => {
    const CALLS = [{ circuit: 'attest', args: [1] }, { circuit: 'bindDocument', args: [] }];
    const LANDED = { txId: 'id-batch', txHash: 'tx-batch', onChainStatus: 'SucceedEntirely', blockHeight: 42, circuits: ['attest', 'bindDocument'] };
    const batchArgs = (sessionId: string, extra: Record<string, unknown> = {}) => ({ ...CONTRACT_ENDPOINTS, sessionId, contractAddress: 'ab'.repeat(32), calls: CALLS, ...extra });
    const batchLogs = () => fakeParentPort.posted.filter(m => m.kind === 'log' && /^submitContractCallBatch: /.test(m.message)).map(m => m.message);

    beforeEach(() => {
        fakeParentPort.answerPrivateState = answerFromStore({ fakePrivateState: { existing: 'state' } });
        findDeployedContract.mockReset();
        findDeployedContract.mockResolvedValue({ callTx: { attest: vi.fn(), bindDocument: vi.fn() } });
        runBatchInScopeMock.mockReset();
        runBatchInScopeMock.mockResolvedValue(LANDED);
    });

    it('refuses an empty list of calls, and a proof for the batch next to a proof of one call', async () => {
        await initSession('session-batch-aaaaaaaaa');
        const empty = await rpc('submitContractCallBatch', batchArgs('session-batch-aaaaaaaaa', { calls: [] }));
        expect(empty.error.message).toMatch(/calls must be a non-empty array/);
        const proof = { siblings: [], dirs: [] };
        const both = await rpc('submitContractCallBatch', batchArgs('session-batch-aaaaaaaaa', { merkleProof: proof, calls: [{ circuit: 'attest', args: [], merkleProof: proof }] }));
        expect(both.error.message).toMatch(/mutually exclusive/);
        expect(runBatchInScopeMock).not.toHaveBeenCalled();
    });

    it('hands the calls in order to one scope on the found contract and returns the landed transaction', async () => {
        await initSession('session-batch-bbbbbbbbb');
        const reply = await rpc('submitContractCallBatch', batchArgs('session-batch-bbbbbbbbb', { independentCalls: true, orderedPrefix: 1 }));
        expect(reply).toEqual({ ok: true, result: LANDED });

        const [, providers, found, calls, address, order] = runBatchInScopeMock.mock.calls[0];
        expect(calls).toEqual(CALLS);
        expect(address).toBe('ab'.repeat(32));
        expect(order).toEqual({ independentCalls: true, orderedPrefix: 1, report: expect.any(Function) });
        expect(Object.keys(found.callTx)).toEqual(['attest', 'bindDocument']);
        expect(providers.config).toEqual({ networkId: 'preprod', ttlSeconds: 3600 });
        // The wallet has private state for the contract, so nothing is seeded over it.
        expect('initialPrivateState' in findDeployedContract.mock.calls[0][1]).toBe(false);
        expect(batchLogs()).toEqual([
            `submitContractCallBatch: fake-artifact.[attest+bindDocument]@${'ab'.repeat(6)}`,
            'submitContractCallBatch: done txHash=tx-batch status=SucceedEntirely calls=2'
        ]);
    });

    it('with a proof per call, every call gets a step that sets the shared proof before it runs', async () => {
        await initSession('session-batch-ccccccccc');
        const proof = { fieldSalt: 'a'.repeat(64), siblings: [], dirs: [] };
        const calls = [{ circuit: 'attest', args: [] }, { circuit: 'bindDocument', args: [], merkleProof: proof }];
        const reply = await rpc('submitContractCallBatch', batchArgs('session-batch-ccccccccc', { calls }));
        expect(reply.ok).toBe(true);
        const scopeCalls: Array<{ circuit: string; args: unknown[]; before?: () => void; merkleProof?: unknown }> = runBatchInScopeMock.mock.calls[0][3];
        expect(scopeCalls.map(c => [c.circuit, typeof c.before, 'merkleProof' in c])).toEqual([['attest', 'function', false], ['bindDocument', 'function', false]]);
        for (const c of scopeCalls) expect(() => c.before!()).not.toThrow();
    });

    it('logs the segment order and a gas check that did not run, as the scope reports them', async () => {
        await initSession('session-batch-ddddddddd');
        runBatchInScopeMock.mockImplementation(async (...scope: any[]) => {
            const { report } = scope[5];
            report({ step: 'ordered', stageGrouped: true, before: '[7,3]', after: '[1,2]' });
            report({ step: 'ordered', stageGrouped: false, before: '[7,3]', after: '[1,2]' });
            report({ step: 'gas-check', outcome: 'skipped', detail: 'no ledger parameters' });
            report({ step: 'gas-check', outcome: 'other-failure', detail: 'state read failed' });
            return LANDED;
        });
        await rpc('submitContractCallBatch', batchArgs('session-batch-ddddddddd'));
        expect(batchLogs().slice(1, 5)).toEqual([
            'submitContractCallBatch: segments (stage-grouped) [7,3] -> [1,2]',
            'submitContractCallBatch: segments [7,3] -> [1,2]',
            'submitContractCallBatch: gas check skipped for [attest+bindDocument]: no ledger parameters',
            'submitContractCallBatch: gas check saw another failure and went on for [attest+bindDocument]: state read failed'
        ]);
    });

    it('a failed scope is the reply, and the timing line is still written', async () => {
        await initSession('session-batch-eeeeeeeee');
        runBatchInScopeMock.mockRejectedValue(new Error("Circuit 'bindDocument' not found on contract"));
        const reply = await rpc('submitContractCallBatch', batchArgs('session-batch-eeeeeeeee'));
        expect(reply.ok).toBe(false);
        expect(reply.error.message).toMatch(/Circuit 'bindDocument' not found/);
        const timing = fakeParentPort.posted.filter(m => m.kind === 'log' && m.level === 'debug' && /submitContractCallBatch timing:/.test(m.message));
        expect(timing).toHaveLength(1);
    });
});

// ---- submitContractCall: findDeployedContract query caching ------------------

describe('withFindContractQueryCache', () => {
    const REGISTRATION = FAKE_REGISTRATION;

    function callArgs(sessionId: string, contractAddress: string) {
        return {
            sessionId,
            proxyId: 'proxy-cache-test',
            contractName: 'fake-artifact',
            registration: REGISTRATION,
            contractAddress,
            circuit: 'increment',
            args: [],
            indexerHttpUrl: 'http://indexer.seed-test/api/v4/graphql',
            indexerWsUrl: 'ws://indexer.seed-test/api/v4/graphql/ws',
            proofServerUrl: 'http://proof.seed-test:6300',
            networkId: 'preprod'
        };
    }

    beforeEach(() => {
        fakeParentPort.answerPrivateState = answerFromStore({ fakePrivateState: { existing: true } });
        for (const fn of Object.values(publicDataMethods)) fn.mockClear();
        findDeployedContract.mockReset();
        // Exercise the wrapped provider the way the real SDK does: the find
        // performs the three per-address queries, the circuit call reads the
        // fresh state through queryZSwapAndContractState.
        findDeployedContract.mockImplementation(async (providers: any, opts: any) => {
            await providers.publicDataProvider.watchForDeployTxData(opts.contractAddress);
            await providers.publicDataProvider.queryDeployContractState(opts.contractAddress);
            await providers.publicDataProvider.queryContractState(opts.contractAddress);
            return {
                callTx: {
                    increment: vi.fn(async () => {
                        await providers.publicDataProvider.queryZSwapAndContractState(opts.contractAddress);
                        return { public: { txHash: 'tx-cache-fixture', status: 'SUCCESS' } };
                    })
                }
            };
        });
    });

    it('serves the immutable deploy queries from cache; current-state queries stay fresh', async () => {
        const addr = 'ca'.repeat(32);
        await initSession('session-qcache-hit-aaaa');
        expect((await rpc('submitContractCall', callArgs('session-qcache-hit-aaaa', addr))).ok).toBe(true);
        expect((await rpc('submitContractCall', callArgs('session-qcache-hit-aaaa', addr))).ok).toBe(true);

        expect(publicDataMethods.watchForDeployTxData).toHaveBeenCalledTimes(1);
        expect(publicDataMethods.queryDeployContractState).toHaveBeenCalledTimes(1);
        // The verifier-key check must see maintenance transactions from other
        // clients, and transcripts build against current state: NEVER cached.
        expect(publicDataMethods.queryContractState).toHaveBeenCalledTimes(2);
        expect(publicDataMethods.queryZSwapAndContractState).toHaveBeenCalledTimes(2);
    });

});

// Only the dust build of the unbound sponsor path takes the session lock. Proving and submit overlap across jobs, which is safe
// because it books no spend in the sponsor's dust wallet, takes no wedge snapshot and submits on a node client of its own.
// Checked: overlap, distinct backings, no snapshot, one client per concurrent submit.
describe('sponsorUnboundTx concurrency contract', () => {
    const SESSION = 'session-sponsor-unbound-aaaaaa';
    const VAULT = 'aa'.repeat(32);
    const args = sponsorArgs(SESSION);

    function callerTx() {
        return {
            intents: new Map([[0, { actions: [{ address: VAULT, entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
            feesWithMargin: () => 1_000n
        };
    }

    it('two concurrent sponsorings overlap in proving, land on distinct backings and never arm the dust snapshot', async () => {
        const facade = await initSession(SESSION);
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            const notes = [
                { token: { backingNight: 'backing-A' }, generatedNow: 10n ** 9n },
                { token: { backingNight: 'backing-B' }, generatedNow: 10n ** 9n }
            ];
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => notes));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => callerTx());
            spendCoins.mockClear();

            // Every prove blocks until released, so we can observe whether the
            // second job reaches proving while the first is still proving.
            const releases: Array<() => void> = [];
            const proveCalls: any[] = [];
            facade.provingService.prove = vi.fn(async (unproven: any) => {
                proveCalls.push(unproven);
                await new Promise<void>((r) => releases.push(r));
                return v9Tx({ merge: (caller: any) => ({ bind: () => ({ bound: true, caller, identifiers: () => ['tx-id-fixture'], transactionHash: () => 'ledger-hash' }) }) });
            });
            // Both submits must be in flight AT ONCE to prove they got distinct
            // clients: hold each submit until both were issued.
            const submitReleases: Array<() => void> = [];
            const clientsBefore = submitServices.length;
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = {
                    submitTransaction: vi.fn(async (_tx: any, status: string) => {
                        expect(status).toBe(workerExports.submitWaitStage());
                        await new Promise<void>((r) => submitReleases.push(r));
                    }),
                    close: vi.fn(async () => undefined)
                };
                submitServices.push(svc);
                return svc;
            });

            const p1 = rpc('sponsorUnboundTx', args);
            const p2 = rpc('sponsorUnboundTx', args);
            // Cold-cache runs may need one 3s sync re-poll before job 2 latches.
            await vi.waitFor(() => expect(proveCalls).toHaveLength(2), { timeout: 15_000 });
            // Job 2 is proving while job 1 has not submitted: no whole-call lock.
            expect(facade.submitTransaction).not.toHaveBeenCalled();
            expect(spendCoins).toHaveBeenCalledTimes(2);

            submitIntents.length = 0;
            releases.forEach((r) => r());
            await vi.waitFor(() => expect(submitReleases).toHaveLength(2), { timeout: 15_000 });
            // Both txs announced their identifier BEFORE the broadcast (external-effect boundary).
            expect(submitIntents).toEqual(['tx-id-fixture', 'tx-id-fixture']);
            // Two concurrent submits -> two DEDICATED clients, never the facade's.
            expect(submitServices.length - clientsBefore).toBe(2);
            expect(facade.submitTransaction).not.toHaveBeenCalled();
            submitReleases.forEach((r) => r());
            const [r1, r2] = await Promise.all([p1, p2]);
            expect(r1.ok).toBe(true);
            expect(r2.ok).toBe(true);
            expect(r1.result.txId).toBe('tx-id-fixture');
            expect(r1.result.txHash).toBe('ledger-hash');
            expect(new Set([r1.result.note, r2.result.note])).toEqual(new Set(['backing-A', 'backing-B']));
            // The path never books a spend in facade.dust, so it never arms the
            // whole-wallet wedge snapshot (a restore would swap facade.dust under
            // the other in-flight job).
            expect(facade.dust.serializeState).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
            await rpc('evict', { sessionId: SESSION });
        }
    });

    it('a pre-mempool reject on the unbound path is rethrown WITHOUT a dust restore (nothing was booked)', async () => {
        const facade = await initSession('session-sponsor-unbound-bbbbbb');
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-A' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => callerTx());
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-id-fixture'], transactionHash: () => 'ledger-hash' }) }) }));
            // The client pool is worker-wide (slots from the previous test are
            // reused, that is the point of the pool): make every existing AND
            // any new client reject this one submit.
            const reject170 = async () => { throw new Error('1010: Invalid Transaction: Custom error: 170'); };
            for (const svc of submitServices) svc.submitTransaction.mockImplementationOnce(reject170);
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(reject170), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });
            const restoresBefore = dustRestore.mock.calls.length;

            const reply = await rpc('sponsorUnboundTx', { ...args, sponsorSessionId: 'session-sponsor-unbound-bbbbbb' });
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/Custom error: 170/);
            expect(dustRestore.mock.calls.length).toBe(restoresBefore);
            expect(facade.dust.serializeState).not.toHaveBeenCalled();
            expect(stateSaves()).toEqual([]);
        } finally {
            vi.unstubAllGlobals();
            // Only one slot consumed its once-reject; drop the rest so later
            // tests reuse clean pool slots.
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: 'session-sponsor-unbound-bbbbbb' });
        }
    });

    it('a price read older than a block is read again once the backing is held, so the dust spend uses the newer tip', async () => {
        const session = 'session-sponsor-unbound-pppppp';
        const facade = await initSession(session);
        const older = Date.now() - 4000;
        const newer = older + 3000;
        let tipAt = older;
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true, status: 200,
            json: async () => ({ data: { block: { height: '500', timestamp: tipAt } } })
        })));
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-A' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            // The caller's fee is priced once per read of the tip. After the first read the chain moves on.
            const priced = vi.fn(() => { tipAt = newer; return 1_000n; });
            mockUnboundCaller(() => ({ ...callerTx(), feesWithMargin: priced }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-id-fixture'], transactionHash: () => 'ledger-hash' }) }) }));
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });

            // The backing is free at once: the first read is still good.
            spendCoins.mockClear();
            const quick = await rpc('sponsorUnboundTx', { ...args, sponsorSessionId: session });
            expect(quick.error?.message).toBeUndefined();
            expect(priced).toHaveBeenCalledTimes(1);
            expect((spendCoins.mock.calls.at(-1) as unknown[])[3]).toEqual(new Date(older));

            // The same call with a read that counts as old when the backing is held.
            tipAt = older;
            priced.mockClear();
            spendCoins.mockClear();
            workerExports.__tipPriceForTests.setMaxAgeMs(-1);
            const late = await rpc('sponsorUnboundTx', { ...args, sponsorSessionId: session });
            expect(late.error?.message).toBeUndefined();
            expect(priced).toHaveBeenCalledTimes(2);
            expect((spendCoins.mock.calls.at(-1) as unknown[])[3]).toEqual(new Date(newer));
        } finally {
            workerExports.__tipPriceForTests.setMaxAgeMs(6_000);
            vi.unstubAllGlobals();
            await rpc('evict', { sessionId: session });
        }
    });

    it('a transaction the node would refuse for its cost is refused before the dust spend is proven, and its backing is free again', async () => {
        const session = 'session-sponsor-unbound-cccccc';
        const facade = await initSession(session);
        stubIndexerTip();
        const fromParts = ledgerTx.fromParts.getMockImplementation();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-A' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            const merged: unknown[] = [];
            const fees = vi.fn((): bigint => { throw new Error('exceeded the maximum time to dismiss for transaction size; this transaction would take 17.504ms to dismiss, but given its size of 6382 bytes, it may take at most 15.000ms'); });
            mockUnboundCaller(() => ({ ...callerTx(), bind: () => ({ boundCaller: true }) }));
            ledgerTx.fromParts.mockImplementation(() => ({
                addIntent: (segment: any, intent: any) => ({ dustUnproven: true, segment, intent, mockProve: () => ({ merge: (other: unknown) => { merged.push(other); return { fees }; } }) })
            }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-id-fixture'], transactionHash: () => 'ledger-hash' }) }) }));

            const refused = await rpc('sponsorUnboundTx', { ...args, sponsorSessionId: session });
            expect(refused.ok).toBe(false);
            expect(refused.error.message).toMatch(/refusing to sponsor: the node would refuse this transaction for its cost: exceeded the maximum time to dismiss.*17\.504ms/);
            // the mock-proven dust spend is merged with the caller's bound form, and nothing is proven for it
            expect(merged).toEqual([{ boundCaller: true }]);
            expect(fees).toHaveBeenCalledWith(expect.anything(), true);
            expect(facade.provingService.prove).not.toHaveBeenCalled();

            fees.mockImplementation(() => 1n);
            // an earlier test leaves the client factory rejecting; this submit gets a clean one
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });
            const next = await rpc('sponsorUnboundTx', { ...args, sponsorSessionId: session });
            expect(next.error?.message).toBeUndefined();
            expect(next.ok).toBe(true);
            expect(next.result.note).toBe('backing-A');
        } finally {
            ledgerTx.fromParts.mockImplementation(fromParts!);
            vi.unstubAllGlobals();
            await rpc('evict', { sessionId: session });
        }
    });
});

describe('isClosingSocketReject', () => {
    it('matches the SDK-wrapped "disconnected ... 1000:: Normal Closure" and nothing else', () => {
        const live = new Error('Transaction submission error');
        (live as any).cause = Object.assign(new Error('Transaction submission failed'), {
            cause: new Error('disconnected from wss://rpc.preprod.midnight.network/: 1000:: Normal Closure')
        });
        expect(workerExports.isClosingSocketReject(live)).toBe(true);
        expect(workerExports.isClosingSocketReject(new Error('1010: Invalid Transaction: Custom error: 170'))).toBe(false);
        expect(workerExports.isClosingSocketReject(new Error('disconnected from wss://x/: 1006:: Abnormal Closure'))).toBe(false);
    });
});

describe('dust backing stays reserved until the wallet lists the spend', () => {
    const until = (cond: () => boolean, ms: number): Promise<true> => vi.waitUntil(cond, { timeout: ms, interval: 50 });
    const callerTx = () => ({
        intents: new Map([[0, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
        feesWithMargin: () => 1_000n
    });

    it('the backing of a landed sponsored spend is released once its spent note is gone', async () => {
        const SESSION = 'session-sponsor-unbound-hold01';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        const { held } = workerExports.__noteLeaseForTests;
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            let notes = [{ token: { backingNight: 'backing-H', nonce: 'note-1' }, generatedNow: 10n ** 9n }];
            // After the proof only the release reads the notes.
            let proved = false;
            let readsAfterProof = 0;
            facade.dust.state = {
                subscribe(obs: any) {
                    if (proved) readsAfterProof++;
                    obs.next(dustStateOf(() => notes));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(callerTx);
            facade.provingService.prove = vi.fn(async () => { proved = true; return v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-hold'], transactionHash: () => 'ledger-hash' }) }) }); });
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(true);
            // Landed, but the wallet still lists the spent note: the backing stays reserved.
            await until(() => readsAfterProof > 0, 3_000);
            expect(held(`${SESSION}|backing-H`)).toBeDefined();
            // The sync applied the spend: a new note replaces the spent one and the backing is free again.
            notes = [{ token: { backingNight: 'backing-H', nonce: 'note-2' }, generatedNow: 10n ** 9n }];
            await until(() => held(`${SESSION}|backing-H`) === undefined, 3_000);
        } finally {
            vi.unstubAllGlobals();
            await rpc('evict', { sessionId: SESSION });
        }
    }, 15_000);

    it('a fee no single note covers is paid from two backings, priced with both spends', async () => {
        const SESSION = 'session-sponsor-unbound-multi1';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        const { held } = workerExports.__noteLeaseForTests;
        const fromParts = ledgerTx.fromParts.getMockImplementation();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            let notes = [
                { token: { backingNight: 'backing-M1', nonce: 'm1' }, generatedNow: 600n },
                { token: { backingNight: 'backing-M2', nonce: 'm2' }, generatedNow: 600n }
            ];
            // After the proof only the release reads the notes.
            let proved = false;
            let readsAfterProof = 0;
            facade.dust.state = {
                subscribe(obs: any) {
                    if (proved) readsAfterProof++;
                    obs.next(dustStateOf(() => notes));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            // The caller pays 1000 alone; with two dust spends the whole tx costs 1100.
            mockUnboundCaller(() => ({ ...callerTx(), eraseProofs: () => ({ merge: () => ({ feesWithMargin: () => 1_100n }) }) }));
            ledgerTx.fromParts.mockImplementation(() => ({ addIntent: (segment: any, intent: any) => ({ dustUnproven: true, segment, intent, eraseProofs: () => ({}) }) }));
            facade.provingService.prove = vi.fn(async () => { proved = true; return v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-multi'], transactionHash: () => 'ledger-hash' }) }) }); });
            spendCoins.mockClear();
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(true);
            expect(reply.result.note).toBe('backing-M1+backing-M2');
            const lastInputs = spendCoins.mock.calls.at(-1)![2].map((c: any) => [c.token.nonce, c.value]);
            expect(lastInputs).toEqual([['m1', 600n], ['m2', 500n]]);
            // Both backings stay reserved until both spent notes are gone.
            await until(() => readsAfterProof > 0, 3_000);
            expect(held(`${SESSION}|backing-M1`)).toBeDefined();
            expect(held(`${SESSION}|backing-M2`)).toBeDefined();
            notes = [];
            await until(() => held(`${SESSION}|backing-M1`) === undefined && held(`${SESSION}|backing-M2`) === undefined, 3_000);
        } finally {
            vi.unstubAllGlobals();
            ledgerTx.fromParts.mockImplementation(fromParts!);
            await rpc('evict', { sessionId: SESSION });
        }
    }, 15_000);

    it('a note that covers the fee alone but not with its own spend is topped up from a second backing', async () => {
        const SESSION = 'session-sponsor-unbound-topup1';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        const fromParts = ledgerTx.fromParts.getMockImplementation();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            const notes = [
                { token: { backingNight: 'backing-T1', nonce: 't1' }, generatedNow: 1_050n },
                { token: { backingNight: 'backing-T2', nonce: 't2' }, generatedNow: 800n }
            ];
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => notes));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            // The caller's part costs 1000, every dust spend adds 100: 1100 with one spend, 1200 with two.
            const feeWithSpends = () => 1_000n + 100n * BigInt(spendCoins.mock.calls.at(-1)![2].length);
            mockUnboundCaller(() => ({ ...callerTx(), eraseProofs: () => ({ merge: () => ({ feesWithMargin: feeWithSpends }) }) }));
            ledgerTx.fromParts.mockImplementation(() => ({ addIntent: (segment: any, intent: any) => ({ dustUnproven: true, segment, intent, eraseProofs: () => ({}) }) }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-topup'], transactionHash: () => 'ledger-hash' }) }) }));
            spendCoins.mockClear();
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.error?.message).toBeUndefined();
            expect(reply.result.note).toBe('backing-T1+backing-T2');
            expect(spendCoins.mock.calls.at(-1)![2].map((c: any) => [c.token.nonce, c.value])).toEqual([['t1', 1_050n], ['t2', 150n]]);
        } finally {
            vi.unstubAllGlobals();
            ledgerTx.fromParts.mockImplementation(fromParts!);
            await rpc('evict', { sessionId: SESSION });
        }
    }, 15_000);

    it('notes that fall short of the fee on every selection end with a code the pool retries on another sponsor', async () => {
        const SESSION = 'session-sponsor-unbound-short1';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        const fromParts = ledgerTx.fromParts.getMockImplementation();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            const notes = [1, 2, 3, 4].map(n => ({ token: { backingNight: `backing-S${n}`, nonce: `s${n}` }, generatedNow: 1_000n }));
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => notes));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            // Every dust spend adds as much to the fee as one note holds, so no selection ever covers it.
            const feeWithSpends = () => 1_000n + 1_000n * BigInt(spendCoins.mock.calls.at(-1)![2].length);
            mockUnboundCaller(() => ({ ...callerTx(), eraseProofs: () => ({ merge: () => ({ feesWithMargin: feeWithSpends }) }) }));
            ledgerTx.fromParts.mockImplementation(() => ({ addIntent: (segment: any, intent: any) => ({ dustUnproven: true, segment, intent, eraseProofs: () => ({}) }) }));
            spendCoins.mockClear();
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(false);
            expect(reply.error.nightgate).toMatchObject({ code: 'SPONSOR_DUST_UNAVAILABLE', status: 503 });
            expect(reply.error.message).toMatch(/holds 4000 specks at the spend's block time, the fee needs 5000; 4 selections fell short/);
        } finally {
            vi.unstubAllGlobals();
            ledgerTx.fromParts.mockImplementation(fromParts!);
            await rpc('evict', { sessionId: SESSION });
        }
    }, 15_000);

    it('a sponsor wallet that reports no protocol version ends with a code the pool retries on another sponsor', async () => {
        const SESSION = 'session-sponsor-unbound-nover1';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        try {
            facadeState.current = { activeProtocolVersion: undefined, dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-NV', nonce: 'nv' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(callerTx);
            facade.provingService.prove = vi.fn();
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(false);
            expect(reply.error.nightgate).toMatchObject({ code: 'FEE_SPONSOR_UNUSABLE', status: 412 });
            expect(facade.provingService.prove).not.toHaveBeenCalled();
            // Nothing went out, so the backing is free at once.
            expect(workerExports.__noteLeaseForTests.held(`${SESSION}|backing-NV`)).toBeUndefined();
        } finally {
            vi.unstubAllGlobals();
            await rpc('evict', { sessionId: SESSION });
        }
    }, 15_000);

    it("prices the fee with the tip block's ledger parameters and with the sponsor's own dust spend", async () => {
        const SESSION = 'session-sponsor-unbound-price1';
        const facade = await initSession(SESSION);
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true, status: 200,
            json: async () => ({ data: { block: { height: '500', timestamp: Date.now(), ledgerParameters: 'c0ffee' } } })
        })));
        const fromParts = ledgerTx.fromParts.getMockImplementation();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-P', nonce: 'p1' }, generatedNow: 5_000n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            // The caller's part costs 1000; with the sponsor's dust spend the whole tx costs 1300.
            const callerFee = vi.fn((_params: unknown, _margin: number) => 1_000n);
            const wholeFee = vi.fn((_params: unknown, _margin: number) => 1_300n);
            mockUnboundCaller(() => ({ ...callerTx(), feesWithMargin: callerFee, eraseProofs: () => ({ merge: () => ({ feesWithMargin: wholeFee }) }) }));
            ledgerTx.fromParts.mockImplementation(() => ({ addIntent: (segment: any, intent: any) => ({ dustUnproven: true, segment, intent, eraseProofs: () => ({}) }) }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-priced'], transactionHash: () => 'ledger-hash' }) }) }));
            spendCoins.mockClear();
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(true);
            expect(callerFee).toHaveBeenCalledWith({ ofTipBlock: 'c0ffee' }, FEE_BLOCKS_MARGIN);
            expect(wholeFee).toHaveBeenCalledWith({ ofTipBlock: 'c0ffee' }, FEE_BLOCKS_MARGIN);
            expect(spendCoins.mock.calls.at(-1)![2].map((c: any) => [c.token.nonce, c.value])).toEqual([['p1', 1_300n]]);
        } finally {
            vi.unstubAllGlobals();
            ledgerTx.fromParts.mockImplementation(fromParts!);
            await rpc('evict', { sessionId: SESSION });
        }
    }, 15_000);

    it('a pre-mempool reject frees the backing at once', async () => {
        const SESSION = 'session-sponsor-unbound-hold02';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        const { held } = workerExports.__noteLeaseForTests;
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-R', nonce: 'note-1' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(callerTx);
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-reject'], transactionHash: () => 'ledger-hash' }) }) }));
            const restoreSubmit = withSubmit(async () => { throw new Error('1010: Invalid Transaction: Custom error: 196'); });
            try {
                const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
                expect(reply.ok).toBe(false);
                expect(held(`${SESSION}|backing-R`)).toBeUndefined();
            } finally {
                restoreSubmit();
            }
        } finally {
            vi.unstubAllGlobals();
            await rpc('evict', { sessionId: SESSION });
        }
    });
});

// ---- lease ownership + client-pool cap --------------------------------------

/** Dust notes as the lease reads them: the backing NIGHT and the value at spend time. */
type FakeNote = { token: unknown; generatedNow: bigint };
const asNotes = (notes: FakeNote[]): any[] => notes;

describe('dust backing lease ownership', () => {
    const notes = asNotes([{ token: { backingNight: 'backing-X' }, generatedNow: 10n ** 9n }]);
    beforeEach(() => workerExports.__noteLeaseForTests.reset());

    it('a lease that outlived its TTL can be taken over; the late finisher does not release the new holder', async () => {
        const { tryLockBacking, releaseNote, held } = workerExports.__noteLeaseForTests;
        vi.useFakeTimers();
        try {
            const a = tryLockBacking('sess', notes, 1n, 10)!; // job A, 10 ms TTL (slow prove/submit)
            expect(a).toBeTruthy();
            expect(tryLockBacking('sess', notes, 1n, 60_000)).toBeNull(); // still held
            vi.advanceTimersByTime(25);
            const b = tryLockBacking('sess', notes, 1n, 60_000)!; // job B takes the expired lease over
            expect(b).toBeTruthy();
            expect(b.token).not.toBe(a.token);
            releaseNote(a.key, a.token); // job A finishes late: must NOT free B's lock
            expect(held(a.key)?.token).toBe(b.token);
            expect(tryLockBacking('sess', notes, 1n, 60_000)).toBeNull(); // a third job still waits
            releaseNote(b.key, b.token); // the real holder frees it
            expect(held(b.key)).toBeUndefined();
            expect(tryLockBacking('sess', notes, 1n, 60_000)).toBeTruthy();
        } finally {
            vi.useRealTimers();
        }
    });

    it('a plain release by the holder frees the backing', () => {
        const { tryLockBacking, releaseNote, held } = workerExports.__noteLeaseForTests;
        const a = tryLockBacking('sess', notes, 1n, 60_000)!;
        releaseNote(a.key, a.token);
        expect(held(a.key)).toBeUndefined();
    });

    it('locks the free backing with the MOST headroom, so the load rotates instead of draining one backing', () => {
        const { tryLockBacking, releaseNote } = workerExports.__noteLeaseForTests;
        const pool = asNotes([
            { token: { backingNight: 'small' }, generatedNow: 5n },
            { token: { backingNight: 'big' }, generatedNow: 9n },
            { token: { backingNight: 'mid' }, generatedNow: 7n },
            { token: { backingNight: 'tiny' }, generatedNow: 2n }   // below the fee: never eligible
        ]);
        const first = tryLockBacking('sess', pool, 3n, 60_000)!;
        expect(first.backing).toBe('big');
        const second = tryLockBacking('sess', pool, 3n, 60_000)!;
        expect(second.backing).toBe('mid');
        const third = tryLockBacking('sess', pool, 3n, 60_000)!;
        expect(third.backing).toBe('small');
        expect(tryLockBacking('sess', pool, 3n, 60_000)).toBeNull();
        for (const l of [first, second, third]) releaseNote(l.key, l.token);
        // A backing that came up short at build time is skipped for the run.
        expect(tryLockBacking('sess', pool, 3n, 60_000, new Set(['sess|big']))?.backing).toBe('mid');
    });

    it('sufficientNoteOnBacking judges the leased backing by the fresh, spend-time valued notes', () => {
        const { sufficientNoteOnBacking } = workerExports.__noteLeaseForTests;
        const fresh = asNotes([
            { token: { backingNight: 'A' }, generatedNow: 407n },
            { token: { backingNight: 'B' }, generatedNow: 900n }
        ]);
        expect(sufficientNoteOnBacking('sess', fresh, 'sess|A', 412n)).toBeNull();     // 407 < 412: refused before proving
        expect(sufficientNoteOnBacking('sess', fresh, 'sess|B', 412n)?.token.backingNight).toBe('B');
        expect(sufficientNoteOnBacking('sess', fresh, 'sess|A', 400n)?.token.backingNight).toBe('A');
    });

    it('combines free backings, largest first, only when no single note covers the fee', () => {
        const { tryLockDust, releaseLease, held } = workerExports.__noteLeaseForTests;
        const pool = asNotes([
            { token: { backingNight: 'a' }, generatedNow: 4n },
            { token: { backingNight: 'b' }, generatedNow: 6n },
            { token: { backingNight: 'c' }, generatedNow: 3n }
        ]);
        expect(tryLockDust('sess', pool, 9n, 60_000, new Set(), 1)).toBeNull();
        const lease = tryLockDust('sess', pool, 9n, 60_000, new Set(), 4)!;
        expect(lease.backing).toBe('b+a');
        expect(lease.parts.map((p: any) => p.key)).toEqual(['sess|b', 'sess|a']);
        expect(held('sess|c')).toBeUndefined();
        // c alone is too small for the rest: nothing is locked.
        expect(tryLockDust('sess', pool, 9n, 60_000, new Set(), 4)).toBeNull();
        expect(held('sess|c')).toBeUndefined();
        releaseLease(lease);
        expect(held('sess|a')).toBeUndefined();
        // A fee one note covers stays on one backing.
        const single = tryLockDust('sess', pool, 5n, 60_000, new Set(), 4)!;
        expect(single.parts).toHaveLength(1);
        // That note is busy: wait for it rather than tie up the small ones.
        expect(tryLockDust('sess', pool, 5n, 60_000, new Set(), 4)).toBeNull();
        releaseLease(single);
        // More notes than allowed would be needed.
        expect(tryLockDust('sess', pool, 13n, 60_000, new Set(), 2)).toBeNull();
    });

    it('dustSpendInputs takes the fee from the notes in order, the last one partly', () => {
        const { dustSpendInputs } = workerExports.__noteLeaseForTests;
        const notes = asNotes([{ token: 'x', generatedNow: 6n }, { token: 'y', generatedNow: 4n }, { token: 'z', generatedNow: 3n }]);
        expect(dustSpendInputs(notes, 9n)).toEqual([{ token: 'x', value: 6n }, { token: 'y', value: 3n }]);
    });
});

describe('dedicated submit client pool cap', () => {
    it('concurrent first callers never create more clients than the cap, even while the SDK import is pending', async () => {
        const SESSION = 'session-sponsor-poolcap-aaaaaa';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        const relay = new URL(INIT_ARGS.relayUrl);
        workerExports.__submitClientPoolForTests.reset();
        workerExports.__submitClientPoolForTests.setMax(2);
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            const notes = ['A', 'B', 'C', 'D'].map((b) => ({ token: { backingNight: `backing-${b}` }, generatedNow: 10n ** 9n }));
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => notes));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[0, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-cap'], transactionHash: () => 'ledger-hash' }) }) }));
            const created: any[] = [];
            let inFlight = 0;
            let open!: () => void;
            const gate = new Promise<void>((r) => { open = r; });
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(async () => { inFlight++; await gate; inFlight--; }), close: vi.fn(async () => undefined) };
                created.push(svc); submitServices.push(svc);
                return svc;
            });
            const args = sponsorArgs(SESSION);
            const calls = Promise.all([1, 2, 3, 4].map(() => rpc('sponsorUnboundTx', args)));
            // Two sends hold both clients and the other two wait for one; without the cap they would send too.
            await vi.waitUntil(() => inFlight === 2 && workerExports.__submitClientPoolForTests.waiting(relay) === 2, { timeout: 10_000 });
            open();
            const replies = await calls;
            expect(replies.every((r) => r.ok)).toBe(true);
            expect(created.length).toBe(2);
            expect(workerExports.__submitClientPoolForTests.size(relay)).toBe(2);
            // all four submits went through those two clients
            expect(created.reduce((n, svc) => n + svc.submitTransaction.mock.calls.length, 0)).toBe(4);
        } finally {
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.setMax(8);
            workerExports.__submitClientPoolForTests.reset();
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: SESSION });
        }
    }, 60_000);
});

describe('sponsor submit watchdog (a watch that never reports a status)', () => {
    it('abandons the hung watch, evicts the client, and reports landed when the indexer has the transaction', async () => {
        const SESSION = 'session-sponsor-watchdog-aaaa';
        const facade = await initSession(SESSION);
        const relay = new URL(INIT_ARGS.relayUrl);
        // fetch: tip queries (sync gate) AND the watchdog's indexer lookup by identifier
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
            const body = String(init?.body ?? '');
            if (body.includes('"identifier"')) {
                return { ok: true, status: 200, json: async () => ({ data: { transactions: [{ block: { height: '4242' } }] } }) };
            }
            return { ok: true, status: 200, json: async () => ({ data: { block: { height: '500', timestamp: Date.now() } } }) };
        }));
        workerExports.__submitClientPoolForTests.reset();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-W' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[0, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-hung-watch'], transactionHash: () => 'ledger-hash' }) }) }));
            const closed: any[] = [];
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = {
                    submitTransaction: vi.fn(() => new Promise(() => { /* never resolves: the watch is dead */ })),
                    close: vi.fn(async () => { closed.push(svc); })
                };
                submitServices.push(svc);
                return svc;
            });
            const t0 = Date.now();
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(true);
            expect(reply.result.txId).toBe('tx-hung-watch');
            expect(Date.now() - t0).toBeGreaterThanOrEqual(2500);
            expect(closed.length).toBe(1); // the dead client was closed...
            expect(workerExports.__submitClientPoolForTests.size(relay)).toBe(0); // ...and evicted from the pool
        } finally {
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.reset();
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: SESSION });
        }
    }, 60_000);
});

describe('sponsor dust spend proving', () => {
    it("uses the facade's own proving service (the proof server in server mode) and not the in-process wasm prover", async () => {
        const SESSION = 'session-sponsor-prover-aaaaaa';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-P' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[0, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            const facadeProve = vi.fn(async (_tx: unknown, _version: unknown) => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-facade-prover'], transactionHash: () => 'ledger-hash' }) }) }));
            facade.provingService = { prove: facadeProve };
            makeV9WasmProvingService.mockClear();
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(true);
            expect(reply.result.txId).toBe('tx-facade-prover');
            expect(facadeProve).toHaveBeenCalledTimes(1);
            // Proven at the protocol version the sponsor wallet's state reports.
            expect(facadeProve).toHaveBeenCalledWith(expect.objectContaining({ dustUnproven: true }), 9_000_000);
            expect(makeV9WasmProvingService).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.reset();
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: SESSION });
        }
    }, 30_000);

    it('refuses a dust spend the prover returned for another ledger, sends nothing and frees the backing', async () => {
        const SESSION = 'session-sponsor-prover-v8xxxx';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-V8' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[0, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            // Not an instance of the ledger 9 Transaction class.
            facade.provingService.prove = vi.fn(async () => ({ merge: () => ({ bind: () => ({ identifiers: () => ['tx-v8'], transactionHash: () => 'ledger-hash' }) }) }));
            const submitsBefore = submitCount();
            submitIntents.length = 0;
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/proven for ledger 8/);
            expect(submitIntents).toEqual([]);
            expect(submitCount()).toBe(submitsBefore);
            expect(workerExports.__noteLeaseForTests.held(`${SESSION}|backing-V8`)).toBeUndefined();
        } finally {
            vi.unstubAllGlobals();
            await rpc('evict', { sessionId: SESSION });
        }
    });
});

describe('sponsored call apply check', () => {
    it('a transaction in a block whose call segment did NOT apply (PARTIAL_SUCCESS) fails the job instead of reporting landed', async () => {
        const SESSION = 'session-sponsor-applycheck-aa';
        const facade = await initSession(SESSION);
        // indexer: the tx is in block 4242 but the call segment failed
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
            const body = String(init?.body ?? '');
            if (body.includes('"identifier"')) {
                return { ok: true, status: 200, json: async () => ({ data: { transactions: [{ block: { height: '4242' }, transactionResult: { status: 'PARTIAL_SUCCESS', segments: [{ id: 0, success: true }, { id: 42593, success: false }] } }] } }) };
            }
            return { ok: true, status: 200, json: async () => ({ data: { block: { height: '500', timestamp: Date.now() } } }) };
        }));
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-AC' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[0, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-partial'], transactionHash: () => 'ledger-hash' }) }) }));
            // The watch never fires -> watchdog (3 s here) -> indexer says PARTIAL_SUCCESS.
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(() => new Promise(() => { /* hung */ })), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/did NOT apply/);
            expect(reply.error.message).toMatch(/PARTIAL_SUCCESS/);
            expect(reply.error.message).toMatch(/42593/);
        } finally {
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.reset();
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: SESSION });
        }
    }, 60_000);
});

describe('pre-broadcast submit intent (external-effect boundary)', () => {
    it('when the main thread cannot persist the boundary (nack), the worker does NOT broadcast and the job fails before any external effect', async () => {
        const SESSION = 'session-sponsor-intent-aaaaaa';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-I' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[0, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-intent-nack'], transactionHash: () => 'ledger-hash' }) }) }));
            const sends: any[] = [];
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(async () => { sends.push(1); }), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });
            submitIntentHook = async () => { throw new Error('db down: cannot record txHash'); };
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/submit-intent rejected.*cannot record txHash/);
            expect(sends.length).toBe(0); // nothing left the process
        } finally {
            submitIntentHook = undefined;
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.reset();
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: SESSION });
        }
    }, 30_000);

    it('when the main thread does not acknowledge in time, the worker does NOT broadcast and names the configured wait', async () => {
        const facade = await initSession('session-sponsor-intent-bbbbbb');
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-J' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[1, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            facade.provingService.prove = vi.fn(async () => v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-intent-timeout'], transactionHash: () => 'ledger-hash' }) }) }));
            const sends: any[] = [];
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(async () => { sends.push(1); }), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });
            submitIntentHook = () => new Promise((r) => setTimeout(r, 1_500));
            const reply = await rpc('sponsorUnboundTx', sponsorArgs('session-sponsor-intent-bbbbbb'));
            expect(reply.ok).toBe(false);
            expect(reply.error.message).toMatch(/not acknowledged by the main thread within 1000ms; not broadcasting/);
            expect(reply.error).toMatchObject({ code: 'pre-mempool-reject', ledgerCode: 'intent-timeout' });
            expect(sends.length).toBe(0);
        } finally {
            submitIntentHook = undefined;
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.reset();
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: 'session-sponsor-intent-bbbbbb' });
        }
    }, 30_000);
});

describe('sponsorUnboundTx: dust intent segment and binding', () => {
    it('the dust intent takes the lowest segment the caller transaction leaves free', async () => {
        const facade = await initSession('session-sponsor-segment-aaaaa');
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-S' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            mockUnboundCaller(() => ({
                intents: new Map([[1, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }], [2, { actions: [], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            }));
            const proven: any[] = [];
            facade.provingService.prove = vi.fn(async (unproven: any) => { proven.push(unproven); return v9Tx({ merge: () => ({ bind: () => ({ bound: true, identifiers: () => ['tx-segment'], transactionHash: () => 'ledger-hash' }) }) }); });
            makeDefaultSubmissionService.mockImplementation((_cfg: any) => {
                const svc = { submitTransaction: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
                submitServices.push(svc);
                return svc;
            });
            const reply = await rpc('sponsorUnboundTx', sponsorArgs('session-sponsor-segment-aaaaa'));
            expect(reply.ok).toBe(true);
            expect(proven).toHaveLength(1);
            expect(proven[0]).toMatchObject({ dustUnproven: true, segment: { tag: 'specific', value: 3 } });
        } finally {
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.reset();
            for (const svc of submitServices) { svc.submitTransaction.mockReset(); svc.submitTransaction.mockImplementation(async () => undefined); }
            await rpc('evict', { sessionId: 'session-sponsor-segment-aaaaa' });
        }
    }, 30_000);

    it('caller bytes that read as bound are bound to the dust spend first and then merged', async () => {
        const SESSION = 'session-sponsor-boundcall-aaa';
        const facade = await initSession(SESSION);
        stubIndexerTip();
        try {
            facadeState.current = { dust: { progress: { appliedIndex: '95', isConnected: true } } };
            wsTip.maxId = '100';
            facade.dust.state = {
                subscribe(obs: any) {
                    obs.next(dustStateOf(() => [{ token: { backingNight: 'backing-BC' }, generatedNow: 10n ** 9n }]));
                    return { unsubscribe() { /* noop */ } };
                }
            };
            const callerTx = {
                intents: new Map([[1, { actions: [{ address: 'aa'.repeat(32), entryPoint: 'attest' }], guaranteedUnshieldedOffer: null, dustActions: null }]]),
                feesWithMargin: () => 1_000n
            };
            ledgerTx.deserialize.mockImplementation(() => callerTx);
            const order: string[] = [];
            facade.provingService.prove = vi.fn(async () => v9Tx({
                merge: () => { order.push('merge-first'); return { bind: () => ({ identifiers: () => ['tx-wrong-order'], transactionHash: () => 'ledger-hash' }) }; },
                bind: () => { order.push('bind'); return { merge: (other: unknown) => { order.push(other === callerTx ? 'merge-caller' : 'merge-other'); return { identifiers: () => ['tx-bound-caller'], transactionHash: () => 'ledger-hash' }; } }; }
            }));
            const reply = await rpc('sponsorUnboundTx', sponsorArgs(SESSION));
            expect(reply.ok).toBe(true);
            expect(reply.result.txId).toBe('tx-bound-caller');
            expect(order).toEqual(['bind', 'merge-caller']);
        } finally {
            vi.unstubAllGlobals();
            workerExports.__submitClientPoolForTests.reset();
            await rpc('evict', { sessionId: SESSION });
        }
    }, 30_000);

    it('freeSegmentId: the lowest id in 1..65535 the transaction does not use; a full transaction is refused', async () => {
        const { freeSegmentId } = await import('../../srv/midnight/worker/sponsor.js');
        // Only the segment ids are read, so the intents are empty stand-ins.
        const segments = (ids: number[]) => new Map(ids.map((id): [number, SegmentIntent] => [id, {} as SegmentIntent]));
        expect(freeSegmentId({ intents: segments([]) })).toBe(1);
        expect(freeSegmentId({ intents: segments([1, 2, 4]) })).toBe(3);
        expect(() => freeSegmentId({ intents: segments(Array.from({ length: 65535 }, (_, i) => i + 1)) })).toThrow(/every segment id/);
    });
});

describe('dust backing lease renewal + env', () => {
    const notes = asNotes([{ token: { backingNight: 'backing-R' }, generatedNow: 10n ** 9n }]);
    beforeEach(() => workerExports.__noteLeaseForTests.reset());

    it('an ACTIVE lease is renewed and cannot be taken over by time; takeover only once the holder stops renewing', async () => {
        const { tryLockBacking, keepLeaseAlive, releaseNote } = workerExports.__noteLeaseForTests;
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
        try {
            const a = tryLockBacking('sess', notes, 1n, 300)!;
            const stop = keepLeaseAlive(a.key, a.token, 300);
            vi.advanceTimersByTime(1200); // 4x the TTL, renewed every 100 ms
            expect(tryLockBacking('sess', notes, 1n, 300)).toBeNull(); // still held: renewal worked
            stop();
            vi.advanceTimersByTime(301);
            expect(tryLockBacking('sess', notes, 1n, 300)).toBeTruthy(); // holder stopped renewing (died): takeover
            releaseNote(a.key, a.token);
        } finally {
            vi.useRealTimers();
        }
    });

    it('NIGHTGATE_NOTE_LEASE_MS is fail-safe: non-positive or non-numeric falls back to the 5 min default', () => {
        const { noteLeaseTtlMs } = workerExports.__noteLeaseForTests;
        for (const bad of ['abc', '0', '-5', '1.5', 'Infinity', '']) {
            vi.stubEnv('NIGHTGATE_NOTE_LEASE_MS', bad);
            expect(noteLeaseTtlMs(), `value ${bad}`).toBe(5 * 60 * 1000);
        }
        vi.stubEnv('NIGHTGATE_NOTE_LEASE_MS', '120000');
        expect(noteLeaseTtlMs()).toBe(120000);
    });
});

// A due rotation is checked when any call completes, also a failed one. Its announcement closes admission.
// With no call in flight the worker saves its wallets and posts rotation-done; the main thread ends it.
describe('worker rotation drains: admission closes, rotation-done at zero in flight', () => {
    it('rotates after a FAILED call, refuses calls that arrive after the announcement', async () => {
        workerExports.__resetRotationForTests();
        vi.stubEnv('NIGHTGATE_WORKER_MAX_GENERATIONS', '1');
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
        fakeParentPort.posted.length = 0;
        const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-held-'));
        const holders = () => fs.readdirSync(path.join(snapshot, '.holders'));
        workerExports.holdSnapshot(snapshot);
        expect(holders()).toHaveLength(1);
        try {
            expect(workerExports.noteGenerationImported('d'.repeat(64))).toBe(true);
            // a failed call (no such facade) still completes the rotation
            const failed = await rpc('waitForSyncedState', { sessionId: 'no-such-session-for-rotation', timeoutMs: 1 });
            expect(failed.ok).toBe(false);
            expect(failed.error?.name).not.toBe('WORKER_ROTATING'); // it was admitted before the drain
            const rotating = fakeParentPort.posted.find(m => m?.kind === 'rotating');
            expect(rotating).toMatchObject({ generations: 1, inflight: 0 });
            // the worker never exits itself: it saves and evicts every facade,
            // then asks the main thread to terminate it AFTER its reply left (a
            // self process.exit could drop a queued reply)
            const done = await vi.waitFor(() => {
                const m = fakeParentPort.posted.find(m => m.kind === 'rotation-done');
                if (!m) throw new Error('no rotation-done yet');
                return m;
            }, { timeout: 5_000 });
            expect(exitSpy).not.toHaveBeenCalled();
            expect(done).toMatchObject({ generations: 1, evicted: expect.any(Number), failed: expect.any(Number) });
            // the next thread of this process must not see this one as a holder
            expect(holders()).toEqual([]);
            expect(stateSaves().length).toBe(done.evicted); // one final save per facade
            expect(workerExports.__rotationStateForTests()).toMatchObject({ pending: true, draining: true, inflight: 0 });
            // admission is closed: a call arriving now is refused, never started
            const refused = await rpc('evict', { sessionId: 'another' });
            expect(refused.ok).toBe(false);
            expect(refused.error?.name).toBe('WORKER_ROTATING');
            expect(workerExports.__admitRpcForTests()).toBe(false);
        } finally {
            // An exit scheduled after the checks would end the test run, so it gets two turns to reach the spy.
            await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
            exitSpy.mockRestore();
            fs.rmSync(snapshot, { recursive: true, force: true });
            workerExports.__resetRotationForTests();
            await initSession(INIT_ARGS.sessionId); // the rotation evicted every facade
        }
    });
});

describe('deserializeFinalizedTx: the refusal a caller can act on', () => {
    it('names the base64 characters received, the bytes decoded and the full reason of each attempt', async () => {
        const { deserializeFinalizedTx } = await import('../../srv/midnight/worker/sponsor.js');
        const b64 = Buffer.alloc(30, 7).toString('base64');
        const headerReason = "Unable to deserialize Transaction. Error: expected header tag 'midnight:transaction[v9](signature[v1],proof,pedersen-schnorr[v1]):', got 'midnight:transaction[v9](signature[v1],proof,embedded-fr[v1]):'";
        ledgerTx.deserialize
            .mockImplementationOnce(() => { throw new Error(headerReason); })
            .mockImplementationOnce(() => { throw new Error('Unable to deserialize Transaction. Error: out of range for u32'); });
        await expect(deserializeFinalizedTx(b64)).rejects.toThrow(
            `could not deserialize the caller transaction (40 base64 characters, 30 bytes decoded); tried (signature,proof,binding): ${headerReason} | (signature,proof,pre-binding): Unable to deserialize Transaction. Error: out of range for u32`
        );
    });
});
