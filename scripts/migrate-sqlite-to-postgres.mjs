#!/usr/bin/env node
// Copies a NIGHTGATE SQLite database into a deployed, empty PostgreSQL. Stop the server first: the copy refuses a source a server still holds.
// A row-count mismatch exits 1.
// Run: node scripts/migrate-sqlite-to-postgres.mjs --from /data/nightgate.db --to postgres://user:pw@host:5432/db [--dry-run] [--force] [--ignore-unknown] [--batch 500]
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { arg, serverStillRunning } from './lib/operator-tool.mjs';

const require = createRequire(import.meta.url);

const FROM = path.resolve(arg('--from', process.env.NIGHTGATE_DB_PATH || '/data/nightgate.db'));
const TO = arg('--to', process.env.NIGHTGATE_DB_URL || '');
const DRY = process.argv.includes('--dry-run');
const FORCE = process.argv.includes('--force');
const BATCH = Math.max(1, Number(arg('--batch', '500')) || 500);

if (!fs.existsSync(FROM)) { console.error(`source SQLite file not found: ${FROM}`); process.exit(2); }
if (!TO || !/^postgres(ql)?:\/\//i.test(TO)) { console.error('a postgres:// target is required (--to or NIGHTGATE_DB_URL)'); process.exit(2); }

const cds = require('@sap/cds');
const { redactUrlCredentials } = require('../srv/utils/redact-url.js');
const { bindDatabase } = await import(new URL('../docker/cds-config.mjs', import.meta.url).href);
bindDatabase(cds, { env: { NIGHTGATE_DB_URL: TO } });

const Database = require('better-sqlite3');
const src = new Database(FROM, { readonly: true });
// One read transaction, so the counts and the copy see the same rows.
src.exec('BEGIN');
const srcTables = new Set(src.prepare("select name from sqlite_master where type='table'").all().map(r => r.name));
const snapshotAt = Date.now(); // the first read above fixed what this transaction sees

const model = await cds.load('*');
cds.model = cds.compile.for.nodejs(model);
// Every persisted entity of the model: localized `.texts` entities and CAP's
// own tables (`cds.outbox.Messages`, ...) included; views, skipped and
// pre-existing entities are not tables of ours.
const entities = Object.values(cds.model.definitions)
    .filter(d => d.kind === 'entity' && !d.query && !d.projection && !d['@cds.persistence.skip'] && !d['@cds.persistence.exists']);

const db = await cds.connect.to('db');
const { SELECT, INSERT, DELETE } = cds.ql;

const plan = [];
const modelTables = new Set();
for (const d of entities) {
    const table = String(d.name).replace(/\./g, '_');
    modelTables.add(table);
    if (!srcTables.has(table)) { plan.push({ entity: d.name, table, source: null, note: 'not in source (skipped)' }); continue; }
    const srcCount = Number(src.prepare(`select count(*) n from "${table}"`).get().n);
    const [{ n: dstCount }] = await db.run(SELECT.from(d.name).columns('count(*) as n'));
    plan.push({ entity: d.name, table, source: srcCount, target: Number(dstCount), def: d });
}
// Tables in the source the loaded model does not know cannot be copied
// through CAP. Empty ones are noise; non-empty ones are data this run would
// silently leave behind, so they stop it unless --ignore-unknown.
const unknown = [...srcTables]
    .filter(t => !modelTables.has(t) && !t.startsWith('sqlite_'))
    .map(t => ({ table: t, rows: Number(src.prepare(`select count(*) n from "${t}"`).get().n) }));
const IGNORE_UNKNOWN = process.argv.includes('--ignore-unknown');
const { convertRow, columnsLeftBehind } = await import(new URL('./migrate-values.mjs', import.meta.url).href);
const leftBehind = plan.filter(p => p.source).flatMap(p => columnsLeftBehind(src, p.table, p.def).map(c => ({ ...c, table: p.table })));

console.log(`source ${FROM}`);
console.log(`target ${redactUrlCredentials(TO)}`);
for (const p of plan) console.log(`  ${p.table.padEnd(40)} source=${p.source ?? '-'} target=${p.target ?? '-'}${p.note ? ' ' + p.note : ''}`);
for (const u of unknown) console.log(`  ${u.table.padEnd(40)} source=${u.rows} NOT IN MODEL (not migrated${u.rows > 0 ? ', see --ignore-unknown' : ''})`);
for (const c of leftBehind) console.log(`  ${`${c.table}.${c.column}`.padEnd(40)} source=${c.rows} NOT IN MODEL (not migrated, see --ignore-unknown)`);
const unknownWithRows = unknown.filter(u => u.rows > 0);
if (unknownWithRows.length && !IGNORE_UNKNOWN) {
    console.error(`source holds rows in table(s) the loaded model does not define: ${unknownWithRows.map(u => u.table).join(', ')}. Run from the CAP project whose model owns them, or pass --ignore-unknown to leave them behind.`);
    process.exit(1);
}
if (leftBehind.length && !IGNORE_UNKNOWN) {
    console.error(`source holds values in column(s) the loaded model does not define: ${leftBehind.map(c => `${c.table}.${c.column}`).join(', ')}. Bring the source to the schema of this version first, or pass --ignore-unknown to leave them behind.`);
    process.exit(1);
}
// The target refuses such rows on a NOT NULL, and this version would not start on them.
const { describeOldStoredFormats, findOldStoredFormats } = require('../srv/utils/old-stored-formats.js');
let old;
try {
    old = await findOldStoredFormats({ run: async (sql) => src.prepare(sql).all() }, 'sqlite');
} catch (err) {
    console.error(`could not read the source in the formats of this version (${err.message}). Bring it to the schema of this version with scripts/apply-schema-delta.mjs first.`);
    process.exit(1);
}
if (old.length > 0) { console.error(describeOldStoredFormats(old)); process.exit(1); }
const lease = srcTables.has('midnight_InstanceLeases')
    ? src.prepare("select instanceId, heartbeatAt from midnight_InstanceLeases where role = 'background'").get()
    : undefined;
const running = serverStillRunning(lease, require('../srv/utils/config.js').configMs('NIGHTGATE_INSTANCE_LEASE_TTL_MS'), snapshotAt);
if (running) console.error(running);

// The SyncState singleton is written by every server boot (network binding),
// so a target that has only run once holds one row: it is REPLACED by the
// source's row (which carries the real indexing state), never appended to.
const SINGLETONS = new Set(['midnight.SyncState']);
const nonEmpty = plan.filter(p => (p.target ?? 0) > 0 && !SINGLETONS.has(p.entity));
if (nonEmpty.length && !FORCE) {
    console.error(`target is not empty (${nonEmpty.map(p => p.table).join(', ')}); migrate into a freshly deployed database, or pass --force to append anyway`);
    process.exit(1);
}
if (DRY) { console.log('dry run, no rows copied'); process.exit(0); }
// Rows the server writes after this point would be missing in the target.
if (running) process.exit(1);
for (const p of plan) {
    if (SINGLETONS.has(p.entity) && (p.target ?? 0) > 0 && (p.source ?? 0) > 0) {
        await cds.tx(async tx => { await tx.run(DELETE.from(p.entity)); });
        console.log(`  ${p.table.padEnd(40)} target row(s) replaced by the source (singleton)`);
        p.target = 0;
    }
}

let failed = false;
for (const p of plan) {
    if (p.source == null || p.source === 0) continue;
    // Streamed: the statement iterator yields one row at a time; only one
    // batch is ever materialised. Integers come back as BigInt.
    const stmt = src.prepare(`select * from "${p.table}"`);
    stmt.safeIntegers(true);
    let done = 0;
    let batch = [];
    const flush = async () => {
        if (!batch.length) return;
        const rows = batch; batch = [];
        await cds.tx(async tx => { await tx.run(INSERT.into(p.entity).entries(rows)); });
        done += rows.length;
        process.stdout.write(`\r  ${p.table.padEnd(40)} ${done}/${p.source}`);
    };
    for (const row of stmt.iterate()) {
        batch.push(convertRow(p.def, row));
        if (batch.length >= BATCH) await flush();
    }
    await flush();
    const [{ n }] = await db.run(SELECT.from(p.entity).columns('count(*) as n'));
    const ok = Number(n) === (p.target ?? 0) + p.source;
    if (!ok) failed = true;
    process.stdout.write(`\r  ${p.table.padEnd(40)} ${done}/${p.source} -> target ${n} ${ok ? 'OK' : 'MISMATCH'}\n`);
}
src.close();
await cds.disconnect?.();
console.log(failed ? 'FAILED: row counts differ' : 'done: every table copied, counts match');
process.exit(failed ? 1 : 0);
