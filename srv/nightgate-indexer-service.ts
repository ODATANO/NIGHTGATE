import cds from '@sap/cds';
import { errorMessage } from './utils/errors';
import { noteCrawlerRunning } from './utils/runtime-state';
import { resolveNightgateRuntimeConfig, getNightgateConfig, crawlerStartConfig } from './utils/nightgate-config';
import { ensureSyncStateSingleton } from './utils/sync-state';
import { emptyIndexStartHeight, isCrawlerRunning, startCrawler, stopCrawler } from './crawler';
import { pendingReindexHeight, reindexInProgress, startReindex, type ReindexCrawlerControl, type ReindexOutcome } from './crawler/reindex';
import { configMs } from './utils/config';
import { SyncState, ReorgLog } from '#cds-models/midnight';
import {
    buildHealth,
    buildLiveness,
    buildMetricsText,
    buildReadiness,
    buildRuntimeInfo,
    buildWorkerStatus
} from './monitoring/status';
import { checkRateClass } from './utils/rate-classes';
import { normalizeHttpError } from './utils/http-errors';
import { attachHexInput } from './utils/hex-input';
import { attachExactNumberAnswers, nonNegativeInt64 } from './utils/numbers';
import { attachReadLimits } from './utils/runtime-gate';
import { buildBoardStatus } from './submission/board-status';
import { receiptPublicKey } from './submission/receipts';
import {
    SyncState as PublicSyncState, type PublicSyncStatus, getBoardStatus, getHealth, getLiveness, getMetrics, getReadiness, getReceiptKey, getReorgHistory, getRuntimeInfo,
    getSyncStatus, getWorkerStatus, pauseCrawler, reindexFromHeight, resumeCrawler
} from '#cds-models/NightgateIndexerService';

const { SELECT, UPDATE } = cds.ql;

const log = cds.log('nightgate:indexer');

const REINDEX_RUNNING = 'a reindex is running; the log reports each slice it removed, call again once it finished';
const CRAWLER_STARTING = 'the crawler is starting, call again once it runs';

let crawlerStarting = false;

type CrawlerReply = NonNullable<Awaited<ReturnType<typeof pauseCrawler>>>;
type ReindexReply = NonNullable<Awaited<ReturnType<typeof reindexFromHeight>>>;

function crawlerReply(running: boolean, message: string): CrawlerReply {
    return { status: 'ok', running, message };
}

/** What getSyncStatus answers while the row is missing: the defaults of its columns. */
const NO_SYNC_STATE: PublicSyncStatus = {
    ID: 'SINGLETON', network: null, lastIndexedHeight: 0, lastIndexedHash: null, lastIndexedAt: null, lastDecodedHeight: null,
    lastSupplementedHeight: null, lastFinalizedHeight: 0, lastFinalizedHash: null, chainHeight: 0, syncStatus: 'stopped',
    reorgGeneration: 0, syncProgress: 0, blocksPerSecond: 0, lastErrorAt: null, consecutiveErrors: 0, reindexTargetHeight: null
};

export default class NightgateIndexerService extends cds.ApplicationService {
    private db!: cds.DatabaseService;

    private resolveCrawlerStartConfig(): ReturnType<typeof crawlerStartConfig> {
        return crawlerStartConfig(resolveNightgateRuntimeConfig(getNightgateConfig()));
    }

    /** Starts the crawler and ends an offline state that only the crawler caused. */
    private async startCrawlerNow(): Promise<void> {
        await startCrawler(this.resolveCrawlerStartConfig());
        noteCrawlerRunning();
    }

    async init(): Promise<void> {
        this.on('error', normalizeHttpError);
        attachReadLimits(this);
        attachHexInput(this);
        attachExactNumberAnswers(this);
        this.db = await cds.connect.to('db');

        try {
            await ensureSyncStateSingleton(this.db);
        } catch (err) {
            log.warn('SyncState init skipped:', errorMessage(err));
        }

        this.on(getSyncStatus, async (req) => {
            if (!checkRateClass('read', 'read', req)) return;
            // Read through the service's view, which leaves out the markers of the background passes.
            const syncState = await this.db.run(
                SELECT.one.from(PublicSyncState).where({ ID: 'SINGLETON' })
            );
            if (!syncState) return NO_SYNC_STATE;
            // The raw error text can name hosts and paths, so an anonymous caller does not get it.
            const { lastError: _withheld, ...answer } = syncState;
            return answer;
        });

        this.on(getHealth, async (req) => {
            if (!checkRateClass('read', 'read', req)) return;
            return buildHealth(this.db);
        });

        this.on(getReorgHistory, async (req) => {
            if (!checkRateClass('read', 'read', req)) return;
            const effectiveLimit = req.data.limit ?? 10;
            return this.db.run(
                SELECT.from(ReorgLog)
                    .orderBy('detectedAt desc')
                    .limit(effectiveLimit)
            );
        });

        this.on(getLiveness, async () => buildLiveness());

        this.on(getRuntimeInfo, async (req) => {
            if (!checkRateClass('read', 'read', req)) return;
            return buildRuntimeInfo();
        });
        this.on(getWorkerStatus, async () => buildWorkerStatus());

        this.on(getBoardStatus, async (req) => {
            if (!checkRateClass('read', 'read', req)) return;
            return buildBoardStatus(this.db);
        });

        this.on(getReceiptKey, async (req) => {
            if (!checkRateClass('read', 'read', req)) return;
            return receiptPublicKey();
        });

        this.on(getReadiness, async (req) => {
            const readiness = await buildReadiness(this.db);
            // Health checks only look at the status code, so "not ready" must be a 503.
            // `req.http` is missing on an internal call.
            if (readiness.ready !== true) req?.http?.res?.status(503);
            return readiness;
        });

        this.on(getMetrics, async () => buildMetricsText(this.db));

        this.on(pauseCrawler, async (req) => {
            if (reindexInProgress()) return req.reject(409, REINDEX_RUNNING);
            // A start under way would finish after this answer and leave the crawler running.
            if (crawlerStarting) return req.reject(409, CRAWLER_STARTING);
            if (!isCrawlerRunning()) return crawlerReply(false, 'Crawler is already paused');

            await stopCrawler();
            await this.db.run(
                UPDATE.entity(SyncState).set({
                    syncStatus: 'stopped'
                }).where({ ID: 'SINGLETON' })
            );

            return crawlerReply(false, 'Crawler paused');
        });

        this.on(resumeCrawler, async (req) => {
            // The crawler must not index again while blocks below it are still being removed.
            if (reindexInProgress()) return req.reject(409, REINDEX_RUNNING);
            if (crawlerStarting) return req.reject(409, CRAWLER_STARTING);
            if (isCrawlerRunning()) return crawlerReply(true, 'Crawler already running');

            crawlerStarting = true;
            try {
                const openReindex = await pendingReindexHeight(this.db);
                if (openReindex !== null) {
                    startReindex(this.db, openReindex, { stop: async () => true, start: () => this.startCrawlerNow(), emptyIndexStart: emptyIndexStartHeight(this.resolveCrawlerStartConfig()) })
                        .catch(err => log.error(`reindex from ${openReindex} failed: ${errorMessage(err)}`));
                    return crawlerReply(false, `A reindex from ${openReindex} is not finished. It finishes first, then the crawler starts.`);
                }
                await this.startCrawlerNow();
                return crawlerReply(true, 'Crawler resumed');
            } catch (err) {
                const message = errorMessage(err);
                return req.reject(500, `Failed to resume crawler: ${message}`);
            } finally {
                crawlerStarting = false;
            }
        });

        this.on(reindexFromHeight, async (req) => {
            // A missing height must not read as 0: that would roll back the whole index.
            const requestedHeight = nonNegativeInt64(req.data.height);
            if (requestedHeight === undefined) return req.reject(400, 'height must be a non-negative integer');
            if (reindexInProgress()) return req.reject(409, REINDEX_RUNNING);
            if (crawlerStarting) return req.reject(409, CRAWLER_STARTING);

            // No await before the claim: a second call in between would pass the check above.
            const crawler: ReindexCrawlerControl = {
                stop: async () => {
                    const wasRunning = isCrawlerRunning();
                    if (wasRunning) await stopCrawler();
                    return wasRunning;
                },
                start: () => this.startCrawlerNow(),
                emptyIndexStart: emptyIndexStartHeight(this.resolveCrawlerStartConfig())
            };
            const run = startReindex(this.db, requestedHeight, crawler);
            run.catch(() => { /* recorded in SyncState and the log by the reindex */ });

            // A long rollback continues in the background, so an HTTP timeout leaves nothing half done.
            const waitMs = configMs('NIGHTGATE_REINDEX_REPLY_WAIT_MS');
            let timer: NodeJS.Timeout | undefined;
            let finished: ReindexOutcome | null;
            try {
                finished = await Promise.race([
                    run,
                    new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), waitMs); })
                ]);
            } catch (err) {
                return req.reject(500, `Reindex failed: ${errorMessage(err)}. The crawler stays stopped until a reindex or resumeCrawler finishes the rollback.`);
            } finally {
                clearTimeout(timer);
            }
            if (finished === null) {
                const progress = reindexInProgress();
                const running: ReindexReply = {
                    status: 'running',
                    message: 'Reindex continues in the background. A running crawler resumes when it finishes. A failure shows in getSyncStatus.',
                    requestedHeight,
                    effectiveStartHeight: null,
                    blocksRolledBack: progress?.blocksRolledBack ?? 0,
                    transactionsRolledBack: progress?.transactionsRolledBack ?? 0,
                    crawlerResumed: false
                };
                return running;
            }

            const done: ReindexReply = {
                status: finished.resumeError ? 'partial' : 'ok',
                message: finished.resumeError
                    ? `Reindex prepared but crawler resume failed: ${finished.resumeError}`
                    : 'Reindex prepared',
                requestedHeight,
                effectiveStartHeight: finished.progress.effectiveStartHeight,
                blocksRolledBack: finished.progress.blocksRolledBack,
                transactionsRolledBack: finished.progress.transactionsRolledBack,
                crawlerResumed: finished.crawlerResumed
            };
            return done;
        });

        await super.init();
    }
}
