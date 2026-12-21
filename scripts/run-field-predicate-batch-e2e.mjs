// Checks field-predicate batches live: one tx with duplicates dropped, and a batch with a false claim that lands nothing.
// Run: node --env-file=.env scripts/run-field-predicate-batch-e2e.mjs
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC.

import { fail, step, pretty, post, fn, pollJob, pollVerify, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();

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

    step('3. deployContract(attestation-vault)');
    r = await post('/deployContract', { contractName: 'attestation-vault', sessionId, initialPrivateState: {} });
    if (r.status >= 400) fail(`deployContract → ${r.status}: ${pretty(r.body)}`);
    const deployRes = await pollJob(sessionId, r.body.jobId, 'deploy');
    const contractAddress = deployRes.contractAddress;
    if (!contractAddress) fail(`deploy returned no contractAddress: ${pretty(deployRes)}`);
    console.log(`OK   contractAddress = ${contractAddress}`);

    step('4. prepareDocumentProof (three numeric fields, salted leaves)');
    const document = { carbonFootprint: 47.3, capacityKwh: 120, recycledPct: 0.85, batch: `field-batch-e2e-${Date.now()}` };
    r = await post('/prepareDocumentProof', {
        document: document,
        proofFields: [{ field: 'carbonFootprint' }, { field: 'capacityKwh' }, { field: 'recycledPct' }]
    });
    if (r.status >= 400) fail(`prepareDocumentProof → ${r.status}: ${pretty(r.body)}`);
    const payloadHash = r.body.payloadHash;
    const contentRoot = r.body.contentRoot;
    const schemaId = r.body.schemaId;
    const prepared = r.body.fields;
    // value = scaled integer (x1000): 47300 / 120000 / 850
    const FIELDS = ['carbonFootprint', 'capacityKwh', 'recycledPct'].map(name =>
        prepared.find(f => f.field === name) || fail(`prepared field '${name}' missing`));
    if (FIELDS[0].value !== '47300' || FIELDS[1].value !== '120000' || FIELDS[2].value !== '850') fail(`unexpected scaled values: ${pretty(FIELDS)}`);
    console.log(`OK   payloadHash = ${payloadHash.slice(0, 12)}…, contentRoot = ${contentRoot.slice(0, 16)}…`);

    step(`5. anchorDocument → attest payload ${payloadHash.slice(0, 12)}…`);
    r = await post('/anchorDocument', {
        payloadHash: payloadHash, storageRef: 'file:///tmp/field-batch-demo.bin',
        metadata: '{"type":"field-predicate-batch-e2e"}', sessionId, contractAddress
    });
    if (r.status >= 400) fail(`anchorDocument → ${r.status}: ${pretty(r.body)}`);
    const attesterId = r.body.attesterId;
    await pollJob(sessionId, r.body.jobId, 'attest');
    console.log(`OK   payload attested (attester ${String(attesterId).slice(0, 12)}…)`);

    const claimFor = (idx, predicate, threshold) => {
        const f = FIELDS[idx];
        return {
            fieldKey: f.fieldKey, value: f.value, salt: f.salt,
            siblings: f.siblings, dirs: f.dirs, predicate,
            threshold: String(threshold),
            unit: 'e2e-unit'
        };
    };
    const claims = [
        claimFor(0, 'lessOrEqual', 50000),
        claimFor(1, 'greaterOrEqual', 100000),
        claimFor(2, 'greaterOrEqual', 500),
        claimFor(0, 'lessOrEqual', 50000) // exact duplicate: must be dropped
    ];

    step('6. proveClaims - POSITIVE (anchor in-batch + 3 claims + 1 dup)');
    r = await post('/proveClaims', {
        payloadHash, contentRoot, schemaId,
        claims: claims,
        sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveClaims(+) → ${r.status}: ${pretty(r.body)}`);
    if (r.body.droppedDuplicates !== 1) fail(`expected droppedDuplicates=1, got ${r.body.droppedDuplicates}`);
    const respClaims = r.body.claims;
    if (respClaims.length !== 3) fail(`expected 3 accepted claims, got ${respClaims.length}`);
    console.log(`OK   accepted 3 claims, dropped 1 duplicate; jobId=${r.body.jobId}`);

    const batchRes = await pollJob(sessionId, r.body.jobId, 'batch+');
    const txHash = batchRes?.proof?.proofValue;
    if (!txHash) fail(`batch result has no proof.proofValue txHash: ${pretty(batchRes)}`);
    if (!Array.isArray(batchRes.claims) || batchRes.claims.length !== 3) fail(`batch result claims malformed: ${pretty(batchRes)}`);
    console.log(`OK   ONE tx for anchor + 3 proofs: ${txHash.slice(0, 16)}…`);

    step('7. Per-claim crawler-free verification (verifyPredicate)');
    for (const [i, c] of [[0, claims[0]], [1, claims[1]], [2, claims[2]]]) {
        const v = await pollVerify(fn('verifyPredicate', {
            contractAddress, attesterId, payloadHash,
            predicate: c.predicate, threshold: c.threshold, fieldKey: c.fieldKey
        }), `claim${i}`);
        if (v.proven !== true) fail(`claim${i}: expected proven=true: ${pretty(v)}`);
    }
    console.log('OK   all 3 claims independently verified from live state');

    step('8. proveClaims - NEGATIVE (1 true + 1 FALSE claim → whole batch must abort)');
    const negClaims = [
        claimFor(1, 'lessOrEqual', 200000),  // true on its own (120000 <= 200000)
        claimFor(0, 'lessOrEqual', 100)      // FALSE (47300 <= 100)
    ];
    r = await post('/proveClaims', {
        payloadHash, claims: negClaims, sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveClaims(-) → ${r.status}: ${pretty(r.body)}`);
    const negRes = await pollJob(sessionId, r.body.jobId, 'batch-', { expect: 'fail' });
    if (!negRes.failed) fail('negative batch did not fail');
    const negMsg = `${negRes.errorCode ?? ''} ${negRes.errorMessage ?? ''}`.trim();
    if (/timed out|stalled|sync/i.test(negMsg)) {
        fail(`negative batch failed on a SYNC issue, not a predicate rejection: ${negMsg} - re-run when the public indexer is healthy`);
    }
    console.log(`OK   negative batch rejected during local execution: ${negMsg}`);

    step('9. Atomicity: the TRUE claim of the aborted batch must NOT be on-chain');
    const ghost = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash,
        predicate: negClaims[0].predicate, threshold: negClaims[0].threshold, fieldKey: negClaims[0].fieldKey
    }), 'ghost-claim', { expectTrue: false });
    if (ghost.verified === true) fail('aborted batch leaked a claim on-chain (atomicity violated)');
    console.log('OK   nothing from the aborted batch reached the chain');

    console.log('\nFIELD-PREDICATE BATCH E2E PASSED.');
    console.log(`Contract:   ${contractAddress}`);
    console.log(`Batch tx:   ${txHash}`);
    console.log(`Payload:    ${payloadHash}`);
})();
