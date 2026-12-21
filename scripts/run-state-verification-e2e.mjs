// Checks that attestation, document, predicate and disclosure reads verify from live contract state without the crawler.
// Run: node --env-file=.env scripts/run-state-verification-e2e.mjs, ideally with the server crawler disabled
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC, optional STATE_CONTRACT_ADDRESS to reuse a vault.

import { randomBytes } from 'node:crypto';
import {
    READ_TIMEOUT_MS, READ_POLL_MS, fail, step, pretty, sleep, post, get, fn, guid, pollJob, pollVerify, waitForServer, walletCredentials
} from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();
const REUSE_CONTRACT = (process.env.STATE_CONTRACT_ADDRESS || '').trim();

// Reindex from live state, then read the grant row until a predicate holds.
async function reindexAndPollGrant(contractAddress, grantee, label, predicate) {
    const filter = encodeURIComponent(`contractAddress eq '${contractAddress.toLowerCase()}' and grantee eq '${grantee}'`);
    const deadline = Date.now() + READ_TIMEOUT_MS;
    let lastSeen = null;
    while (Date.now() < deadline) {
        // Crawler-free reconcile from live contract state, THEN read.
        const rr = await post('/reindexDisclosures', { contractAddress });
        if (rr.status !== 200) fail(`reindexDisclosures → HTTP ${rr.status}: ${pretty(rr.body)}`);
        const r = await get(`/DisclosureGrants?$filter=${filter}`);
        if (r.status !== 200) fail(`GET DisclosureGrants → HTTP ${r.status}: ${pretty(r.body)}`);
        const row = (r.body?.value || [])[0] || null;
        const tag = `active=${row?.isActive} (reindex active=${rr.body?.active})`;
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
    if (r.body?.jobId) { await pollJob(sessionId, r.body.jobId, 'prewarm'); console.log('OK   facade synced'); }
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

    step('4. registerGranteeIdentity - bind principal → granteeId');
    r = await post('/registerGranteeIdentity', { bindingInput: randomBytes(32).toString('hex'), scope: contractAddress });
    if (r.status >= 400) fail(`registerGranteeIdentity → ${r.status}: ${pretty(r.body)}`);
    const grantee = r.body?.granteeId;
    if (!grantee || !/^[0-9a-f]{64}$/.test(grantee)) fail(`no granteeId: ${pretty(r.body)}`);
    console.log(`OK   granteeId = ${grantee}`);

    const payloadHash = randomBytes(32).toString('hex');
    step(`5. anchorDocument → attest payload ${payloadHash.slice(0, 12)}…`);
    r = await post('/anchorDocument', {
        payloadHash: payloadHash, storageRef: 'file:///tmp/state-verify-demo.bin',
        metadata: '{"type":"state-verification-demo"}', sessionId, contractAddress
    });
    if (r.status >= 400) fail(`anchorDocument → ${r.status}: ${pretty(r.body)}`);
    const anchorId = r.body?.anchorId;
    if (!anchorId) fail(`anchorDocument returned no anchorId: ${pretty(r.body)}`);
    const attesterId = r.body?.attesterId;
    if (!/^[0-9a-f]{64}$/.test(String(attesterId))) fail(`anchorDocument returned no attesterId: ${pretty(r.body)}`);
    await pollJob(sessionId, r.body.jobId, 'attest');
    console.log(`OK   payload attested (anchorId=${anchorId})`);

    step('6. verifyAttestation - crawler-free, poll until verified=true');
    const av = await pollVerify(fn('verifyAttestation', { contractAddress, attesterId, payloadHash }), 'verifyAttestation');
    if (av.attested !== true) fail(`expected attested=true: ${pretty(av)}`);
    if (av.attesterId !== attesterId) fail(`record carries another attester: ${pretty(av)}`);
    console.log(`OK   attestation confirmed from live state (attesterId=${(av.attesterId || '').slice(0, 12)}…)`);

    step('7. verifyDocument with contractAddress - crawler-free fallback');
    const vd = await pollVerify(
        fn('verifyDocument', { anchorId: guid(anchorId), payloadHash, contractAddress }),
        'verifyDocument');
    console.log(`OK   document verified via state fallback (anchoredTxHash=${(vd.anchoredTxHash || '').slice(0, 10)}…)`);

    step('8. proveFieldPredicate (demoValue=5 <= threshold=10, root-bound)');
    // Numeric predicates are field-bound (there is no commitment-only
    // predicate action). Build a tiny content tree and anchor it in-flow
    // (anchorContentRoot + proveFieldPredicate).
    r = await post('/prepareDocumentProof', {
        document: { demoValue: 5 },
        proofFields: [{ field: 'demoValue', scale: 1 }]
    });
    if (r.status >= 400) fail(`prepareDocumentProof → ${r.status}: ${pretty(r.body)}`);
    const demoField = r.body.fields.find(f => f.field === 'demoValue');
    const demoRoot = r.body.contentRoot;
    const demoSchemaId = r.body.schemaId;
    r = await post('/proveFieldPredicate', {
        payloadHash, fieldKey: demoField.fieldKey, value: demoField.value, fieldSalt: demoField.salt,
        predicate: 'lessOrEqual', threshold: '10', unit: 'demo',
        contentRoot: demoRoot, schemaId: demoSchemaId,
        siblings: demoField.siblings, dirs: demoField.dirs,
        sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveFieldPredicate → ${r.status}: ${pretty(r.body)}`);
    const predicateAttestationId = r.body?.predicateAttestationId;
    if (!predicateAttestationId) fail(`no predicateAttestationId: ${pretty(r.body)}`);
    await pollJob(sessionId, r.body.jobId, 'predicate');
    console.log(`OK   field predicate proven on-chain (predicateAttestationId=${predicateAttestationId})`);

    step('9. verifyPredicateAttestation - crawler-free fallback');
    await pollVerify(fn('verifyPredicateAttestation', { predicateAttestationId: guid(predicateAttestationId) }),
        'verifyPredicateAttestation');
    console.log('OK   predicate result confirmed from live state');

    step('10. grantDisclosure(level=1) → reindexDisclosures → active=true');
    r = await post('/grantDisclosure', { payloadHash, grantee, level: 1, sessionId, contractAddress });
    if (r.status >= 400) fail(`grantDisclosure → ${r.status}: ${pretty(r.body)}`);
    await pollJob(sessionId, r.body.jobId, 'grant');
    const grantedRow = await reindexAndPollGrant(contractAddress, grantee, 'reindex+', row => row && row.isActive === true);
    if (grantedRow.level !== 1) fail(`expected level=1, got ${grantedRow.level}`);
    console.log('OK   grant reconciled from live state: active=true');

    step('11. revokeDisclosure → reindexDisclosures → active=false');
    r = await post('/revokeDisclosure', { payloadHash, grantee, sessionId, contractAddress });
    if (r.status >= 400) fail(`revokeDisclosure → ${r.status}: ${pretty(r.body)}`);
    await pollJob(sessionId, r.body.jobId, 'revoke');
    await reindexAndPollGrant(contractAddress, grantee, 'reindex-', row => row && row.isActive === false);
    console.log('OK   revoke reconciled from live state: active=false');

    console.log('\nSTATE-VERIFICATION E2E PASSED (crawler-free).');
    console.log(`Contract:  ${contractAddress}`);
    console.log(`Grantee:   ${grantee}`);
    console.log(`Payload:   ${payloadHash}`);
    console.log('\nNote: with cds.requires.nightgate.crawler.enabled=false every confirmation above');
    console.log('came from queryContractState, not from a locally indexed txHash.');
})();
