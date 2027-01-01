/** srv/nightgate-indexer-service.ts on the booted server and the in-memory CAP database. The tests call the live service
 *  with srv.send() and check its answer and the rows. The crawler functions are stubbed, so no node is reached. */

// The booted server loads the compiled srv/*.js outside vitest's module graph, so vi.mock does not reach it.
// The stubs go on the exports of the same module instance, which the service reads at call time.
const crawlerNative: typeof import('../../srv/crawler') = require('../../srv/crawler');
const mockStartCrawler = vi.fn();
const mockStopCrawler = vi.fn();
const mockIsCrawlerRunning = vi.fn();
vi.spyOn(crawlerNative, 'startCrawler').mockImplementation(mockStartCrawler);
vi.spyOn(crawlerNative, 'stopCrawler').mockImplementation(mockStopCrawler);
vi.spyOn(crawlerNative, 'isCrawlerRunning').mockImplementation(mockIsCrawlerRunning);

import cds from '@sap/cds';
import assert from 'node:assert/strict';
import { SyncState, SyncState_, ReorgLog, Blocks, Transactions, UnshieldedUtxos, NightBalances } from '#cds-models/midnight';
import * as Indexer from '#cds-models/NightgateIndexerService';
import * as Admin from '#cds-models/NightgateAdminService';
import { modelDefinitions, type ModelField, type ModelOperation } from '../../srv/utils/model-parts';
import { clearChainTables, readSyncState, seedBlock, seedTransaction, setSyncState } from '../fixtures/chain-rows';

// Same reason: the booted service reads buildReadiness off this module object.
const statusNative: typeof import('../../srv/monitoring/status') = require('../../srv/monitoring/status');
const runtimeState: typeof import('../../srv/utils/runtime-state') = require('../../srv/utils/runtime-state');
const nodeHeadNative: typeof import('../../srv/crawler/node-head-watch') = require('../../srv/crawler/node-head-watch');

// Boot the in-memory CAP server. Not assigned to a `test` const on purpose
// (would shadow Vitest's global test()).
const cap = cds.test(__dirname + '/../..');

let db: cds.DatabaseService;
let srv: cds.Service;

beforeAll(async () => {
    await cds.connect.to('db');
    db = cds.db;
    srv = await cds.connect.to('NightgateIndexerService');
});

beforeEach(async () => {
    // Readiness needs a finished start, and SKIP_AUTO_INIT skips initialize(). The state is published
    // into the module the booted service reads, since vi.mock does not reach it.
    runtimeState.publishRuntimeState({ initialized: true, mode: 'idle' });

    mockStartCrawler.mockReset();
    mockStopCrawler.mockReset();
    mockIsCrawlerRunning.mockReset();
    mockIsCrawlerRunning.mockReturnValue(false);

    // Reset DB state used by these tests.
    await clearChainTables(db);
    // SyncState is created by the service init(); reset it to a clean SINGLETON.
    await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, chainHeight: 0, consecutiveErrors: 0 });
});

describe('SyncState initialization', () => {
    // Read before the first beforeEach writes the row again.
    let atBoot: SyncState | null = null;
    beforeAll(async () => { atBoot = await readSyncState(db); });

    it('the boot created the SINGLETON row', () => {
        expect(atBoot).toMatchObject({ ID: 'SINGLETON', syncStatus: 'stopped', consecutiveErrors: 0 });
    });

    it('ensureSyncStateSingleton creates the row again in an empty table', async () => {
        await db.run(cds.ql.DELETE.from(SyncState_));
        const { ensureSyncStateSingleton } = await import('../../srv/utils/sync-state.js');
        await ensureSyncStateSingleton(db);

        const row = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
        expect(row).toMatchObject({ ID: 'SINGLETON', syncStatus: 'stopped', consecutiveErrors: 0 });
    });
});

describe('getSyncStatus', () => {
    it('returns the persisted sync state', async () => {
        await setSyncState(db, {
            syncStatus: 'synced',
            lastIndexedHeight: 42,
            chainHeight: 50,
            consecutiveErrors: 0
        });

        const result = await srv.send('getSyncStatus');
        expect(result).toEqual(expect.objectContaining({ syncStatus: 'synced' }));
        // CAP returns an Integer64 as a string.
        expect(Number(result.lastIndexedHeight)).toBe(42);
        expect(Number(result.chainHeight)).toBe(50);
    });

    it('the node URL shows in the admin service only, the unused markers of the background passes in no service', async () => {
        await setSyncState(db, {
            syncStatus: 'synced', lastIndexedHeight: 42, chainHeight: 50, consecutiveErrors: 0, nodeUrl: 'wss://node.example',
            identifiersBackfilledAt: '2026-11-01T00:00:00.000Z', authorBackfillHeight: 40, authorsBackfilledAt: '2026-11-02T00:00:00.000Z', reindexTargetHeight: 7
        });
        const markers = ['identifiersBackfilledAt', 'authorBackfillHeight', 'authorsBackfilledAt'];

        const answered = await srv.send<NonNullable<Awaited<typeof Indexer.getSyncStatus.__returns>>>('getSyncStatus');
        const [listed] = await srv.run(cds.ql.SELECT.from(Indexer.SyncState_));
        for (const shown of [answered, listed]) {
            for (const hidden of ['nodeUrl', ...markers]) expect(shown, hidden).not.toHaveProperty(hidden);
            expect(Number(shown.reindexTargetHeight)).toBe(7);
        }

        const admin = await cds.connect.to('NightgateAdminService');
        const ops = new cds.User({ id: 'ops', roles: ['admin'], attr: {} });
        const [full] = await cds.tx({ user: ops }, () => admin.run(cds.ql.SELECT.from(Admin.SyncState_)));
        expect(full.nodeUrl).toBe('wss://node.example');
        for (const marker of markers) expect(full, marker).not.toHaveProperty(marker);
    });

    it('the text of the last error shows in the admin service only, its time and count in every answer', async () => {
        await setSyncState(db, {
            syncStatus: 'error', lastError: 'connect ECONNREFUSED 10.0.0.5:9944', lastErrorAt: '2026-12-01T00:00:00.000Z', consecutiveErrors: 3
        });
        const answered = await srv.send<NonNullable<Awaited<typeof Indexer.getSyncStatus.__returns>>>('getSyncStatus');
        const [listed] = await srv.run(cds.ql.SELECT.from(Indexer.SyncState_));
        for (const shown of [answered, listed]) {
            expect(shown).not.toHaveProperty('lastError');
            expect(shown).toMatchObject({ syncStatus: 'error', consecutiveErrors: 3 });
            expect(shown.lastErrorAt).toBeTruthy();
        }

        const admin = await cds.connect.to('NightgateAdminService');
        const ops = new cds.User({ id: 'ops', roles: ['admin'], attr: {} });
        const [full] = await cds.tx({ user: ops }, () => admin.run(cds.ql.SELECT.from(Admin.SyncState_)));
        expect(full.lastError).toBe('connect ECONNREFUSED 10.0.0.5:9944');
    });

    it('returns stopped defaults when SyncState is absent', async () => {
        await db.run(cds.ql.DELETE.from(SyncState_));

        const result = await srv.send('getSyncStatus');
        expect(result).toEqual(expect.objectContaining({
            ID: 'SINGLETON',
            syncStatus: 'stopped',
            lastIndexedHeight: '0',
            chainHeight: '0',
            consecutiveErrors: 0
        }));
    });
});

describe('getHealth', () => {
    beforeEach(() => { vi.stubEnv('NIGHTGATE_CRAWLER_ENABLED', 'false'); });

    it('returns unknown defaults when SyncState is absent', async () => {
        await db.run(cds.ql.DELETE.from(SyncState_));

        const result = await srv.send('getHealth');
        expect(result).toEqual(expect.objectContaining({
            status: 'unknown',
            chainHeight: '0',
            indexedHeight: '0',
            finalizedHeight: '0',
            lag: '0',
            finalizedLag: '0',
            blocksPerSecond: '0.00',
            syncStatus: 'stopped',
            runtimeMode: 'single-instance',
            replicaCount: 1,
            topologyValid: true
        }));
    });

    it('reports healthy status and clamps negative lag to zero', async () => {
        await setSyncState(db, {
            chainHeight: 8,
            lastIndexedHeight: 12,
            lastFinalizedHeight: 10,
            blocksPerSecond: 0
            // syncStatus left at default 'stopped'
        });

        const result = await srv.send('getHealth');
        expect(result).toEqual(expect.objectContaining({
            status: 'healthy',
            lag: '0',
            finalizedLag: '0',
            syncStatus: 'stopped'
        }));
    });

    it('reports degraded status when lag exceeds 10 blocks', async () => {
        await setSyncState(db, {
            chainHeight: 25,
            lastIndexedHeight: 12,
            lastFinalizedHeight: 20,
            blocksPerSecond: 1.5,
            syncStatus: 'syncing'
        });

        const result = await srv.send('getHealth');
        expect(result).toEqual(expect.objectContaining({
            status: 'degraded',
            lag: '13',
            finalizedLag: '5',
            blocksPerSecond: '1.50'
        }));
    });

    it('answers Int64 and Decimal as text over HTTP, the same as the SyncState entity', async () => {
        await setSyncState(db, { chainHeight: 25, lastIndexedHeight: 12, lastFinalizedHeight: 20, blocksPerSecond: 1.5 });

        const health = (await cap.GET('/odata/v4/midnight-indexer/getHealth()')).data;
        const row = (await cap.GET('/odata/v4/midnight-indexer/SyncState?$select=chainHeight,blocksPerSecond')).data.value[0];
        expect({ chainHeight: health.chainHeight, blocksPerSecond: health.blocksPerSecond }).toEqual({ chainHeight: '25', blocksPerSecond: '1.50' });
        expect({ chainHeight: row.chainHeight, blocksPerSecond: row.blocksPerSecond }).toEqual({ chainHeight: '25', blocksPerSecond: '1.50' });
    });

    it('reports unhealthy status when lag exceeds 100 blocks', async () => {
        await setSyncState(db, {
            chainHeight: 250,
            lastIndexedHeight: 100,
            lastFinalizedHeight: 150,
            blocksPerSecond: 0,
            syncStatus: 'error'
        });

        const result = await srv.send('getHealth');
        expect(result).toEqual(expect.objectContaining({
            status: 'unhealthy',
            lag: '150',
            finalizedLag: '100',
            syncStatus: 'error'
        }));
    });
});

describe('getReorgHistory', () => {
    async function seedReorgs(...entries: Array<{ detectedAt: string; forkHeight: number; oldTipHash: string; newTipHash: string }>): Promise<void> {
        await db.run(cds.ql.INSERT.into(ReorgLog).entries(entries.map(e => ({
            ID: cds.utils.uuid(),
            ...e
        }))));
    }

    it('returns reorg history ordered by newest first and honors a custom limit', async () => {
        const older = new Date(Date.now() - 60_000).toISOString();
        const newer = new Date().toISOString();
        await seedReorgs(
            { detectedAt: older, forkHeight: 5, oldTipHash: '0xold1', newTipHash: '0xnew1' },
            { detectedAt: newer, forkHeight: 9, oldTipHash: '0xold2', newTipHash: '0xnew2' }
        );

        const result = await srv.send({ event: 'getReorgHistory', data: { limit: 25 } });
        expect(Array.isArray(result)).toBe(true);
        expect(result.length).toBe(2);
        // Newest first. CAP returns an Integer64 as a string.
        expect(Number(result[0].forkHeight)).toBe(9);
        expect(Number(result[1].forkHeight)).toBe(5);
    });

    it('caps the number of returned rows to the requested limit', async () => {
        const base = Date.now();
        await seedReorgs(
            ...Array.from({ length: 5 }, (_, i) => ({
                detectedAt: new Date(base - i * 1000).toISOString(),
                forkHeight: i,
                oldTipHash: `0xold${i}`,
                newTipHash: `0xnew${i}`
            }))
        );

        const result = await srv.send({ event: 'getReorgHistory', data: { limit: 2 } });
        expect(result.length).toBe(2);
    });

    it('uses the default reorg history limit when no limit is provided', async () => {
        // Seed more than the default (10) to prove the default cap applies.
        const base = Date.now();
        await seedReorgs(
            ...Array.from({ length: 12 }, (_, i) => ({
                detectedAt: new Date(base - i * 1000).toISOString(),
                forkHeight: i,
                oldTipHash: `0xold${i}`,
                newTipHash: `0xnew${i}`
            }))
        );

        const result = await srv.send({ event: 'getReorgHistory', data: {} });
        expect(result.length).toBe(10);
    });

    it('returns an empty array when there is no reorg history', async () => {
        const result = await srv.send({ event: 'getReorgHistory', data: {} });
        expect(result).toEqual([]);
    });
});

describe('getLiveness', () => {
    it('returns liveness with an ISO timestamp and non-negative uptime', async () => {
        const result = await srv.send('getLiveness');
        expect(result.status).toBe('alive');
        expect(new Date(result.timestamp).toISOString()).toBe(result.timestamp);
        expect(result.uptime).toBeGreaterThanOrEqual(0);
    });
});

describe('getReadiness', () => {
    // The crawler-behavior expectations below describe an ENABLED crawler; a
    // deliberately disabled one passes its checks as not-applicable.
    // No crawler runs in this process. A test that needs the node's head says what it is.
    const nodeHead = vi.spyOn(nodeHeadNative, 'readNodeHead');
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_CRAWLER_ENABLED', 'true');
        nodeHead.mockReturnValue(null);
    });

    it('reports ready with crawler/node checks passing as not-applicable when the crawler is disabled', async () => {
        vi.stubEnv('NIGHTGATE_CRAWLER_ENABLED', 'false');
        await db.run(cds.ql.DELETE.from(SyncState_));

        const result = await srv.send('getReadiness');
        expect(result).toEqual(expect.objectContaining({
            ready: true,
            crawlerEnabled: false,
            checks: {
                database: true,
                crawler: true,
                node: true,
                runtime: true,
                initialization: true
            }
        }));
    });

    it('returns false when SyncState is missing after the database check', async () => {
        await db.run(cds.ql.DELETE.from(SyncState_));

        const result = await srv.send('getReadiness');
        expect(result).toEqual(expect.objectContaining({
            ready: false,
            checks: {
                database: true,
                crawler: false,
                node: false,
                runtime: true,
                initialization: true
            }
        }));
    });

    it('reports database:false and not ready when the readiness DB read throws', async () => {
        // The service reads through the same memoized connection, so the database check of buildReadiness fails.
        const runSpy = vi.spyOn(db, 'run').mockImplementation(() => Promise.reject(new Error('db down')));
        try {
            const result = await srv.send('getReadiness');
            expect(result).toEqual(expect.objectContaining({
                ready: false,
                checks: {
                    database: false,
                    crawler: false,
                    node: false,
                    runtime: true,
                    initialization: true
                }
            }));
        } finally {
            runSpy.mockRestore();
        }
    });

    it('returns ready when crawler is active and node activity is fresh', async () => {
        await setSyncState(db, {
            syncStatus: 'synced',
            lastIndexedAt: new Date().toISOString()
        });
        nodeHead.mockReturnValue({ startedAt: Date.now() - 600_000, askedAt: Date.now(), height: 0, movedAt: Date.now() });

        const result = await srv.send('getReadiness');
        expect(result).toEqual(expect.objectContaining({
            ready: true,
            checks: {
                database: true,
                crawler: true,
                node: true,
                runtime: true,
                initialization: true
            }
        }));
    });

    it('reports a node whose head stands still separately from crawler readiness', async () => {
        await setSyncState(db, {
            syncStatus: 'syncing',
            lastIndexedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString()
        });
        nodeHead.mockReturnValue({ startedAt: Date.now() - 3_600_000, askedAt: Date.now(), height: 0, movedAt: Date.now() - 600_000 });

        const result = await srv.send('getReadiness');
        expect(result).toEqual(expect.objectContaining({
            ready: false,
            checks: {
                database: true,
                crawler: true,
                node: false,
                runtime: true,
                initialization: true
            },
            runtimeWarnings: ['node: finalized head 0 has not moved for 600 s']
        }));
    });

    it('fails the crawler check when no crawler runs behind a stored status of syncing', async () => {
        await setSyncState(db, { syncStatus: 'syncing', lastIndexedAt: new Date().toISOString() });

        const result = await srv.send('getReadiness');
        expect(result.checks).toMatchObject({ crawler: false, node: true });
        expect(result.runtimeWarnings).toEqual(['crawler: not running']);
    });

    it('keeps crawler false when syncStatus is stopped', async () => {
        await setSyncState(db, {
            syncStatus: 'stopped',
            lastIndexedAt: new Date().toISOString()
        });

        const result = await srv.send('getReadiness');
        expect(result).toEqual(expect.objectContaining({
            ready: false,
            checks: {
                database: true,
                crawler: false,
                node: true,
                runtime: true,
                initialization: true
            }
        }));
    });

    it('answers getReadiness() with 503 while a check fails and 200 once they pass', async () => {
        const probe = () => cap.axios.get('/odata/v4/midnight-indexer/getReadiness()', { validateStatus: () => true });

        const checks = { database: true, crawler: true, node: true, runtime: true, initialization: true };
        const answer = (over: Partial<Awaited<ReturnType<typeof statusNative.buildReadiness>>>) => ({
            ready: true, phase: 'ready' as const, crawlerEnabled: false, checks, initializationMode: 'idle', instanceId: 'test-instance',
            runtimeMode: 'single-instance', replicaCount: 1, databaseKind: 'sqlite', runtimeWarnings: [], ...over
        });
        const spy = vi.spyOn(statusNative, 'buildReadiness');
        try {
            spy.mockResolvedValue(answer({ ready: false, phase: 'degraded', crawlerEnabled: true, checks: { ...checks, crawler: false } }));
            const notReady = await probe();
            expect(notReady.status).toBe(503);
            expect(notReady.data.ready).toBe(false);

            spy.mockResolvedValue(answer({}));
            const ready = await probe();
            expect(ready.status).toBe(200);
            expect(ready.data.ready).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('getMetrics', () => {
    it('renders Prometheus metrics for sync state and error status', async () => {
        await setSyncState(db, {
            chainHeight: 120,
            lastIndexedHeight: 100,
            blocksPerSecond: 3.5,
            consecutiveErrors: 2,
            syncStatus: 'error'
        });

        const result: string = await srv.send('getMetrics');
        expect(result).toContain('odatano_nightgate_chain_height 120');
        expect(result).toContain('odatano_nightgate_indexed_height 100');
        expect(result).toContain('odatano_nightgate_sync_lag 20');
        expect(result).toContain('odatano_nightgate_blocks_per_second 3.5');
        expect(result).toContain('odatano_nightgate_consecutive_errors 2');
        expect(result).toContain('odatano_nightgate_sync_status 3');
        expect(result.endsWith('\n')).toBe(true);
    });

    it('falls back to zero values when sync state is absent or unknown', async () => {
        await db.run(cds.ql.DELETE.from(SyncState_));

        const result: string = await srv.send('getMetrics');
        expect(result).toContain('odatano_nightgate_chain_height 0');
        expect(result).toContain('odatano_nightgate_indexed_height 0');
        expect(result).toContain('odatano_nightgate_sync_lag 0');
        expect(result).toContain('odatano_nightgate_sync_status 0');
    });

    it('maps unknown sync statuses to zero', async () => {
        await setSyncState(db, {
            chainHeight: 5,
            lastIndexedHeight: 7,
            blocksPerSecond: 0,
            consecutiveErrors: 0,
            syncStatus: 'mystery' as SyncState['syncStatus']
        });

        const result: string = await srv.send('getMetrics');
        expect(result).toContain('odatano_nightgate_sync_lag -2');
        expect(result).toContain('odatano_nightgate_sync_status 0');
    });
});

describe('pauseCrawler', () => {
    it('returns no-op status when crawler is already paused', async () => {
        mockIsCrawlerRunning.mockReturnValue(false);

        const result = await srv.send('pauseCrawler');
        expect(result).toEqual({
            status: 'ok',
            running: false,
            message: 'Crawler is already paused'
        });
        expect(mockStopCrawler).not.toHaveBeenCalled();
    });

    it('answers 409 while a crawler start is under way, so the start cannot outlive the pause', async () => {
        mockIsCrawlerRunning.mockReturnValue(false);
        let finishStart: () => void = () => undefined;
        mockStartCrawler.mockImplementationOnce(() => new Promise<void>((resolve) => { finishStart = resolve; }));
        const resuming = srv.send('resumeCrawler');
        await vi.waitFor(() => expect(mockStartCrawler).toHaveBeenCalled());
        try {
            await expect(srv.send('pauseCrawler')).rejects.toMatchObject({ status: 409, message: 'the crawler is starting, call again once it runs' });
            expect(mockStopCrawler).not.toHaveBeenCalled();
        } finally {
            finishStart();
            await resuming;
        }
    });

    it('stops the crawler and marks sync state as stopped', async () => {
        await setSyncState(db, { syncStatus: 'syncing', lastIndexedHeight: 5, chainHeight: 5 });
        mockIsCrawlerRunning.mockReturnValue(true);
        mockStopCrawler.mockResolvedValueOnce(undefined);

        const result = await srv.send('pauseCrawler');
        expect(result).toEqual({
            status: 'ok',
            running: false,
            message: 'Crawler paused'
        });
        expect(mockStopCrawler).toHaveBeenCalledTimes(1);

        // Behavioral: the SINGLETON row was actually flipped to 'stopped'.
        const row = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
        expect(row?.syncStatus).toBe('stopped');
    });
});

describe('resumeCrawler', () => {
    it('starts crawler with configured runtime values', async () => {
        mockIsCrawlerRunning.mockReturnValue(false);
        mockStartCrawler.mockResolvedValueOnce(undefined);

        const result = await srv.send('resumeCrawler');
        expect(result).toEqual({
            status: 'ok',
            running: true,
            message: 'Crawler resumed'
        });
        // Crawler stays mocked: assert it was invoked with a resolved runtime config.
        expect(mockStartCrawler).toHaveBeenCalledWith(expect.objectContaining({
            enabled: true,
            nodeUrl: expect.any(String)
        }));
    });

    it('reports already-running without starting the crawler again', async () => {
        mockIsCrawlerRunning.mockReturnValue(true);

        const result = await srv.send('resumeCrawler');
        expect(result).toEqual({
            status: 'ok',
            running: true,
            message: 'Crawler already running'
        });
        expect(mockStartCrawler).not.toHaveBeenCalled();
    });

    it('rejects when startup fails', async () => {
        mockIsCrawlerRunning.mockReturnValue(false);
        mockStartCrawler.mockRejectedValueOnce(new Error('node offline'));

        await expect(srv.send('resumeCrawler')).rejects.toMatchObject({
            message: expect.stringContaining('Failed to resume crawler: node offline')
        });
    });
});

describe('reindexFromHeight', () => {
    it('rejects invalid heights, a missing one included, before anything is rolled back', async () => {
        for (const data of [{ height: -1 }, { height: null }, {}]) {
            await expect(srv.send({ event: 'reindexFromHeight', data })).rejects.toMatchObject({
                message: expect.stringContaining('height must be a non-negative integer')
            });
        }
    });

    it('reports effective start height when no rollback is required', async () => {
        // Seed a block below the requested height so the fork-block lookup finds it.
        await seedBlock(db, 9, { hash: '0x9' });
        mockIsCrawlerRunning.mockReturnValue(false);

        const result = await srv.send({ event: 'reindexFromHeight', data: { height: 10 } });
        expect(result).toEqual({
            status: 'ok',
            message: 'Reindex prepared',
            requestedHeight: '10',
            effectiveStartHeight: '10',
            blocksRolledBack: 0,
            transactionsRolledBack: 0,
            crawlerResumed: false
        });
        expect(mockStopCrawler).not.toHaveBeenCalled();
    });

    it('rolls back blocks at or above the requested height and updates SyncState', async () => {
        // Behavioral coverage of the rollback path: seed blocks 8,9,10,11 and a tx
        // on block 10, then reindex from height 10.
        const blockIds: Record<number, string> = {};
        for (const h of [8, 9, 10, 11]) blockIds[h] = await seedBlock(db, h, { hash: `0x${h}` });
        await seedTransaction(db, blockIds[10], { extrinsicHash: '0xtx10' });

        await setSyncState(db, { syncStatus: 'syncing', lastIndexedHeight: 11, chainHeight: 11 });
        mockIsCrawlerRunning.mockReturnValue(false);

        const result = await srv.send({ event: 'reindexFromHeight', data: { height: 10 } });
        expect(result).toMatchObject({
            status: 'ok',
            requestedHeight: '10',
            effectiveStartHeight: '10', // fork block height 9 + 1
            blocksRolledBack: 2,      // heights 10 and 11
            transactionsRolledBack: 1,
            crawlerResumed: false
        });

        // Behavioral: blocks 10/11 and their tx are gone; 8/9 remain.
        const remaining = await db.run(cds.ql.SELECT.from(Blocks).columns('height'));
        const heights = remaining.map(b => Number(b.height)).sort((a, b) => a - b);
        expect(heights).toEqual([8, 9]);

        const txs = await db.run(cds.ql.SELECT.from(Transactions));
        expect(txs.length).toBe(0);

        // SyncState reset to the fork block.
        const sync = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
        expect(Number(sync?.lastIndexedHeight)).toBe(9);
        expect(sync?.syncStatus).toBe('stopped');
    });

    it('stops and resumes the crawler when it was running during reindex', async () => {
        await seedBlock(db, 9, { hash: '0x9' });
        mockIsCrawlerRunning.mockReturnValue(true);
        mockStopCrawler.mockResolvedValueOnce(undefined);
        mockStartCrawler.mockResolvedValueOnce(undefined);

        const result = await srv.send({ event: 'reindexFromHeight', data: { height: 10 } });
        expect(result).toMatchObject({
            status: 'ok',
            crawlerResumed: true
        });
        expect(mockStopCrawler).toHaveBeenCalledTimes(1);
        expect(mockStartCrawler).toHaveBeenCalledTimes(1);
    });

    it('repairs NightBalances during the rollback (no double-count on re-index)', async () => {
        await db.run(cds.ql.DELETE.from(UnshieldedUtxos));
        await db.run(cds.ql.DELETE.from(NightBalances));

        // Block 9 (survives) and 10 (rolled back), each with a transfer to addr_b.
        const blockIds: Record<number, string> = {};
        for (const h of [9, 10]) blockIds[h] = await seedBlock(db, h, { hash: `0x${h}` });
        const txIds: Record<number, string> = {};
        for (const [h, fields] of [
            [9, { receiverAddress: 'addr_b', nightAmount: '50' }],
            [10, { senderAddress: 'addr_a', receiverAddress: 'addr_b', nightAmount: '100' }]
        ] as const) {
            const id = await seedTransaction(db, blockIds[h], { extrinsicHash: `0xtx${h}`, ...fields });
            txIds[h] = id;
            await db.run(cds.ql.INSERT.into(UnshieldedUtxos).entries({
                ID: cds.utils.uuid(),
                blockHeight: h,
                indexInBlock: 0,
                owner: 'addr_b',
                tokenType: '0'.repeat(64),
                value: fields.nightAmount,
                intentHash: `0xintent${h}`,
                outputIndex: 0,
                initialNonce: `0xn${h}`,
                createdAtTransaction_ID: id
            }));
        }
        // Balances exactly as the delta-based ingest left them.
        await db.run(cds.ql.INSERT.into(NightBalances).entries([
            {
                address: 'addr_b', balance: '150', utxoCount: 2,
                txSentCount: 0, txReceivedCount: 2, totalSent: '0', totalReceived: '150',
                firstSeenHeight: 9, lastActivityHeight: 10
            },
            {
                address: 'addr_a', balance: '0', utxoCount: 0,
                txSentCount: 1, txReceivedCount: 0, totalSent: '100', totalReceived: '0',
                firstSeenHeight: 10, lastActivityHeight: 10
            }
        ]));
        mockIsCrawlerRunning.mockReturnValue(false);

        await srv.send({ event: 'reindexFromHeight', data: { height: 10 } });

        // addr_b restored to its pre-block-10 state.
        const b = await db.run(cds.ql.SELECT.one.from(NightBalances).where({ address: 'addr_b' }));
        assert(b);
        expect(Number(b.balance)).toBe(50);
        expect(b.utxoCount).toBe(1);
        expect(b.txReceivedCount).toBe(1);
        expect(Number(b.totalReceived)).toBe(50);
        // addr_a had no surviving activity → projection row deleted.
        const a = await db.run(cds.ql.SELECT.one.from(NightBalances).where({ address: 'addr_a' }));
        expect(a).toBeFalsy();

        await db.run(cds.ql.DELETE.from(UnshieldedUtxos));
        await db.run(cds.ql.DELETE.from(NightBalances));
    });
});

// The operational actions that change state require admin in the model. The test profile signs in as a privileged user,
// so the annotation itself is checked here.
/** The definition of an operation of the service in the booted model. */
function actionDef(name: string): ModelOperation {
    const model = cds.model;
    assert(model, 'the server is booted');
    const def = modelDefinitions(model)[`NightgateIndexerService.${name}`];
    assert(def, `NightgateIndexerService has no operation ${name}`);
    return def;
}

describe('authorization', () => {
    it.each(['pauseCrawler', 'resumeCrawler', 'reindexFromHeight'])(
        'requires the admin role on %s',
        (action) => {
            const def = actionDef(action);
            expect(def).toBeTruthy();
            expect(def['@requires']).toBe('admin');
        }
    );

    // CAP checks the service before the operation, so an unannotated probe would need the service's authenticated user
    // in production. The service allows 'any', and every element says what it needs.
    it('leaves the health probes open and keeps the metrics for the operator', () => {
        expect(cds.model?.definitions['NightgateIndexerService']?.['@requires']).toBe('any');
        for (const fn of ['getLiveness', 'getReadiness', 'getSyncStatus', 'getHealth']) {
            const def = actionDef(fn);
            expect(def).toBeTruthy();
            expect(def['@requires']).toBe('any');
        }
        expect(actionDef('getMetrics')['@requires']).toBe('admin');
        expect(actionDef('getWorkerStatus')['@requires']).toBe('admin');
    });
});

describe('getWorkerStatus', () => {
    it('answers exactly the fields the model declares', async () => {
        const declared = (elements: Record<string, ModelField>): Record<string, unknown> => Object.fromEntries(Object.entries(elements)
            .map(([name, e]) => [name, e.elements ? declared(e.elements) : e.items?.elements ? declared(e.items.elements) : true]));
        const answer = await srv.send<NonNullable<Awaited<typeof Indexer.getWorkerStatus.__returns>>>('getWorkerStatus');
        const returned = actionDef('getWorkerStatus').returns?.elements;
        assert(returned, 'getWorkerStatus declares a structure as its answer');
        const model = declared(returned);
        expect(Object.keys(answer).sort()).toEqual(Object.keys(model).sort());
        expect(Object.keys(model.pool as object).sort()).toEqual(['sponsorWorkers', 'walletWorkers']);
        assert(answer.pool);
        expect(Object.keys(answer.pool).sort()).toEqual(['sponsorWorkers', 'walletWorkers']);
        expect(Object.keys((model.facades as object)).sort()).toEqual(['caughtUp', 'label', 'updatedAt', 'walletKey']);
        expect(Object.keys((model.workers as object)).sort()).toEqual(['facadeCount', 'id', 'inFlightRpcs', 'running', 'walletKeys']);
    });
});

describe('the open probes that read the database are counted', () => {
    beforeEach(() => { vi.stubEnv('NIGHTGATE_READ_RATE_LIMIT', '2'); });
    // The booted server counts in its own copy of the module.
    const rateClasses: typeof import('../../srv/utils/rate-classes') = require('../../srv/utils/rate-classes');
    beforeEach(() => rateClasses.__resetRateLimitersForTests());
    afterEach(() => rateClasses.__resetRateLimitersForTests());
    const status = async (fn: string) => (await cap.GET(`/odata/v4/midnight-indexer/${fn}()`).catch((e: any) => e.response ?? e)).status;

    it.each(['getHealth', 'getSyncStatus'])('%s answers 429 past the limit of the class read', async (fn) => {
        expect([await status(fn), await status(fn), await status(fn)]).toEqual([200, 200, 429]);
    });

    it('getReadiness and getLiveness are never refused', async () => {
        for (const fn of ['getReadiness', 'getLiveness']) {
            const answers = [await status(fn), await status(fn), await status(fn), await status(fn)];
            expect(answers).not.toContain(429);
        }
    });
});

describe('reindexFromHeight: slices and the reindex lock', () => {
    const reindexNative: typeof import('../../srv/crawler/reindex') = require('../../srv/crawler/reindex');
    const rollbackNative: typeof import('../../srv/crawler/rollback') = require('../../srv/crawler/rollback');

    const seedBlocks = async (heights: number[]) => {
        for (const h of heights) await seedBlock(db, h, { hash: `0x${h}` });
    };
    const heights = async () => (await db.run(cds.ql.SELECT.from(Blocks).columns('height')))
        .map(b => Number(b.height)).sort((a, b) => a - b);
    const finished = () => vi.waitUntil(() => !reindexNative.reindexInProgress(), { timeout: 30_000, interval: 5 });

    // Only the rollback spy is undone: the crawler spies at the top of the file must stay.
    let rollbackSpy: { mockRestore(): void } | undefined;
    afterEach(() => { rollbackSpy?.mockRestore(); rollbackSpy = undefined; reindexNative.__resetReindexForTests(); });

    const noCrawler = { stop: async () => false, start: async () => undefined, emptyIndexStart: 5 };
    const updateSyncState = (fields: Partial<SyncState>) => db.run(cds.ql.UPDATE.entity(SyncState).set(fields).where({ ID: 'SINGLETON' }));
    afterEach(async () => { await updateSyncState({ reindexTargetHeight: null, lastError: null, lastErrorAt: null, syncStatus: 'stopped' }); });

    /** Fails the rollback from the given call on, so the slices before it stay committed. */
    const failFromCall = (failingCall: number) => {
        const real = rollbackNative.rollbackIndexedDataFromHeight;
        let calls = 0;
        rollbackSpy = vi.spyOn(rollbackNative, 'rollbackIndexedDataFromHeight').mockImplementation(async (tx, fromHeight, opts) => {
            if (++calls >= failingCall) throw new Error('disk full');
            return real(tx, fromHeight, opts);
        });
    };

    it('removes the blocks from the tip down, one committed slice at a time, and clears the target with the last one', async () => {
        await seedBlocks([1, 2, 3, 4, 5, 6, 7, 8]);
        const rollback = vi.spyOn(rollbackNative, 'rollbackIndexedDataFromHeight');
        rollbackSpy = rollback;
        const result = await reindexNative.startReindex(db, 3, noCrawler, 2);
        expect(rollback.mock.calls.map(call => call[1])).toEqual([7, 5, 3]);
        expect(result.progress).toEqual({ requestedHeight: 3, blocksRolledBack: 6, transactionsRolledBack: 0, effectiveStartHeight: 3 });
        expect(await heights()).toEqual([1, 2]);
        expect(reindexNative.reindexInProgress()).toBeNull();
        expect((await readSyncState(db)).reindexTargetHeight).toBeNull();
    });

    it('holds the claim while the crawler stops, so a second call and crawler control get a 409', async () => {
        await seedBlocks([20, 21]);
        let releaseStop!: () => void;
        mockIsCrawlerRunning.mockReturnValue(true);
        mockStopCrawler.mockImplementationOnce(() => new Promise<void>(resolve => { releaseStop = resolve; }));
        mockStartCrawler.mockResolvedValue(undefined);

        const first = srv.send({ event: 'reindexFromHeight', data: { height: 21 } });
        await vi.waitFor(() => expect(mockStopCrawler).toHaveBeenCalledTimes(1));
        await expect(srv.send({ event: 'reindexFromHeight', data: { height: 20 } })).rejects.toMatchObject({ status: 409 });
        await expect(srv.send('resumeCrawler')).rejects.toMatchObject({ status: 409 });
        expect(mockStartCrawler).not.toHaveBeenCalled();

        releaseStop();
        await expect(first).resolves.toMatchObject({ status: 'ok', crawlerResumed: true });
        expect(await heights()).toContain(20);
        expect(await heights()).not.toContain(21);
    });

    it('holds the claim until the crawler runs again', async () => {
        await seedBlocks([30]);
        let releaseStart!: () => void;
        mockIsCrawlerRunning.mockReturnValue(true);
        mockStopCrawler.mockResolvedValue(undefined);
        mockStartCrawler.mockImplementationOnce(() => new Promise<void>(resolve => { releaseStart = resolve; }));

        const first = srv.send({ event: 'reindexFromHeight', data: { height: 30 } });
        await vi.waitFor(() => expect(mockStartCrawler).toHaveBeenCalledTimes(1));
        await expect(srv.send('resumeCrawler')).rejects.toMatchObject({ status: 409 });
        expect(mockStartCrawler).toHaveBeenCalledTimes(1);

        releaseStart();
        await expect(first).resolves.toMatchObject({ crawlerResumed: true });
        expect(reindexNative.reindexInProgress()).toBeNull();
    });

    it('a failed slice leaves the crawler stopped and shows in SyncState, and resumeCrawler finishes the rollback first', async () => {
        await seedBlocks([40, 41, 42, 43]);
        mockIsCrawlerRunning.mockReturnValue(false);
        mockStartCrawler.mockResolvedValue(undefined);
        failFromCall(2);

        await expect(reindexNative.startReindex(db, 41, { stop: async () => true, start: mockStartCrawler, emptyIndexStart: 2 }, 1)).rejects.toThrow('disk full');
        expect(mockStartCrawler).not.toHaveBeenCalled();
        expect(await heights()).toEqual(expect.arrayContaining([40, 41, 42]));
        expect(await heights()).not.toContain(43);
        let state = await readSyncState(db);
        expect(state).toMatchObject({ syncStatus: 'error', lastError: expect.stringContaining('disk full') });
        expect(Number(state.reindexTargetHeight)).toBe(41);

        rollbackSpy?.mockRestore();
        rollbackSpy = undefined;
        const reply = await srv.send('resumeCrawler');
        expect(reply).toMatchObject({ status: 'ok', running: false, message: expect.stringContaining('from 41') });
        await finished();
        await vi.waitFor(() => expect(mockStartCrawler).toHaveBeenCalledTimes(1));
        expect((await heights()).filter((h: number) => h >= 40)).toEqual([40]);
        state = await readSyncState(db);
        expect(state).toMatchObject({ reindexTargetHeight: null, lastError: null });
    });

    it('answers 500 when the rollback fails inside the reply wait', async () => {
        await seedBlocks([44]);
        mockIsCrawlerRunning.mockReturnValue(false);
        failFromCall(1);
        await expect(srv.send({ event: 'reindexFromHeight', data: { height: 44 } }))
            .rejects.toMatchObject({ status: 500, message: expect.stringContaining('disk full') });
        expect(Number((await readSyncState(db)).reindexTargetHeight)).toBe(44);
    });

    it('an open target stays when a new reindex asks for a higher height', async () => {
        await seedBlocks([49, 50, 51, 52]);
        await updateSyncState({ reindexTargetHeight: 50 });
        const result = await reindexNative.startReindex(db, 52, noCrawler);
        expect(result.progress.effectiveStartHeight).toBe(50);
        expect(await heights()).not.toContain(50);
        expect((await readSyncState(db)).reindexTargetHeight).toBeNull();
    });

    it('a height above the stored blocks removes nothing and leaves no open target', async () => {
        await seedBlocks([60, 61]);
        const result = await reindexNative.startReindex(db, 70, noCrawler);
        expect(result.progress).toMatchObject({ blocksRolledBack: 0, effectiveStartHeight: 62 });
        expect(await heights()).toEqual([60, 61]);
        expect((await readSyncState(db)).reindexTargetHeight).toBeNull();
    });

    it.each([
        ['far below the lowest stored block', [70, 71, 72, 73]],
        ['one below a slice that ends at the lowest stored block', [1, 2, 3, 4]]
    ])('a target %s is cleared by the last slice, which finds no block', async (_name, stored) => {
        await seedBlocks(stored);
        await updateSyncState({ syncStatus: 'error', lastError: 'reindex from 0 failed: disk full', lastErrorAt: new Date().toISOString() });
        const result = await reindexNative.startReindex(db, 0, noCrawler, 2);
        // No block is left, so the crawler starts where it starts an empty index.
        expect(result.progress).toMatchObject({ blocksRolledBack: 4, effectiveStartHeight: 5 });
        expect(await heights()).toEqual([]);
        expect(await readSyncState(db)).toMatchObject({ reindexTargetHeight: null, lastError: null, lastErrorAt: null, syncStatus: 'stopped' });
    });

    it('answers running when the rollback outlasts the reply wait, refuses crawler control meanwhile and resumes the crawler at the end', async () => {
        vi.stubEnv('NIGHTGATE_REINDEX_REPLY_WAIT_MS', '0');
        await seedBlocks([9, 10, 11]);
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        const real = rollbackNative.rollbackIndexedDataFromHeight;
        rollbackSpy = vi.spyOn(rollbackNative, 'rollbackIndexedDataFromHeight').mockImplementation(async (tx, fromHeight, opts) => {
            await gate;
            return real(tx, fromHeight, opts);
        });
        mockIsCrawlerRunning.mockReturnValue(true);
        mockStopCrawler.mockResolvedValue(undefined);
        mockStartCrawler.mockResolvedValue(undefined);

        const reply = await srv.send({ event: 'reindexFromHeight', data: { height: 10 } });
        expect(reply).toMatchObject({ status: 'running', requestedHeight: '10', effectiveStartHeight: null, crawlerResumed: false });
        expect(reindexNative.reindexInProgress()).toMatchObject({ requestedHeight: 10 });

        for (const event of ['resumeCrawler', 'pauseCrawler']) {
            await expect(srv.send(event)).rejects.toMatchObject({ message: expect.stringContaining('a reindex is running') });
        }
        await expect(srv.send({ event: 'reindexFromHeight', data: { height: 9 } }))
            .rejects.toMatchObject({ message: expect.stringContaining('a reindex is running') });
        expect(mockStartCrawler).not.toHaveBeenCalled();

        release();
        await finished();
        expect(await heights()).toEqual([9]);
        await vi.waitFor(() => expect(mockStartCrawler).toHaveBeenCalledTimes(1));
    });
});
