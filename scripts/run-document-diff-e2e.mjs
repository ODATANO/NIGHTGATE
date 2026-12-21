// Checks document integrity and diff attestations live, including failing masks and wrong counts that must not land.
// Run: node --env-file=.env scripts/run-document-diff-e2e.mjs
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC.

import { fail, step, pretty, post, fn, pollJob, pollVerify, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();

// Both documents MUST use the same ordered proofFields list: slot alignment
// is positional (part of the claim's semantics).
const PROOF_FIELDS = [
    { field: 'chemistry', kind: 'bytes' },
    { field: 'origin', kind: 'bytes' },
    { field: 'capacityKwh' }
];

async function prepare(document, label) {
    const r = await post('/prepareDocumentProof', {
        document: document,
        proofFields: PROOF_FIELDS
    });
    if (r.status >= 400) fail(`prepareDocumentProof(${label}) → ${r.status}: ${pretty(r.body)}`);
    return {
        payloadHash: r.body.payloadHash,
        contentRoot: r.body.contentRoot,
        schemaId: r.body.schemaId,
        schema: r.body.schema,
        fields: r.body.fields,
        leaves: r.body.leaves,
        opening: r.body.opening
    };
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

    step('3. deployContract(attestation-vault)');
    r = await post('/deployContract', { contractName: 'attestation-vault', sessionId, initialPrivateState: {} });
    if (r.status >= 400) fail(`deployContract → ${r.status}: ${pretty(r.body)}`);
    const deployRes = await pollJob(sessionId, r.body.jobId, 'deploy');
    const contractAddress = deployRes.contractAddress;
    if (!contractAddress) fail(`deploy returned no contractAddress: ${pretty(deployRes)}`);
    console.log(`OK   contractAddress = ${contractAddress}`);

    step('4. prepareDocumentProof for v1 and a changed v2 (same field order)');
    const stamp = `document-diff-e2e-${Date.now()}`;
    // v2: capacity changes (slot 2) and origin is DROPPED (slot 1 presence
    // change); chemistry (slot 0) stays identical.
    const docV1 = { chemistry: 'NMC811', origin: 'EEA', capacityKwh: 120, batch: stamp };
    const docV2 = { chemistry: 'NMC811', capacityKwh: 135, batch: stamp };
    const v1 = await prepare(docV1, 'v1');
    const v2 = await prepare(docV2, 'v2');
    if (v1.leaves.length !== 16 || v1.schema.length !== 16 || v1.opening.slots.length !== 16) fail('prepare(v1) did not export 16 leaves + schema + opening');
    if (!/^[0-9a-f]{64}$/.test(v1.schemaId || '')) fail(`prepare(v1) did not export a schemaId: ${pretty(v1.schemaId)}`);
    if (v1.schemaId !== v2.schemaId) fail('same proofFields list must yield the same schemaId for both versions');
    if (v1.leaves[1] === v2.leaves[1]) fail('slot 1 (origin dropped) should be leaf-different across versions');
    // Salted leaves: even identical values yield different leaf hashes across seeds.
    if (v1.leaves[0] === v2.leaves[0]) fail('salted leaves must differ across documents even for identical values');
    // Changed slots: 1 (presence) + 2 (value) -> mask 0b110 = 6, count 2.
    const ALLOWED_MASK = 6;
    const DIFF_COUNT = 2;
    console.log(`OK   v1 = ${v1.payloadHash.slice(0, 12)}…, v2 = ${v2.payloadHash.slice(0, 12)}…`);

    step('5. anchorDocument for BOTH versions (session owns both payloads)');
    let attesterId;
    for (const [doc, label] of [[v1, 'v1'], [v2, 'v2']]) {
        r = await post('/anchorDocument', {
            payloadHash: doc.payloadHash, storageRef: `file:///tmp/${stamp}-${label}.json`,
            metadata: `{"type":"document-diff-e2e","version":"${label}"}`, sessionId, contractAddress
        });
        if (r.status >= 400) fail(`anchorDocument(${label}) → ${r.status}: ${pretty(r.body)}`);
        attesterId = r.body.attesterId;
        await pollJob(sessionId, r.body.jobId, `attest-${label}`);
    }
    console.log('OK   both payloads attested');

    step('6. proveDocumentIntegrity (anchors both roots in-flow, mask covers the changes)');
    r = await post('/proveDocumentIntegrity', {
        payloadHashA: v1.payloadHash, payloadHashB: v2.payloadHash,
        allowedMask: ALLOWED_MASK,
        schema: v1.schema, openingA: v1.opening, openingB: v2.opening,
        contentRootA: v1.contentRoot, contentRootB: v2.contentRoot, schemaId: v1.schemaId,
        sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveDocumentIntegrity → ${r.status}: ${pretty(r.body)}`);
    const integRes = await pollJob(sessionId, r.body.jobId, 'integrity');
    if (integRes?.claim?.allowedMask !== ALLOWED_MASK) fail(`integrity claim mask mismatch: ${pretty(integRes)}`);
    console.log(`OK   unchanged-except proven in tx ${integRes.proof.proofValue.slice(0, 16)}…`);

    step('7. Crawler-free verifyPredicate (documentIntegrity)');
    const integVerify = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash: v1.payloadHash, payloadHashB: v2.payloadHash,
        predicate: 'documentIntegrity', allowedMask: ALLOWED_MASK
    }), 'integrity');
    if (integVerify.proven !== true) fail(`integrity: expected proven=true: ${pretty(integVerify)}`);
    console.log('OK   integrity claim verified from live state');

    step('8. proveDocumentDiff (k = actual difference count; roots already anchored)');
    r = await post('/proveDocumentDiff', {
        payloadHashA: v1.payloadHash, payloadHashB: v2.payloadHash,
        k: DIFF_COUNT,
        schema: v1.schema, openingA: v1.opening, openingB: v2.opening,
        sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveDocumentDiff → ${r.status}: ${pretty(r.body)}`);
    const diffRes = await pollJob(sessionId, r.body.jobId, 'diff');
    if (diffRes?.claim?.k !== DIFF_COUNT) fail(`diff claim k mismatch: ${pretty(diffRes)}`);
    console.log(`OK   ${DIFF_COUNT}-of-16 distinctness proven in tx ${diffRes.proof.proofValue.slice(0, 16)}…`);

    step('9. Crawler-free verifyPredicate (documentDiff)');
    const diffVerify = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash: v1.payloadHash, payloadHashB: v2.payloadHash,
        predicate: 'documentDiff', k: DIFF_COUNT
    }), 'diff');
    if (diffVerify.proven !== true) fail(`diff: expected proven=true: ${pretty(diffVerify)}`);
    console.log('OK   diff claim verified from live state');

    step('10. Batch lane: numeric claim on v1 + documentDiff (k=1) in ONE tx');
    const capacity = v1.fields.find(f => f.field === 'capacityKwh') || fail('capacityKwh field missing');
    const batchClaims = [
        {   // numeric: capacity (120 kWh x1000) >= 100000
            fieldKey: capacity.fieldKey, value: capacity.value, salt: capacity.salt,
            siblings: capacity.siblings, dirs: capacity.dirs,
            predicate: 'greaterOrEqual', threshold: '100000', unit: 'mkWh'
        },
        {   // fresh diff tuple (k=1 differs from step 8's k=2)
            predicate: 'documentDiff', payloadHashB: v2.payloadHash, k: 1,
            schema: v1.schema, openingA: v1.opening, openingB: v2.opening
        }
    ];
    r = await post('/proveClaims', {
        payloadHash: v1.payloadHash, claims: batchClaims, sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveClaims → ${r.status}: ${pretty(r.body)}`);
    const batchRes = await pollJob(sessionId, r.body.jobId, 'batch+');
    const batchTx = batchRes?.proof?.proofValue;
    if (!batchTx) fail(`batch result has no proof.proofValue: ${pretty(batchRes)}`);
    const k1Verify = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash: v1.payloadHash, payloadHashB: v2.payloadHash,
        predicate: 'documentDiff', k: 1
    }), 'batch-diff');
    if (k1Verify.proven !== true) fail(`batch diff: expected proven=true: ${pretty(k1Verify)}`);
    console.log(`OK   ONE tx for numeric + documentDiff: ${batchTx.slice(0, 16)}…`);

    step('11. NEGATIVE a: mask missing the dropped field → local proving abort');
    r = await post('/proveDocumentIntegrity', {
        payloadHashA: v1.payloadHash, payloadHashB: v2.payloadHash,
        allowedMask: 4, // covers only the capacity change, NOT the dropped origin
        schema: v1.schema, openingA: v1.opening, openingB: v2.opening,
        sessionId, contractAddress
    });
    if (r.status >= 400) fail(`negative integrity submit → ${r.status}: ${pretty(r.body)}`);
    const negInteg = await pollJob(sessionId, r.body.jobId, 'integrity-', { expect: 'fail' });
    if (!negInteg.failed) fail('negative integrity did not fail');
    const negIntegMsg = `${negInteg.errorCode ?? ''} ${negInteg.errorMessage ?? ''}`.trim();
    if (/timed out|stalled|sync/i.test(negIntegMsg)) {
        fail(`negative integrity failed on a SYNC issue, not the mask: ${negIntegMsg} :: re-run when the public indexer is healthy`);
    }
    const ghostInteg = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash: v1.payloadHash, payloadHashB: v2.payloadHash,
        predicate: 'documentIntegrity', allowedMask: 4
    }), 'ghost-integrity', { expectTrue: false });
    if (ghostInteg.verified === true) fail('aborted integrity proof leaked a claim on-chain');
    console.log(`OK   presence change outside the mask rejected locally: ${negIntegMsg}`);

    step('12. NEGATIVE b: k above the actual count → local proving abort');
    r = await post('/proveDocumentDiff', {
        payloadHashA: v1.payloadHash, payloadHashB: v2.payloadHash,
        k: DIFF_COUNT + 1,
        schema: v1.schema, openingA: v1.opening, openingB: v2.opening,
        sessionId, contractAddress
    });
    if (r.status >= 400) fail(`negative diff submit → ${r.status}: ${pretty(r.body)}`);
    const negDiff = await pollJob(sessionId, r.body.jobId, 'diff-', { expect: 'fail' });
    if (!negDiff.failed) fail('negative diff did not fail');
    const negDiffMsg = `${negDiff.errorCode ?? ''} ${negDiff.errorMessage ?? ''}`.trim();
    if (/timed out|stalled|sync/i.test(negDiffMsg)) {
        fail(`negative diff failed on a SYNC issue, not the count: ${negDiffMsg} :: re-run when the public indexer is healthy`);
    }
    const ghostDiff = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash: v1.payloadHash, payloadHashB: v2.payloadHash,
        predicate: 'documentDiff', k: DIFF_COUNT + 1
    }), 'ghost-diff', { expectTrue: false });
    if (ghostDiff.verified === true) fail('aborted diff proof leaked a claim on-chain');
    console.log(`OK   too-high k rejected locally: ${negDiffMsg}`);

    console.log('\nDOCUMENT DIFF E2E PASSED.');
    console.log(`Contract:      ${contractAddress}`);
    console.log(`Integrity tx:  ${integRes.proof.proofValue}`);
    console.log(`Diff tx:       ${diffRes.proof.proofValue}`);
    console.log(`Batch tx:      ${batchTx}`);
    console.log(`Payload v1:    ${v1.payloadHash}`);
    console.log(`Payload v2:    ${v2.payloadHash}`);
})();
