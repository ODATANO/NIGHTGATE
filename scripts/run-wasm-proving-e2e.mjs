// Submits a NIGHT self-transfer proven in-process with the server in wasm proving mode and a dead proof server URL.
// Run: npm run wasm-proving:e2e against `NIGHTGATE_PROVING_MODE=wasm NIGHTGATE_PROOF_SERVER_URL=http://127.0.0.1:9999 npm run serve:sync`
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC, WASM_E2E_AMOUNT (default 1000000).

import { fail, step, pretty, post, get, pollJob, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();
const AMOUNT = process.env.WASM_E2E_AMOUNT || '1000000';

(async () => {
    await waitForServer();

    step('1. connectWallet (read-only session)');
    let r = await post('/connectWallet', { viewingKey: VK });
    if (r.status !== 200 && r.status !== 201) fail(`connectWallet → HTTP ${r.status}: ${pretty(r.body)}`);
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`connectWallet returned no sessionId: ${pretty(r.body)}`);
    console.log(`OK   sessionId = ${sessionId}`);

    step('2. connectWalletForSigning → facade prewarm (restore + catch-up sync)');
    const tPrewarm = Date.now();
    r = await post('/connectWalletForSigning', { sessionId, mnemonic: MNEMONIC });
    if (r.status !== 200 && r.status !== 201) fail(`connectWalletForSigning → HTTP ${r.status}: ${pretty(r.body)}`);
    const prewarmJobId = r.body?.jobId;
    if (prewarmJobId) {
        await pollJob(sessionId, prewarmJobId, 'prewarm');
    }
    console.log(`OK   prewarm done in ${((Date.now() - tPrewarm) / 1000).toFixed(1)}s`);

    step('3. deriveWalletInfo → own unshielded NIGHT address');
    r = await post('/deriveWalletInfo', { mnemonic: MNEMONIC });
    if (r.status !== 200 && r.status !== 201) fail(`deriveWalletInfo → HTTP ${r.status}: ${pretty(r.body)}`);
    const nightAddress = r.body?.nightAddress;
    if (!nightAddress) fail(`deriveWalletInfo returned no nightAddress: ${pretty(r.body)}`);
    console.log(`OK   nightAddress = ${nightAddress.slice(0, 32)}...`);

    step('4. getWalletBalance (pre-flight)');
    r = await get(`/getWalletBalance(sessionId=${sessionId})`);
    if (r.status === 200) {
        const balance = r.body;
        console.log(`OK   unshieldedNight=${balance.unshieldedNight} dust=${balance.dustBalance} registered=${balance.registeredNightUtxoCount}/${balance.totalNightUtxoCount}`);
        if (BigInt(balance.unshieldedNight) < BigInt(AMOUNT)) {
            fail(`unshielded NIGHT balance ${balance.unshieldedNight} < send amount ${AMOUNT}`);
        }
        if (BigInt(balance.dustBalance) === 0n) fail('dust balance is 0; register NIGHT for dust generation first');
    } else {
        console.log(`WARN getWalletBalance → HTTP ${r.status}; continuing (sendToken will validate funds)`);
    }

    step(`5. sendToken ${AMOUNT} atoms → own address (proving in-process, mode=wasm on the server)`);
    const tSend = Date.now();
    r = await post('/sendToken', { sessionId, receiverAddress: nightAddress, amount: AMOUNT });
    if (r.status !== 200 && r.status !== 201) fail(`sendToken → HTTP ${r.status}: ${pretty(r.body)}`);
    const sendJob = r.body?.jobId;
    if (!sendJob) fail(`sendToken returned no jobId: ${pretty(r.body)}`);
    const sendResult = await pollJob(sessionId, sendJob, 'sendToken');
    const sendSecs = ((Date.now() - tSend) / 1000).toFixed(1);

    if (!sendResult?.txId) fail(`send job succeeded but carries no txId: ${pretty(sendResult)}`);
    console.log(`\nPASS  txId=${sendResult.txId}`);
    console.log(`      toLedger=${sendResult.toLedger} amount=${sendResult.amount}`);
    console.log(`      job wall-clock ${sendSecs}s (includes sync gate + build + prove + submit)`);
    console.log('\nCross-check the server log for:');
    console.log('  "proving mode: wasm (in-process prover; proof server not used for wallet proving)"');
    console.log('and note the proving duration.');
})();
