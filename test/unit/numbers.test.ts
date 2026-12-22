import { describe, expect, it } from 'vitest';
import { toBigInt, toInt, nonNegativeInt64, exactNumbersAsText, attachExactNumberAnswers } from '../../srv/utils/numbers';

describe('nonNegativeInt64', () => {
    it('reads a number or a decimal string and nothing else', () => {
        expect(nonNegativeInt64(0)).toBe(0);
        expect(nonNegativeInt64('42')).toBe(42);
        for (const bad of [null, undefined, '', -1, 1.5, 'ten', '1e3', {}, true, 2 ** 53]) expect(nonNegativeInt64(bad)).toBeUndefined();
    });
});

describe('toInt', () => {
    it('coerces numbers and numeric strings, everything else to 0', () => {
        expect(toInt(7.9)).toBe(7);
        expect(toInt('42')).toBe(42);
        expect(toInt('1,234')).toBe(1234);
        expect(toInt('  ')).toBe(0);
        expect(toInt('abc')).toBe(0);
        expect(toInt(undefined)).toBe(0);
        expect(toInt(Infinity)).toBe(0);
        expect(toInt('9'.repeat(30))).toBe(0);
    });
});

describe('toBigInt', () => {
    it('coerces bigints, numbers and decimal strings, everything else to 0n', () => {
        expect(toBigInt(5n)).toBe(5n);
        expect(toBigInt(7.9)).toBe(7n);
        expect(toBigInt('12')).toBe(12n);
        expect(toBigInt('-3')).toBe(-3n);
        expect(toBigInt('1_000_000')).toBe(1_000_000n);
        expect(toBigInt('nope')).toBe(0n);
        expect(toBigInt('')).toBe(0n);
        expect(toBigInt(undefined)).toBe(0n);
    });
});

describe('exactNumbersAsText', () => {
    const int64 = { type: 'cds.Integer64' };
    const answer = {
        elements: {
            height: int64, attempt: { type: 'cds.Integer' }, hash: { type: 'cds.String' },
            block: { elements: { height: int64, note: { type: 'cds.String' } } },
            rows: { items: { elements: { index: int64 } } },
            heights: { items: int64 }
        }
    };

    it('writes a 64-bit integer as text, in structures and lists, and leaves everything else', () => {
        const result = {
            height: 7, attempt: 2, hash: 'ab', block: { height: 2 ** 40, note: '12' }, rows: [{ index: 1 }, { index: 2n }], heights: [3, '4', null], extra: 9
        };
        expect(exactNumbersAsText(result, answer)).toBe(result);
        expect(result).toEqual({
            height: '7', attempt: 2, hash: 'ab', block: { height: '1099511627776', note: '12' }, rows: [{ index: '1' }, { index: '2' }], heights: ['3', '4', null], extra: 9
        });
    });

    it('keeps text, null and a value that is no integer as they are', () => {
        expect(exactNumbersAsText({ height: '7' }, answer)).toEqual({ height: '7' });
        expect(exactNumbersAsText({ height: null }, answer)).toEqual({ height: null });
        expect(exactNumbersAsText({ height: NaN }, answer)).toEqual({ height: NaN });
        expect(exactNumbersAsText(5, int64)).toBe('5');
        expect(exactNumbersAsText(5, undefined)).toBe(5);
        expect(exactNumbersAsText([{ height: 1 }], answer)).toEqual([{ height: '1' }]);
    });
});

describe('exactNumbersAsText for Decimal', () => {
    const asText = (value: unknown, scale?: number) => exactNumbersAsText(value, { type: 'cds.Decimal', ...(scale === undefined ? {} : { scale }) });

    it('writes a Decimal with a scale with exactly that many digits, as the database layer does', () => {
        expect(asText(1.5, 2)).toBe('1.50');
        expect(asText(0, 2)).toBe('0.00');
        expect(asText(-3, 2)).toBe('-3.00');
        expect(asText(12.345, 1)).toBe('12.3');
        expect(asText(7.6, 0)).toBe('8');
        expect(asText(5n, 2)).toBe('5.00');
    });

    it('writes a Decimal without a scale without trailing zeros and without an exponent', () => {
        expect(asText(1.5)).toBe('1.5');
        expect(asText(42)).toBe('42');
        expect(asText(1.5e-7)).toBe('0.00000015');
        expect(asText(-2e-9)).toBe('-0.000000002');
        expect(asText(1e21)).toBe('1000000000000000000000');
        expect(asText(2n ** 70n)).toBe('1180591620717411303424');
    });

    it('keeps text, null and a value that is no finite number as they are', () => {
        expect(asText('1.50', 2)).toBe('1.50');
        expect(asText(null)).toBeNull();
        expect(asText(Infinity)).toBe(Infinity);
    });
});

describe('attachExactNumberAnswers', () => {
    it('answers a function that returns a bare Integer64 with text', async () => {
        let after: ((result: unknown, req: { event: string; results?: unknown }) => void) | undefined;
        const srv = { after: (_: string, fn: typeof after) => { after = fn; }, actions: { getHeight: { returns: { type: 'cds.Integer64' } } } };
        attachExactNumberAnswers(srv as never);
        const req: { event: string; results?: unknown } = { event: 'getHeight', results: 9007199254740993n };
        after!(req.results, req);
        expect(req.results).toBe('9007199254740993');
    });
});
