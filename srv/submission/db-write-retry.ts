// Helpers for short database writes: a retry after a lost lock, and one transaction for writes that belong together.
// Use the retry only for status updates, never for job work, which could then submit twice.
import { errorMessage } from '../utils/errors';
import type { DbRunner, TxCapableDb } from '../utils/db-types';
import { setTimeout as sleep } from 'node:timers/promises';

export const LOCK_CONTENTION_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS: readonly number[] = [0, 500, 1500, 4000, 8000];
let backoffMs: readonly number[] = DEFAULT_BACKOFF_MS;

/** Serialization failure, deadlock, lock not available, statement/lock timeout cancel. */
const PG_RETRY_SQLSTATES = new Set(['40001', '40P01', '55P03', '57014']);

export function isLockContention(err: unknown): boolean {
    const code = String((err as { code?: unknown } | null | undefined)?.code ?? '');
    if (PG_RETRY_SQLSTATES.has(code) || code === 'SQLITE_BUSY') return true;
    const msg = errorMessage(err);
    return /database is locked|SQLITE_BUSY|could not serialize access|deadlock detected|lock timeout|canceling statement due to lock timeout|Pool resource could not be acquired/i.test(msg);
}

export function lockContentionBackoffMs(): readonly number[] {
    return backoffMs;
}

/** Retries only on lock conflicts. Any other error is thrown at once. */
export async function withLockContentionRetry<T>(label: string, write: () => Promise<T>, warn: (msg: string) => void = defaultWarn): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < LOCK_CONTENTION_ATTEMPTS; attempt++) {
        if (backoffMs[attempt]) await sleep(backoffMs[attempt]);
        try {
            return await write();
        } catch (err) {
            if (!isLockContention(err)) throw err;
            lastErr = err;
            warn(`${label}: write lost the database lock (attempt ${attempt + 1}/${LOCK_CONTENTION_ATTEMPTS})`);
        }
    }
    throw lastErr;
}

/** For the log line of a write that failed for good. Names the attempts only after a lost lock, since any other error ends the retry at once. */
export function afterLockAttempts(err: unknown): string {
    return isLockContention(err) ? ` after ${LOCK_CONTENTION_ATTEMPTS} attempts` : '';
}

/** Runs `fn` in one transaction of `db`, commit on return and rollback on throw. A test double without `tx` runs it directly. */
export function runInOneTransaction<T>(db: TxCapableDb, fn: (tx: DbRunner) => Promise<T>): Promise<T> {
    return typeof db.tx === 'function' ? db.tx(fn) : fn(db);
}

function defaultWarn(msg: string): void {
    // Required lazily, so this module also works without a running CAP server.
    try { require('@sap/cds').log('nightgate').warn(msg); } catch { /* no logger */ }
}

export function __setLockContentionBackoffForTests(ms: readonly number[]): void {
    backoffMs = ms;
}
export function __resetLockContentionBackoffForTests(): void {
    backoffMs = DEFAULT_BACKOFF_MS;
}
