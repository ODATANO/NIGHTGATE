/** The standalone image: the CDS_CONFIG docker/cds-config.mjs builds from the environment, how docker/entrypoint.sh starts node, the lineages the Dockerfile fetches keys for, and the proof server in the compose file. */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../docker/cds-config.mjs');

function run(env: Record<string, string>) {
    const clean: Record<string, string> = { PATH: process.env.PATH ?? '' };
    const r = spawnSync(process.execPath, [SCRIPT], { env: { ...clean, ...env }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

describe('docker/cds-config.mjs', () => {
    it('SQLite by default: file path, busy timeout, basic auth without a role', () => {
        const r = run({ NIGHTGATE_HTTP_PASSWORD: 'pw' });
        expect(r.code).toBe(0);
        const cfg = JSON.parse(r.out);
        expect(cfg.requires.db).toEqual({ kind: 'sqlite', credentials: { url: '/data/nightgate.db' }, client: { timeout: 30000 } });
        expect(cfg.requires.auth).toEqual({ kind: 'basic', impl: '@odatano/cap-auth', realm: 'nightgate', users: { nightgate: { password: 'pw', roles: [] } } });
    });

    it('prints the config from a folder with a space and a # in its name', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightgate cfg #'));
        try {
            const copy = path.join(root, 'docker', 'cds-config.mjs');
            const helper = path.join(root, 'srv', 'utils', 'redact-url.js');
            fs.mkdirSync(path.dirname(copy));
            fs.mkdirSync(path.dirname(helper), { recursive: true });
            fs.copyFileSync(SCRIPT, copy);
            fs.copyFileSync(path.resolve(__dirname, '../../srv/utils/redact-url.js'), helper);
            const r = spawnSync(process.execPath, [copy], { env: { PATH: process.env.PATH ?? '', NIGHTGATE_HTTP_PASSWORD: 'pw' }, encoding: 'utf8' });
            expect(r.status).toBe(0);
            expect(JSON.parse(r.stdout).requires.db.kind).toBe('sqlite');
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('masks the agent token header in the JSON request log (CAP prints every header otherwise)', () => {
        const cfg = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw' }).out);
        expect(cfg.log.mask_headers).toEqual(expect.arrayContaining(['/authorization/i', '/cookie/i', '/x-agent-token/i']));
    });

    it('honours NIGHTGATE_DB_PATH, the busy timeout, user and roles', () => {
        const cfg = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_PATH: '/x/y.db', NIGHTGATE_SQLITE_BUSY_TIMEOUT_MS: '5000', NIGHTGATE_HTTP_USER: 'ops', NIGHTGATE_HTTP_ROLES: 'admin, viewer' }).out);
        expect(cfg.requires.db).toEqual({ kind: 'sqlite', credentials: { url: '/x/y.db' }, client: { timeout: 5000 } });
        expect(cfg.requires.auth.users).toEqual({ ops: { password: 'pw', roles: ['admin', 'viewer'] } });
    });

    it('NIGHTGATE_DB_URL selects PostgreSQL as pg Pool fields (host, port, user, password, database), no SQLite client block', () => {
        const cfg = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p%40ss@db:5433/nightgate', NIGHTGATE_DB_PATH: '/ignored.db' }).out);
        expect(cfg.requires.db).toMatchObject({ kind: 'postgres', credentials: { host: 'db', port: 5433, user: 'u', password: 'p@ss', database: 'nightgate' } });
        expect(cfg.requires.db.credentials.ssl).toBeUndefined();
        // the plugin's kind definition rides along, so the binding does not depend on CAP's plugin loading
        expect(cfg.requires.kinds.postgres).toMatchObject({ impl: '@cap-js/postgres', dialect: 'postgres', schema_evolution: 'auto' });
        expect(cfg.requires.db.pool).toEqual({ min: 0, max: 20, testOnBorrow: true, acquireTimeoutMillis: 30000, destroyTimeoutMillis: 5000, idleTimeoutMillis: 60000, evictionRunIntervalMillis: 60000 });
        expect(cfg.requires.db.client).toEqual({ connectionTimeoutMillis: 10000 });
        expect(cfg.features).toBeUndefined();
        const sqlite = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw' }).out);
        expect(sqlite.requires.kinds).toBeUndefined();
        expect(sqlite.features).toBeUndefined();
        const dflt = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgresql://u:p@db/nightgate' }).out);
        expect(dflt.requires.db.credentials).toMatchObject({ port: 5432, database: 'nightgate' });
        expect(dflt.requires.db.credentials.ssl).toBeUndefined();
        const ssl = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p@db/nightgate?sslmode=require' }).out);
        expect(ssl.requires.db.credentials.ssl).toEqual({ rejectUnauthorized: false });
        expect(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p@db/' }).err).toMatch(/host and a database name/);
    });

    it('sslmode: verify-full verifies (with sslrootcert); allow/prefer/verify-ca and unknown modes refuse instead of approximating', () => {
        const cfg = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p@db/nightgate?sslmode=verify-full' }).out);
        expect(cfg.requires.db.credentials.ssl).toEqual({ rejectUnauthorized: true });
        for (const mode of ['allow', 'prefer']) {
            const r = run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: `postgres://u:p@db/nightgate?sslmode=${mode}` });
            expect(r.code).toBe(2);
            expect(r.err).toMatch(/opportunistic TLS/);
        }
        const vca = run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p@db/nightgate?sslmode=verify-ca' });
        expect(vca.code).toBe(2);
        expect(vca.err).toMatch(/verify-ca.*not supported/);
        expect(JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p@db/nightgate?sslmode=disable' }).out).requires.db.credentials.ssl).toBeUndefined();
        const pem = path.join(os.tmpdir(), `nightgate-ca-${process.pid}.pem`);
        fs.writeFileSync(pem, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
        try {
            const withCa = JSON.parse(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: `postgres://u:p@db/nightgate?sslmode=verify-full&sslrootcert=${encodeURIComponent(pem)}` }).out);
            expect(withCa.requires.db.credentials.ssl).toEqual({ rejectUnauthorized: true, ca: fs.readFileSync(pem, 'utf8') });
        } finally { fs.rmSync(pem, { force: true }); }
        expect(run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p@db/nightgate?sslmode=verify-full&sslrootcert=/nope/ca.pem' }).err).toMatch(/sslrootcert is not readable/);
        const bad = run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'postgres://u:p@db/nightgate?sslmode=verify-everything' });
        expect(bad.code).toBe(2);
        expect(bad.err).toMatch(/unsupported sslmode='verify-everything'/);
    });

    it('refuses a non-postgres URL and a missing password (exit 2, secret not echoed)', () => {
        const bad = run({ NIGHTGATE_HTTP_PASSWORD: 'pw', NIGHTGATE_DB_URL: 'mysql://u:secret@h/db' });
        expect(bad.code).toBe(2);
        expect(bad.err).toMatch(/must be a postgres:\/\/ URL/);
        expect(bad.err).not.toMatch(/secret/);
        expect(run({}).code).toBe(2);
        expect(run({}).err).toMatch(/NIGHTGATE_HTTP_PASSWORD is required/);
    });

    it('the image has no way around the password', () => {
        const asked = run({ NIGHTGATE_AUTH: 'dummy' });
        expect(asked.code).toBe(2);
        expect(asked.err).toMatch(/NIGHTGATE_HTTP_PASSWORD is required/);
        expect(JSON.parse(run({ NIGHTGATE_AUTH: 'dummy', NIGHTGATE_HTTP_PASSWORD: 'pw' }).out).requires.auth.kind).toBe('basic');
    });

    it('--db-only (migrate mode) emits the database binding without auth and needs no password', () => {
        const r = spawnSync(process.execPath, [SCRIPT, '--db-only'], { env: { PATH: process.env.PATH ?? '', NIGHTGATE_DB_URL: 'postgres://u:p@db:5433/nightgate' }, encoding: 'utf8' });
        expect(r.status).toBe(0);
        const cfg = JSON.parse(r.stdout);
        expect(cfg.requires.db).toMatchObject({ kind: 'postgres', credentials: { host: 'db', port: 5433, user: 'u', password: 'p', database: 'nightgate' } });
        expect(cfg.requires.auth).toBeUndefined();
        expect(cfg.requires.kinds.postgres).toMatchObject({ impl: '@cap-js/postgres' });
        expect(cfg.features).toBeUndefined();
    });
});

describe('docker/entrypoint.sh', () => {
    it('runs node as PID 1 (exec node ...), never through npx/sh, so docker stop reaches the server', () => {
        const sh = fs.readFileSync(path.resolve(__dirname, '../../docker/entrypoint.sh'), 'utf8');
        const execLines = sh.split('\n').filter(l => /^\s*exec\s/.test(l));
        expect(execLines.some(l => /^\s*exec node (\$NODE_FLAGS )?\S*@sap\/cds\/bin\/serve\.js/.test(l))).toBe(true);
        expect(execLines.some(l => /exec\s+npx/.test(l))).toBe(false);
        expect(sh.includes('\r')).toBe(false);   // a CRLF entrypoint dies with "bash\r: No such file"
    });
});

describe('docker/entrypoint.sh node flags', () => {
    const sh = fs.readFileSync(path.resolve(__dirname, '../../docker/entrypoint.sh'), 'utf8');

    it('passes --no-concurrent-recompilation to node by default; NIGHTGATE_NODE_FLAGS overrides, an empty value passes nothing', () => {
        // ${VAR-default}: unset -> default, set (even empty) -> the value. A
        // ${VAR:-default} would silently re-enable the flag on an empty override.
        expect(sh).toMatch(/NODE_FLAGS="\$\{NIGHTGATE_NODE_FLAGS---no-concurrent-recompilation\}"/);
        expect(sh).toMatch(/^\s*exec node \$NODE_FLAGS \/app\/node_modules\/@sap\/cds\/bin\/serve\.js\s*$/m);
    });

    it('node takes the flag on the command line only, NODE_OPTIONS refuses it', () => {
        const ok = spawnSync(process.execPath, ['--no-concurrent-recompilation', '-e', 'process.stdout.write("ok")'], { encoding: 'utf8' });
        expect(ok.status).toBe(0);
        expect(ok.stdout).toBe('ok');
        const bad = spawnSync(process.execPath, ['-e', '0'], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--no-concurrent-recompilation' } });
        expect(bad.status).not.toBe(0);
        expect(bad.stderr).toMatch(/not allowed in NODE_OPTIONS/);
    });
});

describe('Dockerfile', () => {
    it('fetches the prover keys of exactly the lineages the server registers', () => {
        const dockerfile = fs.readFileSync(path.resolve(__dirname, '../../Dockerfile'), 'utf8');
        const fetched = /for c in ([^;]+); do node scripts\/fetch-contract-keys\.mjs/.exec(dockerfile)?.[1].trim().split(/\s+/) ?? [];
        const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
        expect([...fetched].sort()).toEqual(Object.keys(pkg.cds.requires.nightgate.contracts).sort());
    });
});

describe('docker/docker-compose.yml', () => {
    it('starts the proof server with the command of its image: the binary has no network option and refuses one', () => {
        const yml = fs.readFileSync(path.resolve(__dirname, '../../docker/docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
        const from = yml.indexOf('\n  proof-server:\n');
        const next = /\n {2}[a-z][a-z0-9-]*:\n/.exec(yml.slice(from + 1));
        const service = yml.slice(from, next ? from + 1 + next.index : undefined);
        expect(service).toMatch(/image: midnightntwrk\/proof-server:/);
        expect(service).not.toMatch(/^\s*(command|entrypoint):/m);
        expect(yml).not.toMatch(/NIGHTGATE_PROOF_NETWORK/);
    });
});
