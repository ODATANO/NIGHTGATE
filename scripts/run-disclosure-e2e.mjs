// Checks the disclosure-grant lifecycle live: register grantee, anchor, grant, read active, revoke, read inactive.
// Run: node --env-file=.env scripts/run-disclosure-e2e.mjs
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC, optional DISCLOSURE_CONTRACT_ADDRESS to reuse a vault.

import { randomBytes } from 'node:crypto';
import { READ_TIMEOUT_MS, READ_POLL_MS, fail, step, pretty, sleep, post, get, pollJob, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();
const REUSE_CONTRACT = (process.env.DISCLOSURE_CONTRACT_ADDRESS || '').trim();

// Poll the DisclosureGrants OData read until a predicate holds (or timeout).
async function pollGrantRow(contractAddress, grantee, label, predicate) {
    const filter = encodeURIComponent(`contractAddress eq '${contractAddress}' and grantee eq '${grantee}'`);
    const deadline = Date.now() + READ_TIMEOUT_MS;
    let lastSeen = null;
    while (Date.now() < deadline) {
        const r = await get(`/DisclosureGrants?$filter=${filter}`);
        if (r.status !== 200) fail(`GET DisclosureGrants → HTTP ${r.status}: ${pretty(r.body)}`);
        const row = (r.body?.value || [])[0] || null;
        const tag = row ? `active=${row.isActive} level=${row.level} tx=${(row.grantedTxHash || '').slice(0, 8)}` : 'no-row';
        if (tag !== lastSeen) { process.stdout.write(`\n     [${label}] ${tag}`); lastSeen = tag; }
        else process.stdout.write('.');
        if (predicate(row)) { process.stdout.write('\n'); return row; }
        await sleep(READ_POLL_MS);
    }
    fail(`[${label}] DisclosureGrants did not reach expected state within ${READ_TIMEOUT_MS / 1000}s`);
}

(async () => {
    await waitForServer();

    step('1. connectWallet');
    let r = await post('/connectWallet', { viewingKey: VK });
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`connectWallet: ${pretty(r.body)}`);
    console.log(`OK   sessionId = ${sessionId}`);

    step('2. connectWalletForSigning (+ await prewarm sync-to-tip)');
    r = await post('/connectWalletForSigning', { sessionId, mnemonic: MNEMONIC });
    if (r.status >= 400) fail(`connectWalletForSigning → ${r.status}: ${pretty(r.body)}`);
    const prewarmJobId = r.body?.jobId;
    if (prewarmJobId) { await pollJob(sessionId, prewarmJobId, 'prewarm'); console.log('OK   facade synced'); }
    else console.log('WARN no prewarm job');

    let contractAddress = REUSE_CONTRACT;
    if (contractAddress) {
        console.log(`\n--- 3. (reusing AttestationVault ${contractAddress}) ---`);
    } else {
        step('3. deployContract(attestation-vault)');
        r = await post('/deployContract', { contractName: 'attestation-vault', sessionId, initialPrivateState: {} });
        if (r.status >= 400) fail(`deployContract → ${r.status}: ${pretty(r.body)}`);
        const deployRes = await pollJob(sessionId, r.body.jobId, 'deploy');
        contractAddress = deployRes.contractAddress;
        if (!contractAddress) fail(`deploy returned no contractAddress: ${pretty(deployRes)}`);
        console.log(`OK   contractAddress = ${contractAddress}`);
    }

    step('4. registerGranteeIdentity (Phase 0) - bind a principal → granteeId');
    // bindingInput is hex so it is valid under the default 'wallet' binding;
    // we grant to whatever granteeId the server derives, tying write↔read.
    const bindingInput = randomBytes(32).toString('hex');
    r = await post('/registerGranteeIdentity', { bindingInput, scope: contractAddress });
    if (r.status >= 400) fail(`registerGranteeIdentity → ${r.status}: ${pretty(r.body)}`);
    const grantee = r.body?.granteeId;
    if (!grantee || !/^[0-9a-f]{64}$/.test(grantee)) fail(`registerGranteeIdentity returned no granteeId: ${pretty(r.body)}`);
    console.log(`OK   granteeId = ${grantee} (binding=${r.body.bindingKind})`);

    const payloadHash = randomBytes(32).toString('hex');
    step(`5. anchorDocument → attest payload ${payloadHash.slice(0, 12)}… (on-chain owner for grant)`);
    r = await post('/anchorDocument', {
        payloadHash: payloadHash, storageRef: 'file:///tmp/disclosure-demo.bin',
        metadata: '{"type":"battery-passport-demo"}', sessionId, contractAddress
    });
    if (r.status >= 400) fail(`anchorDocument → ${r.status}: ${pretty(r.body)}`);
    await pollJob(sessionId, r.body.jobId, 'attest');
    console.log('OK   payload attested');

    step('6. grantDisclosure(level=1 / legitimate-interest)');
    r = await post('/grantDisclosure', { payloadHash, grantee, level: 1, sessionId, contractAddress });
    if (r.status >= 400) fail(`grantDisclosure → ${r.status}: ${pretty(r.body)}`);
    const grantRes = await pollJob(sessionId, r.body.jobId, 'grant');
    console.log(`OK   grant tx accepted on-chain: ${grantRes.txHash}`);

    step('7. GET DisclosureGrants - poll until chain-confirmed active=true (validates live ledger read-back)');
    const grantedRow = await pollGrantRow(contractAddress, grantee, 'read+', row => row && row.isActive === true);
    if (grantedRow.level !== 1) fail(`expected level=1, got ${grantedRow.level}`);
    if (!grantedRow.grantedTxHash) fail('grantedTxHash not recorded on the indexed row');
    console.log(`OK   on-chain grant indexed: active=true level=${grantedRow.level}`);

    step('8. revokeDisclosure');
    r = await post('/revokeDisclosure', { payloadHash, grantee, sessionId, contractAddress });
    if (r.status >= 400) fail(`revokeDisclosure → ${r.status}: ${pretty(r.body)}`);
    const revokeRes = await pollJob(sessionId, r.body.jobId, 'revoke');
    console.log(`OK   revoke tx accepted on-chain: ${revokeRes.txHash}`);

    step('9. GET DisclosureGrants - poll until active=false (revoke reflected)');
    await pollGrantRow(contractAddress, grantee, 'read-', row => row && row.isActive === false);
    console.log('OK   grant deactivated after revoke');

    console.log('\nDISCLOSURE E2E PASSED.');
    console.log(`Contract:  ${contractAddress}`);
    console.log(`Grantee:   ${grantee}`);
    console.log(`Payload:   ${payloadHash}`);
})();
