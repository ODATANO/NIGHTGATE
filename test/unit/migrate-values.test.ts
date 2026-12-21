/** scripts/migrate-values.mjs: the row conversion of the move from SQLite to PostgreSQL. */
import { describe, it, expect } from 'vitest';
// @ts-expect-error plain ESM script without a declaration file
import { convertValue, convertRow, columnsLeftBehind } from '../../scripts/migrate-values.mjs';

const el = (type: string) => ({ type });

describe('scripts/migrate-values.mjs', () => {
    it('keeps every digit of Integer64 and Decimal read as BigInt; refuses a Number that already lost precision', () => {
        const big = 9223372036854775807n; // > 2^53
        expect(convertValue(el('cds.Integer64'), big, 'c')).toBe('9223372036854775807');
        expect(convertValue(el('cds.Int64'), -12n, 'c')).toBe('-12');
        expect(convertValue(el('cds.Integer64'), '123', 'c')).toBe('123');
        expect(convertValue(el('cds.Decimal'), big, 'c')).toBe('9223372036854775807');
        expect(convertValue(el('cds.Decimal'), '12345678901234567890.123456789', 'c')).toBe('12345678901234567890.123456789');
        expect(convertValue(el('cds.Decimal'), 1.5, 'c')).toBe(1.5);
        expect(() => convertValue(el('cds.Integer64'), 2 ** 60, 'c')).toThrow(/lost precision/);
        // a Decimal SQLite stored as REAL beyond 2^53 was rounded at write time: refuse, never copy a wrong number
        expect(convertValue(el('cds.Decimal'), 2 ** 53 - 1, 'c')).toBe(2 ** 53 - 1);
        expect(() => convertValue(el('cds.Decimal'), 2 ** 53, 'c')).toThrow(/REAL beyond 2\^53/);
        expect(() => convertValue(el('cds.Decimal'), Number('-5975896448806980778'), 'c')).toThrow(/REAL beyond 2\^53/);
        expect(() => convertValue(el('cds.Decimal'), Infinity, 'c')).toThrow(/REAL beyond 2\^53/);
    });

    it('small integers, booleans and doubles come back as JS numbers/booleans; unknown types pass through', () => {
        expect(convertValue(el('cds.Integer'), 42n, 'c')).toBe(42);
        expect(convertValue(el('cds.Int16'), '7', 'c')).toBe(7);
        expect(() => convertValue(el('cds.Integer'), 2n ** 60n, 'c')).toThrow(/not a safe integer/);
        expect(convertValue(el('cds.Boolean'), 1n, 'c')).toBe(true);
        expect(convertValue(el('cds.Boolean'), 0n, 'c')).toBe(false);
        expect(convertValue(el('cds.Double'), 3n, 'c')).toBe(3);
        expect(convertValue(el('cds.Double'), 2.5, 'c')).toBe(2.5);
        expect(convertValue(el('cds.String'), 'x', 'c')).toBe('x');
        expect(convertValue(el('cds.Timestamp'), '2026-08-27T00:00:00.000Z', 'c')).toBe('2026-08-27T00:00:00.000Z');
        expect(convertValue(el('cds.String'), 5n, 'c')).toBe('5');
        expect(convertValue(el('cds.String'), null, 'c')).toBeNull();
    });

    it('convertRow drops columns the model no longer has and names the column in errors', () => {
        const def = { name: 'midnight.X', elements: { a: el('cds.Integer64'), b: el('cds.Boolean') } };
        expect(convertRow(def, { a: 1n, b: 1n, gone: 'x' })).toEqual({ a: '1', b: true });
        expect(() => convertRow(def, { a: 2 ** 60 })).toThrow(/midnight\.X\.a/);
    });

    it('columnsLeftBehind names the source columns outside the model that hold a value, with their row count', () => {
        const src = new (require('better-sqlite3'))(':memory:');
        try {
            src.exec('create table midnight_X (a integer, b integer, renamed text, emptied text)');
            src.exec("insert into midnight_X values (1, 1, 'kept', null), (2, 0, null, null), (3, 0, 'also', null)");
            const def = { name: 'midnight.X', elements: { a: el('cds.Integer64'), b: el('cds.Boolean') } };
            expect(columnsLeftBehind(src, 'midnight_X', def)).toEqual([{ column: 'renamed', rows: 2 }]);
            expect(columnsLeftBehind(src, 'midnight_X', { ...def, elements: { ...def.elements, renamed: el('cds.String') } })).toEqual([]);
        } finally {
            src.close();
        }
    });
});
