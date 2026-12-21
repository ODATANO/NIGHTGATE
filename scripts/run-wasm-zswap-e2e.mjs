// Mints a shielded test token, then sends it to itself so the zswap circuits prove in-process.
// Run: npm run wasm-zswap:e2e against `NIGHTGATE_PROVING_MODE=wasm npm run serve:sync`
// Env: ZSWAP_E2E_CONTRACT, ZSWAP_E2E_SKIP_MINT=1, ZSWAP_E2E_SEND_AMOUNT, ZSWAP_E2E_SYNC_RETRIES, plus the shared LACE_* vars.

import { createRequire } from 'node:module';
import { fail, step, pretty, sleep, post, pollJob, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const require = createRequire(import.meta.url);
const { rawTokenType } = require('@midnight-ntwrk/compact-runtime');

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();
const DOMAIN_SEP_STR = 'nightgate:zswap-e2e'; // must match shielded-token.compact pad(32, ...)
const SEND_AMOUNT = process.env.ZSWAP_E2E_SEND_AMOUNT || '1000000';
const SYNC_RETRIES = parseInt(process.env.ZSWAP_E2E_SYNC_RETRIES || '20', 10);

function domainSepBytes() {
    const ds = new Uint8Array(32);
    for (let i = 0; i < DOMAIN_SEP_STR.length; i++) ds[i] = DOMAIN_SEP_STR.charCodeAt(i);
    return ds;
}

(async () => {
    await waitForServer();

    step('1. connectWallet + connectWalletForSigning (prewarm)');
    let r = await post('/connectWallet', { viewingKey: VK });
    if (r.status !== 200 && r.status !== 201) fail(`connectWallet → HTTP ${r.status}: ${pretty(r.body)}`);
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`no sessionId: ${pretty(r.body)}`);
    console.log(`OK   sessionId = ${sessionId}`);

    r = await post('/connectWalletForSigning', { sessionId, mnemonic: MNEMONIC });
    if (r.status !== 200 && r.status !== 201) fail(`connectWalletForSigning → HTTP ${r.status}: ${pretty(r.body)}`);
    if (r.body?.jobId) await pollJob(sessionId, r.body.jobId, 'prewarm');
    console.log('OK   prewarm done');

    step('2. deriveWalletInfo → own shielded address');
    r = await post('/deriveWalletInfo', { mnemonic: MNEMONIC });
    if (r.status !== 200 && r.status !== 201) fail(`deriveWalletInfo → HTTP ${r.status}: ${pretty(r.body)}`);
    const shieldedAddress = r.body?.shieldedAddress;
    if (!shieldedAddress) fail(`no shieldedAddress: ${pretty(r.body)}`);
    console.log(`OK   shieldedAddress = ${shieldedAddress.slice(0, 36)}...`);

    let contractAddress = process.env.ZSWAP_E2E_CONTRACT;
    if (contractAddress) {
        step(`3. Reusing deployed shielded-token at ${contractAddress.slice(0, 16)}...`);
    } else {
        step('3. deployContract(shielded-token)');
        const tDeploy = Date.now();
        r = await post('/deployContract', { contractName: 'shielded-token', sessionId, initialPrivateState: {} });
        if (r.status >= 400) fail(`deployContract → HTTP ${r.status}: ${pretty(r.body)}`);
        const dep = await pollJob(sessionId, r.body.jobId, 'deploy');
        contractAddress = dep.contractAddress;
        if (!contractAddress) fail(`no contractAddress: ${pretty(dep)}`);
        console.log(`OK   deployed in ${((Date.now() - tDeploy) / 1000).toFixed(1)}s: ${contractAddress}`);
    }

    const tokenType = rawTokenType(domainSepBytes(), contractAddress);
    console.log(`     rawTokenType = ${tokenType}`);

    if (process.env.ZSWAP_E2E_SKIP_MINT === '1') {
        step('4. Skipping mint (ZSWAP_E2E_SKIP_MINT=1)');
    } else {
        step('4. submitContractCall shielded-token.mint() → 100000000 atoms to own zswap key');
        const tMint = Date.now();
        r = await post('/submitContractCall', {
            contractAddress,
            circuit: 'mint',
            contractName: 'shielded-token',
            sessionId,
            args: '[]'
        });
        if (r.status >= 400) fail(`submitContractCall(mint) → HTTP ${r.status}: ${pretty(r.body)}`);
        const mint = await pollJob(sessionId, r.body.jobId, 'mint');
        console.log(`OK   minted in ${((Date.now() - tMint) / 1000).toFixed(1)}s: txHash=${mint.txHash}`);
    }

    step(`5. Shielded SELF-transfer of ${SEND_AMOUNT} token atoms (zswap proves in-process)`);
    // The wallet must first SYNC the minted coin from the indexer; until then
    // the send fails with insufficient funds. Retry with backoff.
    let sendResult = null;
    let sendSecs = null;
    for (let attempt = 1; attempt <= SYNC_RETRIES; attempt++) {
        const tSend = Date.now();
        r = await post('/sendToken', {
            sessionId,
            receiverAddress: shieldedAddress,
            amount: SEND_AMOUNT,
            tokenType
        });
        if (r.status >= 400) fail(`sendToken → HTTP ${r.status}: ${pretty(r.body)}`);
        const send = await pollJob(sessionId, r.body.jobId, `send#${attempt}`, { expect: 'any' });
        if (send.ok) {
            sendResult = send.result;
            sendSecs = ((Date.now() - tSend) / 1000).toFixed(1);
            break;
        }
        // The transfer may be on its way, so a second send could pay twice.
        if (send.status !== 'failed') fail(`send job ${send.status}: ${send.errorCode}: ${send.errorMessage}`);
        console.log(`     attempt ${attempt}/${SYNC_RETRIES} failed (${send.errorCode}: ${String(send.errorMessage).slice(0, 100)});`);
        console.log('     minted coin probably not synced yet, retrying in 30s...');
        await sleep(30_000);
    }
    if (!sendResult?.txId) fail(`shielded self-transfer did not succeed within ${SYNC_RETRIES} attempts`);

    console.log(`\nPASS  zswap circuits proved in-process (mode=wasm on the server)`);
    console.log(`      contract      = ${contractAddress}`);
    console.log(`      tokenType     = ${tokenType}`);
    console.log(`      transfer txId = ${sendResult.txId}`);
    console.log(`      toLedger=${sendResult.toLedger} amount=${sendResult.amount}`);
    console.log(`      send job wall-clock ${sendSecs}s (sync gate + build + zswap prove + submit)`);
    console.log('\nCross-check the server log for the "proving mode: wasm" line.');
})();
