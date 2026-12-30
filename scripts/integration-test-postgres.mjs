// Checks deploy, BYTEA round trip, indexes, lock-contention retry and job admission against a real PostgreSQL.
// Run: npm run integration:postgres
// Env: NIGHTGATE_PG_URL, else a throwaway postgres:16 container on port 15432 is used (needs Docker).

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { finish, ok } from './lib/checks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(pathToFileURL(path.join(repoRoot, 'package.json')).href);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- Database: external URL or a throwaway container ----------------------
const CONTAINER = 'nightgate-it-pg';
const LOCAL_URL = 'postgres://nightgate:nightgate@127.0.0.1:15432/nightgate';
let ownContainer = false;

function docker(...args) {
    return execFileSync('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

async function startContainer() {
    try { docker('rm', '-f', CONTAINER); } catch { /* not running */ }
    docker('run', '-d', '--rm', '--name', CONTAINER,
        '-e', 'POSTGRES_PASSWORD=nightgate', '-e', 'POSTGRES_USER=nightgate', '-e', 'POSTGRES_DB=nightgate',
        '-p', '15432:5432', 'postgres:16');
    ownContainer = true;
    for (let i = 0; i < 60; i++) {
        try {
            docker('exec', CONTAINER, 'pg_isready', '-U', 'nightgate', '-q');
            // pg_isready can pass during the init restart; a real connect settles it.
            await sleep(1000);
            docker('exec', CONTAINER, 'pg_isready', '-U', 'nightgate', '-q');
            return;
        } catch { await sleep(1000); }
    }
    throw new Error('PostgreSQL container did not become ready within 60 s');
}

function stopContainer() {
    if (!ownContainer) return;
    try { docker('rm', '-f', CONTAINER); } catch { /* already gone */ }
}

const dbUrl = process.env.NIGHTGATE_PG_URL?.trim();
if (!dbUrl) {
    console.log(`[postgres] no NIGHTGATE_PG_URL, starting ${CONTAINER} (postgres:16)`);
    await startContainer();
}
process.chdir(repoRoot);
process.env.NIGHTGATE_DB_URL = dbUrl || LOCAL_URL;
process.env.SKIP_AUTO_INIT = 'true';

let cds;
try {
    // The image's own CAP wiring with the postgres kind injected.
    const cfgMod = await import(pathToFileURL(path.join(repoRoot, 'docker/cds-config.mjs')).href);
    const cfg = cfgMod.cdsConfig(process.env, { dbOnly: true });
    process.env.CDS_CONFIG = JSON.stringify(cfg);
    const creds = cfg.requires.db.credentials;

    cds = require('@sap/cds');
    cds.root = repoRoot;
    const { Client } = require('pg');
    const pgClient = () => new Client({ host: creds.host, port: creds.port, user: creds.user, password: creds.password, database: creds.database, ...(creds.ssl ? { ssl: creds.ssl } : {}) });

    // ---- 1. Deploy the model ----------------------------------------------
    const csn = await cds.load('*');
    const db = await cds.connect.to('db');
    ok('postgres: CAP connected with the postgres kind', db.constructor.name === 'PostgresService', db.constructor.name);
    await cds.deploy(csn).to(db);
    const tables = await db.run("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'midnight_%'");
    ok('postgres: model deployed (midnight_* tables)', tables.length >= 27, `${tables.length} tables`);
    const rawType = await db.run("SELECT data_type FROM information_schema.columns WHERE table_name = 'midnight_transactions' AND column_name = 'raw'");
    ok('postgres: Transactions.raw is BYTEA', rawType[0]?.data_type === 'bytea', rawType[0]?.data_type);

    // ---- 2. raw round trip through the BlockProcessor ---------------------
    const { BlockProcessor } = require('./srv/crawler/BlockProcessor.js');
    const env = cds.env;
    env.requires.nightgate = env.requires.nightgate || {};
    env.requires.nightgate.palletMap = { ...(env.requires.nightgate.palletMap || {}), 10: { name: 'Contracts', txType: 'contract_call' } };
    const extrinsic = '0x' + Buffer.from([0x0c, 0x04, 10, 0]).toString('hex'); // unsigned contract_call
    const tsBuf = Buffer.alloc(8);
    tsBuf.writeBigUInt64LE(1_700_000_000n * 1000n);
    const timestampHex = '0x' + tsBuf.toString('hex');
    const provider = {
        getBlock: async () => ({ block: { header: { parentHash: '0xnoparent-pg', number: '0x09', stateRoot: '0xstate-pg' }, extrinsics: [extrinsic] }, justifications: null }),
        getRuntimeVersion: async () => ({ specVersion: 77 }),
        // Timestamp::Now for the timestamp key; System.Events are stubbed below.
        getStorage: async (key) => (/^0xf0c365c3/.test(key) ? timestampHex : null),
        getMetadata: async () => { throw new Error('no metadata in this lane'); }
    };
    const processor = new BlockProcessor(provider);
    processor.db = db;
    // This lane pins the WRITE path, not event decoding: the runtime context
    // (registry + pallet map) for the spec version is pre-seeded so no
    // metadata fetch happens; the default pallet map classifies the extrinsic.
    processor.runtimes?.set?.(77, { registry: { metadata: { pallets: [] } }, palletMap: processor.defaultPalletMap });
    // A block with extrinsics needs its events; this lane has none to decode, so it projects none.
    processor.decodeBlockEvents = () => null;
    await db.run(cds.ql.DELETE.from('midnight.SyncState'));
    await db.run(cds.ql.INSERT.into('midnight.SyncState').entries({ ID: 'SINGLETON', syncStatus: 'stopped', lastIndexedHeight: 0, chainHeight: 0, consecutiveErrors: 0 }));
    const warn = cds.log('nightgate:crawler').warn;
    cds.log('nightgate:crawler').warn = () => undefined;
    try {
        await processor.processBlockByHash('0xrawbytes-pg');
    } finally {
        cds.log('nightgate:crawler').warn = warn;
    }
    const txRows = await db.run(cds.ql.SELECT.from('midnight.Transactions').columns('ID', 'raw'));
    ok('postgres: BlockProcessor persisted one transaction', txRows.length === 1, `${txRows.length} rows`);
    let stored = Buffer.alloc(0);
    if (txRows[0]?.raw) {
        const chunks = [];
        for await (const c of txRows[0].raw) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        stored = Buffer.concat(chunks);
    }
    ok('postgres: Transactions.raw reads back as the extrinsic bytes', stored.toString('hex') === extrinsic.slice(2), stored.toString('hex') || 'empty');
    const rawLen = await db.run("SELECT octet_length(raw) AS n FROM midnight_transactions");
    ok('postgres: BYTEA holds the raw bytes, not text', Number(rawLen[0]?.n) === 4, `octet_length=${rawLen[0]?.n}`);
    const actions = await db.run(cds.ql.SELECT.from('midnight.ContractActions').columns('ID', 'state'));
    ok('postgres: ContractActions.state stays null', actions.length === 1 && actions[0].state === null);

    // ---- 2b. LargeBinary written by UPDATE (contract states, ledger parameters) ----
    const { upsertCurrentState } = require('./srv/crawler/contract-state.js');
    const { readCapBinary, capBinaryInput } = require('./srv/crawler/cap-binary.js');
    const stateA = Buffer.from('midnight:contract-state[v6]:A');
    const stateB = Buffer.from('midnight:contract-state[v6]:B-longer');
    const stateRow = (bytes, height) => ({
        contractAddress: 'ab'.repeat(32), height, state: bytes.toString('base64'), zswapState: bytes.toString('base64'),
        stateHash: 'h'.repeat(64), zswapStateHash: 'z'.repeat(64), contractActionId: actions[0].ID
    });
    await upsertCurrentState(db, stateRow(stateA, 9));
    await upsertCurrentState(db, stateRow(stateB, 10));
    const csRow = await db.run(cds.ql.SELECT.one.from('midnight.ContractStates').columns('state', 'zswapState').where({ contractAddress: 'ab'.repeat(32) }));
    const csBytes = await readCapBinary(csRow?.state);
    ok('postgres: ContractStates.state written by UPDATE reads back as the bytes', csBytes?.equals(stateB) === true, csBytes ? csBytes.subarray(0, 32).toString() : 'null');
    const csLen = await db.run("SELECT octet_length(state) AS n FROM midnight_contractstates");
    ok('postgres: BYTEA holds the state bytes, not base64 text', Number(csLen[0]?.n) === stateB.length, `octet_length=${csLen[0]?.n}, bytes=${stateB.length}`);
    await db.run(cds.ql.UPDATE.entity('midnight.ContractActions').set({ state: capBinaryInput(stateA.toString('base64')) }).where({ ID: actions[0].ID }));
    const caRow = await db.run(cds.ql.SELECT.one.from('midnight.ContractActions').columns('state').where({ ID: actions[0].ID }));
    ok('postgres: ContractActions.state written by UPDATE reads back as the bytes', (await readCapBinary(caRow?.state))?.equals(stateA) === true);
    const blockRow = await db.run(cds.ql.SELECT.one.from('midnight.Blocks').columns('ID'));
    await db.run(cds.ql.UPDATE.entity('midnight.Blocks').set({ ledgerParameters: capBinaryInput(stateA.toString('base64')) }).where({ ID: blockRow.ID }));
    const lpLen = await db.run("SELECT octet_length(ledgerparameters) AS n FROM midnight_blocks WHERE ledgerparameters IS NOT NULL");
    ok('postgres: Blocks.ledgerParameters written by UPDATE holds the bytes', Number(lpLen[0]?.n) === stateA.length, `octet_length=${lpLen[0]?.n}`);

    // ---- 3. Secondary indexes ---------------------------------------------
    const { ensureIndexes, NIGHTGATE_INDEXES } = require('./srv/utils/db-indexes.js');
    const warnings = [];
    const created = await ensureIndexes(db, 'postgres', (m) => warnings.push(m));
    ok('postgres: ensureIndexes creates every index', created === NIGHTGATE_INDEXES.length && warnings.length === 0, `${created}/${NIGHTGATE_INDEXES.length}, warnings: ${warnings.join('; ') || 'none'}`);
    const idx = await db.run("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE 'ng\\_%'");
    ok('postgres: pg_indexes lists them', idx.length === NIGHTGATE_INDEXES.length, `${idx.length}`);
    const again = await ensureIndexes(db, 'postgres', (m) => warnings.push(m));
    ok('postgres: ensureIndexes is idempotent', again === NIGHTGATE_INDEXES.length && warnings.length === 0);
    const unspentIndex = (await db.run("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'ng_unshieldedutxos_unspent_position'"))[0]?.indexdef ?? '';
    ok('postgres: the index of the unspent UTXOs holds only those rows, newest first',
        /\(blockheight DESC, indexinblock DESC, outputindex DESC\) WHERE \(spentattransaction_id IS NULL\)$/.test(unspentIndex), unspentIndex);
    // The two reads these indexes serve. One contract has only the newest actions, so walking the table by position would pass every other row first.
    await db.run(`INSERT INTO midnight_contractactions (id, blockheight, indexinblock, actionindex, contractaddress, actiontype, transaction_id, createdat)
        SELECT 'lane-' || i, i, 0, 0, md5((i % 40)::text), 'CALL', 'lane-tx', now() FROM generate_series(1, 4000) AS i`);
    await db.run(`INSERT INTO midnight_contractactions (id, blockheight, indexinblock, actionindex, contractaddress, actiontype, transaction_id, createdat)
        SELECT 'lane-new-' || i, 5000 + i, 0, 0, md5('newest'), 'CALL', 'lane-tx', now() FROM generate_series(1, 20) AS i`);
    await db.run(`INSERT INTO midnight_unshieldedutxos (id, blockheight, indexinblock, owner, tokentype, value, intenthash, outputindex, initialnonce, createdattransaction_id, spentattransaction_id, createdat)
        SELECT 'lane-' || i, i, 0, 'mn_addr_lane', '00', 1, md5(i::text), 0, md5('n' || i::text), 'lane-tx', CASE WHEN i % 3 = 0 THEN NULL ELSE 'lane-spend' END, now()
        FROM generate_series(1, 4000) AS i`);
    await db.run('ANALYZE midnight_contractactions');
    await db.run('ANALYZE midnight_unshieldedutxos');
    const planner = pgClient();
    await planner.connect();
    const planOf = async (sql) => (await planner.query(`EXPLAIN ${sql}`)).rows.map(r => r['QUERY PLAN']).join(' | ');
    // The ORDER BY is what an OData read sends: the position, then the key CAP appends.
    const actionsPlan = await planOf("SELECT id FROM midnight_contractactions WHERE contractaddress = md5('newest') ORDER BY blockheight ASC, indexinblock ASC, actionindex ASC, id ASC LIMIT 10");
    ok('postgres: the oldest actions of a contract come from its index, read backwards',
        actionsPlan.includes('Index Scan Backward using ng_contractactions_address_position') && !actionsPlan.includes('Seq Scan'), actionsPlan);
    const newestActionsPlan = await planOf("SELECT id FROM midnight_contractactions WHERE contractaddress = md5('newest') ORDER BY blockheight DESC, indexinblock DESC, actionindex DESC, id ASC LIMIT 10");
    ok('postgres: the newest actions of a contract come from the same index, read forwards',
        newestActionsPlan.includes('Index Scan using ng_contractactions_address_position') && !newestActionsPlan.includes('Seq Scan'), newestActionsPlan);
    const unspentPlan = await planOf('SELECT id FROM midnight_unshieldedutxos WHERE spentattransaction_id IS NULL ORDER BY blockheight DESC, indexinblock DESC, outputindex DESC, id ASC LIMIT 10');
    ok('postgres: the newest unspent UTXOs come from their index',
        unspentPlan.includes('Index Scan using ng_unshieldedutxos_unspent_position') && !unspentPlan.includes('Seq Scan'), unspentPlan);
    const ownerPlan = await planOf("SELECT id FROM midnight_unshieldedutxos WHERE owner = 'mn_addr_lane' ORDER BY blockheight DESC, indexinblock DESC, outputindex DESC, id ASC LIMIT 10");
    ok('postgres: the newest UTXOs of an owner come from their index',
        ownerPlan.includes('Index Scan using ng_unshieldedutxos_owner_position') && !ownerPlan.includes('Seq Scan'), ownerPlan);
    await planner.end();
    await db.run("DELETE FROM midnight_contractactions WHERE id LIKE 'lane-%'");
    await db.run("DELETE FROM midnight_unshieldedutxos WHERE id LIKE 'lane-%'");

    // ---- 4. Lock-contention classification on REAL errors -----------------
    const retry = require('./srv/submission/db-write-retry.js');
    const a = pgClient();
    const b = pgClient();
    await a.connect();
    await b.connect();
    await a.query("CREATE TABLE IF NOT EXISTS ng_lane_lock (id int PRIMARY KEY, n int)");
    await a.query("DELETE FROM ng_lane_lock");
    await a.query("INSERT INTO ng_lane_lock VALUES (1, 0), (2, 0)");
    const caught = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };

    // 55P03: a lock_timeout expires behind a row lock.
    await a.query('BEGIN');
    await a.query('SELECT * FROM ng_lane_lock WHERE id = 1 FOR UPDATE');
    await b.query("SET lock_timeout = '200ms'");
    const lockErr = await caught(() => b.query('UPDATE ng_lane_lock SET n = n + 1 WHERE id = 1'));
    ok('postgres: lock timeout is 55P03 and classified as contention', lockErr?.code === '55P03' && retry.isLockContention(lockErr), `${lockErr?.code}: ${lockErr?.message}`);

    // 5. withLockContentionRetry succeeds once the lock is released.
    retry.__setLockContentionBackoffForTests([0, 100, 300, 600, 1000]);
    const release = sleep(500).then(() => a.query('COMMIT'));
    const attempts = [];
    const result = await retry.withLockContentionRetry('lane', async () => {
        attempts.push(Date.now());
        return b.query('UPDATE ng_lane_lock SET n = n + 1 WHERE id = 1 RETURNING n');
    }, (m) => attempts.push(m));
    await release;
    retry.__resetLockContentionBackoffForTests();
    const retried = attempts.filter(x => typeof x === 'string').length;
    ok('postgres: withLockContentionRetry completes after the lock is released', result?.rows?.[0]?.n === 1 && retried >= 1, `${retried} retry warning(s)`);
    await b.query("RESET lock_timeout");

    // 40P01: two transactions update the same rows in opposite order.
    await a.query('BEGIN');
    await b.query('BEGIN');
    await a.query('UPDATE ng_lane_lock SET n = n + 1 WHERE id = 1');
    await b.query('UPDATE ng_lane_lock SET n = n + 1 WHERE id = 2');
    const aWait = caught(() => a.query('UPDATE ng_lane_lock SET n = n + 1 WHERE id = 2'));
    await sleep(100);
    const bErr = await caught(() => b.query('UPDATE ng_lane_lock SET n = n + 1 WHERE id = 1'));
    const aErr = await aWait;
    const deadlock = [aErr, bErr].find(e => e?.code === '40P01');
    ok('postgres: deadlock is 40P01 and classified as contention', Boolean(deadlock) && retry.isLockContention(deadlock), deadlock ? deadlock.message : `a=${aErr?.code} b=${bErr?.code}`);
    await caught(() => a.query('ROLLBACK'));
    await caught(() => b.query('ROLLBACK'));

    // 57014: statement_timeout cancels a query.
    await b.query("SET statement_timeout = '100ms'");
    const stmtErr = await caught(() => b.query('SELECT pg_sleep(2)'));
    await b.query('RESET statement_timeout');
    ok('postgres: statement timeout is 57014 and classified as contention', stmtErr?.code === '57014' && retry.isLockContention(stmtErr), `${stmtErr?.code}: ${stmtErr?.message}`);

    // 40001: serializable write skew.
    await a.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await b.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await a.query('SELECT sum(n) FROM ng_lane_lock');
    await b.query('SELECT sum(n) FROM ng_lane_lock');
    await a.query('UPDATE ng_lane_lock SET n = n + 10 WHERE id = 1');
    await b.query('UPDATE ng_lane_lock SET n = n + 10 WHERE id = 2');
    const aCommit = await caught(() => a.query('COMMIT'));
    const bCommit = await caught(() => b.query('COMMIT'));
    const serial = [aCommit, bCommit].find(e => e?.code === '40001');
    ok('postgres: serialization failure is 40001 and classified as contention', Boolean(serial) && retry.isLockContention(serial), serial ? serial.message : `a=${aCommit?.code ?? 'ok'} b=${bCommit?.code ?? 'ok'}`);
    await caught(() => a.query('ROLLBACK'));
    await caught(() => b.query('ROLLBACK'));

    // A constraint violation is NOT contention (must propagate, never retry).
    const dupErr = await caught(() => a.query('INSERT INTO ng_lane_lock VALUES (1, 0)'));
    ok('postgres: duplicate key (23505) is not classified as contention', dupErr?.code === '23505' && !retry.isLockContention(dupErr), `${dupErr?.code}`);

    await a.query('DROP TABLE ng_lane_lock');
    await a.end();
    await b.end();

    // ---- Queries the services send -----------------------------------------
    const { SELECT, INSERT } = cds.ql;
    const offer = (n, tags) => ({
        ID: `11111111-0000-4000-8000-00000000000${n}`, offer: 'AA==', givesType: 'ab'.repeat(32), givesAmount: '1',
        wantsType: 'cd'.repeat(32), wantsAmount: '2', bound: false, nullifiers: '[]', status: 'open', posterUserId: 'lane-user', tags: JSON.stringify(tags)
    });
    await db.run(INSERT.into('midnight.SwapOffers').entries([offer(1, ['carbon', 'eu']), offer(2, ['car']), offer(3, ['100%_wind'])]));
    // The same filter as listSwapOffers with `tag`: the quoted tag inside the JSON text.
    const tagged = async (tag) => (await db.run(SELECT.from('midnight.SwapOffers').columns('ID').where`contains(tags, ${JSON.stringify(tag)})`))
        .map(r => String(r.ID).slice(-1)).sort().join(',');
    const byTag = { carbon: await tagged('carbon'), car: await tagged('car'), wind: await tagged('100%_wind'), wildcard: await tagged('1_0%_wind') };
    ok('postgres: the tag filter of the offer board keeps the rows that hold the quoted tag', byTag.carbon === '1' && byTag.car === '2', JSON.stringify(byTag));
    ok('postgres: % and _ in a tag are plain characters, not wildcards', byTag.wind === '3' && byTag.wildcard === '', JSON.stringify(byTag));

    // The same filter as a READ of PendingSubmissions by a user: the user's sessions as a subquery.
    const session = (n, userId) => ({ sessionId: `33333333-0000-4000-8000-00000000000${n}`, userId, connectedAt: new Date().toISOString() });
    await db.run(INSERT.into('midnight.WalletSessions').entries([session(1, 'lane-user'), session(2, 'lane-user'), session(3, 'someone-else')]));
    const pending = (n) => ({ ID: `44444444-0000-4000-8000-00000000000${n}`, sessionId: `33333333-0000-4000-8000-00000000000${n}`, actionType: 'CALL', submittedAt: new Date().toISOString() });
    await db.run(INSERT.into('midnight.PendingSubmissions').entries([pending(1), pending(2), pending(3)]));
    const own = await db.run(SELECT.from('midnight.PendingSubmissions').columns('ID')
        .where({ sessionId: { in: SELECT.from('midnight.WalletSessions').columns('sessionId').where({ userId: 'lane-user' }) } }));
    const ownIds = own.map(r => String(r.ID).slice(-1)).sort().join(',');
    ok('postgres: pending submissions are narrowed to the sessions of one user by a subquery', ownIds === '1,2', ownIds);

    // ---- A failed write inside a state read does not end the read ----------
    // A row lock makes the write of the deploy state reach the time limit of the read's transaction.
    const { contractStateAt } = require('./srv/crawler/contract-state.js');
    const deployState = Buffer.from('deploy state of the lane');
    const deployAddress = 'cd'.repeat(32);
    // A read uses a stored action only at a height the index covers.
    await db.run(cds.ql.DELETE.from('midnight.SyncState'));
    await db.run(cds.ql.INSERT.into('midnight.SyncState').entries({ ID: 'SINGLETON', syncStatus: 'stopped', lastIndexedHeight: 100, chainHeight: 100, consecutiveErrors: 0 }));
    await db.run(cds.ql.INSERT.into('midnight.ContractActions').entries({
        ID: 'lane-deploy', blockHeight: 10, indexInBlock: 0, actionIndex: 0, contractAddress: deployAddress, actionType: 'DEPLOY',
        stateHash: createHash('sha256').update(deployState).digest('hex'), stateSize: deployState.length, transaction_ID: 'lane-deploy-tx'
    }));
    const fetchDeployState = async () => ({ height: 10, state: deployState.toString('base64'), zswapState: null, blockHash: null, ledgerParameters: null });
    const readDeployState = (timeoutMs) => db.tx(async (tx) => {
        if (timeoutMs) await tx.run(`SET LOCAL statement_timeout = ${timeoutMs}`);
        return contractStateAt(tx, deployAddress, 10, fetchDeployState, async () => null);
    });
    const deployStateStored = async () => (await db.run(cds.ql.SELECT.one.from('midnight.ContractActions').columns('state').where({ ID: 'lane-deploy' })))?.state != null;
    const rowHolder = pgClient();
    await rowHolder.connect();
    try {
        await rowHolder.query('BEGIN');
        await rowHolder.query("SELECT 1 FROM midnight_contractactions WHERE id = 'lane-deploy' FOR UPDATE");
        let answered = null;
        const readErr = await caught(async () => { answered = await readDeployState(300); });
        ok('postgres: a state read answers when the write of the deploy state fails',
            !readErr && answered?.source === 'indexer' && answered.verified === true && !(await deployStateStored()), readErr ? `${readErr.code}: ${readErr.message}` : `source ${answered?.source}, verified ${answered?.verified}`);
        await rowHolder.query('ROLLBACK');
        await readDeployState(0);
        const fromDatabase = await readDeployState(0);
        ok('postgres: the next state read stores the deploy state and serves it from the database',
            await deployStateStored() && fromDatabase?.source === 'history', `source ${fromDatabase?.source}, stored ${await deployStateStored()}`);
    } finally {
        await rowHolder.end();
    }

    // ---- Two requests with one idempotency key ------------------------------
    // The second insert meets the unique key inside its transaction, which must stay usable and answer with the first job.
    const { startJob } = require('./srv/submission/background-jobs.js');
    const { registerBackgroundJobProcessor } = require('./srv/submission/job-registry.js');
    const { JOB_KINDS } = require('./srv/submission/job-kinds.js');
    // A fenced process starts no job, so the row stays as startJob wrote it. Reads are not affected.
    require('./srv/utils/instance-lease.js').fenceBackgroundWork();
    registerBackgroundJobProcessor('reindexDisclosures', 1, JOB_KINDS.reindexDisclosures.traits, async () => ({}));
    const jobSession = randomUUID();
    const admit = () => startJob({
        kind: 'reindexDisclosures', sessionId: jobSession, idempotencyKey: 'one-key', request: { probe: 1 },
        requestedBy: 'lane', command: { op: 'reindexDisclosures' }, commandVersion: 1
    });
    const watcher = pgClient();
    await watcher.connect();
    try {
        let commitFirst;
        const firstMayCommit = new Promise(resolve => { commitFirst = resolve; });
        let firstAdmitted;
        const firstInserted = new Promise(resolve => { firstAdmitted = resolve; });
        const first = cds.tx(async () => { const job = await admit(); firstAdmitted(); await firstMayCommit; return job; });
        await Promise.race([firstInserted, first]);
        const second = cds.tx(async tx => {
            const job = await admit();
            const seen = await tx.run(cds.ql.SELECT.from('midnight.BackgroundJobs').columns('ID').where({ sessionId: jobSession }));
            return { job, seen: seen.length };
        });
        second.catch(() => undefined);
        // A statement that waits for the first transaction has passed the read that found no job.
        let waiting = 0;
        for (let i = 0; i < 50 && waiting === 0; i++) {
            await sleep(100);
            waiting = (await watcher.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'transactionid' AND query ILIKE '%midnight_backgroundjobs%'")).rows[0].n;
        }
        commitFirst();
        const [winner, loser] = await Promise.all([first, second]);
        ok('postgres: the second insert waited for the first request', waiting === 1, `${waiting} waiting statement(s)`);
        ok('postgres: a second request with the same idempotency key gets the first job',
            winner.deduplicated === false && loser.job.deduplicated === true && loser.job.jobId === winner.jobId, `first ${JSON.stringify(winner)}, second ${JSON.stringify(loser.job)}`);
        ok('postgres: its transaction still reads after the refused insert, and one job exists', loser.seen === 1, `${loser.seen} row(s)`);
    } finally {
        await watcher.end();
        await db.run(cds.ql.DELETE.from('midnight.BackgroundJobs').where({ sessionId: jobSession }));
    }

    // ---- A read that takes too long is stopped ------------------------------
    // A lock on the table makes the read wait, so it reaches its time limit at a known moment.
    cds.env.requires.auth = { kind: 'dummy' };
    cds.model ??= cds.compile.for.nodejs(csn);
    const app = require('express')();
    await cds.serve('all').in(app);
    const server = require('node:http').createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const readBlocks = async () => {
        const started = Date.now();
        const res = await fetch(`http://127.0.0.1:${server.address().port}/odata/v4/midnight/Blocks?$top=1`);
        return { status: res.status, error: (await res.json().catch(() => ({}))).error, ms: Date.now() - started };
    };
    const blocker = pgClient();
    await blocker.connect();
    process.env.NIGHTGATE_QUERY_TIMEOUT_MS = '300';
    try {
        await blocker.query('BEGIN');
        // Without a mode PostgreSQL takes the strongest lock, which also blocks reads.
        await blocker.query('LOCK TABLE midnight_blocks');
        const stopped = await readBlocks();
        ok('postgres: a read past its time limit answers 504 QUERY_TIMEOUT',
            stopped.status === 504 && stopped.error?.code === 'QUERY_TIMEOUT' && stopped.ms < 5000, `${stopped.status} ${JSON.stringify(stopped.error)} after ${stopped.ms} ms`);
        await blocker.query('ROLLBACK');
        const after = await readBlocks();
        ok('postgres: the read after it runs as usual', after.status === 200, `${after.status} ${JSON.stringify(after.error)}`);
    } finally {
        delete process.env.NIGHTGATE_QUERY_TIMEOUT_MS;
        await blocker.end();
        server.close();
    }
} catch (err) {
    ok('the lane ran to its end', false, err?.stack ?? err);
} finally {
    try { await cds?.disconnect?.(); } catch { /* best effort */ }
    stopContainer();
}

finish('integration-test-postgres: all checks passed');
