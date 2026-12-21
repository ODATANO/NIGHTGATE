// HTTP and job helpers shared by the e2e runners under scripts/. Importing it lifts undici's header and body timeouts.

import bip39 from 'bip39';
import { Agent, setGlobalDispatcher } from 'undici';

// A proof can take longer than undici waits for response headers by default.
setGlobalDispatcher(new Agent({ headersTimeout: 0, bodyTimeout: 0, connectTimeout: 30_000 }));

export const URL_BASE = process.env.NIGHTGATE_URL || 'http://localhost:4004';
export const ENDPOINT = `${URL_BASE}/odata/v4/midnight`;
export const PREWARM_TIMEOUT_MS = parseInt(process.env.E2E_PREWARM_TIMEOUT_MIN || '240', 10) * 60_000;
export const JOB_POLL_MS = parseInt(process.env.E2E_JOB_POLL_INTERVAL_MS || '5000', 10);
export const READ_TIMEOUT_MS = parseInt(process.env.E2E_READ_TIMEOUT_MIN || '10', 10) * 60_000;
export const READ_POLL_MS = parseInt(process.env.E2E_READ_POLL_INTERVAL_MS || '5000', 10);

export function fail(msg) { console.error(`FAIL ${msg}`); process.exit(1); }
export function step(name) { console.log(`\n--- ${name} ---`); }
export function pretty(o) { return JSON.stringify(o, null, 2); }
export const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** The wallet of a lane from LACE_VIEWING_KEY and LACE_MNEMONIC. Ends the lane when one is missing or malformed. */
export function walletCredentials() {
    const viewingKey = process.env.LACE_VIEWING_KEY;
    const mnemonic = (process.env.LACE_MNEMONIC || '').trim();
    if (!viewingKey || !/^(0[xX])?[0-9a-fA-F]{64}$/.test(viewingKey)) fail('LACE_VIEWING_KEY (64 hex characters) is required');
    if (!mnemonic || !bip39.validateMnemonic(mnemonic)) fail('LACE_MNEMONIC (a valid BIP39 phrase) is required');
    return { viewingKey, mnemonic };
}

/** The login from NIGHTGATE_HTTP_USER and NIGHTGATE_HTTP_PASSWORD, as the options of the client's `connect`. Empty without a password. */
export function loginOptions() {
    const password = process.env.NIGHTGATE_HTTP_PASSWORD;
    return password ? { username: process.env.NIGHTGATE_HTTP_USER || 'nightgate', password } : {};
}

function loginHeaders() {
    const { username, password } = loginOptions();
    return password ? { Authorization: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64') } : {};
}

async function request(url, init, { headers = {}, timeoutMs, login = true }) {
    const res = await fetch(url, {
        ...init,
        headers: { Accept: 'application/json', ...(login ? loginHeaders() : {}), ...init.headers, ...headers },
        signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
}

/** POST to the main service. `login: false` sends no Basic login, for a caller that holds only the given headers. */
export function post(path, body, { headers, timeoutMs = 60 * 60 * 1000, login } = {}) {
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    return request(`${ENDPOINT}${path}`, init, { headers, timeoutMs, login });
}

/** GET from the main service, with the same options as `post`. */
export function get(path, { headers, timeoutMs = 120_000, login } = {}) {
    return request(`${ENDPOINT}${path}`, {}, { headers, timeoutMs, login });
}

/** A value `fn` writes without quotes, as OData expects a UUID. */
export const guid = (value) => ({ guid: value });

/** Path of a function call. Numbers and `guid` values go in bare, every other value in quotes. */
export function fn(name, params) {
    const literal = (v) => (typeof v === 'number' ? v : v?.guid !== undefined ? v.guid : `'${v}'`);
    const parts = Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${k}=${literal(v)}`);
    return `/${name}(${parts.join(',')})`;
}

/** Reads a job. Its ids go into the URL, because getJobStatus is a function. */
export function jobStatus(jobId, sessionId, { headers, login } = {}) {
    return get(`/getJobStatus(jobId='${jobId}',sessionId='${sessionId}')`, { headers, login, timeoutMs: 60_000 });
}

/** Polls a job to its end state. `expect: 'succeed'` returns the result, `'fail'` the error. Both end the lane otherwise.
 *  `expect: 'any'` returns `{ ok, status, chainStatus, result, errorCode, errorMessage }` for the caller to judge. */
export async function pollJob(sessionId, jobId, label, { headers, login, timeoutMs = PREWARM_TIMEOUT_MS, intervalMs = JOB_POLL_MS, expect = 'succeed' } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        const r = await jobStatus(jobId, sessionId, { headers, login });
        if (r.status !== 200) { process.stdout.write('\n'); fail(`getJobStatus(${jobId}) answered HTTP ${r.status}: ${pretty(r.body)}`); }
        const { status, chainStatus, result, errorCode, errorMessage } = r.body;
        if (status !== last) { process.stdout.write(`\n     [${label}] ${jobId.slice(0, 8)} status=${status}`); last = status; }
        else process.stdout.write('.');
        const ok = status === 'succeeded';
        if (ok || status === 'failed' || status === 'reconciliation_required') {
            process.stdout.write('\n');
            if (expect === 'any') return { ok, status, chainStatus, result: result ?? {}, errorCode, errorMessage };
            if (expect === 'fail') {
                if (ok) fail(`[${label}] job succeeded, a failure was expected: ${pretty(result)}`);
                console.log(`     [${label}] ${status} as expected: ${errorCode} :: ${errorMessage}`);
                return { failed: true, reconciliation: status === 'reconciliation_required', errorCode, errorMessage };
            }
            if (!ok) fail(`[${label}] job ${status}: ${errorCode} :: ${errorMessage}`);
            return result ?? {};
        }
        await sleep(intervalMs);
    }
    process.stdout.write('\n');
    fail(`[${label}] job ${jobId} did not finish within ${timeoutMs / 1000}s`);
}

/** Polls a verify function until it answers `verified: true` and returns the answer.
 *  With `expectTrue: false` one read is enough, and `verified: true` ends the lane. */
export async function pollVerify(path, label, { headers, login, timeoutMs = READ_TIMEOUT_MS, expectTrue = true } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        const r = await get(path, { headers, login });
        if (r.status !== 200) { process.stdout.write('\n'); fail(`GET ${path} answered HTTP ${r.status}: ${pretty(r.body)}`); }
        const tag = `verified=${r.body?.verified}`;
        if (tag !== last) { process.stdout.write(`\n     [${label}] ${tag}`); last = tag; }
        else process.stdout.write('.');
        if (r.body?.verified === true || !expectTrue) {
            process.stdout.write('\n');
            if (!expectTrue && r.body?.verified === true) fail(`[${label}] answered verified=true, false was expected`);
            return r.body;
        }
        await sleep(READ_POLL_MS);
    }
    process.stdout.write('\n');
    fail(`[${label}] did not reach verified=true within ${timeoutMs / 1000}s`);
}

/** Waits up to 30 s for the server's anonymous health probe. */
export async function waitForServer() {
    step('Waiting for NIGHTGATE');
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        try {
            const r = await fetch(`${URL_BASE}/odata/v4/midnight-indexer/getHealth()`);
            if (r.ok) { console.log('OK   server up'); return; }
        } catch { /* not listening yet */ }
        await sleep(1000);
    }
    fail(`Server at ${URL_BASE} did not respond within 30s`);
}
