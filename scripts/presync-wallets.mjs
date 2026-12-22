#!/usr/bin/env node
// Syncs wallets against an indexer and writes each sync state to <out>/<label>.json for import-wallet-state.mjs.
// Run: node scripts/presync-wallets.mjs <wallets.json> [--out presync] [--max-minutes N] [--save-every-seconds 120] [--only <label>]
// wallets.json holds network, indexerHttpUrl, nodeUrl and the wallet seeds; keep it out of git.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arg } from './lib/operator-tool.mjs';

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { deriveRoleSeeds, mnemonicToBip39SeedHex } = require(path.join(packageRoot, 'srv/utils/wallet-hd.js'));
const { seedFingerprintOf } = require(path.join(packageRoot, 'srv/submission/wallet-facade-builder.js'));
const { getWalletSdkVersion } = require(path.join(packageRoot, 'srv/utils/package-version.js'));
const { appliedIndexOf, describeSyncState } = require(path.join(packageRoot, 'srv/midnight/worker/sync-replay.js'));
const { initWalletFacade, walletConfiguration } = require(path.join(packageRoot, 'srv/midnight/worker/wallet-configuration.js'));
const { readLedgerEventStreamTip } = require(path.join(packageRoot, 'srv/midnight/worker/indexer-subscription.js'));
const { firstEmission } = require(path.join(packageRoot, 'srv/midnight/worker/first-emission.js'));
const { deriveIndexerWsUrl } = require(path.join(packageRoot, 'srv/utils/indexer-url.js'));
const { configNumber } = require(path.join(packageRoot, 'srv/utils/config.js'));
const { DEFAULT_INDEXER_URLS, DEFAULT_NODE_URLS, DEFAULT_PROOF_SERVER_URL } = require(path.join(packageRoot, 'srv/utils/nightgate-config.js'));

const EXPORT_VERSION = 1;
const POLL_MS = 3000;
const LOG_MS = 15_000;

const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
const configPath = positional[0];
if (!configPath) {
    console.error('usage: node scripts/presync-wallets.mjs <wallets.json> [--out presync] [--max-minutes N] [--save-every-seconds 120] [--only <label>]');
    process.exit(2);
}
const OUT_DIR = path.resolve(arg('--out', 'presync'));
const MAX_MINUTES = Number(arg('--max-minutes', '0')) || 0;
const SAVE_EVERY_MS = Math.max(10, Number(arg('--save-every-seconds', '120')) || 120) * 1000;
const ONLY = arg('--only', null);
const TIP_GAP = BigInt(configNumber('NIGHTGATE_SYNC_TIP_GAP'));

const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const network = cfg.network ?? 'mainnet';
const indexerHttpUrl = cfg.indexerHttpUrl ?? DEFAULT_INDEXER_URLS[network]?.http;
const indexerWsUrl = cfg.indexerWsUrl ?? (cfg.indexerHttpUrl ? deriveIndexerWsUrl(cfg.indexerHttpUrl) : DEFAULT_INDEXER_URLS[network]?.ws);
const nodeUrl = cfg.nodeUrl ?? DEFAULT_NODE_URLS[network];
if (!nodeUrl) { console.error(`no node URL for network '${network}': set nodeUrl in the config`); process.exit(2); }
if (!indexerHttpUrl || !indexerWsUrl) { console.error(`no indexer URL for network '${network}'`); process.exit(2); }
if (!Array.isArray(cfg.wallets) || cfg.wallets.length === 0) { console.error('wallets.json: "wallets" must be a non-empty list'); process.exit(2); }
if (ONLY && !cfg.wallets.some(w => w.label === ONLY)) {
    console.error(`--only ${ONLY}: no wallet with this label; the config has ${cfg.wallets.map(w => w.label).join(', ')}`);
    process.exit(2);
}

const sdkVersion = getWalletSdkVersion();
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);

const [ledger, facadeSdk, shieldedSdk, unshieldedSdk, dustSdk, abstractions] = await Promise.all([
    import('@midnightntwrk/ledger-v9'),
    import('@midnightntwrk/wallet-sdk-facade'),
    import('@midnightntwrk/wallet-sdk-shielded'),
    import('@midnightntwrk/wallet-sdk-unshielded-wallet'),
    import('@midnightntwrk/wallet-sdk-dust-wallet'),
    import('@midnightntwrk/wallet-sdk-abstractions')
]);

function exportPath(w) { return path.join(OUT_DIR, `${w.label}.json`); }

function readExisting(w) {
    const p = exportPath(w);
    if (!fs.existsSync(p)) return null;
    const saved = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (saved.sdkVersion !== sdkVersion || saved.networkId !== network) {
        log(`${w.label}: existing file is for ${saved.sdkVersion} on ${saved.networkId}, this run is ${sdkVersion} on ${network}; starting from zero`);
        return null;
    }
    return saved;
}

async function serialize(facade) {
    return {
        shielded: await facade.shielded.serializeState(),
        unshielded: await facade.unshielded.serializeState(),
        dust: await facade.dust.serializeState()
    };
}

function writeExport(w, seedFingerprint, states, reached) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const body = {
        version: EXPORT_VERSION,
        label: w.label,
        sessionId: w.sessionId ?? null,
        networkId: network,
        sdkVersion,
        seedFingerprint,
        accountIndex: w.accountIndex ?? 0,
        indexerHttpUrl,
        savedAt: new Date().toISOString(),
        reached,
        states
    };
    const tmp = `${exportPath(w)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(body));
    fs.renameSync(tmp, exportPath(w));
}

async function syncWallet(w) {
    if (!w.label || !/^[A-Za-z0-9._-]+$/.test(w.label)) throw new Error('each wallet needs a label of letters, digits, dot, dash or underscore');
    const seedHex = w.seedHex ?? (w.mnemonic ? mnemonicToBip39SeedHex(w.mnemonic) : null);
    if (!seedHex) throw new Error(`${w.label}: seedHex or mnemonic is required`);
    const seedFingerprint = seedFingerprintOf(seedHex);
    const accountIndex = w.accountIndex ?? 0;
    const existing = readExisting(w);
    if (existing && existing.seedFingerprint !== seedFingerprint) throw new Error(`${w.label}: existing file was made with another seed; delete it or fix the config`);
    const restore = existing?.states;

    const roleSeeds = await deriveRoleSeeds(new Uint8Array(Buffer.from(seedHex, 'hex')), accountIndex);
    const walletSeeds = { shielded: roleSeeds.zswap, unshielded: roleSeeds.night, dust: roleSeeds.dust };
    const keystore = unshieldedSdk.createKeystore({ kind: 'schnorr', secret: roleSeeds.night }, network);

    // The tool never proves, but the wallet needs a proof server named.
    const configuration = walletConfiguration({ facade: facadeSdk, abstractions },
        { networkId: network, relayUrl: nodeUrl, indexerHttpUrl, indexerWsUrl, proofServerUrl: DEFAULT_PROOF_SERVER_URL });
    const sdk = { ledger, facade: facadeSdk, shielded: shieldedSdk, unshielded: unshieldedSdk, dust: dustSdk };
    const facade = await initWalletFacade(sdk, configuration, walletSeeds, keystore, restore);
    await facade.start(walletSeeds);
    log(`${w.label}: wallet started (${restore ? `restored from ${existing.savedAt}, dust appliedIndex=${existing.reached?.dustAppliedIndex ?? '?'}` : 'from zero'})`);

    const started = Date.now();
    let lastLog = 0;
    let lastSave = Date.now();
    let tip = null;
    let tipAt = 0;
    let reached = null;
    let atTip = false;
    try {
        for (;;) {
            const state = await firstEmission(facade.state(), 30_000, 'wallet state');
            const applied = appliedIndexOf(state, 'dust');
            if (Date.now() - tipAt > 10_000) { const t = await readLedgerEventStreamTip(indexerWsUrl, 'dust'); if (t != null) { tip = t; tipAt = Date.now(); } }
            const d = describeSyncState(state);
            reached = { dustAppliedIndex: d.dustAppliedIndex, dustSyncTime: d.dustSyncTime, shieldedAppliedIndex: d.shieldedAppliedIndex, streamTip: tip == null ? null : tip.toString() };
            atTip = applied != null && tip != null && tip > 0n && applied >= tip - TIP_GAP;
            if (Date.now() - lastLog > LOG_MS) {
                lastLog = Date.now();
                const behind = applied != null && tip != null ? (tip - applied).toString() : '?';
                log(`${w.label}: dust appliedIndex=${d.dustAppliedIndex ?? '?'} streamTip=${tip ?? '?'} behind=${behind} shielded appliedIndex=${d.shieldedAppliedIndex ?? '?'} elapsed=${Math.round((Date.now() - started) / 1000)}s`);
            }
            if (atTip) break;
            if (MAX_MINUTES > 0 && Date.now() - started > MAX_MINUTES * 60_000) { log(`${w.label}: time budget of ${MAX_MINUTES} min used, saving and moving on`); break; }
            if (Date.now() - lastSave > SAVE_EVERY_MS) {
                writeExport(w, seedFingerprint, await serialize(facade), reached);
                lastSave = Date.now();
                log(`${w.label}: saved ${exportPath(w)}`);
            }
            await new Promise(r => setTimeout(r, POLL_MS));
        }
        writeExport(w, seedFingerprint, await serialize(facade), reached);
        log(`${w.label}: ${atTip ? 'AT TIP' : 'not at tip'}, saved ${exportPath(w)} (dust appliedIndex=${reached?.dustAppliedIndex ?? '?'}, streamTip=${reached?.streamTip ?? '?'})`);
    } finally {
        try { await facade.stop?.(); } catch { /* already stopped */ }
        for (const seed of Object.values(walletSeeds)) seed.fill(0);
    }
    return atTip;
}

let allAtTip = true;
for (const w of cfg.wallets) {
    if (ONLY && w.label !== ONLY) continue;
    try {
        if (!(await syncWallet(w))) allAtTip = false;
    } catch (err) {
        allAtTip = false;
        log(`${w.label}: FAILED: ${err?.message ?? err}`);
    }
}
process.exit(allAtTip ? 0 : 1);
