// Helpers for callers that pay their own DUST fee and submit to the node themselves, without a sponsor.
// Transactions go over WebSocket, because the node's HTTP gateway rejects large request bodies.

import { createRequire } from 'node:module';
import { decodeOffer } from './swap.mjs';

const require = createRequire(import.meta.url);
const { indexerQuery, TX_OUTCOME_QUERY, txApplied, txOutcome } = require('../../srv/utils/indexer-graphql.js');
const {
    ALREADY_IMPORTED_NODE_CODE, ALREADY_IMPORTED_RE, DUST_RACE_LEDGER_CODES, NODE_TRANSPORT_RE, NO_REPLY_RE, PRE_MEMPOOL_NODE_CODES,
    STALE_TRANSCRIPT_LEDGER_CODE, isPreMempoolText, ledgerErrorCode, nodeAnswerText
} = require('../../srv/utils/node-rejects.js');

const toBytes = (input) => {
    if (input instanceof Uint8Array) return input;
    if (typeof input === 'string') return new Uint8Array(Buffer.from(input, 'base64'));
    throw new Error('expected a Uint8Array or a base64 string');
};

/** Decodes a built transaction from bytes or base64. Accepts sealed and unsealed transactions. */
export async function deserializeTransaction(bytesOrB64) {
    return (await decodeOffer(toBytes(bytesOrB64))).tx;
}

/** Returns the transaction's identifiers. Use the last one to look the transaction up in the indexer.
 *  Resend the same bytes only after `probeLanded` says the first send did not land. */
export function txIds(tx) {
    if (typeof tx?.identifiers !== 'function') {
        throw new Error('txIds: expected a deserialized ledger Transaction (see deserializeTransaction)');
    }
    return Array.from(tx.identifiers(), String);
}

// An error and its causes, outermost first.
function chainOf(err) {
    const chain = [];
    for (let cur = err; chain.length < 8 && cur != null; cur = cur.cause) chain.push(cur);
    return chain;
}

// `submitExtrinsic` marks an error of the connection with `transport`. The node gave no answer then.
const lostConnection = (err) => chainOf(err).some((e) => e?.transport === true);

// The number of the node's JSON-RPC error, or null. Such an error carries `code` and `data`, here and in @polkadot/api.
function nodeErrorCode(err) {
    const answer = chainOf(err).find((e) => e instanceof Error && Number.isInteger(e.code) && 'data' in e);
    return answer ? answer.code : null;
}

// The messages of an error and its causes, for an error that carries the node's answer only as text.
function rejectHaystack(err) {
    const parts = [];
    for (const cur of chainOf(err)) {
        parts.push(typeof cur === 'string' ? cur : String(cur.message ?? ''));
        if (Array.isArray(cur.errors)) for (const e of cur.errors.slice(0, 4)) parts.push(String(e?.message ?? ''));
    }
    return nodeAnswerText(parts.join(' '));
}

/** Whether the node refused the transaction before the mempool (codes 1010, 1014, 1016). No fee was spent.
 *  If the transaction paid its own fee, the wallet's `revertTransaction` frees the coins it reserved. */
export function isPreMempoolReject(err) {
    if (lostConnection(err)) return false;
    const code = nodeErrorCode(err);
    return code === null ? isPreMempoolText(rejectHaystack(err)) : PRE_MEMPOOL_NODE_CODES.has(code);
}

/** Whether the node says the transaction is already in the pool (code 1013).
 *  After a resend this means the first send worked. Wait for it with `waitLanded`. */
export function isAlreadyImported(err) {
    if (lostConnection(err)) return false;
    const code = nodeErrorCode(err);
    return code === null ? ALREADY_IMPORTED_RE.test(rejectHaystack(err)) : code === ALREADY_IMPORTED_NODE_CODE;
}

/** Whether the connection failed while sending. The transaction may still have reached the node.
 *  Check with `probeLanded`, then resend the same bytes. Never rebuild, or both transactions may land. */
export function isTransportFailure(err) {
    if (lostConnection(err)) return true;
    if (nodeErrorCode(err) !== null) return false;
    const text = rejectHaystack(err);
    if (isPreMempoolText(text)) return false;
    return NODE_TRANSPORT_RE.test(text) || NO_REPLY_RE.test(text);
}

/** Maps a node rejection to a kind by its ledger error code. Only 'stale-dust-proof' and 'stale-transcript' are worth a rebuild.
 *  'sequencing' means the batch's call order or gas is not allowed, so send the calls as separate transactions.
 *  After a rejection always build new bytes. Resend the same bytes only after a connection failure. */
export function classifyNodeReject(err) {
    // A lost connection is no answer of the node, whatever text the peer closed with.
    if (lostConnection(err)) return { kind: 'unknown', subCode: null };
    const haystack = rejectHaystack(err);
    // A server answer names the ledger error as `1010/N`.
    const custom = ledgerErrorCode(haystack) ?? /\b1010\/(\d+)\b/.exec(haystack)?.[1] ?? null;
    const subCode = custom === null ? null : Number(custom);
    if (custom !== null) {
        if (custom === STALE_TRANSCRIPT_LEDGER_CODE) return { kind: 'stale-transcript', subCode };
        if (DUST_RACE_LEDGER_CODES.has(custom)) return { kind: 'stale-dust-proof', subCode };
        if ([138, 173].includes(subCode)) return { kind: 'funds', subCode };
        if ((subCode >= 219 && subCode <= 224) || subCode === 188) return { kind: 'sequencing', subCode };
        if (subCode === 117) return { kind: 'malformed', subCode };
    }
    if (/insufficient funds|could not balance dust/i.test(haystack)) return { kind: 'funds', subCode };
    if (/causality|sequencing|runs out of gas on the ledger/i.test(haystack)) return { kind: 'sequencing', subCode };
    return { kind: 'unknown', subCode };
}

/** Runs `attempt` again after a 'stale-transcript' rejection, up to `retries` times, with a pause for the indexer.
 *  `attempt` must build a new transaction each time, because the same bytes are refused again. */
export async function rebuildOnStaleTranscript(attempt, { retries = 2, backoffMs = 15_000, onRetry, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    for (let retry = 0; ; retry++) {
        try {
            return await attempt(retry);
        } catch (err) {
            if (retry >= retries || classifyNodeReject(err).kind !== 'stale-transcript') throw err;
            if (typeof onRetry === 'function') onRetry(retry + 1, err);
            await sleep(backoffMs);
        }
    }
}

/** Turns a ws(s):// node URL into the matching http(s):// URL. */
export function nodeHttpUrlFor(nodeUrl) {
    const u = new URL(nodeUrl);
    if (u.protocol === 'wss:') u.protocol = 'https:';
    else if (u.protocol === 'ws:') u.protocol = 'http:';
    else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        throw new Error(`nodeUrl must be ws(s):// or http(s)://, got ${u.protocol}//`);
    }
    return u.toString().replace(/\/$/, '');
}

// Scheme and host of the node. The user part, the path and the query can carry a token, so no message names them.
function nodeEndpoint(nodeUrl) {
    let url;
    try { url = new URL(nodeUrl); } catch { throw new Error('submitExtrinsic: nodeUrl is not a URL'); }
    return `${url.protocol}//${url.host}`;
}

/** Submits an encoded extrinsic over a new WebSocket and returns its hash. A rejection throws, pass it to `classifyNodeReject`.
 *  An error of the connection carries `transport: true`, an answer of the node its `code` and `data`. */
export function submitExtrinsic(extrinsicHex, { nodeUrl, timeoutMs = 30_000, WebSocketImpl } = {}) {
    if (!nodeUrl) throw new Error('submitExtrinsic: nodeUrl is required (the node WebSocket RPC)');
    const endpoint = nodeEndpoint(nodeUrl);
    const WsImpl = WebSocketImpl ?? require('ws');
    return new Promise((resolve, reject) => {
        const ws = new WsImpl(nodeUrl);
        let settled = false;
        let timer;
        const settle = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws.close(); } catch { /* already gone */ }
            fn(value);
        };
        const failTransport = (message) => {
            const e = new Error(message);
            e.transport = true;
            settle(reject, e);
        };
        timer = setTimeout(() => failTransport(
            `submit timed out after ${timeoutMs}ms; the transaction MAY be in the mempool: probe the indexer for its identifier before resending`
        ), timeoutMs);
        ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'author_submitExtrinsic', params: [extrinsicHex] }));
        ws.onmessage = (ev) => {
            let m;
            try { m = JSON.parse(ev.data); } catch { return; }
            if (m?.id !== 1) return;
            if (m.error) {
                const e = new Error(`node rejected: ${m.error.code} ${m.error.message}${m.error.data !== undefined ? ' | ' + JSON.stringify(m.error.data) : ''}`);
                e.code = m.error.code;
                e.data = m.error.data;
                settle(reject, e);
            } else {
                settle(resolve, String(m.result));
            }
        };
        ws.onerror = (ev) => failTransport('websocket error during submit: ' + String(ev?.message ?? ev?.error?.message ?? 'connection failed'));
        // A close before the reply fails at once, without waiting for the timeout.
        ws.onclose = (ev) => failTransport(
            `disconnected from ${endpoint} with close code ${ev?.code ?? 'unknown'} (${ev?.reason || 'socket closed before the submit reply'}); ` +
            'the transaction MAY be in the mempool: probe the indexer for its identifier before resending'
        );
    });
}

/** Submits a sealed transaction with its fee paid and returns the extrinsic hash.
 *  Needs the optional dependency `@polkadot/api`. To look the transaction up in the indexer, use `txIds`. */
export async function submitFinalized(tx, { nodeUrl, nodeHttpUrl, timeoutMs = 30_000, WebSocketImpl } = {}) {
    if (!nodeUrl) throw new Error('submitFinalized: nodeUrl is required (the node WebSocket RPC: your own node, or a hosted one with its token in the URL)');
    const bytes = typeof tx?.serialize === 'function' ? new Uint8Array(tx.serialize()) : toBytes(tx);
    let polkadot;
    try {
        polkadot = await import('@polkadot/api');
    } catch {
        throw new Error("submitFinalized needs @polkadot/api to encode the extrinsic: npm install @polkadot/api");
    }
    const httpUrl = nodeHttpUrl ?? nodeHttpUrlFor(nodeUrl);
    const api = await polkadot.ApiPromise.create({ provider: new polkadot.HttpProvider(httpUrl), noInitWarn: true });
    let extrinsicHex;
    try {
        extrinsicHex = api.tx.midnight.sendMnTransaction('0x' + Buffer.from(bytes).toString('hex')).toHex();
    } finally {
        try { await api.disconnect(); } catch { /* best effort */ }
    }
    return submitExtrinsic(extrinsicHex, { nodeUrl, timeoutMs, WebSocketImpl });
}

/** Asks the indexer whether a transaction landed, or null while not known. `applied: false` means the call failed but the fee was spent.
 *  Always check by identifier. Watching the contract address could pick up someone else's call. */
export async function probeLanded(txId, { indexerHttpUrl, api, fetchFn, timeoutMs = 15_000 } = {}) {
    if (!txId) throw new Error('probeLanded: txId is required (txIds(tx).at(-1))');
    if (api) return probeLandedOnApi(txId, api, timeoutMs);
    if (!indexerHttpUrl) throw new Error('probeLanded: indexerHttpUrl or api is required');
    try {
        const data = await indexerQuery(indexerHttpUrl, TX_OUTCOME_QUERY, { variables: { offset: { identifier: String(txId) } }, timeoutMs, fetchFn });
        // Without a known ledger result nothing is settled.
        const found = txOutcome(data?.transactions?.[0]);
        if (found?.applied == null) return null;
        return { height: String(found.height), status: found.status, failedSegments: found.failedSegments, applied: found.applied };
    } catch (err) {
        // An indexer that refuses, is gone or does not exist will never know the transaction. An outage reads as unknown.
        if (INDEXER_NEVER_ANSWERS.has(Number(err?.status))) throw err;
        return null;
    }
}

// A refused request (400, 401, 403) stays refused however often it is asked, so it is not "unknown".
const REFUSED_STATUSES = new Set([400, 401, 403]);
// The same for an indexer, plus a wrong path (404) and a decommissioned one (410).
const INDEXER_NEVER_ANSWERS = new Set([...REFUSED_STATUSES, 404, 410]);

const NO_ANSWER = Symbol('no answer in time');

/** The same question to a NIGHTGATE server. An outage, a busy server or no answer within `timeoutMs` reads as unknown, a refusal is thrown. */
async function probeLandedOnApi(txId, api, timeoutMs) {
    const { apiClientFor } = await import('./api-provider.mjs');
    const client = apiClientFor(api);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, NO_ANSWER); });
    let found;
    try {
        found = await Promise.race([client.transactionByTxId(txId), late]);
    } catch (err) {
        if (REFUSED_STATUSES.has(Number(err?.status))) throw err;
        return null;
    } finally {
        clearTimeout(timer);
    }
    if (found === NO_ANSWER) return null;
    // The server knows the transaction before its result; without the result nothing is settled.
    const applied = txApplied(found?.status);
    if (applied === null || found.blockHeight == null) return null;
    const failedSegments = Array.isArray(found.failedSegments) ? found.failedSegments.map(Number) : [];
    return { height: String(found.blockHeight), status: String(found.status), failedSegments, applied, txHash: found.txHash ?? undefined };
}

/** Calls `probeLanded` at least once, until the transaction is found or `timeoutMs` has passed.
 *  Use it when a resend is rejected. The first send may already be on chain while the indexer lags behind. */
export async function waitLanded(txId, { indexerHttpUrl, api, timeoutMs = 30_000, pollMs = 5_000, fetchFn } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (; ;) {
        const probeMs = Math.max(1, Math.min(15_000, deadline - Date.now()));
        const found = await probeLanded(txId, { indexerHttpUrl, api, fetchFn, timeoutMs: probeMs });
        if (found) return found;
        const left = deadline - Date.now();
        if (left <= 0) return null;
        await new Promise((r) => setTimeout(r, Math.min(pollMs, left)));
    }
}
