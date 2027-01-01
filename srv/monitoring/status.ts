/** Builds the answers of the health, readiness, metrics and status functions of the indexer service. */

import cds from '@sap/cds';
import { errorMessage } from '../utils/errors';
import { withTimeout } from '../utils/timeout';
import { SyncState, BackgroundJobs } from '#cds-models/midnight';
import { getRuntimeTopology } from '../utils/runtime-topology';
import { packageVersion } from '../utils/package-version';
import {
    getNightgateConfig,
    resolveNightgateRuntimeConfig,
    getConfiguredNightgateNetwork,
    isNightgateNetwork,
    resolveEffectiveProvingMode
} from '../utils/nightgate-config';
import {
    listRegisteredContracts,
    getContractRegistration,
    getArtifactGenerationDigest,
    getCurrentArtifactDigest,
    slotWidthOf
} from '../submission/contract-registry';
import { getWalletWorkerStatus } from '../midnight/wallet-worker-client';
import { getDecodeWorkerStatus } from '../midnight/decode-worker-client';
import { dustCollapseStats } from '../midnight/dust-collapse-stats';
import { listWalletFacades } from '../submission/wallet-facade-builder';
import { readRuntimeState, readPrewarmState, type RuntimeState } from '../utils/runtime-state';
import { configMs } from '../utils/config';
import { eventLoopLagGauges } from './event-loop';
import { rateLimitedTotals } from '../utils/rate-classes';
import { absorbedCrawlerFaults } from '../crawler/crawler-fault-guard';
import { getActiveNodeProvider } from '../crawler/index';
import { readNodeHead, type NodeHeadReading } from '../crawler/node-head-watch';
import { readNodeInfo } from './node-info';
import { countIn, type DbRunner } from '../utils/db-types';
import type { getHealth, getLiveness, getReadiness, getRuntimeInfo, getWorkerStatus } from '#cds-models/NightgateIndexerService';

const { SELECT } = cds.ql;

type Answer<F extends (...args: never[]) => unknown> = NonNullable<Awaited<ReturnType<F>>>;
type WorkerStatus = Answer<typeof getWorkerStatus>;
type Readiness = Answer<typeof getReadiness>;

const metricPrefix = 'odatano_nightgate';

const processStartTime = Date.now();

const OPEN_JOB_STATUSES = ['pending', 'running', 'external_execution', 'submitted', 'reconciliation_required'];

/** A crawler that indexed nothing for this long counts as idle. */
const CRAWLER_ACTIVITY_WINDOW_MS = 5 * 60 * 1000;
/** A node without an answer for this long counts as silent. */
const NODE_ANSWER_WINDOW_MS = 60 * 1000;
/** A node whose finalized head did not change for this long counts as standing still. */
const NODE_HEAD_WINDOW_MS = 5 * 60 * 1000;

function crawlerEnabledFor(config: ReturnType<typeof getNightgateConfig>): boolean {
    return resolveNightgateRuntimeConfig(config).crawlerConfig?.enabled !== false;
}

export function buildLiveness(): Answer<typeof getLiveness> {
    const topology = getRuntimeTopology(getNightgateConfig());
    return {
        status: 'alive',
        timestamp: new Date().toISOString(),
        uptime: Math.floor((Date.now() - processStartTime) / 1000),
        instanceId: topology.instanceId
    };
}

export async function buildHealth(db: DbRunner): Promise<Answer<typeof getHealth>> {
    const config = getNightgateConfig();
    const topology = getRuntimeTopology(config);
    const syncState = await db.run(SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));

    if (!syncState) {
        return {
            status: 'unknown',
            chainHeight: 0,
            indexedHeight: 0,
            finalizedHeight: 0,
            lag: 0,
            finalizedLag: 0,
            blocksPerSecond: 0,
            syncStatus: 'stopped',
            instanceId: topology.instanceId,
            runtimeMode: topology.runtimeMode,
            replicaCount: topology.replicaCount,
            databaseKind: topology.databaseKind,
            topologyValid: topology.valid,
            runtimeWarnings: [...topology.errors, ...topology.warnings]
        };
    }

    // Large integers and decimals come back from the database as strings.
    const chainHeight = Number(syncState.chainHeight || 0);
    const indexedHeight = Number(syncState.lastIndexedHeight || 0);
    const finalizedHeight = Number(syncState.lastFinalizedHeight || 0);
    const lag = Math.max(chainHeight - indexedHeight, 0);
    const finalizedLag = Math.max(chainHeight - finalizedHeight, 0);
    const halted = crawlerEnabledFor(config) && (syncState.syncStatus === 'error' || syncState.syncStatus === 'stopped');
    const idle = syncState.lastIndexedAt != null && Date.now() - new Date(syncState.lastIndexedAt).getTime() >= CRAWLER_ACTIVITY_WINDOW_MS;
    let status = 'healthy';
    if (halted || lag > 100) status = 'unhealthy';
    else if (lag > 10 || (crawlerEnabledFor(config) && idle)) status = 'degraded';

    return {
        status,
        chainHeight,
        indexedHeight,
        finalizedHeight,
        lag,
        finalizedLag,
        blocksPerSecond: Number(syncState.blocksPerSecond || 0),
        syncStatus: syncState.syncStatus || 'stopped',
        instanceId: topology.instanceId,
        runtimeMode: topology.runtimeMode,
        replicaCount: topology.replicaCount,
        databaseKind: topology.databaseKind,
        topologyValid: topology.valid,
        runtimeWarnings: [...topology.errors, ...topology.warnings]
    };
}

interface IndexHead {
    height: number;
    at: number;  // epoch ms; 0 = nothing indexed yet; when the last block was stored
}

const seconds = (ms: number): number => Math.round(ms / 1000);

/** Why the node check fails, or null. Every reason is one that a restart of this server does not fix. */
function nodeFault(head: NodeHeadReading, index: IndexHead, now: number): string | null {
    const silentMs = now - (head.askedAt ?? head.startedAt);
    if (silentMs >= NODE_ANSWER_WINDOW_MS) return `node: no answer for ${seconds(silentMs)} s`;
    if (head.askedAt === null || head.height === null || head.movedAt === null) return null;
    // Asked after the last block was stored and still below it, so the node lost blocks the index holds.
    if (head.askedAt > index.at && head.height < index.height) {
        return `node: finalized head ${head.height} is ${index.height - head.height} block(s) behind the index`;
    }
    const stillMs = now - head.movedAt;
    if (stillMs >= NODE_HEAD_WINDOW_MS) return `node: finalized head ${head.height} has not moved for ${seconds(stillMs)} s`;
    return null;
}

/** Why the crawler check fails, or null. No `head` means no crawler runs. With `nodeOk` false an idle index is the node's fault. */
function crawlerFault(syncStatus: string | undefined, head: NodeHeadReading | null, nodeOk: boolean, index: IndexHead, now: number): string | null {
    if (syncStatus !== 'syncing' && syncStatus !== 'synced') return `crawler: sync status is ${syncStatus ?? 'unknown'}`;
    if (!head) return 'crawler: not running';
    if (!nodeOk || head.height === null || head.height <= index.height) return null;
    const idleMs = now - Math.max(index.at, head.startedAt);
    if (idleMs < CRAWLER_ACTIVITY_WINDOW_MS) return null;
    return `crawler: the node is ${head.height - index.height} block(s) ahead and no block was indexed for ${seconds(idleMs)} s`;
}

/** Answers in bounded time. The database read has its own timeout, all other checks read memory.
 *  While the sponsor pool warms, memory checks alone make it `ready`, so a slow start is not restarted.
 *  `node` judges the node by its own finalized head, `crawler` whether the index follows that head. */
export async function buildReadiness(db: DbRunner): Promise<Readiness> {
    const config = getNightgateConfig();
    const topology = getRuntimeTopology(config);
    // A disabled crawler does not make the server unready. Its checks simply pass.
    const crawlerEnabled = crawlerEnabledFor(config);

    // Both conditions are needed. `initialized` is also set when startup ended offline.
    const runtime = readRuntimeState();
    const initialisationOk = runtime.initialized && runtime.mode !== 'offline';
    const warming = initialisationOk && readPrewarmState().running;

    const checks = {
        database: false,
        crawler: !crawlerEnabled,
        node: !crawlerEnabled,
        runtime: topology.valid,
        initialization: initialisationOk
    };

    let syncStatus: string | undefined;
    const faults: string[] = [];
    try {
        const syncState = await withTimeout(
            db.run(SELECT.one.from(SyncState).where({ ID: 'SINGLETON' })),
            configMs('NIGHTGATE_READINESS_DB_TIMEOUT_MS')
        );
        checks.database = true;

        if (syncState && crawlerEnabled) {
            syncStatus = syncState.syncStatus ?? undefined;
            const now = Date.now();
            const index: IndexHead = {
                height: Number(syncState.lastIndexedHeight ?? 0),
                at: syncState.lastIndexedAt ? new Date(syncState.lastIndexedAt).getTime() : 0
            };
            // No reading means no crawler runs. There is nothing to judge the node by then, so its check passes.
            const head = readNodeHead();
            const nodeReason = head ? nodeFault(head, index, now) : null;
            const crawlerReason = crawlerFault(syncStatus, head, nodeReason === null, index, now);
            checks.node = nodeReason === null;
            checks.crawler = crawlerReason === null;
            for (const reason of [nodeReason, crawlerReason]) if (reason) faults.push(reason);
        }
    } catch {
        // Database unavailable or slow: checks.database stays false.
    }

    const ready = checks.runtime && checks.initialization
        && (warming || (checks.database && checks.crawler && checks.node));
    // `degraded`: started fine, but a check fails now (database, crawler or node).
    const phase: Readiness['phase'] = !runtime.initialized ? 'starting'
        : !initialisationOk ? 'failed'
        : warming ? 'warming'
        : !ready ? 'degraded'
        : crawlerEnabled && syncStatus === 'syncing' ? 'catching_up'
        : 'ready';

    return {
        ready,
        phase,
        crawlerEnabled,
        checks,
        initializationMode: runtime.mode,
        instanceId: topology.instanceId,
        runtimeMode: topology.runtimeMode,
        replicaCount: topology.replicaCount,
        databaseKind: topology.databaseKind,
        runtimeWarnings: [
            ...topology.errors,
            ...topology.warnings,
            ...(initialisationOk ? [] : [summariseInitFailure(runtime)]),
            ...faults
        ]
    };
}

/** Turns the startup error into a short public reason. The raw error can contain the database path and SQL, and anyone can call getReadiness. */
function summariseInitFailure(runtime: RuntimeState): string {
    if (runtime.mode === 'idle') {
        return 'not initialized: NIGHTGATE has not completed startup in this process';
    }
    const raw = runtime.lastError ?? '';
    if (/schema is not deployed/i.test(raw)) {
        return 'not initialized: database schema is not deployed or out of date, the server log names the steps';
    }
    if (/submission pipeline/i.test(raw)) {
        return 'not initialized: the submission pipeline did not start';
    }
    if (runtime.crawlerOnly) {
        return 'not initialized: the crawler failed to start';
    }
    return 'not initialized: startup failed, see the server log';
}

export function dbPoolGauges(db: unknown): { size: number; available: number; borrowed: number; pending: number } | null {
    const pools = (db as { pools?: unknown } | null | undefined)?.pools;
    if (!pools || typeof pools !== 'object') return null;
    const list = Object.values(pools as Record<string, unknown>)
        .filter((p): p is Record<string, unknown> => !!p && typeof (p as { size?: unknown }).size === 'number');
    if (list.length === 0) return null;
    const sum = (field: string) => list.reduce((n, p) => n + (Number.isFinite(p[field]) ? Number(p[field]) : 0), 0);
    return { size: sum('size'), available: sum('available'), borrowed: sum('borrowed'), pending: sum('pending') };
}

export async function buildMetricsText(db: DbRunner): Promise<string> {
    const syncState = await db.run(SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));

    const lines: string[] = [];
    const chainHeight = Number(syncState?.chainHeight || 0);
    const indexedHeight = Number(syncState?.lastIndexedHeight || 0);
    const lag = chainHeight - indexedHeight;
    const bps = Number(syncState?.blocksPerSecond || 0);
    const errors = syncState?.consecutiveErrors || 0;
    const uptimeSec = Math.floor((Date.now() - processStartTime) / 1000);
    const syncStatus = syncState?.syncStatus || 'stopped';
    const topology = getRuntimeTopology(getNightgateConfig());
    // Count in SQL. Loading the job rows would be most expensive exactly when many jobs are queued.
    const jobCounts = new Map<string, number>();
    let oldestQueuedSeconds = 0;
    try {
        const grouped = await db.run(
            SELECT.from(BackgroundJobs)
                .columns('status', 'count(*) as count')
                .where({ status: { in: OPEN_JOB_STATUSES } })
                .groupBy('status')
        ) || [];
        for (const row of grouped) jobCounts.set(row.status ?? 'unknown', countIn(row));

        const oldest = await db.run(
            SELECT.one.from(BackgroundJobs).columns('createdAt').where({ status: 'pending', createdAt: { '!=': null } }).orderBy('createdAt')
        );
        const oldestMs = oldest?.createdAt ? new Date(oldest.createdAt).getTime() : NaN;
        if (Number.isFinite(oldestMs)) oldestQueuedSeconds = Math.max(0, (Date.now() - oldestMs) / 1000);
    } catch {
        // Metrics must keep working while the schema is being updated or the database has problems.
    }
    const jobsIn = (...statuses: string[]) =>
        statuses.reduce((sum, status) => sum + (jobCounts.get(status) ?? 0), 0);
    const queuedCount = jobsIn('pending');
    const runningCount = jobsIn('running', 'external_execution', 'submitted');
    const reconciliationCount = jobsIn('reconciliation_required');

    lines.push(`# HELP ${metricPrefix}_chain_height Finalized head the crawler last saw`);
    lines.push(`# TYPE ${metricPrefix}_chain_height gauge`);
    lines.push(`${metricPrefix}_chain_height ${chainHeight}`);

    lines.push(`# HELP ${metricPrefix}_indexed_height Last indexed block height`);
    lines.push(`# TYPE ${metricPrefix}_indexed_height gauge`);
    lines.push(`${metricPrefix}_indexed_height ${indexedHeight}`);

    lines.push(`# HELP ${metricPrefix}_sync_lag Blocks between the finalized head the crawler last saw and the index`);
    lines.push(`# TYPE ${metricPrefix}_sync_lag gauge`);
    lines.push(`${metricPrefix}_sync_lag ${lag}`);

    lines.push(`# HELP ${metricPrefix}_blocks_per_second Indexing throughput`);
    lines.push(`# TYPE ${metricPrefix}_blocks_per_second gauge`);
    lines.push(`${metricPrefix}_blocks_per_second ${bps}`);

    lines.push(`# HELP ${metricPrefix}_consecutive_errors Consecutive indexing errors`);
    lines.push(`# TYPE ${metricPrefix}_consecutive_errors gauge`);
    lines.push(`${metricPrefix}_consecutive_errors ${errors}`);

    lines.push(`# HELP ${metricPrefix}_absorbed_transport_faults_total Node transport faults that did not shut the server down`);
    lines.push(`# TYPE ${metricPrefix}_absorbed_transport_faults_total counter`);
    lines.push(`${metricPrefix}_absorbed_transport_faults_total ${absorbedCrawlerFaults()}`);

    lines.push(`# HELP ${metricPrefix}_uptime_seconds Process uptime in seconds`);
    lines.push(`# TYPE ${metricPrefix}_uptime_seconds gauge`);
    lines.push(`${metricPrefix}_uptime_seconds ${uptimeSec}`);

    lines.push(`# HELP ${metricPrefix}_sync_status Sync status (0=stopped, 1=syncing, 2=synced, 3=error)`);
    lines.push(`# TYPE ${metricPrefix}_sync_status gauge`);
    const statusMap: Record<NonNullable<SyncState['syncStatus']>, number> = { stopped: 0, syncing: 1, synced: 2, error: 3 };
    lines.push(`${metricPrefix}_sync_status ${statusMap[syncStatus] ?? 0}`);

    lines.push(`# HELP ${metricPrefix}_runtime_topology_valid Runtime topology support (1=supported, 0=unsupported)`);
    lines.push(`# TYPE ${metricPrefix}_runtime_topology_valid gauge`);
    lines.push(`${metricPrefix}_runtime_topology_valid ${topology.valid ? 1 : 0}`);

    lines.push(`# HELP ${metricPrefix}_runtime_replicas Declared NIGHTGATE process/replica count`);
    lines.push(`# TYPE ${metricPrefix}_runtime_replicas gauge`);
    lines.push(`${metricPrefix}_runtime_replicas ${topology.replicaCount}`);
    lines.push(`# HELP ${metricPrefix}_runtime_database_info Database kind in the label, the value is always 1`);
    lines.push(`# TYPE ${metricPrefix}_runtime_database_info gauge`);
    lines.push(`${metricPrefix}_runtime_database_info{kind="${topology.databaseKind}"} 1`);
    lines.push(`# HELP ${metricPrefix}_jobs_queued Background jobs waiting to execute`);
    lines.push(`# TYPE ${metricPrefix}_jobs_queued gauge`);
    lines.push(`${metricPrefix}_jobs_queued ${queuedCount}`);
    lines.push(`# HELP ${metricPrefix}_jobs_running Background jobs currently executing or submitted`);
    lines.push(`# TYPE ${metricPrefix}_jobs_running gauge`);
    lines.push(`${metricPrefix}_jobs_running ${runningCount}`);
    lines.push(`# HELP ${metricPrefix}_jobs_reconciliation_required Jobs requiring external-state reconciliation`);
    lines.push(`# TYPE ${metricPrefix}_jobs_reconciliation_required gauge`);
    lines.push(`${metricPrefix}_jobs_reconciliation_required ${reconciliationCount}`);
    lines.push(`# HELP ${metricPrefix}_jobs_oldest_queued_seconds Age of the oldest queued job`);
    lines.push(`# TYPE ${metricPrefix}_jobs_oldest_queued_seconds gauge`);
    lines.push(`${metricPrefix}_jobs_oldest_queued_seconds ${oldestQueuedSeconds}`);

    const worker = getWalletWorkerStatus();
    lines.push(`# HELP ${metricPrefix}_wallet_worker_running Wallet worker thread alive (1=running, 0=not running)`);
    lines.push(`# TYPE ${metricPrefix}_wallet_worker_running gauge`);
    lines.push(`${metricPrefix}_wallet_worker_running ${worker.running ? 1 : 0}`);
    lines.push(`# HELP ${metricPrefix}_wallet_worker_inflight_rpcs Wallet worker calls awaiting an answer`);
    lines.push(`# TYPE ${metricPrefix}_wallet_worker_inflight_rpcs gauge`);
    lines.push(`${metricPrefix}_wallet_worker_inflight_rpcs ${worker.inFlightRpcs}`);
    lines.push(`# HELP ${metricPrefix}_wallet_worker_exits_total Wallet worker thread exits since process start`);
    lines.push(`# TYPE ${metricPrefix}_wallet_worker_exits_total counter`);
    lines.push(`${metricPrefix}_wallet_worker_exits_total ${worker.exitCount}`);
    lines.push(`# HELP ${metricPrefix}_wallet_worker_rotations_total Controlled wallet worker rotations (artifact generation budget) since process start`);
    lines.push(`# TYPE ${metricPrefix}_wallet_worker_rotations_total counter`);
    lines.push(`${metricPrefix}_wallet_worker_rotations_total ${worker.rotationCount ?? 0}`);

    lines.push(`# HELP ${metricPrefix}_rate_limited_total Requests answered 429 since process start, by limit`);
    lines.push(`# TYPE ${metricPrefix}_rate_limited_total counter`);
    for (const [name, count] of rateLimitedTotals()) lines.push(`${metricPrefix}_rate_limited_total{limit="${name}"} ${count}`);

    const decode = getDecodeWorkerStatus();
    lines.push(`# HELP ${metricPrefix}_decode_worker_running Decode worker thread alive (1=running, 0=not running)`);
    lines.push(`# TYPE ${metricPrefix}_decode_worker_running gauge`);
    lines.push(`${metricPrefix}_decode_worker_running ${decode.running ? 1 : 0}`);
    lines.push(`# HELP ${metricPrefix}_decode_worker_inflight_rpcs Decode worker calls awaiting an answer`);
    lines.push(`# TYPE ${metricPrefix}_decode_worker_inflight_rpcs gauge`);
    lines.push(`${metricPrefix}_decode_worker_inflight_rpcs ${decode.inFlightRpcs}`);
    lines.push(`# HELP ${metricPrefix}_decode_worker_exits_total Decode worker thread exits since process start`);
    lines.push(`# TYPE ${metricPrefix}_decode_worker_exits_total counter`);
    lines.push(`${metricPrefix}_decode_worker_exits_total ${decode.exitCount}`);

    const collapses = dustCollapseStats();
    if (collapses.size > 0) {
        lines.push(`# HELP ${metricPrefix}_dust_collapse_ms Last dust snapshot collapse of the wallet, restore check included`);
        lines.push(`# TYPE ${metricPrefix}_dust_collapse_ms gauge`);
        for (const [sessionId, s] of collapses) lines.push(`${metricPrefix}_dust_collapse_ms{session="${sessionId.slice(0, 16)}"} ${s.last.ms}`);
        lines.push(`# HELP ${metricPrefix}_dust_collapse_p99_ms Dust snapshot collapse, 99th percentile of the last 100 runs`);
        lines.push(`# TYPE ${metricPrefix}_dust_collapse_p99_ms gauge`);
        for (const [sessionId, s] of collapses) lines.push(`${metricPrefix}_dust_collapse_p99_ms{session="${sessionId.slice(0, 16)}"} ${s.p99Ms}`);
        lines.push(`# HELP ${metricPrefix}_dust_collapse_runs_total Save ticks per outcome: collapsed, uncollapsed (check failed or over budget), skipped (state unchanged)`);
        lines.push(`# TYPE ${metricPrefix}_dust_collapse_runs_total counter`);
        for (const [sessionId, s] of collapses) {
            for (const outcome of ['collapsed', 'uncollapsed', 'skipped'] as const) {
                lines.push(`${metricPrefix}_dust_collapse_runs_total{session="${sessionId.slice(0, 16)}",outcome="${outcome}"} ${s.runs[outcome]}`);
            }
        }
    }

    const loop = eventLoopLagGauges();
    lines.push(`# HELP ${metricPrefix}_event_loop_lag_p99_ms Main-thread event-loop delay, 99th percentile over the last window`);
    lines.push(`# TYPE ${metricPrefix}_event_loop_lag_p99_ms gauge`);
    lines.push(`${metricPrefix}_event_loop_lag_p99_ms ${loop.p99Ms}`);
    lines.push(`# HELP ${metricPrefix}_event_loop_lag_max_ms Main-thread event-loop delay, maximum over the last window`);
    lines.push(`# TYPE ${metricPrefix}_event_loop_lag_max_ms gauge`);
    lines.push(`${metricPrefix}_event_loop_lag_max_ms ${loop.maxMs}`);

    const pool = dbPoolGauges(db);
    if (pool) {
        const gauges = [
            ['size', 'Database connections open or being created'],
            ['available', 'Idle database connections'],
            ['borrowed', 'Database connections in use'],
            ['pending', 'Requests waiting for a database connection']
        ] as const;
        for (const [name, help] of gauges) {
            lines.push(`# HELP ${metricPrefix}_db_pool_${name} ${help}`);
            lines.push(`# TYPE ${metricPrefix}_db_pool_${name} gauge`);
            lines.push(`${metricPrefix}_db_pool_${name} ${pool[name]}`);
        }
    }

    return lines.join('\n') + '\n';
}

/** Version, network, proving mode, the crawler's node and a hash of each contract's compiled files.
 *  The hashes show why writes are refused after contract files changed on disk.
 *  Error texts can name hosts and paths, so only an admin gets them. */
export async function buildRuntimeInfo(admin: boolean): Promise<Answer<typeof getRuntimeInfo>> {
    const config = getNightgateConfig();
    const topology = getRuntimeTopology(config);

    const version = packageVersion();
    const provider = getActiveNodeProvider();

    const contracts = listRegisteredContracts().map(name => {
        const registration = getContractRegistration(name);
        let artifactDigest: string | null = null;
        let currentDigest: string | null = null;
        let digestError: string | null = null;
        try {
            artifactDigest = getArtifactGenerationDigest(name);
            currentDigest = getCurrentArtifactDigest(name);
        } catch (err) {
            digestError = admin ? errorMessage(err) : 'the contract files could not be read';
        }
        return {
            name,
            artifactDigest,
            currentDigest,
            // The files on disk changed after loading. Writes fail until a restart.
            digestStale: Boolean(artifactDigest && currentDigest && artifactDigest !== currentDigest),
            digestError,
            package: registration?.package?.name ?? null,
            version: registration?.package?.version ?? null,
            slotWidth: slotWidthOf(registration),
            privateStateId: registration?.privateStateId ?? null
        };
    });

    const configured = getConfiguredNightgateNetwork(config);
    return {
        version,
        apiVersion: version.split('.').slice(0, 2).join('.'),
        network: isNightgateNetwork(configured) ? configured : null,
        provingMode: resolveEffectiveProvingMode(config),
        instanceId: topology.instanceId,
        runtimeMode: topology.runtimeMode,
        databaseKind: topology.databaseKind,
        uptime: Math.floor((Date.now() - processStartTime) / 1000),
        node: provider ? await readNodeInfo(provider, admin) : null,
        contracts
    };
}

/** Wallet worker health. On purpose not part of readiness, which would take the server out of service whenever the worker is only busy. */
export function buildWorkerStatus(): WorkerStatus {
    const worker = getWalletWorkerStatus();
    // The main thread's list is the truth. The worker's progress data fills in later.
    const reported = new Map(worker.facades.map(f => [f.sessionId, f]));
    const facades: WorkerStatus['facades'] = listWalletFacades().map((walletKey) => {
        const f = reported.get(walletKey);
        return { walletKey, label: f?.label ?? null, caughtUp: f?.caughtUp ?? null, updatedAt: f?.updatedAt ?? null };
    });
    // Keep wallets that only the worker still reports. They show a mismatch worth seeing.
    for (const f of worker.facades) {
        if (!facades.some(x => x.walletKey === f.sessionId)) facades.push({ walletKey: f.sessionId, label: f.label, caughtUp: f.caughtUp, updatedAt: f.updatedAt });
    }
    return {
        started: worker.started,
        running: worker.running,
        inFlightRpcs: worker.inFlightRpcs,
        exitCount: worker.exitCount,
        rotationCount: worker.rotationCount ?? 0,
        lastExitCode: worker.lastExitCode,
        lastExitAt: worker.lastExitAt,
        rpcTimeoutMs: worker.rpcTimeoutMs,
        pool: worker.pool ?? null,
        workers: (worker.workers ?? []).map(w => ({ id: w.id, running: w.running, inFlightRpcs: w.inFlightRpcs, facadeCount: w.facades.length, walletKeys: w.facades })),
        facadeCount: facades.length,
        facades
    };
}
