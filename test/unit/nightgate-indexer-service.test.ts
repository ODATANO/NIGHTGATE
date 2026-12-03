/**
 * Tests for srv/nightgate-indexer-service.ts.
 *
 * HYBRID approach: runs against a REAL in-memory CAP DB via cds.test()
 * (see test/vitest.setup.ts). Persistence (SyncState, ReorgLog, Blocks, …) is
 * exercised against the real SQLite DB; the external crawler collaborator stays
 * mocked so startCrawler/stopCrawler/isCrawlerRunning never touch a real node.
 *
 * The CAP framework boots the server during cds.test() and runs each service's
 * init() during the `served` event, so NightgateIndexerService is already
 * initialized and its handlers registered. We connect to the live service and
 * drive it via srv.send(), then assert on the returned payload and/or resulting
 * DB rows.
 */

// The CAP server boots the compiled srv/*.js through Node's own require
// (OUTSIDE vitest's module graph), so vi.mock would only patch this file's
// imports, never the crawler calls inside the booted service.
// Instead, load the SAME native module instance the booted service uses and
// stub its exports: the compiled service reads them as namespace properties at
// call time, so the stubs land.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const crawlerNative = require('../../srv/crawler');
const mockStartCrawler = vi.fn();
const mockStopCrawler = vi.fn();
const mockIsCrawlerRunning = vi.fn();
vi.spyOn(crawlerNative, 'startCrawler').mockImplementation(mockStartCrawler);
vi.spyOn(crawlerNative, 'stopCrawler').mockImplementation(mockStopCrawler);
vi.spyOn(crawlerNative, 'isCrawlerRunning').mockImplementation(mockIsCrawlerRunning);

import cds from '@sap/cds';
import { pinEnv } from '../fixtures/pin-env';

// Same reason: the booted service reads buildReadiness off this module object.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const statusNative = require('../../srv/monitoring/status');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodeHeadNative = require('../../srv/crawler/node-head-watch');

// Boot the in-memory CAP server. Not assigned to a `test` const on purpose
// (would shadow Vitest's global test()).
const cap = cds.test(__dirname + '/../..') as any;

const SYNC_STATE = 'midnight.SyncState';
const REORG_LOG = 'midnight.ReorgLog';
const BLOCKS = 'midnight.Blocks';
const TRANSACTIONS = 'midnight.Transactions';
const CONTRACT_ACTIONS = 'midnight.ContractActions';

let db: any;
let srv: any;

/** Upsert the SINGLETON SyncState row to a known shape. */
async function setSyncState(fields: Record<string, any>): Promise<void> {
    await db.run(cds.ql.DELETE.from(SYNC_STATE));
    await db.run(cds.ql.INSERT.into(SYNC_STATE).entries({ ID: 'SINGLETON', ...fields }));
}

beforeAll(async () => {
    db = await cds.connect.to('db');
    srv = await cds.connect.to('NightgateIndexerService');
});

beforeEach(async () => {
    // Readiness requires a COMPLETED initialisation, and these tests boot
    // the service with SKIP_AUTO_INIT, so initialize() never runs and the real
    // holder reports a process that has not started. vi.mock cannot reach the
    // booted service (see the header note), so the state is published into the
    // same module the service reads instead.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('../../srv/utils/runtime-state').publishRuntimeState({ initialized: true, mode: 'idle' });

    mockStartCrawler.mockReset();
    mockStopCrawler.mockReset();
    mockIsCrawlerRunning.mockReset();
    mockIsCrawlerRunning.mockReturnValue(false);

    // Reset DB state used by these tests.
    await db.run(cds.ql.DELETE.from(REORG_LOG));
    await db.run(cds.ql.DELETE.from(CONTRACT_ACTIONS));
    await db.run(cds.ql.DELETE.from(TRANSACTIONS));
    await db.run(cds.ql.DELETE.from(BLOCKS));
    // SyncState is created by the service init(); reset it to a clean SINGLETON.
    await setSyncState({ syncStatus: 'stopped', lastIndexedHeight: 0, chainHeight: 0, consecutiveErrors: 0 });
});

// ----------------------------------------------------------------------------
// init / SyncState creation
//
// The framework already ran init() once at boot (creating the SINGLETON row
// from the configured nightgate settings). We assert that behavioral outcome:
// a SINGLETON SyncState row exists and getSyncStatus reflects persisted
// state; the [test] profile's config governs the values.
// ----------------------------------------------------------------------------
describe('SyncState initialization', () => {
    it('has created the SINGLETON SyncState row at boot', async () => {
        // Re-create from scratch to prove the singleton key shape works end-to-end.
        await db.run(cds.ql.DELETE.from(SYNC_STATE));
        const { ensureSyncStateSingleton } = await import('../../srv/utils/sync-state.js');
        await ensureSyncStateSingleton(db);

        const row = await db.run(cds.ql.SELECT.one.from(SYNC_STATE).where({ ID: 'SINGLETON' }));
        expect(row).toBeTruthy();
        expect(row.ID).toBe('SINGLETON');
        expect(row.syncStatus).toBe('stopped');
        expect(row.consecutiveErrors).toBe(0);
    });
});

describe('getSyncStatus', () => {
    it('returns the persisted sync state', async () => {
        await setSyncState({
            syncStatus: 'synced',
            lastIndexedHeight: 42,
            chainHeight: 50,
            consecutiveErrors: 0
        });

        const result = await srv.send('getSyncStatus');
        expect(result).toEqual(expect.objectContaining({ syncStatus: 'synced' }));
        // Integer64: number on CAP 9, string on CAP 10 (ieee754compatible).
        expect(Number(result.lastIndexedHeight)).toBe(42);
        expect(Number(result.chainHeight)).toBe(50);
    });

    it('the markers of the background passes show in the admin service only', async () => {
        await setSyncState({
            syncStatus: 'synced', lastIndexedHeight: 42, chainHeight: 50, consecutiveErrors: 0,
            identifiersBackfilledAt: '2026-11-01T00:00:00.000Z', authorBackfillHeight: 40, authorsBackfilledAt: '2026-11-02T00:00:00.000Z', reindexTargetHeight: 7
        });
        const markers = ['identifiersBackfilledAt', 'authorBackfillHeight', 'authorsBackfilledAt'];

        const answered = await srv.send('getSyncStatus');
        const [listed]: any[] = await srv.run(cds.ql.SELECT.from('NightgateIndexerService.SyncState'));
        for (const shown of [answered, listed]) {
            for (const marker of markers) expect(shown, marker).not.toHaveProperty(marker);
            expect(Number(shown.reindexTargetHeight)).toBe(7);
        }

        const admin = await cds.connect.to('NightgateAdminService');
        const ops = new (cds as any).User({ id: 'ops', roles: ['admin'] });
        const [full]: any[] = await cds.tx({ user: ops } as any, () => admin.run(cds.ql.SELECT.from('NightgateAdminService.SyncState')));
        expect(Number(full.authorBackfillHeight)).toBe(40);
        expect(full.identifiersBackfilledAt).toBeTruthy();
        expect(full.authorsBackfilledAt).toBeTruthy();
    });

    it('returns stopped defaults when SyncState is absent', async () => {
        await db.run(cds.ql.DELETE.from(SYNC_STATE));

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
    pinEnv({ NIGHTGATE_CRAWLER_ENABLED: 'false' });

    it('returns unknown defaults when SyncState is absent', async () => {
        await db.run(cds.ql.DELETE.from(SYNC_STATE));

        const result = await srv.send('getHealth');
        expect(result).toEqual(expect.objectContaining({
            status: 'unknown',
            chainHeight: '0',
            indexedHeight: '0',
            finalizedHeight: '0',
            lag: '0',
            finalizedLag: '0',
            blocksPerSecond: 0,
            syncStatus: 'stopped',
            runtimeMode: 'single-instance',
            replicaCount: 1,
            topologyValid: true
        }));
    });

    it('reports healthy status and clamps negative lag to zero', async () => {
        await setSyncState({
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
        await setSyncState({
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
            blocksPerSecond: 1.5
        }));
    });

    it('reports unhealthy status when lag exceeds 100 blocks', async () => {
        await setSyncState({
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
        await db.run(cds.ql.INSERT.into(REORG_LOG).entries(entries.map(e => ({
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
        // Newest first. Integer64: number on CAP 9, string on CAP 10.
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
    const prevCrawlerEnv = process.env.NIGHTGATE_CRAWLER_ENABLED;
    // No crawler runs in this process. A test that needs the node's head says what it is.
    const nodeHead = vi.spyOn(nodeHeadNative, 'readNodeHead');
    beforeEach(() => {
        process.env.NIGHTGATE_CRAWLER_ENABLED = 'true';
        nodeHead.mockReturnValue(null);
    });
    afterEach(() => {
        if (prevCrawlerEnv === undefined) delete process.env.NIGHTGATE_CRAWLER_ENABLED;
        else process.env.NIGHTGATE_CRAWLER_ENABLED = prevCrawlerEnv;
    });

    it('reports ready with crawler/node checks passing as not-applicable when the crawler is disabled', async () => {
        process.env.NIGHTGATE_CRAWLER_ENABLED = 'false';
        await db.run(cds.ql.DELETE.from(SYNC_STATE));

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
        await db.run(cds.ql.DELETE.from(SYNC_STATE));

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

    it('reports database:false (and all checks false) when the readiness DB read throws', async () => {
        // The service's this.db is the same memoized 'db' connection used here,
        // so spying its run() drives the catch{} branch in getReadiness
        // (srv/nightgate-indexer-service.ts). Restored immediately after.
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
        await setSyncState({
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
        await setSyncState({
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
        await setSyncState({ syncStatus: 'syncing', lastIndexedAt: new Date().toISOString() });

        const result = await srv.send('getReadiness');
        expect(result.checks).toMatchObject({ crawler: false, node: true });
        expect(result.runtimeWarnings).toEqual(['crawler: not running']);
    });

    it('keeps crawler false when syncStatus is stopped', async () => {
        await setSyncState({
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
});

describe('getMetrics', () => {
    it('renders Prometheus metrics for sync state and error status', async () => {
        await setSyncState({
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
        await db.run(cds.ql.DELETE.from(SYNC_STATE));

        const result: string = await srv.send('getMetrics');
        expect(result).toContain('odatano_nightgate_chain_height 0');
        expect(result).toContain('odatano_nightgate_indexed_height 0');
        expect(result).toContain('odatano_nightgate_sync_lag 0');
        expect(result).toContain('odatano_nightgate_sync_status 0');
    });

    it('maps unknown sync statuses to zero', async () => {
        await setSyncState({
            chainHeight: 5,
            lastIndexedHeight: 7,
            blocksPerSecond: 0,
            consecutiveErrors: 0,
            syncStatus: 'mystery'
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
        await new Promise((r) => setTimeout(r, 20));
        try {
            await expect(srv.send('pauseCrawler')).rejects.toThrow('the crawler is starting, call again once it runs');
            expect(mockStopCrawler).not.toHaveBeenCalled();
        } finally {
            finishStart();
            await resuming;
        }
    });

    it('stops the crawler and marks sync state as stopped', async () => {
        await setSyncState({ syncStatus: 'syncing', lastIndexedHeight: 5, chainHeight: 5 });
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
        const row = await db.run(cds.ql.SELECT.one.from(SYNC_STATE).where({ ID: 'SINGLETON' }));
        expect(row.syncStatus).toBe('stopped');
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
    it('rejects invalid heights', async () => {
        await expect(
            srv.send({ event: 'reindexFromHeight', data: { height: -1 } })
        ).rejects.toMatchObject({
            message: expect.stringContaining('height must be a non-negative integer')
        });
    });

    it('reports effective start height when no rollback is required', async () => {
        // Seed a block below the requested height so the fork-block lookup finds it.
        await db.run(cds.ql.INSERT.into(BLOCKS).entries({
            ID: cds.utils.uuid(),
            hash: '0x9',
            height: 9,
            protocolVersion: 1,
            timestamp: 1700000000,
            stateRoot: '0xabcd'
        }));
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
        for (const h of [8, 9, 10, 11]) {
            const id = cds.utils.uuid();
            blockIds[h] = id;
            await db.run(cds.ql.INSERT.into(BLOCKS).entries({
                ID: id,
                hash: `0x${h}`,
                height: h,
                protocolVersion: 1,
                timestamp: 1700000000 + h,
                stateRoot: '0xabcd'
            }));
        }
        const txId = cds.utils.uuid();
        await db.run(cds.ql.INSERT.into(TRANSACTIONS).entries({
            ID: txId,
            blockHeight: 10,
            indexInBlock: 0,
            extrinsicHash: '0xtx10',
            protocolVersion: 1,
            transactionType: 'Regular',
            block_ID: blockIds[10]
        }));

        await setSyncState({ syncStatus: 'syncing', lastIndexedHeight: 11, chainHeight: 11 });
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
        const remaining = await db.run(cds.ql.SELECT.from(BLOCKS).columns('height'));
        const heights = remaining.map((b: any) => Number(b.height)).sort((a: number, b: number) => a - b);
        expect(heights).toEqual([8, 9]);

        const txs = await db.run(cds.ql.SELECT.from(TRANSACTIONS));
        expect(txs.length).toBe(0);

        // SyncState reset to the fork block.
        const sync = await db.run(cds.ql.SELECT.one.from(SYNC_STATE).where({ ID: 'SINGLETON' }));
        expect(Number(sync.lastIndexedHeight)).toBe(9);
        expect(sync.syncStatus).toBe('stopped');
    });

    it('stops and resumes the crawler when it was running during reindex', async () => {
        await db.run(cds.ql.INSERT.into(BLOCKS).entries({
            ID: cds.utils.uuid(),
            hash: '0x9',
            height: 9,
            protocolVersion: 1,
            timestamp: 1700000000,
            stateRoot: '0xabcd'
        }));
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
        const UNSHIELDED_UTXOS = 'midnight.UnshieldedUtxos';
        const NIGHT_BALANCES = 'midnight.NightBalances';
        await db.run(cds.ql.DELETE.from(UNSHIELDED_UTXOS));
        await db.run(cds.ql.DELETE.from(NIGHT_BALANCES));

        // Block 9 (survives) and 10 (rolled back), each with a transfer to addr_b.
        const blockIds: Record<number, string> = {};
        for (const h of [9, 10]) {
            const id = cds.utils.uuid();
            blockIds[h] = id;
            await db.run(cds.ql.INSERT.into(BLOCKS).entries({
                ID: id,
                hash: `0x${h}`,
                height: h,
                protocolVersion: 1,
                timestamp: 1700000000 + h,
                stateRoot: '0xabcd'
            }));
        }
        const txIds: Record<number, string> = {};
        for (const [h, fields] of [
            [9, { receiverAddress: 'addr_b', nightAmount: '50' }],
            [10, { senderAddress: 'addr_a', receiverAddress: 'addr_b', nightAmount: '100' }]
        ] as const) {
            const id = cds.utils.uuid();
            txIds[h] = id;
            await db.run(cds.ql.INSERT.into(TRANSACTIONS).entries({
                ID: id,
                blockHeight: h,
                indexInBlock: 0,
                extrinsicHash: `0xtx${h}`,
                protocolVersion: 1,
                transactionType: 'Regular',
                block_ID: blockIds[h],
                ...fields
            }));
            await db.run(cds.ql.INSERT.into(UNSHIELDED_UTXOS).entries({
                ID: cds.utils.uuid(),
                blockHeight: h,
                indexInBlock: 0,
                owner: 'addr_b',
                tokenType: '0'.repeat(64),
                value: (fields as any).nightAmount,
                intentHash: `0xintent${h}`,
                outputIndex: 0,
                initialNonce: `0xn${h}`,
                createdAtTransaction_ID: id
            }));
        }
        // Balances exactly as the delta-based ingest left them.
        await db.run(cds.ql.INSERT.into(NIGHT_BALANCES).entries([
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
        const b = await db.run(cds.ql.SELECT.one.from(NIGHT_BALANCES).where({ address: 'addr_b' }));
        expect(Number(b.balance)).toBe(50);
        expect(b.utxoCount).toBe(1);
        expect(b.txReceivedCount).toBe(1);
        expect(Number(b.totalReceived)).toBe(50);
        // addr_a had no surviving activity → projection row deleted.
        const a = await db.run(cds.ql.SELECT.one.from(NIGHT_BALANCES).where({ address: 'addr_a' }));
        expect(a).toBeFalsy();

        await db.run(cds.ql.DELETE.from(UNSHIELDED_UTXOS));
        await db.run(cds.ql.DELETE.from(NIGHT_BALANCES));
    });
});

// ----------------------------------------------------------------------------
// Authorization: the mutating operational actions are admin-gated in the
// model. Enforcement is CAP-generic (@requires); the [test] profile runs with
// dummy auth (privileged user), so the annotation itself is asserted here.
// ----------------------------------------------------------------------------
describe('authorization', () => {
    function actionDef(name: string): any {
        const model: any = cds.model;
        return model.definitions[`NightgateIndexerService.${name}`]
            ?? model.definitions['NightgateIndexerService']?.actions?.[name];
    }

    it.each(['pauseCrawler', 'resumeCrawler', 'reindexFromHeight'])(
        'requires the admin role on %s',
        (action) => {
            const def = actionDef(action);
            expect(def).toBeTruthy();
            expect(def['@requires']).toBe('admin');
        }
    );

    it('answers getReadiness() with 503 while a check fails and 200 once they pass', async () => {
        const probe = () => cap.axios.get('/odata/v4/midnight-indexer/getReadiness()', { validateStatus: () => true });

        const checks = { database: true, crawler: true, node: true, runtime: true, initialization: true };
        const spy = vi.spyOn(statusNative, 'buildReadiness');
        try {
            spy.mockResolvedValue({ ready: false, crawlerEnabled: true, checks: { ...checks, crawler: false } });
            const notReady = await probe();
            expect(notReady.status).toBe(503);
            expect(notReady.data.ready).toBe(false);

            spy.mockResolvedValue({ ready: true, crawlerEnabled: false, checks });
            const ready = await probe();
            expect(ready.status).toBe(200);
            expect(ready.data.ready).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });

    // An explicit 'any'. Without an annotation the probes inherited the
    // service's implicit authenticated-user under NODE_ENV=production (CAP checks
    // the service before the operation), so they were never actually reachable
    // anonymously on a production container. The service is 'any' now and every
    // element says what it needs.
    it('leaves the health probes open and keeps the metrics for the operator', () => {
        const model: any = cds.model;
        expect(model.definitions['NightgateIndexerService']?.['@requires']).toBe('any');
        for (const fn of ['getLiveness', 'getReadiness', 'getSyncStatus', 'getHealth']) {
            const def = actionDef(fn);
            expect(def).toBeTruthy();
            expect(def['@requires']).toBe('any');
        }
        expect(actionDef('getMetrics')['@requires']).toBe('admin');
        expect(actionDef('getWorkerStatus')['@requires']).toBe('admin');
    });

    it('the worker status answers exactly the fields the model declares', async () => {
        const declared = (elements: Record<string, any>): Record<string, unknown> => Object.fromEntries(Object.entries(elements)
            .map(([name, e]) => [name, e.elements ? declared(e.elements) : e.items?.elements ? declared(e.items.elements) : true]));
        const answer = await srv.send('getWorkerStatus');
        const model = declared(actionDef('getWorkerStatus').returns.elements);
        expect(Object.keys(answer).sort()).toEqual(Object.keys(model).sort());
        expect(Object.keys(model.pool as object).sort()).toEqual(['sponsorWorkers', 'walletWorkers']);
        expect(Object.keys(answer.pool).sort()).toEqual(['sponsorWorkers', 'walletWorkers']);
        expect(Object.keys((model.facades as object)).sort()).toEqual(['caughtUp', 'label', 'updatedAt', 'walletKey']);
        expect(Object.keys((model.workers as object)).sort()).toEqual(['facadeCount', 'id', 'inFlightRpcs', 'running', 'walletKeys']);
    });

    describe('the open probes that read the database are counted', () => {
        pinEnv({ NIGHTGATE_READ_RATE_LIMIT: '2' });
        // The booted server counts in its own copy of the module.
        const rateClasses = require('../../srv/utils/rate-classes');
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
});

describe('reindexFromHeight: slices and the reindex lock', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const reindexNative = require('../../srv/crawler/reindex');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const rollbackNative = require('../../srv/crawler/rollback');

    const seedBlocks = async (heights: number[]) => {
        for (const h of heights) {
            await db.run(cds.ql.INSERT.into(BLOCKS).entries({
                ID: cds.utils.uuid(), hash: `0x${h}`, height: h, protocolVersion: 1, timestamp: 1700000000 + h, stateRoot: '0xabcd'
            }));
        }
    };
    const heights = async () => (await db.run(cds.ql.SELECT.from(BLOCKS).columns('height')))
        .map((b: any) => Number(b.height)).sort((a: number, b: number) => a - b);
    const finished = async () => { while (reindexNative.reindexInProgress()) await new Promise(r => setTimeout(r, 5)); };

    // Only the rollback spy is undone: the crawler spies at the top of the file must stay.
    let rollbackSpy: { mockRestore(): void } | undefined;
    afterEach(() => { rollbackSpy?.mockRestore(); rollbackSpy = undefined; reindexNative.__resetReindexForTests(); });

    const noCrawler = { stop: async () => false, start: async () => undefined };
    const syncState = () => db.run(cds.ql.SELECT.one.from('midnight.SyncState').where({ ID: 'SINGLETON' }));
    const setSyncState = (fields: Record<string, unknown>) => db.run(cds.ql.UPDATE.entity('midnight.SyncState').set(fields).where({ ID: 'SINGLETON' }));
    afterEach(async () => { await setSyncState({ reindexTargetHeight: null, lastError: null, lastErrorAt: null, syncStatus: 'stopped' }); });

    /** Fails the rollback from the given call on, so the slices before it stay committed. */
    const failFromCall = (failingCall: number) => {
        const real = rollbackNative.rollbackIndexedDataFromHeight;
        let calls = 0;
        rollbackSpy = vi.spyOn(rollbackNative, 'rollbackIndexedDataFromHeight').mockImplementation(async (...args: unknown[]) => {
            if (++calls >= failingCall) throw new Error('disk full');
            return real(...args);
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
        expect((await syncState()).reindexTargetHeight).toBeNull();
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

        await expect(reindexNative.startReindex(db, 41, { stop: async () => true, start: mockStartCrawler }, 1)).rejects.toThrow('disk full');
        expect(mockStartCrawler).not.toHaveBeenCalled();
        expect(await heights()).toEqual(expect.arrayContaining([40, 41, 42]));
        expect(await heights()).not.toContain(43);
        let state = await syncState();
        expect(state).toMatchObject({ syncStatus: 'error', lastError: expect.stringContaining('disk full') });
        expect(Number(state.reindexTargetHeight)).toBe(41);

        rollbackSpy?.mockRestore();
        rollbackSpy = undefined;
        const reply = await srv.send('resumeCrawler');
        expect(reply).toMatchObject({ status: 'ok', running: false, message: expect.stringContaining('from 41') });
        await finished();
        await vi.waitFor(() => expect(mockStartCrawler).toHaveBeenCalledTimes(1));
        expect((await heights()).filter((h: number) => h >= 40)).toEqual([40]);
        state = await syncState();
        expect(state).toMatchObject({ reindexTargetHeight: null, lastError: null });
    });

    it('answers 500 when the rollback fails inside the reply wait', async () => {
        await seedBlocks([44]);
        mockIsCrawlerRunning.mockReturnValue(false);
        failFromCall(1);
        await expect(srv.send({ event: 'reindexFromHeight', data: { height: 44 } }))
            .rejects.toMatchObject({ status: 500, message: expect.stringContaining('disk full') });
        expect(Number((await syncState()).reindexTargetHeight)).toBe(44);
    });

    it('an open target stays when a new reindex asks for a higher height', async () => {
        await seedBlocks([49, 50, 51, 52]);
        await setSyncState({ reindexTargetHeight: 50 });
        const result = await reindexNative.startReindex(db, 52, noCrawler);
        expect(result.progress.effectiveStartHeight).toBe(50);
        expect(await heights()).not.toContain(50);
        expect((await syncState()).reindexTargetHeight).toBeNull();
    });

    it('answers running when the rollback outlasts the reply wait, refuses crawler control meanwhile and resumes the crawler at the end', async () => {
        process.env.NIGHTGATE_REINDEX_REPLY_WAIT_MS = '0';
        try {
            await seedBlocks([9, 10, 11]);
            let release!: () => void;
            const gate = new Promise<void>(r => { release = r; });
            const real = rollbackNative.rollbackIndexedDataFromHeight;
            rollbackSpy = vi.spyOn(rollbackNative, 'rollbackIndexedDataFromHeight').mockImplementation(async (...args: unknown[]) => {
                await gate;
                return real(...args);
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
        } finally {
            delete process.env.NIGHTGATE_REINDEX_REPLY_WAIT_MS;
        }
    });
});
