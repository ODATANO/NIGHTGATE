/** The lease for background work on a real CAP database. Two holders stand for two processes on one database. */
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import cds from '@sap/cds';
import { InstanceLeases } from '#cds-models/midnight';
import type { DbRunner } from '../../srv/utils/db-types';
import { runtimeUnavailableReason } from '../../srv/utils/runtime-gate';
import { reportBroadcastOn } from '../../srv/submission/job-execution-context';
import {
    setActiveLease, assertLeaseHeld, isBackgroundFenced, fenceBackgroundWork, __resetInstanceLeaseForTests,
    tryAcquireInstanceLease, acquireInstanceLease, renewInstanceLease, releaseInstanceLease,
    startInstanceLeaseHeartbeat, InstanceLeaseHeldError, newLeaseHolder
} from '../../srv/utils/instance-lease';

cds.test(__dirname + '/../..');

const ROLE = 'background';
const TTL = 60_000;
let db: cds.DatabaseService;

beforeAll(async () => { await cds.connect.to('db'); db = cds.db; });
beforeEach(async () => { await db.run(cds.ql.DELETE.from(InstanceLeases)); __resetInstanceLeaseForTests(); });
afterEach(() => __resetInstanceLeaseForTests());

const holderOf = async () => (await db.run(cds.ql.SELECT.one.from(InstanceLeases).where({ role: ROLE })))?.instanceId;

test('the first process takes the free lease, a second one sees the live holder', async () => {
    expect(await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL)).toEqual({ acquired: true });
    const second = await tryAcquireInstanceLease(db, ROLE, 'host-b/2', TTL);
    expect(second).toMatchObject({ acquired: false, holder: 'host-a/1' });
    expect(await holderOf()).toBe('host-a/1');
});

test('the holder keeps its own lease when it asks again', async () => {
    await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL);
    expect(await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL)).toEqual({ acquired: true });
});

test('two starts under one instance id are two holders: the second sees the first and cannot renew its lease', async () => {
    const first = newLeaseHolder('host-a');
    const second = newLeaseHolder('host-a');
    expect(first).toMatch(new RegExp(`^host-a/${process.pid}/[0-9a-f]{16}$`));
    expect(second).not.toBe(first);
    expect(await tryAcquireInstanceLease(db, ROLE, first, TTL)).toEqual({ acquired: true });
    expect(await tryAcquireInstanceLease(db, ROLE, second, TTL)).toMatchObject({ acquired: false, holder: first });
    expect(await renewInstanceLease(db, ROLE, second)).toBe(false);
});

test('a holder name fits the column, whatever the length of the instance id', () => {
    expect(newLeaseHolder('x'.repeat(400)).length).toBeLessThanOrEqual(200);
});

test('an expired lease is taken over, and the old holder learns it on its next renewal', async () => {
    const past = Date.now() - 2 * TTL;
    await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL, past);
    expect(await tryAcquireInstanceLease(db, ROLE, 'host-b/2', TTL)).toEqual({ acquired: true });
    expect(await holderOf()).toBe('host-b/2');
    expect(await renewInstanceLease(db, ROLE, 'host-a/1')).toBe(false);
    expect(await renewInstanceLease(db, ROLE, 'host-b/2')).toBe(true);
});

test('two processes racing for an expired lease: exactly one wins', async () => {
    await tryAcquireInstanceLease(db, ROLE, 'dead/0', TTL, Date.now() - 2 * TTL);
    const [a, b] = await Promise.all([
        tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL),
        tryAcquireInstanceLease(db, ROLE, 'host-b/2', TTL)
    ]);
    expect([a.acquired, b.acquired].filter(Boolean)).toHaveLength(1);
});

test('a released lease is free for the next process at once', async () => {
    await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL);
    await releaseInstanceLease(db, ROLE, 'host-a/1');
    expect(await tryAcquireInstanceLease(db, ROLE, 'host-b/2', TTL)).toEqual({ acquired: true });
});

test('releasing never removes another holder\'s lease', async () => {
    await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL);
    await releaseInstanceLease(db, ROLE, 'host-b/2');
    expect(await holderOf()).toBe('host-a/1');
});

// The clock and the heartbeat timer are fake. A waiting acquire moves the clock on by one step each time it waits.
describe('waiting for a lease', () => {
    const TTL_MS = 300;
    const STEP_MS = 100;
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); });
    afterEach(() => { vi.useRealTimers(); });

    test('acquire waits for a killed holder\'s lease to expire, then takes it', async () => {
        await tryAcquireInstanceLease(db, ROLE, 'killed/9', TTL_MS, Date.now() - 200);
        const waits: number[] = [];
        await acquireInstanceLease(db, ROLE, 'host-b/2', TTL_MS, { pollMs: 5, onWait: (_h, ms) => { waits.push(ms); vi.advanceTimersByTime(STEP_MS); } });
        expect(await holderOf()).toBe('host-b/2');
        expect(waits).toEqual([300, 200]);
    });

    test('acquire refuses when the holder keeps renewing', async () => {
        // The holder's last heartbeat is older than the wait, so without renewals the lease would expire within it.
        await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL_MS, Date.now() - 50);
        const stop = startInstanceLeaseHeartbeat(db, ROLE, 'host-a/1', 50, () => undefined, () => undefined);
        try {
            await expect(acquireInstanceLease(db, ROLE, 'host-b/2', TTL_MS, { pollMs: 5, onWait: () => vi.advanceTimersByTime(STEP_MS) }))
                .rejects.toBeInstanceOf(InstanceLeaseHeldError);
        } finally {
            stop();
        }
        expect(await holderOf()).toBe('host-a/1');
    });

    test('the heartbeat reports a takeover once and stops', async () => {
        await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL);
        let lost = 0;
        const stop = startInstanceLeaseHeartbeat(db, ROLE, 'host-a/1', 30, () => { lost++; }, () => undefined);
        await db.run(cds.ql.UPDATE.entity(InstanceLeases).set({ instanceId: 'host-b/2' }).where({ role: ROLE }));
        await vi.advanceTimersByTimeAsync(30);
        await vi.waitFor(() => expect(lost).toBe(1));
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(300);
        expect(lost).toBe(1);
        stop();
    });
});

describe('insert failures', () => {
    // UPDATE matches nothing, the row stays absent, INSERT fails as given.
    const stub = (insertError: () => Error) => {
        const calls = { insert: 0 };
        const db = {
            run: async (q: { INSERT?: unknown; SELECT?: unknown }) => {
                if (q.INSERT) { calls.insert++; throw insertError(); }
                if (q.SELECT) return undefined;
                return 0;
            }
        } as unknown as DbRunner;
        return { db, calls };
    };

    test('a failure other than a unique conflict is thrown, not retried', async () => {
        const { db, calls } = stub(() => new Error('disk I/O error'));
        await expect(tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL)).rejects.toThrow(/disk I\/O/);
        expect(calls.insert).toBe(1);
    });

    test('a unique conflict is retried once, then thrown', async () => {
        const { db, calls } = stub(() => new Error('UNIQUE constraint failed: midnight_InstanceLeases.role'));
        await expect(tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL)).rejects.toThrow(/UNIQUE/);
        expect(calls.insert).toBe(2);
    });
});

describe('a process that lost its lease', () => {
    test('passes the broadcast boundary while the row names it', async () => {
        await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL);
        setActiveLease(ROLE, 'host-a/1');
        await expect(assertLeaseHeld(db)).resolves.toBeUndefined();
        await expect(reportBroadcastOn(db, { txHash: 'x' })).resolves.toBeUndefined();
    });

    test('is refused at the broadcast boundary once another process holds the row, and stays fenced', async () => {
        await tryAcquireInstanceLease(db, ROLE, 'host-a/1', TTL, Date.now() - 2 * TTL);
        setActiveLease(ROLE, 'host-a/1');
        await tryAcquireInstanceLease(db, ROLE, 'host-b/2', TTL);
        await expect(reportBroadcastOn(db, { txHash: 'x' })).rejects.toMatchObject({ code: 'INSTANCE_LEASE_HELD' });
        expect(isBackgroundFenced()).toBe(true);
        expect(runtimeUnavailableReason({ initialized: true, mode: 'active' })).toMatch(/lost the database instance lease/);
    });

    test('a fenced process refuses without reading the row', async () => {
        fenceBackgroundWork();
        await expect(assertLeaseHeld({ run: async () => { throw new Error('must not read'); } })).rejects.toMatchObject({ code: 'INSTANCE_LEASE_HELD' });
    });
});
