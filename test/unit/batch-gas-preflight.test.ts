/** src/shared/batch-gas-preflight.mts on real ledger transactions: two attests in one batch on a vault that holds one attestation. */
import assert from 'node:assert/strict';
import type { ChargedState as RuntimeChargedState, EncodedCoinPublicKey } from '@midnight-ntwrk/compact-runtime';
import type { ContractState, LedgerParameters, UnprovenTransaction } from '@midnightntwrk/ledger-v9';
import type { Witnesses } from '@odatano/contract-attestation-vault';
import { checkBatchGas } from '../../src/shared/batch-gas-preflight.mjs';
import { LEDGER_9_FIRST_SPEC_VERSION } from '../../srv/midnight/sdk-loader';

type PublicData = NonNullable<Parameters<typeof checkBatchGas>[1]>;

let rt: typeof import('@midnight-ntwrk/compact-runtime');
let L: typeof import('@midnightntwrk/ledger-v9');
let L8: typeof import('@midnightntwrk/ledger-v8');
let MJ: typeof import('@midnightntwrk/midnight-js-types');
let mod: typeof import('@odatano/contract-attestation-vault');

const b32 = (seed: number, tag = 0x5a) => { const b = new Uint8Array(32); new DataView(b.buffer).setUint32(0, seed); b[31] = tag; return b; };
const zero = () => new Uint8Array(32);
const slots = () => Array.from({ length: 16 }, () => ({ present: false, uint_value: 0n, value_digest: zero() }));
const witnesses = (secret: Uint8Array): Witnesses<object> => ({
    local_secret_key: c => [c.privateState, secret],
    field_value: c => [c.privateState, 0n],
    field_salt: c => [c.privateState, zero()],
    merkle_siblings: c => [c.privateState, [zero(), zero(), zero(), zero()]],
    merkle_dirs: c => [c.privateState, [true, true, true, true]],
    field_digest: c => [c.privateState, zero()],
    set_siblings: c => [c.privateState, Array.from({ length: 6 }, zero)],
    set_dirs: c => [c.privateState, Array(6).fill(true)],
    doc_schema: c => [c.privateState, Array.from({ length: 16 }, () => ({ field_key: zero(), kind: 2n, scale: 0n }))],
    doc_salt_a: c => [c.privateState, zero()],
    doc_salt_b: c => [c.privateState, zero()],
    doc_slots_a: c => [c.privateState, slots()],
    doc_slots_b: c => [c.privateState, slots()]
});

/** The deployed vault and its state after one attestation. */
let vault: { address: string; deployed: ContractState; coinPk: EncodedCoinPublicKey; withOne: RuntimeChargedState };

const toCharged = (c: RuntimeChargedState) => new L.ChargedState(L.StateValue.decode(c.state.encode()));

async function attest(charged: RuntimeChargedState, secretSeed: number, payloadSeed: number) {
    const ctx = rt.createCircuitContext({
        circuitId: 'attest', contractAddress: vault.address, coinPublicKeyOrZswapState: vault.coinPk,
        contractState: charged, privateState: {}, time: Math.floor(Date.now() / 1000)
    });
    const out = await new mod.Contract(witnesses(b32(secretSeed, 0x02))).impureCircuits.attest(ctx, b32(payloadSeed, 0x03), b32(payloadSeed, 0x04));
    // The root call finishes last, so its proof data is the last entry of the trace.
    const pd = out.context.callProofDataTrace.at(-1);
    assert(pd);
    const before = pd.initialQueryContext;
    const qc = new L.QueryContext(toCharged(before.state), before.address);
    qc.block = before.block;
    qc.effects = before.effects;
    const [g, f] = L.partitionTranscripts([new L.PreTranscript(qc, pd.publicTranscript)], L.LedgerParameters.initialParameters())[0];
    const operation = vault.deployed.operation('attest');
    assert(operation);
    const call = new L.ContractCallPrototype(vault.address, 'attest', operation, g, f,
        pd.privateTranscriptOutputs, pd.input, pd.output, L.communicationCommitmentRandomness(), 'attest');
    const tx = L.Transaction.fromPartsRandomized('preprod', undefined, undefined, L.Intent.new(new Date(Date.now() + 3600e3)).addCall(call));
    return { tx, next: pd.finalQueryContext.state };
}

/** One transaction with `first` applied before `second`. */
function batch(first: Attested, second: Attested): UnprovenTransaction {
    const tx = first.tx.merge(second.tx);
    const [a, intentA] = onlyIntent(first.tx);
    const [b, intentB] = onlyIntent(second.tx);
    tx.intents = new Map([[Math.min(a, b), intentA], [Math.max(a, b), intentB]]);
    return tx;
}

type Attested = Awaited<ReturnType<typeof attest>>;

function onlyIntent(tx: UnprovenTransaction) {
    const [entry] = tx.intents ?? [];
    assert(entry);
    return entry;
}

const NETWORK = 'preprod';

// The serialized parameters start with this tag and the VM cost model: 138 SCALE compact integers.
const PARAMETERS_TAG = 'midnight:ledger-parameters[v8]:';
const VM_COST_FIELDS = 138;

function readCompact(b: Uint8Array, i: number): [bigint, number] {
    const mode = b[i] & 3;
    if (mode === 0) return [BigInt(b[i] >> 2), i + 1];
    if (mode === 1) return [BigInt((b[i] | b[i + 1] << 8) >> 2), i + 2];
    if (mode === 2) return [BigInt((b[i] | b[i + 1] << 8 | b[i + 2] << 16) + b[i + 3] * 2 ** 24) >> 2n, i + 4];
    const n = (b[i] >> 2) + 4;
    let v = 0n;
    for (let k = n; k >= 1; k--) v = v << 8n | BigInt(b[i + k]);
    return [v, i + 1 + n];
}

function writeCompact(v: bigint): number[] {
    if (v < 1n << 6n) return [Number(v << 2n)];
    if (v < 1n << 14n) { const x = Number(v << 2n | 1n); return [x & 255, x >> 8]; }
    if (v < 1n << 30n) { const x = v << 2n | 2n; return [0, 1, 2, 3].map(k => Number(x >> BigInt(8 * k) & 255n)); }
    const bytes: number[] = [];
    for (let x = v; x > 0n; x >>= 8n) bytes.push(Number(x & 255n));
    return [(bytes.length - 4) << 2 | 3, ...bytes];
}

/** The initial ledger parameters with every VM operation `factor` times as expensive. */
function costlierParameters(factor: bigint): LedgerParameters {
    const raw = L.LedgerParameters.initialParameters().serialize();
    expect(new TextDecoder().decode(raw.slice(0, PARAMETERS_TAG.length))).toBe(PARAMETERS_TAG);
    const out = [...raw.slice(0, PARAMETERS_TAG.length)];
    let i = PARAMETERS_TAG.length;
    for (let k = 0; k < VM_COST_FIELDS; k++) {
        const [v, next] = readCompact(raw, i);
        out.push(...writeCompact(v * factor));
        i = next;
    }
    out.push(...raw.slice(i));
    return L.LedgerParameters.deserialize(Uint8Array.from(out));
}

const provider = (charged: RuntimeChargedState, ledgerParameters: LedgerParameters = L.LedgerParameters.initialParameters()): PublicData => ({
    async queryZSwapAndContractState() {
        const contractState = L.ContractState.deserialize(vault.deployed.serialize());
        contractState.data = toCharged(charged);
        return {
            protocolVersion: LEDGER_9_FIRST_SPEC_VERSION,
            zswapChainState: MJ.SerializedZswapChainState.fromBytes('v9', new L.ZswapChainState().serialize()),
            contractState: MJ.SerializedContractState.fromBytes('v9', contractState.serialize()),
            ledgerParameters: MJ.SerializedLedgerParameters.fromBytes('v9', ledgerParameters.serialize())
        };
    }
});

/** A provider whose states ledger 8 wrote, as for a contract last changed before the fork. */
const olderLedger: PublicData = {
    async queryZSwapAndContractState() {
        return {
            protocolVersion: LEDGER_9_FIRST_SPEC_VERSION - 1,
            zswapChainState: MJ.SerializedZswapChainState.fromBytes('v8', new L8.ZswapChainState().serialize()),
            contractState: MJ.SerializedContractState.fromBytes('v8', new L8.ContractState().serialize()),
            ledgerParameters: MJ.SerializedLedgerParameters.fromBytes('v8', L8.LedgerParameters.initialParameters().serialize())
        };
    }
};

beforeAll(async () => {
    rt = await import('@midnight-ntwrk/compact-runtime');
    L = await import('@midnightntwrk/ledger-v9');
    L8 = await import('@midnightntwrk/ledger-v8');
    MJ = await import('@midnightntwrk/midnight-js-types');
    mod = await import('@odatano/contract-attestation-vault');
    const owner = b32(1, 0x01);
    const ctorCtx = rt.createConstructorContext<object>({}, '00'.repeat(32));
    const init = await new mod.Contract(witnesses(owner)).initialState(ctorCtx, rt.persistentHash(new rt.CompactTypeBytes(32), owner), new Uint8Array(32));
    vault = {
        address: rt.dummyContractAddress(),
        deployed: L.ContractState.deserialize(init.currentContractState.serialize()),
        coinPk: ctorCtx.initialZswapLocalState.coinPublicKey,
        withOne: init.currentContractState.data
    };
    vault.withOne = (await attest(vault.withOne, 10_000, 1)).next;
}, 60_000);

describe('checkBatchGas', () => {
    test('passes a batch whose second call is budgeted after the first', async () => {
        const a = await attest(vault.withOne, 1_000_001, 900_001);
        const b = await attest(a.next, 1_000_002, 900_002);
        await expect(checkBatchGas(batch(a, b), provider(vault.withOne), NETWORK, vault.address, ['attest', 'attest'])).resolves.toBeUndefined();
    });

    test('stops a batch whose calls run in another order than they were budgeted', async () => {
        const a = await attest(vault.withOne, 1_000_001, 900_001);
        const b = await attest(a.next, 1_000_002, 900_002);
        await expect(checkBatchGas(batch(b, a), provider(vault.withOne), NETWORK, vault.address, ['attest', 'attest']))
            .rejects.toMatchObject({ code: 'BATCH_GAS_BUDGET_EXCEEDED', message: expect.stringMatching(/runs out of gas on the ledger/) });
    });

    test('measures gas with the ledger parameters the provider returns', async () => {
        const costlier = costlierParameters(4n);
        const field = (p: LedgerParameters, name: string) => p.toString().match(new RegExp(`\\b${name}: ([^,]+),`))?.[1];
        expect([field(costlier, 'noop_constant'), field(costlier, 'read_time_synchronous_4k')]).toEqual(['232.196ns', '340.000μs']);
        expect(field(costlier, 'compute_time')).toBe(field(L.LedgerParameters.initialParameters(), 'compute_time'));

        const a = await attest(vault.withOne, 1_000_001, 900_001);
        const b = await attest(a.next, 1_000_002, 900_002);
        await expect(checkBatchGas(batch(a, b), provider(vault.withOne), NETWORK, vault.address, ['attest', 'attest'])).resolves.toBeUndefined();
        await expect(checkBatchGas(batch(a, b), provider(vault.withOne, costlier), NETWORK, vault.address, ['attest', 'attest']))
            .rejects.toMatchObject({ code: 'BATCH_GAS_BUDGET_EXCEEDED' });
    });

    test('lets the build go on when the state cannot be read', async () => {
        const { tx } = await attest(vault.withOne, 1_000_001, 900_001);
        const failing = { queryZSwapAndContractState: async () => { throw new Error('indexer down'); } };
        await expect(checkBatchGas(tx, failing, NETWORK, vault.address, ['attest', 'attest'])).resolves.toBeUndefined();
        await expect(checkBatchGas(tx, { queryZSwapAndContractState: async () => null }, NETWORK, vault.address, ['attest'])).resolves.toBeUndefined();
        await expect(checkBatchGas(tx, olderLedger, NETWORK, vault.address, ['attest'])).resolves.toBeUndefined();
    });

    test('tells its caller when it could not check, and writes nothing to the console', async () => {
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => { });
        try {
            const { tx } = await attest(vault.withOne, 1_000_001, 900_001);
            const failing = { queryZSwapAndContractState: async () => { throw new Error('indexer down'); } };
            const reports: unknown[] = [];
            await checkBatchGas(tx, failing, NETWORK, vault.address, ['attest', 'attest'], (event: unknown) => reports.push(event));
            expect(reports).toEqual([{ step: 'gas-check', outcome: 'skipped', detail: 'indexer down' }]);
            const unknown = { queryZSwapAndContractState: async () => null };
            reports.length = 0;
            await checkBatchGas(tx, unknown, NETWORK, vault.address, ['attest'], (event: unknown) => reports.push(event));
            await checkBatchGas(tx, olderLedger, NETWORK, vault.address, ['attest'], (event: unknown) => reports.push(event));
            expect(reports).toEqual([
                { step: 'gas-check', outcome: 'skipped', detail: 'the contract has no state to check against' },
                { step: 'gas-check', outcome: 'skipped', detail: 'the contract state is of an older ledger' }
            ]);
            await checkBatchGas(tx, failing, NETWORK, vault.address, ['attest', 'attest']);
            expect(consoleLog).not.toHaveBeenCalled();
        } finally {
            consoleLog.mockRestore();
        }
    });
});
