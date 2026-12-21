/** src/shared/batch-call-scope.mts, the batch runner of the worker, the builder and the browser, against a fake contracts SDK. */

import { batchCallsOf, landedHeight, lastCallSegmentId, runBatchInScope, type LandedTx } from '../../src/shared/batch-call-scope.mjs';
import { fakeTxCodec, useFakeTxCodec } from '../fixtures/fake-tx-codec';

useFakeTxCodec();

const PROVIDERS = { config: { networkId: 'undeployed' } };

/** Providers with a proof provider whose double answers a string in place of a proven transaction. */
const withProver = (proveTx: () => Promise<string>, extra: Record<string, unknown> = {}): BatchRunProviders =>
    ({ proofProvider: { proveTx }, ...extra }) as unknown as BatchRunProviders;
type BatchRunProviders = Parameters<typeof runBatchInScope>[1];
const ADDR = '0xCONTRACT';

interface ScopeOptions {
    txCtx?: unknown;
    /** Runs after the calls, with the providers and options the scope got. */
    afterCalls?: (providers: any, options: any) => unknown;
    answer?: { public?: LandedTx };
}

/** A contracts SDK whose scope runs the calls on `txCtx`, then `afterCalls`, and answers `answer`. */
function fakeScope({ txCtx = {}, afterCalls, answer = { public: { txHash: '0x1', status: 'SucceedEntirely' } } }: ScopeOptions = {}) {
    return {
        withContractScopedTransaction: vi.fn(async (providers: any, fn: (ctx: unknown) => Promise<void>, options?: any) => {
            await fn(txCtx);
            await afterCalls?.(providers, options);
            return answer;
        })
    };
}

function makeFakes() {
    const invoked: Array<{ circuit: string; txCtx: unknown; args: unknown[] }> = [];
    const txCtx = { fake: 'txCtx' };
    const found = {
        callTx: {
            attest: vi.fn(async (ctx: unknown, ...args: unknown[]) => { invoked.push({ circuit: 'attest', txCtx: ctx, args }); }),
            bindDocument: vi.fn(async (ctx: unknown, ...args: unknown[]) => { invoked.push({ circuit: 'bindDocument', txCtx: ctx, args }); }),
            anchorContentRoot: vi.fn(async (ctx: unknown, ...args: unknown[]) => { invoked.push({ circuit: 'anchorContentRoot', txCtx: ctx, args }); })
        }
    };
    const contracts = fakeScope({
        txCtx,
        afterCalls: providers => expect(providers).toBe(PROVIDERS),
        answer: { public: { txId: 'id-batch', txHash: '0xbatch', status: 'SucceedEntirely' } }
    });
    return { invoked, txCtx, found, contracts };
}

describe('batchCallsOf', () => {
    it('names each circuit, gives missing args as an empty list and keeps only a before hook that is a function', () => {
        const before = () => {};
        const calls = [
            { circuitId: 'attest', args: [1, 2], before },
            { circuitId: 'retract', args: null },
            { circuitId: 'bindDocument', before: 'not a function' as unknown as () => void }
        ];
        expect(batchCallsOf(calls)).toEqual([
            { circuit: 'attest', args: [1, 2], before },
            { circuit: 'retract', args: [] },
            { circuit: 'bindDocument', args: [] }
        ]);
        expect(batchCallsOf(calls)[2]).not.toHaveProperty('before');
    });
});

describe('landedHeight', () => {
    test('a height the SDK reported is kept, anything else is no height', () => {
        expect(landedHeight({ blockHeight: 0 })).toBe(0);
        expect(landedHeight({ blockHeight: 2_415_919 })).toBe(2_415_919);
        expect(landedHeight({ blockHeight: 7n })).toBe(7);
        for (const none of [undefined, null, '', ' ', false, [], -1, 1.5, NaN]) {
            expect(landedHeight({ blockHeight: none })).toBeNull();
        }
        expect(landedHeight(undefined)).toBeNull();
    });
});

describe('runBatchInScope', () => {
    test('hands out the private state after the last call, before the scope proves or sends, and keeps the option from the SDK', async () => {
        const states = [{ n: 1 }, { n: 2 }];
        let builtCalls = 0;
        const txCtx = { getLastUnsubmittedCallTxDataToTransact: () => (builtCalls === 0 ? undefined : [{ private: { nextPrivateState: states[builtCalls - 1] } }]) };
        const found = { callTx: { attest: vi.fn(async () => { builtCalls++; }), bindDocument: vi.fn(async () => { builtCalls++; }) } };
        const order: string[] = [];
        const contracts = fakeScope({
            txCtx,
            afterCalls: (_providers, options) => { order.push('submit'); expect(options).not.toHaveProperty('onPrivateState'); }
        });
        const seen: unknown[] = [];
        await runBatchInScope(contracts, PROVIDERS, found, [{ circuit: 'attest', args: [] }, { circuit: 'bindDocument', args: [] }], ADDR, {},
            { onPrivateState: (state: unknown) => { seen.push(state); order.push('state'); } });
        expect(seen).toEqual([{ n: 2 }]);
        expect(order).toEqual(['state', 'submit']);
    });

    test('runs every call in order with the shared txCtx and maps the finalized result', async () => {
        const { invoked, txCtx, found, contracts } = makeFakes();
        const calls = [
            { circuit: 'attest', args: ['a1', 'a2'] },
            { circuit: 'bindDocument', args: ['b1'] },
            { circuit: 'anchorContentRoot', args: [] }
        ];

        const out = await runBatchInScope(contracts, PROVIDERS, found, calls, ADDR);

        expect(out).toEqual({
            txId: 'id-batch',
            txHash: '0xbatch',
            blockHeight: null,
            onChainStatus: 'SucceedEntirely',
            circuits: ['attest', 'bindDocument', 'anchorContentRoot']
        });
        expect(contracts.withContractScopedTransaction).toHaveBeenCalledTimes(1);
        // Ordered, and every call got the SAME txCtx as first arg (the batching overload).
        expect(invoked.map(i => i.circuit)).toEqual(['attest', 'bindDocument', 'anchorContentRoot']);
        for (const i of invoked) expect(i.txCtx).toBe(txCtx);
        expect(invoked[0].args).toEqual(['a1', 'a2']);
        expect(invoked[1].args).toEqual(['b1']);
        expect(invoked[2].args).toEqual([]);
        // Scope name carries the joined circuit list.
        const options = contracts.withContractScopedTransaction.mock.calls[0][2];
        expect(options).toEqual({ scopeName: 'batch:attest+bindDocument+anchorContentRoot' });
    });

    test('hands recipient keys to the scope, next to its name', async () => {
        const { found, contracts } = makeFakes();
        const keys = new Map([['c1'.repeat(32), 'e1'.repeat(32)]]);
        await runBatchInScope(contracts, PROVIDERS, found, [{ circuit: 'attest', args: [] }], ADDR, {}, { additionalCoinEncPublicKeyMappings: keys });
        expect(contracts.withContractScopedTransaction.mock.calls[0][2])
            .toEqual({ scopeName: 'batch:attest', additionalCoinEncPublicKeyMappings: keys });
    });

    test('rejects an empty calls array without touching the SDK', async () => {
        const { found, contracts } = makeFakes();
        await expect(runBatchInScope(contracts, PROVIDERS, found, [], ADDR))
            .rejects.toThrow(/non-empty array/);
        expect(contracts.withContractScopedTransaction).not.toHaveBeenCalled();
    });

    test('rejects an unknown circuit BEFORE opening the scope', async () => {
        const { found, contracts } = makeFakes();
        await expect(runBatchInScope(contracts, PROVIDERS, found, [
            { circuit: 'attest', args: [] },
            { circuit: 'noSuchCircuit', args: [] }
        ], ADDR)).rejects.toThrow(/Circuit 'noSuchCircuit' not found on contract at 0xCONTRACT/);
        // Validation is pre-scope: nothing was invoked, no scope was opened.
        expect(contracts.withContractScopedTransaction).not.toHaveBeenCalled();
        expect(found.callTx.attest).not.toHaveBeenCalled();
    });

    test('clear error when the SDK lacks withContractScopedTransaction', async () => {
        const { found } = makeFakes();
        await expect(runBatchInScope({}, PROVIDERS, found, [{ circuit: 'attest', args: [] }], ADDR))
            .rejects.toThrow(/withContractScopedTransaction not found/);
    });

    test('a throwing call propagates out of the scope (SDK discards unsubmitted calls)', async () => {
        const { found, contracts } = makeFakes();
        (found.callTx.bindDocument as any).mockRejectedValueOnce(new Error('proof failed'));
        await expect(runBatchInScope(contracts, PROVIDERS, found, [
            { circuit: 'attest', args: [] },
            { circuit: 'bindDocument', args: [] }
        ], ADDR)).rejects.toThrow(/proof failed/);
    });

    test('missing public tx data maps to empty strings, which the submitter fails as MALFORMED_RESULT', async () => {
        const { found } = makeFakes();
        const contracts = fakeScope({ answer: {} });
        const out = await runBatchInScope(contracts, PROVIDERS, found, [{ circuit: 'attest', args: [] }], ADDR);
        expect(out).toEqual({ txId: '', txHash: '', onChainStatus: '', blockHeight: null, circuits: ['attest'] });
    });

    test('invokes a call entry\'s before() hook immediately before ITS callTx, in call order', async () => {
        const { found, contracts } = makeFakes();
        const sequence: string[] = [];
        (found.callTx.attest as any).mockImplementation(async () => { sequence.push('call:attest'); });
        (found.callTx.bindDocument as any).mockImplementation(async () => { sequence.push('call:bindDocument'); });
        (found.callTx.anchorContentRoot as any).mockImplementation(async () => { sequence.push('call:anchorContentRoot'); });

        await runBatchInScope(contracts, PROVIDERS, found, [
            { circuit: 'attest', args: [], before: () => sequence.push('before:attest') },
            { circuit: 'bindDocument', args: [] }, // no hook: untouched
            { circuit: 'anchorContentRoot', args: [], before: () => sequence.push('before:anchorContentRoot') }
        ], ADDR);

        expect(sequence).toEqual([
            'before:attest', 'call:attest',
            'call:bindDocument',
            'before:anchorContentRoot', 'call:anchorContentRoot'
        ]);
    });

    test('before() hooks drive a mutable witness holder deterministically (batch proof rebinding)', async () => {
        const { found, contracts } = makeFakes();
        const holder: { current?: string } = {};
        const seenAtCallTime: Array<string | undefined> = [];
        (found.callTx.attest as any).mockImplementation(async () => { seenAtCallTime.push(holder.current); });

        await runBatchInScope(contracts, PROVIDERS, found, [
            { circuit: 'attest', args: [], before: () => { holder.current = 'proof-A'; } },
            { circuit: 'attest', args: [], before: () => { holder.current = 'proof-B'; } },
            { circuit: 'attest', args: [], before: () => { holder.current = undefined; } }
        ], ADDR);

        expect(seenAtCallTime).toEqual(['proof-A', 'proof-B', undefined]);
    });

    test('a throwing before() hook aborts inside the scope before its callTx runs', async () => {
        const { found, contracts } = makeFakes();
        await expect(runBatchInScope(contracts, PROVIDERS, found, [
            { circuit: 'attest', args: [] },
            { circuit: 'bindDocument', args: [], before: () => { throw new Error('bad proof holder'); } }
        ], ADDR)).rejects.toThrow(/bad proof holder/);
        expect(found.callTx.attest).toHaveBeenCalledTimes(1);
        expect(found.callTx.bindDocument).not.toHaveBeenCalled();
    });

    test('wraps the proof provider so an inverted two-call batch proves in call order', async () => {
        const attest = { actions: [{ entryPoint: 'attest' }] };
        const bind = { actions: [{ entryPoint: 'bindDocument' }] };
        const tx: any = { intents: new Map<number, any>([[4, bind], [9, attest]]) };
        const proveTx = vi.fn(async () => 'proven');
        const providers = withProver(proveTx, { other: 'stuff' });
        let scopeProviders: any;
        const contracts = fakeScope({ afterCalls: p => { scopeProviders = p; } });
        const found = { callTx: { attest: vi.fn(async () => { }), bindDocument: vi.fn(async () => { }) } };

        await runBatchInScope(contracts, providers, found, [
            { circuit: 'attest', args: [] },
            { circuit: 'bindDocument', args: [] }
        ], ADDR);

        // The scope got a shallow copy with a wrapped proof provider; the rest
        // of the bundle is untouched.
        expect(scopeProviders).not.toBe(providers);
        expect(scopeProviders.other).toBe('stuff');
        expect(scopeProviders.proofProvider).not.toBe(providers.proofProvider);

        // Proving through the wrapper reorders the segment ids into call order
        // (attest gets the smaller id), then delegates to the real provider.
        await expect(scopeProviders.proofProvider.proveTx({ era: 'v9', tx })).resolves.toBe('proven');
        expect(proveTx).toHaveBeenCalledWith({ era: 'v9', tx });
        expect(tx.intents.get(4)).toBe(attest);
        expect(tx.intents.get(9)).toBe(bind);
    });

    test('same-name calls prove in build order, read from the segment id each call got', async () => {
        const built: number[] = [17, 3, 55];
        let last: number | undefined;
        const txCtx = {
            getLastUnsubmittedCallTxDataToTransact: () =>
                [{ private: { unprovenTx: { era: 'v9', tx: { intents: new Map([[last, { actions: [{ entryPoint: 'attest' }] }]]) } } } }]
        };
        const byId = new Map(built.map(id => [id, { actions: [{ entryPoint: 'attest' }], id }]));
        // The merged map comes back in no fixed order.
        const tx: any = { intents: new Map([55, 17, 3].map(id => [id, byId.get(id)])) };
        const contracts = fakeScope({ txCtx, afterCalls: p => p.proofProvider.proveTx({ era: 'v9', tx }) });
        let n = 0;
        const found = { callTx: { attest: vi.fn(async () => { last = built[n++]; }) } };
        const providers = withProver(vi.fn(async () => 'proven'));

        await runBatchInScope(contracts, providers, found, [
            { circuit: 'attest', args: [] }, { circuit: 'attest', args: [] }, { circuit: 'attest', args: [] }
        ], ADDR);

        // The first built call gets the smallest id, the last built the largest.
        expect(tx.intents.get(3).id).toBe(17);
        expect(tx.intents.get(17).id).toBe(3);
        expect(tx.intents.get(55).id).toBe(55);
    });

    test('lastCallSegmentId is NaN without exactly one intent', () => {
        expect(lastCallSegmentId({}, fakeTxCodec)).toBeNaN();
        const two = { getLastUnsubmittedCallTxDataToTransact: () => [{ private: { unprovenTx: { era: 'v9', tx: { intents: new Map([[1, {}], [2, {}]]) } } } }] };
        expect(lastCallSegmentId(two, fakeTxCodec)).toBeNaN();
    });

    // ---- segment order ----------------------------------------------------

    test('an 8-call batch is ordered in one build', async () => {
        const circuits = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'];
        // Worst-case layout: ids fully inverted relative to call order.
        const layout: Array<[number, string]> = circuits.map((ep, i) => [80 - i * 10, ep]);
        let provenTx: any;
        const contracts = fakeScope({
            afterCalls: async p => {
                provenTx = { intents: new Map(layout.map(([id, ep]) => [id, { actions: [{ entryPoint: ep }] }])) };
                await p.proofProvider.proveTx({ era: 'v9', tx: provenTx });
            },
            answer: { public: { txHash: '0x8call', status: 'SucceedEntirely' } }
        });
        const found = { callTx: Object.fromEntries(circuits.map(c => [c, vi.fn(async () => { })])) };
        const providers = withProver(vi.fn(async () => 'proven'));

        const out = await runBatchInScope(contracts, providers, found, circuits.map(c => ({ circuit: c, args: [] })), ADDR);

        expect(out.txHash).toBe('0x8call');
        expect(contracts.withContractScopedTransaction).toHaveBeenCalledTimes(1);
        // Ids permuted so ascending order equals call order.
        const idsAsc = [...provenTx.intents.keys()].sort((a: number, b: number) => a - b);
        expect(idsAsc.map((id: number) => provenTx.intents.get(id).actions[0].entryPoint)).toEqual(circuits);
    });
});
