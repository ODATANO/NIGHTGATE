// The operator tools under scripts/ share the database binding, the server lease and the check of a wallet state file.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain ESM script without a declaration file
import { bindDatabase, POSTGRES_POOL, POSTGRES_CLIENT } from '../../docker/cds-config.mjs';
// @ts-expect-error plain ESM script without a declaration file
import { holdDatabase, serverStillRunning, walletExportRefusals } from '../../scripts/lib/operator-tool.mjs';

describe('bindDatabase', () => {
    const fakeCds = (requires: Record<string, any> = {}) => ({ env: { requires } });

    it('refuses a SQLite file that does not exist, and names the path argument only for a tool that takes one', () => {
        const missing = path.join(os.tmpdir(), `nightgate-no-such-${process.pid}.db`);
        expect(() => bindDatabase(fakeCds(), { env: { NIGHTGATE_DB_PATH: missing } })).toThrow(/no database at .*\(set NIGHTGATE_DB_PATH, or NIGHTGATE_DB_URL/);
        expect(() => bindDatabase(fakeCds(), { positional: [missing], env: {} })).toThrow(/\(pass the path as an argument, set NIGHTGATE_DB_PATH/);
    });

    it('binds the SQLite file by its full path, and the path argument wins over NIGHTGATE_DB_PATH', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightgate-bind-'));
        try {
            const file = path.join(dir, 'a.db');
            fs.writeFileSync(file, '');
            const cds = fakeCds();
            bindDatabase(cds, { positional: [file], env: { NIGHTGATE_DB_PATH: path.join(dir, 'other.db') } });
            expect(cds.env.requires.db).toEqual({ kind: 'sqlite', credentials: { url: path.resolve(file) }, client: { timeout: 30000 } });
            const fromEnv = fakeCds();
            bindDatabase(fromEnv, { env: { NIGHTGATE_DB_PATH: file, NIGHTGATE_SQLITE_BUSY_TIMEOUT_MS: '5000' } });
            expect(fromEnv.env.requires.db).toEqual({ kind: 'sqlite', credentials: { url: path.resolve(file) }, client: { timeout: 5000 } });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('binds PostgreSQL from NIGHTGATE_DB_URL as the image does, with the kind of the installed package next to the kinds already there', () => {
        const cds = fakeCds({ kinds: { other: { impl: 'x' } } });
        bindDatabase(cds, { env: { NIGHTGATE_DB_URL: 'postgres://u:p@db:5433/nightgate', NIGHTGATE_DB_PATH: '/ignored.db' } });
        expect(cds.env.requires.db).toEqual({
            kind: 'postgres',
            credentials: { host: 'db', port: 5433, user: 'u', password: 'p', database: 'nightgate' },
            pool: { ...POSTGRES_POOL },
            client: { ...POSTGRES_CLIENT }
        });
        expect(cds.env.requires.kinds.postgres).toMatchObject({ impl: '@cap-js/postgres' });
        expect(cds.env.requires.kinds.other).toEqual({ impl: 'x' });
    });

    it('refuses a file argument next to NIGHTGATE_DB_URL: the tool would work on PostgreSQL while the command line names a file', () => {
        const cds = fakeCds();
        expect(() => bindDatabase(cds, { positional: ['/data/a.db'], env: { NIGHTGATE_DB_URL: 'postgres://u:p@db:5433/nightgate' } }))
            .toThrow(/the database file \/data\/a\.db is named and NIGHTGATE_DB_URL is set/);
        expect(cds.env.requires.db).toBeUndefined();
    });
});

describe('serverStillRunning', () => {
    const now = Date.parse('2026-01-01T00:10:00.000Z');

    it('names the server whose lease is younger than its lifetime', () => {
        expect(serverStillRunning({ instanceId: 'nightgate-primary:1', heartbeatAt: '2026-01-01T00:09:30.000Z' }, 90_000, now))
            .toBe('a server holds the source database (nightgate-primary:1, last sign of life 30 s ago). Stop it first, then wait 90 s.');
    });

    it('answers null without a lease, and for a lease a stopped server left', () => {
        expect(serverStillRunning(undefined, 90_000, now)).toBeNull();
        expect(serverStillRunning({ instanceId: 'x', heartbeatAt: null }, 90_000, now)).toBeNull();
        expect(serverStillRunning({ instanceId: 'x', heartbeatAt: '2026-01-01T00:08:30.000Z' }, 90_000, now)).toBeNull();
    });
});

describe('holdDatabase', () => {
    function fakeServer(attempt: object) {
        const stopHeartbeat = vi.fn();
        const lease = {
            BACKGROUND_LEASE_ROLE: 'background',
            newLeaseHolder: (name: string) => `${name}/7/0123456789abcdef`,
            tryAcquireInstanceLease: vi.fn(async () => attempt),
            acquireInstanceLease: vi.fn(async () => undefined),
            startInstanceLeaseHeartbeat: vi.fn(() => stopHeartbeat),
            releaseInstanceLease: vi.fn(async () => undefined)
        };
        const fromServer = (file: string) => (file === 'srv/utils/instance-lease.js' ? lease : { configMs: () => 90_000 });
        return { lease, stopHeartbeat, fromServer };
    }

    it('refuses while a server holds the database, and says how long to wait', async () => {
        const { lease, fromServer } = fakeServer({ acquired: false, holder: 'server-1', heartbeatAgeMs: 4200 });
        await expect(holdDatabase({}, 'rewrap', fromServer)).rejects.toThrow('a server holds this database (server-1, last sign of life 4 s ago). Stop it first, then wait 90 s.');
        expect(lease.startInstanceLeaseHeartbeat).not.toHaveBeenCalled();
    });

    it('takes the lease under the name of the tool, keeps it alive and gives it back', async () => {
        const db = {};
        const { lease, stopHeartbeat, fromServer } = fakeServer({ acquired: true });
        const release = await holdDatabase(db, 'rewrap', fromServer);
        const holder = 'rewrap/7/0123456789abcdef';
        expect(lease.tryAcquireInstanceLease).toHaveBeenCalledWith(db, 'background', holder, 90_000);
        expect(lease.startInstanceLeaseHeartbeat).toHaveBeenCalledWith(db, 'background', holder, 30_000, expect.any(Function), expect.any(Function));
        expect(lease.releaseInstanceLease).not.toHaveBeenCalled();
        await release();
        expect(stopHeartbeat).toHaveBeenCalledTimes(1);
        expect(lease.releaseInstanceLease).toHaveBeenCalledWith(db, 'background', holder);
    });

    it('with wait it waits out a lease a stopped server left, as a starting server does, and refuses a live one', async () => {
        const db = {};
        const { lease, fromServer } = fakeServer({ acquired: false, holder: 'server-1', heartbeatAgeMs: 4200 });
        const release = await holdDatabase(db, 'delta', fromServer, { wait: true });
        const holder = 'delta/7/0123456789abcdef';
        expect(lease.tryAcquireInstanceLease).not.toHaveBeenCalled();
        expect(lease.acquireInstanceLease).toHaveBeenCalledWith(db, 'background', holder, 90_000, { onWait: expect.any(Function) });
        expect(lease.startInstanceLeaseHeartbeat).toHaveBeenCalledWith(db, 'background', holder, 30_000, expect.any(Function), expect.any(Function));
        await release();
        expect(lease.releaseInstanceLease).toHaveBeenCalledWith(db, 'background', holder);

        const held = Object.assign(new Error('another NIGHTGATE instance (server-1) runs the background work on this database'), { code: 'INSTANCE_LEASE_HELD' });
        lease.acquireInstanceLease.mockRejectedValueOnce(held);
        lease.startInstanceLeaseHeartbeat.mockClear();
        await expect(holdDatabase(db, 'delta', fromServer, { wait: true })).rejects.toBe(held);
        expect(lease.startInstanceLeaseHeartbeat).not.toHaveBeenCalled();
    });
});

describe('walletExportRefusals', () => {
    const server = { sponsors: ['s-1'], sdkVersion: 'facade@1', network: 'preprod' };
    const file = { version: 1, sessionId: 's-1', sdkVersion: 'facade@1', networkId: 'preprod', states: { shielded: 'a', unshielded: 'b', dust: 'c' } };

    it("lets a file of the server's sponsor, SDK and network pass", () => {
        expect(walletExportRefusals(file, server)).toEqual([]);
    });

    it('refuses a file of another network, and one that names no network', () => {
        expect(walletExportRefusals({ ...file, networkId: 'mainnet' }, server)).toEqual(['network mainnet != server preprod (the server would refuse the restore)']);
        expect(walletExportRefusals({ ...file, networkId: undefined }, server)).toEqual(['network not named != server preprod (the server would refuse the restore)']);
    });

    it('names every reason at once', () => {
        expect(walletExportRefusals({ version: 2, sdkVersion: 'x', networkId: 'preprod' }, server)).toEqual([
            'file version 2',
            'no sessionId in the file',
            'SDK x != server facade@1 (the server would refuse the restore)',
            'states incomplete'
        ]);
        expect(walletExportRefusals({ ...file, sessionId: 'someone-else' }, server)).toEqual(['sessionId someone- is not a platform sponsor here']);
    });
});
