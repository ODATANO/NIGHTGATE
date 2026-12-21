/** src/shared/batch-segment-order.mts: the segment order of a batch and the proof-provider wrapper, on fake transactions. */

import type { ProofProvider, UnprovenTx } from '@midnightntwrk/midnight-js-types';
import {
    callSegments,
    BatchCausalityError,
    findCausalityViolation,
    parseBatchCallStages,
    orderBatchSegments,
    withOrderedBatchSegments,
    type IntentsTx
} from '../../src/shared/batch-segment-order.mjs';
import { useFakeTxCodec } from '../fixtures/fake-tx-codec';

useFakeTxCodec();

/** A proof provider double. The wrapper only calls `proveTx`. */
function prover<T extends { proveTx: (...args: any[]) => Promise<unknown> }>(double: T): T & Pick<ProofProvider, 'proveTx'> {
    return double as T & Pick<ProofProvider, 'proveTx'>;
}

function intentFor(circuit: string | Uint8Array) {
    return { actions: [{ entryPoint: circuit }] };
}

/** An intent whose call has the given stages. `partitionTranscripts` picks them by gas cost,
 *  so one circuit is 'g' on a small contract state and 'f' on a large one. */
function stagedIntent(circuit: string, stages: 'g' | 'f' | 'gf') {
    return {
        actions: [{
            entryPoint: circuit,
            guaranteedTranscript: stages.includes('g') ? { gas: { computeTime: 5_150_000_000n } } : undefined,
            fallibleTranscript: stages.includes('f') ? { gas: { computeTime: 6_040_000_000n } } : undefined
        }]
    };
}

function txWithIntents(entries: Array<[number, any]>) {
    return { intents: new Map(entries) } as any;
}

describe('orderBatchSegments', () => {
    test('reassigns the existing segment ids, ascending, in call order', () => {
        const attest = intentFor('attest');
        const bind = intentFor('bindDocument');
        const root = intentFor('anchorContentRoot');
        // Randomized: root got the smallest id, attest the largest.
        const tx = txWithIntents([[7, root], [23, attest], [11, bind]]);

        const ordered = orderBatchSegments(tx, ['attest', 'bindDocument', 'anchorContentRoot']);

        expect(ordered).toBe(true);
        // Same id set, reassigned: attest -> 7, bind -> 11, root -> 23.
        expect(Array.from(tx.intents.entries()).sort((a: any, b: any) => a[0] - b[0]))
            .toEqual([[7, attest], [11, bind], [23, root]]);
    });

    test('decodes Uint8Array entryPoints', () => {
        const enc = new TextEncoder();
        const attest = intentFor(enc.encode('attest'));
        const bind = intentFor(enc.encode('bindDocument'));
        const tx = txWithIntents([[4, bind], [9, attest]]);

        expect(orderBatchSegments(tx, ['attest', 'bindDocument'])).toBe(true);
        expect(tx.intents.get(4)).toBe(attest);
        expect(tx.intents.get(9)).toBe(bind);
    });

    test('leaves unmatched intents (e.g. a foreign segment) untouched', () => {
        const attest = intentFor('attest');
        const bind = intentFor('bindDocument');
        const foreign = intentFor('somethingElse');
        const tx = txWithIntents([[3, foreign], [8, bind], [5, attest]]);

        expect(orderBatchSegments(tx, ['attest', 'bindDocument'])).toBe(true);
        expect(tx.intents.get(3)).toBe(foreign); // untouched id
        expect(tx.intents.get(5)).toBe(attest);
        expect(tx.intents.get(8)).toBe(bind);
    });

    test('duplicate circuit names are consumed pairwise (ids still ascend)', () => {
        const first = intentFor('attest');
        const second = intentFor('attest');
        const tx = txWithIntents([[20, first], [6, second]]);

        expect(orderBatchSegments(tx, ['attest', 'attest'])).toBe(true);
        const ids = Array.from(tx.intents.keys()).sort((a: any, b: any) => a - b);
        expect(ids).toEqual([6, 20]);
        expect(new Set(tx.intents.values())).toEqual(new Set([first, second]));
    });

    test('same-name calls keep their build order when the build-time segment ids are known', () => {
        const init1 = intentFor('initialiseField');
        const init2 = intentFor('initialiseField');
        const init3 = intentFor('initialiseField');
        const reg = intentFor('register');
        // Merged map order is neither build order nor ascending.
        const tx = txWithIntents([[40, init3], [12, reg], [90, init1], [7, init2]]);

        const ok = orderBatchSegments(tx, ['register', 'initialiseField', 'initialiseField', 'initialiseField'],
            { segmentIds: [12, 90, 7, 40] });

        expect(ok).toBe(true);
        expect(tx.intents.get(7)).toBe(reg);
        expect(tx.intents.get(12)).toBe(init1);
        expect(tx.intents.get(40)).toBe(init2);
        expect(tx.intents.get(90)).toBe(init3);
    });

    test('a call whose segment the SDK moved on an id collision keeps its build order', () => {
        const reg = intentFor('register');
        const init1 = intentFor('initialiseField');
        const init2 = intentFor('initialiseField');
        // init2 was built on id 7 too; the merge moved it to 55.
        const tx = txWithIntents([[55, init2], [12, reg], [7, init1]]);

        const ok = orderBatchSegments(tx, ['register', 'initialiseField', 'initialiseField'], { segmentIds: [12, 7, 7] });

        expect(ok).toBe(true);
        expect(tx.intents.get(7)).toBe(reg);
        expect(tx.intents.get(12)).toBe(init1);
        expect(tx.intents.get(55)).toBe(init2);
    });

    test('segment ids that do not fit the calls fall back to matching by name', () => {
        const attest = intentFor('attest');
        const bind = intentFor('bindDocument');
        const tx = txWithIntents([[4, bind], [9, attest]]);

        expect(orderBatchSegments(tx, ['attest', 'bindDocument'], { segmentIds: [9, NaN] })).toBe(true);
        expect(tx.intents.get(4)).toBe(attest);
        expect(tx.intents.get(9)).toBe(bind);
    });

    test('mismatch (missing intent for a listed circuit) leaves the map unchanged', () => {
        const attest = intentFor('attest');
        const tx = txWithIntents([[5, attest]]);
        const before = tx.intents;

        expect(orderBatchSegments(tx, ['attest', 'bindDocument'])).toBe(false);
        expect(tx.intents).toBe(before);
        expect(tx.intents.get(5)).toBe(attest);
    });

    test('no-ops on missing intents map and on single-call batches', () => {
        expect(orderBatchSegments({} as any, ['a', 'b'])).toBe(false);
        expect(orderBatchSegments({ intents: undefined } as any, ['a', 'b'])).toBe(false);
        const single = txWithIntents([[5, intentFor('attest')]]);
        expect(orderBatchSegments(single, ['attest'])).toBe(false);
    });
});

describe('findCausalityViolation', () => {
    test('flags a fallible call that has a guaranteed call behind it', () => {
        // The 1010/188 shape: attest goes fallible once the vault fills,
        // its dependents stay guaranteed, and the ledger rejects the batch.
        const tx = txWithIntents([
            [10, stagedIntent('attest', 'f')],
            [20, stagedIntent('anchorContentRoot', 'g')],
            [30, stagedIntent('bindDocument', 'g')]
        ]);

        const violation = findCausalityViolation(tx);

        expect(violation).toMatch(/'attest' \(segment 10\) carries a FALLIBLE/);
        expect(violation).toMatch(/'anchorContentRoot' \(segment 20\) behind it carries a GUARANTEED/);
    });

    test('accepts the same calls when the fallible one is LAST', () => {
        const tx = txWithIntents([
            [10, stagedIntent('anchorContentRoot', 'g')],
            [20, stagedIntent('bindDocument', 'f')]
        ]);
        expect(findCausalityViolation(tx)).toBeNull();
    });

    test('accepts an all-fallible batch (nothing guaranteed can be starved)', () => {
        const tx = txWithIntents([
            [10, stagedIntent('attest', 'f')],
            [20, stagedIntent('anchorContentRoot', 'f')]
        ]);
        expect(findCausalityViolation(tx)).toBeNull();
    });

    test('a call carrying BOTH stages still starves a later guaranteed call', () => {
        const tx = txWithIntents([
            [10, stagedIntent('attest', 'gf')],
            [20, stagedIntent('bindDocument', 'g')]
        ]);
        expect(findCausalityViolation(tx)).toMatch(/FALLIBLE/);
    });

    test('judges by APPLY order (ascending segment id), not map order', () => {
        // Same calls, inserted the other way round: the fallible call ends up
        // LAST in apply order, so this batch is fine.
        const tx = txWithIntents([
            [30, stagedIntent('bindDocument', 'f')],
            [10, stagedIntent('anchorContentRoot', 'g')]
        ]);
        expect(findCausalityViolation(tx)).toBeNull();
    });

    test('fails OPEN when the SDK exposes no transcripts', () => {
        const tx = txWithIntents([[10, intentFor('attest')], [20, intentFor('bindDocument')]]);
        expect(findCausalityViolation(tx)).toBeNull();
    });

    test('ignores intents without a contract call (fee/dust segments)', () => {
        const tx = txWithIntents([
            [1, { actions: [] }],
            [10, stagedIntent('attest', 'f')]
        ]);
        expect(findCausalityViolation(tx)).toBeNull();
    });
});

/** Stands for the handle midnight-js hands to `proveTx` for a ledger 9 transaction. */
const v9 = (tx: unknown) => ({ era: 'v9', tx }) as unknown as UnprovenTx;

describe('withOrderedBatchSegments', () => {
    test('reorders before delegating and passes all arguments through', async () => {
        const attest = intentFor('attest');
        const bind = intentFor('bindDocument');
        const tx = txWithIntents([[4, bind], [9, attest]]);
        const seen: any[] = [];
        const provider = prover({
            proveTx: vi.fn(async (t: any, cfg: unknown) => { seen.push([t, cfg]); return 'proven'; })
        });

        const wrapped = withOrderedBatchSegments(provider, ['attest', 'bindDocument']);
        const out = await wrapped.proveTx(v9(tx), { zk: 'config' });

        expect(out).toBe('proven');
        expect(seen).toEqual([[v9(tx), { zk: 'config' }]]);
        expect(tx.intents.get(4)).toBe(attest); // reordered before the delegate saw it
        expect(tx.intents.get(9)).toBe(bind);
    });

    test('reports the order to its caller and writes nothing to the console', async () => {
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => { });
        try {
            const provider = prover({ proveTx: vi.fn(async () => 'proven') });
            const reports: any[] = [];
            const tx = txWithIntents([[9, intentFor('bindDocument')], [4, intentFor('attest')]]);
            await withOrderedBatchSegments(provider, ['attest', 'bindDocument'], { report: (event: unknown) => reports.push(event) }).proveTx(v9(tx));
            expect(reports).toHaveLength(1);
            expect(reports[0]).toMatchObject({ step: 'ordered', stageGrouped: false });
            expect(reports[0].before).toMatch(/^bindDocument=9\S* attest=4/);
            expect(reports[0].after).toMatch(/^attest=4\S* bindDocument=9/);

            // Without a callback the batch is ordered just the same, in silence.
            const silent = txWithIntents([[9, intentFor('bindDocument')], [4, intentFor('attest')]]);
            await withOrderedBatchSegments(provider, ['attest', 'bindDocument']).proveTx(v9(silent));
            expect(provider.proveTx).toHaveBeenCalledTimes(2);
            expect(consoleLog).not.toHaveBeenCalled();
        } finally {
            consoleLog.mockRestore();
        }
    });

    test('the preflight sees the ordered transaction and its error stops the proof', async () => {
        const attest = intentFor('attest');
        const bind = intentFor('bindDocument');
        const tx = txWithIntents([[4, bind], [9, attest]]);
        const provider = prover({ proveTx: vi.fn(async () => 'proven') });
        const preflight = vi.fn(async (t: any) => {
            expect(t.intents.get(4)).toBe(attest);
            throw new Error('runs out of gas on the ledger');
        });

        const wrapped = withOrderedBatchSegments(provider, ['attest', 'bindDocument'], {}, preflight);

        await expect(wrapped.proveTx(v9(tx))).rejects.toThrow(/runs out of gas/);
        expect(preflight).toHaveBeenCalledTimes(1);
        expect(provider.proveTx).not.toHaveBeenCalled();
    });

    test('a throwing intents surface aborts BEFORE proving (fail-closed)', async () => {
        const evil = { get intents() { throw new Error('wasm boundary says no'); } };
        const provider = prover({ proveTx: vi.fn(async (_tx: unknown) => 'proven') });

        const wrapped = withOrderedBatchSegments(provider, ['a', 'b']);

        await expect(wrapped.proveTx(v9(evil)))
            .rejects.toThrow(/wasm boundary says no.*aborting before proving/s);
        expect(provider.proveTx).not.toHaveBeenCalled();
    });

    test('an intent mismatch aborts BEFORE proving (fail-closed)', async () => {
        const provider = prover({ proveTx: vi.fn(async () => 'ok') });
        const wrapped = withOrderedBatchSegments(provider, ['a', 'b']);

        await expect(wrapped.proveTx(v9(txWithIntents([[1, intentFor('a')]]))))
            .rejects.toThrow(/could not match.*aborting before proving/s);
        expect(provider.proveTx).not.toHaveBeenCalled();
    });

    test('a causality violation aborts BEFORE proving (no proof, no submit)', async () => {
        const provider = prover({ proveTx: vi.fn(async () => 'proven') });
        const tx = txWithIntents([
            [20, stagedIntent('anchorContentRoot', 'g')],
            [10, stagedIntent('attest', 'f')]
        ]);

        const wrapped = withOrderedBatchSegments(provider, ['attest', 'anchorContentRoot']);

        await expect(wrapped.proveTx(v9(tx)))
            .rejects.toThrow(/violates the ledger's causality constraint.*FALLIBLE.*Aborted before proving/s);
        expect(provider.proveTx).not.toHaveBeenCalled();
    });

    test('a batch whose calls are all guaranteed proves normally', async () => {
        const provider = prover({ proveTx: vi.fn(async () => 'proven') });
        const tx = txWithIntents([
            [20, stagedIntent('anchorContentRoot', 'g')],
            [10, stagedIntent('attest', 'g')]
        ]);

        const wrapped = withOrderedBatchSegments(provider, ['attest', 'anchorContentRoot']);

        await expect(wrapped.proveTx(v9(tx))).resolves.toBe('proven');
        expect(provider.proveTx).toHaveBeenCalledTimes(1);
    });

    test('single-call batches skip ordering and delegate', async () => {
        const provider = prover({ proveTx: vi.fn(async () => 'ok') });
        const wrapped = withOrderedBatchSegments(provider, ['a']);

        await expect(wrapped.proveTx(v9(txWithIntents([[1, intentFor('a')]])))).resolves.toBe('ok');
        expect(provider.proveTx).toHaveBeenCalledTimes(1);
    });

    test('a ledger 8 payload is refused before proving', async () => {
        const provider = prover({ proveTx: vi.fn(async () => 'proven') });
        await expect(withOrderedBatchSegments(provider, ['a', 'b']).proveTx({ era: 'v8', tx: {} } as unknown as UnprovenTx))
            .rejects.toThrow(/expected a ledger 9 transaction/);
        expect(provider.proveTx).not.toHaveBeenCalled();
    });

    test('preserves the rest of the provider surface via the prototype chain', () => {
        const provider = prover({ proveTx: async () => 'x', somethingElse: () => 42 });
        const wrapped = withOrderedBatchSegments(provider, ['a', 'b']);
        expect(wrapped.somethingElse()).toBe(42);
        expect(wrapped.proveTx).not.toBe(provider.proveTx);
    });
});

describe('orderBatchSegments with independentCalls: stage grouping', () => {
    // On a grown vault the same circuit lands in different stages for
    // different claim keys, so call order alone violates causality.
    function cart(stages: Array<'g' | 'f' | 'gf'>) {
        const names = ['proveFieldMembership', 'proveFieldPredicate', 'proveFieldPredicate', 'proveFieldPredicate', 'proveFieldPredicate'];
        const intents = names.map((n, i) => stagedIntent(n, stages[i]));
        // Randomized ids, deliberately not in call order.
        const ids = [50, 10, 40, 20, 30];
        return { tx: txWithIntents(intents.map((it, i) => [ids[i], it] as [number, any])), names, intents };
    }
    const applyOrder = (tx: any) => Array.from(tx.intents.entries()).sort((a: any, b: any) => a[0] - b[0]).map((e: any) => e[1]);

    test('g,g,f,g,f in call order is refused; grouped it is guaranteed-first and passes', () => {
        const { tx, names } = cart(['g', 'g', 'f', 'g', 'f']);
        expect(orderBatchSegments(tx, names)).toBe(true);
        expect(findCausalityViolation(tx)).toMatch(/FALLIBLE/);

        const { tx: tx2, intents: intents2 } = cart(['g', 'g', 'f', 'g', 'f']);
        expect(orderBatchSegments(tx2, names, { independentCalls: true })).toBe(true);
        expect(findCausalityViolation(tx2)).toBeNull();
        // membership, predicate#1, predicate#3 (all g) first, then #2 and #4 (f), call order within a group
        expect(applyOrder(tx2)).toEqual([intents2[0], intents2[1], intents2[3], intents2[2], intents2[4]]);
    });

    test('g,g,g,f,g grouped: the single fallible claim moves last', () => {
        const { tx, names, intents } = cart(['g', 'g', 'g', 'f', 'g']);
        expect(orderBatchSegments(tx, names, { independentCalls: true })).toBe(true);
        expect(findCausalityViolation(tx)).toBeNull();
        expect(applyOrder(tx)).toEqual([intents[0], intents[1], intents[2], intents[4], intents[3]]);
    });

    test('an all-guaranteed cart keeps call order under grouping', () => {
        const { tx, names, intents } = cart(['g', 'g', 'g', 'g', 'g']);
        expect(orderBatchSegments(tx, names, { independentCalls: true })).toBe(true);
        expect(applyOrder(tx)).toEqual(intents);
    });

    test('orderedPrefix pins a leading dependency (in-batch anchor) even when it carries a fallible transcript', () => {
        const anchor = stagedIntent('anchorContentRoot', 'gf');
        const p1 = stagedIntent('proveFieldPredicate', 'g');
        const p2 = stagedIntent('proveFieldPredicate', 'f');
        const tx = txWithIntents([[30, p2], [10, anchor], [20, p1]]);
        expect(orderBatchSegments(tx, ['anchorContentRoot', 'proveFieldPredicate', 'proveFieldPredicate'], { independentCalls: true, orderedPrefix: 1 })).toBe(true);
        // anchor stays first (dependency), the rest is grouped; the anchor's
        // fallible part then starves p1, which is the real, unfixable case.
        expect(applyOrder(tx)).toEqual([anchor, p1, p2]);
        expect(findCausalityViolation(tx)).toMatch(/'anchorContentRoot' \(segment 10\)/);
    });

    test('without independentCalls a dependent batch keeps call order regardless of stages', () => {
        const attest = stagedIntent('attest', 'f');
        const anchor = stagedIntent('anchorContentRoot', 'g');
        const tx = txWithIntents([[20, anchor], [10, attest]]);
        expect(orderBatchSegments(tx, ['attest', 'anchorContentRoot'], {})).toBe(true);
        expect(applyOrder(tx)).toEqual([attest, anchor]);
    });

    test('stages are read per intent, so unknown transcripts count as guaranteed-only (fail-open like the check)', () => {
        const a = intentFor('a');
        const b = stagedIntent('b', 'f');
        const tx = txWithIntents([[1, b], [2, a]]);
        expect(orderBatchSegments(tx, ['b', 'a'], { independentCalls: true })).toBe(true);
        expect(applyOrder(tx)).toEqual([a, b]);
    });
});

describe('withOrderedBatchSegments: grouping and the structured refusal', () => {
    test('independentCalls turns a refused cart into a proven one', async () => {
        const provider = prover({ proveTx: vi.fn(async () => 'proven') });
        const names = ['proveFieldMembership', 'proveFieldPredicate', 'proveFieldPredicate'];
        // Same-named calls are picked in map-encounter order: the fallible
        // predicate comes first, so call order yields g,f,g (refused).
        const mk = () => txWithIntents([[2, stagedIntent('proveFieldPredicate', 'f')], [1, stagedIntent('proveFieldMembership', 'g')], [3, stagedIntent('proveFieldPredicate', 'g')]]);

        await expect(withOrderedBatchSegments(provider, names).proveTx(v9(mk()))).rejects.toThrow(/causality/);
        expect(provider.proveTx).not.toHaveBeenCalled();
        await expect(withOrderedBatchSegments(provider, names, { independentCalls: true }).proveTx(v9(mk()))).resolves.toBe('proven');
        expect(provider.proveTx).toHaveBeenCalledTimes(1);
    });

    test('the refusal carries code + per-call stages, in the error and in the message', async () => {
        const provider = prover({ proveTx: vi.fn(async () => 'proven') });
        const tx = txWithIntents([[20, stagedIntent('anchorContentRoot', 'g')], [10, stagedIntent('attest', 'f')]]);
        let err: any;
        try { await withOrderedBatchSegments(provider, ['attest', 'anchorContentRoot']).proveTx(v9(tx)); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(BatchCausalityError);
        expect(err.code).toBe('BATCH_CAUSALITY_VIOLATION');
        expect(err.calls).toEqual([
            { name: 'attest', segId: 10, stages: 'f:6.04G' },
            { name: 'anchorContentRoot', segId: 20, stages: 'g:5.15G' }
        ]);
        expect(err.message).toMatch(/Stages in apply order: attest=10\[f:6\.04G\] anchorContentRoot=20\[g:5\.15G\]$/);
        expect(provider.proveTx).not.toHaveBeenCalled();
    });
});

describe('parseBatchCallStages', () => {
    it('reads the call list back out of a message, also one an SDK wrapped, and stops at the first other word', () => {
        const calls = [{ name: 'attest', segId: 1158, stages: 'f:6.04G' }, { name: 'anchorContentRoot', segId: 1159, stages: 'g:5.3G' }];
        const own = new BatchCausalityError("batch [attest+anchorContentRoot] violates the ledger's causality constraint: x. Stages in apply order: attest=1158[f:6.04G] anchorContentRoot=1159[g:5.3G]", calls);
        expect(parseBatchCallStages("Unexpected error submitting scoped transaction 'batch': " + own.message)).toEqual(calls);
        expect(parseBatchCallStages('Stages in apply order: attest=1158[f:6.04G] then more text')).toEqual([calls[0]]);
        expect(parseBatchCallStages('nothing here')).toEqual([]);
    });
});

describe('callSegments', () => {
    const tx = (entries: Array<[number, string | null]>) => ({
        intents: new Map(entries.map(([seg, name]) => [seg, { actions: name ? [{ entryPoint: name, guaranteedTranscript: {} }] : [] }]))
    }) as unknown as IntentsTx;
    it('groups call names by segment and skips intents without a call', () => {
        const segs = callSegments(tx([[2, 'bindDocument'], [1, 'attest'], [3, null]]));
        expect(segs).toEqual([{ segment: 1, calls: ['attest'] }, { segment: 2, calls: ['bindDocument'] }]);
    });
    it('is undefined for a single call', () => {
        expect(callSegments(tx([[1, 'attest']]))).toBeUndefined();
    });
});
