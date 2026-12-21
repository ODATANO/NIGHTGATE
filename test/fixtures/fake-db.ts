import { vi, type Mock } from 'vitest';
import type { DbRunner } from '../../srv/utils/db-types';

export type Row = Record<string, unknown>;

type Target = { ref: string[] } | string;
/** The parts of a cds.ql statement this database reads. */
interface Statement {
    SELECT?: { from: Target; where?: unknown; one?: boolean };
    INSERT?: { into: Target; entries: Row | Row[] };
    UPDATE?: { entity: Target; where?: unknown; data: Row };
    DELETE?: { from: Target; where?: unknown };
}
/** A where clause as column = value, or column in a list. */
type Match = Record<string, unknown>;

export type FakeDb = DbRunner & { tables: Record<string, Row[]>; run: Mock };

/** An in-memory database for cds.ql statements. A where clause may compare with `=` and `in`, other operators are ignored. */
export function fakeDb(tables: Record<string, Row[]> = {}): FakeDb {
    const run = vi.fn(async (query: object) => runStatement(tables, ('cqn' in query ? query.cqn : query) as Statement));
    // CAP types the answer of run per kind of statement. The double answers each statement by what it asks.
    return { tables, run } as unknown as FakeDb;
}

function runStatement(tables: Record<string, Row[]>, cqn: Statement): unknown {
    if (cqn.SELECT) {
        const where = matchOf(cqn.SELECT.where);
        const rows = (tables[entityOf(cqn.SELECT.from)] ?? []).filter(row => matches(row, where));
        return cqn.SELECT.one ? (rows[0] ?? null) : rows;
    }
    if (cqn.INSERT) {
        const entries = Array.isArray(cqn.INSERT.entries) ? cqn.INSERT.entries : [cqn.INSERT.entries];
        (tables[entityOf(cqn.INSERT.into)] ??= []).push(...entries);
        return entries.length;
    }
    if (cqn.UPDATE) {
        const where = matchOf(cqn.UPDATE.where);
        const rows = (tables[entityOf(cqn.UPDATE.entity)] ?? []).filter(row => matches(row, where));
        for (const row of rows) Object.assign(row, cqn.UPDATE.data);
        return rows.length;
    }
    if (cqn.DELETE) {
        const entity = entityOf(cqn.DELETE.from);
        const where = matchOf(cqn.DELETE.where);
        const before = tables[entity]?.length ?? 0;
        tables[entity] = (tables[entity] ?? []).filter(row => !matches(row, where));
        return before - tables[entity].length;
    }
    throw new Error(`unsupported query: ${JSON.stringify(cqn)}`);
}

const entityOf = (target: Target): string => typeof target === 'string' ? target : target.ref[0];

function matches(row: Row, where: Match): boolean {
    return Object.entries(where).every(([column, expected]) => expected instanceof Set ? expected.has(row[column]) : row[column] === expected);
}

/** The tokens cds.ql builds, as column = value. A list of `in` becomes a Set. */
function matchOf(where: unknown): Match {
    if (!Array.isArray(where)) return (where ?? {}) as Match;
    const match: Match = {};
    for (let i = 0; i < where.length; i++) {
        const column = (where[i] as { ref?: string[] } | null)?.ref?.[0];
        const operand = where[i + 2] as { val?: unknown; list?: Array<{ val: unknown }> } | undefined;
        if (!column || !operand) continue;
        if (where[i + 1] === '=' && operand.val !== undefined) match[column] = operand.val;
        else if (where[i + 1] === 'in' && Array.isArray(operand.list)) match[column] = new Set(operand.list.map(item => item.val));
    }
    return match;
}

/** A database that answers each run with the next of `answers`, then with undefined. */
export function dbAnswering(answers: unknown[] = []): DbRunner & { run: Mock } {
    const queue = [...answers];
    return { run: vi.fn(async () => queue.shift()) } as unknown as DbRunner & { run: Mock };
}
