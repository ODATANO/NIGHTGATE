// Builds, proves and signs an attest locally with a throwaway key, then the server's sponsor pool pays and submits it.
// Run: NIGHTGATE_VAULT=<vault> node --env-file=.env scripts/run-txbuilder-e2e.mjs against `npm run serve:sync`
// Env: NIGHTGATE_URL, NIGHTGATE_VAULT, NIGHTGATE_NETWORK.

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTxBuilder } from '../src/txbuilder/index.mjs';
import { prepareAttest } from '../src/browser/index.mjs';
import { Contract } from '@odatano/contract-attestation-vault';
import { URL_BASE, fail, step, post, get, fn, pollJob, loginOptions } from './lib/e2e-client.mjs';

const VAULT = process.env.NIGHTGATE_VAULT;

if (!VAULT) fail('NIGHTGATE_VAULT (the shared vault address) is required');

(async () => {
    step('1. LOCAL builder: fresh identity, prover keys fetched + cached');
    const seedHex = randomBytes(64).toString('hex');       // never sent anywhere
    const cacheDir = join(tmpdir(), 'nightgate-txbuilder-e2e');
    const t0 = Date.now();
    const builder = await createTxBuilder({
        seedHex,
        networkId: process.env.NIGHTGATE_NETWORK || 'preview',
        // An attest moves no coin, so the chain is read through the server and no wallet syncs.
        api: { baseUrl: URL_BASE, ...loginOptions() },
        walletSync: false,
        zkConfigBaseUrl: `${URL_BASE}/zk-config/attestation-vault`,
        contractClass: Contract,
        cacheDir,
        onProgress: (e) => { if (e.phase === 'zk-asset' && e.fetched % 10 === 0) process.stdout.write('.'); }
    });
    console.log(`\nOK   builder ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    console.log(`     zk assets: ${builder.zkAssets.fetched} fetched, ${builder.zkAssets.cached} from cache (${cacheDir})`);
    console.log(`     attesterId ${builder.attesterId.slice(0, 24)}… (derived locally; the server never sees the seed)`);

    step('2. Build + prove + sign LOCALLY (nothing submitted, nothing secret sent)');
    const payloadHash = randomBytes(32).toString('hex');
    const call = prepareAttest({
        payloadHash,
        metadataHash: randomBytes(32).toString('hex'),
        attestationSecret: builder.attestationSecret
    });
    const t1 = Date.now();
    const { finalizedTxB64, serializedBytes } = await builder.buildSponsorable({ contractAddress: VAULT, call });
    console.log(`OK   built + proven locally in ${((Date.now() - t1) / 1000).toFixed(1)}s: ${serializedBytes} bytes`);

    step('3. Ship ONLY the bytes to the sponsor; it pays the dust and submits');
    const sponsored = await post('/sponsorFinalized', { finalizedTxB64 });
    if (sponsored.status !== 200 && sponsored.status !== 201) fail(`sponsorFinalized -> HTTP ${sponsored.status}: ${JSON.stringify(sponsored.body)}`);
    const out = await pollJob(sponsored.body.sessionId, sponsored.body.jobId, 'sponsor');
    console.log(`OK   sponsor submitted: ${out.txHash}`);

    step('4. Verify on chain that the attestation is OURS');
    const { body: v } = await get(fn('verifyAttestation', { contractAddress: VAULT, attesterId: builder.attesterId, payloadHash }));
    const attesterOk = String(v.attesterId ?? '').toLowerCase() === builder.attesterId.toLowerCase();
    console.log(`     attested=${v.attested} attesterId=${String(v.attesterId ?? '').slice(0, 24)}…`);

    await builder.close();

    step('SUMMARY');
    if (v.attested === true && attesterOk) {
        console.log('OK   AGENT-SIDE BUILD + SPONSORED SUBMIT WORKS');
        console.log(`     the ${serializedBytes}-byte transaction was built, proven and signed on THIS machine`);
        console.log('     the seed and attestation secret never left the process');
        console.log('     the sponsor paid the dust; the attestation carries OUR attester id');
        console.log(`     txHash ${out.txHash}`);
        process.exit(0);
    }
    fail(`attestation not ours or not present: attested=${v.attested} attesterMatch=${attesterOk}`);
})();
