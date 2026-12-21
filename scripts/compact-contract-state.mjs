#!/usr/bin/env node
// Moves stored per-action contract states to one state per contract plus a hash per action. Stop the server first.
// Run: node scripts/compact-contract-state.mjs [--dry-run] [--batch 100] [sqlite-file]
// Env: NIGHTGATE_DB_URL or NIGHTGATE_DB_PATH; NIGHTGATE_CRAWLER_CONTRACT_STATE_HISTORY keeps full states.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arg, holdDatabase } from './lib/operator-tool.mjs';

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fromServer = (file) => require(path.join(packageRoot, file));

const DRY = process.argv.includes('--dry-run');
const BATCH = Math.max(1, Number(arg('--batch', '100')) || 100);
const positional = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--batch');

const cds = require('@sap/cds');
const { bindDatabase } = await import(new URL('../docker/cds-config.mjs', import.meta.url).href);
try { bindDatabase(cds, { positional }); } catch (err) { console.error(`[contract-state] ${err.message}`); process.exit(2); }

const { compactStoredContractState, contractStatePolicy } = fromServer('srv/crawler/contract-state.js');
const { configEnum, configList } = fromServer('srv/utils/config.js');

const policy = contractStatePolicy(
    configEnum('NIGHTGATE_CRAWLER_CONTRACT_STATE_HISTORY'),
    configList('NIGHTGATE_CRAWLER_CONTRACT_STATE_WATCH')
);
console.log(`[contract-state] history: ${policy.history}${policy.watched.size ? ` (${policy.watched.size} watched)` : ''}${DRY ? ' (dry run)' : ''}`);

const model = await cds.load('*');
cds.model = cds.compile.for.nodejs(model);
const db = await cds.connect.to('db');
let release;

try {
    if (!DRY) release = await holdDatabase(db, 'contract-state', fromServer);
    const report = await compactStoredContractState(db, {
        policy, batchSize: BATCH, dryRun: DRY, log: m => console.log(`[contract-state] ${m}`)
    });
    console.log(`[contract-state] ${JSON.stringify(report)}`);
    if (!DRY && report.statesCleared > 0) {
        console.log(cds.env.requires.db.kind === 'postgres'
            ? '[contract-state] reclaim the space with the server stopped: VACUUM FULL midnight_contractactions;'
            : '[contract-state] reclaim the space with the server stopped: VACUUM;');
    }
} catch (err) {
    console.error(`[contract-state] ! ${err?.message ?? err}`);
    process.exitCode = 1;
} finally {
    await release?.();
    await cds.disconnect?.();
}
