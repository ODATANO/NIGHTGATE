/** Indexes finalized blocks. It first catches up to the finalized head, then follows new finalized heads. */

import cds from '@sap/cds';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorMessage } from '../utils/errors';
import { bareHex } from '../utils/hex-patterns';
import { MidnightNodeProvider, RpcBatchRefusedError, BlockHeader } from '../providers/MidnightNodeProvider';
import { BlockProcessor, ProcessResult, type PreparedBlock } from './BlockProcessor';
import { isTransientError, calcBackoff } from '../utils/retry';
import { ensureSyncStateSingleton, SyncStateChainMismatchError } from '../utils/sync-state';
import { rollbackIndexedDataFromHeight } from './rollback';
import { LedgerPayloadDecoder } from './LedgerPayloadDecoder';
import { decodeLedgerPayloadInWorker } from '../midnight/decode-worker-client';
import { IndexerSupplement } from './IndexerSupplement';
import { contractStatePolicy } from './contract-state';
import { SyncState, ReorgLog, Blocks, type Block } from '#cds-models/midnight';

const { SELECT, INSERT, UPDATE } = cds.ql;
const log = cds.log('nightgate:crawler');

export interface CrawlerConfig {
    enabled: boolean;
    nodeUrl?: string;
    batchSize?: number;
    maxRetries?: number;
    retryDelay?: number;
    requestTimeout?: number;
    fetchConcurrency?: number;  // Number of block batches fetched at the same time
    rpcBatchSize?: number; // Number of heights fetched in one JSON-RPC batch request
    startHeight?: number;  // First height to index, at least FIRST_START_HEIGHT. Used only when the index is empty.
    maxBlocksPerSecond?: number;  // 0 means no limit
    decodePayloads?: boolean;
    indexerSupplement?: boolean;  // Add data the blocks do not contain from the Midnight indexer
    indexerUrl?: string;
    supplementBlocksPerSecond?: number;
    contractStateHistory?: string;  // Which actions keep their full contract state: none, watched or all
    contractStateWatch?: string[];  // Contract addresses for `watched`
}

interface ReorgInfo {
    forkHeight: number;
    oldTipHash: string;
    newTipHash: string;
}

/** The lowest start of an empty index. Block 0 has no events and often no timestamp, so the first block that can be stored is block 1, the anchor. */
const FIRST_START_HEIGHT = 2;

/** The first height the crawler indexes into an empty index. */
export function emptyIndexStartHeight(config: Pick<CrawlerConfig, 'startHeight'>): number {
    return Math.max(config.startHeight ?? FIRST_START_HEIGHT, FIRST_START_HEIGHT);
}

/** stop() waits this long in total for the background passes and the in-flight batch or live block. */
const STOP_DRAIN_MS = 30_000;
/** Limit for each node or database call of stop(). A hung node must not hold up the process stop. */
const STOP_CALL_MS = 5_000;
// Pause before a pipeline that failed on a transient error is driven again.
const INGEST_REDRIVE_MS = 30_000;

/** When a block fetch finished; a block that was already indexed was not fetched. */
const fetchCompletedAt = (prep: PreparedBlock): number | undefined => prep.alreadyIndexed ? undefined : prep.fetchCompletedAt;

export class MidnightCrawler {
    private isRunning: boolean = false;
    private isCatchingUp: boolean = false;
    private ingestActive: boolean = false;
    private pendingRedrive: boolean = false;  // Set when a start request arrives while a pipeline is still running
    private processing: boolean = false;
    private pendingHeights: number[] = [];  // Live heads that arrived while a block or a catch-up was running
    private ingestPromise: Promise<void> | null = null;
    private redriveTimer: NodeJS.Timeout | null = null;
    private liveProcessing: Promise<void> | null = null;
    private subscriptionId: string | null = null;
    private db!: cds.DatabaseService;
    private processor!: BlockProcessor;
    private startTime: number = 0;
    private blocksProcessed: number = 0;

    /** A block that fails every time. Once set, the crawler stops retrying it on every new head. */
    private poisonBlock: { height: number; message: string } | null = null;

    /** The running catch-up. A second caller waits for it instead of starting another one. */
    private catchUpInFlight: Promise<number> | null = null;

    /** Background passes that run behind the indexed tip. Both are off unless configured. */
    private decoder: LedgerPayloadDecoder | null = null;
    private supplement: IndexerSupplement | null = null;

    private config: Required<CrawlerConfig>;

    constructor(
        private nodeProvider: MidnightNodeProvider,
        config: CrawlerConfig
    ) {
        this.config = {
            enabled: config.enabled,
            nodeUrl: config.nodeUrl || 'ws://localhost:9944',
            batchSize: config.batchSize || 10,
            maxRetries: config.maxRetries || 3,
            retryDelay: config.retryDelay || 2000,
            requestTimeout: config.requestTimeout || 30000,
            fetchConcurrency: config.fetchConcurrency ?? 8,
            rpcBatchSize: config.rpcBatchSize ?? 32,
            startHeight: emptyIndexStartHeight(config),
            maxBlocksPerSecond: config.maxBlocksPerSecond ?? 0,
            decodePayloads: config.decodePayloads ?? false,
            indexerSupplement: config.indexerSupplement ?? false,
            indexerUrl: config.indexerUrl || '',
            supplementBlocksPerSecond: config.supplementBlocksPerSecond ?? 2,
            contractStateHistory: config.contractStateHistory || 'none',
            contractStateWatch: config.contractStateWatch ?? []
        };
        if (config.startHeight != null && config.startHeight < FIRST_START_HEIGHT) {
            log.warn(`startHeight ${config.startHeight} raised to ${FIRST_START_HEIGHT}: block 0 cannot be indexed, block 1 is the first one stored`);
        }
    }

    async start(): Promise<void> {
        if (this.isRunning) {
            log.warn('Already running');
            return;
        }

        this.isRunning = true;
        this.startTime = Date.now();

        try {
            this.db = await cds.connect.to('db');

            await ensureSyncStateSingleton(this.db, this.config.nodeUrl);

            if (!this.nodeProvider.isConnected()) {
                await this.nodeProvider.connect();
            }

            this.processor = new BlockProcessor(this.nodeProvider);
            await this.processor.init();

            log.info('Starting...');

            this.nodeProvider.setOnReconnect(async () => {
                if (!this.isRunning) return;
                log.info('Reconnected; re-driving ingest pipeline...');
                this.driveIngest();
            });
            this.nodeProvider.setOnReconnectFailed(() => {
                log.error('Node unreachable; marking sync errored, reconnecting continues');
                void this.db.run(
                    UPDATE.entity(SyncState).set({
                        syncStatus: 'error',
                        lastError: 'Node unreachable, reconnecting continues',
                        lastErrorAt: new Date().toISOString()
                    }).where({ ID: 'SINGLETON' })
                ).catch(() => { /* DB may be unavailable too */ });
            });

            await this.startTrailingPasses();
            this.driveIngest();
        } catch (err) {
            this.isRunning = false;
            throw err;
        }
    }

    /** No pass blocks indexing, and a failure in one leaves the indexed blocks untouched. */
    private async startTrailingPasses(): Promise<void> {
        if (this.config.decodePayloads) {
            // The crawler stores only finalized blocks, so the pass can decode up to the indexed tip.
            this.decoder = new LedgerPayloadDecoder({ batchSize: 25, intervalMs: 1000, lagBlocks: 0, decode: decodeLedgerPayloadInWorker });
            await this.decoder.init(this.db);
            this.decoder.start();
            log.info('Ledger payload decoding enabled (trailing pass)');
        }
        if (this.config.indexerSupplement) {
            if (!this.config.indexerUrl) {
                log.warn('Indexer supplement requested without an indexer URL; the pass stays off');
            } else {
                this.supplement = new IndexerSupplement({
                    url: this.config.indexerUrl,
                    batchSize: 25,
                    intervalMs: 1000,
                    // A block the indexer has not reached yet is retried on the next run, so no fixed distance.
                    lagBlocks: 0,
                    requestTimeoutMs: this.config.requestTimeout,
                    maxBlocksPerSecond: this.config.supplementBlocksPerSecond,
                    contractState: contractStatePolicy(this.config.contractStateHistory, this.config.contractStateWatch)
                });
                await this.supplement.init(this.db);
                this.supplement.start();
                let host = this.config.indexerUrl;
                try { host = new URL(this.config.indexerUrl).host; } catch { /* logged as given */ }
                log.info(`Indexer supplement enabled (trailing pass, ${this.config.supplementBlocksPerSecond} blocks/s, ${host}, contract state history: ${this.config.contractStateHistory})`);
            }
        }
    }

    private async runIngestPipeline(): Promise<void> {
        await this.catchUp();

        if (this.isRunning) {
            await this.subscribeLive();
        }

        // Second catch-up for blocks finalized between the first catch-up and the subscription.
        if (this.isRunning) {
            const gapBlocks = await this.catchUp();
            if (gapBlocks > 0) {
                log.info(`Gap catch-up: ${gapBlocks} blocks indexed`);
            }
        }
    }

    /** Does not wait. A call while the pipeline runs starts it again once the current run has ended. */
    private driveIngest(): void {
        if (this.ingestActive) { this.pendingRedrive = true; return; }
        this.ingestActive = true;
        this.pendingRedrive = false;
        let failedForGood = false;
        this.ingestPromise = this.runIngestPipeline()
            .catch((err: unknown) => {
                const msg = errorMessage(err);
                if (this.isRunning && isTransientError(err)) {
                    // A reconnect drives the pipeline too. The timer covers a loss that never reconnects.
                    log.warn(`Ingest pipeline interrupted; driving it again in ${INGEST_REDRIVE_MS / 1000}s: ${msg}`);
                    void this.recordError(msg, false);
                    this.scheduleRedrive();
                } else {
                    log.error('Ingest pipeline failed:', err);
                    if (this.isRunning) void this.recordError(msg);
                    failedForGood = this.isRunning;
                    this.isRunning = false;
                }
            })
            .finally(() => {
                this.ingestActive = false;
                // Releases the subscription and the trailing passes once this run has settled.
                if (failedForGood) setImmediate(() => void this.stop('error'));
                if (this.pendingRedrive && this.isRunning) {
                    this.pendingRedrive = false;
                    this.driveIngest();
                }
            });
    }

    private scheduleRedrive(): void {
        if (this.redriveTimer) return;
        this.redriveTimer = setTimeout(() => {
            this.redriveTimer = null;
            if (this.isRunning) this.driveIngest();
        }, INGEST_REDRIVE_MS);
        this.redriveTimer.unref?.();
    }

    isActive(): boolean {
        return this.isRunning;
    }

    async stop(finalStatus: 'stopped' | 'error' = 'stopped'): Promise<void> {
        log.info('Stopping...');
        const startedAt = Date.now();
        this.isRunning = false;
        if (this.redriveTimer) { clearTimeout(this.redriveTimer); this.redriveTimer = null; }
        const drainUntil = startedAt + STOP_DRAIN_MS;

        const passes = Promise.allSettled([this.decoder?.stop(), this.supplement?.stop()]);
        if (!await settlesWithin(passes, drainUntil - Date.now())) {
            log.warn(`Decode and supplement passes still running after ${STOP_DRAIN_MS} ms; stopping without them`);
        }
        this.decoder = null;
        this.supplement = null;

        const inflight = [this.ingestPromise, this.liveProcessing].filter((p): p is Promise<void> => !!p);
        if (inflight.length > 0 && !await settlesWithin(Promise.allSettled(inflight), drainUntil - Date.now())) {
            log.warn('In-flight batch still running at the stop deadline; stopping without it');
        }

        if (this.subscriptionId) {
            const id = this.subscriptionId;
            if (!await settlesWithin(Promise.resolve().then(() => this.nodeProvider.unsubscribeFinalizedHeads(id)), STOP_CALL_MS)) {
                log.warn(`Node did not confirm the unsubscribe within ${STOP_CALL_MS} ms`);
            }
            this.subscriptionId = null;
        }

        // The database may already be closed.
        const saved = Promise.resolve().then(() => this.db.run(
            UPDATE.entity(SyncState).set({
                syncStatus: finalStatus
            }).where({ ID: 'SINGLETON' })
        ));
        if (!await settlesWithin(saved, STOP_CALL_MS)) {
            log.warn(`Sync status not stored within ${STOP_CALL_MS} ms`);
        }

        log.info(`Stopped in ${Date.now() - startedAt} ms`);
    }

    // Allows one catch-up at a time, because the pipeline and the live handler can call this almost at once.
    // Two runs over the same range would store the same blocks, and one would fail on the unique block hash.
    private catchUp(): Promise<number> {
        if (this.catchUpInFlight) {
            log.debug('Catch-up already in flight; joining it');
            return this.catchUpInFlight;
        }
        const run = this.runCatchUp().finally(() => { this.catchUpInFlight = null; });
        this.catchUpInFlight = run;
        return run;
    }

    private async runCatchUp(): Promise<number> {
        if (this.poisonBlock) {
            log.debug(`Catch-up skipped: block ${this.poisonBlock.height} fails deterministically`);
            return 0;
        }

        this.isCatchingUp = true;
        try {
            const syncState = await this.getSyncState();
            let startHeight = this.getCatchUpStartHeight(syncState);

            // Use the finalized head, not the chain tip, so no indexed block can be reverted.
            const finalizedHash = await this.withRetry('Finalized head', () => this.nodeProvider.getFinalizedHead());
            const finalizedHeader = await this.withRetry('Finalized header', () => this.nodeProvider.getHeader(finalizedHash));
            if (!finalizedHeader) throw new Error(`No header for the finalized head ${finalizedHash} (pruned or racing node)`);
            const tipHeight = MidnightNodeProvider.parseBlockNumber(finalizedHeader.number);

            // Height 0 means nothing is indexed yet. Only then does startHeight apply.
            if (startHeight === 0) {
                const seeded = await this.seedStartHeight(tipHeight);
                if (seeded === 'unfinalized') return 0;
                startHeight = seeded ?? startHeight;
            }

            await this.assertNodeServesIndexedChain(syncState, tipHeight, finalizedHash);

            if (startHeight > tipHeight) {
                const behind = startHeight - 1 - tipHeight;
                log.info(behind > 0
                    ? `The node's finalized head (${tipHeight}) is ${behind} block(s) behind the index; waiting for it`
                    : `Already synced to finalized head (height ${tipHeight})`);
                return 0;
            }

            const totalBlocks = tipHeight - startHeight + 1;
            log.info(`Catch-up: ${startHeight} → ${tipHeight} (${totalBlocks} blocks, finalized)`);

            await this.db.run(
                UPDATE.entity(SyncState).set({
                    syncStatus: 'syncing',
                    chainHeight: tipHeight,
                    lastFinalizedHeight: tipHeight,
                    lastFinalizedHash: bareHex(finalizedHash)
                }).where({ ID: 'SINGLETON' })
            );

            const processed = await this.runCatchUpPipeline(startHeight, tipHeight, totalBlocks);
            return processed;
        } finally {
            this.isCatchingUp = false;
        }
    }

    // Stores block `startHeight - 1` as the anchor of an empty index, so catch-up can start mid-chain.
    // The anchor is the only block stored without its parent.
    // Returns null when the index already has blocks, and 'unfinalized' when the anchor is not finalized yet.
    private async seedStartHeight(tipHeight: number): Promise<number | null | 'unfinalized'> {
        const indexed = await this.db.run(SELECT.one.from(Blocks).columns('ID'));
        if (indexed) {
            log.info(`startHeight ${this.config.startHeight} ignored: the index already holds blocks`);
            return null;
        }

        const anchorHeight = this.config.startHeight - 1;
        // The anchor has no parent, so a reorg of it would go unnoticed. Wait until it is finalized.
        if (anchorHeight > tipHeight) {
            log.warn(`startHeight ${this.config.startHeight} is above the finalized head (${tipHeight}); waiting`);
            return 'unfinalized';
        }

        log.info(`Seeding empty index with anchor block ${anchorHeight} (startHeight ${this.config.startHeight})`);

        const anchorHash = await this.withRetry(
            `Anchor hash ${anchorHeight}`,
            async () => {
                const hash = await this.nodeProvider.getBlockHash(anchorHeight);
                if (!hash) throw new Error(`No block at height ${anchorHeight}`);
                return hash;
            }
        );
        // By hash, not by height, because only this path accepts a block without a parent.
        await this.withRetry(`Anchor block ${anchorHeight}`, () => this.processor.processBlockByHash(anchorHash));

        log.info(`Anchor block ${anchorHeight} indexed (${anchorHash})`);
        return this.config.startHeight;
    }

    // Fetches several batches at the same time, but stores blocks one by one in height order.
    // Reorg detection relies on that order.
    private async runCatchUpPipeline(
        startHeight: number,
        tipHeight: number,
        totalBlocks: number
    ): Promise<number> {
        const concurrency = Math.max(1, this.config.fetchConcurrency);
        const rpcBatchSize = Math.max(1, this.config.rpcBatchSize);
        const batchStart = Date.now();
        // Blocks stored by this run. A batch that is fetched again answers its stored blocks as already indexed.
        let stored = 0;
        let nextHeightToFetch = startHeight;
        let nextHeightToPersist = startHeight;

        let acc = { fetchMsTotal: 0, persistMsTotal: 0, waitedForFetchMs: 0, samples: 0 };

        // Batches being fetched, processed in order. `retried` marks a batch that was queued a second time.
        const queue: Array<{ from: number; to: number; data: Promise<PreparedBlock[]>; retried?: boolean }> = [];

        // A prefetch can fail before the loop awaits it, and that unhandled rejection would end the process.
        // The empty catch prevents this. The loop's own `await` still sees the error.
        const prefetch = (heights: number[]): Promise<PreparedBlock[]> => {
            const data = this.fetchBlockBatchWithRetry(heights);
            data.catch(() => { /* the queue reports it when it drains */ });
            return data;
        };

        const pumpFetches = () => {
            while (
                queue.length < concurrency &&
                nextHeightToFetch <= tipHeight &&
                this.isRunning
            ) {
                const from = nextHeightToFetch;
                const to = Math.min(from + rpcBatchSize - 1, tipHeight);
                const heights: number[] = [];
                for (let h = from; h <= to; h++) heights.push(h);
                queue.push({ from, to, data: prefetch(heights) });
                nextHeightToFetch = to + 1;
            }
        };

        pumpFetches();

        outer:
        while (nextHeightToPersist <= tipHeight && this.isRunning) {
            const head = queue.shift();
            if (!head) break;

            let preps: PreparedBlock[];
            try {
                const waitStart = Date.now();
                preps = await head.data;
                const firstDone = preps[0] ? fetchCompletedAt(preps[0]) : undefined;
                const waitedForFetchMs = firstDone
                    ? Math.max(0, Date.now() - firstDone)
                    : Math.max(0, Date.now() - waitStart);

                for (const prep of preps) {
                    if (!this.isRunning) break;
                    const h = prep.height;
                    const fetchMs = (fetchCompletedAt(prep) ?? Date.now()) - (prep.fetchStartedAt ?? Date.now());
                    const fetchMsPerBlock = fetchMs / preps.length;

                    const persistStart = Date.now();
                    await this.processor.persistPreparedBlock(prep);
                    const persistMs = Date.now() - persistStart;

                    acc.fetchMsTotal += fetchMsPerBlock;
                    acc.persistMsTotal += persistMs;
                    acc.waitedForFetchMs += waitedForFetchMs / preps.length;
                    acc.samples++;

                    nextHeightToPersist = h + 1;
                    if (!prep.alreadyIndexed) {
                        stored++;
                        this.blocksProcessed++;
                        await this.pace(stored, batchStart);
                    }

                    if ((!prep.alreadyIndexed && stored % this.config.batchSize === 0) || h === tipHeight) {
                        const elapsed = (Date.now() - batchStart) / 1000;
                        const bps = elapsed > 0 ? stored / elapsed : 0;
                        const remaining = tipHeight - h;
                        const eta = bps > 0 ? remaining / bps : 0;
                        const avgFetch = acc.samples ? (acc.fetchMsTotal / acc.samples).toFixed(0) : '0';
                        const avgPersist = acc.samples ? (acc.persistMsTotal / acc.samples).toFixed(0) : '0';
                        const avgWait = acc.samples ? (acc.waitedForFetchMs / acc.samples).toFixed(0) : '0';

                        log.info(
                            `Catch-up: ${h}/${tipHeight} ` +
                            `(${((h - startHeight + 1) / totalBlocks * 100).toFixed(1)}%) ` +
                            `${bps.toFixed(1)} bps, ETA: ${Math.ceil(eta)}s ` +
                            `[fetch=${avgFetch}ms persist=${avgPersist}ms wait=${avgWait}ms batch=${rpcBatchSize}]`
                        );
                        acc = { fetchMsTotal: 0, persistMsTotal: 0, waitedForFetchMs: 0, samples: 0 };

                        await this.db.run(
                            UPDATE.entity(SyncState).set({
                                // Progress against the whole chain, not this run, so it does not drop after a restart.
                                syncProgress: Math.min(100, (h / tipHeight) * 100),
                                blocksPerSecond: bps,
                                consecutiveErrors: 0
                            }).where({ ID: 'SINGLETON' })
                        );
                    }
                }
            } catch (err) {
                log.error(`Failed to process batch ${head.from}-${head.to}:`, errorMessage(err));
                await this.recordError(errorMessage(err));

                const state = await this.getSyncState();
                if ((state?.consecutiveErrors || 0) > 10) {
                    log.error('Too many consecutive errors, stopping catch-up');
                    await this.db.run(UPDATE.entity(SyncState).set({ syncStatus: 'error' }).where({ ID: 'SINGLETON' }));
                    break outer;
                }

                // Never skip a failed range, or the index would have a gap.
                if (!head.retried) {
                    log.warn(`Re-queueing batch ${head.from}-${head.to} for a final retry`);
                    const heights: number[] = [];
                    for (let h = head.from; h <= head.to; h++) heights.push(h);
                    queue.unshift({
                        from: head.from,
                        to: head.to,
                        retried: true,
                        data: prefetch(heights)
                    });
                } else {
                    log.error(
                        `Batch ${head.from}-${head.to} failed after retry; ` +
                        'stopping catch-up to avoid index gaps'
                    );
                    // Only a permanent error stops retries for this block.
                    // A node outage must stay retryable, so indexing resumes after a reconnect.
                    if (!isTransientError(err)) this.haltAt(nextHeightToPersist, errorMessage(err));
                    await this.db.run(
                        UPDATE.entity(SyncState).set({ syncStatus: 'error' }).where({ ID: 'SINGLETON' })
                    );
                    break outer;
                }
            }

            pumpFetches();
        }

        // Ignore errors of prefetches that were never stored.
        for (const item of queue) {
            item.data.catch(() => { /* discard */ });
        }

        const seconds = ((Date.now() - batchStart) / 1000).toFixed(1);
        if (nextHeightToPersist > tipHeight) {
            // Every stored block writes `syncing`. The index is at the finalized head now.
            await this.db.run(UPDATE.entity(SyncState).set({ syncStatus: 'synced' }).where({ ID: 'SINGLETON', syncStatus: 'syncing' }));
            log.info(`Catch-up complete: ${stored} blocks in ${seconds}s`);
        } else {
            log.info(`Catch-up ended at height ${nextHeightToPersist - 1} of ${tipHeight}: ${stored} blocks in ${seconds}s`);
        }
        return stored;
    }

    private async fetchBlockBatchWithRetry(heights: number[]): Promise<PreparedBlock[]> {
        return this.withRetry(
            `Batch ${heights[0]}-${heights[heights.length - 1]}`,
            () => this.fetchInAcceptedFrames(heights)
        );
    }

    /** A frame the node refuses as a whole is asked again in two halves. The same frame would be refused again. */
    private async fetchInAcceptedFrames(heights: number[], askedAgain = false): Promise<PreparedBlock[]> {
        try {
            return await this.processor.fetchBlockBatch(heights);
        } catch (err) {
            if (!(err instanceof RpcBatchRefusedError)) throw err;
            // A refusal names no frame and ends every frame in flight, so one block is asked once more.
            if (heights.length < 2) {
                if (askedAgain) throw err;
                return this.fetchInAcceptedFrames(heights, true);
            }
            log.warn(`Batch ${heights[0]}-${heights[heights.length - 1]}: ${err.message}; asking again in two halves`);
            const half = Math.ceil(heights.length / 2);
            const lower = await this.fetchInAcceptedFrames(heights.slice(0, half));
            const upper = await this.fetchInAcceptedFrames(heights.slice(half));
            return [...lower, ...upper];
        }
    }

    private async withRetry<T>(label: string, run: () => Promise<T>): Promise<T> {
        let lastError: unknown = null;
        for (let attempt = 1; attempt <= this.config.maxRetries; attempt++) {
            try {
                return await run();
            } catch (err) {
                lastError = err;
                if (!isTransientError(err)) {
                    log.error(`${label} permanent error: ${errorMessage(err)}`);
                    break;
                }
                if (attempt < this.config.maxRetries) {
                    const delay = calcBackoff(attempt, this.config.retryDelay);
                    log.warn(
                        `${label} attempt ${attempt} failed (transient): ` +
                        `${errorMessage(err)}, retrying in ${Math.round(delay)}ms`
                    );
                    await this.sleep(delay);
                }
            }
        }
        throw lastError || new Error(`${label} failed`);
    }

    /** Limits catch-up to `maxBlocksPerSecond`, so indexing can share the machine with the API. */
    private async pace(processed: number, since: number): Promise<void> {
        const cap = this.config.maxBlocksPerSecond;
        if (cap <= 0) return;
        const owed = (processed / cap) * 1000 - (Date.now() - since);
        if (owed > 0) await this.sleep(owed);
    }

    private async subscribeLive(): Promise<void> {
        log.info('Starting live subscription...');

        // A restarted pipeline can overlap the end of the previous one, which would subscribe twice.
        if (this.subscriptionId) {
            const stale = this.subscriptionId;
            this.subscriptionId = null;
            try { await this.nodeProvider.unsubscribeFinalizedHeads(stale); } catch { /* the socket it lived on may be gone */ }
        }

        // After a reconnect, setOnReconnect in start() runs the pipeline again.
        this.subscriptionId = await this.nodeProvider.subscribeFinalizedHeads(async (header: BlockHeader) => {
            if (!this.isRunning) return;

            const height = MidnightNodeProvider.parseBlockNumber(header.number);

            if (this.processing) {
                this.pendingHeights.push(height);
                return;
            }

            this.processing = true;

            this.liveProcessing = (async () => {
                try {
                    if (this.isCatchingUp) {
                        // The running catch-up read its tip before this head. One more after it fetches the head.
                        await this.catchUpInFlight?.catch(() => undefined);
                        this.pendingHeights.push(height);
                    } else {
                        await this.processLiveBlock(header, height);
                    }

                    // Queued heads are not processed one by one. catchUp() fetches all missing blocks.
                    while (this.pendingHeights.length > 0 && this.isRunning) {
                        this.pendingHeights = [];
                        const gapBlocks = await this.catchUp();
                        if (gapBlocks > 0) {
                            log.debug(`Drained ${gapBlocks} queued blocks`);
                        }
                    }
                } finally {
                    this.processing = false;
                }
            })();
            await this.liveProcessing;
        });

        // Keep an error status from the catch-up. Being subscribed does not mean being in sync.
        await this.db.run(
            UPDATE.entity(SyncState).set({
                syncStatus: 'synced'
            }).where({ ID: 'SINGLETON' }).and({ syncStatus: { '!=': 'error' } })
        );

        log.info('Live subscription active');
    }

    private async processLiveBlock(header: BlockHeader, height: number): Promise<void> {
        try {
            const tipState = await this.getSyncState();

            const currentChainHeight = Number(tipState?.chainHeight ?? 0);
            if (height > currentChainHeight) {
                await this.db.run(
                    UPDATE.entity(SyncState).set({
                        chainHeight: height
                    }).where({ ID: 'SINGLETON' })
                );
            }

            if (this.poisonBlock) {
                log.debug(`Live: head ${height} seen; indexing halted at block ${this.poisonBlock.height}`);
                return;
            }

            // An empty index has no parent for this head.
            // Catch-up starts the index and reaches this head on the way.
            if (!tipState?.lastIndexedHash) {
                log.info(`Live: head ${height} on an empty index; catching up`);
                await this.catchUp();
                return;
            }

            // A head more than one block ahead is a gap, not a fork, so catch up.
            const lastIndexedHeight = Number(tipState.lastIndexedHeight ?? 0);
            if (height > lastIndexedHeight + 1) {
                log.info(`Live: gap detected (head ${height}, indexed ${lastIndexedHeight}); catching up`);
                await this.catchUp();
                return;
            }

            const reorg = await this.checkForReorg(header);
            if (reorg) {
                const reorgLogId = await this.handleReorg(reorg);
                const closeReorgLog = async (fields: { blocksReIndexed?: number; status: 'completed' | 'failed' }): Promise<void> => {
                    if (reorgLogId) await this.db.run(UPDATE.entity(ReorgLog).set(fields).where({ ID: reorgLogId }));
                };
                let reIndexedCount: number;
                try {
                    reIndexedCount = await this.catchUp();
                } catch (err) {
                    // The rollback is done. The log says that indexing the new branch did not finish in this run.
                    await closeReorgLog({ status: 'failed' }).catch(() => { /* the catch-up error is the one to report */ });
                    throw err;
                }
                await closeReorgLog({ blocksReIndexed: reIndexedCount, status: 'completed' });
                return;
            }

            const result = await this.processBlockWithRetry(height);
            this.blocksProcessed++;

            const elapsed = (Date.now() - this.startTime) / 1000;
            const syncState = await this.getSyncState();
            // A head announced again below the known one must not move the finalized height back.
            const isNewest = height >= Number(syncState?.lastFinalizedHeight ?? -1);
            await this.db.run(
                UPDATE.entity(SyncState).set({
                    syncStatus: 'synced',
                    syncProgress: 100,
                    blocksPerSecond: this.blocksProcessed / elapsed,
                    consecutiveErrors: 0,
                    ...(isNewest ? { lastFinalizedHeight: height, lastFinalizedHash: syncState?.lastIndexedHash || bareHex(result.blockHash) } : {})
                }).where({ ID: 'SINGLETON' })
            );

            log.debug(
                `Live: block ${height} ` +
                `(${result.transactionCount} txs, ${result.processingTimeMs}ms)`
            );
        } catch (err) {
            const message = errorMessage(err);
            const transient = isTransientError(err);
            log.error(
                `Live: failed to process block ${height} ` +
                `(${transient ? 'transient' : 'permanent'}): ${message}`
            );
            await this.recordError(message);

            // A node outage stays retryable. A block that keeps failing for another reason halts indexing.
            const state = await this.getSyncState();
            if ((state?.consecutiveErrors || 0) > 10 && !transient) this.haltAt(height, message);
        }
    }

    /** Stops indexing at a block that fails deterministically. recordError has already set syncStatus `error`. */
    private haltAt(height: number, message: string): void {
        this.poisonBlock = { height, message };
        log.error(`Block ${height} does not index; halting until pauseCrawler + resumeCrawler, reindexFromHeight or a restart retries it`);
    }

    /** Compares the index with the node's finalized chain at the lower of their two heads. A node that is behind is on the same chain there. */
    private async assertNodeServesIndexedChain(syncState: SyncState | undefined, tipHeight: number, tipHash: string): Promise<void> {
        if (!syncState?.lastIndexedHash) return;
        const indexed = Number(syncState.lastIndexedHeight ?? 0);
        const height = Math.min(indexed, tipHeight);
        const local: Pick<Block, 'hash'> | null | undefined = height === indexed
            ? { hash: syncState.lastIndexedHash }
            : await this.db.run(SELECT.one.from(Blocks).columns('hash').where({ height }));
        if (!local?.hash) return;
        const onNode = bareHex(height === tipHeight
            ? tipHash
            : await this.withRetry('Block hash at the indexed head', () => this.nodeProvider.getBlockHash(height)));
        if (onNode && onNode !== local.hash) throw new SyncStateChainMismatchError(height, local.hash, onNode);
    }

    private async checkForReorg(header: BlockHeader): Promise<ReorgInfo | null> {
        const syncState = await this.getSyncState();
        if (!syncState?.lastIndexedHash) return null;

        // The node writes a hash with `0x`. The database stores it without.
        const parentHash = bareHex(header.parentHash);
        if (parentHash === syncState.lastIndexedHash) return null;

        const newHeight = MidnightNodeProvider.parseBlockNumber(header.number);
        const lastIndexedHeight = Number(syncState.lastIndexedHeight ?? 0);

        // A gap, not a fork. Rolling back here would delete valid data.
        if (newHeight > lastIndexedHeight + 1) return null;

        if (newHeight <= lastIndexedHeight) {
            // A head at or below our tip is on our chain if its parent is our block at newHeight - 1.
            // Only a different parent means a fork.
            if (newHeight === 0) return null; // never roll back genesis
            const localParent: Pick<Block, 'hash'> | null | undefined = await this.db.run(
                SELECT.one.from(Blocks).columns('hash').where({ height: newHeight - 1 })
            );
            // The lowest block of an index that starts mid-chain has no stored parent. Then only the block itself is compared.
            if (!localParent || localParent.hash === parentHash) {
                // Same parent, but our block at this height can still be a different child.
                const local: Pick<Block, 'hash'> | null | undefined = await this.db.run(
                    SELECT.one.from(Blocks).columns('hash').where({ height: newHeight })
                );
                const canonical = local ? bareHex(await this.nodeProvider.getBlockHash(newHeight)) : null;
                if (!local || !canonical || local.hash === canonical) return null;
                log.warn(`Reorg detected at height ${newHeight}: stored block ${local.hash} != node block ${canonical}`);
                return { forkHeight: newHeight, oldTipHash: syncState.lastIndexedHash, newTipHash: canonical };
            }
        }

        log.warn(`Reorg detected at height ${newHeight}: parent ${parentHash} != tip ${syncState.lastIndexedHash}`);

        const forkHeight = await this.findForkPoint(header);
        return {
            forkHeight,
            oldTipHash: syncState.lastIndexedHash,
            newTipHash: parentHash
        };
    }

    private async findForkPoint(header: BlockHeader): Promise<number> {
        let currentHash = header.parentHash;
        let height = MidnightNodeProvider.parseBlockNumber(header.number) - 1;

        while (height > 0) {
            const localBlock = await this.db.run(
                SELECT.one.from(Blocks).where({ hash: bareHex(currentHash) })
            );

            if (localBlock) {
                return height + 1;
            }

            // A failed lookup is not a fork point. Throw instead of rolling back too far.
            // The next head tries the search again.
            const prevHeader = await this.nodeProvider.getHeader(currentHash);
            if (!prevHeader?.parentHash) {
                throw new Error(`No header for ${currentHash} during fork search (pruned or racing node)`);
            }
            currentHash = prevHeader.parentHash;
            height--;

            // Without a common ancestor, the rollback point could still be on the old fork.
            if (MidnightNodeProvider.parseBlockNumber(header.number) - height > 100) {
                throw new Error(`Reorg deeper than 100 blocks below ${header.number}: no common ancestor found, refusing to roll back to an unverified height`);
            }
        }

        return 0;
    }

    /** Rolls back to the fork. Returns the new ReorgLog row's ID, or null when no block was removed and nothing was logged. */
    private async handleReorg(reorg: ReorgInfo): Promise<string | null> {
        log.warn(`Handling reorg: rolling back from height ${reorg.forkHeight}`);

        const startTime = Date.now();
        const reorgLogId = cds.utils.uuid();

        const logged = await this.db.tx(async (tx) => {
            // When blocks are removed this also resets SyncState to the fork block with status 'syncing'.
            const result = await rollbackIndexedDataFromHeight(tx, reorg.forkHeight, {
                syncStatus: 'syncing'
            });

            if (result.blocksRolledBack === 0) return false;
            if (result.submissionsReverted || result.jobsReverted) {
                log.warn(`Reorg at ${reorg.forkHeight}: ${result.submissionsReverted} submission(s) and ${result.jobsReverted} job outcome(s) returned to pending`);
            }

            await tx.run(INSERT.into(ReorgLog).entries({
                ID: reorgLogId,
                detectedAt: new Date().toISOString(),
                forkHeight: reorg.forkHeight,
                oldTipHash: reorg.oldTipHash,
                newTipHash: reorg.newTipHash,
                blocksRolledBack: result.blocksRolledBack,
                blocksReIndexed: 0,
                status: 'in_progress'
            }));
            return true;
        });

        const elapsed = Date.now() - startTime;
        log.info(`Reorg handled: rolled back to height ${reorg.forkHeight - 1} in ${elapsed}ms`);
        return logged ? reorgLogId : null;
    }

    private async processBlockWithRetry(height: number): Promise<ProcessResult> {
        return this.withRetry(`Block ${height}`, () => this.processor.processBlockByHeight(height));
    }

    private async getSyncState(): Promise<SyncState | undefined> {
        return (await this.db.run(
            SELECT.one.from(SyncState).where({ ID: 'SINGLETON' })
        )) ?? undefined;
    }

    /** With `markErrored` false, the error is recorded but syncStatus is not changed, because a retry follows. */
    private async recordError(message: string, markErrored: boolean = true): Promise<void> {
        try {
            // Incremented inside the SQL statement, so two failures recorded at once both count.
            await this.db.run(
                UPDATE.entity(SyncState).set({
                    lastError: message.slice(0, 500),
                    lastErrorAt: new Date().toISOString(),
                    consecutiveErrors: { xpr: [{ func: 'coalesce', args: [{ ref: ['consecutiveErrors'] }, { val: 0 }] }, '+', { val: 1 }] },
                    ...(markErrored ? { syncStatus: 'error' } : {})
                }).where({ ID: 'SINGLETON' })
            );
        } catch {
            // Don't fail on error recording
        }
    }

    private getCatchUpStartHeight(syncState: Pick<SyncState, 'lastIndexedHeight' | 'lastIndexedHash'> | null | undefined): number {
        if (!syncState?.lastIndexedHash) {
            return 0;
        }

        // Integer64 can come back as a string, and "0" + 1 would be "01".
        return Number(syncState.lastIndexedHeight ?? -1) + 1;
    }

    /** Waits between retries and paced blocks. A method, so tests can replace the delay. */
    private sleep(ms: number): Promise<void> {
        return sleep(ms);
    }
}

/** True when `work` settled within `ms`, false after that. A rejection counts as settled. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, ms)); timer.unref(); });
    try {
        return await Promise.race([work.then(() => true, () => true), expired]);
    } finally {
        clearTimeout(timer);
    }
}
