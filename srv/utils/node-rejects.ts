// What a refusal of the node or a lost connection says in an error's text.
// The wallet worker, the main thread, the crawler and the client package read errors with these rules.

/** The connection failed or closed. A request that failed this way may not have been sent. */
export const NODE_TRANSPORT_RE = /disconnected from|Disconnecting|Normal Closure|Abnormal Closure|WebSocket is not (?:connected|open)|WebSocket (?:was )?closed before|WebSocket connection failed|Not connected to|Connection (?:closed|lost)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|EPIPE|socket hang up|Unable to connect/i;

/** Sent without an answer. The transaction may already be in the pool or in a block. */
export const NO_REPLY_RE = /TimeoutError|TimeoutException|timed? ?out|no reply|no response|request timeout/i;

/** 1014 in words, the pool refused for a low priority. Its text holds numbers that read like a 1010 code, so it is checked first. */
export const LOW_PRIORITY_TEXT_RE = /priority is too low/i;

/** 1014 by its code. A text that also says "invalid transaction" is a 1010. */
export const LOW_PRIORITY_CODE_RE = /\b1014\s*:/;

/** 1016, the pool dropped the transaction at once. */
export const POOL_DROPPED_RE = /\b1016\s*:|immediately\s*dropped/i;

/** 1010, an invalid transaction. Its ledger error follows as `Custom error: N`. */
export const INVALID_TX_RE = /\b1010\s*:|invalid transaction/i;

/** 1013, the pool holds the transaction already. */
export const ALREADY_IMPORTED_RE = /\b1013\s*:|already imported/i;

/** Node error numbers of a refusal before the pool. No fee is spent. */
export const PRE_MEMPOOL_NODE_CODES: ReadonlySet<number> = new Set([1010, 1014, 1016]);

export const ALREADY_IMPORTED_NODE_CODE = 1013;

/** The text without URLs, WebSocket close codes like `1014::` and source positions like `:12:34`, so none reads as a node code.
 *  A lost connection says `disconnected from <url>: <close code>:: <reason>`, and close codes 1010 to 1016 exist. */
export function nodeAnswerText(text: string): string {
    return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ').replace(/\b\d{4}::/g, ' ').replace(/:\d+:\d+/g, '');
}

/** True when the text names a refusal before the pool: 1010, 1014 or 1016. */
export function isPreMempoolText(text: string): boolean {
    return LOW_PRIORITY_TEXT_RE.test(text) || LOW_PRIORITY_CODE_RE.test(text) || POOL_DROPPED_RE.test(text) || INVALID_TX_RE.test(text);
}

/** The ledger error N of a 1010 refusal, from `Custom error: N`. Null when the text names none. */
export function ledgerErrorCode(haystack: string): string | null {
    return /custom error:?\s*(\d+)/i.exec(haystack)?.[1] ?? null;
}

/** Ledger errors of a dust spend built against a dust state the node has moved past. A rebuild fixes them. */
export const DUST_RACE_LEDGER_CODES: ReadonlySet<string> = new Set(['170', '171', '196']);

/** Ledger error of a call whose transcript no longer fits the contract state. A rebuild fixes it. */
export const STALE_TRANSCRIPT_LEDGER_CODE = '104';
