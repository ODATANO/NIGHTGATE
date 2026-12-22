// All settings with their type, default and limits. The environment wins over the camelCase CAP config key, which wins over the default.
// An invalid value or one below `min` logs a warning and uses the default. A value above `max` is capped, and every duration at the longest timer delay.
// This module does not import `@sap/cds`, because the worker loads it too.

export type ConfigKind = 'int' | 'ms' | 'bool' | 'string' | 'enum' | 'list' | 'url' | 'path' | 'secret';

export interface ConfigSpec {
    key: string;
    /** The key under `cds.requires.nightgate` when it is not the camel case of `key`. Dots name a nested key. */
    capKey?: string;
    /** The name of the variable in an older version. It is not read, and a start warns when it is set. */
    formerKey?: string;
    /** Only to track down a fault. The setting is no promise: it can change or go without notice. */
    diagnostic?: true;
    kind: ConfigKind;
    /** Used when the value is unset or invalid. */
    default?: number | string | boolean;
    min?: number;
    max?: number;
    /** `enum` only: the accepted values. Matched ignoring case. */
    values?: readonly string[];
    /** Read inside the wallet worker, so the value is copied to it. */
    worker?: boolean;
    doc: string;
}

export type ConfigValue = number | string | boolean | string[] | undefined;

/** `NIGHTGATE_WORKER_RPC_TIMEOUT_MS` -> `workerRpcTimeoutMs`; `ENCRYPTION_KEY` -> `encryptionKey`. */
export function camelConfigKey(key: string): string {
    const parts = key.replace(/^NIGHTGATE_/, '').toLowerCase().split('_');
    return parts[0] + parts.slice(1).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('');
}

/** The one key a setting has under `cds.requires.nightgate`. */
export function capConfigKey(spec: ConfigSpec): string {
    return spec.capKey ?? camelConfigKey(spec.key);
}

/** The value at a key of the CDS configuration, where dots name a nested key. */
export function capConfigValue(overrides: Record<string, unknown> | null | undefined, capKey: string): unknown {
    let at: unknown = overrides;
    for (const part of capKey.split('.')) {
        if (!at || typeof at !== 'object') return undefined;
        at = (at as Record<string, unknown>)[part];
    }
    return at;
}

export const VALID_NIGHTGATE_NETWORKS = ['preview', 'preprod', 'mainnet', 'stagenet', 'undeployed'] as const;
export const VALID_GRANTEE_BINDINGS = ['wallet', 'did', 'custom'] as const;

/** The longest delay a Node timer takes. A longer one fires after 1 ms.
 *  The upper limit of every `ms` setting without a `max` of its own. */
const MAX_TIMER_MS = 2_147_483_647;

const TABLE = [
    { key: 'NIGHTGATE_NETWORK', kind: 'enum', values: VALID_NIGHTGATE_NETWORKS, doc: 'Override `network`' },
    { key: 'NIGHTGATE_NODE_URL', kind: 'url', doc: 'Override `nodeUrl`' },
    { key: 'NIGHTGATE_ALLOW_MAINNET_SUBMISSION', kind: 'bool', doc: '`true` lets actions that submit a transaction run on mainnet, where they spend real NIGHT and DUST. Off by default, so a server pointed at mainnet only indexes and reads until the operator turns it on; such an action answers 403 until then.' },
    { key: 'NIGHTGATE_CRAWLER_NODE_URL', capKey: 'crawler.nodeUrl', kind: 'url', doc: 'Override `crawler.nodeUrl`' },
    { key: 'NIGHTGATE_INDEXER_HTTP_URL', kind: 'url', doc: 'Override `indexerHttpUrl` (e.g. point at local indexer container)' },
    { key: 'NIGHTGATE_INDEXER_WS_URL', kind: 'url', doc: 'Override `indexerWsUrl`; optional, derived from the HTTP URL when unset' },
    { key: 'NIGHTGATE_PROOF_SERVER_URL', kind: 'url', doc: 'Override `proofServerUrl`' },
    { key: 'NIGHTGATE_PROVING_MODE', kind: 'enum', values: ['server', 'wasm'], worker: true, doc: 'Proving mode `wasm` (in-process) or `server` (proof server). Unset: `server` when a proof server is configured, `wasm` otherwise. `initialize()` pins the effective value into the env for the worker.' },
    { key: 'NIGHTGATE_PROOF_TIMEOUT_MS', kind: 'ms', default: 300000, min: 1, worker: true, doc: 'Override `proofTimeoutMs`: deadline of one proof server request, its retries included. The proof-server container has its own job TTL (`MIDNIGHT_PROOF_SERVER_JOB_TIMEOUT`, default 600 s): raise both, or a finished-but-expired job answers 5xx and midnight-js re-proves.' },
    { key: 'NIGHTGATE_ZK_CONFIG_PUBLIC_URL', kind: 'url', doc: 'Public base URL advertised by `/contract-manifest` for the `/zk-config/...` routes (behind a reverse proxy); unset = relative URLs, resolved by the client against the origin it fetched the manifest from' },
    { key: 'NIGHTGATE_ZK_ASSET_URL', kind: 'string', doc: 'A `/zk-config` base the server fetches missing prover keys from (`<url>/<contract>/keys/<circuit>.prover`, verified against `keys/manifest.json`); `none`/`off` disables the fetch. Unset: the release assets named by the installed lineage package (`contract.json#zkAssetUrl`), no source for a foreign artifact. Offline installs run `scripts/fetch-contract-keys.mjs` once.' },
    { key: 'NIGHTGATE_CONTRACTS_DIR', kind: 'string', doc: "Root directories (path-delimiter separated) a runtime `registerContract` (admin) may point into; default: the working directory's `contracts/`. Importing an artifact executes its module, so paths outside are refused. The supported way to keep a consumer's artifacts outside the package: point it at that directory. The artifact's `@midnight-ntwrk/compact-runtime` import resolves from NIGHTGATE's own node_modules (worker snapshots and the registration probe), so the directory needs no node_modules of its own." },
    { key: 'NIGHTGATE_GRANTEE_BINDING', kind: 'enum', values: VALID_GRANTEE_BINDINGS, doc: 'Override `granteeBinding` (`wallet` / `did` / `custom`)' },
    { key: 'NIGHTGATE_ALLOW_SELF_SERVICE_GRANTEE_REGISTRATION', kind: 'bool', doc: 'Override `allowSelfServiceGranteeRegistration` (`false` / `0` / `no` / `off` disables)' },
    { key: 'NIGHTGATE_SESSION_TTL_MS', kind: 'ms', default: 86400000, min: 60000, max: 31536000000, doc: 'How long a wallet session lives after `connectWallet`; default 24 h, at most 365 days. A session listed as fee sponsor does not expire.' },
    { key: 'NIGHTGATE_CLOSE_SESSIONS_ON_RESTART', kind: 'bool', doc: 'Override `closeSessionsOnRestart` (default on): `false` keeps the previous process\'s wallet sessions open across a restart' },
    { key: 'NIGHTGATE_INSTANCE_ID', kind: 'string', doc: 'Stable operator-provided instance identifier; otherwise CF instance GUID, hostname, or a generated UUID' },
    { key: 'NIGHTGATE_REPLICA_COUNT', kind: 'int', min: 1, doc: 'Actual process/replica count. Must be `1`; takes precedence over CDS `replicaCount`' },
    { key: 'NIGHTGATE_ALLOW_UNAUTHENTICATED', kind: 'bool', default: false, doc: 'A server with `auth.kind: dummy` or `mocked` listens on `127.0.0.1` only. `true` permits such a kind in production (every request unauthenticated and privileged); local testing only. Without it such a server does not start.' },
    { key: 'NIGHTGATE_TRUST_PROXY', kind: 'int', default: 0, min: 0, doc: 'Number of reverse proxies in front of the server. The caller address for rate limits and the login throttle is then read from `X-Forwarded-For`, that many entries from the right; default `0` uses the address of the connection. Set it only when every request passes exactly these proxies, because a caller that reaches the server directly could name any address.' },
    { key: 'NIGHTGATE_DEBUG_WALLET_SYNC', kind: 'bool', default: false, doc: '`true` logs wallet sync-state persistence at debug level' },
    { key: 'NIGHTGATE_CRAWLER_ENABLED', capKey: 'crawler.enabled', kind: 'bool', doc: 'Override `crawler.enabled`: `false` / `0` / `no` / `off` disables the crawler at boot' },
    { key: 'NIGHTGATE_CRAWLER_FETCH_CONCURRENCY', formerKey: 'NIGHTGATE_FETCH_CONCURRENCY', capKey: 'crawler.fetchConcurrency', kind: 'int', min: 1, doc: 'Override `crawler.fetchConcurrency`.' },
    { key: 'NIGHTGATE_CRAWLER_RPC_BATCH_SIZE', formerKey: 'NIGHTGATE_RPC_BATCH_SIZE', capKey: 'crawler.rpcBatchSize', kind: 'int', min: 1, doc: 'Override `crawler.rpcBatchSize`.' },
    { key: 'NIGHTGATE_CRAWLER_START_HEIGHT', capKey: 'crawler.startHeight', kind: 'int', min: 2, doc: 'Override `crawler.startHeight`: first height to index while the index is EMPTY (the block below it is indexed as the parentless anchor). Unset means 2: block 0 has no events and cannot be stored, so block 1 is the first one. Ignored once the index holds blocks, so a restart resumes at the cursor.' },
    { key: 'NIGHTGATE_CRAWLER_MAX_BPS', capKey: 'crawler.maxBlocksPerSecond', kind: 'int', min: 1, doc: 'Override `crawler.maxBlocksPerSecond`: catch-up rate cap, so block ingestion can share a host with the submission side. Unset = unlimited.' },
    { key: 'NIGHTGATE_CRAWLER_FAULT_GUARD', kind: 'bool', doc: '`false` lets a node transport fault shut the server down again, as CAP does by default. On by default: the crawler retries such a fault on its own, and taking the process down costs every sponsor facade its warm-up. Absorbed faults are counted in `getMetrics()`.' },
    { key: 'NIGHTGATE_CRAWLER_DECODE_PAYLOADS', capKey: 'crawler.decodePayloads', kind: 'bool', doc: 'Override `crawler.decodePayloads`: decode stored ledger payloads in a pass behind the indexed tip (circuit names, transaction identifiers, zswap and DUST counts). Off by default; the decode runs in the decode worker.' },
    { key: 'NIGHTGATE_CRAWLER_INDEXER_SUPPLEMENT', capKey: 'crawler.indexerSupplement', kind: 'bool', doc: 'Override `crawler.indexerSupplement`: fill what a block does not carry (segments, contract state and balances, ledger-event streams, the DUST registration flag) from the Midnight indexer, in a pass behind the indexed tip. Off by default; it makes the index depend on a second source.' },
    { key: 'NIGHTGATE_CRAWLER_INDEXER_URL', capKey: 'crawler.indexerUrl', kind: 'url', doc: 'Override `crawler.indexerUrl`: the GraphQL endpoint the supplement pass reads. Default: the submission side\'s indexer (`NIGHTGATE_INDEXER_HTTP_URL`). A private indexer here keeps the pass off the public one, whose edge blocks the whole host IP under load, sponsor facades included.' },
    { key: 'NIGHTGATE_CRAWLER_CONTRACT_STATE_HISTORY', capKey: 'crawler.contractStateHistory', kind: 'enum', values: ['none', 'watched', 'all'], doc: 'Override `crawler.contractStateHistory` (default `none`): which contract actions keep their full state from the supplement. Every action keeps a sha256 and the size, the newest state per contract is in `ContractStates`, and every deploy keeps its full state in each mode; `watched` keeps the full state of the contracts in `NIGHTGATE_CRAWLER_CONTRACT_STATE_WATCH`, `all` of every action (hundreds of KB each). Older states come from the indexer through `ContractStates/stateAt`.' },
    { key: 'NIGHTGATE_CRAWLER_CONTRACT_STATE_WATCH', capKey: 'crawler.contractStateWatch', kind: 'list', doc: 'Override `crawler.contractStateWatch`: comma-separated contract addresses (hex) whose full state per action is kept under `contractStateHistory: watched`.' },
    { key: 'NIGHTGATE_CRAWLER_SUPPLEMENT_MAX_BPS', capKey: 'crawler.supplementBlocksPerSecond', kind: 'int', min: 1, doc: 'Override `crawler.supplementBlocksPerSecond` (default 2): indexer requests per second of the supplement pass, one per block, paced per request. A hosted indexer may block the whole host IP (403 from their load balancer, also for the sponsor facades) at roughly 15 per second; on a 403 or 429 the pass backs off for one minute, doubling up to fifteen.' },
    { key: 'NIGHTGATE_INSTANCE_LEASE_TTL_MS', kind: 'ms', default: 90000, min: 15000, doc: 'The process running job loops, restart recovery and crawler holds a database lease renewed every third of this; a second process on the same database waits this long for an expired lease, then refuses to start. Default 90 s.' },
    { key: 'NIGHTGATE_JOB_LEASE_TTL_MS', kind: 'ms', default: 300000, min: 60000, doc: 'A `running` job whose heartbeat is older than this is reclaimed (re-dispatched with `attempt + 1`) unless it crossed the external-effect boundary; default 5 minutes, at least 60 s (twice the 30 s heartbeat).' },
    { key: 'NIGHTGATE_CHILD_JOB_WAIT_TIMEOUT_MS', kind: 'ms', min: 1, doc: 'Parent-workflow watchdog; defaults to the worker RPC timeout plus 5 minutes. Timeout is fail-closed while the child may continue.' },
    { key: 'NIGHTGATE_WORKER_RPC_TIMEOUT_MS', kind: 'ms', default: 1800000, min: 1, doc: 'Backstop timeout of one wallet-worker RPC (a proof or a submit); default 30 minutes.' },
    { key: 'NIGHTGATE_WORKER_DRAIN_MAX_MS', kind: 'ms', default: 600000, min: 1, doc: 'Upper bound of a worker rotation drain (in-flight submits complete first); default 10 minutes, then the worker is terminated and the cut calls fail `WORKER_ROTATED`.' },
    { key: 'NIGHTGATE_WORKER_YOUNG_GEN_MB', kind: 'int', default: 128, min: 0, max: 2048, doc: 'Young-generation size of the wallet worker thread (`resourceLimits.maxYoungGenerationSizeMb`); default 128, `0` = V8 default, clamped to 16..2048.' },
    { key: 'NIGHTGATE_WALLET_WORKERS', kind: 'int', default: 1, min: 1, max: 8, doc: 'Worker threads for user wallets; a wallet always lives in the same one (by its facade key). Each worker carries its own SDK, WASM and heap, so plan memory per worker. Default `1`.' },
    { key: 'NIGHTGATE_SPONSOR_WORKERS', kind: 'enum', default: 'shared', values: ['shared', 'dedicated'], doc: '`dedicated` gives every pool sponsor a worker thread of its own, so sponsored jobs and sponsor restores run side by side; `shared` (default) keeps them in the user workers. Bound sponsoring (a call that names a sponsor session) needs the caller\'s and the sponsor\'s wallet in one worker and answers 412 otherwise.' },
    { key: 'NIGHTGATE_WORKER_MAX_GENERATIONS', kind: 'int', default: 32, min: 0, worker: true, doc: 'Distinct artifact generations a worker loads before it rotates (drain + fresh thread); default 32.' },
    { key: 'NIGHTGATE_WORKER_GENERATION_CACHE', kind: 'int', default: 8, min: 1, worker: true, doc: 'Scaffold and provider cache size per worker (bounded cache of artifact generations); default 8.' },
    { key: 'NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', kind: 'path', worker: true, doc: 'Base directory of the immutable content-addressed artifact snapshots the worker proves from; default `<tmpdir>/nightgate-artifact-snapshots`, layout `<base>/<install>/<digest>`.' },
    { key: 'NIGHTGATE_ARTIFACT_SNAPSHOT_TTL_DAYS', kind: 'int', default: 14, min: 0, worker: true, doc: 'Snapshots no live process holds are swept after this many days; default 14.' },
    { key: 'NIGHTGATE_ARTIFACT_DIGEST_MAX_AGE_MS', kind: 'ms', default: 300000, min: 0, doc: 'How long the memoised current artifact digest (`getRuntimeInfo`, job resolves) may be trusted before the files are re-hashed regardless of their stat fingerprint.' },
    { key: 'NIGHTGATE_DUST_RACE_RETRIES', kind: 'int', default: 2, min: 0, doc: "Rebuild-retries of a bound deploy/call/batch on a transient dust race (`1010/170`, `1010/171`, `1010/196`, pre-mempool, fee unspent); default `2`. Each retry re-proves the call, hence smaller than the sponsor path's `NIGHTGATE_SPONSOR_DUST_RETRIES`. `0` disables." },
    { key: 'NIGHTGATE_DUST_RACE_BACKOFF_MS', kind: 'ms', default: 5000, min: 0, doc: 'Pause before such a rebuild, letting the dust wallet apply the spend it lost against; default `5000`.' },
    { key: 'NIGHTGATE_STALE_TRANSCRIPT_RETRIES', kind: 'int', default: 2, min: 0, doc: 'Rebuild-retries of a bound deploy/call/batch the node refused against the current contract state (`1010/104`, pre-mempool, fee unspent; typically the gas budget after another transaction on the same contract grew a map); default `2`. Each retry re-runs and re-proves the call against current state.' },
    { key: 'NIGHTGATE_STALE_TRANSCRIPT_BACKOFF_MS', kind: 'ms', default: 15000, min: 0, doc: 'Pause before such a rebuild, so the indexer serves the state that includes the competing transaction; default `15000`.' },
    { key: 'NIGHTGATE_PREWARM_SYNC_TIMEOUT_MS', kind: 'ms', default: 43200000, min: 1, doc: 'Absolute ceiling for the `connectWalletForSigning` prewarm sync-to-tip wait; default `43200000` (12 h). A backstop: the primary bound is `NIGHTGATE_PREWARM_STALL_MS`.' },
    { key: 'NIGHTGATE_PREWARM_STALL_MS', kind: 'ms', default: 600000, min: 0, worker: true, doc: 'Prewarm fails when `appliedIndex` has not advanced for this long, regardless of elapsed time; default `600000` (10 min). A slow-but-moving sync is not stalled. `0` disables the stall bound (ceiling only).' },
    { key: 'NIGHTGATE_SYNC_PROGRESS_STALE_S', kind: 'int', default: 60, min: 1, doc: '`getWalletSyncProgress` reports `stale: true` once its snapshot is older than this, or than two `NIGHTGATE_PROGRESS_WATCH_MS` when that is longer; default `60`. A syncing wallet pushes a snapshot about every 15 s, a caught-up one every `NIGHTGATE_PROGRESS_WATCH_MS`.' },
    { key: 'NIGHTGATE_WALLET_READ_SYNC_TIMEOUT_MS', kind: 'ms', default: 10000, min: 0, doc: 'Bounded sync gate for facade-backed read actions (`getWalletBalance`, fee estimates): a catching-up facade answers 503 `WALLET_SYNCING` after this instead of parking the request; default `10000`, `0` waits indefinitely.' },
    { key: 'NIGHTGATE_BALANCE_SYNC_TIMEOUT_MS', kind: 'ms', default: 180000, min: 1, worker: true, doc: 'Worker-side wait for a genuine wallet sync before balancing a transaction; default `180000`.' },
    { key: 'NIGHTGATE_SYNC_TIP_GAP', kind: 'int', default: 8, min: 0, worker: true, doc: 'Ledger events a wallet may be behind the newest event of its indexer stream and still count as synced; default `8`.' },
    { key: 'NIGHTGATE_SYNC_FRESHNESS_MS', kind: 'ms', default: 300000, min: 1, worker: true, doc: "How old the indexer's latest block may be for a wallet to count as synced (guards against a lagging self-hosted indexer, error 117); default `300000`." },
    { key: 'NIGHTGATE_STREAM_TIP_GRACE_MS', kind: 'ms', default: 180000, min: 0, worker: true, doc: 'A failed read of the ledger-event stream tip (one-shot indexer subscription, 10 s) reuses the last successful read within this window; an unknown tip fails the sync gate for that tick. Default `180000` (three progress-watch ticks), `0` = off.' },
    { key: 'NIGHTGATE_INDEXER_TIP_GRACE_MS', kind: 'ms', default: 180000, min: 0, worker: true, doc: "A failed read of the indexer's newest block (HTTP query, then the `blocks` subscription, 15 s + 10 s) reuses the last successful read within this window; its block timestamp still ages against `NIGHTGATE_SYNC_FRESHNESS_MS`, and an unknown tip fails the sync gate for that tick. Default `180000` (three progress-watch ticks), `0` = off." },
    { key: 'NIGHTGATE_PROGRESS_WATCH_MS', kind: 'ms', default: 60000, min: 15000, worker: true, doc: "Interval of the worker's progress watch: pushes each facade's sync-gate verdict to `getWalletSyncProgress` and `getSponsorPoolStatus` and checks restored sub-wallets for a rejected replay; default `60000`, floor 15 s." },
    { key: 'NIGHTGATE_SNAPSHOT_REPLAY_RESET_MS', kind: 'ms', default: 300000, min: 0, worker: true, doc: 'A sub-wallet restored from a snapshot that stays at its restored offset while the ledger rejects its replayed events (dust: event older than the synced time or commitment below the tree index; shielded: commitment below the tree index) is replaced by a fresh one syncing from genesis once both have lasted this long; default `300000`, `0` disables the replacement.' },
    { key: 'NIGHTGATE_DISCLOSURE_REINDEX_RETRY_MS', kind: 'ms', default: 1800000, min: 0, doc: 'When the disclosure reindex after a landed grant, revoke or retract fails, a `reindexDisclosures` job retries it with backoff for this long before failing `DISCLOSURE_REINDEX_FAILED`; default `1800000` (30 min), `0` = one attempt.' },
    { key: 'NIGHTGATE_SYNC_STATE_LOG_MS', kind: 'ms', default: 600000, min: 0, worker: true, doc: 'Interval of the per-facade INFO line `sync-state` (dust `appliedIndex` and `syncTime`, shielded `appliedIndex` and `firstFree`) written from the state save tick; default `600000`, `0` disables it.' },
    { key: 'NIGHTGATE_STATE_AT_INDEXER_RATE', kind: 'int', default: 2, min: 1, doc: 'Indexer reads per second for `ContractStates/stateAt` and `Blocks/ledgerParametersAt`, across all callers of this server, when the database lacks the answer; default `2`. Equal requests share one read. Keep it low against a hosted indexer, which may block the host IP when it gets too many requests; raise it for an own indexer.' },
    { key: 'NIGHTGATE_STATE_AT_CACHE_MB', kind: 'int', default: 64, min: 0, max: 4096, doc: 'Contract states from the indexer at the block of one of their actions, kept for `ContractStates/stateAt` once that block is finalized in the index, as megabytes of their base64 form. Such a state never changes, so a repeated read does not ask the indexer; `0` keeps none. Default `64`.' },
    { key: 'NIGHTGATE_DECODE_WORKER_RPC_TIMEOUT_MS', kind: 'ms', default: 60000, min: 1000, doc: 'Timeout of one call into the decode worker, which reads contract state from the indexer and decodes it; default `60000`.' },
    { key: 'NIGHTGATE_READINESS_DB_TIMEOUT_MS', kind: 'ms', default: 2000, min: 100, doc: 'How long `getReadiness()` waits for its database read before reporting `database: false`; default `2000`. The probe answers in bounded time even when the pool is exhausted.' },
    { key: 'NIGHTGATE_EVENT_LOOP_LAG_WARN_MS', kind: 'ms', default: 500, min: 0, doc: 'Event-loop delay (p99 over the last 30 s) above which the main thread logs its lag and the database pool wait depth; default `500`, `0` = never log. The gauges in `getMetrics()` are always present.' },
    { key: 'NIGHTGATE_SAVE_INTERVAL_MS', kind: 'ms', default: 60000, min: 10000, worker: true, doc: 'Wallet-state save tick of the worker; default `60000`, floor 10 s.' },
    { key: 'NIGHTGATE_DUST_SNAPSHOT_COLLAPSE', kind: 'bool', default: false, worker: true, doc: '`true` saves the dust snapshot with foreign generation leaves collapsed (restore in seconds instead of minutes); falls back to the full snapshot when the collapsed one does not restore to the same roots, balance and UTXOs; the save at stop leaves the dust part out instead, so the last confirmed one stands. The restore check runs in a helper thread of the wallet worker. Default `false`.' },
    { key: 'NIGHTGATE_DUST_COLLAPSE_BUDGET_MS', kind: 'ms', default: 120000, min: 1000, worker: true, doc: 'How long the restore check of one collapsed dust snapshot may run in the helper thread, counted from its start; past it the save tick writes the full snapshot once and the helper is restarted, checks waiting behind it are not charged. Default `120000`.' },
    { key: 'NIGHTGATE_RESTORE_SAVE_ACK_TIMEOUT_MS', kind: 'ms', default: 30000, min: 1, worker: true, doc: 'How long a facade restore waits for the acknowledgement of its immediate re-save; default `30000`.' },
    { key: 'NIGHTGATE_DUST_COLD_START', kind: 'bool', default: false, worker: true, diagnostic: true, doc: '`true` starts the dust sub-wallet from the secret key instead of the persisted state.' },
    { key: 'NIGHTGATE_DUST_REGISTER_SETTLE_MS', kind: 'ms', default: 90000, min: 0, worker: true, doc: 'How long `registerForDustGeneration` waits for the registration to apply locally before it reports `settled: false`; default `90000`.' },
    { key: 'NIGHTGATE_PROVE_RATE_LIMIT', kind: 'int', default: 60, min: 1, doc: 'Rate class `prove`, calls per hour per session: contract calls and batches, token operations, the `prove*` actions, `anchorDocument`, `registerDocument`, `retractAttestation`, `purgeExpired`, the disclosure actions, `buildSponsorable`; a batch counts its claims. Default `60`. Every `NIGHTGATE_*_RATE_LIMIT` is replaced by `rateLimits` in `NIGHTGATE_SPONSOR_POLICY_FILE` while that names the class.' },
    { key: 'NIGHTGATE_DEPLOY_RATE_LIMIT', kind: 'int', default: 5, min: 1, doc: 'Rate class `deploy`, `deployContract` calls per hour per session; default `5`.' },
    { key: 'NIGHTGATE_SPONSOR_RATE_LIMIT', kind: 'int', default: 120, min: 1, doc: 'Rate class `sponsor`, calls per hour per principal that the pool or a pinned sponsor pays for: `sponsorFinalized`, `sponsorUnbound`, `sponsorSwap`, `sponsorTransfer`, `mintFactoryToken`; default `120`.' },
    { key: 'NIGHTGATE_COMPUTE_RATE_LIMIT', kind: 'int', default: 120, min: 1, doc: 'Rate class `compute`, calls per hour per principal that compute or write without a transaction: `prepareDocumentProof`, `prepareMembershipSet`, `claimDisclosure`, `grantDisclosureToHolders`, `revokeHolderDisclosure`, `postSwapOffer`, `retireSwapOffer`, `reindexDisclosures` (per contract); default `120`.' },
    { key: 'NIGHTGATE_READ_RATE_LIMIT', kind: 'int', default: 60, min: 1, doc: 'Rate class `read`, calls per minute per principal: `listSwapOffers`, `getSwapOffer`, `deriveTokenType`, `verifyDocument`, `verifyPredicateAttestation`, `getRuntimeInfo`, `getReorgHistory`, `getWalletBalance`, `getWalletSyncProgress`, `getSponsorPoolStatus`, `estimateSendTokenFee`, `getGrantUsage`, and the open probes `getHealth`, `getSyncStatus`, `getBoardStatus` and `getReceiptKey` per client address; default `60`.' },
    { key: 'NIGHTGATE_QUERY_RATE_LIMIT', kind: 'int', default: 600, min: 1, doc: 'Rate class `query`, reads per minute per principal: every entity read, the bound read functions, `getJobStatus` and the analytics functions. Each part of a `$batch` counts on its own; default `600`.' },
    { key: 'NIGHTGATE_QUERY_TIMEOUT_MS', kind: 'ms', default: 15000, min: 0, doc: 'PostgreSQL stops a statement of an entity read or a read function after this time, and the read answers 504 `QUERY_TIMEOUT`; default `15000`, `0` = no limit. SQLite has no such limit.' },
    { key: 'NIGHTGATE_QUERY_CONCURRENCY', kind: 'int', default: 4, min: 1, doc: 'Most entity reads and read functions one principal may run at the same time; one more answers 429. `getJobStatus` does not count. Default `4`.' },
    { key: 'NIGHTGATE_BATCH_MAX_PARTS', kind: 'int', default: 20, min: 1, doc: 'Most requests one `$batch` may carry; more answers 429. An explicit `cds.odata.batch_limit` wins; default `20`.' },
    { key: 'NIGHTGATE_VERIFY_RATE_LIMIT', kind: 'int', default: 600, min: 1, doc: 'Rate class `verify`, calls per minute per principal: `verifyAttestation`, `verifyPredicate`, `verifyDisclosure` on the service that needs credentials; default `600`.' },
    { key: 'NIGHTGATE_STATE_DECODE_CACHE_MB', kind: 'int', default: 64, min: 0, max: 4096, doc: 'Decoded contract states kept for the state readers, as megabytes of their serialized form. A state is decoded once and reused until the indexer returns other bytes; `0` decodes on every read. Default `64`.' },
    { key: 'NIGHTGATE_WALLET_RATE_LIMIT', kind: 'int', default: 10, min: 1, doc: 'Rate class `wallet`, calls per minute per principal: `connectWallet`, `sendToken`, `registerForDustGeneration`, `deregisterFromDustGeneration`; default `10`.' },
    { key: 'NIGHTGATE_SIGNING_RATE_LIMIT', formerKey: 'NIGHTGATE_SIGNING_KEY_RATE_LIMIT', kind: 'int', default: 10, min: 1, doc: 'Rate class `signing`, `connectWalletForSigning` and `deriveWalletInfo` attempts per hour per principal; default `10`.' },
    { key: 'NIGHTGATE_ADMIN_RATE_LIMIT', kind: 'int', default: 10, min: 1, doc: 'Rate class `admin`, grant administration calls (`createAgentGrant`, `createAgentGrants`, `updateAgentGrant`, `rotateAgentGrantToken`, `revokeAgentGrant`) per hour per principal; default `10`.' },
    { key: 'NIGHTGATE_GRANT_DEFAULT_JOBS_PER_HOUR', kind: 'int', min: 1, doc: '`maxJobsPerHour` of a grant whose creation does not name it. Unset = no hourly budget.' },
    { key: 'NIGHTGATE_GRANT_DEFAULT_JOBS_PER_DAY', kind: 'int', min: 1, doc: '`maxJobsPerDay` of a grant whose creation does not name it. Unset = no daily budget.' },
    { key: 'NIGHTGATE_PUBLIC_VERIFY', kind: 'bool', default: false, doc: 'Serve `verifyAttestation`, `verifyPredicate` and `verifyDisclosure` without credentials under `/odata/v4/midnight-verify` (the image admits the path unauthenticated and answers CORS preflight with `*`); default off, the functions answer `404 PUBLIC_VERIFY_DISABLED`.' },
    { key: 'NIGHTGATE_PUBLIC_VERIFY_RATE_LIMIT', kind: 'int', default: 60, min: 1, doc: 'Rate class `public-verify`, public verify calls per minute per client address; default `60`.' },
    { key: 'NIGHTGATE_CLAIM_LIFETIME_S', kind: 'int', default: 31536000, min: 60, doc: 'Default claim lifetime in seconds for the `prove*` actions when the caller passes no `validUntil`; default one year, the vault caps a claim at five years ahead.' },
    { key: 'NIGHTGATE_FEE_SPONSOR_SESSIONS', formerKey: 'NIGHTGATE_FEE_SPONSOR_SESSION', capKey: 'feeSponsorSessions', kind: 'list', doc: 'Comma list of platform fee-sponsor session ids (the pool); overrides `feeSponsorSessions`. A listed wallet only pays fees: as the acting session of an action that signs, moves coins or registers it answers 403.' },
    { key: 'NIGHTGATE_SUBMIT_TRANSPORT_RETRIES', kind: 'int', default: 2, min: 0, worker: true, doc: 'Resends of the SAME finalized transaction when nothing reached the node (connect phase failed) or the send itself died (websocket closed mid-send, `ECONNRESET`; the indexer is probed for the identifier first, and a resend the node refuses is looked up there too); never a node reject, never a reply-less wait. Default `2`, `0` disables. No rebuild, no re-proving. Applies to every submit: deploy/call/batch, sends, dust registration, bound and unbound sponsoring.' },
    { key: 'NIGHTGATE_SUBMIT_TRANSPORT_BACKOFF_MS', kind: 'ms', default: 5000, min: 0, worker: true, doc: 'Pause before such a resend; default `5000`.' },
    { key: 'NIGHTGATE_SUBMIT_LANDED_PROBE_MS', kind: 'ms', default: 30000, min: 0, worker: true, doc: 'How long the worker polls the indexer for the transaction identifier before a resend, and after a resend was rejected (a reply lost on the first send may still have reached the node); default `30000`. A landed transaction is reported as submitted only with ledger result `SUCCESS`; in a block but not applied fails as `TxFailedError` with the block height (fee spent).' },
    { key: 'NIGHTGATE_SUBMIT_INTENT_ACK_TIMEOUT_MS', kind: 'ms', default: 120000, min: 1000, worker: true, doc: 'How long the worker waits for the main thread to record an announced transaction identifier before it gives up without broadcasting; default 2 minutes. The main thread waits at most as long for such a record before it answers the caller. Keep it above the database pool acquire timeout plus the lock-contention retries.' },
    { key: 'NIGHTGATE_SUBMIT_CONNECT_TIMEOUT_MS', kind: 'ms', default: 20000, min: 1, worker: true, doc: 'Connect phase of a dedicated-client submit: client creation plus socket; default `20000`. A timeout here sent nothing (`transport/not-sent`, retried once on a fresh client, then a clean pre-inclusion failure).' },
    { key: 'NIGHTGATE_SUBMIT_REQUEST_TIMEOUT_MS', kind: 'ms', default: 30000, min: 1, worker: true, doc: "Request phase of a dedicated-client submit: from the send until the node's first status (subscription acknowledged); default `30000`. A timeout here is ambiguous (`no-reply`): the transaction may or may not be in the pool, the job parks for the confirmer." },
    { key: 'NIGHTGATE_SUBMIT_LATE_GRACE_MS', kind: 'ms', default: 300000, min: 0, worker: true, doc: 'After a request or watch phase timeout the attempt keeps its node subscription open this long and logs a late status or reject under the transaction identifier (evidence only; the job is parked for the confirmer either way); default `300000`.' },
    { key: 'NIGHTGATE_SUBMIT_WATCH_TIMEOUT_MS', kind: 'ms', default: 75000, min: 1, worker: true, doc: "Watch phase of a submit: from the node's first status until InBlock (or Finalized, `NIGHTGATE_SUBMIT_WAIT`); default `75000`. A timeout here is ambiguous: the node took the request and nothing was included in time; the indexer is asked for 90 s, then the job parks for the confirmer. On the facade (bound) path this is the whole wait after the send." },
    { key: 'NIGHTGATE_REINDEX_REPLY_WAIT_MS', kind: 'ms', default: 20000, min: 0, doc: 'How long `reindexFromHeight` waits for its rollback before it answers `status: running` and lets it finish in the background; default `20000`. The rollback removes 2000 blocks per committed transaction, from the tip down.' },
    { key: 'NIGHTGATE_BROADCAST_EXPIRY_MARGIN_MS', kind: 'ms', default: 300000, min: 0, doc: 'A job whose transaction the indexer does not know gets `chainStatus: dropped` and `BROADCAST_NOT_INCLUDED` once the indexer tip is this far past the transaction\'s validity window (ttl); default `300000`. A parked job also ends `failed`, a `succeeded` job keeps its status. The ttl is recorded at the submit intent; rows without one use the submit time plus one hour.' },
    { key: 'NIGHTGATE_CHAIN_CONFIRM_LOOKUPS_PER_MINUTE', kind: 'int', default: 120, min: 1, doc: 'Indexer lookups per minute of the chain-outcome confirmer, over all jobs; default `120`. One lookup asks the indexer up to twice.' },
    { key: 'NIGHTGATE_CHAIN_CONFIRM_BACKOFF_MAX_MS', kind: 'ms', default: 1800000, min: 1000, doc: 'Longest pause before the confirmer asks again about a job whose transaction has no outcome yet. The pause starts at 5 s and doubles per lookup; default 30 minutes.' },
    { key: 'NIGHTGATE_SPONSOR_POLICY_FILE', kind: 'path', doc: 'Path to a JSON file `{ "allowedContracts": [], "allowedCircuits": [], "allowedTokenTypes": [], "allowContractMints": false, "allowSwaps": false, "shareMintedTokenTypes": false, "contractCircuits": { "<address>": "*" }, "rateLimits": { "prove": 60 } }` that replaces `NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS`/`_CIRCUITS` while set; `rateLimits` names rate classes and replaces their `NIGHTGATE_*_RATE_LIMIT` keys. `contractCircuits` maps a contract address (64 hex) to `"*"` or a circuit list that replaces `allowedCircuits` for calls on that contract; the contract counts as allowed. Calls on a grant\'s `deployedContracts` are exempt from `allowedCircuits`. Re-read per sponsored call behind an mtime cache, so the sponsor policy changes without a container recreate. Fail-closed: an unreadable or invalid file keeps the last good policy, and with none loaded yet sponsored calls answer `503 SPONSOR_POLICY_UNAVAILABLE`.' },
    { key: 'NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS', kind: 'list', doc: 'Comma list of contract addresses a sponsor pays for (platform floor); empty = any contract may be called. The same list names the contracts an unshielded offer may pay into besides the called one, and there an empty list names none. Replaced by `NIGHTGATE_SPONSOR_POLICY_FILE` while that is set.' },
    { key: 'NIGHTGATE_SPONSOR_ALLOWED_CIRCUITS', kind: 'list', doc: 'Comma list of circuit names a sponsor pays for (platform floor); empty = any. Replaced by `NIGHTGATE_SPONSOR_POLICY_FILE` while that is set.' },
    { key: 'NIGHTGATE_SPONSOR_ALLOWED_TOKEN_TYPES', kind: 'list', doc: 'Comma list of raw shielded token types (64 hex, what `deriveTokenType` returns) whose zswap offers the sponsor also pays for: a contract minting its own token to the caller, a caller spending that token into the contract. Unset = no offer at all (the default). Also `allowedTokenTypes` in the policy file and on a grant (effective = floor ∩ grant; the floor must open it, a grant only narrows). The shape check then requires every net change of the offer (`deltas`, public per type) to be on a listed type, never NIGHT, every contract-owned coin to belong to a sponsorable contract, and a net change to exist OR a coin in the offer to be owned by a sponsorable contract (a burn nets to zero by construction: user input, contract transient, burn-address output; a zero-net offer without a contract coin is refused). User outputs are commitments, so a transfer of a listed type between users riding along is accepted by design: the sponsor pays dust, no sponsor value moves. An invalid entry fails closed (`503 SPONSOR_POLICY_UNAVAILABLE`).' },
    { key: 'NIGHTGATE_SPONSOR_ALLOW_CONTRACT_MINTS', kind: 'bool', default: false, doc: 'Also sponsors the zswap offer of a token that a contract call in the SAME transaction mints: `true`/`1`/`yes`. Off by default. The call declares its mints (`effects.shieldedMints`, domain separator and amount, bound by the proof); the type derived from domain separator and contract address has to be the offer\'s type, the contract sponsorable (allow-listed or deployed under the grant), the offer\'s net change negative and not larger than the declared amount. Such a type needs no entry in `allowedTokenTypes`, on the platform or on a grant. A transaction that moves the token without minting it (a payment into a contract, a swap) needs the entry, unless the token was minted under the caller\'s grant before: those types are recorded on the grant and count as listed while this switch is on. Also `allowContractMints` in the policy file.' },
    { key: 'NIGHTGATE_SPONSOR_SHARE_MINTED_TOKEN_TYPES', kind: 'bool', default: false, doc: 'Token types that landed sponsored mints created (table `LearnedTokenTypes`) count as listed for every grant, not only the minting one: `true`/`1`/`yes`. Off by default; needs `NIGHTGATE_SPONSOR_ALLOW_CONTRACT_MINTS`. A grant may still narrow to a subset with `allowedTokenTypes`. Also `shareMintedTokenTypes` in the policy file.' },
    { key: 'NIGHTGATE_SPONSOR_ALLOW_SWAPS', kind: 'bool', default: false, doc: 'Opens `sponsorSwap` on this deployment: `true`/`1`/`yes`. Off by default. The sponsor pays the dust of a shielded swap handed over as two proven, unbound halves; a token caller additionally needs `sponsorSwap` in its grant\'s `allowedActions`. Each half gives one token type and wants another, both in the effective `allowedTokenTypes`, never NIGHT; the halves mirror each other and the merged transaction balances. The terms are readable, the parties are not: a swap against a token amount of 1 is a transfer in effect, so this makes the sponsor a fee-free relay for the listed types, bounded by the rate limit and the grant\'s daily budget. Also `allowSwaps` in the policy file.' },
    { key: 'NIGHTGATE_SPONSOR_ALLOW_TRANSFERS', kind: 'bool', default: false, doc: 'Opens `sponsorTransfer` on this deployment: `true`/`1`/`yes`. Off by default. The sponsor pays the dust of a plain transfer the caller built from its own coins; a token caller additionally needs `sponsorTransfer` in its grant\'s `allowedActions`. A shielded transfer: the declared token type must be in the effective `allowedTokenTypes`. The transfer carries an offer and nothing else, nets to zero and spends at most `NIGHTGATE_SPONSOR_MAX_INPUTS` coins; its recipient and amount are commitments the sponsor cannot read, so the declaration is recorded, not verified. An unshielded transfer, NIGHT included, also needs `NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS`; its type, amount and recipient are read from the transaction. Also `allowTransfers` in the policy file.' },
    { key: 'NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS', kind: 'bool', default: false, doc: 'Lets a sponsored call move unshielded tokens: the caller\'s own into the contract it calls, and the payouts the called contract requires: `true`/`1`/`yes`. Off by default. A token caller additionally needs `allowUnshieldedOffers` on its grant. The intent\'s unshielded offer must sit next to a sponsorable call, balance per token type on the ledger (inputs and contract payouts = outputs + what the called circuit takes in), send every output to a sponsorable contract, back to an input owner, or to a recipient the call\'s proven result pays (`claimedUnshieldedSpends`), and move only NIGHT or a type in `NIGHTGATE_SPONSOR_ALLOWED_UNSHIELDED_TOKEN_TYPES`; caller dust actions stay refused. The contract decides who is paid; the sponsor adds dust only, never value. Together with `NIGHTGATE_SPONSOR_ALLOW_TRANSFERS` it also opens `sponsorTransfer` for a plain unshielded transfer to one address. Also `allowUnshieldedOffers` in the policy file.' },
    { key: 'NIGHTGATE_SPONSOR_ALLOWED_UNSHIELDED_TOKEN_TYPES', kind: 'list', doc: 'Comma list of raw unshielded token types (64 hex) a sponsored unshielded offer may move besides NIGHT, which is always allowed. Unset = NIGHT only. Also `allowedUnshieldedTokenTypes` in the policy file and on a grant (the grant only narrows). An invalid entry fails closed (`503 SPONSOR_POLICY_UNAVAILABLE`).' },
    { key: 'NIGHTGATE_TOKEN_FACTORY_CONTRACT', kind: 'string', doc: 'Address (64 hex) of the token-factory deployment `mintFactoryToken` and `burnFactoryToken` use when the call names no `contractAddress`. Unset: the call must name the factory.' },
    { key: 'NIGHTGATE_SPONSOR_MAX_INPUTS', formerKey: 'NIGHTGATE_SPONSOR_SWAP_MAX_INPUTS', kind: 'int', default: 4, min: 1, worker: true, doc: 'Most zswap inputs one half of a sponsored swap, or a sponsored transfer, may carry; default `4`. Either carries at most two outputs (the coin it pays, its change). Every coin adds about 5 kB to the transaction: two halves with 4 inputs and 2 outputs each merge to about 60 kB, with 5 inputs each to about 70 kB, so a higher value also needs a higher `NIGHTGATE_SPONSOR_MAX_TX_BYTES`.' },
    { key: 'NIGHTGATE_SPONSOR_MAX_TX_BYTES', kind: 'int', default: 65536, min: 1, worker: true, doc: 'Byte ceiling of a sponsored call transaction or unshielded transfer the worker accepts; default `65536`.' },
    { key: 'NIGHTGATE_SPONSOR_MAX_DEPLOY_BYTES', kind: 'int', default: 40960, min: 1, worker: true, doc: 'Byte ceiling of a sponsored DEPLOY transaction (a deploy writes verifier keys on chain and costs a multiple of a call); default `40960`.' },
    { key: 'NIGHTGATE_SPONSOR_MAX_MAINTENANCE_BYTES', kind: 'int', default: 40960, min: 1, worker: true, doc: 'Byte ceiling of a sponsored maintenance update transaction (an update that inserts verifier keys writes them on chain like a deploy); default `40960`.' },
    { key: 'NIGHTGATE_SUBMIT_WAIT', formerKey: 'NIGHTGATE_SPONSOR_WAIT', kind: 'enum', default: 'inblock', values: ['inblock', 'finalized'], worker: true, doc: 'Submission stage every submit waits for on its dedicated node client: `inblock` (default) or `finalized`. The indexer confirmer records the final inclusion on the job either way.' },
    { key: 'NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS', formerKey: 'NIGHTGATE_SPONSOR_INDEXER_VISIBLE_MS', kind: 'ms', default: 30000, min: 0, worker: true, doc: 'After the awaited status (InBlock or Finalized), bounded wait until the indexer shows the transaction and check its ledger result there (in a block but not applied fails as `TxFailedError`); `0` skips the wait and the check, the indexer confirmer still records the outcome on the job; default `30000`.' },
    { key: 'NIGHTGATE_SPONSORED_CALLER_SYNC', kind: 'enum', default: 'wait', values: ['wait', 'skip'], worker: true, doc: '`skip` omits the caller-side wallet sync when balancing a sponsored transaction (vault calls move no caller value).' },
    { key: 'NIGHTGATE_NOTE_LEASE_MS', kind: 'ms', default: 300000, min: 1, worker: true, doc: 'Lease on a dust note backing a sponsored transaction (parallel sponsoring from one wallet); a non-positive or non-numeric value falls back to the default `300000`.' },
    { key: 'NIGHTGATE_BACKING_WAIT_MS', kind: 'ms', default: 300000, min: 0, worker: true, doc: 'How long an unbound sponsoring waits for a free dust backing before it refuses; default `300000`.' },
    { key: 'NIGHTGATE_SPONSOR_MAX_DUST_NOTES', kind: 'int', default: 4, min: 1, worker: true, doc: 'How many dust notes an unbound sponsoring may combine when no single note covers the fee; default `4`. Each comes from its own NIGHT UTXO. `1` pays every fee from one note.' },
    { key: 'NIGHTGATE_NOTE_SPENT_WAIT_MS', kind: 'ms', default: 30000, min: 0, worker: true, doc: 'How long a dust backing stays reserved after its sponsored spend went out, until the sponsor wallet no longer lists the spent note; default `30000`. Released earlier, the next spend on that backing would be built on the same note and rejected (`1010/196`). `0` releases at once.' },
    { key: 'NIGHTGATE_SPONSOR_PREWARM_SYNC_MS', kind: 'ms', default: 1800000, min: 0, doc: 'Prewarm brings pool members to the chain tip one at a time; this caps the wait per sponsor, default 30 min, `0` = build only.' },
    { key: 'NIGHTGATE_SPONSOR_REWARM_DELAY_MS', kind: 'ms', default: 30000, min: 0, doc: 'Wait after a wallet worker exited before its pool sponsors are loaded again; default `30000`. A failed load is retried with a doubled wait, at most 10 min.' },
    { key: 'NIGHTGATE_SPONSOR_STATUS_TIMEOUT_MS', kind: 'ms', default: 45000, min: 1, doc: 'Per-sponsor read cap of `getSponsorPoolStatus`; default `45000`.' },
    { key: 'NIGHTGATE_SPONSOR_LEASE_WAIT_MS', kind: 'ms', default: 120000, min: 0, doc: 'How long a sponsored job waits for a busy or cooling sponsor before it fails over or gives up; default `120000`.' },
    { key: 'NIGHTGATE_SPONSOR_COOLDOWN_MS', kind: 'ms', default: 120000, min: 0, doc: 'Bench time of a sponsor after a retryable failure; default `120000`.' },
    { key: 'NIGHTGATE_SPONSOR_DUST_RETRIES', kind: 'int', default: 4, min: 0, doc: 'Rebuild-retries of a sponsored transaction on a dust race, on the same sponsor, before the next sponsor takes over; default `4`.' },
    { key: 'NIGHTGATE_SPONSOR_DUST_BACKOFF_MS', kind: 'ms', default: 5000, min: 0, doc: 'Pause before such a rebuild; default `5000`.' },
    { key: 'ENCRYPTION_KEY', kind: 'secret', doc: 'At-rest secret (at least 32 characters) for viewing keys, seed keys and encrypted job commands; key id `1` of the ring. Without any key a random per-process dev key is used (rows do not survive a restart); **required** in production. Env only, no CAP mapping.' },
    { key: 'ENCRYPTION_KEYS', kind: 'secret', doc: 'Key ring `id=secret,id=secret` (ids `[A-Za-z0-9_-]{1,16}`); `ENCRYPTION_KEY` joins it as id `1`. Every secret is HKDF-stretched; new ciphertexts are `v3:<keyId>:...` envelopes (per-row data key wrapped by the ring key; key id, column and row bound as AAD). Env only, no CAP mapping.' },
    { key: 'NIGHTGATE_RECEIPT_SIGNING_KEY', kind: 'secret', doc: 'Ed25519 seed (64 hex) the instance signs job receipts with (`getJobStatus.receipt`, public key under `getReceiptKey`). Unset: derived from the active encryption key, so it changes with a key rotation. Env only, no CAP mapping.' },
    { key: 'ENCRYPTION_KEY_ACTIVE', kind: 'string', doc: 'Id of the ring key new ciphertexts are written under (required with more than one key). Startup refuses a database whose ciphertexts name a key id outside the ring; `scripts/rewrap-encryption-keys.mjs` moves rows to the active key (see docs/operations.md, key rotation). Env only, no CAP mapping.' }
] as const satisfies readonly ConfigSpec[];

export const CONFIG_TABLE: readonly ConfigSpec[] = TABLE;

type EnumValues = { [S in Extract<(typeof TABLE)[number], { kind: 'enum' }> as S['key']]: S['values'][number] };
/** A setting with a fixed list of values. */
export type EnumConfigKey = keyof EnumValues;
/** The values of an `enum` setting as the table spells them. */
export type EnumConfigValue<K extends EnumConfigKey> = EnumValues[K];

const BY_KEY: ReadonlyMap<string, ConfigSpec> = new Map(CONFIG_TABLE.map(s => [s.key, s]));

export function configSpec(key: string): ConfigSpec {
    const spec = BY_KEY.get(key);
    if (!spec) throw new Error(`config: '${key}' is not declared in CONFIG_TABLE`);
    return spec;
}

/** `raw` as the table spells it when it is one of the values of `key`, ignoring case. */
export function enumConfigValue<K extends EnumConfigKey>(key: K, raw: string): EnumConfigValue<K> | undefined {
    const word = raw.trim().toLowerCase();
    const values: readonly string[] = configSpec(key).values ?? [];
    const hit = values.find(v => v.toLowerCase() === word);
    return hit !== undefined && isEnumConfigValue(key, hit) ? hit : undefined;
}

function isEnumConfigValue<K extends EnumConfigKey>(key: K, value: string): value is EnumConfigValue<K> {
    return (configSpec(key).values ?? []).includes(value);
}

/** Secrets and the key ring settings are only read from the environment, never from the CAP config. */
export function isEnvOnlyKey(key: string): boolean {
    return key.startsWith('ENCRYPTION_') || BY_KEY.get(key)?.kind === 'secret';
}

export interface ParsedConfigValue {
    value: ConfigValue;
    /** Set when the value was rejected or capped. */
    warning?: string;
    /** Why the value was rejected. The next source applies then. */
    rejected?: string;
}

const TRUE_WORDS = new Set(['true', '1', 'yes', 'on']);
const FALSE_WORDS = new Set(['false', '0', 'no', 'off']);

/** Parses a raw value. undefined, null and '' count as unset. */
export function parseConfigValue(spec: ConfigSpec, raw: unknown): ParsedConfigValue {
    if (raw === undefined || raw === null) return { value: spec.default };
    if (typeof raw === 'string' && raw.trim() === '') return { value: spec.default };
    const text = typeof raw === 'string' ? raw.trim() : raw;
    const fallback = (why: string): ParsedConfigValue => ({
        value: spec.default,
        rejected: why,
        warning: `${spec.key}: ${why}; using ${spec.default === undefined ? 'no value' : `the default ${JSON.stringify(spec.default)}`}`
    });
    switch (spec.kind) {
        case 'int':
        case 'ms': {
            const n = typeof text === 'number' ? text : (typeof text === 'string' && /^[+-]?\d+$/.test(text) ? Number(text) : NaN);
            if (!Number.isInteger(n)) return fallback(`'${String(raw)}' is not an integer`);
            const v = n;
            if (spec.min !== undefined && v < spec.min) return fallback(`${v} is below the minimum ${spec.min}`);
            const max = spec.max ?? (spec.kind === 'ms' ? MAX_TIMER_MS : undefined);
            if (max !== undefined && v > max) {
                return { value: max, warning: `${spec.key}: ${v} is above the maximum ${max}; clamped to ${max}` };
            }
            return { value: v };
        }
        case 'bool': {
            if (typeof text === 'boolean') return { value: text };
            const word = String(text).toLowerCase();
            if (TRUE_WORDS.has(word)) return { value: true };
            if (FALSE_WORDS.has(word)) return { value: false };
            return fallback(`'${String(raw)}' is not a boolean (true/false/1/0/yes/no/on/off)`);
        }
        case 'enum': {
            const word = String(text).toLowerCase();
            const hit = (spec.values ?? []).find(v => v.toLowerCase() === word);
            if (hit === undefined) return fallback(`'${String(raw)}' is not one of ${(spec.values ?? []).join(' | ')}`);
            return { value: hit };
        }
        case 'list': {
            if (Array.isArray(text)) return { value: text.map(v => String(v).trim()).filter(Boolean) };
            return { value: String(text).split(',').map(s => s.trim()).filter(Boolean) };
        }
        case 'url':
        case 'path':
        case 'string':
        case 'secret':
            return { value: String(text) };
        default:
            return { value: String(text) };
    }
}

export function resolveConfigTable(
    env: Record<string, string | undefined>,
    overrides?: Record<string, unknown> | null
): { values: Record<string, ConfigValue>; warnings: string[] } {
    const values: Record<string, ConfigValue> = {};
    const warnings: string[] = [];
    for (const spec of CONFIG_TABLE) {
        const { value, warning } = resolveOne(spec, env, overrides);
        values[spec.key] = value;
        if (warning) warnings.push(warning);
    }
    return { values, warnings };
}

export function resolveOne(
    spec: ConfigSpec,
    env: Record<string, string | undefined>,
    overrides?: Record<string, unknown> | null
): ParsedConfigValue {
    const given = (v: unknown): boolean => v !== undefined && v !== null && String(v).trim() !== '';
    const capRaw = overrides && !isEnvOnlyKey(spec.key) ? capConfigValue(overrides, capConfigKey(spec)) : undefined;
    const fromCap = given(capRaw) ? parseConfigValue(spec, capRaw) : undefined;
    if (!given(env[spec.key])) return fromCap ?? { value: spec.default };
    const fromEnv = parseConfigValue(spec, env[spec.key]);
    if (!fromEnv.rejected || !fromCap || fromCap.rejected) return fromEnv;
    return { value: fromCap.value, warning: `${spec.key}: ${fromEnv.rejected}; using cds.requires.nightgate.${capConfigKey(spec)}` };
}

/** The settings table in docs/reference.md is generated from these rows. */
export function configTableMarkdownRows(): string[] {
    const fmtDefault = (spec: ConfigSpec): string => {
        if (spec.default === undefined) return '';
        return '`' + String(spec.default) + '`';
    };
    const fmtKind = (spec: ConfigSpec): string => {
        if (spec.kind === 'enum') return (spec.values ?? []).map(v => '`' + v + '`').join(' / ');
        const bounds = spec.min !== undefined || spec.max !== undefined
            ? ` (${spec.min !== undefined ? `min ${spec.min}` : ''}${spec.min !== undefined && spec.max !== undefined ? ', ' : ''}${spec.max !== undefined ? `max ${spec.max}` : ''})`
            : '';
        return spec.kind + bounds;
    };
    // A secret has no CDS key: it is read from the environment only.
    const fmtCapKey = (spec: ConfigSpec): string => (isEnvOnlyKey(spec.key) ? '' : '`' + capConfigKey(spec) + '`');
    return CONFIG_TABLE.map(spec =>
        `| \`${spec.key}\` | ${fmtCapKey(spec)} | ${fmtKind(spec)} | ${fmtDefault(spec)} | ${spec.doc}${spec.worker ? ' Read in the wallet worker.' : ''}${spec.formerKey ? ` Its former name \`${spec.formerKey}\` is not read.` : ''}${spec.diagnostic ? ' Diagnostic: it can change or go without notice.' : ''} |`);
}

/** A setting written under a CDS key that is not its one key: the camel case of its variable where the key is another,
 *  or the camel case of the variable's former name. Neither is read. */
export function formerCapKeys(overrides: Record<string, unknown> | null | undefined): Array<{ former: string; now: string }> {
    if (!overrides) return [];
    const found: Array<{ former: string; now: string }> = [];
    for (const spec of CONFIG_TABLE) {
        const now = capConfigKey(spec);
        const names = new Set([camelConfigKey(spec.key), ...(spec.formerKey ? [camelConfigKey(spec.formerKey)] : [])]);
        for (const former of names) {
            const value = overrides[former];
            if (former === now || value === undefined || value === null || value === '') continue;
            found.push({ former, now });
        }
    }
    return found;
}

/** The variables set under the name an older version gave them. They are not read. */
export function formerEnvKeys(env: Record<string, string | undefined>): Array<{ former: string; now: string }> {
    return CONFIG_TABLE
        .filter(spec => spec.formerKey !== undefined && String(env[spec.formerKey] ?? '').trim() !== '')
        .map(spec => ({ former: spec.formerKey!, now: spec.key }));
}
