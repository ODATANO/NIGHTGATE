// Runs connectWallet, connectWalletForSigning, DUST registration and deployContract against a running NIGHTGATE.
// Run: LACE_VIEWING_KEY="..." LACE_MNEMONIC="word1 word2 ..." node scripts/run-deploy-e2e.mjs
// Env: NIGHTGATE_URL, NIGHTGATE_HTTP_USER and NIGHTGATE_HTTP_PASSWORD for a server with a login, DEPLOY_E2E_ARTIFACT (default counter), DEPLOY_E2E_SKIP_DUST_REG=1 after a prior registration.

import bip39 from 'bip39';
import { Agent, setGlobalDispatcher } from 'undici';

// Disable undici default headers/body timeouts. First-time facade sync from a
// fresh seed can take 15+ minutes (shielded chain scan from block 0). The
// default 5-minute headers timeout fires before the server can respond.
setGlobalDispatcher(new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    connectTimeout: 30_000
}));

const URL_BASE = process.env.NIGHTGATE_URL || 'http://localhost:4004';
const ENDPOINT = `${URL_BASE}/odata/v4/midnight`;
const VK = process.env.LACE_VIEWING_KEY;
const MNEMONIC = process.env.LACE_MNEMONIC;
const DUST_WAIT_S = parseInt(process.env.DEPLOY_E2E_DUST_WAIT_SECONDS || '90', 10);
const SKIP_DUST = process.env.DEPLOY_E2E_SKIP_DUST_REG === '1';
const PREWARM_TIMEOUT_MS = parseInt(process.env.E2E_PREWARM_TIMEOUT_MIN || '240', 10) * 60_000;
const JOB_POLL_MS = parseInt(process.env.E2E_JOB_POLL_INTERVAL_MS || '5000', 10);

function fail(msg) { console.error(`FAIL ${msg}`); process.exit(1); }
function step(name) { console.log(`\n--- ${name} ---`); }
function pretty(o) { return JSON.stringify(o, null, 2); }

if (!VK) fail('LACE_VIEWING_KEY env var is required');

// The server performs Midnight's per-role HD derivation from the mnemonic
// (see srv/utils/wallet-hd.ts), so the BIP39 phrase is passed straight
// through. Validate locally for a fast fail.
if (!MNEMONIC || !bip39.validateMnemonic(MNEMONIC.trim())) {
    fail('LACE_MNEMONIC (a valid BIP39 phrase) is required');
}
const mnemonic = MNEMONIC.trim();

const AUTH = process.env.NIGHTGATE_HTTP_PASSWORD
    ? { Authorization: 'Basic ' + Buffer.from(`${process.env.NIGHTGATE_HTTP_USER || 'nightgate'}:${process.env.NIGHTGATE_HTTP_PASSWORD}`).toString('base64') }
    : {};

async function post(path, body, timeoutMs = 60 * 60 * 1000) {
    // First-time facade sync on a fresh seed can take MANY minutes (shielded
    // chain scan + dust scan from genesis). Override the default 5-min undici
    // headers timeout via a long AbortSignal.
    const r = await fetch(`${ENDPOINT}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...AUTH },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await r.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: r.status, body: parsed };
}

/** Reads a job. Its ids go into the URL, because getJobStatus is a function. */
async function jobStatus(jobId, sessionId, headers = {}) {
    const r = await fetch(`${ENDPOINT}/getJobStatus(jobId='${jobId}',sessionId='${sessionId}')`, { headers: { ...AUTH, ...headers }, signal: AbortSignal.timeout(60_000) });
    const text = await r.text();
    let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: r.status, body: parsed };
}

/** Polls getJobStatus until the job succeeds or fails and returns the parsed result. */
async function pollJob(sessionId, jobId, label, { timeoutMs = PREWARM_TIMEOUT_MS, intervalMs = JOB_POLL_MS } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastStatus = null;
    while (Date.now() < deadline) {
        const r = await jobStatus(jobId, sessionId);
        if (r.status !== 200) fail(`getJobStatus(${jobId}) → HTTP ${r.status}: ${pretty(r.body)}`);

        const { status, result, errorCode, errorMessage } = r.body;
        if (status !== lastStatus) {
            // Print on transition so the log shows pending → running → done.
            process.stdout.write(`\n     [${label}] ${jobId.slice(0, 8)} status=${status}`);
            lastStatus = status;
        } else {
            process.stdout.write('.');
        }

        if (status === 'succeeded') {
            process.stdout.write('\n');
            return result ?? {};
        }
        if (status === 'failed') {
            process.stdout.write('\n');
            fail(`[${label}] job ${jobId} failed: ${errorCode} - ${errorMessage}`);
        }

        await new Promise(r => setTimeout(r, intervalMs));
    }
    fail(`[${label}] job ${jobId} did not finish within ${timeoutMs / 1000}s`);
}

async function waitForServer() {
    step('Waiting for NIGHTGATE to be reachable');
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        try {
            const r = await fetch(`${URL_BASE}/odata/v4/midnight-indexer/getHealth()`);
            if (r.ok) {
                const body = await r.json();
                console.log(`OK   server up (mode=${body?.mode || 'unknown'})`);
                return;
            }
        } catch {}
        await new Promise(r => setTimeout(r, 1000));
    }
    fail(`Server at ${URL_BASE} did not respond within 30s`);
}

(async () => {
    await waitForServer();

    step('1. connectWallet (read-only session)');
    let r = await post('/connectWallet', { viewingKey: VK });
    if (r.status !== 200 && r.status !== 201) fail(`connectWallet → HTTP ${r.status}: ${pretty(r.body)}`);
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`connectWallet returned no sessionId: ${pretty(r.body)}`);
    console.log(`OK   sessionId = ${sessionId}`);

    step('2. connectWalletForSigning (mnemonic + kick off facade prewarm)');
    r = await post('/connectWalletForSigning', { sessionId, mnemonic });
    if (r.status !== 200 && r.status !== 201) fail(`connectWalletForSigning → HTTP ${r.status}: ${pretty(r.body)}`);
    console.log(`OK   signing enabled: ${pretty(r.body)}`);

    // Wait for the background prewarm job, so later actions skip the cold sync and a prewarm error fails here.
    const prewarmJobId = r.body?.jobId;
    if (prewarmJobId) {
        step(`2b. Waiting for prewarm job ${prewarmJobId.slice(0, 8)} (cold sync can take hours on a fresh seed)`);
        await pollJob(sessionId, prewarmJobId, 'prewarm');
        console.log('OK   facade prewarm complete');
    } else {
        console.log('WARN no prewarm job returned - scheduling may have failed; first action will pay sync cost inline.');
    }

    if (!SKIP_DUST) {
        step('3. registerForDustGeneration (async job)');
        r = await post('/registerForDustGeneration', { sessionId, dustReceiverAddress: '' });
        if (r.status !== 200 && r.status !== 201) fail(`registerForDustGeneration → HTTP ${r.status}: ${pretty(r.body)}`);
        const regJobId = r.body?.jobId;
        if (!regJobId) fail(`registerForDustGeneration returned no jobId: ${pretty(r.body)}`);
        console.log(`OK   queued: ${pretty(r.body)}`);

        const regResult = await pollJob(sessionId, regJobId, 'dust-reg');
        console.log(`OK   result: ${pretty(regResult)}`);

        if (regResult.registeredCount > 0) {
            step(`4. Waiting ${DUST_WAIT_S}s for DUST to accrue (first generation is 1-2 min)`);
            for (let s = DUST_WAIT_S; s > 0; s -= 10) {
                process.stdout.write(`     ${s}s remaining...\r`);
                await new Promise(r => setTimeout(r, 10_000));
            }
            console.log('     done.                     ');
        } else {
            console.log('     no UTXOs needed registering; assuming DUST already accruing.');
        }
    }

    const artifact = process.env.DEPLOY_E2E_ARTIFACT || 'counter';
    step(`5. deployContract(${artifact}) (async job)`);
    r = await post('/deployContract', {
        contractName: artifact,
        sessionId,
        initialPrivateState: {}
    });
    if (r.status >= 400) {
        console.error(`FAIL deployContract → HTTP ${r.status}: ${pretty(r.body)}`);
        process.exit(2);
    }
    const deployJobId = r.body?.jobId;
    if (!deployJobId) fail(`deployContract returned no jobId: ${pretty(r.body)}`);
    console.log(`OK   queued: ${pretty(r.body)}`);

    const deployResult = await pollJob(sessionId, deployJobId, 'deploy');
    console.log(`OK   result: ${pretty(deployResult)}`);

    console.log('\nPASSED. Contract deployed.');
    console.log(`Submission ID:    ${deployResult.submissionId}`);
    console.log(`Tx hash:          ${deployResult.txHash}`);
    console.log(`Contract address: ${deployResult.contractAddress}`);
    console.log(`Lifecycle status: ${deployResult.status}`);
})();
