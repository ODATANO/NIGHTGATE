#!/usr/bin/env node
// Additive SQLite schema migration: creates missing tables and columns, rebuilds changed constraints, refreshes views.
// Run with the server stopped: node scripts/apply-schema-delta.mjs [dbPath]
// Target: first CLI arg, else NIGHTGATE_DB_PATH, else db/midnight.db. PostgreSQL needs no such step: `cds deploy` evolves its schema.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { holdDatabase } from './lib/operator-tool.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Prefer the built-in node:sqlite so no native module is needed.
// better-sqlite3 is an optional fallback; only its transaction API differs.
const require = createRequire(import.meta.url);
let openDatabase;
try {
    const { DatabaseSync } = await import('node:sqlite');
    openDatabase = (p) => new DatabaseSync(p);
} catch {
    try {
        const BetterSqlite3 = require('better-sqlite3');
        openDatabase = (p) => new BetterSqlite3(p);
    } catch {
        console.error('[delta] ! no SQLite driver: this needs Node >= 22.5 (built-in node:sqlite) or an installed better-sqlite3.');
        process.exit(1);
    }
}

/** Holds the server's lease while the schema changes, so no server runs on the database meanwhile. `bind` goes to bindDatabase.
 *  Call it only when the lease table exists: a database without it has had no server yet. Resolves to the release. */
async function holdLease(bind) {
    const cds = require('@sap/cds');
    (await import(new URL('../docker/cds-config.mjs', import.meta.url).href)).bindDatabase(cds, bind);
    cds.root = packageRoot;
    cds.model = cds.compile.for.nodejs(await cds.load(path.join(packageRoot, 'srv')));
    const db = await cds.connect.to('db');
    const release = await holdDatabase(db, 'delta', (file) => require(path.join(packageRoot, file)), { wait: true });
    return async () => {
        await release();
        await cds.disconnect();
    };
}

const DB_PATH = path.resolve(process.argv[2] || process.env.NIGHTGATE_DB_PATH || path.join(packageRoot, 'db/midnight.db'));
if (!fs.existsSync(DB_PATH)) {
    console.error(`[delta] ! no database at ${DB_PATH} (pass the path as an argument or set NIGHTGATE_DB_PATH); a fresh install uses \`npm run deploy\` instead.`);
    process.exit(1);
}
console.log(`[delta] target: ${DB_PATH}`);

/** SQLite DDL of the shipped model, compiled in-process with @sap/cds. */
async function compileSqliteDdl() {
    const cds = require('@sap/cds');
    cds.root = packageRoot;
    const csn = await cds.load(path.join(packageRoot, 'srv'));
    const out = cds.compile.to.sql(csn, { dialect: 'sqlite' });
    return Array.isArray(out) ? out.join(';\n') + ';\n' : String(out);
}
const ddl = await compileSqliteDdl();

// Split into statements on the trailing ");" / semicolon boundaries.
const statements = ddl
    .split(/;\s*\n/)
    .map(s => s.trim())
    .filter(Boolean);

const db = openDatabase(DB_PATH);
// The server's lease heartbeat writes to the same file, so a write here waits for it instead of failing.
db.exec('PRAGMA busy_timeout = 10000');
const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
);
let releaseLease;
if ([...existingTables].some(name => name.toLowerCase() === 'midnight_instanceleases')) {
    try {
        releaseLease = await holdLease({ positional: [DB_PATH], env: { ...process.env, NIGHTGATE_DB_URL: '' } });
    } catch (err) {
        db.close();
        if (err?.code !== 'INSTANCE_LEASE_HELD') throw err;
        console.error(`[delta] ! ${err.message}`);
        process.exit(1);
    }
}

let createdTables = 0, addedColumns = 0, refreshedViews = 0, skipped = 0;

/** Top-level parts of a CREATE TABLE body: column definitions and table constraints. */
function tableParts(createStmt) {
    const body = createStmt.slice(createStmt.indexOf('(') + 1, createStmt.lastIndexOf(')'));
    const parts = [];
    let depth = 0, cur = '';
    for (const ch of body) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
    }
    if (cur.trim()) parts.push(cur);
    return parts.map(p => p.trim());
}

/** Parse top-level column definitions out of a CREATE TABLE statement. */
function parseColumns(createStmt) {
    const cols = [];
    for (const p of tableParts(createStmt)) {
        // Skip table-level constraints; only real columns can be ADD COLUMN'd.
        if (/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(p)) continue;
        const m = p.match(/^("?)(\w+)\1\s+/);
        if (m) cols.push({ name: m[2], def: p });
    }
    return cols;
}

/** Column lists of the table-level UNIQUE constraints, normalized; constraint names are ignored. */
function uniqueKeys(createStmt) {
    return tableParts(createStmt)
        .map(p => p.replace(/^CONSTRAINT\s+("?)\w+\1\s+/i, ''))
        .filter(p => /^UNIQUE\b/i.test(p))
        .map(p => p.replace(/"/g, '').replace(/\s*([(),])\s*/g, '$1').replace(/\s+/g, ' ').toUpperCase())
        .sort();
}

/** SQLite cannot alter a constraint: a table whose unique keys differ from the target is rebuilt. */
function uniqueKeysChanged(name, createStmt) {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)?.sql ?? '';
    return JSON.stringify(uniqueKeys(current)) !== JSON.stringify(uniqueKeys(createStmt));
}

/** Columns of the PRIMARY KEY of a CREATE TABLE statement, in key order. */
function primaryKey(createStmt) {
    const part = tableParts(createStmt)
        .map(p => p.replace(/^CONSTRAINT\s+("?)\w+\1\s+/i, ''))
        .find(p => /^PRIMARY\s+KEY\b/i.test(p));
    if (!part) return [];
    return part.slice(part.indexOf('(') + 1, part.lastIndexOf(')')).split(',').map(c => c.replace(/"/g, '').trim());
}

/** SQLite cannot alter a key either: a table whose key columns differ from the target is rebuilt. */
function primaryKeyChanged(name, createStmt) {
    const current = db.prepare(`PRAGMA table_info("${name}")`).all()
        .filter(r => r.pk > 0).sort((a, b) => a.pk - b.pk).map(r => r.name.toLowerCase());
    return JSON.stringify(current) !== JSON.stringify(primaryKey(createStmt).map(c => c.toLowerCase()));
}

let rebuiltTables = 0;

/**
 * Columns whose NOT NULL was relaxed. SQLite cannot alter a constraint, so the table is rebuilt.
 */
function relaxedColumns(name, createStmt) {
    const info = new Map(
        db.prepare(`PRAGMA table_info("${name}")`).all().map(r => [r.name, r])
    );
    const relaxed = [];
    for (const col of parseColumns(createStmt)) {
        const cur = info.get(col.name);
        if (!cur) continue;
        const targetNotNull = /\bNOT\s+NULL\b/i.test(col.def);
        if (cur.notnull === 1 && !targetNotNull && cur.pk === 0) relaxed.push(col.name);
    }
    return relaxed;
}

/** Columns made NOT NULL with a DEFAULT; their NULL rows take the default before the rebuild. */
function tightenedColumns(name, createStmt) {
    const info = new Map(
        db.prepare(`PRAGMA table_info("${name}")`).all().map(r => [r.name, r])
    );
    const tightened = [];
    for (const col of parseColumns(createStmt)) {
        const cur = info.get(col.name);
        const fallback = col.def.match(/\bDEFAULT\s+('(?:[^']|'')*'|[^\s,]+)/i)?.[1];
        if (cur && cur.notnull === 0 && cur.pk === 0 && fallback && /\bNOT\s+NULL\b/i.test(col.def)) {
            tightened.push({ name: col.name, fallback });
        }
    }
    return tightened;
}

function rebuildTable(name, createStmt) {
    const have = new Set(db.prepare(`PRAGMA table_info("${name}")`).all().map(r => r.name));
    const shared = parseColumns(createStmt).map(c => c.name).filter(n => have.has(n));
    const colList = shared.map(n => `"${n}"`).join(', ');
    // DROP TABLE also drops attached indexes and triggers, so they are saved first and recreated after the rename.
    // Auto-indexes for PK and UNIQUE have NULL sql and come back with the table.
    const attached = db.prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name = ? AND sql IS NOT NULL"
    ).all(name);
    // A column the old table lacks has nothing to copy: like ADD COLUMN, it
    // loses a bare NOT NULL.
    let shaped = createStmt;
    for (const col of parseColumns(createStmt)) {
        if (have.has(col.name) || !/\bNOT\s+NULL\b/i.test(col.def) || /\bDEFAULT\b/i.test(col.def)) continue;
        shaped = shaped.replace(col.def, col.def.replace(/\bNOT\s+NULL\b/i, '').replace(/\s{2,}/g, ' ').trim());
    }
    const tmp = `__delta_new_${name}`;
    const tmpStmt = shaped.replace(/^CREATE TABLE\s+("?)(\w+)\1/i, `CREATE TABLE "${tmp}"`);
    db.exec(`DROP TABLE IF EXISTS "${tmp}";`);
    db.exec(tmpStmt + ';');
    db.exec(`INSERT INTO "${tmp}" (${colList}) SELECT ${colList} FROM "${name}";`);
    db.exec(`DROP TABLE "${name}";`);
    db.exec(`ALTER TABLE "${tmp}" RENAME TO "${name}";`);
    for (const obj of attached) {
        db.exec(obj.sql + ';');
        console.log(`[delta] = restored ${obj.type} ${obj.name} on rebuilt ${name}`);
    }
}

let restoredViews = 0;

const migrate = () => {
    // Drop all views first, since DROP TABLE fails on dependent views.
    // Views not in the DDL are saved here and restored from their SQL afterwards.
    const preViews = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='view'").all();
    for (const v of preViews) {
        db.exec(`DROP VIEW IF EXISTS "${v.name}";`);
    }
    const recreatedViews = new Set();
    for (const stmt of statements) {
        const tableMatch = stmt.match(/^CREATE TABLE\s+("?)(\w+)\1/i);
        const viewMatch = stmt.match(/^CREATE VIEW\s+("?)(\w+)\1/i);
        if (tableMatch) {
            const name = tableMatch[2];
            if (existingTables.has(name)) {
                // A relaxed NOT NULL, changed unique keys or a changed key need a rebuild.
                // The rebuild also carries any new columns.
                const relaxed = relaxedColumns(name, stmt);
                const tightened = tightenedColumns(name, stmt);
                const uniqueChanged = uniqueKeysChanged(name, stmt);
                const keyChanged = primaryKeyChanged(name, stmt);
                if (relaxed.length > 0 || tightened.length > 0 || uniqueChanged || keyChanged) {
                    for (const col of tightened) {
                        const filled = db.prepare(`UPDATE "${name}" SET "${col.name}" = ${col.fallback} WHERE "${col.name}" IS NULL`).run()?.changes ?? 0;
                        if (filled) console.log(`[delta] = ${name}.${col.name}: ${filled} NULL row(s) set to ${col.fallback}`);
                    }
                    rebuildTable(name, stmt);
                    const why = [
                        relaxed.length > 0 ? `relaxed NOT NULL: ${relaxed.join(', ')}` : '',
                        tightened.length > 0 ? `NOT NULL: ${tightened.map(c => c.name).join(', ')}` : '',
                        uniqueChanged ? 'unique keys changed' : '',
                        keyChanged ? `key is now ${primaryKey(stmt).join(', ')}` : ''
                    ].filter(Boolean).join('; ');
                    console.log(`[delta] ~ rebuilt ${name} (${why})`);
                    rebuiltTables++;
                    skipped++;
                    continue;
                }
                // Table exists → reconcile columns (additive only).
                const have = new Set(
                    db.prepare(`PRAGMA table_info("${name}")`).all().map(r => r.name)
                );
                for (const col of parseColumns(stmt)) {
                    if (have.has(col.name)) continue;
                    // SQLite ADD COLUMN cannot introduce NOT NULL without a
                    // DEFAULT; additive fields are nullable, so drop a bare
                    // NOT NULL to keep the migration safe.
                    let def = col.def;
                    if (/\bNOT\s+NULL\b/i.test(def) && !/\bDEFAULT\b/i.test(def)) {
                        def = def.replace(/\bNOT\s+NULL\b/i, '').replace(/\s{2,}/g, ' ').trim();
                    }
                    db.exec(`ALTER TABLE "${name}" ADD COLUMN ${def};`);
                    console.log(`[delta] + column ${name}.${col.name}`);
                    addedColumns++;
                }
                skipped++;
                continue;
            }
            db.exec(stmt + ';');
            console.log(`[delta] + table ${name}`);
            createdTables++;
        } else if (viewMatch) {
            const name = viewMatch[2];
            db.exec(`DROP VIEW IF EXISTS "${name}";`);
            db.exec(stmt + ';');
            recreatedViews.add(name);
            refreshedViews++;
        }
    }
    // Secondary indexes, same list the server applies at startup.
    try {
        const { NIGHTGATE_INDEXES, indexStatement } = require(path.join(packageRoot, 'srv/utils/db-indexes.js'));
        for (const spec of NIGHTGATE_INDEXES) {
            if (!existingTables.has(spec.table) && !db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(spec.table)) continue;
            try {
                db.exec(indexStatement(spec) + ';');
            } catch (err) {
                console.warn(`[delta] ! index ${spec.name} not created (${err.message})`);
                continue;
            }
            for (const older of spec.replaces ?? []) db.exec(`DROP INDEX IF EXISTS ${older};`);
        }
        console.log(`[delta] = ensured ${NIGHTGATE_INDEXES.length} secondary index(es)`);
    } catch (err) {
        console.warn(`[delta] ! indexes skipped (${err.message}); the server creates them at startup`);
    }

    // Restore views the target DDL does not manage from their snapshotted SQL.
    for (const v of preViews) {
        if (recreatedViews.has(v.name) || !v.sql) continue;
        try {
            db.exec(v.sql + ';');
            console.log(`[delta] = restored unmanaged view ${v.name}`);
            restoredViews++;
        } catch (err) {
            // Rethrow so the whole transaction rolls back and the view is not lost.
            console.error(`[delta] ! could not restore unmanaged view ${v.name}: ${err.message}`);
            console.error(`[delta] ! original SQL was:\n${v.sql}`);
            console.error('[delta] ! aborting: the migration rolls back, nothing was changed.');
            throw err;
        }
    }
};

// Explicit transaction (node:sqlite has no db.transaction() wrapper): the
// whole migration commits or the database stays exactly as it was.
db.exec('BEGIN');
try {
    migrate();
    db.exec('COMMIT');
} catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the failing statement may already have aborted it */ }
    throw err;
} finally {
    db.close();
    await releaseLease?.();
}

console.log(`[delta] done: +${createdTables} tables, +${addedColumns} columns, ${rebuiltTables} rebuilt, ${refreshedViews} views refreshed, ${restoredViews} unmanaged views restored, ${skipped} existing tables reconciled.`);
