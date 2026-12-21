// Deploys the counter and calls increment with the server in wasm proving mode, so no proof server is used.
// Run: npm run wasm-contract:e2e against `NIGHTGATE_PROVING_MODE=wasm NIGHTGATE_PROOF_SERVER_URL=http://127.0.0.1:9999 npm run serve:sync`
// Env: as run-wasm-proving-e2e.mjs, plus WASM_E2E_ARTIFACT (default counter) and WASM_E2E_CIRCUIT (default increment).

import { fail, step, pretty, post, pollJob, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();
const ARTIFACT = process.env.WASM_E2E_ARTIFACT || 'counter';
const CIRCUIT = process.env.WASM_E2E_CIRCUIT || 'increment';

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

    step(`2. deployContract(${ARTIFACT})`);
    const tDeploy = Date.now();
    r = await post('/deployContract', { contractName: ARTIFACT, sessionId, initialPrivateState: {} });
    if (r.status >= 400) fail(`deployContract → HTTP ${r.status}: ${pretty(r.body)}`);
    const deployResult = await pollJob(sessionId, r.body.jobId, 'deploy');
    const deploySecs = ((Date.now() - tDeploy) / 1000).toFixed(1);
    const contractAddress = deployResult?.contractAddress;
    if (!contractAddress) fail(`deploy succeeded but no contractAddress: ${pretty(deployResult)}`);
    console.log(`OK   deployed in ${deploySecs}s: ${contractAddress}`);
    console.log(`     txHash=${deployResult.txHash}`);

    step(`3. submitContractCall ${ARTIFACT}.${CIRCUIT}()`);
    const tCall = Date.now();
    r = await post('/submitContractCall', {
        contractAddress,
        circuit: CIRCUIT,
        contractName: ARTIFACT,
        sessionId,
        args: '[]'
    });
    if (r.status >= 400) fail(`submitContractCall → HTTP ${r.status}: ${pretty(r.body)}`);
    const callResult = await pollJob(sessionId, r.body.jobId, 'call');
    const callSecs = ((Date.now() - tCall) / 1000).toFixed(1);
    if (!callResult?.txHash) fail(`call succeeded but no txHash: ${pretty(callResult)}`);

    console.log(`\nPASS  contract=${contractAddress}`);
    console.log(`      deploy txHash=${deployResult.txHash} (${deploySecs}s)`);
    console.log(`      ${CIRCUIT}() txHash=${callResult.txHash} (${callSecs}s)`);
    console.log('\nCheck the server log for "proving mode: wasm" and');
    console.log('"contract proving: in-process (wasm)".');
})();
