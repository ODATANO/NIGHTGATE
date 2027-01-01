/** srv/monitoring/status.ts: the builders behind the OData status functions, getRuntimeInfo and getWorkerStatus. */

const mockDbRun = vi.hoisted(() => vi.fn());

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        log: mockedCdsLog(),
        env: { requires: { nightgate: {} } },
        ql: {
            SELECT: {
                // The oldest pending job is read with .columns().where().orderBy().
                one: { from: vi.fn().mockReturnValue({ where: vi.fn(), columns: () => ({ where: () => ({ orderBy: vi.fn() }) }) }) },
                // The job gauges aggregate in SQL: .columns().where().groupBy().
                from: vi.fn().mockReturnValue({
                    columns: vi.fn().mockReturnValue({ where: () => ({ groupBy: vi.fn() }) })
                })
            }
        }
    };
    cds.default = cds;
    return cds;
});

const mockTopology = vi.hoisted(() => vi.fn());
vi.mock('../../srv/utils/runtime-topology', () => ({ getRuntimeTopology: mockTopology }));
const mockNodeProvider = vi.hoisted(() => vi.fn());
vi.mock('../../srv/crawler/index', () => ({ getActiveNodeProvider: mockNodeProvider }));
const mockNodeHead = vi.hoisted(() => vi.fn());
vi.mock('../../srv/crawler/node-head-watch', () => ({ readNodeHead: mockNodeHead }));

const mockListContracts = vi.hoisted(() => vi.fn());
const mockGetRegistration = vi.hoisted(() => vi.fn());
const mockGetDigest = vi.hoisted(() => vi.fn());
const mockGetCurrentDigest = vi.hoisted(() => vi.fn());
vi.mock('../../srv/submission/contract-registry', () => ({
    listRegisteredContracts: mockListContracts,
    getContractRegistration: mockGetRegistration,
    getArtifactGenerationDigest: mockGetDigest,
    getCurrentArtifactDigest: mockGetCurrentDigest,
    slotWidthOf: (reg: any) => reg?.slotWidth ?? 16
}));

const mockWorkerStatus = vi.hoisted(() => vi.fn());
vi.mock('../../srv/midnight/wallet-worker-client', () => ({
    getWalletWorkerStatus: mockWorkerStatus
}));

// Readiness reads the initialisation state from the flat holder in
// srv/utils, which src/index publishes into. No cycle, no SDK graph.
const mockGetStatus = vi.hoisted(() => vi.fn(() => ({ initialized: true, mode: 'active' })));
const mockPrewarm = vi.hoisted(() => vi.fn(() => ({ running: false, total: 0, warmed: 0, failed: 0, startedAt: null, finishedAt: null })));
vi.mock('../../srv/utils/runtime-state', () => ({ readRuntimeState: mockGetStatus, readPrewarmState: mockPrewarm }));

const mockListFacades = vi.hoisted(() => vi.fn(() => [] as string[]));
vi.mock('../../srv/submission/wallet-facade-builder', () => ({ listWalletFacades: mockListFacades }));

const mockConfig = vi.hoisted(() => vi.fn(() => ({})));
const mockRuntimeConfig = vi.hoisted(() => vi.fn(() => ({ crawlerConfig: { enabled: true } })));
vi.mock('../../srv/utils/nightgate-config', () => ({
    getNightgateConfig: mockConfig,
    resolveNightgateRuntimeConfig: mockRuntimeConfig,
    getConfiguredNightgateNetwork: () => 'preprod',
    isNightgateNetwork: (value: unknown) => value === 'preprod',
    resolveEffectiveProvingMode: () => 'wasm'
}));

import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach } from 'vitest';
import { recordDustCollapseSample, __resetDustCollapseStatsForTests } from '../../srv/midnight/dust-collapse-stats';
import {
    buildHealth,
    buildLiveness,
    buildMetricsText,
    buildReadiness,
    buildRuntimeInfo,
    buildWorkerStatus
} from '../../srv/monitoring/status';

const db = { run: mockDbRun } as any;

const MIN = 60_000;

/** A node that answered just now with a head that moved just now, unless a field says otherwise. */
function headReading(over: Partial<{ startedAt: number; askedAt: number; height: number; movedAt: number }> = {}) {
    const now = Date.now();
    return { startedAt: now - 30 * MIN, askedAt: now - 1000, height: 1000, movedAt: now - 1000, ...over };
}

/** A synced index at `height` whose last block was stored `agoMs` ago. */
function synced(height: number, agoMs: number) {
    return { syncStatus: 'synced', lastIndexedHeight: String(height), lastIndexedAt: new Date(Date.now() - agoMs).toISOString() };
}

const TOPOLOGY = {
    valid: true,
    instanceId: 'inst-1',
    runtimeMode: 'single-instance',
    replicaCount: 1,
    databaseKind: 'sqlite',
    errors: [] as string[],
    warnings: [] as string[]
};

const WORKER = {
    started: true,
    running: true,
    inFlightRpcs: 0,
    exitCount: 0,
    rotationCount: 0,
    lastExitCode: null,
    lastExitAt: null,
    rpcTimeoutMs: 1_800_000,
    facades: []
};

beforeEach(() => {
    vi.clearAllMocks();
    mockTopology.mockReturnValue({ ...TOPOLOGY });
    mockWorkerStatus.mockReturnValue({ ...WORKER });
    mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: true } });
    mockListContracts.mockReturnValue([]);
    mockGetStatus.mockReturnValue({ initialized: true, mode: 'active' } as any);
    mockPrewarm.mockReturnValue({ running: false, total: 0, warmed: 0, failed: 0, startedAt: null, finishedAt: null });
    mockDbRun.mockResolvedValue(null);
    mockNodeHead.mockReturnValue(headReading());
});

describe('buildHealth', () => {
    it('coerces the CAP 10 string columns and derives lag', async () => {
        mockDbRun.mockResolvedValueOnce({
            chainHeight: '1000',
            lastIndexedHeight: '940',
            lastFinalizedHeight: '900',
            blocksPerSecond: '2.5',
            syncStatus: 'syncing'
        });
        const health = await buildHealth(db);
        expect(health.chainHeight).toBe(1000);
        expect(health.lag).toBe(60);
        expect(health.finalizedLag).toBe(100);
        expect(health.blocksPerSecond).toBe(2.5);
        // 60 blocks behind is degraded, not unhealthy (the wall is 100).
        expect(health.status).toBe('degraded');
    });

    it('never reports a negative lag when the indexer is ahead of a stale chain height', async () => {
        mockDbRun.mockResolvedValueOnce({ chainHeight: '10', lastIndexedHeight: '12' });
        expect((await buildHealth(db)).lag).toBe(0);
    });

    it('is unhealthy while an enabled crawler has stopped, whatever the frozen lag says', async () => {
        mockDbRun.mockResolvedValueOnce({ chainHeight: '1000', lastIndexedHeight: '1000', syncStatus: 'error' });
        expect((await buildHealth(db)).status).toBe('unhealthy');
        mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: false } });
        mockDbRun.mockResolvedValueOnce({ chainHeight: '1000', lastIndexedHeight: '1000', syncStatus: 'stopped' });
        expect((await buildHealth(db)).status).toBe('healthy');
    });

    it('is degraded when an enabled crawler indexed nothing for five minutes', async () => {
        const stale = new Date(Date.now() - 6 * 60 * 1000).toISOString();
        mockDbRun.mockResolvedValueOnce({ chainHeight: '1000', lastIndexedHeight: '1000', syncStatus: 'synced', lastIndexedAt: stale });
        expect((await buildHealth(db)).status).toBe('degraded');
    });

    it('answers `unknown` rather than throwing when there is no sync state row', async () => {
        const health = await buildHealth(db);
        expect(health.status).toBe('unknown');
        expect(health.chainHeight).toBe(0);
    });
});

describe('buildReadiness', () => {
    it('passes crawler and node as not-applicable when the crawler is disabled', async () => {
        mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: false } });
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });
        const readiness = await buildReadiness(db);
        expect(readiness.crawlerEnabled).toBe(false);
        expect(readiness.ready).toBe(true);
        expect(readiness.checks).toMatchObject({ crawler: true, node: true, database: true });
    });

    it('is not ready when the database read fails', async () => {
        mockDbRun.mockRejectedValueOnce(new Error('no such table'));
        const readiness = await buildReadiness(db);
        expect(readiness.ready).toBe(false);
        expect((readiness.checks as any).database).toBe(false);
    });

    it('is not ready when the crawler is enabled but stopped', async () => {
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });
        const readiness = await buildReadiness(db);
        expect(readiness.ready).toBe(false);
    });

    it('does NOT gate on the wallet worker, however dead the worker is', async () => {
        // The whole reason getWorkerStatus is its own function: a busy or
        // crashed worker must not take the process out of rotation.
        mockWorkerStatus.mockReturnValue({ ...WORKER, running: false, exitCount: 7 });
        mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: false } });
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });
        const readiness = await buildReadiness(db);
        expect(readiness.ready).toBe(true);
        expect(Object.keys(readiness.checks as object)).toEqual([
            'database', 'crawler', 'node', 'runtime', 'initialization'
        ]);
    });

    it('is NOT ready when initialisation failed, even with the crawler disabled', async () => {
        // A database without the current schema leaves the server offline, while a plain SELECT on SyncState still works.
        // Without the check for a finished start, traffic would reach a server whose submission side never started.
        mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: false } });
        mockGetStatus.mockReturnValue({
            initialized: false,
            mode: 'offline',
            // The real SchemaNotDeployedError text, path and SQL included.
            lastError:
                'NIGHTGATE schema is not deployed (or out of date): missing table or column for ' +
                "'midnight.WalletSessions (needs columns: label)' in /data/nightgate.db. " +
                'Underlying error: no such column: $W.label in:\nSELECT json_insert(...) FROM midnight_WalletSessions'
        } as any);
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });

        const readiness = await buildReadiness(db);
        expect(readiness.ready).toBe(false);
        expect((readiness.checks as any).initialization).toBe(false);
        expect(readiness.initializationMode).toBe('offline');

        // The reason travels with the answer, but SANITISED: getReadiness is
        // anonymous, and SchemaNotDeployedError carries the absolute database
        // path plus the driver's SQL.
        const warnings = (readiness.runtimeWarnings as string[]).join(' ');
        expect(warnings).toContain('schema is not deployed');
        expect(warnings).toContain('the server log names the steps');
        expect(warnings).not.toContain('/data/nightgate.db');
        expect(warnings).not.toContain('SELECT');
        expect(warnings).not.toContain('label');
    });

    it('is NOT ready while the process has not finished initialising', async () => {
        // The start phase, SKIP_AUTO_INIT, a server without a network and the state after shutdown() all report mode 'idle'.
        // None of them can serve. A finished start without the crawler reports 'idle' as well, so `initialized` decides.
        mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: false } });
        mockGetStatus.mockReturnValue({ initialized: false, mode: 'idle' } as any);
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });

        const readiness = await buildReadiness(db);
        expect(readiness.ready).toBe(false);
        expect((readiness.checks as any).initialization).toBe(false);
        expect((readiness.runtimeWarnings as string[]).join(' ')).toContain('not completed startup');
    });

    it('is NOT ready when initialize() finished but went offline', async () => {
        // A failed crawler start or a failed submission start sets initialized and then reports mode 'offline'.
        // So readiness checks both the flag and the mode.
        mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: false } });
        mockGetStatus.mockReturnValue({
            initialized: true,
            mode: 'offline',
            lastError: 'submission pipeline did not start: worker thread refused to spawn'
        } as any);
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });

        const readiness = await buildReadiness(db);
        expect(readiness.ready).toBe(false);
        expect((readiness.checks as any).initialization).toBe(false);
        expect((readiness.runtimeWarnings as string[]).join(' ')).toContain('submission pipeline');
    });

    it('names the crawler when its start was the only thing that failed, without the error text', async () => {
        mockGetStatus.mockReturnValue({
            initialized: true, mode: 'offline', crawlerOnly: true, lastError: 'connect ECONNREFUSED 127.0.0.1:9944'
        } as any);
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });

        const warnings = ((await buildReadiness(db)).runtimeWarnings as string[]).join(' ');
        expect(warnings).toContain('not initialized: the crawler failed to start');
        expect(warnings).not.toContain('ECONNREFUSED');
    });

    it('reports the phase: catching_up while the crawler syncs, ready once it is synced', async () => {
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'syncing', lastIndexedAt: new Date().toISOString() });
        expect(await buildReadiness(db)).toMatchObject({ ready: true, phase: 'catching_up' });
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'synced', lastIndexedAt: new Date().toISOString() });
        expect(await buildReadiness(db)).toMatchObject({ ready: true, phase: 'ready' });
        mockGetStatus.mockReturnValue({ initialized: false, mode: 'idle' } as any);
        expect(await buildReadiness(db)).toMatchObject({ ready: false, phase: 'starting' });
        mockGetStatus.mockReturnValue({ initialized: true, mode: 'offline', lastError: 'x' } as any);
        expect(await buildReadiness(db)).toMatchObject({ ready: false, phase: 'failed' });
    });

    it('never says ready in the phase while a check fails: degraded', async () => {
        mockDbRun.mockRejectedValueOnce(new Error('Pool resource could not be acquired within 30s'));
        expect(await buildReadiness(db)).toMatchObject({ ready: false, phase: 'degraded' });
        // Synced crawler, but the node went quiet: the node check fails.
        mockNodeHead.mockReturnValue(headReading({ askedAt: Date.now() - 2 * MIN }));
        mockDbRun.mockResolvedValueOnce(synced(1000, 2 * MIN));
        expect(await buildReadiness(db)).toMatchObject({ ready: false, phase: 'degraded' });
    });

    describe('with a crawler connection, the node and the crawler are judged apart', () => {
        const verdict = async () => {
            const readiness = await buildReadiness(db);
            return { ready: readiness.ready, node: readiness.checks?.node, crawler: readiness.checks?.crawler, warnings: readiness.runtimeWarnings };
        };

        it('passes both while the head moves and the index is on it', async () => {
            mockNodeHead.mockReturnValue(headReading());
            mockDbRun.mockResolvedValueOnce(synced(1000, 10_000));
            expect(await verdict()).toEqual({ ready: true, node: true, crawler: true, warnings: [] });
        });

        it('fails the crawler, not the node, when no crawler runs although the stored status says so', async () => {
            mockNodeHead.mockReturnValue(null);
            mockDbRun.mockResolvedValueOnce(synced(1000, 10_000));
            expect(await verdict()).toEqual({ ready: false, node: true, crawler: false, warnings: ['crawler: not running'] });
        });

        it('fails the node, not the crawler, when the node stopped answering', async () => {
            mockNodeHead.mockReturnValue(headReading({ askedAt: Date.now() - 95_000 }));
            mockDbRun.mockResolvedValueOnce(synced(1000, 95_000));
            expect(await verdict()).toEqual({ ready: false, node: false, crawler: true, warnings: ['node: no answer for 95 s'] });
        });

        it('fails the node when it never answered for a minute after the crawler started', async () => {
            mockNodeHead.mockReturnValue({ startedAt: Date.now() - 61_000, askedAt: null, height: null, movedAt: null });
            mockDbRun.mockResolvedValueOnce(synced(1000, 30 * MIN));
            expect(await verdict()).toMatchObject({ node: false, crawler: true });
            mockNodeHead.mockReturnValue({ startedAt: Date.now() - 5_000, askedAt: null, height: null, movedAt: null });
            mockDbRun.mockResolvedValueOnce(synced(1000, 30 * MIN));
            expect(await verdict()).toMatchObject({ ready: true, node: true, crawler: true });
        });

        it('fails the node when its finalized head stands still, with the index on that head', async () => {
            mockNodeHead.mockReturnValue(headReading({ movedAt: Date.now() - 7 * MIN }));
            mockDbRun.mockResolvedValueOnce(synced(1000, 7 * MIN));
            expect(await verdict()).toEqual({ ready: false, node: false, crawler: true, warnings: ['node: finalized head 1000 has not moved for 420 s'] });
        });

        it('fails the node when it is behind the index, even while its head moves', async () => {
            mockNodeHead.mockReturnValue(headReading({ height: 400 }));
            mockDbRun.mockResolvedValueOnce(synced(1000, 20 * MIN));
            expect(await verdict()).toEqual({ ready: false, node: false, crawler: true, warnings: ['node: finalized head 400 is 600 block(s) behind the index'] });
        });

        it('does not call the node behind for a block stored after the node was asked', async () => {
            mockNodeHead.mockReturnValue(headReading({ height: 999, askedAt: Date.now() - 12_000 }));
            mockDbRun.mockResolvedValueOnce(synced(1000, 3_000));
            expect(await verdict()).toMatchObject({ ready: true, node: true, crawler: true });
        });

        it('fails the crawler, not the node, when the node is ahead and nothing was indexed for five minutes', async () => {
            mockNodeHead.mockReturnValue(headReading({ height: 1060, startedAt: Date.now() - 60 * MIN }));
            mockDbRun.mockResolvedValueOnce(synced(1000, 6 * MIN));
            expect(await verdict()).toEqual({
                ready: false, node: true, crawler: false,
                warnings: ['crawler: the node is 60 block(s) ahead and no block was indexed for 360 s']
            });
        });

        it('gives a crawler that just started five minutes before an old index counts against it', async () => {
            mockNodeHead.mockReturnValue(headReading({ height: 5000, startedAt: Date.now() - 20_000 }));
            mockDbRun.mockResolvedValueOnce(synced(1000, 3 * 60 * MIN));
            expect(await verdict()).toMatchObject({ ready: true, node: true, crawler: true });
        });

        it('names both when the crawler stopped and the node is silent', async () => {
            mockNodeHead.mockReturnValue(headReading({ askedAt: Date.now() - 10 * MIN }));
            mockDbRun.mockResolvedValueOnce({ ...synced(1000, 10 * MIN), syncStatus: 'error' });
            expect(await verdict()).toEqual({
                ready: false, node: false, crawler: false,
                warnings: ['node: no answer for 600 s', 'crawler: sync status is error']
            });
        });

        it('does not blame the crawler for an idle index while the node is at fault', async () => {
            mockNodeHead.mockReturnValue(headReading({ height: 1060, movedAt: Date.now() - 9 * MIN }));
            mockDbRun.mockResolvedValueOnce(synced(1000, 9 * MIN));
            expect(await verdict()).toMatchObject({ node: false, crawler: true });
        });
    });

    it('is ready while the sponsor pool warms, even when the database read fails or the crawler is behind', async () => {
        // A warming start saturates the thread; a probe that fails on a slow read would restart it into the same warm-up.
        mockPrewarm.mockReturnValue({ running: true, total: 3, warmed: 1, failed: 0, startedAt: null, finishedAt: null });
        mockDbRun.mockRejectedValueOnce(new Error('Pool resource could not be acquired within 30s'));
        const readiness = await buildReadiness(db);
        expect(readiness).toMatchObject({ ready: true, phase: 'warming' });
        expect(readiness.checks).toMatchObject({ database: false });
        // Runtime and initialization still decide.
        mockGetStatus.mockReturnValue({ initialized: true, mode: 'offline', lastError: 'x' } as any);
        expect(await buildReadiness(db)).toMatchObject({ ready: false, phase: 'failed' });
    });

    it('gives up on a hanging database read after NIGHTGATE_READINESS_DB_TIMEOUT_MS and reports database: false', async () => {
        vi.stubEnv('NIGHTGATE_READINESS_DB_TIMEOUT_MS', '100');
        mockDbRun.mockReturnValueOnce(new Promise(() => undefined));
        const started = Date.now();
        const readiness = await buildReadiness(db);
        expect(Date.now() - started).toBeLessThan(2000);
        expect(readiness.ready).toBe(false);
        expect(readiness.checks).toMatchObject({ database: false });
    });

    it('is ready after a successful crawler-less start, which also reports idle', async () => {
        mockRuntimeConfig.mockReturnValue({ crawlerConfig: { enabled: false } });
        mockGetStatus.mockReturnValue({ initialized: true, mode: 'idle' } as any);
        mockDbRun.mockResolvedValueOnce({ syncStatus: 'stopped' });

        const readiness = await buildReadiness(db);
        expect(readiness.ready).toBe(true);
        expect((readiness.checks as any).initialization).toBe(true);
    });
});

describe('buildMetricsText', () => {
    it('emits parseable Prometheus text with the job gauges', async () => {
        // The job gauges are SQL aggregates, not a row read: this path is
        // scraped on a schedule, and reading every open job would cost memory
        // proportional to the backlog exactly when a backlog exists.
        mockDbRun
            .mockResolvedValueOnce({ chainHeight: '500', lastIndexedHeight: '480', consecutiveErrors: 2 })
            .mockResolvedValueOnce([
                { status: 'pending', count: 1 },
                { status: 'running', count: 1 },
                { status: 'reconciliation_required', count: 1 }
            ])
            .mockResolvedValueOnce({ createdAt: new Date(Date.now() - 120_000).toISOString() });
        const text = await buildMetricsText(db);
        expect(text).toContain('odatano_nightgate_sync_lag 20');
        expect(text).toContain('odatano_nightgate_consecutive_errors 2');
        expect(text).toContain('odatano_nightgate_jobs_queued 1');
        expect(text).toContain('odatano_nightgate_jobs_running 1');
        expect(text).toContain('odatano_nightgate_jobs_reconciliation_required 1');
        expect(text).toMatch(/odatano_nightgate_jobs_oldest_queued_seconds 1\d\d/);
        expect(text.endsWith('\n')).toBe(true);
    });

    it('carries the wallet worker as gauges, so one scrape covers both pipelines', async () => {
        mockWorkerStatus.mockReturnValue({ ...WORKER, running: false, inFlightRpcs: 3, exitCount: 2 });
        const text = await buildMetricsText(db);
        expect(text).toContain('odatano_nightgate_wallet_worker_running 0');
        expect(text).toContain('odatano_nightgate_wallet_worker_inflight_rpcs 3');
        expect(text).toContain('odatano_nightgate_wallet_worker_exits_total 2');
        expect(text).toContain('odatano_nightgate_wallet_worker_rotations_total 0');
    });

    it('carries the event-loop lag of the last window', async () => {
        const text = await buildMetricsText(db);
        expect(text).toMatch(/odatano_nightgate_event_loop_lag_p99_ms \d/);
        expect(text).toMatch(/odatano_nightgate_event_loop_lag_max_ms \d/);
    });

    it('carries the dust snapshot collapse per wallet once the worker reported one', async () => {
        __resetDustCollapseStatsForTests();
        expect(await buildMetricsText(db)).not.toContain('dust_collapse');
        const at = new Date().toISOString();
        recordDustCollapseSample('sess-aaaaaaaaaaaa-rest', { outcome: 'collapsed', ms: 1200, verifyMs: 1100, fullBytes: 20_000_000, bytes: 2_000_000, at });
        recordDustCollapseSample('sess-aaaaaaaaaaaa-rest', { outcome: 'skipped', ms: 3, verifyMs: null, fullBytes: null, bytes: null, at });
        recordDustCollapseSample('sess-aaaaaaaaaaaa-rest', { outcome: 'uncollapsed', ms: 30_000, verifyMs: 30_000, fullBytes: 20_000_000, bytes: 20_000_000, at });
        const text = await buildMetricsText(db);
        expect(text).toContain('odatano_nightgate_dust_collapse_ms{session="sess-aaaaaaaaaaa"} 30000');
        expect(text).toContain('odatano_nightgate_dust_collapse_p99_ms{session="sess-aaaaaaaaaaa"} 30000');
        expect(text).toContain('odatano_nightgate_dust_collapse_runs_total{session="sess-aaaaaaaaaaa",outcome="collapsed"} 1');
        expect(text).toContain('odatano_nightgate_dust_collapse_runs_total{session="sess-aaaaaaaaaaa",outcome="uncollapsed"} 1');
        expect(text).toContain('odatano_nightgate_dust_collapse_runs_total{session="sess-aaaaaaaaaaa",outcome="skipped"} 1');
        __resetDustCollapseStatsForTests();
    });

    it('reports the database connection pool, so a pool that runs dry is visible', async () => {
        const pooled = Object.assign(Object.create(db), { pools: { t0: { size: 20, available: 0, borrowed: 20, pending: 5 } } });
        const text = await buildMetricsText(pooled);
        expect(text).toContain('odatano_nightgate_db_pool_size 20');
        expect(text).toContain('odatano_nightgate_db_pool_available 0');
        expect(text).toContain('odatano_nightgate_db_pool_borrowed 20');
        expect(text).toContain('odatano_nightgate_db_pool_pending 5');
        expect(await buildMetricsText(db)).not.toContain('db_pool_');
    });

    it('still answers when the jobs table is unreadable during a schema rollout', async () => {
        mockDbRun
            .mockResolvedValueOnce({ chainHeight: '10', lastIndexedHeight: '10' })
            .mockRejectedValueOnce(new Error('no such table: midnight_BackgroundJobs'));
        const text = await buildMetricsText(db);
        expect(text).toContain('odatano_nightgate_jobs_queued 0');
        expect(text).toContain('odatano_nightgate_chain_height 10');
    });
});

describe('buildRuntimeInfo', () => {
    it('reports the artifact digest per registered contract', async () => {
        mockListContracts.mockReturnValue(['attestation-vault', 'attestation-vault-32']);
        mockGetRegistration.mockImplementation((name: string) =>
            name.endsWith('-32') ? { slotWidth: 32, privateStateId: 'ps' } : { privateStateId: 'ps' }
        );
        mockGetDigest.mockImplementation((name: string) => `digest-${name}`);
        mockGetCurrentDigest.mockImplementation((name: string) => `digest-${name}`);

        const info = await buildRuntimeInfo(true);
        expect(info.network).toBe('preprod');
        expect(info.provingMode).toBe('wasm');
        expect(info.contracts).toEqual([
            {
                name: 'attestation-vault',
                artifactDigest: 'digest-attestation-vault',
                currentDigest: 'digest-attestation-vault',
                digestStale: false,
                digestError: null,
                package: null,
                version: null,
                slotWidth: 16,
                privateStateId: 'ps'
            },
            {
                name: 'attestation-vault-32',
                artifactDigest: 'digest-attestation-vault-32',
                currentDigest: 'digest-attestation-vault-32',
                digestStale: false,
                digestError: null,
                package: null,
                version: null,
                slotWidth: 32,
                privateStateId: 'ps'
            }
        ]);
    });

    it('flags a digest the process loaded but no longer matches on disk', async () => {
        // The digest cache keeps answering the loaded generation, while resolveContract computes it again and refuses every job.
        // The cached value alone would hide that.
        mockListContracts.mockReturnValue(['attestation-vault']);
        mockGetRegistration.mockReturnValue({ privateStateId: 'ps' });
        mockGetDigest.mockReturnValue('loaded-generation');
        mockGetCurrentDigest.mockReturnValue('recompiled-on-disk');

        const contract = ((await buildRuntimeInfo(true)).contracts as any[])[0];
        expect(contract.artifactDigest).toBe('loaded-generation');
        expect(contract.currentDigest).toBe('recompiled-on-disk');
        expect(contract.digestStale).toBe(true);
    });

    it('reports a contract whose artifact does not load instead of hiding it', async () => {
        // This is the case the function exists for: after a recompile under a
        // running server every write job dies on the generation guard, and
        // without this the cause is invisible from outside.
        mockListContracts.mockReturnValue(['broken']);
        mockGetRegistration.mockReturnValue({ privateStateId: 'ps' });
        mockGetDigest.mockImplementation(() => { throw new Error('Cannot find module ./managed/broken'); });

        const contracts = (await buildRuntimeInfo(true)).contracts as any[];
        expect(contracts[0].artifactDigest).toBeNull();
        expect(contracts[0].digestError).toContain('Cannot find module');
    });

    it('tells a caller who is no admin that something failed, without the text of the error', async () => {
        mockListContracts.mockReturnValue(['broken']);
        mockGetRegistration.mockReturnValue({ privateStateId: 'ps' });
        mockGetDigest.mockImplementation(() => { throw new Error('Cannot find module /srv/contracts/managed/broken'); });
        mockNodeProvider.mockReturnValue({
            rpc: async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:9944'); },
            getRuntimeVersion: async () => ({ specName: 'midnight', implName: 'midnight', specVersion: 1000300, implVersion: 0, transactionVersion: 3 })
        });

        const info = await buildRuntimeInfo(false);
        mockNodeProvider.mockReturnValue(null);
        expect((info.contracts as any[])[0]).toMatchObject({ artifactDigest: null, digestError: 'the contract files could not be read' });
        expect([...(info.node?.errors ?? [])].sort()).toEqual(['midnight_ledgerVersion', 'system_health', 'system_version']);
    });

    it('reports the version of package.json', async () => {
        mockListContracts.mockReturnValue([]);
        expect((await buildRuntimeInfo(true)).version).toBe(JSON.parse(readFileSync('package.json', 'utf8')).version);
    });

    it('reports node null while no crawler runs', async () => {
        mockListContracts.mockReturnValue([]);
        mockNodeProvider.mockReturnValue(null);
        expect((await buildRuntimeInfo(true)).node).toBeNull();
    });

    it('reports the crawler node', async () => {
        mockListContracts.mockReturnValue([]);
        mockNodeProvider.mockReturnValue({
            rpc: async (method: string) => ({ system_version: '1.0.400', midnight_ledgerVersion: '8.1.2', system_health: { peers: 3, isSyncing: false } } as Record<string, unknown>)[method],
            getRuntimeVersion: async () => ({ specName: 'midnight', implName: 'midnight', specVersion: 1000300, implVersion: 0, transactionVersion: 3 })
        });
        expect((await buildRuntimeInfo(true)).node).toEqual({
            version: '1.0.400', specName: 'midnight', specVersion: 1000300, transactionVersion: 3,
            ledgerVersion: '8.1.2', peers: 3, isSyncing: false, errors: []
        });
    });
});

describe('buildWorkerStatus', () => {
    const withFacade = {
        ...WORKER,
        running: false,
        exitCount: 3,
        lastExitCode: 137,
        lastExitAt: '2026-08-23T10:00:00.000Z',
        facades: [{ sessionId: 'acct-1', label: 'prewarm', caughtUp: false, updatedAt: 'now' }]
    };

    it('passes the worker client state through, exit history included', () => {
        mockWorkerStatus.mockReturnValue(withFacade);
        const status = buildWorkerStatus();
        expect(status).toMatchObject({ running: false, exitCount: 3, lastExitCode: 137 });
        expect(status.facades[0].label).toBe('prewarm');
    });

    it('names a wallet by its key, which is no session id', () => {
        mockWorkerStatus.mockReturnValue(withFacade);
        const status = buildWorkerStatus();
        expect(status.facadeCount).toBe(1);
        expect(status.facades).toEqual([{ walletKey: 'acct-1', label: 'prewarm', caughtUp: false, updatedAt: 'now' }]);
    });

    it('carries the pool as configured and one entry per worker with the keys of its wallets', () => {
        mockWorkerStatus.mockReturnValue({
            ...withFacade,
            pool: { walletWorkers: 2, sponsorWorkers: 'dedicated' },
            workers: [{ id: 'wallet-0', running: true, inFlightRpcs: 1, facades: ['acct-1', 'acct-2'] }, { id: 'sponsor-0', running: false, inFlightRpcs: 0, facades: [] }]
        });
        const status = buildWorkerStatus();
        expect(status.pool).toEqual({ walletWorkers: 2, sponsorWorkers: 'dedicated' });
        expect(status.workers).toEqual([
            { id: 'wallet-0', running: true, inFlightRpcs: 1, facadeCount: 2, walletKeys: ['acct-1', 'acct-2'] },
            { id: 'sponsor-0', running: false, inFlightRpcs: 0, facadeCount: 0, walletKeys: [] }
        ]);
    });

    it('counts a resident facade that never reported progress', () => {
        // The worker pushes a progress snapshot only while a sync wait runs. A facade restored at the tip has none,
        // so counting snapshots would report no facades for a warm sponsor pool.
        mockWorkerStatus.mockReturnValue({ ...WORKER, facades: [] });
        mockListFacades.mockReturnValue(['acct-restored']);
        try {
            const status = buildWorkerStatus();
            expect(status.facadeCount).toBe(1);
            expect(status.facades[0]).toMatchObject({ walletKey: 'acct-restored', caughtUp: null });
        } finally {
            mockListFacades.mockReturnValue([]);
        }
    });

    it('merges progress detail into the resident entry rather than duplicating it', () => {
        mockWorkerStatus.mockReturnValue(withFacade);
        mockListFacades.mockReturnValue(['acct-1']);
        try {
            const status = buildWorkerStatus();
            expect(status.facadeCount).toBe(1);
            expect(status.facades[0].label).toBe('prewarm');
        } finally {
            mockListFacades.mockReturnValue([]);
        }
    });
});

describe('buildLiveness', () => {
    it('answers without touching the database at all', () => {
        const liveness = buildLiveness();
        expect(liveness.status).toBe('alive');
        expect(typeof liveness.uptime).toBe('number');
        expect(mockDbRun).not.toHaveBeenCalled();
    });
});
