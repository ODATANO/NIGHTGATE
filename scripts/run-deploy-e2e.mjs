// Runs connectWallet, connectWalletForSigning, DUST registration and deployContract against a running NIGHTGATE.
// Run: LACE_VIEWING_KEY="..." LACE_MNEMONIC="word1 word2 ..." node scripts/run-deploy-e2e.mjs
// Env: NIGHTGATE_URL, NIGHTGATE_HTTP_USER and NIGHTGATE_HTTP_PASSWORD for a server with a login, DEPLOY_E2E_ARTIFACT (default counter), DEPLOY_E2E_SKIP_DUST_REG=1 after a prior registration.

import { fail, step, pretty, sleep, post, pollJob, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic } = walletCredentials();
const DUST_WAIT_S = parseInt(process.env.DEPLOY_E2E_DUST_WAIT_SECONDS || '90', 10);
const SKIP_DUST = process.env.DEPLOY_E2E_SKIP_DUST_REG === '1';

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
        r = await post('/registerForDustGeneration', { sessionId });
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
                await sleep(10_000);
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
