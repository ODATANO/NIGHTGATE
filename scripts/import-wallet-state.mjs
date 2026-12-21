#!/usr/bin/env node
// Loads wallet states from presync-wallets.mjs into WalletSyncStates. Stop the server first; exits 1 if a file is refused.
// Run: node scripts/import-wallet-state.mjs [--dry-run] <export.json>...
// Env: the server's database, NIGHTGATE_NETWORK, ENCRYPTION_KEY or ENCRYPTION_KEYS, and NIGHTGATE_FEE_SPONSOR_SESSIONS.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The server's package (its node_modules and compiled srv/) is the current directory, or the directory this script sits in.
const packageRoot = fs.existsSync(path.join(process.cwd(), 'srv/submission/wallet-sync-state-store.js')) ? process.cwd() : scriptRoot;
const hostRequire = createRequire(path.join(packageRoot, 'package.json'));
const fromServer = (file) => hostRequire(path.join(packageRoot, file));

const DRY = process.argv.includes('--dry-run');
const files = process.argv.slice(2).filter(a => !a.startsWith('--'));
if (files.length === 0) {
    console.error('usage: node scripts/import-wallet-state.mjs [--dry-run] <export.json>...');
    process.exit(2);
}

const cds = hostRequire('@sap/cds');
const { bindDatabase } = await import(pathToFileURL(path.join(packageRoot, 'docker/cds-config.mjs')).href);
const { holdDatabase, walletExportRefusals } = await import(pathToFileURL(path.join(packageRoot, 'scripts/lib/operator-tool.mjs')).href);
const { resolveFeeSponsor } = fromServer('srv/submission/fee-sponsor.js');
const { getConfiguredFeeSponsorSessions } = fromServer('srv/utils/session-expiry.js');
const { saveSyncState } = fromServer('srv/submission/wallet-sync-state-store.js');
const { getWalletSdkVersion } = fromServer('srv/utils/package-version.js');
const { seedFingerprintOf } = fromServer('srv/submission/wallet-facade-builder.js');
const { getNightgateConfig, getConfiguredNightgateNetwork } = fromServer('srv/utils/nightgate-config.js');

try { bindDatabase(cds); } catch (err) { console.error(`[import] ${err.message}`); process.exit(2); }
cds.root = packageRoot;
// The server drops a stored state of another network, so such a file must not replace the stored one.
const network = getConfiguredNightgateNetwork(getNightgateConfig());
if (!network) {
    console.error('[import] no network: set NIGHTGATE_NETWORK as the server has it');
    process.exit(2);
}
cds.model = cds.compile.for.nodejs(await cds.load('*'));
const db = await cds.connect.to('db');
const { WalletSyncStates } = cds.entities('midnight');

const sponsors = getConfiguredFeeSponsorSessions();
const expectedSdk = getWalletSdkVersion();
const log = (m) => console.log(`[import] ${m}`);
log(`server SDK ${expectedSdk} on ${network}, ${sponsors.length} platform sponsor(s)${DRY ? ', dry run' : ''}`);

let refused = 0;
let release;
try {
    if (!DRY) release = await holdDatabase(db, 'import', fromServer);
    for (const file of files) {
        const name = path.basename(file);
        let exp;
        try { exp = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { log(`! ${name}: unreadable (${err?.message ?? err})`); refused++; continue; }
        const reasons = walletExportRefusals(exp, { sponsors, sdkVersion: expectedSdk, network });
        if (reasons.length) { log(`! ${name}: refused: ${reasons.join('; ')}`); refused++; continue; }

        let sponsor;
        try {
            sponsor = await resolveFeeSponsor({ db, sponsorSessionId: exp.sessionId });
        } catch (err) { log(`! ${name}: sponsor ${exp.sessionId.slice(0, 8)}: ${err?.message ?? err}`); refused++; continue; }
        if (seedFingerprintOf(sponsor.seedHex) !== exp.seedFingerprint) { log(`! ${name}: seed fingerprint differs from the sponsor's seed`); refused++; continue; }
        if ((sponsor.accountIndex ?? 0) !== (exp.accountIndex ?? 0)) { log(`! ${name}: accountIndex ${exp.accountIndex ?? 0} != the session's ${sponsor.accountIndex ?? 0}`); refused++; continue; }
        const row = await db.run(SELECT.one.from(WalletSyncStates).columns('updatedAt', 'network', 'sdkVersion').where({ accountId: sponsor.accountId }));
        const have = row ? `current row saved ${row.updatedAt} (${row.sdkVersion}, ${row.network})` : 'no row yet';
        const sizes = `sh=${exp.states.shielded.length} un=${exp.states.unshielded.length} du=${exp.states.dust.length}`;
        log(`${name}: sponsor ${exp.sessionId.slice(0, 8)} account ${sponsor.accountId.slice(0, 16)}: file saved ${exp.savedAt}, dust appliedIndex=${exp.reached?.dustAppliedIndex ?? '?'} of ${exp.reached?.streamTip ?? '?'}, ${sizes}; ${have}`);
        if (DRY) continue;
        await saveSyncState({
            accountId: sponsor.accountId,
            passphrase: sponsor.syncStatePassphrase,
            sdkVersion: exp.sdkVersion,
            states: exp.states,
            networkId: exp.networkId,
            seedFingerprint: exp.seedFingerprint
        });
        log(`${name}: written`);
    }
} catch (err) {
    log(`! ${err?.message ?? err}`);
    refused++;
} finally {
    await release?.();
    await cds.disconnect?.();
}
process.exit(refused ? 1 : 0);
