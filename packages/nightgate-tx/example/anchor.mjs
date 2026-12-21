// Anchors a document on Midnight under your identity. A sponsor pays the fee, and nothing else runs on your side.
//   NIGHTGATE_URL=https://<gateway> ODATANO_KEY=oda_... VAULT=... SEED_HEX=... node anchor.mjs ./mydoc.json

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { connect, createTxBuilder } from '@odatano/nightgate-tx';
import { waitLanded } from '@odatano/nightgate-tx/txbuilder';
import { prepareAttest } from '@odatano/nightgate-tx/calls';
import { Contract } from '@odatano/nightgate-tx/attestation-vault-32';

const BASE = (process.env.NIGHTGATE_URL || '').replace(/\/+$/, '');
const KEY = process.env.ODATANO_KEY;
const VAULT = process.env.VAULT;
const SEED_HEX = process.env.SEED_HEX;
const NETWORK = process.env.NETWORK || 'mainnet';
const file = process.argv[2];

if (!BASE || !KEY || !VAULT || !SEED_HEX || !file) {
    console.error('usage: NIGHTGATE_URL=<gateway> ODATANO_KEY=oda_... VAULT=<64 hex> SEED_HEX=<128 hex> node anchor.mjs <file.json>');
    process.exit(2);
}

// An oda_ key goes as Bearer; a bare ngat_ grant against a server without the gateway as agentToken.
const api = KEY.startsWith('ngat_') ? { baseUrl: BASE, agentToken: KEY } : { baseUrl: BASE, token: KEY };
const ng = connect(api);

// 1 + 2: your seed gives your attester id, and the document is hashed here. Nothing about it is sent anywhere.
const document = await readFile(file);
const payloadHash = createHash('sha256').update(document).digest('hex');
const metadataHash = createHash('sha256').update(JSON.stringify({ file, at: new Date().toISOString() })).digest('hex');

const builder = await createTxBuilder({
    seedHex: SEED_HEX,
    networkId: NETWORK,
    api,
    // An attest moves no value, so the wallet need not sync.
    walletSync: false,
    // The sponsor's own zk-config pins the prover keys to the contract deployed at VAULT.
    zkConfigBaseUrl: `${BASE}/zk-config/attestation-vault-32`,
    contractClass: Contract,
    contractName: 'attestation-vault-32',
    onProgress: e => e.phase === 'zk-asset' && e.fetched === 1 && console.log('fetching prover keys (first run only)...')
});
console.log(`attester id : ${builder.attesterId}`);
console.log(`payload hash: ${payloadHash}`);

try {
    // 3: build + prove + sign, all in this process.
    const call = prepareAttest({ payloadHash, metadataHash, attestationSecret: builder.attestationSecret });
    const { unboundTxB64, serializedBytes } = await builder.buildSponsorable({ contractAddress: VAULT, call, bind: false });
    console.log(`built locally: ${serializedBytes} bytes (nothing submitted yet)`);

    // 4: hand over about 5 KB; the sponsor pays the dust and submits. `chainStatus` of the result says whether the chain confirmed it.
    const job = await ng.sponsorUnbound({ unboundTxB64, idempotencyKey: `anchor-${payloadHash}` });
    console.log(`anchored, identifier ${job.txId}`);

    // 5: the hash explorers show.
    const landed = await waitLanded(job.txId, { api, timeoutMs: 120_000 });
    console.log(`explorer hash: ${landed?.txHash ?? job.txHash ?? '(not indexed yet)'}`);
} finally {
    await builder.close();
}

console.log(`\nverify, no key needed:\n  curl "${BASE}/odata/v4/midnight-verify/verifyAttestation(contractAddress='${VAULT}',attesterId='${builder.attesterId}',payloadHash='${payloadHash}',contractName='attestation-vault-32')"`);
