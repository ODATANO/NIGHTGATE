// Checks apply-schema-delta.mjs on a SQLite database that lacks a table and a column of the model and holds a stricter column:
// added table and column, rebuilt table, kept rows, operator index, trigger and view. Run: node scripts/integration-test-schema-delta.mjs

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { finish, ok } from './lib/checks.mjs';
import { NO_ENV_FILE } from './lib/no-env-file.mjs';
// The built-in driver, the same one the tool uses.
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const cds = require('@sap/cds');

const dir = mkdtempSync(path.join(tmpdir(), 'nightgate-delta-'));
const dbPath = path.join(dir, 'older.db');
const tool = path.join(repoRoot, 'scripts/apply-schema-delta.mjs');

// ---- An older database: the tables of the model, three of them changed ----------
const MISSING_TABLE = 'midnight_LearnedTokenTypes';
const MISSING_COLUMN = '  tags NCLOB,\n';
const NULLABLE_COLUMN = '  label NVARCHAR(100),\n';
cds.root = repoRoot;
const tables = cds.compile.to.sql(await cds.load(path.join(repoRoot, 'srv')), { dialect: 'sqlite' }).filter(s => s.startsWith('CREATE TABLE '));
const offers = tables.find(s => s.startsWith('CREATE TABLE midnight_SwapOffers '));
const sessions = tables.find(s => s.startsWith('CREATE TABLE midnight_WalletSessions '));
ok('the model still has the table and the two columns this lane changes',
    tables.some(s => s.startsWith(`CREATE TABLE ${MISSING_TABLE} `)) && offers?.includes(MISSING_COLUMN) === true && sessions?.includes(NULLABLE_COLUMN) === true);

const db = new DatabaseSync(dbPath);
for (const statement of tables) {
    if (statement.startsWith(`CREATE TABLE ${MISSING_TABLE} `)) continue;
    if (statement === offers) db.exec(statement.replace(MISSING_COLUMN, ''));
    else if (statement === sessions) db.exec(statement.replace(NULLABLE_COLUMN, NULLABLE_COLUMN.replace(',', ' NOT NULL,')));
    else db.exec(statement);
}
db.exec(`
CREATE INDEX operator_sessions_user_idx ON midnight_WalletSessions (userId);
CREATE TRIGGER operator_sessions_touch AFTER UPDATE ON midnight_WalletSessions
BEGIN
    UPDATE midnight_WalletSessions SET modifiedAt = 'touched' WHERE sessionId = NEW.sessionId;
END;
CREATE VIEW operator_open_offers AS SELECT ID FROM midnight_SwapOffers WHERE status = 'open';
INSERT INTO midnight_WalletSessions (sessionId, userId, label, connectedAt, isActive) VALUES ('sess-1', 'alice', 'kept', '2026-11-01T00:00:00Z', 1);
INSERT INTO midnight_SwapOffers (ID, offer, givesType, givesAmount, wantsType, wantsAmount, bound, nullifiers, posterUserId)
VALUES ('offer-1', 'aa', '01', '5', '02', '7', 1, '[]', 'alice');
`);
db.close();

const firstRun = execFileSync(process.execPath, [...NO_ENV_FILE, tool, dbPath], { cwd: repoRoot }).toString();
process.stdout.write(firstRun);

const after = new DatabaseSync(dbPath, { readOnly: true });
const columnsOf = table => new Map(after.prepare(`PRAGMA table_info("${table}")`).all().map(r => [r.name, r]));

// ---- The missing table and the missing column -------------------------------------
{
    ok('the missing table is created', columnsOf(MISSING_TABLE).has('tokenType'), [...columnsOf(MISSING_TABLE).keys()].join(','));
    const offer = after.prepare("SELECT givesAmount, tags FROM midnight_SwapOffers WHERE ID = 'offer-1'").get();
    ok('the missing column is added, empty on the existing row', columnsOf('midnight_SwapOffers').has('tags') && offer?.givesAmount === '5' && offer?.tags === null, JSON.stringify(offer));
    ok('the run reports one table and one column', firstRun.includes('+1 tables, +1 columns, 1 rebuilt,'), firstRun.trim().split('\n').at(-1));
}

// ---- A column that takes NULL now: the table is rebuilt -----------------------------
{
    const cols = columnsOf('midnight_WalletSessions');
    const session = after.prepare("SELECT userId, label FROM midnight_WalletSessions WHERE sessionId = 'sess-1'").get();
    ok('the column takes NULL now and the row survived the rebuild', cols.get('label')?.notnull === 0 && session?.userId === 'alice' && session?.label === 'kept', JSON.stringify(session));
    const master = after.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = 'midnight_WalletSessions' AND type IN ('index','trigger')").all();
    ok('the operator index survived the rebuild', master.some(m => m.type === 'index' && m.name === 'operator_sessions_user_idx'), JSON.stringify(master));
    ok('the operator trigger survived the rebuild', master.some(m => m.type === 'trigger' && m.name === 'operator_sessions_touch'), JSON.stringify(master));
}

// ---- Views and indexes --------------------------------------------------------------
{
    const open = after.prepare('SELECT ID FROM operator_open_offers').all().map(r => r.ID).join(',');
    ok('a view the model does not know is there again', open === 'offer-1', open);
    const jobsView = after.prepare('PRAGMA table_info("NightgateAdminService_BackgroundJobs")').all().map(r => r.name);
    ok('the views of the model are created', jobsView.includes('status') && !jobsView.includes('command'), jobsView.join(','));
    const indexes = after.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name LIKE 'ng_%'").get()?.n;
    ok('the secondary indexes are created', indexes > 0, String(indexes));
}
after.close();

// ---- A second run changes nothing ------------------------------------------------
{
    const secondRun = execFileSync(process.execPath, [...NO_ENV_FILE, tool, dbPath], { cwd: repoRoot }).toString();
    process.stdout.write(secondRun);
    ok('a second run adds nothing and rebuilds no table', secondRun.includes('+0 tables, +0 columns, 0 rebuilt,'), secondRun.trim().split('\n').at(-1));
    const again = new DatabaseSync(dbPath, { readOnly: true });
    const session = again.prepare("SELECT label FROM midnight_WalletSessions WHERE sessionId = 'sess-1'").get();
    ok('a second run keeps the rows as they are', session?.label === 'kept', JSON.stringify(session));
    again.close();
}

rmSync(dir, { recursive: true, force: true });

finish('Schema delta verified on an older database.');
