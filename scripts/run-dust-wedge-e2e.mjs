// Checks that a dust spend rejected before the mempool, forced by a short TTL, leaves the wallet usable.
// Run: node --env-file=.env scripts/run-dust-wedge-e2e.mjs against `npm run serve:sync`
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC, DUST_E2E_AMOUNT, DUST_E2E_TTL_OFFSET_MS (must expire before proving ends).

import { fail, step, pretty, sleep, post, get, pollJob, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();
const AMOUNT = process.env.DUST_E2E_AMOUNT || '1000000';
const TTL_OFFSET_MS = parseInt(process.env.DUST_E2E_TTL_OFFSET_MS || '30000', 10);

/** How a job ended, as `{ status, result, errorCode, errorMessage }`. The lane judges the status itself. */
const pollJobTerminal = (sessionId, jobId, label) => pollJob(sessionId, jobId, label, { expect: 'any' });

async function getBalance(sessionId, label) {
    // The read answers 503 WALLET_SYNCING while a restored facade catches up, so it is retried for two minutes.
    const deadline = Date.now() + 120_000;
    let r = await get(`/getWalletBalance(sessionId=${sessionId})`);
    while (r.status === 503 && Date.now() < deadline) {
        process.stdout.write('~');
        await sleep(5000);
        r = await get(`/getWalletBalance(sessionId=${sessionId})`);
    }
    if (r.status !== 200) fail(`getWalletBalance (${label}) → HTTP ${r.status}`);
    const b = r.body;
    console.log(`OK   [${label}] dust=${b.dustBalance} dustUtxos=${b.dustUtxoCount} ` +
        `dustPending=${b.dustPendingCount}/${b.dustPendingValue} restores=${b.dustRestoreCount} ` +
        `night=${b.unshieldedNight} registered=${b.registeredNightUtxoCount}/${b.totalNightUtxoCount}`);
    return b;
}

(async () => {
    await waitForServer();

    step('1. connectWallet + connectWalletForSigning (prewarm)');
    let r = await post('/connectWallet', { viewingKey: VK });
    if (r.status !== 200 && r.status !== 201) fail(`connectWallet → HTTP ${r.status}: ${pretty(r.body)}`);
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`connectWallet returned no sessionId: ${pretty(r.body)}`);
    console.log(`OK   sessionId = ${sessionId}`);
    r = await post('/connectWalletForSigning', { sessionId, mnemonic: MNEMONIC });
    if (r.status !== 200 && r.status !== 201) fail(`connectWalletForSigning → HTTP ${r.status}: ${pretty(r.body)}`);
    if (r.body?.jobId) {
        const pw = await pollJobTerminal(sessionId, r.body.jobId, 'prewarm');
        if (pw.status !== 'succeeded') fail(`prewarm failed: ${pw.errorCode}: ${pw.errorMessage}`);
    }

    step('2. deriveWalletInfo → own unshielded address');
    r = await post('/deriveWalletInfo', { mnemonic: MNEMONIC });
    const nightAddress = r.body?.nightAddress;
    if (!nightAddress) fail(`deriveWalletInfo returned no nightAddress: ${pretty(r.body)}`);
    console.log(`OK   nightAddress = ${nightAddress.slice(0, 32)}...`);

    step('3. getWalletBalance BEFORE');
    const before = await getBalance(sessionId, 'before');
    if (BigInt(before.dustBalance) === 0n) fail('dust balance is 0; register NIGHT for dust generation first');
    if (before.dustUtxoCount === 0) fail('no dust UTXO tracked; wallet not in the single-note shape this test needs');
    if (typeof before.dustRestoreCount !== 'number') fail('server does not report dustRestoreCount');

    step(`4. sendToken with a ttl only ${TTL_OFFSET_MS}ms ahead → expires during proving → must die pre-mempool`);
    const expiresAt = new Date(Date.now() + TTL_OFFSET_MS).toISOString();
    r = await post('/sendToken', { sessionId, receiverAddress: nightAddress, amount: AMOUNT, expiresAt });
    if (r.status !== 200 && r.status !== 201) fail(`sendToken(short-ttl) → HTTP ${r.status}: ${pretty(r.body)}`);
    const doomed = await pollJobTerminal(sessionId, r.body.jobId, 'doomed-send');
    if (doomed.status !== 'failed') {
        fail(`expected the short-ttl send to FAIL pre-mempool (proving finished under ${TTL_OFFSET_MS}ms? lower DUST_E2E_TTL_OFFSET_MS), got: ${pretty(doomed)}`);
    }
    console.log(`OK   doomed send failed as intended: ${doomed.errorCode}: ${String(doomed.errorMessage).slice(0, 140)}`);

    step('5. getWalletBalance AFTER the abort → restore lane MUST have run, wallet must NOT be wedged');
    const after = await getBalance(sessionId, 'after');
    // Hard gate: the guard lane itself must have fired. The SDK's own
    // fast-path revert can heal some aborts WITHOUT it, so a green balance
    // alone proves nothing about the protection.
    const restoresBefore = before.dustRestoreCount ?? 0;
    if (after.dustRestoreCount !== restoresBefore + 1) {
        fail(`restore lane did not run: dustRestoreCount ${restoresBefore} -> ${after.dustRestoreCount} ` +
            '(expected +1; the abort was healed by the SDK fast-path revert instead, or not classified pre-mempool)');
    }
    console.log(`OK   snapshot restore ran (dustRestoreCount ${restoresBefore} -> ${after.dustRestoreCount})`);
    if (after.dustUtxoCount === 0 && after.dustPendingCount === 0) {
        fail('WEDGED: dust UTXO gone and nothing pending - the restore did not protect the wallet');
    }
    if (BigInt(after.dustBalance) === 0n) {
        fail('WEDGED: dustBalance dropped to 0 after the pre-mempool abort');
    }
    console.log('OK   dust note survived the abort');

    step(`6. sendToken ${AMOUNT} atoms → own address (normal ttl) → must SUCCEED`);
    const tSend = Date.now();
    r = await post('/sendToken', { sessionId, receiverAddress: nightAddress, amount: AMOUNT });
    if (r.status !== 200 && r.status !== 201) fail(`sendToken → HTTP ${r.status}: ${pretty(r.body)}`);
    const send = await pollJobTerminal(sessionId, r.body.jobId, 'proof-send');
    if (send.status !== 'succeeded' || !send.result?.txId) {
        fail(`follow-up send did not succeed (wallet wedged?): ${pretty(send)}`);
    }
    console.log(`\nPASS  wallet survived a pre-mempool abort and kept working`);
    console.log(`      follow-up txId=${send.result.txId} (${((Date.now() - tSend) / 1000).toFixed(1)}s)`);
    await getBalance(sessionId, 'final');
})();
