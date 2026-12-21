// Starts the wallet sync on a running server via connectWallet and connectWalletForSigning.
// Run: npm run sync:start
// Env: LACE_VIEWING_KEY, LACE_MNEMONIC, NIGHTGATE_URL (default http://localhost:4004).

import { URL_BASE, ENDPOINT, fail, step, pretty, post, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();

(async () => {
    step(`1. connectWallet → ${URL_BASE}`);
    let r = await post('/connectWallet', { viewingKey: VK });
    if (r.status !== 200 && r.status !== 201) fail(`HTTP ${r.status}: ${pretty(r.body)}`);
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`No sessionId in response: ${pretty(r.body)}`);
    console.log(`OK   sessionId = ${sessionId}`);

    step('2. connectWalletForSigning → kicks off facade pre-warm');
    r = await post('/connectWalletForSigning', { sessionId, mnemonic: MNEMONIC });
    if (r.status !== 200 && r.status !== 201) fail(`HTTP ${r.status}: ${pretty(r.body)}`);
    console.log(`OK   ${pretty(r.body)}`);

    console.log('\nSync kicked off. The server log shows:');
    console.log('  [worker] facade started for ...');
    console.log('\nProgress check:');
    console.log(`  GET ${ENDPOINT}/getWalletSyncProgress(sessionId=${sessionId})`);
    console.log(`\nSession to reuse: ${sessionId}`);
})();
