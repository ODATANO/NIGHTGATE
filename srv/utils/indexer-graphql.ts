// One POST client for the indexer's GraphQL API, shared by every server-side lookup.

/** A non-2xx response from the indexer. The caller uses the status to decide how long to back off. `detail` is the reason the response gave, if any. */
export class IndexerHttpError extends Error {
    constructor(readonly status: number, readonly detail?: string) {
        super(`indexer answered ${status}`);
        this.name = 'IndexerHttpError';
    }
}

/** The reason an error response states: its first GraphQL error or its `error` text. Undefined for any other body. */
async function errorDetail(res: Response): Promise<string | undefined> {
    try {
        const body: { errors?: Array<{ message?: unknown }>; error?: unknown } = JSON.parse(await res.text());
        const reason = body?.errors?.[0]?.message ?? body?.error;
        return typeof reason === 'string' && reason ? reason.slice(0, 200) : undefined;
    } catch {
        return undefined;
    }
}

/** The indexer answered with GraphQL errors. */
export class IndexerQueryError extends Error {
    constructor(readonly messages: string[]) {
        super(`indexer rejected the query: ${messages.join('; ').slice(0, 200)}`);
        this.name = 'IndexerQueryError';
    }
}

/** True for 403 and 429. The indexer refuses this client, often for the whole host IP. */
export function isIndexerRateLimit(err: unknown): boolean {
    return err instanceof IndexerHttpError && (err.status === 403 || err.status === 429);
}

export interface IndexerQueryOptions {
    variables?: Record<string, unknown>;
    timeoutMs?: number; // ms; default 15000
    fetchFn?: typeof fetch;
}

/** Runs one query and returns its `data`. Throws on network, HTTP and GraphQL errors. */
export async function indexerQuery<T = unknown>(url: string, query: string, opts: IndexerQueryOptions = {}): Promise<T> {
    const res = await (opts.fetchFn ?? fetch)(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(opts.variables ? { query, variables: opts.variables } : { query }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000)
    });
    if (!res.ok) throw new IndexerHttpError(res.status, await errorDetail(res));
    const body: { data?: T; errors?: Array<{ message?: unknown }> } = await res.json();
    if (body?.errors?.length) throw new IndexerQueryError(body.errors.map(e => String(e?.message ?? 'unknown')));
    return body?.data as T;
}

/** Parses a number or digit string as a non-negative integer. Anything else, like `null` or `''`, gives null, not 0. */
export function nonNegativeInteger(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 ? raw : null;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
        const n = Number(raw.trim());
        return Number.isSafeInteger(n) ? n : null;
    }
    return null;
}

/** One transaction by identifier or hash, with the block it is in and its ledger result. */
export const TX_OUTCOME_QUERY = 'query($offset: TransactionOffset!) { transactions(offset: $offset) { block { height } ... on RegularTransaction { transactionResult { status segments { id success } } } } }';

/** A transaction in an indexer answer, as far as the block and the ledger result go. Every value is checked before use. */
export interface IndexedTxAnswer {
    block?: { height?: unknown } | null;
    transactionResult?: { status?: unknown; segments?: unknown } | null;
}

/** Whether a transaction's call applied: true for SUCCESS, false for FAILURE and PARTIAL_SUCCESS, null for no status or an unknown one. */
export function txApplied(status: unknown): boolean | null {
    if (status === 'SUCCESS') return true;
    if (status === 'FAILURE' || status === 'PARTIAL_SUCCESS') return false;
    return null;
}

export interface TxOutcome {
    height: number;
    status: string | null; // null while the indexer has no ledger result
    applied: boolean | null; // null while the result is not known
    failedSegments: number[];
}

/** The block a transaction is in and its ledger result. Null when the answer names no block height for it. */
export function txOutcome(tx: IndexedTxAnswer | null | undefined): TxOutcome | null {
    const height = nonNegativeInteger(tx?.block?.height);
    if (height === null) return null;
    const status = typeof tx?.transactionResult?.status === 'string' ? tx.transactionResult.status : null;
    const segments: unknown = tx?.transactionResult?.segments;
    const failedSegments = Array.isArray(segments)
        ? segments.filter((s: { success?: unknown } | null) => s?.success === false).map((s: { id?: unknown }) => Number(s.id)).filter(Number.isInteger)
        : [];
    return { height, status, applied: txApplied(status), failedSegments };
}

/** A block timestamp in ms. Values below 1e12 are seconds, which stays unambiguous until the year 2286. */
export function indexerTimestampMs(raw: unknown): number | null {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
    if (!Number.isFinite(n) || n <= 0) return null;
    return n >= 1e12 ? n : n * 1000;
}
