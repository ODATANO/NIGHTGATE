#!/usr/bin/env node
// Re-encrypts every stored ciphertext under the active key. Stop the server first; exit 0 without --dry-run means the old key may leave the ring.
// Run: node scripts/rewrap-encryption-keys.mjs [--dry-run] [--batch 200] [sqlite-file]
// Env: ENCRYPTION_KEYS="id=secret,..." with the old key, ENCRYPTION_KEY_ACTIVE, and NIGHTGATE_DB_URL or NIGHTGATE_DB_PATH.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arg, holdDatabase } from './lib/operator-tool.mjs';

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fromServer = (file) => require(path.join(packageRoot, file));

const DRY = process.argv.includes('--dry-run');
const BATCH = Math.max(1, Number(arg('--batch', '200')) || 200);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--batch');

const cds = require('@sap/cds');
const { bindDatabase } = await import(new URL('../docker/cds-config.mjs', import.meta.url).href);
try { bindDatabase(cds, { positional }); } catch (err) { console.error(`[rewrap] ${err.message}`); process.exit(2); }

const { getEncryptionKey, parseKeyRingSpec } = fromServer('srv/utils/crypto.js');
const { rewrapStoredCiphertexts } = fromServer('srv/utils/encryption-rewrap.js');

if (!parseKeyRingSpec()) {
    console.error('[rewrap] no key ring: set ENCRYPTION_KEYS (id=secret,...) with ENCRYPTION_KEY_ACTIVE, or ENCRYPTION_KEY');
    process.exit(2);
}
const ring = getEncryptionKey();
console.log(`[rewrap] ring keys: ${ring.ids().join(', ')}; active: ${ring.activeId}${DRY ? ' (dry run)' : ''}`);

const model = await cds.load('*');
cds.model = cds.compile.for.nodejs(model);
const db = await cds.connect.to('db');
let release;

try {
    if (!DRY) release = await holdDatabase(db, 'rewrap', fromServer);
    const report = await rewrapStoredCiphertexts(db, { ring, dryRun: DRY, batchSize: BATCH, log: m => console.log(`[rewrap] ${m}`) });
    const total = report.envelope.reduce((n, e) => n + e.rewrapped, 0);
    const unreadable = report.envelope.reduce((n, e) => n + e.unreadable, 0);
    console.log(`[rewrap] ${DRY ? 'would rewrap' : 'rewrapped'} ${total} value(s) under key '${report.activeId}'`);
    if (unreadable > 0) {
        console.log(`[rewrap] ! ${unreadable} value(s) could not be read and stay under their old key. That key MUST stay in the ring.`);
        process.exitCode = 1;
    } else if (!DRY) {
        console.log('[rewrap] done; the old key can leave the ring once every server using this database has restarted with the new ring');
    }
} catch (err) {
    console.error(`[rewrap] ! ${err?.message ?? err}`);
    process.exitCode = 1;
} finally {
    await release?.();
    await cds.disconnect?.();
}
