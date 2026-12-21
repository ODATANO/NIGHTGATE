/** srv/monitoring/event-loop.ts: the main thread's lag becomes a log line and a gauge. */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

// The delay the histogram reports, in ms. Node measures the real one, the tests set it.
const lag = vi.hoisted(() => ({ p50: 0, p99: 0, max: 0, resets: 0 }));
vi.mock('node:perf_hooks', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:perf_hooks')>()),
    monitorEventLoopDelay: () => ({
        enable: () => true,
        disable: () => true,
        reset: () => { lag.resets++; },
        percentile: (p: number) => (p === 50 ? lag.p50 : lag.p99) * 1e6,
        get max() { return lag.max * 1e6; }
    })
}));

import { startEventLoopWatch, eventLoopLagGauges, __resetEventLoopWatchForTests } from '../../srv/monitoring/event-loop';

const WINDOW_MS = 30_000;

beforeEach(() => {
    Object.assign(lag, { p50: 0, p99: 0, max: 0, resets: 0 });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});
afterEach(() => {
    __resetEventLoopWatchForTests();
    vi.useRealTimers();
});

describe('startEventLoopWatch', () => {
    it('logs a blocked thread with the pool depth and exposes the window as gauges', () => {
        vi.stubEnv('NIGHTGATE_EVENT_LOOP_LAG_WARN_MS', '50');
        const warnings: string[] = [];
        startEventLoopWatch({ log: { warn: m => warnings.push(m) }, poolGauges: () => ({ size: 20, borrowed: 20, pending: 7 }), windowMs: WINDOW_MS });
        Object.assign(lag, { p50: 12.3456, p99: 140.1234, max: 150 });
        vi.advanceTimersByTime(WINDOW_MS);
        expect(eventLoopLagGauges()).toEqual({ p50Ms: 12.35, p99Ms: 140.12, maxMs: 150 });
        expect(warnings).toEqual(['event loop lag p50=12.35ms p99=140.12ms max=150ms over the last 30 s; db pool pending=7 borrowed=20/20']);
    });

    it('the gauges hold the last completed window until the next one completes', () => {
        startEventLoopWatch({ log: { warn: () => undefined }, windowMs: WINDOW_MS });
        expect(eventLoopLagGauges()).toEqual({ p50Ms: 0, p99Ms: 0, maxMs: 0 });
        Object.assign(lag, { p50: 10, p99: 90, max: 120 });
        vi.advanceTimersByTime(WINDOW_MS);
        expect(lag.resets).toBe(1);
        Object.assign(lag, { p50: 1, p99: 2, max: 3 });
        vi.advanceTimersByTime(WINDOW_MS - 1);
        expect(eventLoopLagGauges()).toEqual({ p50Ms: 10, p99Ms: 90, maxMs: 120 });
        vi.advanceTimersByTime(1);
        expect(eventLoopLagGauges()).toEqual({ p50Ms: 1, p99Ms: 2, maxMs: 3 });
    });

    it.each([
        ['below the threshold', '10000'],
        ['with the threshold off', '0']
    ])('stays quiet %s and still records the lag', (_case, threshold) => {
        vi.stubEnv('NIGHTGATE_EVENT_LOOP_LAG_WARN_MS', threshold);
        const warnings: string[] = [];
        startEventLoopWatch({ log: { warn: m => warnings.push(m) }, windowMs: WINDOW_MS });
        Object.assign(lag, { p50: 20, p99: 120, max: 130 });
        vi.advanceTimersByTime(WINDOW_MS);
        expect(warnings).toEqual([]);
        expect(eventLoopLagGauges().maxMs).toBe(130);
    });
});
