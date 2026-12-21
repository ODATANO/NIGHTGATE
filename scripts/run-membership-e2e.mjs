// Checks field equality and set membership attestations live, including values outside the set that must fail.
// Run: node --env-file=.env scripts/run-membership-e2e.mjs
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC.

import { blake2b } from '@noble/hashes/blake2b';
import { bytesToHex } from '@noble/hashes/utils';
import { fail, step, pretty, post, fn, pollJob, pollVerify, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();

const blake2b256Hex = (s) => bytesToHex(blake2b(Buffer.from(s, 'utf8'), { dkLen: 32 }));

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

    step('4. prepareDocumentProof (mixed uint + bytes fields)');
    const document = {
        chemistry: 'NMC811',
        origin: 'EEA',
        capacityKwh: 120,
        batch: `membership-e2e-${Date.now()}`
    };
    r = await post('/prepareDocumentProof', {
        document: document,
        proofFields: [
            { field: 'chemistry', kind: 'bytes' },
            { field: 'origin', kind: 'bytes' },
            { field: 'capacityKwh' }
        ]
    });
    if (r.status >= 400) fail(`prepareDocumentProof → ${r.status}: ${pretty(r.body)}`);
    const payloadHash = r.body.payloadHash;
    const contentRoot = r.body.contentRoot;
    const schemaId = r.body.schemaId;
    const fields = r.body.fields;
    const pick = (name) => fields.find(f => f.field === name) || fail(`prepared field '${name}' missing`);
    const chem = pick('chemistry');
    const origin = pick('origin');
    const capacity = pick('capacityKwh');
    if (chem.kind !== 'bytes' || chem.valueDigest !== blake2b256Hex('NMC811')) {
        fail(`chemistry field not a bytes leaf with the expected digest: ${pretty(chem)}`);
    }
    if (capacity.kind !== 'uint' || capacity.value !== '120000') fail(`capacity field unexpected: ${pretty(capacity)}`);
    console.log(`OK   payloadHash = ${payloadHash.slice(0, 12)}…, contentRoot = ${contentRoot.slice(0, 12)}…`);

    step('5. anchorDocument (attest the payload so the session owns it)');
    r = await post('/anchorDocument', {
        payloadHash: payloadHash, storageRef: 'file:///tmp/membership-demo.json',
        metadata: '{"type":"membership-e2e"}', sessionId, contractAddress
    });
    if (r.status >= 400) fail(`anchorDocument → ${r.status}: ${pretty(r.body)}`);
    const attesterId = r.body.attesterId;
    await pollJob(sessionId, r.body.jobId, 'attest');
    console.log(`OK   payload attested (attester ${String(attesterId).slice(0, 12)}…)`);

    step('6. proveFieldEquality (anchors root in-flow, proves chemistry == NMC811)');
    r = await post('/proveFieldEquality', {
        payloadHash, fieldKey: chem.fieldKey,
        expectedValue: 'NMC811',
        fieldSalt: chem.salt,
        contentRoot, schemaId,
        siblings: chem.siblings,
        dirs: chem.dirs,
        sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveFieldEquality → ${r.status}: ${pretty(r.body)}`);
    const eqRes = await pollJob(sessionId, r.body.jobId, 'equality');
    if (eqRes?.claim?.expectedDigest !== chem.valueDigest) fail(`equality claim digest mismatch: ${pretty(eqRes)}`);
    console.log(`OK   equality proven in tx ${eqRes.proof.proofValue.slice(0, 16)}…`);

    step('7. Crawler-free verifyPredicate (bytesEquality)');
    const eqVerify = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash, fieldKey: chem.fieldKey,
        predicate: 'bytesEquality', expectedDigest: chem.valueDigest
    }), 'equality');
    if (eqVerify.proven !== true) fail(`equality: expected proven=true: ${pretty(eqVerify)}`);
    console.log('OK   equality claim verified from live state');

    step('8. prepareMembershipSet (canonical root + path; verifier lane cross-check)');
    const ALLOWED = ['EEA', 'CH', 'NO', 'UK'];
    r = await post('/prepareMembershipSet', { allowedValues: ALLOWED, value: 'EEA' });
    if (r.status >= 400) fail(`prepareMembershipSet → ${r.status}: ${pretty(r.body)}`);
    const setRoot = r.body.setRoot;
    if (r.body.memberCount !== 4) fail(`expected memberCount=4: ${pretty(r.body)}`);
    const verifierLane = await post('/prepareMembershipSet', { allowedValues: [...ALLOWED].reverse() });
    if (verifierLane.body?.setRoot !== setRoot) fail('canonical set root differs between permuted lists');
    console.log(`OK   setRoot = ${setRoot.slice(0, 16)}… (canonical across permutations)`);

    step('9. Mixed batch: numeric + membership + duplicate equality (dropped)');
    const batchClaims = [
        {   // numeric: capacity (120 kWh x1000) >= 100000
            fieldKey: capacity.fieldKey, value: capacity.value, salt: capacity.salt,
            siblings: capacity.siblings, dirs: capacity.dirs,
            predicate: 'greaterOrEqual', threshold: '100000', unit: 'mkWh'
        },
        {   // membership via the allowedValues lane (server builds root + path)
            fieldKey: origin.fieldKey, value: 'EEA', salt: origin.salt,
            allowedValues: ALLOWED,
            siblings: origin.siblings, dirs: origin.dirs,
            predicate: 'setMembership'
        },
        {   // exact duplicate of the step-6 equality claim: must be dropped
            fieldKey: chem.fieldKey, expectedDigest: chem.valueDigest, salt: chem.salt,
            siblings: chem.siblings, dirs: chem.dirs,
            predicate: 'bytesEquality'
        },
        {   // and the SAME equality claim again: proves per-kind dedup
            fieldKey: chem.fieldKey, expectedValue: 'NMC811', salt: chem.salt,
            siblings: chem.siblings, dirs: chem.dirs,
            predicate: 'bytesEquality'
        }
    ];
    r = await post('/proveClaims', {
        payloadHash, claims: batchClaims, sessionId, contractAddress
    });
    if (r.status >= 400) fail(`proveClaims → ${r.status}: ${pretty(r.body)}`);
    if (r.body.droppedDuplicates !== 1) fail(`expected droppedDuplicates=1, got ${r.body.droppedDuplicates}`);
    const accepted = r.body.claims;
    if (accepted.length !== 3) fail(`expected 3 accepted claims, got ${accepted.length}`);
    const batchRes = await pollJob(sessionId, r.body.jobId, 'batch+');
    const batchTx = batchRes?.proof?.proofValue;
    if (!batchTx) fail(`batch result has no proof.proofValue: ${pretty(batchRes)}`);
    console.log(`OK   ONE tx for numeric + membership + equality: ${batchTx.slice(0, 16)}…`);

    step('10. Per-claim crawler-free verification (all three kinds)');
    const numVerify = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash, fieldKey: capacity.fieldKey,
        predicate: 'greaterOrEqual', threshold: '100000'
    }), 'numeric');
    if (numVerify.proven !== true) fail(`numeric: expected proven=true: ${pretty(numVerify)}`);
    const memVerify = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash, fieldKey: origin.fieldKey,
        predicate: 'setMembership', setRoot
    }), 'membership');
    if (memVerify.proven !== true) fail(`membership: expected proven=true: ${pretty(memVerify)}`);
    console.log('OK   numeric + membership + (step 7) equality all verified from live state');

    step('11. NEGATIVE a: value outside the allow-list → 400, no job');
    r = await post('/proveFieldMembership', {
        payloadHash, fieldKey: origin.fieldKey, value: 'US',
        fieldSalt: origin.salt,
        allowedValues: ALLOWED,
        siblings: origin.siblings,
        dirs: origin.dirs,
        sessionId, contractAddress
    });
    if (r.status !== 400) fail(`expected 400 for a non-member value, got ${r.status}: ${pretty(r.body)}`);
    console.log('OK   non-member rejected up-front (no proving budget spent)');

    step('12. NEGATIVE b: set path from a DIFFERENT list → local proving abort, atomic');
    const otherList = ['CH', 'NO'];
    const otherPath = await post('/prepareMembershipSet', { allowedValues: otherList, value: 'CH' });
    if (otherPath.status >= 400) fail(`prepareMembershipSet(other) → ${otherPath.status}`);
    const freshNumeric = {
        fieldKey: capacity.fieldKey, value: capacity.value, salt: capacity.salt,
        siblings: capacity.siblings, dirs: capacity.dirs,
        predicate: 'greaterOrEqual', threshold: '50000', unit: 'mkWh' // fresh claim key
    };
    const wrongMembership = {
        fieldKey: origin.fieldKey, valueDigest: origin.valueDigest, salt: origin.salt, // digest('EEA')
        setRoot: otherPath.body.setRoot,                            // root over [CH, NO]
        setSiblings: otherPath.body.setSiblings,    // path of 'CH', not 'EEA'
        setDirs: otherPath.body.setDirs,
        siblings: origin.siblings, dirs: origin.dirs,
        predicate: 'setMembership'
    };
    r = await post('/proveClaims', {
        payloadHash, claims: [freshNumeric, wrongMembership], sessionId, contractAddress
    });
    if (r.status >= 400) fail(`negative batch submit → ${r.status}: ${pretty(r.body)}`);
    const negRes = await pollJob(sessionId, r.body.jobId, 'batch-', { expect: 'fail' });
    if (!negRes.failed) fail('negative batch did not fail');
    const negMsg = `${negRes.errorCode ?? ''} ${negRes.errorMessage ?? ''}`.trim();
    if (/timed out|stalled|sync/i.test(negMsg)) {
        fail(`negative batch failed on a SYNC issue, not a membership rejection: ${negMsg} :: re-run when the public indexer is healthy`);
    }
    console.log(`OK   wrong-set membership rejected during local execution: ${negMsg}`);

    step('13. Atomicity: the fresh TRUE claim of the aborted batch must NOT be on-chain');
    const ghost = await pollVerify(fn('verifyPredicate', {
        contractAddress, attesterId, payloadHash, fieldKey: capacity.fieldKey,
        predicate: 'greaterOrEqual', threshold: '50000'
    }), 'ghost-claim', { expectTrue: false });
    if (ghost.verified === true) fail('aborted batch leaked a claim on-chain (atomicity violated)');
    console.log('OK   nothing from the aborted batch reached the chain');

    console.log('\nMEMBERSHIP E2E PASSED.');
    console.log(`Contract:     ${contractAddress}`);
    console.log(`Equality tx:  ${eqRes.proof.proofValue}`);
    console.log(`Batch tx:     ${batchTx}`);
    console.log(`Payload:      ${payloadHash}`);
    console.log(`Set root:     ${setRoot}`);
})();
