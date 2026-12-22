// The shape rules the sponsor and the client share. The sponsor's own limits are tested with the worker.

import { describe, it, expect } from 'vitest';
import {
    amountOf, deserializeProven, offerNonEmpty, shieldedTransferShape, swapHalfShape, unshieldedTransferShape, type InspectedTx
} from '../../srv/midnight/transaction-shapes';
import { offerBalance } from '../fixtures/ledger-balance';

const refuse = (why: string): never => { throw new Error(why); };
const A = 'a1'.repeat(32);
const B = 'b2'.repeat(32);

describe('offerNonEmpty', () => {
    it('counts transient coins: an offer that holds only those is checked like any other', () => {
        expect(offerNonEmpty({ inputs: [], outputs: [], transients: [{}], deltas: new Map() })).toBe(true);
        expect(offerNonEmpty({ inputs: [], outputs: [], transients: [], deltas: new Map() })).toBe(false);
    });

    it('takes an empty list as empty and anything it cannot read as not empty', () => {
        expect(offerNonEmpty(undefined)).toBe(false);
        expect(offerNonEmpty({ spends: [], registrations: [] })).toBe(false);
        expect(offerNonEmpty({ spends: 'x' })).toBe(true);
        expect(offerNonEmpty({ unknown: [] })).toBe(true);
    });
});

describe('amountOf', () => {
    it('reads whole numbers in any of the forms a value arrives in, and nothing else', () => {
        expect([amountOf(5n), amountOf(5), amountOf('5'), amountOf(-3n)]).toEqual([5n, 5n, 5n, -3n]);
        expect([amountOf(1.5), amountOf('ten'), amountOf('-3'), amountOf(undefined)]).toEqual([null, null, null, null]);
    });
});

describe('deserializeProven', () => {
    const ledgerWith = (accepts: string | null) => ({
        Transaction: {
            deserialize: (_s: string, _p: string, binding: string) => {
                if (binding === accepts) return { binding };
                throw new Error(`no ${binding}`);
            }
        }
    }) as unknown as Parameters<typeof deserializeProven>[0];

    it('reads a bound transaction first, then an unbound one, and names each failure in order', () => {
        expect(deserializeProven(ledgerWith('binding'), new Uint8Array(1))).toMatchObject({ bound: true });
        expect(deserializeProven(ledgerWith('pre-binding'), new Uint8Array(1))).toMatchObject({ bound: false });
        expect(deserializeProven(ledgerWith(null), new Uint8Array(1))).toEqual({ failures: [['binding', 'no binding'], ['pre-binding', 'no pre-binding']] });
    });
});

describe('swapHalfShape', () => {
    const half = (deltas: Array<[string, bigint]>) => ({
        intents: new Map(), fallibleOffer: undefined,
        guaranteedOffer: { inputs: [{}], outputs: [{}, {}], transients: [], deltas: new Map(deltas) }
    }) as unknown as InspectedTx;

    it('reads what a half gives and wants from its two deltas', () => {
        expect(swapHalfShape(half([[A, 10n], [B, -3n]]), refuse)).toEqual({ give: [A, 10n], want: [B, 3n], inputs: 1, outputs: 2 });
    });

    it('refuses a delta whose token type is not readable', () => {
        expect(() => swapHalfShape(half([['CREDIT', 10n], [B, -3n]]), refuse)).toThrow(/delta without a readable token type/);
    });
});

describe('shieldedTransferShape', () => {
    const transfer = (balance: Map<unknown, bigint>) => ({
        intents: new Map(), fallibleOffer: undefined,
        guaranteedOffer: { inputs: [{}], outputs: [{}, {}], transients: [], deltas: new Map() },
        imbalances: () => balance
    }) as unknown as InspectedTx;

    it('refuses a transfer the ledger does not see balanced, and one whose balance it cannot read', () => {
        expect(shieldedTransferShape(transfer(new Map()), refuse)).toEqual({ inputs: 1, outputs: 2 });
        expect(() => shieldedTransferShape(transfer(new Map([[A, -1n]])), refuse)).toThrow(/^does not balance$/);
        expect(() => shieldedTransferShape({ ...transfer(new Map()), imbalances: undefined } as unknown as InspectedTx, refuse)).toThrow(/no imbalances/);
    });
});

describe('unshieldedTransferShape', () => {
    const KEY = '11'.repeat(32);
    const OWN = 'c3'.repeat(32);
    const addressFromKey = (k: { value: string }) => (k.value === KEY ? OWN : 'ee'.repeat(32));
    const payment = (intent: Record<string, unknown> = {}) => {
        const offer = { inputs: [{ value: 50n, owner: { tag: 'schnorr', value: KEY }, type: A }], outputs: [{ value: 10n, owner: B, type: A }, { value: 40n, owner: OWN, type: A }], signatures: [{}] };
        const intents = new Map([[1, { actions: [], fallibleUnshieldedOffer: offer, ...intent }]]);
        return { intents, imbalances: (segment: number) => offerBalance(intents, segment) } as unknown as InspectedTx;
    };
    const read = (tx: InspectedTx) => unshieldedTransferShape(tx, addressFromKey as never, refuse);

    it('reads the terms and the verifying keys of the inputs', () => {
        expect(read(payment())).toEqual({ tokenType: A, amount: 10n, to: B, inputs: 1, outputs: 2, ownerKeys: [KEY] });
    });

    it('refuses coins of two owners: a payment between them would pass as change', () => {
        const OTHER_KEY = '22'.repeat(32);
        const offer = {
            inputs: [{ value: 100n, owner: { tag: 'schnorr', value: KEY }, type: A }, { value: 1n, owner: { tag: 'schnorr', value: OTHER_KEY }, type: A }],
            outputs: [{ value: 100n, owner: 'ee'.repeat(32), type: A }, { value: 1n, owner: B, type: A }], signatures: [{}, {}]
        };
        expect(() => read(payment({ fallibleUnshieldedOffer: offer }))).toThrow(/spends coins of 2 owners; a transfer has one spender/);
    });

    it('refuses a real ledger-v9 offer signed by two owners', async () => {
        const ledger = await import('@midnightntwrk/ledger-v9');
        const night = ledger.nativeToken().raw;
        const keys = [ledger.sampleSigningKey(), ledger.sampleSigningKey()];
        const [first, second] = keys.map(key => ledger.signatureVerifyingKey(key));
        const spend = (value: bigint, owner: typeof first, intentHash: string) => ({ value, owner, type: night, intentHash, outputNo: 0 });
        const outputs = [{ value: 100n, owner: ledger.addressFromKey(second), type: night }, { value: 1n, owner: B, type: night }];
        const intentOf = (signatures: InstanceType<typeof ledger.SignatureEnabled>[]) => {
            const intent = ledger.Intent.new(new Date(Date.now() + 600_000));
            intent.fallibleUnshieldedOffer = ledger.UnshieldedOffer.new([spend(100n, first, 'ab'.repeat(32)), spend(1n, second, 'cd'.repeat(32))], outputs, signatures);
            return intent;
        };
        const unsigned = intentOf([]);
        const data = unsigned.signatureData(1);
        // The ledger orders the inputs itself, so each signature follows its input.
        const signatures = unsigned.fallibleUnshieldedOffer!.inputs.map(input =>
            new ledger.SignatureEnabled(ledger.signData(keys[input.owner.value === first.value ? 0 : 1], data)));
        const tx = ledger.Transaction.fromParts('preview', undefined, undefined, intentOf(signatures));
        expect(() => unshieldedTransferShape(tx as unknown as InspectedTx, ledger.addressFromKey, refuse)).toThrow(/spends coins of 2 owners/);
    });

    it('takes empty dust actions as none, and refuses dust actions that hold something', () => {
        expect(read(payment({ dustActions: { spends: [], registrations: [] } }))).toMatchObject({ amount: 10n });
        expect(() => read(payment({ dustActions: { spends: [{}], registrations: [] } }))).toThrow(/carries dust actions/);
    });
});
