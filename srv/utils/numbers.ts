import type cds from '@sap/cds';
import { requestOperation, type ModelField } from './model-parts';

/** The largest amount a token can have on chain. */
export const UINT128_MAX = 2n ** 128n - 1n;

/** An integer from a bigint, number or digit string; 0n for anything else. Separators from `toHuman()` are ignored. */
export function toBigInt(value: unknown): bigint {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
    const text = String(value ?? '').replace(/[,_\s]/g, '');
    return /^-?\d+$/.test(text) ? BigInt(text) : 0n;
}

/** Like `toBigInt` as a number; 0 when the value is outside the safe integer range. */
export function toInt(value: unknown): number {
    const big = toBigInt(value);
    return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(big) : 0;
}

/** An Integer64 parameter as a non-negative integer. It arrives as a number or a decimal string; undefined for anything else. */
export function nonNegativeInt64(value: unknown): number | undefined {
    const n = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : NaN;
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** An Integer64 value as CAP stores it. cds-typer types it as number, but a decimal string keeps 64-bit precision. */
export function int64Value(value: string | number | null | undefined): number | null {
    return (value ?? null) as unknown as number | null;
}

/** A Decimal as the database layer writes it: `scale` digits after the point, else no trailing zeros and no exponent. */
function decimalText(value: number | bigint, scale: number | undefined): string {
    const fraction = scale ? '.' + '0'.repeat(scale) : '';
    if (typeof value === 'bigint') return String(value) + fraction;
    if (Number.isInteger(value)) return BigInt(value).toString() + fraction;
    if (scale !== undefined) return value.toFixed(scale);
    // A fraction below 1e-6 prints with an exponent, such as 1.5e-7.
    const [mantissa, exponent] = String(value).split('e');
    if (exponent === undefined) return mantissa;
    const sign = mantissa.startsWith('-') ? '-' : '';
    return `${sign}0.${'0'.repeat(-Number(exponent) - 1)}${mantissa.replace(/[-.]/g, '')}`;
}

/** `value` with every Int64 and Decimal as text. Objects and lists change in place. */
export function exactNumbersAsText(value: unknown, field: ModelField | undefined): unknown {
    if (!field || value === null || value === undefined) return value;
    if (Array.isArray(value)) {
        const items = field.items ?? field;
        value.forEach((entry, i) => { value[i] = exactNumbersAsText(entry, items); });
        return value;
    }
    if (typeof value === 'object') {
        for (const [name, element] of Object.entries(field.elements ?? {})) {
            const row = value as Record<string, unknown>;
            if (row[name] !== undefined && row[name] !== null) row[name] = exactNumbersAsText(row[name], element);
        }
        return value;
    }
    const finite = typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value));
    if (!finite) return value;
    if (field.type === 'cds.Integer64') return String(value);
    if (field.type === 'cds.Decimal') return decimalText(value, field.scale);
    return value;
}

/** Makes the actions and functions of a service answer Int64 and Decimal values as text. CAP marks every answer
 *  `IEEE754Compatible=true`, which promises that form, and gives it to an entity read in the database layer. */
export function attachExactNumberAnswers(srv: cds.ApplicationService): void {
    srv.after('*', (result, req) => {
        const operation = requestOperation(srv, req);
        // A bare number has no object to change in place, so the converted value replaces the answer.
        if (operation?.returns) req.results = exactNumbersAsText(result, operation.returns) as typeof req.results;
    });
}
