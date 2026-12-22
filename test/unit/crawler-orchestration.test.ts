/** srv/crawler/Crawler.ts on the in-memory CAP database: rollback, catch-up and stop are checked by the rows they leave.
 *  The node provider is a fake per test. BlockProcessor and ensureSyncStateSingleton are mocked, and the SyncState row is seeded. */

// --- External collaborators: keep mocked. vi.mock is hoisted. ---
const mockProcessorInit = vi.fn();
const mockProcessorFetchBlockBatch = vi.fn();
const mockProcessorPersistPreparedBlock = vi.fn();
// Regular `function` impl: BlockProcessor is constructed with `new`, and only
// constructable (non-arrow) implementations survive that under vitest.
const mockBlockProcessorConstructor = vi.hoisted(() => (vi.fn().mockImplementation(function () {
    return {
        init: mockProcessorInit,
        fetchBlockBatch: mockProcessorFetchBlockBatch,
        persistPreparedBlock: mockProcessorPersistPreparedBlock
    };
} as any)));

vi.mock('../../srv/crawler/BlockProcessor', () => ({
    BlockProcessor: mockBlockProcessorConstructor
}));

vi.mock('../../srv/utils/sync-state', async (original) => ({
    ...await original<typeof import('../../srv/utils/sync-state')>(),
    ensureSyncStateSingleton: vi.fn().mockResolvedValue(undefined)
}));

import { RpcBatchRefusedError } from '../../srv/providers/MidnightNodeProvider';
import cds from '@sap/cds';
import { clearChainTables, inTransaction, readSyncState, seedBlock, seedTransaction, setSyncState } from '../fixtures/chain-rows';
import { MidnightCrawler, type CrawlerConfig } from '../../srv/crawler/Crawler';
import { SyncState, ReorgLog, Blocks, Transactions, TransactionResults, TransactionSegments, ContractActions, ContractBalances, UnshieldedUtxos, NightBalances } from '#cds-models/midnight';

// Boot the in-memory CAP server. Not assigned to a `test` const on purpose
// (would shadow Vitest's global test()).
cds.test(__dirname + '/../..');

let db: cds.DatabaseService;

beforeAll(async () => {
    await cds.connect.to('db');
    db = cds.db;
});

// The tests below seed hashes that no node mock answers for. The comparison of index and node has its own tests.
let chainCheck: ReturnType<typeof vi.spyOn>;
afterEach(() => { chainCheck.mockRestore(); });

beforeEach(async () => {
    chainCheck = vi.spyOn(MidnightCrawler.prototype as any, 'assertNodeServesIndexedChain').mockResolvedValue(undefined);
    mockProcessorInit.mockReset().mockResolvedValue(undefined);
    mockProcessorFetchBlockBatch.mockReset();
    mockProcessorPersistPreparedBlock.mockReset();
    mockBlockProcessorConstructor.mockClear();

    await clearChainTables(db);
    await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, chainHeight: 0, consecutiveErrors: 0 });
});

/** A node whose finalized head is block `tip`. Its hash is the height in hex. */
const nodeWithHead = (tip: number) => {
    const hex = `0x${tip.toString(16)}`;
    return { getFinalizedHead: vi.fn().mockResolvedValue(hex), getHeader: vi.fn().mockResolvedValue({ number: hex }) };
};

/** A running crawler on the real database. Its processor is the module mock. */
function runningCrawler(provider: object, config: Partial<CrawlerConfig> = {}): MidnightCrawler {
    const crawler = new MidnightCrawler(provider as any, { enabled: true, ...config });
    (crawler as any).db = db;
    (crawler as any).isRunning = true;
    (crawler as any).processor = { fetchBlockBatch: mockProcessorFetchBlockBatch, persistPreparedBlock: mockProcessorPersistPreparedBlock };
    return crawler;
}

/** Fetched blocks in the shape the pipeline hands on. */
function preparedBlocks(heights: number[]): any[] {
    return heights.map(h => ({
        blockHash: `0x${h}`, height: h, signedBlock: null, protocolVersion: 1, timestamp: 0,
        fetchStartedAt: Date.now(), fetchCompletedAt: Date.now(), alreadyIndexed: false
    }));
}

/** The processor stores every block it gets. */
const persistEveryBlock = () => mockProcessorPersistPreparedBlock.mockImplementation(async (prep) => (
    { blockHeight: prep.height, blockHash: prep.blockHash, transactionCount: 0, processingTimeMs: 1 }));

describe('the node and the index are on one chain', () => {
    const HEAD = `0x${'aa'.repeat(32)}`;
    const OTHER = `0x${'bb'.repeat(32)}`;
    const bare = (hash: string) => hash.slice(2);

    function crawlerOn(provider: Record<string, unknown>): MidnightCrawler {
        chainCheck.mockRestore();
        return runningCrawler(provider, { batchSize: 10 });
    }
    /** A node whose finalized head is `tip` with the hash `tipHash`. `at` answers the hash of a lower block. */
    const nodeAt = (tip: number, tipHash: string, at: (height: number) => string | null = () => null) => ({
        getFinalizedHead: vi.fn().mockResolvedValue(tipHash),
        getHeader: vi.fn().mockResolvedValue({ number: `0x${tip.toString(16)}` }),
        getBlockHash: vi.fn(async (height: number) => at(height))
    });

    it('a node level with the index and on its block: nothing to do, no extra question to the node', async () => {
        await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: bare(HEAD) });
        const node = nodeAt(5, HEAD);
        await expect((crawlerOn(node) as any).catchUp()).resolves.toBe(0);
        expect(node.getBlockHash).not.toHaveBeenCalled();
    });

    it('a node ahead that has another block at the indexed head serves another chain', async () => {
        await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: bare(HEAD) });
        const node = nodeAt(9, `0x${'cc'.repeat(32)}`, height => (height === 5 ? OTHER : null));
        const failed = await (crawlerOn(node) as any).catchUp().catch((e: unknown) => e);
        expect(failed).toMatchObject({ code: 'SYNC_STATE_CHAIN_MISMATCH', height: 5, storedHash: bare(HEAD), nodeHash: bare(OTHER) });
        expect(mockProcessorFetchBlockBatch).not.toHaveBeenCalled();
    });

    it('a node ahead that has the indexed head goes on indexing', async () => {
        await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: bare(HEAD) });
        const node = nodeAt(6, `0x${'cc'.repeat(32)}`, height => (height === 5 ? HEAD : null));
        const crawler = crawlerOn(node);
        const pipeline = vi.spyOn(crawler as any, 'runCatchUpPipeline').mockResolvedValue(1);
        await expect((crawler as any).catchUp()).resolves.toBe(1);
        expect(pipeline).toHaveBeenCalledWith(6, 6, 1);
    });

    it('a node behind the index is on the same chain when its head is the stored block: wait', async () => {
        await seedBlock(db, 3, { hash: HEAD });
        await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: 'ee'.repeat(32) });
        const node = nodeAt(3, HEAD);
        await expect((crawlerOn(node) as any).catchUp()).resolves.toBe(0);
        expect(node.getBlockHash).not.toHaveBeenCalled();
    });

    it('a node behind the index with another block at its head serves another chain', async () => {
        await seedBlock(db, 3, { hash: HEAD });
        await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: 'ee'.repeat(32) });
        const failed = await (crawlerOn(nodeAt(3, OTHER)) as any).catchUp().catch((e: unknown) => e);
        expect(failed).toMatchObject({ code: 'SYNC_STATE_CHAIN_MISMATCH', height: 3, storedHash: bare(HEAD), nodeHash: bare(OTHER) });
    });

    it('a node behind the lowest stored block gives no verdict', async () => {
        await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: bare(HEAD) });
        await expect((crawlerOn(nodeAt(2, OTHER)) as any).catchUp()).resolves.toBe(0);
    });

    it('another chain stops the crawler for good and names the block in SyncState', async () => {
        await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: bare(HEAD), consecutiveErrors: 0 });
        const crawler = crawlerOn(nodeAt(9, `0x${'cc'.repeat(32)}`, height => (height === 5 ? OTHER : null)));
        const stop = vi.spyOn(crawler, 'stop').mockResolvedValue(undefined);
        const redrive = vi.spyOn(crawler as any, 'scheduleRedrive');

        (crawler as any).driveIngest();
        await (crawler as any).ingestPromise;
        await new Promise(resolve => setImmediate(resolve));

        expect(redrive).not.toHaveBeenCalled();
        expect(stop).toHaveBeenCalledWith('error');
        const state = await readSyncState(db);
        expect(state.syncStatus).toBe('error');
        expect(state.lastError).toContain('The node serves another chain than this database was indexed from: block 5');
        expect(state.lastError).toContain(bare(OTHER));
    });
});

describe('MidnightCrawler orchestration', () => {
    it('counts two error records written at once as two', async () => {
        const crawler = new MidnightCrawler({} as any, { enabled: true });
        (crawler as any).db = db;
        await Promise.all([(crawler as any).recordError('first'), (crawler as any).recordError('second', false)]);
        const state = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
        expect(state?.consecutiveErrors).toBe(2);
        expect(state?.syncStatus).toBe('error');
    });

    // ========================================================================
    // Lifecycle: start
    // ========================================================================
    describe('start', () => {
        it('connects the DB and node, initializes the processor, and enters both phases', async () => {
            const provider = {
                isConnected: vi.fn().mockReturnValue(false),
                connect: vi.fn().mockResolvedValue(undefined),
                setOnReconnect: vi.fn(),
                setOnReconnectFailed: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            const catchUpSpy = vi.spyOn(crawler as any, 'catchUp').mockResolvedValue(0);
            const subscribeLiveSpy = vi.spyOn(crawler as any, 'subscribeLive').mockResolvedValue(undefined);

            await crawler.start();
            // start() fires the ingest pipeline as fire-and-forget; let microtasks flush.
            await new Promise(resolve => setImmediate(resolve));

            // The crawler connected the real in-memory DB.
            expect((crawler as any).db).toBeTruthy();
            expect(provider.connect).toHaveBeenCalled();
            expect(mockBlockProcessorConstructor).toHaveBeenCalledWith(provider);
            expect(mockProcessorInit).toHaveBeenCalled();
            expect(catchUpSpy).toHaveBeenCalled();
            expect(subscribeLiveSpy).toHaveBeenCalled();

            await crawler.stop();
        });

        it('skips reconnecting an already-connected node and does not subscribe live after shutdown during catch-up', async () => {
            const provider = {
                isConnected: vi.fn().mockReturnValue(true),
                connect: vi.fn().mockResolvedValue(undefined),
                setOnReconnect: vi.fn(),
                setOnReconnectFailed: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            vi.spyOn(crawler as any, 'catchUp').mockImplementation(async () => {
                (crawler as any).isRunning = false;
                return 0;
            });
            const subscribeLiveSpy = vi.spyOn(crawler as any, 'subscribeLive').mockResolvedValue(undefined);

            await crawler.start();
            await new Promise(resolve => setImmediate(resolve));

            expect(provider.connect).not.toHaveBeenCalled();
            expect(subscribeLiveSpy).not.toHaveBeenCalled();
        });

        it('does nothing when start is called while the crawler is already running', async () => {
            const provider = {
                isConnected: vi.fn(),
                connect: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});

            try {
                (crawler as any).isRunning = true;
                await crawler.start();

                expect(provider.connect).not.toHaveBeenCalled();
                expect(mockBlockProcessorConstructor).not.toHaveBeenCalled();
                expect(warnSpy).toHaveBeenCalledWith('Already running');
            } finally {
                warnSpy.mockRestore();
            }
        });

        it('start() registers a reconnect handler that re-drives ingestion', async () => {
            // Reconnect handling is registered in start() before the pipeline
            // is driven, so a drop during the initial catch-up recovers.
            let reconnectCallback: (() => Promise<void>) | undefined;
            const provider = {
                isConnected: vi.fn().mockReturnValue(true),
                setOnReconnect: vi.fn().mockImplementation((cb: () => Promise<void>) => { reconnectCallback = cb; }),
                setOnReconnectFailed: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            // Stub the pipeline driver so start() wires the handlers without
            // running the real (mocked) crawl.
            const driveSpy = vi.spyOn(crawler as any, 'driveIngest').mockImplementation(() => {});

            await crawler.start();
            expect(provider.setOnReconnect).toHaveBeenCalledTimes(1);
            expect(provider.setOnReconnectFailed).toHaveBeenCalledTimes(1);
            expect(reconnectCallback).toBeDefined();

            // The provider goes on reconnecting after it gave this signal, and the stored text says so.
            const error = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            try {
                provider.setOnReconnectFailed.mock.calls[0][0]();
                await vi.waitFor(async () => expect(await readSyncState(db)).toMatchObject({ syncStatus: 'error', lastError: 'Node unreachable, reconnecting continues' }));
            } finally {
                error.mockRestore();
            }
            expect(driveSpy).toHaveBeenCalledTimes(1); // initial drive

            // A reconnect re-drives ingestion (which re-runs catch-up + subscribe).
            driveSpy.mockClear();
            await reconnectCallback!();
            expect(driveSpy).toHaveBeenCalledTimes(1);
        });

        it('coalesces a reconnect that fires during an active pipeline into a re-drive (no silent stall)', async () => {
            let reconnectCallback: (() => Promise<void>) | undefined;
            const provider = {
                isConnected: vi.fn().mockReturnValue(true),
                setOnReconnect: vi.fn().mockImplementation((cb: () => Promise<void>) => { reconnectCallback = cb; }),
                setOnReconnectFailed: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });

            // First pipeline stays in-flight until we reject it; the coalesced
            // re-drive resolves. Spy the driver, not driveIngest, so the real
            // ingestActive/pendingRedrive coalescing runs.
            let rejectPipeline1: (err: Error) => void = () => {};
            const pipeline1 = new Promise<void>((_, reject) => { rejectPipeline1 = reject; });
            const pipelineSpy = vi.spyOn(crawler as any, 'runIngestPipeline')
                .mockReturnValueOnce(pipeline1)
                .mockResolvedValue(undefined);

            await crawler.start();
            expect(pipelineSpy).toHaveBeenCalledTimes(1); // initial drive, ingestActive=true

            // Reconnect fires WHILE the first pipeline is still unwinding -> coalesced.
            await reconnectCallback!();
            expect(pipelineSpy).toHaveBeenCalledTimes(1);

            // The interrupted pipeline ends with the provider's error for a closed socket; isRunning
            // stays true and the coalesced re-drive must now fire, so the crawler
            // does not sit connected-but-idle.
            rejectPipeline1(new Error('Connection closed'));
            await new Promise(r => setImmediate(r));
            await new Promise(r => setImmediate(r));
            expect(pipelineSpy).toHaveBeenCalledTimes(2);

            await crawler.stop();
        });

        it('drives the pipeline again after a transient failure instead of going idle', async () => {
            vi.useFakeTimers();
            try {
                const provider = { isConnected: vi.fn().mockReturnValue(true), setOnReconnect: vi.fn(), setOnReconnectFailed: vi.fn() };
                const crawler = new MidnightCrawler(provider as any, { enabled: true });
                const recordSpy = vi.spyOn(crawler as any, 'recordError').mockResolvedValue(undefined);
                const pipelineSpy = vi.spyOn(crawler as any, 'runIngestPipeline')
                    .mockRejectedValueOnce(new Error('RPC timeout: chain_getFinalizedHead (30000ms)'))
                    .mockResolvedValue(undefined);

                await crawler.start();
                await vi.advanceTimersByTimeAsync(0);
                expect(crawler.isActive()).toBe(true);
                expect(recordSpy).toHaveBeenCalledWith(expect.stringContaining('RPC timeout'), false);
                expect(pipelineSpy).toHaveBeenCalledTimes(1);

                await vi.advanceTimersByTimeAsync(30_000);
                expect(pipelineSpy).toHaveBeenCalledTimes(2);
                await crawler.stop();
            } finally {
                vi.useRealTimers();
            }
        });

        it('marks the sync errored and reports itself inactive on a permanent failure', async () => {
            const provider = { isConnected: vi.fn().mockReturnValue(true), setOnReconnect: vi.fn(), setOnReconnectFailed: vi.fn() };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            const recordSpy = vi.spyOn(crawler as any, 'recordError').mockResolvedValue(undefined);
            vi.spyOn(crawler as any, 'runIngestPipeline').mockRejectedValueOnce(new Error('unsupported metadata representation'));
            const errSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            try {
                await crawler.start();
                await new Promise(r => setImmediate(r));
                expect(crawler.isActive()).toBe(false);
                expect(recordSpy).toHaveBeenCalledWith('unsupported metadata representation');
            } finally {
                errSpy.mockRestore();
            }
        });
    });

    // ========================================================================
    // Lifecycle: stop
    // ========================================================================
    describe('stop', () => {
        it('unsubscribes and marks sync state as stopped', async () => {
            await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5 });
            const provider = {
                unsubscribeFinalizedHeads: vi.fn().mockResolvedValue(true)
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).subscriptionId = 'sub-1';

            await crawler.stop();

            expect(provider.unsubscribeFinalizedHeads).toHaveBeenCalledWith('sub-1');
            expect((crawler as any).subscriptionId).toBeNull();

            // Behavioral: the SINGLETON row was actually flipped to 'stopped'.
            const row = await readSyncState(db);
            expect(row.syncStatus).toBe('stopped');
        });

        it('stops cleanly even when no live subscription exists', async () => {
            await setSyncState(db, { syncStatus: 'synced' });
            const provider = {
                unsubscribeFinalizedHeads: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;

            await crawler.stop();

            expect(provider.unsubscribeFinalizedHeads).not.toHaveBeenCalled();
            const row = await readSyncState(db);
            expect(row.syncStatus).toBe('stopped');
        });

        it('waits for the in-flight pipeline before unsubscribing (a reindex must not roll back under a persist)', async () => {
            const provider = {
                isConnected: vi.fn().mockReturnValue(true),
                setOnReconnect: vi.fn(),
                setOnReconnectFailed: vi.fn(),
                unsubscribeFinalizedHeads: vi.fn().mockResolvedValue(true)
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            let finishPipeline: () => void = () => {};
            const pipeline = new Promise<void>(resolve => { finishPipeline = resolve; });
            vi.spyOn(crawler as any, 'runIngestPipeline').mockReturnValueOnce(pipeline);
            await crawler.start();
            (crawler as any).subscriptionId = 'sub-1';

            let stopped = false;
            const stopping = crawler.stop().then(() => { stopped = true; });
            await new Promise(r => setImmediate(r));
            expect(stopped).toBe(false); // still persisting: stop() holds
            expect(provider.unsubscribeFinalizedHeads).not.toHaveBeenCalled();
            finishPipeline();
            await stopping;
            expect(stopped).toBe(true);
            expect(provider.unsubscribeFinalizedHeads).toHaveBeenCalledWith('sub-1');
        });

        it('ends within its deadline when the background passes and the node hang', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            try {
                await setSyncState(db, { syncStatus: 'synced' });
                const never = new Promise<never>(() => {});
                const provider = { unsubscribeFinalizedHeads: vi.fn().mockReturnValue(never) };
                const crawler = new MidnightCrawler(provider as any, { enabled: true });
                (crawler as any).db = db;
                (crawler as any).subscriptionId = 'sub-1';
                (crawler as any).decoder = { stop: () => never };
                (crawler as any).supplement = { stop: () => never };
                (crawler as any).ingestPromise = never;

                let stopped = false;
                const stopping = crawler.stop().then(() => { stopped = true; });
                await vi.advanceTimersByTimeAsync(29_000);
                expect(stopped).toBe(false);
                await vi.advanceTimersByTimeAsync(1_000);
                await vi.advanceTimersByTimeAsync(10);
                expect(provider.unsubscribeFinalizedHeads).toHaveBeenCalledWith('sub-1');
                expect(stopped).toBe(false);
                await vi.advanceTimersByTimeAsync(5_000);
                await vi.waitFor(() => expect(stopped).toBe(true));
                await stopping;
                expect((await readSyncState(db)).syncStatus).toBe('stopped');
            } finally {
                vi.useRealTimers();
            }
        });

        it('swallows unsubscribe and DB errors during stop', async () => {
            const provider = {
                unsubscribeFinalizedHeads: vi.fn().mockRejectedValue(new Error('unsubscribe failed'))
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            // db.run rejects (simulates a closed DB); stop() must swallow it.
            (crawler as any).db = { run: vi.fn().mockRejectedValue(new Error('db closed')) };
            (crawler as any).subscriptionId = 'sub-1';

            await expect(crawler.stop()).resolves.toBeUndefined();
            expect((crawler as any).subscriptionId).toBeNull();
        });
    });

    // ========================================================================
    // Phase 1: Catch-Up
    // ========================================================================
    describe('catchUp', () => {
        it('catches up over finalized blocks and updates progress in SyncState', async () => {
            const provider = nodeWithHead(2);
            const crawler = runningCrawler(provider, { batchSize: 10 });

            // lastIndexedHeight 0 with a non-null hash → catch-up resumes at height 1.
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0' });

            // Spy the batch retry shim so we can assert the height ranges requested.
            const fetchSpy = vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry')
                .mockImplementation(async (...args: any[]) => preparedBlocks(args[0] as number[]));
            mockProcessorPersistPreparedBlock.mockResolvedValue({
                blockHeight: 1,
                blockHash: '0x1',
                transactionCount: 1,
                processingTimeMs: 5
            });

            await expect((crawler as any).catchUp()).resolves.toBe(2);

            expect(provider.getFinalizedHead).toHaveBeenCalled();
            expect(provider.getHeader).toHaveBeenCalledWith('0x2');
            // First (and only) batch should cover heights [1, 2].
            expect(fetchSpy).toHaveBeenCalledWith([1, 2]);
            expect(mockProcessorPersistPreparedBlock).toHaveBeenCalledTimes(2);
            expect((crawler as any).isCatchingUp).toBe(false);

            // Behavioral: SyncState was advanced to the finalized tip during catch-up.
            const row = await readSyncState(db);
            expect(Number(row.chainHeight)).toBe(2);
            expect(Number(row.lastFinalizedHeight)).toBe(2);
            expect(row.lastFinalizedHash).toBe('2');
            expect(row.syncStatus).toBe('synced');
        });

        it('returns early from catch-up when already synced past the finalized head', async () => {
            const provider = nodeWithHead(2);
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;

            // Already indexed up to height 5 (> finalized head 2).
            await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: '5' });

            await expect((crawler as any).catchUp()).resolves.toBe(0);
            expect((crawler as any).isCatchingUp).toBe(false);

            // No progress write happened: SyncState unchanged.
            const row = await readSyncState(db);
            expect(row.syncStatus).toBe('synced');
            expect(Number(row.lastIndexedHeight)).toBe(5);
        });

        it('always clears catch-up mode when finalized head lookup throws', async () => {
            const provider = {
                getFinalizedHead: vi.fn().mockRejectedValue(new Error('rpc down')),
                getHeader: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: null });

            await expect((crawler as any).catchUp()).rejects.toThrow('rpc down');
            expect((crawler as any).isCatchingUp).toBe(false);
        });

        it('stops catch-up after repeated block-processing errors exceed the circuit breaker threshold', async () => {
            const provider = nodeWithHead(1);
            const crawler = runningCrawler(provider);
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: null });

            // The breaker reads consecutiveErrors through getSyncState after recordError.
            const getSyncStateSpy = vi.spyOn(crawler as any, 'getSyncState');
            getSyncStateSpy
                .mockResolvedValueOnce({ lastIndexedHeight: 0, lastIndexedHash: 'aa' })
                .mockResolvedValueOnce({ consecutiveErrors: 11 });
            const fetchSpy = vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry').mockRejectedValue(new Error('Request timeout'));
            const recordErrorSpy = vi.spyOn(crawler as any, 'recordError').mockResolvedValue(undefined);
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});

            try {
                await expect((crawler as any).catchUp()).resolves.toBe(0);
                // Past the breaker the batch is not queued again, and the index reports the stop.
                expect(fetchSpy).toHaveBeenCalledTimes(1);
                expect(recordErrorSpy).toHaveBeenCalledExactlyOnceWith('Request timeout');
                expect((await readSyncState(db)).syncStatus).toBe('error');
                expect(errorSpy).toHaveBeenCalledWith('Too many consecutive errors, stopping catch-up');
            } finally {
                errorSpy.mockRestore();
            }
        });

        it('below the breaker threshold re-queues a failed batch once, then stops catch-up with status error', async () => {
            const provider = nodeWithHead(1);
            const crawler = runningCrawler(provider);
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: null });

            const getSyncStateSpy = vi.spyOn(crawler as any, 'getSyncState');
            getSyncStateSpy
                .mockResolvedValueOnce({ lastIndexedHeight: 0, lastIndexedHash: 'aa' })
                .mockResolvedValueOnce({ consecutiveErrors: 2 })
                .mockResolvedValueOnce({ consecutiveErrors: 3 });
            const fetchSpy = vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry').mockRejectedValue(new Error('Request timeout'));
            const recordErrorSpy = vi.spyOn(crawler as any, 'recordError').mockResolvedValue(undefined);
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});

            try {
                await expect((crawler as any).catchUp()).resolves.toBe(0);
                expect(fetchSpy).toHaveBeenCalledTimes(2);
                expect(recordErrorSpy).toHaveBeenCalledTimes(2);
                expect(warnSpy).toHaveBeenCalledWith('Re-queueing batch 1-1 for a final retry');
                expect(errorSpy).toHaveBeenCalledWith('Batch 1-1 failed after retry; stopping catch-up to avoid index gaps');
                expect(errorSpy).not.toHaveBeenCalledWith('Too many consecutive errors, stopping catch-up');
                const sync = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
                expect(sync?.syncStatus).toBe('error');
            } finally {
                errorSpy.mockRestore();
                warnSpy.mockRestore();
            }
        });

        // A prefetched batch can reject while an earlier one is persisted, before anything awaits it.
        // The pipeline still completes and reports the failure through the queue.
        it('leaves no unhandled rejection when a prefetched batch fails mid-loop', async () => {
            const provider = nodeWithHead(4);
            const crawler = runningCrawler(provider, { rpcBatchSize: 1, fetchConcurrency: 4 });
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });

            // Height 1 resolves slowly; heights 2 and up reject while the loop
            // is still busy with 1, which is exactly the window.
            let releaseFirst: (v: any) => void = () => undefined;
            vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry')
                .mockImplementation(async (...args: any[]) => {
                    const heights = args[0] as number[];
                    if (heights[0] === 1) {
                        return new Promise(resolve => { releaseFirst = () => resolve(preparedBlocks(heights)); });
                    }
                    throw new Error('RPC timeout: chain_getBlockHash (30000ms)');
                });
            persistEveryBlock();

            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => unhandled.push(reason);
            process.on('unhandledRejection', onUnhandled);
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
            try {
                const run = (crawler as any).catchUp();
                // Let the siblings reject while height 1 is still outstanding.
                await new Promise(resolve => setImmediate(resolve));
                await new Promise(resolve => setImmediate(resolve));
                releaseFirst(undefined);
                await run;
                await new Promise(resolve => setImmediate(resolve));
            } finally {
                process.off('unhandledRejection', onUnhandled);
                errorSpy.mockRestore();
                warnSpy.mockRestore();
            }

            // The check means something only when the prefetched batches ran.
            expect((crawler as any).fetchBlockBatchWithRetry.mock.calls.length).toBeGreaterThanOrEqual(4);
            expect(unhandled).toEqual([]);
        });

        // A run starts where the cursor stopped, so progress relative to the run would drop on every restart.
        // It is measured against the chain, like the other fields of the row.
        it('reports syncProgress against the chain, not against the run', async () => {
            const provider = nodeWithHead(100); // tip 100
            const crawler = runningCrawler(provider, { rpcBatchSize: 1, fetchConcurrency: 1, batchSize: 1 });
            // Resume at 90: a run-relative figure would read ~9% at height 91.
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 90, lastIndexedHash: '5a', consecutiveErrors: 0 });

            vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry')
                .mockImplementation(async (...args: any[]) => preparedBlocks(args[0] as number[]));
            persistEveryBlock();

            const progress: number[] = [];
            const originalRun: (...args: any[]) => Promise<unknown> = db.run.bind(db);
            const spy = vi.spyOn(db, 'run').mockImplementation(async (...args: any[]) => {
                const data = (args[0] as any)?.UPDATE?.data;
                if (data && data.syncProgress !== undefined) progress.push(Number(data.syncProgress));
                return originalRun(...args);
            });
            try {
                await (crawler as any).catchUp();
            } finally {
                spy.mockRestore();
            }

            // Height 91 of a 100-block chain is 91%, not 9% of a ten-block run.
            expect(progress.length).toBeGreaterThan(0);
            expect(progress[0]).toBeGreaterThan(80);
            expect(progress.every(p => p <= 100)).toBe(true);
        });

        it('re-queues a failed batch once and persists every height without gaps', async () => {
            const provider = nodeWithHead(3);
            // rpcBatchSize 1 → one batch per height; concurrency 1 keeps the
            // submission order deterministic.
            const crawler = runningCrawler(provider, { rpcBatchSize: 1, fetchConcurrency: 1 });
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });

            // Height 2 fails once (transient outage), then succeeds on the re-queue.
            let failedOnce = false;
            vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry')
                .mockImplementation(async (...args: any[]) => {
                    const heights = args[0] as number[];
                    if (heights[0] === 2 && !failedOnce) {
                        failedOnce = true;
                        throw new Error('Request timeout');
                    }
                    return preparedBlocks(heights);
                });
            persistEveryBlock();
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});

            try {
                await expect((crawler as any).catchUp()).resolves.toBe(3);

                // All three heights persisted, strictly in order, nothing skipped.
                const persisted = mockProcessorPersistPreparedBlock.mock.calls.map(c => (c[0] as any).height);
                expect(persisted).toEqual([1, 2, 3]);
            } finally {
                errorSpy.mockRestore();
                warnSpy.mockRestore();
            }
        });

        it('counts a block once when its batch is fetched again, and names a run that ended early', async () => {
            const provider = nodeWithHead(3);
            const crawler = runningCrawler(provider, { rpcBatchSize: 3, fetchConcurrency: 1 });
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });

            // The second fetch of the batch answers block 1 as already indexed, as the processor does.
            let fetches = 0;
            vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry').mockImplementation(async (...args: any[]) => {
                const blocks = preparedBlocks(args[0] as number[]);
                if (++fetches > 1) blocks[0] = { blockHash: '0x1', height: 1, fetchStartedAt: Date.now(), alreadyIndexed: true };
                return blocks;
            });
            let failures = 1;
            mockProcessorPersistPreparedBlock.mockImplementation(async (prep) => {
                if (prep.height === 2 && failures-- > 0) throw new Error('Request timeout');
                return { blockHeight: prep.height, blockHash: prep.blockHash, transactionCount: 0, processingTimeMs: 1 };
            });
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
            const infoSpy = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
            const closingLines = () => infoSpy.mock.calls.map(call => String(call[0])).filter(line => /^Catch-up (complete|ended)/.test(line));

            try {
                await expect((crawler as any).catchUp()).resolves.toBe(3);
                expect(closingLines()).toEqual([expect.stringMatching(/^Catch-up complete: 3 blocks in /)]);

                // Block 2 fails on both tries: the run ends below the finalized head.
                infoSpy.mockClear();
                fetches = 0;
                failures = 2;
                await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });
                await expect((crawler as any).catchUp()).resolves.toBe(1);
                expect(closingLines()).toEqual([expect.stringMatching(/^Catch-up ended at height 1 of 3: 1 blocks in /)]);
                expect((await readSyncState(db)).syncStatus).toBe('error');
            } finally {
                errorSpy.mockRestore();
                warnSpy.mockRestore();
                infoSpy.mockRestore();
            }
        });

        it('stops catch-up instead of skipping a range when the re-queued batch fails again, and keeps the failure retryable', async () => {
            const provider = nodeWithHead(3);
            const crawler = runningCrawler(provider, { rpcBatchSize: 1, fetchConcurrency: 1 });
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });

            // Height 2 fails on every attempt.
            vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry')
                .mockImplementation(async (...args: any[]) => {
                    const heights = args[0] as number[];
                    if (heights[0] === 2) throw new Error('Request timeout');
                    return preparedBlocks(heights);
                });
            persistEveryBlock();
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});

            try {
                // Only height 1 makes it; the failed range is NEVER jumped over.
                await expect((crawler as any).catchUp()).resolves.toBe(1);

                const persisted = mockProcessorPersistPreparedBlock.mock.calls.map(c => (c[0] as any).height);
                expect(persisted).toEqual([1]);
                expect(errorSpy).toHaveBeenCalledWith(
                    'Batch 2-2 failed after retry; stopping catch-up to avoid index gaps'
                );

                // The run is marked as errored so operators see the stall.
                const row = await readSyncState(db);
                expect(row.syncStatus).toBe('error');
                // A node outage is no poison block, so the next head tries again.
                expect((crawler as any).poisonBlock).toBeNull();
            } finally {
                errorSpy.mockRestore();
                warnSpy.mockRestore();
            }
        });
    });

    // ========================================================================
    // startHeight seeding, pacing and the poison-block latch
    // ========================================================================
    describe('startHeight, pacing and poison blocks', () => {
        /** A running crawler that stores every block it fetches and indexes an anchor block by its hash. */
        function makeCrawler(config: Partial<CrawlerConfig>, provider: object) {
            const processBlockByHash = vi.fn().mockResolvedValue({ blockHeight: 0, blockHash: '0xanchor', transactionCount: 0, processingTimeMs: 1 });
            const crawler = runningCrawler(provider, config);
            (crawler as any).processor.processBlockByHash = processBlockByHash;
            persistEveryBlock();
            const fetchSpy = vi.spyOn(crawler as any, 'fetchBlockBatchWithRetry')
                .mockImplementation(async (...args: any[]) => preparedBlocks(args[0] as number[]));
            return { crawler: crawler as any, processBlockByHash, fetchSpy };
        }

        it('anchors an empty index at startHeight - 1 and catches up from startHeight', async () => {
            const provider = {
                ...nodeWithHead(502),
                getBlockHash: vi.fn().mockResolvedValue('0xanchor')
            };
            const { crawler, processBlockByHash, fetchSpy } = makeCrawler(
                { startHeight: 500, rpcBatchSize: 10, fetchConcurrency: 1 }, provider
            );
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: null });

            await expect(crawler.catchUp()).resolves.toBe(3);

            // The anchor goes in BY HASH: it is the one block indexed without a parent.
            expect(provider.getBlockHash).toHaveBeenCalledWith(499);
            expect(processBlockByHash).toHaveBeenCalledWith('0xanchor');
            expect(fetchSpy).toHaveBeenCalledWith([500, 501, 502]);
        });

        it.each([
            ['no start height', {}],
            ['start height 0', { startHeight: 0 }],
            ['start height 1', { startHeight: 1 }]
        ])('an empty index with %s anchors at block 1 and catches up from block 2, never from genesis', async (_name, config) => {
            const provider = {
                ...nodeWithHead(4),
                getBlockHash: vi.fn().mockResolvedValue('0xone')
            };
            const { crawler, processBlockByHash, fetchSpy } = makeCrawler(
                { ...config, rpcBatchSize: 10, fetchConcurrency: 1 }, provider
            );
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: null });

            await expect(crawler.catchUp()).resolves.toBe(3);

            expect(provider.getBlockHash).toHaveBeenCalledWith(1);
            expect(processBlockByHash).toHaveBeenCalledWith('0xone');
            expect(fetchSpy).toHaveBeenCalledWith([2, 3, 4]);
        });

        it('a block batch the node refuses as a whole is fetched in halves, never again at the same size', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            const asked: number[][] = [];
            (crawler as any).processor = {
                fetchBlockBatch: vi.fn(async (heights: number[]) => {
                    asked.push(heights);
                    // The node's limit lets two blocks through per frame.
                    if (heights.length > 2) throw new RpcBatchRefusedError(-32011, 'RPC batch refused -32011: The batch response was too large');
                    return heights.map(height => ({ height }));
                })
            };
            const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
            try {
                const blocks = await (crawler as any).fetchBlockBatchWithRetry([10, 11, 12, 13, 14]);
                expect(blocks.map((b: any) => b.height)).toEqual([10, 11, 12, 13, 14]);
                expect(asked).toEqual([[10, 11, 12, 13, 14], [10, 11, 12], [10, 11], [12], [13, 14]]);
            } finally {
                warn.mockRestore();
            }
        });

        it('a single block the node refuses twice fails: there is nothing left to halve', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).processor = {
                fetchBlockBatch: vi.fn(async () => { throw new RpcBatchRefusedError(-32011, 'RPC batch refused -32011: The batch response was too large'); })
            };
            const error = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            try {
                await expect((crawler as any).fetchBlockBatchWithRetry([10])).rejects.toBeInstanceOf(RpcBatchRefusedError);
                expect((crawler as any).processor.fetchBlockBatch).toHaveBeenCalledTimes(2);
            } finally {
                error.mockRestore();
            }
        });

        it('a single block that the refusal of another frame ended is asked once more and stored', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            const fetchBlockBatch = vi.fn()
                .mockRejectedValueOnce(new RpcBatchRefusedError(-32011, 'RPC batch refused -32011: The batch response was too large'))
                .mockImplementation(async (heights: number[]) => heights.map(height => ({ height })));
            (crawler as any).processor = { fetchBlockBatch };

            const blocks = await (crawler as any).fetchBlockBatchWithRetry([10]);

            expect(blocks.map((b: any) => b.height)).toEqual([10]);
            expect(fetchBlockBatch.mock.calls).toEqual([[[10]], [[10]]]);
        });

        it('refuses to anchor above the finalized head', async () => {
            const provider = {
                ...nodeWithHead(100),
                getBlockHash: vi.fn().mockResolvedValue('0xanchor')
            };
            const { crawler, processBlockByHash, fetchSpy } = makeCrawler(
                { startHeight: 105, rpcBatchSize: 10, fetchConcurrency: 1 }, provider
            );
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: null });

            await expect(crawler.catchUp()).resolves.toBe(0);

            // Anchor 104 is parentless: writing it unfinalized would go undetected on a revert.
            expect(provider.getBlockHash).not.toHaveBeenCalled();
            expect(processBlockByHash).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
        });

        it('ignores startHeight once the index holds blocks (a restart resumes at the cursor)', async () => {
            const provider = {
                ...nodeWithHead(2),
                getBlockHash: vi.fn()
            };
            const { crawler, processBlockByHash, fetchSpy } = makeCrawler(
                { startHeight: 500, rpcBatchSize: 10, fetchConcurrency: 1 }, provider
            );
            await seedBlock(db, 1, { hash: '0xone' });
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: null });

            await expect(crawler.catchUp()).resolves.toBe(3);

            expect(provider.getBlockHash).not.toHaveBeenCalled();
            expect(processBlockByHash).not.toHaveBeenCalled();
            expect(fetchSpy).toHaveBeenCalledWith([0, 1, 2]);
        });

        it('holds catch-up at maxBlocksPerSecond and runs unthrottled without it', async () => {
            const provider = nodeWithHead(3);
            const paced = makeCrawler({ maxBlocksPerSecond: 10, rpcBatchSize: 10, fetchConcurrency: 1 }, provider);
            const sleep = vi.fn().mockResolvedValue(undefined);
            paced.crawler.sleep = sleep;
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0' });

            await expect(paced.crawler.catchUp()).resolves.toBe(3);

            // 10 blocks/s: every persisted block owes the pipeline another ~100 ms.
            const waits = sleep.mock.calls.map((c: any[]) => c[0] as number);
            expect(waits).toHaveLength(3);
            expect(waits.every((ms: number) => ms > 0)).toBe(true);
            expect(waits[2]).toBeGreaterThan(waits[0]);

            const free = makeCrawler({ rpcBatchSize: 10, fetchConcurrency: 1 }, provider);
            const freeSleep = vi.fn().mockResolvedValue(undefined);
            free.crawler.sleep = freeSleep;
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0' });

            await expect(free.crawler.catchUp()).resolves.toBe(3);
            expect(freeSleep).not.toHaveBeenCalled();
        });

        it('latches a deterministically failing block instead of retrying it on every head', async () => {
            const provider = nodeWithHead(3);
            const { crawler, fetchSpy } = makeCrawler({ rpcBatchSize: 1, fetchConcurrency: 1 }, provider);
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });

            // Permanent, not transient: the block itself does not index.
            fetchSpy.mockImplementation(async (...args: any[]) => {
                const heights = args[0] as number[];
                if (heights[0] === 2) throw new Error('Invalid runtime specVersion for block 2');
                return preparedBlocks(heights);
            });
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});

            try {
                await expect(crawler.catchUp()).resolves.toBe(1);
                expect(crawler.poisonBlock).toEqual({
                    height: 2,
                    message: 'Invalid runtime specVersion for block 2'
                });
                expect((await readSyncState(db)).syncStatus).toBe('error');

                // A second pass costs nothing: no fetch, no status churn.
                const callsAfterFirst = fetchSpy.mock.calls.length;
                await expect(crawler.catchUp()).resolves.toBe(0);
                expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
                expect((await readSyncState(db)).syncStatus).toBe('error');
            } finally {
                errorSpy.mockRestore();
            }
        });

        it('runs one catch-up at a time: a second call joins the one in flight instead of persisting the range twice', async () => {
            let releaseHead!: (hash: string) => void;
            const provider = {
                getFinalizedHead: vi.fn().mockImplementation(() => new Promise<string>(resolve => { releaseHead = resolve; })),
                getHeader: vi.fn().mockResolvedValue({ number: '0x3' })
            };
            const { crawler, fetchSpy } = makeCrawler({ rpcBatchSize: 8, fetchConcurrency: 1 }, provider);
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });

            const first = crawler.catchUp();
            const second = crawler.catchUp();
            expect(second).toBe(first);
            expect((crawler as any).isCatchingUp).toBe(true);

            // The run reads the cursor first; the head lookup is the second step.
            await vi.waitFor(() => expect(provider.getFinalizedHead).toHaveBeenCalledTimes(1));
            releaseHead('0x3');
            await expect(first).resolves.toBe(3);
            await expect(second).resolves.toBe(3);

            // One head lookup, one fetch, every height persisted exactly once, nothing latched.
            expect(provider.getFinalizedHead).toHaveBeenCalledTimes(1);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(mockProcessorPersistPreparedBlock.mock.calls.map(c => c[0].height)).toEqual([1, 2, 3]);
            expect(crawler.poisonBlock).toBeNull();
            expect((crawler as any).catchUpInFlight).toBeNull();
            expect((crawler as any).isCatchingUp).toBe(false);

            // Once both settled, the next call is a run of its own again.
            provider.getFinalizedHead.mockResolvedValue('0x3');
            await crawler.catchUp();
            expect(provider.getFinalizedHead).toHaveBeenCalledTimes(2);
        });

        it('shares the gap catch-up between a live head arriving as the subscription opens and the pipeline (no twin over the same range)', async () => {
            // The node's first finalized head is 4 while the index sits at 0:
            // the pipeline's first pass reaches 2, the head handler sees the gap
            // and the pipeline's second pass starts within the same tick.
            let liveCallback: ((header: any) => Promise<void>) | undefined;
            const provider = {
                getFinalizedHead: vi.fn().mockResolvedValueOnce('0x2').mockResolvedValue('0x4'),
                getHeader: vi.fn().mockImplementation(async (hash: string) => ({ number: hash })),
                subscribeFinalizedHeads: vi.fn().mockImplementation(async (callback: (header: any) => Promise<void>) => {
                    liveCallback = callback;
                    // Like the node: the current head is delivered at once, not awaited.
                    void callback({ number: '0x4', parentHash: '0x3', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });
                    return 'sub-1';
                })
            };
            const { crawler, fetchSpy } = makeCrawler({ rpcBatchSize: 8, fetchConcurrency: 1 }, provider);
            await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, lastIndexedHash: '0', consecutiveErrors: 0 });
            // The mocked persist advances the cursor as the real one does.
            mockProcessorPersistPreparedBlock.mockImplementation(async (prep) => {
                await db.run(cds.ql.UPDATE.entity(SyncState).set({ lastIndexedHeight: prep.height, lastIndexedHash: prep.blockHash }).where({ ID: 'SINGLETON' }));
                return { blockHeight: prep.height, blockHash: prep.blockHash, transactionCount: 0, processingTimeMs: 1 };
            });

            await (crawler as any).runIngestPipeline();
            await (crawler as any).liveProcessing;

            expect(liveCallback).toBeDefined();
            expect(fetchSpy.mock.calls.map(c => c[0])).toEqual([[1, 2], [3, 4]]);
            expect(mockProcessorPersistPreparedBlock.mock.calls.map(c => c[0].height)).toEqual([1, 2, 3, 4]);
            expect(crawler.poisonBlock).toBeNull();
            const row = await readSyncState(db);
            expect(Number(row.lastIndexedHeight)).toBe(4);
            expect(row.syncStatus).not.toBe('error');
        });

        it('tracks the chain but indexes nothing while a block is latched', async () => {
            const { crawler } = makeCrawler({}, {});
            crawler.poisonBlock = { height: 7, message: 'Invalid runtime specVersion for block 7' };
            await setSyncState(db, { syncStatus: 'error', lastIndexedHeight: 6, lastIndexedHash: '6', chainHeight: 6 });

            const catchUpSpy = vi.spyOn(crawler, 'catchUp');
            const processSpy = vi.spyOn(crawler, 'processBlockWithRetry');

            await crawler.processLiveBlock({ number: '0x14', parentHash: '0x13', digest: { logs: [] } }, 20);

            expect(catchUpSpy).not.toHaveBeenCalled();
            expect(processSpy).not.toHaveBeenCalled();
            // The operator still sees the chain moving away from the stalled index.
            expect(Number((await readSyncState(db)).chainHeight)).toBe(20);
        });

        it('routes a live head on an empty index through catch-up', async () => {
            const { crawler } = makeCrawler({ startHeight: 105 }, {});
            await setSyncState(db, { syncStatus: 'syncing', lastIndexedHeight: 0, lastIndexedHash: null, chainHeight: 0 });

            const catchUpSpy = vi.spyOn(crawler, 'catchUp').mockResolvedValue(0);
            const processSpy = vi.spyOn(crawler, 'processBlockWithRetry');

            // Head 106 has no parent in the index: the anchor has to be seeded first.
            await crawler.processLiveBlock({ number: '0x6a', parentHash: '0x69', digest: { logs: [] } }, 106);

            expect(catchUpSpy).toHaveBeenCalled();
            expect(processSpy).not.toHaveBeenCalled();
        });

        it('does not report a failed catch-up as synced when the live subscription starts', async () => {
            const provider = { subscribeFinalizedHeads: vi.fn().mockResolvedValue('sub-poison') };
            const { crawler } = makeCrawler({}, provider);
            await setSyncState(db, { syncStatus: 'error', lastIndexedHeight: 1, lastIndexedHash: '1' });

            await crawler.subscribeLive();

            expect((await readSyncState(db)).syncStatus).toBe('error');
        });
    });

    // ========================================================================
    // Phase 2: Live Subscription
    // ========================================================================
    describe('subscribeLive', () => {
        it('subscribes live and processes live blocks', async () => {
            let liveCallback: ((header: any) => Promise<void>) | undefined;
            const provider = {
                subscribeFinalizedHeads: vi.fn().mockImplementation(async (callback: (header: any) => Promise<void>) => {
                    liveCallback = callback;
                    return 'sub-1';
                }),
                getBlockHash: vi.fn().mockResolvedValue('0x2hash')
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;
            (crawler as any).startTime = Date.now() - 1000;

            const checkForReorgSpy = vi.spyOn(crawler as any, 'checkForReorg').mockResolvedValue(null);
            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: '2hash', lastIndexedHeight: 1 });
            const processSpy = vi.spyOn(crawler as any, 'processBlockWithRetry').mockResolvedValue({
                blockHeight: 2,
                blockHash: '0x2hash',
                transactionCount: 3,
                processingTimeMs: 7
            });

            await (crawler as any).subscribeLive();
            expect(provider.subscribeFinalizedHeads).toHaveBeenCalledTimes(1);
            expect((crawler as any).subscriptionId).toBe('sub-1');

            // subscribeLive set syncStatus='synced' on the real DB.
            expect((await readSyncState(db)).syncStatus).toBe('synced');

            await liveCallback!({ number: '0x2', parentHash: '0x1', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });

            expect(checkForReorgSpy).toHaveBeenCalled();
            expect(processSpy).toHaveBeenCalledWith(2);
            expect((crawler as any).processing).toBe(false);
        });

        it('drops a stale live subscription before subscribing again (no double processing after a reconnect race)', async () => {
            const provider = {
                subscribeFinalizedHeads: vi.fn().mockResolvedValueOnce('sub-1').mockResolvedValueOnce('sub-2'),
                unsubscribeFinalizedHeads: vi.fn().mockResolvedValue(true)
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;
            await (crawler as any).subscribeLive();
            await (crawler as any).subscribeLive();
            expect(provider.unsubscribeFinalizedHeads).toHaveBeenCalledWith('sub-1');
            expect((crawler as any).subscriptionId).toBe('sub-2');
            await crawler.stop();
        });

        it('a head announced again below the known finalized one does not move the finalized height back', async () => {
            let liveCallback: ((header: any) => Promise<void>) | undefined;
            const provider = {
                subscribeFinalizedHeads: vi.fn().mockImplementation(async (callback: (header: any) => Promise<void>) => { liveCallback = callback; return 'sub-1'; }),
                getBlockHash: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;
            (crawler as any).startTime = Date.now() - 1000;
            await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 9, lastIndexedHash: 'nine', lastFinalizedHeight: 9, lastFinalizedHash: 'nine' });
            vi.spyOn(crawler as any, 'checkForReorg').mockResolvedValue(null);
            vi.spyOn(crawler as any, 'processBlockWithRetry').mockImplementation(async (height) => ({
                blockHeight: height, blockHash: `0x${height}`, transactionCount: 0, processingTimeMs: 0
            }));
            await (crawler as any).subscribeLive();

            await liveCallback!({ number: '0x7', parentHash: '0x6', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });
            expect(await readSyncState(db)).toMatchObject({ lastFinalizedHash: 'nine' });
            expect(Number((await readSyncState(db)).lastFinalizedHeight)).toBe(9);

            await liveCallback!({ number: '0xa', parentHash: '0x9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });
            expect(Number((await readSyncState(db)).lastFinalizedHeight)).toBe(10);
        });

        it('a head during a catch-up is fetched by one more catch-up after it, and a head during a block is queued', async () => {
            let liveCallback: ((header: any) => Promise<void>) | undefined;
            const provider = {
                subscribeFinalizedHeads: vi.fn().mockImplementation(async (callback: (header: any) => Promise<void>) => {
                    liveCallback = callback;
                    return 'sub-1';
                })
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;

            const processLiveSpy = vi.spyOn(crawler as any, 'processLiveBlock').mockResolvedValue(undefined);
            const catchUpSpy = vi.spyOn(crawler as any, 'catchUp').mockResolvedValue(0);

            await (crawler as any).subscribeLive();

            // The running catch-up read its tip before this head, so the head waits for its end.
            let endCatchUp!: () => void;
            (crawler as any).isCatchingUp = true;
            (crawler as any).catchUpInFlight = new Promise<number>((resolve) => { endCatchUp = () => resolve(0); });
            const during = liveCallback!({ number: '0x2', parentHash: '0x1', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });
            expect(catchUpSpy).not.toHaveBeenCalled();
            (crawler as any).isCatchingUp = false;
            (crawler as any).catchUpInFlight = null;
            endCatchUp();
            await during;
            expect(processLiveSpy).not.toHaveBeenCalled();
            expect(catchUpSpy).toHaveBeenCalledTimes(1);
            expect((crawler as any).processing).toBe(false);

            // During processing, blocks are queued (not dropped).
            (crawler as any).processing = true;
            await liveCallback!({ number: '0x3', parentHash: '0x2', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });
            expect((crawler as any).pendingHeights).toContain(3);
        });

        it('records transient live-processing failures and keeps retrying them past the breaker', async () => {
            let liveCallback: ((header: any) => Promise<void>) | undefined;
            const provider = {
                subscribeFinalizedHeads: vi.fn().mockImplementation(async (callback: (header: any) => Promise<void>) => {
                    liveCallback = callback;
                    return 'sub-1';
                }),
                getBlockHash: vi.fn().mockResolvedValue('0x2hash')
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;

            vi.spyOn(crawler as any, 'checkForReorg').mockResolvedValue(null);
            vi.spyOn(crawler as any, 'processBlockWithRetry').mockRejectedValue(new Error('Request timeout'));
            const recordErrorSpy = vi.spyOn(crawler as any, 'recordError').mockResolvedValue(undefined);
            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ consecutiveErrors: 11, lastIndexedHeight: 1, lastIndexedHash: '1' });
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});

            try {
                await (crawler as any).subscribeLive();

                await liveCallback!({ number: '0x2', parentHash: '0x1', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });

                expect(recordErrorSpy).toHaveBeenCalledWith('Request timeout');
                expect(errorSpy).toHaveBeenCalledWith('Live: failed to process block 2 (transient): Request timeout');
                expect((crawler as any).poisonBlock).toBeNull();
                expect((crawler as any).processing).toBe(false);

                // A block that keeps failing for another reason halts indexing at that block.
                vi.spyOn(crawler as any, 'processBlockWithRetry').mockRejectedValue(new Error('decode failed: bad payload'));
                await liveCallback!({ number: '0x2', parentHash: '0x1', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });
                expect((crawler as any).poisonBlock).toEqual({ height: 2, message: 'decode failed: bad payload' });
                expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Block 2 does not index; halting'));
            } finally {
                errorSpy.mockRestore();
            }
        });

        it('records permanent live-processing failures without tripping the breaker', async () => {
            let liveCallback: ((header: any) => Promise<void>) | undefined;
            const provider = {
                subscribeFinalizedHeads: vi.fn().mockImplementation(async (callback: (header: any) => Promise<void>) => {
                    liveCallback = callback;
                    return 'sub-1';
                }),
                getBlockHash: vi.fn().mockResolvedValue('0x2hash')
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;

            vi.spyOn(crawler as any, 'checkForReorg').mockResolvedValue(null);
            vi.spyOn(crawler as any, 'processBlockWithRetry').mockRejectedValue(new Error('Invalid block data'));
            const recordErrorSpy = vi.spyOn(crawler as any, 'recordError').mockResolvedValue(undefined);
            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ consecutiveErrors: 1, lastIndexedHeight: 1, lastIndexedHash: '1' });
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});

            try {
                await (crawler as any).subscribeLive();

                await liveCallback!({ number: '0x2', parentHash: '0x1', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });

                expect(recordErrorSpy).toHaveBeenCalledWith('Invalid block data');
                expect(errorSpy).toHaveBeenCalledWith('Live: failed to process block 2 (permanent): Invalid block data');
                expect((crawler as any).poisonBlock).toBeNull();
            } finally {
                errorSpy.mockRestore();
            }
        });

        it('catches up instead of single-block processing when the live head is ahead of the index (gap)', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;

            await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 5, lastIndexedHash: '5' });

            const catchUpSpy = vi.spyOn(crawler as any, 'catchUp').mockResolvedValue(4);
            const checkForReorgSpy = vi.spyOn(crawler as any, 'checkForReorg');
            const processSpy = vi.spyOn(crawler as any, 'processBlockWithRetry');

            // Head 10 while the index sits at 5 → gap, not a fork.
            await (crawler as any).processLiveBlock(
                { number: '0xa', parentHash: '0x9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } },
                10
            );

            expect(catchUpSpy).toHaveBeenCalled();
            expect(checkForReorgSpy).not.toHaveBeenCalled();
            expect(processSpy).not.toHaveBeenCalled();
        });

        it('handles reorgs during live processing and updates the reorg log', async () => {
            let liveCallback: ((header: any) => Promise<void>) | undefined;
            const provider = {
                setOnReconnect: vi.fn(),
                subscribeFinalizedHeads: vi.fn().mockImplementation(async (callback: (header: any) => Promise<void>) => {
                    liveCallback = callback;
                    return 'sub-1';
                }),
                getBlockHash: vi.fn()
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            (crawler as any).isRunning = true;

            // Seed a real ReorgLog row that handleReorg "created"; the live handler
            // then updates it to completed with the re-indexed count.
            await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 9, lastIndexedHash: '9' });

            const reorgLogId = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(ReorgLog).entries({
                ID: reorgLogId,
                detectedAt: new Date().toISOString(),
                forkHeight: 9,
                oldTipHash: 'old',
                newTipHash: 'new',
                blocksRolledBack: 1,
                blocksReIndexed: 0,
                status: 'in_progress'
            }));

            vi.spyOn(crawler as any, 'checkForReorg').mockResolvedValue({
                forkHeight: 9,
                oldTipHash: 'old',
                newTipHash: 'new'
            });
            const handleReorgSpy = vi.spyOn(crawler as any, 'handleReorg').mockResolvedValue(reorgLogId);
            const catchUpSpy = vi.spyOn(crawler as any, 'catchUp').mockResolvedValue(4);
            const processSpy = vi.spyOn(crawler as any, 'processBlockWithRetry').mockResolvedValue({
                blockHeight: 10,
                blockHash: '0x10',
                transactionCount: 0,
                processingTimeMs: 0
            });

            await (crawler as any).subscribeLive();

            await liveCallback!({ number: '0xa', parentHash: '0x9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });

            expect(handleReorgSpy).toHaveBeenCalled();
            expect(catchUpSpy).toHaveBeenCalled();
            expect(processSpy).not.toHaveBeenCalled();
            expect(provider.getBlockHash).not.toHaveBeenCalled();

            // Behavioral: the ReorgLog row was updated to completed with the re-index count.
            const row = await db.run(cds.ql.SELECT.one.from(ReorgLog).where({ ID: reorgLogId }));
            expect(row?.status).toBe('completed');
            expect(Number(row?.blocksReIndexed)).toBe(4);

            // A second reorg whose new branch cannot be indexed in this run closes its log as failed.
            const failedId = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(ReorgLog).entries({
                ID: failedId, detectedAt: new Date().toISOString(), forkHeight: 9, oldTipHash: 'old', newTipHash: 'new',
                blocksRolledBack: 1, blocksReIndexed: 0, status: 'in_progress'
            }));
            handleReorgSpy.mockResolvedValue(failedId);
            catchUpSpy.mockRejectedValueOnce(new Error('node went away'));
            const errorSpy = vi.spyOn(cds.log('nightgate:crawler'), 'error').mockImplementation(() => {});
            try {
                await liveCallback!({ number: '0xa', parentHash: '0x9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } });
            } finally {
                errorSpy.mockRestore();
            }
            expect((await db.run(cds.ql.SELECT.one.from(ReorgLog).where({ ID: failedId })))?.status).toBe('failed');
        });
    });

    // ========================================================================
    // Reorg detection
    // ========================================================================
    describe('checkForReorg / findForkPoint', () => {
        it('detects reorgs only when the parent hash no longer matches the indexed tip', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            // Header at tip+1 (0x2a = 42, indexed tip 41) with a diverging parent.
            const header = { number: '0x2a', parentHash: '0xold', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } };

            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: 'current', lastIndexedHeight: 41 });
            const findForkPointSpy = vi.spyOn(crawler as any, 'findForkPoint').mockResolvedValue(40);

            await expect((crawler as any).checkForReorg(header)).resolves.toEqual({
                forkHeight: 40,
                oldTipHash: 'current',
                newTipHash: 'old'
            });
            expect(findForkPointSpy).toHaveBeenCalledWith(header);

            findForkPointSpy.mockClear();
            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValueOnce({ lastIndexedHash: 'old', lastIndexedHeight: 41 });
            await expect((crawler as any).checkForReorg(header)).resolves.toBeNull();
            expect(findForkPointSpy).not.toHaveBeenCalled();
        });

        it('ignores a replayed already-indexed head whose parent matches our chain', async () => {
            // Subscription start/reconnect re-delivers finalized head 10 while
            // our index is already at 12. Its parent (block 9) is ours, so
            // this must NOT be classified as a reorg.
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;
            await seedBlock(db, 9, { hash: '0x9' });

            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: '12', lastIndexedHeight: 12 });
            const findForkPointSpy = vi.spyOn(crawler as any, 'findForkPoint');

            await expect((crawler as any).checkForReorg({
                number: '0xa', parentHash: '0x9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] }
            })).resolves.toBeNull();
            expect(findForkPointSpy).not.toHaveBeenCalled();
        });

        it('detects a fork below the tip whose parent matches but whose own block differs', async () => {
            const getBlockHash = vi.fn().mockResolvedValue('0xa-node');
            const crawler = new MidnightCrawler({ getBlockHash } as any, { enabled: true });
            (crawler as any).db = db;
            await seedBlock(db, 9, { hash: '0x9' });
            await seedBlock(db, 10, { hash: '0xa-ours' });
            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: '12', lastIndexedHeight: 12 });
            const head = { number: '0xa', parentHash: '0x9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } };

            await expect((crawler as any).checkForReorg(head)).resolves.toEqual({ forkHeight: 10, oldTipHash: '12', newTipHash: 'a-node' });
            expect(getBlockHash).toHaveBeenCalledWith(10);

            getBlockHash.mockResolvedValue('0xa-ours');
            await expect((crawler as any).checkForReorg(head)).resolves.toBeNull();
        });

        it('a head at the lowest block of an index that starts mid-chain is compared by its own hash', async () => {
            const getBlockHash = vi.fn().mockResolvedValue('0xanchor');
            const crawler = new MidnightCrawler({ getBlockHash } as any, { enabled: true });
            (crawler as any).db = db;
            await seedBlock(db, 500, { hash: '0xanchor' });
            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: 'anchor', lastIndexedHeight: 500 });
            const findForkPointSpy = vi.spyOn(crawler as any, 'findForkPoint');
            const head = { number: '0x1f4', parentHash: '0xparent-499', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] } };

            await expect((crawler as any).checkForReorg(head)).resolves.toBeNull();
            expect(getBlockHash).toHaveBeenCalledWith(500);

            getBlockHash.mockResolvedValue('0xother');
            const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
            try {
                await expect((crawler as any).checkForReorg(head)).resolves.toEqual({ forkHeight: 500, oldTipHash: 'anchor', newTipHash: 'other' });
            } finally {
                warn.mockRestore();
            }
            expect(findForkPointSpy).not.toHaveBeenCalled();
        });

        it('still detects a real fork below the tip (replayed height, diverging parent)', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;
            await seedBlock(db, 9, { hash: '0x9' });

            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: '12', lastIndexedHeight: 12 });
            const findForkPointSpy = vi.spyOn(crawler as any, 'findForkPoint').mockResolvedValue(10);

            await expect((crawler as any).checkForReorg({
                number: '0xa', parentHash: '0xforeign-9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] }
            })).resolves.toEqual({
                forkHeight: 10,
                oldTipHash: '12',
                newTipHash: 'foreign-9'
            });
            expect(findForkPointSpy).toHaveBeenCalled();
        });

        it('treats a head far ahead of the index as a gap, not a reorg', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });

            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: '5', lastIndexedHeight: 5 });
            const findForkPointSpy = vi.spyOn(crawler as any, 'findForkPoint');

            await expect((crawler as any).checkForReorg({
                number: '0xa', parentHash: '0x9', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] }
            })).resolves.toBeNull();
            expect(findForkPointSpy).not.toHaveBeenCalled();
        });

        it('never rolls back on a replayed genesis head', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;

            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: '5', lastIndexedHeight: 5 });

            await expect((crawler as any).checkForReorg({
                number: '0x0', parentHash: '0x0000', stateRoot: '', extrinsicsRoot: '', digest: { logs: [] }
            })).resolves.toBeNull();
        });

        it('does not report a reorg before any block has been indexed', async () => {
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            vi.spyOn(crawler as any, 'getSyncState').mockResolvedValue({ lastIndexedHash: null });

            await expect((crawler as any).checkForReorg({
                number: '0x2a',
                parentHash: '0xold',
                stateRoot: '',
                extrinsicsRoot: '',
                digest: { logs: [] }
            })).resolves.toBeNull();
        });

        it('finds fork points from local blocks and propagates a failed node lookup instead of reporting a fork', async () => {
            const provider = {
                getHeader: vi.fn().mockRejectedValue(new Error('header unavailable'))
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;

            // header number 0x6 (6); parent 0x5. The fork search looks for a local
            // block with hash === parentHash. Seed one so the first lookup hits.
            await seedBlock(db, 5, { hash: '0x5' });
            await expect((crawler as any).findForkPoint({
                number: '0x6',
                parentHash: '0x5',
                stateRoot: '',
                extrinsicsRoot: '',
                digest: { logs: [] }
            })).resolves.toBe(6); // height (5) + 1

            // No local block for the parent and the node lookup throws: that is
            // a transport problem, not a fork point. A rollback to "wherever the
            // RPC failed" would destroy valid data; the search fails instead.
            await db.run(cds.ql.DELETE.from(Blocks));
            await expect((crawler as any).findForkPoint({
                number: '0x6',
                parentHash: '0x5',
                stateRoot: '',
                extrinsicsRoot: '',
                digest: { logs: [] }
            })).rejects.toThrow('header unavailable');
        });

        it('refuses a header without a parent hash during the fork search', async () => {
            const provider = {
                getHeader: vi.fn().mockResolvedValue({})
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;
            await expect((crawler as any).findForkPoint({
                number: '0x6',
                parentHash: '0x5',
                stateRoot: '',
                extrinsicsRoot: '',
                digest: { logs: [] }
            })).rejects.toThrow(/No header for 0x5 during fork search/);
        });

        it('walks backward through remote headers until it finds the local fork point', async () => {
            const provider = {
                getHeader: vi.fn().mockResolvedValue({ parentHash: '0x5' })
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            (crawler as any).db = db;

            // header 0x7 (7), parent 0x6. No local block at hash 0x6, so it walks one
            // step back via the node header (parentHash 0x5) and finds local block 0x5.
            await seedBlock(db, 5, { hash: '0x5' });
            await expect((crawler as any).findForkPoint({
                number: '0x7',
                parentHash: '0x6',
                stateRoot: '',
                extrinsicsRoot: '',
                digest: { logs: [] }
            })).resolves.toBe(6);
            expect(provider.getHeader).toHaveBeenCalledWith('0x6');
        });

        it('refuses a fork point deeper than 100 blocks instead of guessing one', async () => {
            const provider = {
                getHeader: vi.fn().mockResolvedValue({ parentHash: '0xloop' })
            };
            const crawler = new MidnightCrawler(provider as any, { enabled: true });
            // No local block ever matches, so it walks back until depth > 100.
            (crawler as any).db = db;

            await expect((crawler as any).findForkPoint({
                number: '0x66', // 102
                parentHash: '0x65',
                stateRoot: '',
                extrinsicsRoot: '',
                digest: { logs: [] }
            })).rejects.toThrow(/deeper than 100 blocks/);
        });
    });

    // ========================================================================
    // Reorg rollback (handleReorg): behavioral against the real DB
    // ========================================================================
    describe('handleReorg', () => {
        it('rolls back indexed blocks and records a reorg transactionally', async () => {
            // Chain: blocks 8,9 stay; 10,11 roll back. Block 10 has a transaction.
            await seedBlock(db, 8, { hash: '0x8' });
            await seedBlock(db, 9, { hash: '0x9' });
            const block10 = await seedBlock(db, 10, { hash: '0x10' });
            await seedBlock(db, 11, { hash: '0x11' });
            await seedTransaction(db, block10, { extrinsicHash: '0xtx10' });

            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;

            const reorgLogId = await (crawler as any).handleReorg({
                forkHeight: 10,
                oldTipHash: 'old',
                newTipHash: 'new'
            });
            expect(typeof reorgLogId).toBe('string');

            // Blocks 10/11 gone; 8/9 remain.
            const remaining = await db.run(cds.ql.SELECT.from(Blocks).columns('height'));
            const heights = remaining.map((b) => Number(b.height)).sort((a: number, b: number) => a - b);
            expect(heights).toEqual([8, 9]);

            // The transaction on block 10 was deleted.
            expect((await db.run(cds.ql.SELECT.from(Transactions))).length).toBe(0);

            // SyncState reset to the fork block (height 9, hash 0x9).
            const sync = await readSyncState(db);
            expect(Number(sync.lastIndexedHeight)).toBe(9);
            expect(sync.lastIndexedHash).toBe('9');
            expect(sync.syncStatus).toBe('syncing');

            // ReorgLog row recorded with rollback count 2 and status in_progress.
            const log = await db.run(cds.ql.SELECT.one.from(ReorgLog).where({ ID: reorgLogId }));
            expect(log).toMatchObject({
                oldTipHash: 'old',
                newTipHash: 'new',
                blocksRolledBack: 2,
                blocksReIndexed: 0,
                status: 'in_progress'
            });
            // CAP returns an Integer64 as a string.
            expect(Number(log?.forkHeight)).toBe(10);
        });

        it('returns null and writes no log when there are no indexed blocks to roll back', async () => {
            // No blocks at or above the fork height, so no ReorgLog row exists to update later.
            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;

            const reorgLogId = await (crawler as any).handleReorg({
                forkHeight: 10,
                oldTipHash: 'old',
                newTipHash: 'new'
            });
            expect(reorgLogId).toBeNull();

            // No ReorgLog row was written (early return), no blocks/sync touched.
            expect((await db.run(cds.ql.SELECT.from(ReorgLog))).length).toBe(0);
            const sync = await readSyncState(db);
            expect(sync.syncStatus).toBe('stopped'); // untouched from beforeEach
        });

        it('removes transaction-linked records during deep reorg rollback', async () => {
            // Seed block 10 with a tx that has a contract action (+ balance), a UTXO
            // it created, another tx's UTXO it spent, and a tx-result with a segment.
            const block10 = await seedBlock(db, 10, { hash: '0x10' });
            await seedBlock(db, 9, { hash: '0x9' }); // fork block survives
            const tx10 = await seedTransaction(db, block10, { extrinsicHash: '0xtx10' });

            // Contract action + balance
            const actionId = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(ContractActions).entries({
                ID: actionId,
                ...(await inTransaction(db, tx10)),
                actionIndex: 0,
                contractAddress: 'cc'.repeat(32),
                actionType: 'CALL',
                transaction_ID: tx10
            }));
            const balanceId = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(ContractBalances).entries({
                ID: balanceId,
                tokenType: '0'.repeat(64),
                amount: '100',
                contractAction_ID: actionId
            }));

            // Tx result + segment
            const resultId = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(TransactionResults).entries({
                ID: resultId,
                status: 'SUCCESS',
                transaction_ID: tx10
            }));
            const segmentId = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(TransactionSegments).entries({
                ID: segmentId,
                segmentId: 0,
                success: true,
                transactionResult_ID: resultId
            }));

            // A UTXO created by tx10 (cascades) and a UTXO spent by tx10 (unlinks).
            const createdUtxo = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(UnshieldedUtxos).entries({
                ID: createdUtxo,
                ...(await inTransaction(db, tx10)),
                owner: 'addr_created',
                tokenType: '0'.repeat(64),
                value: '50',
                intentHash: '0xintent1',
                outputIndex: 0,
                initialNonce: '0xnonce1',
                createdAtTransaction_ID: tx10
            }));
            // A UTXO created earlier (different tx, not rolled back) but spent by tx10.
            const survivingBlockTx = await seedTransaction(db, await seedBlock(db, 8, { hash: '0x8' }), { extrinsicHash: '0xtx8' });
            const spentUtxo = cds.utils.uuid();
            await db.run(cds.ql.INSERT.into(UnshieldedUtxos).entries({
                ID: spentUtxo,
                ...(await inTransaction(db, survivingBlockTx)),
                owner: 'addr_spent',
                tokenType: '0'.repeat(64),
                value: '25',
                intentHash: '0xintent2',
                outputIndex: 0,
                initialNonce: '0xnonce2',
                createdAtTransaction_ID: survivingBlockTx,
                spentAtTransaction_ID: tx10
            }));

            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;

            const reorgLogId = await (crawler as any).handleReorg({
                forkHeight: 10,
                oldTipHash: 'old',
                newTipHash: 'new'
            });

            // Tx-linked children of the rolled-back tx10 are gone.
            expect((await db.run(cds.ql.SELECT.from(ContractBalances))).length).toBe(0);
            expect((await db.run(cds.ql.SELECT.from(ContractActions))).length).toBe(0);
            expect((await db.run(cds.ql.SELECT.from(TransactionSegments))).length).toBe(0);
            expect((await db.run(cds.ql.SELECT.from(TransactionResults))).length).toBe(0);

            // The UTXO created by tx10 is deleted; the surviving UTXO it spent is
            // unlinked (spentAtTransaction_ID nulled) but still present.
            const utxos = await db.run(cds.ql.SELECT.from(UnshieldedUtxos));
            expect(utxos.length).toBe(1);
            expect(utxos[0].ID).toBe(spentUtxo);
            expect(utxos[0].spentAtTransaction_ID).toBeNull();

            // Block 10 + its tx gone; blocks 8/9 remain.
            const remaining = await db.run(cds.ql.SELECT.from(Blocks).columns('height'));
            const heights = remaining.map((b) => Number(b.height)).sort((a: number, b: number) => a - b);
            expect(heights).toEqual([8, 9]);

            // ReorgLog recorded with one rolled-back block.
            const log = await db.run(cds.ql.SELECT.one.from(ReorgLog).where({ ID: reorgLogId }));
            expect(log).toMatchObject({ blocksRolledBack: 1, status: 'in_progress' });
        });

        it('recomputes NightBalances for affected addresses so a re-index cannot double-count', async () => {
            // addr_b received 50 in block 9 (survives) and 100 in block 10
            // (rolled back); addr_a only SENT the block-10 transfer.
            const block9 = await seedBlock(db, 9, { hash: '0x9' });
            const block10 = await seedBlock(db, 10, { hash: '0x10' });
            const tx9 = await seedTransaction(db, block9, {
                extrinsicHash: '0xtx9', receiverAddress: 'addr_b', nightAmount: '50'
            });
            const tx10 = await seedTransaction(db, block10, {
                extrinsicHash: '0xtx10', senderAddress: 'addr_a', receiverAddress: 'addr_b', nightAmount: '100'
            });
            for (const [txId, value, nonce, intentHash] of [
                [tx9, '50', '0xn9', '0xintent9'],
                [tx10, '100', '0xn10', '0xintent10']
            ] as const) {
                await db.run(cds.ql.INSERT.into(UnshieldedUtxos).entries({
                    ID: cds.utils.uuid(),
                    ...(await inTransaction(db, txId)),
                    owner: 'addr_b',
                    tokenType: '0'.repeat(64),
                    value,
                    intentHash,
                    outputIndex: 0,
                    initialNonce: nonce,
                    createdAtTransaction_ID: txId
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

            const crawler = new MidnightCrawler({} as any, { enabled: true });
            (crawler as any).db = db;

            await (crawler as any).handleReorg({
                forkHeight: 10,
                oldTipHash: 'old',
                newTipHash: 'new'
            });

            // addr_b is back to its exact pre-block-10 state, so re-indexing
            // block 10 re-applies its deltas without double-counting.
            const b = await db.run(cds.ql.SELECT.one.from(NightBalances).where({ address: 'addr_b' }));
            expect(Number(b?.balance)).toBe(50);
            expect(b?.utxoCount).toBe(1);
            expect(b?.txReceivedCount).toBe(1);
            expect(Number(b?.totalReceived)).toBe(50);
            expect(b?.txSentCount).toBe(0);
            expect(Number(b?.totalSent)).toBe(0);
            expect(Number(b?.firstSeenHeight)).toBe(9);
            expect(Number(b?.lastActivityHeight)).toBe(9);

            // addr_a had no surviving activity → its projection row is gone.
            const a = await db.run(cds.ql.SELECT.one.from(NightBalances).where({ address: 'addr_a' }));
            expect(a).toBeFalsy();
        });
    });
});
