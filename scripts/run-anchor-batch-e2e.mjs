// Runs the [attest, anchorContentRoot, bindDocument] batch as bind and rebind on a populated vault, where gas grows with state.
// Run: npm run anchor-batch:e2e against `npm run serve:sync`; the server log shows each call's stage and the node's reject code.
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC, REPRO_VAULT, REPRO_PREFILL (default 0), REPRO_VARIANT.

import { randomBytes } from 'node:crypto';
import { fail, step, pretty, post, pollJob, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();
const PREFILL = parseInt(process.env.REPRO_PREFILL || '0', 10);

const hex32 = () => randomBytes(32).toString('hex');

/** How a job ended. A job whose transaction failed on chain counts as not ok. */
async function pollJobTerminal(sessionId, jobId, label) {
    const res = await pollJob(sessionId, jobId, label, { expect: 'any' });
    return { ...res, ok: res.ok && res.chainStatus !== 'failure' };
}

async function submitBatch(sessionId, vault, label, calls) {
    const r = await post('/submitContractCallBatch', {
        contractAddress: vault,
        calls: JSON.stringify(calls),
        contractName: 'attestation-vault',
        sessionId
    });
    if (r.status !== 200 && r.status !== 201) fail(`${label}: submitContractCallBatch → HTTP ${r.status}: ${pretty(r.body)}`);
    const res = await pollJobTerminal(sessionId, r.body.jobId, label);
    console.log(res.ok
        ? `OK   ${label}: SUCCESS tx=${String(res.result?.txHash ?? '').slice(0, 16)}…`
        : `>>   ${label}: FAILED ${res.errorCode ?? ''}: ${String(res.errorMessage ?? '').slice(0, 200)}`);
    return res;
}

async function submitSingle(sessionId, vault, label, circuit, args) {
    const r = await post('/submitContractCall', {
        contractAddress: vault,
        circuit,
        args: JSON.stringify(args),
        contractName: 'attestation-vault',
        sessionId
    });
    if (r.status !== 200 && r.status !== 201) fail(`${label}: submitContractCall → HTTP ${r.status}: ${pretty(r.body)}`);
    const res = await pollJobTerminal(sessionId, r.body.jobId, label);
    console.log(res.ok
        ? `OK   ${label}: SUCCESS tx=${String(res.result?.txHash ?? '').slice(0, 16)}…`
        : `>>   ${label}: FAILED ${res.errorCode ?? ''}: ${String(res.errorMessage ?? '').slice(0, 200)}`);
    return res;
}

// Default order puts the costly rebind of bindDocument last, so no call behind it can be starved.
// REPRO_VARIANT=bind-middle moves it to the middle, which fails earlier.
const BIND_MIDDLE = process.env.REPRO_VARIANT === 'bind-middle';
const freshBindCalls = (pid) => {
    const h = hex32();
    const attest = { circuit: 'attest', args: [h, hex32()] };
    const bind = { circuit: 'bindDocument', args: [pid, h] };
    // schemaId is the third argument (roots are anchored together with the
    // schema they were built under).
    const anchor = { circuit: 'anchorContentRoot', args: [h, hex32(), hex32()] };
    return BIND_MIDDLE ? [attest, bind, anchor] : [attest, anchor, bind];
};

(async () => {
    await waitForServer();

    step('1. connect + prewarm');
    let r = await post('/connectWallet', { viewingKey: VK });
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`connectWallet: ${pretty(r.body)}`);
    r = await post('/connectWalletForSigning', { sessionId, mnemonic: MNEMONIC });
    if (r.body?.jobId) {
        const pw = await pollJobTerminal(sessionId, r.body.jobId, 'prewarm');
        if (!pw.ok) fail(`prewarm failed: ${pw.errorCode}: ${pw.errorMessage}`);
    }
    console.log(`OK   session ${sessionId}`);

    let vault = process.env.REPRO_VAULT || '';
    if (!vault) {
        step('2. deploy throwaway vault');
        r = await post('/deployContract', { contractName: 'attestation-vault', sessionId, initialPrivateState: {} });
        if (r.status !== 200 && r.status !== 201) fail(`deployContract → HTTP ${r.status}: ${pretty(r.body)}`);
        const dep = await pollJobTerminal(sessionId, r.body.jobId, 'deploy');
        if (!dep.ok) fail(`deploy failed: ${dep.errorCode}: ${dep.errorMessage}`);
        vault = dep.result?.contractAddress ?? '';
    }
    console.log(`OK   vault: ${vault}`);
    if (!vault) fail('no vault address');

    if (PREFILL > 0) {
        step(`3. prefill: ${PREFILL} fresh-bind batches to populate the vault`);
        for (let i = 0; i < PREFILL; i++) {
            const res = await submitBatch(sessionId, vault, `prefill ${i + 1}/${PREFILL}`, freshBindCalls(hex32()));
            if (!res.ok) fail(`prefill ${i + 1} failed; aborting`);
        }
    }

    const pid = hex32();
    step('4. batch A: fresh bind (attest+anchorContentRoot+bindDocument, new pid)');
    const a = await submitBatch(sessionId, vault, 'batch A (fresh bind)', freshBindCalls(pid));
    if (!a.ok) fail('fresh bind failed; vault or wallet unhealthy, aborting');

    step('5. batch B: SAME-OWNER REBIND (same pid, new hash) - the failing shape');
    const b = await submitBatch(sessionId, vault, 'batch B (rebind)', freshBindCalls(pid));

    if (!b.ok && process.env.REPRO_SKIP_CONTROLS !== '1') {
        step('6. controls');
        const h3 = hex32();
        const c1 = await submitSingle(sessionId, vault, 'control attest single', 'attest', [h3, hex32()]);
        if (c1.ok) {
            await submitSingle(sessionId, vault, 'control REBIND single (no batch)', 'bindDocument', [pid, h3]);
        }
        await submitBatch(sessionId, vault, 'control fresh-bind batch (new pid)', freshBindCalls(hex32()));
    }

    step('SUMMARY');
    console.log(`vault=${vault}`);
    console.log(`batch A (fresh bind): ${a.ok ? 'SUCCESS' : 'FAILED'}`);
    console.log(`batch B (rebind):     ${b.ok ? 'SUCCESS' : 'FAILED ' + (b.errorCode ?? '')}`);
    console.log('Now read the SERVER log: the RPC-CORE reject line for batch B carries the real Substrate code (1010 Custom error NNN vs 1014 priority).');
})();
