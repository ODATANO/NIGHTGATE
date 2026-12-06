// Minimal database types that fit `cds.db`, a CAP transaction and a test stub.
// SPDX-License-Identifier: Apache-2.0

import type cds from '@sap/cds';

export interface DbRunner {
    run: cds.DatabaseService['run'];
}

/** A runner that also opens transactions (commit on return, rollback on throw). */
export interface DbService extends DbRunner {
    tx<T>(fn: (tx: DbRunner) => Promise<T>): Promise<T>;
    tx(context: object): DbRunner;
}

/** `tx` is optional. A test stub without it runs statements one by one, not in a transaction. */
export type TxCapableDb = DbRunner & Partial<Pick<DbService, 'tx'>>;

/** An entity row where the columns `K` are known to be set. Generated types mark every field optional. */
export type Row<T, K extends keyof T> = Omit<T, K> & { [P in K]-?: Exclude<T[P], undefined> };

/** The `count(...) as count` column of a row. CAP types a computed column as one of the entity, so it is read here. */
export function countIn(row: unknown): number {
    const n = typeof row === 'object' && row !== null && 'count' in row ? Number(row.count) : 0;
    return Number.isFinite(n) ? n : 0;
}

/** `count(...) as count` of a query. */
export async function countOf(db: DbRunner, query: cds.ConstructedQuery<unknown>): Promise<number> {
    const result: unknown = await db.run(query);
    return countIn(Array.isArray(result) ? result[0] : result);
}

/** Rows of a query whose entity or columns are chosen at runtime, so no generated type describes them. */
export async function recordsOf(db: DbRunner, query: cds.ConstructedQuery<unknown>): Promise<Array<Record<string, unknown>>> {
    const rows: unknown = await db.run(query);
    return Array.isArray(rows) ? rows.filter((row: unknown): row is Record<string, unknown> => typeof row === 'object' && row !== null) : [];
}

/** The non-empty text values of one column of such a query. */
export async function textsOf(db: DbRunner, query: cds.ConstructedQuery<unknown>, column: string): Promise<string[]> {
    return (await recordsOf(db, query)).flatMap(row => {
        const value = row[column];
        return typeof value === 'string' && value ? [value] : [];
    });
}

/** Rows an UPDATE or DELETE changed. Drivers answer with a count or with `{ changes }`. */
export function affectedRows(result: unknown): number {
    if (typeof result === 'number') return result;
    const changes = (result as { changes?: unknown } | null | undefined)?.changes;
    return typeof changes === 'number' ? changes : 0;
}
