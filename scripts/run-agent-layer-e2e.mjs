// Checks agent grants live: allowlist, session pinning, daily budget, prepareDocumentProof, attestAgentOutput and revoke.
// Run: node --env-file=.env scripts/run-agent-layer-e2e.mjs
// Env: NIGHTGATE_URL, LACE_VIEWING_KEY, LACE_MNEMONIC.

import { createHash, randomBytes } from 'node:crypto';
import { blake2b } from '@noble/hashes/blake2b';
import { bytesToHex } from '@noble/hashes/utils';
import { fail, step, pretty, post, get, fn, pollJob, pollVerify, waitForServer, walletCredentials } from './lib/e2e-client.mjs';

const { viewingKey: VK, mnemonic: MNEMONIC } = walletCredentials();

const blake2b256Hex = (s) => bytesToHex(blake2b(Buffer.from(s, 'utf8'), { dkLen: 32 }));

function expectStatus(r, want, label) {
    if (r.status !== want) fail(`${label}: expected HTTP ${want}, got ${r.status}: ${pretty(r.body)}`);
    console.log(`OK   ${label} → ${want}`);
}

(async () => {
    await waitForServer();

    // ---- Operator lane -----------------------------------------------------

    step('1. connectWallet (operator)');
    let r = await post('/connectWallet', { viewingKey: VK });
    const sessionId = r.body?.sessionId;
    if (!sessionId) fail(`connectWallet: ${pretty(r.body)}`);
    console.log(`OK   sessionId = ${sessionId}`);

    step('2. connectWalletForSigning (+ await prewarm sync-to-tip)');
    r = await post('/connectWalletForSigning', { sessionId, mnemonic: MNEMONIC });
    if (r.status >= 400) fail(`connectWalletForSigning → ${r.status}: ${pretty(r.body)}`);
    if (r.body?.jobId) { await pollJob(sessionId, r.body.jobId, 'prewarm'); console.log('OK   facade synced'); }

    step('3. deployContract(attestation-vault)');
    r = await post('/deployContract', { contractName: 'attestation-vault', sessionId, initialPrivateState: {} });
    if (r.status >= 400) fail(`deployContract → ${r.status}: ${pretty(r.body)}`);
    const contractAddress = (await pollJob(sessionId, r.body.jobId, 'deploy')).contractAddress;
    if (!contractAddress) fail('deploy returned no contractAddress');
    console.log(`OK   contractAddress = ${contractAddress}`);

    step('4. createAgentGrant (allowlist + budget 3/day)');
    r = await post('/createAgentGrant', {
        sessionId,
        allowedActions: ['anchorDocument', 'proveClaims', 'attestAgentOutput'],
        maxJobsPerDay: 3,
        label: 'e2e-doc-bot'
    });
    if (r.status >= 400) fail(`createAgentGrant → ${r.status}: ${pretty(r.body)}`);
    const { grantId, token } = r.body;
    if (!grantId || !/^ngat_[0-9a-f]{64}$/.test(token ?? '')) fail(`unexpected grant response: ${pretty(r.body)}`);
    console.log(`OK   grantId = ${grantId}, token = ${token.slice(0, 12)}…`);

    // The agent holds the token alone, so its calls carry no operator login.
    const agent = { headers: { 'x-agent-token': token }, login: false };

    // ---- Agent lane: negatives before any spend ----------------------------

    step('5. NEGATIVE: never-grantable + non-allowlisted + foreign session');
    expectStatus(await post('/sendToken', { sessionId, receiverAddress: 'x', amount: '1' }, agent),
        403, 'sendToken with agent token');
    expectStatus(await post('/proveFieldPredicate', { payloadHash: 'a'.repeat(64), sessionId }, agent),
        403, 'proveFieldPredicate (not allowlisted)');
    expectStatus(await post('/anchorDocument', {
        payloadHash: randomBytes(32).toString('hex'), storageRef: 'file:///tmp/x',
        sessionId: '00000000-0000-0000-0000-000000000001', contractAddress
    }, agent), 403, 'anchorDocument with foreign sessionId');

    // ---- Agent lane: the productive flow ------------------------------------

    step('6. prepareDocumentProof (agent, always allowed, no budget)');
    const CONTRACT_DOC = {
        contractId: 'supply-agreement-4711',
        supplier: 'ACME Batteries GmbH',
        contractValueEur: 250000,
        expiryDays: 240,
        warrantyYears: 8
    };
    const PROOF_FIELDS = [{ field: 'contractValueEur' }, { field: 'expiryDays' }];
    r = await post('/prepareDocumentProof', {
        document: CONTRACT_DOC,
        proofFields: PROOF_FIELDS
    }, agent);
    if (r.status >= 400) fail(`prepareDocumentProof → ${r.status}: ${pretty(r.body)}`);
    const { payloadHash, canonicalDocument, contentRoot, schemaId } = r.body;
    const fields = r.body.fields;
    if (blake2b256Hex(canonicalDocument) !== payloadHash) fail('payloadHash does not re-hash from canonicalDocument');
    if (fields.length !== 2) fail(`expected 2 prepared fields, got ${fields.length}`);
    console.log(`OK   payloadHash = ${payloadHash.slice(0, 12)}…, contentRoot = ${contentRoot.slice(0, 12)}…, re-hash matches`);

    step('7. anchorDocument (agent, sessionId INJECTED by the grant)  [budget 1/3]');
    r = await post('/anchorDocument', {
        payloadHash: payloadHash,
        storageRef: 'file:///tmp/agent-layer-e2e-contract.json',
        metadata: '{"type":"agent-layer-e2e"}',
        contractAddress
        // no sessionId on purpose: the grant must inject its own
    }, agent);
    if (r.status >= 400) fail(`anchorDocument(agent) → ${r.status}: ${pretty(r.body)}`);
    const attesterId = r.body.attesterId;
    if (!/^[0-9a-f]{64}$/.test(String(attesterId))) fail(`anchorDocument returned no attesterId: ${pretty(r.body)}`);
    await pollJob(sessionId, r.body.jobId, 'attest', agent);
    console.log('OK   contract document anchored by the agent');

    step('8. proveClaims (agent): root in-batch + 2 claims  [budget 2/3]');
    // Claims over the PREPARED fields: value <= / >= thresholds in the SAME
    // x1000 scale prepareDocumentProof used.
    const claims = [
        { ...pick(fields, 'contractValueEur'), predicate: 'lessOrEqual', threshold: String(300000 * 1000), unit: 'EUR' },
        { ...pick(fields, 'expiryDays'), predicate: 'greaterOrEqual', threshold: String(180 * 1000), unit: 'days' }
    ];
    r = await post('/proveClaims', {
        payloadHash, contentRoot, schemaId,
        claims: claims,
        contractAddress
        // again no sessionId: injected
    }, agent);
    if (r.status >= 400) fail(`proveClaims(agent) → ${r.status}: ${pretty(r.body)}`);
    const batchRes = await pollJob(sessionId, r.body.jobId, 'batch', agent);
    const batchTx = batchRes?.proof?.proofValue;
    if (!batchTx) fail(`batch result has no txHash: ${pretty(batchRes)}`);
    console.log(`OK   ONE tx for root + 2 proofs: ${batchTx.slice(0, 16)}…`);

    step('9. Per-claim crawler-free verification (agent)');
    for (const c of claims) {
        const v = await pollVerify(fn('verifyPredicate', {
            contractAddress, attesterId, payloadHash,
            predicate: c.predicate, threshold: c.threshold, fieldKey: c.fieldKey
        }), c.unit, agent);
        if (v.proven !== true) fail(`claim ${c.unit}: expected proven=true: ${pretty(v)}`);
    }
    console.log('OK   both claims verified from live state, content undisclosed');

    step('10. attestAgentOutput (agent)  [budget 3/3]');
    const outputHash = createHash('sha256').update('e2e agent report v1').digest('hex');
    r = await post('/attestAgentOutput', {
        agentId: 'agent://e2e-doc-bot',
        inputHash: payloadHash,
        outputHash,
        modelId: 'claude-fable-5',
        contractAddress
    }, agent);
    if (r.status >= 400) fail(`attestAgentOutput → ${r.status}: ${pretty(r.body)}`);
    const provPayloadHash = r.body.payloadHash;
    const envelopeJson = r.body.envelopeJson;
    if (blake2b256Hex(envelopeJson) !== provPayloadHash) fail('envelope does not re-hash to payloadHash');
    await pollJob(sessionId, r.body.jobId, 'provenance', agent);
    const prov = await pollVerify(fn('verifyAttestation', {
        contractAddress, attesterId, payloadHash: provPayloadHash
    }), 'provenance', agent);
    if (prov.attested !== true) fail(`provenance anchor not attested: ${pretty(prov)}`);
    if (prov.attesterId !== attesterId) fail(`provenance record carries another attester: ${pretty(prov)}`);
    console.log(`OK   provenance envelope anchored + third-party verifiable (${provPayloadHash.slice(0, 12)}…)`);

    step('11. NEGATIVE: 4th write action → 429 budget exhausted');
    r = await post('/anchorDocument', {
        payloadHash: randomBytes(32).toString('hex'), storageRef: 'file:///tmp/over-budget', contractAddress
    }, agent);
    expectStatus(r, 429, 'anchorDocument beyond maxJobsPerDay');

    step('12. revokeAgentGrant (operator) → agent gets 401');
    r = await post('/revokeAgentGrant', { grantId });
    if (r.status >= 400 || r.body?.revoked !== true) fail(`revokeAgentGrant → ${r.status}: ${pretty(r.body)}`);
    expectStatus(await get(fn('verifyAttestation', { contractAddress, attesterId, payloadHash }), agent),
        401, 'read with revoked token');

    console.log('\nAGENT-LAYER E2E PASSED.');
    console.log(`Contract:    ${contractAddress}`);
    console.log(`Document:    ${payloadHash}`);
    console.log(`Batch tx:    ${batchTx}`);
    console.log(`Provenance:  ${provPayloadHash}`);
})();

function pick(fields, name) {
    const f = fields.find(x => x.field === name);
    if (!f) fail(`prepared fields miss '${name}'`);
    // Salted leaves: the slot salt is required per batch claim (the
    // single-field actions take the same value as `fieldSalt`).
    if (!f.salt) fail(`prepared field '${name}' has no salt (v4 salted leaves)`);
    return { fieldKey: f.fieldKey, value: f.value, salt: f.salt, siblings: f.siblings, dirs: f.dirs };
}
