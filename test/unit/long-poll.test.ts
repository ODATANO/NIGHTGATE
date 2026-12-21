import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Request } from '@sap/cds';
import { holdUntil, waiterPool, clientGone } from '../../srv/utils/long-poll';

type Res = { closed?: boolean; destroyed?: boolean };
const withClient = (res: Res | undefined): Request => ({ http: res ? { res } : undefined } as unknown as Request);

/** The outcome of a promise as far as it has come. */
function track<T>(promise: Promise<T>): { settled: boolean; value?: T } {
    const state: { settled: boolean; value?: T } = { settled: false };
    void promise.then(value => { state.settled = true; state.value = value; });
    return state;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], fakeNodeBuiltins: true }); });
afterEach(() => { vi.useRealTimers(); });

describe('holdUntil', () => {
    it('returns the first value when it is done or the pool is full, without waiting', async () => {
        const pool = waiterPool(1);
        let reads = 0;
        const read = async () => { reads++; return 'later'; };
        const done = track(holdUntil(withClient({}), 5000, pool, 'done', read, v => v === 'done'));
        pool.count = 1;
        const full = track(holdUntil(withClient({}), 5000, pool, 'first', read, () => false));
        await vi.advanceTimersByTimeAsync(0);
        expect(done).toEqual({ settled: true, value: 'done' });
        expect(full).toEqual({ settled: true, value: 'first' });
        expect(reads).toBe(0);
    });

    it('re-reads every 500 ms until done, then frees its slot', async () => {
        const pool = waiterPool(10);
        let reads = 0;
        const read = async () => (++reads >= 2 ? 'done' : 'not yet');
        const held = track(holdUntil(withClient({}), 5000, pool, 'not yet', read, v => v === 'done'));
        await vi.advanceTimersByTimeAsync(499);
        expect(reads).toBe(0);
        expect(pool.count).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(reads).toBe(1);
        expect(held.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(500);
        expect(held).toEqual({ settled: true, value: 'done' });
        expect(reads).toBe(2);
        expect(pool.count).toBe(0);
    });

    it('gives up when the time is up, and an internal call without a client waits the whole time', async () => {
        const pool = waiterPool(10);
        let reads = 0;
        const held = track(holdUntil(withClient(undefined), 700, pool, 'x', async () => { reads++; return 'x'; }, () => false));
        await vi.advanceTimersByTimeAsync(699);
        expect(held.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(held).toEqual({ settled: true, value: 'x' });
        expect(reads).toBe(2);
        expect(pool.count).toBe(0);
    });

    it('ends at the next step once the client has gone, without another read', async () => {
        const pool = waiterPool(10);
        const res: Res = {};
        let reads = 0;
        const held = track(holdUntil(withClient(res), 10_000, pool, 'x', async () => { reads++; return 'x'; }, () => false));
        await vi.advanceTimersByTimeAsync(0);
        expect(pool.count).toBe(1);
        res.closed = true;
        await vi.advanceTimersByTimeAsync(500);
        expect(held).toEqual({ settled: true, value: 'x' });
        expect(reads).toBe(0);
        expect(pool.count).toBe(0);
    });

    it('clientGone sees a destroyed response, and a call without one never goes', () => {
        expect(clientGone(withClient({ destroyed: true }))).toBe(true);
        expect(clientGone(withClient({ closed: true }))).toBe(true);
        expect(clientGone(withClient({}))).toBe(false);
        expect(clientGone(withClient(undefined))).toBe(false);
    });
});
