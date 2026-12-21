# Operations

Running, monitoring, upgrading and recovering NIGHTGATE. Configuration keys: [reference.md#configuration](reference.md#configuration).

## Scripts at a glance

| Command | What it does |
|---|---|
| `npm run dev` | `cds watch` with a 12 GB heap. For code changes only |
| `npm run serve:sync` | `cds-serve` with a 12 GB heap, no watch. Use it for long syncs and e2e lanes |
| `npm run serve` | Plain `cds-serve` |
| `npm run deploy` | Creates the SQLite schema in `db/midnight.db` |
| `npm run sync:start` | `connectWallet` and `connectWalletForSigning` against `localhost:4004`, keys from `.env` |
| `npm run sync:probe` | Probes the local indexer on `localhost:8088` |
| `npm run check:server` | Health, readiness and sponsor state of a running server. Optional URL argument, sponsor via `NIGHTGATE_SPONSOR_SESSION_ID` |
| `node scripts/profile-workers.mjs [s]` | CPU profile of the main thread and every worker. Send `kill -USR1 <pid>` first |
| `npm run build`, `typecheck`, `lint`, `test` | Build, checks and the Vitest suite |
| `npm run check:release` | Release gate: lint, typecheck, the Vitest suite, `integration:offline`, the browser and package checks and the audit. `check:release:full` adds `integration:postgres` |
| e2e lanes | `deploy:e2e`, `sponsored-deploy:e2e`, `wasm-proving:e2e`, `wasm-contract:e2e`, `wasm-zswap:e2e`, `width32:e2e`, `field-predicate-batch:e2e`, `membership:e2e`, `document-diff:e2e`, `anchor-batch:e2e`, `dust-wedge:e2e`, `agent-layer:e2e`, `disclosure:e2e`, `state-verify:e2e`, `txbuilder:e2e`, `burst-sponsor:e2e`, `mint-token:e2e`. Each script header names its env vars. Run them against `serve:sync`, never `dev`. `wasm-zswap:e2e` and `mint-token:e2e` mint the test token of `@odatano/contract-shielded-token`, which only the development profile registers |
| integration lanes | `integration:offline` runs the lanes that need no network and no secret: `smoke:sdk`, `integration:providers`, `integration:wallet-keys`, `integration:wallet-facade`, `integration:contract-registry`, `integration:connector-routes`, `integration:utxo-identity`, `integration:schema-delta`. `integration:derive-wallet-info` needs `LACE_MNEMONIC`, `integration:postgres` a PostgreSQL |

`integration:postgres` starts a throwaway `postgres:16` container on port 15432 unless `NIGHTGATE_PG_URL` is set.

Operator tools, run with `node` from the repository root, or in the image with the server stopped as `docker compose -f docker/docker-compose.yml run --rm --no-deps --entrypoint node nightgate scripts/<tool>.mjs`: `scripts/apply-schema-delta.mjs`, `scripts/fetch-contract-keys.mjs`, `scripts/migrate-sqlite-to-postgres.mjs`, `scripts/rewrap-encryption-keys.mjs`, `scripts/compact-contract-state.mjs`, `scripts/adopt-chain.mjs`.

## Environment

`.env` in the repo root is read by CDS and by the scripts. Template: [.env.example](../.env.example).

```env
NIGHTGATE_NETWORK=mainnet
NIGHTGATE_NODE_URL=ws://<node-host>:9944
NIGHTGATE_INDEXER_HTTP_URL=http://<indexer-host>:8088/api/v4/graphql
NIGHTGATE_CRAWLER_ENABLED=false
LACE_VIEWING_KEY=<64 hex>
LACE_MNEMONIC="word1 word2 ... word24"
# ENCRYPTION_KEY=<64 hex>
```

`LACE_*` are for the scripts only. Never commit a mnemonic. Without an encryption key a random per-process key is used, so sessions and job commands do not survive a restart. Production refuses to start without one.

## Own Midnight indexer

The alternative to a hosted indexer is `midnightntwrk/indexer-standalone` in `docker/docker-compose.yml`. Comparison: [self-hosted.md](self-hosted.md).

```bash
docker compose -f docker/docker-compose.yml up -d indexer
npm run sync:probe
```

- It reads the node in `INDEXER_UPSTREAM_NODE_URL`. Empty means it refuses to start.
- Set `INDEXER_SECRET` to 32 bytes of hex with at least one `a-f` character. Without it the indexer does not start. Keep it: stored data is read only with the same secret.
- Node and indexer listen on `127.0.0.1`. `NODE_BIND_ADDRESS` and `INDEXER_BIND_ADDRESS` change that.
- The compose limits are 8 CPUs and 8 GB. Catch-up is bound by node latency, not by resources.
- A full mainnet sync takes days. Wait for `"caught_up":true` in `docker logs odatano-night-indexer`.
- Switch NIGHTGATE over only after catch-up: `NIGHTGATE_INDEXER_HTTP_URL=http://localhost:8088/api/v4/graphql`. A half-synced indexer leaves silent gaps in wallet state.

## Wallet sync

```bash
docker compose -f docker/docker-compose.yml up -d proof-server
npm run serve:sync
npm run sync:start   # second terminal
```

`connectWalletForSigning` schedules a prewarm job that syncs the wallet to the tip. Poll `getJobStatus(jobId, sessionId)` with the `jobId` it answers, or `getWalletSyncProgress(sessionId)`. A cold sync from genesis takes hours. The worker saves state every `NIGHTGATE_SAVE_INTERVAL_MS` to `WalletSyncStates`, and a reconnect restores from it in seconds.

### Pre-synced wallet states

Sponsor wallets can be synced on another machine and imported.

```bash
node scripts/presync-wallets.mjs wallets.json --out presync     # wallets.json holds seeds, keep it out of git
node scripts/import-wallet-state.mjs --dry-run presync/*.json   # server stopped, server env loaded
node scripts/import-wallet-state.mjs presync/*.json
```

The import matches each file to a sponsor session by `sessionId`. It refuses a file whose seed fingerprint, account index, network or SDK version differs. Stop the server first, or a running wallet overwrites the row at its next save.

A saved state restores only under the wallet SDK version that wrote it. After an upgrade to another SDK version, every wallet syncs from the start once. On mainnet that takes hours per wallet. To keep the sponsors serving, presync them with the new version before the switch and import the files right after it. The wallets then only catch up the blocks since the presync.

## Prover keys

Prover keys are in neither the contract packages nor git. Each `@odatano/contract-*` package ships verifier keys, zkir and `keys/manifest.json`. The first deploy or call of a contract fetches the missing keys from the release assets in `contract.json#zkAssetUrl`, or from `NIGHTGATE_ZK_ASSET_URL`. Every key is checked against the manifest. A read of the contract state needs no prover key.

Offline installs prefetch them once. The image does this at build time.

```bash
node scripts/fetch-contract-keys.mjs attestation-vault
node scripts/fetch-contract-keys.mjs @odatano/contract-attestation-vault-32
node scripts/fetch-contract-keys.mjs attestation-vault-32 --from https://<host>/zk-config/attestation-vault-32
```

With `NIGHTGATE_ZK_ASSET_URL=none` nothing is fetched and a missing key fails the job with `PROVER_KEYS_UNAVAILABLE`.

## Schema upgrades

A release that adds or renames columns, changes a key, or adds tables or views needs the migration once, with the server stopped. Without it the startup check names the missing objects and NIGHTGATE stays offline.

The tool takes the lease a running server holds, in both modes. A lease that a stopped server left behind expires after `NIGHTGATE_INSTANCE_LEASE_TTL_MS`, and the tool waits for that. While a server still renews it, the tool changes nothing and exits with 1.

```bash
node scripts/apply-schema-delta.mjs   # in a clone
docker compose -f docker/docker-compose.yml stop nightgate
docker compose -f docker/docker-compose.yml run --rm --no-deps --entrypoint node nightgate scripts/apply-schema-delta.mjs
docker compose -f docker/docker-compose.yml start nightgate
```

The image deploys the schema to PostgreSQL on every boot. Before it, the image runs `scripts/apply-schema-delta.mjs --postgres`. That step gives the columns and keys of an older database their current names, turns a number column that became text into text, shortens a text column the model holds shorter and adds and fills the chain position columns, in the tables and in the model CAP stored in `cds_model`, in one transaction. It works on the schema `cds deploy` works on. An installation that deploys by other means runs it before its own deploy. A value longer than the shorter column stops the step with the table and the count. Where a key moves or a column changes its type, the step drops the views of the model that read the table, and the deploy creates them again. A view of your own on such a table stops the step: drop the view, start again, then create it again.

Two other changes need a manual step first, and the changelog names them:

- A column that becomes `NOT NULL`: fix the rows that hold NULL in it.
- A removed column: remove the element from the stored model in `cds_model.csn` before the first boot, then `ALTER TABLE ... DROP COLUMN`.

On SQLite `scripts/apply-schema-delta.mjs` sets NULL rows of a `NOT NULL` column to the default, builds a table again whose number column became text, fills the chain position columns it adds, and leaves a removed column in place.

### From 0.46

This version updates a database of 0.46.x. An older database is updated to 0.46.x first, or indexed again from an empty one.

The start refuses a database that still holds rows in a format this version does not read, and names each with its fix. On PostgreSQL the step before the deploy refuses the same rows with the same text, before it changes anything:

- Rows encrypted before the per-account data key, or without the bound `v3` envelope: run `nightgate-rewrap-keys` of 0.46.x until it reports no legacy rows, then update.
- Contract states stored on every `ContractActions` row: `node scripts/compact-contract-state.mjs --dry-run`, then without the flag, with the server stopped. Reclaim the space with `VACUUM FULL midnight_contractactions`, or `VACUUM` on SQLite.
- Contract addresses of `PrivateStates` and `ContractSigningKeys` with capital letters or `0x`: write them in lowercase without `0x` in both tables.
- Jobs that releases before 0.9 stored without a command, session or caller: delete them, none of them can run. The message gives the `DELETE` statement.
- PostgreSQL binary columns that hold base64 text: `ContractStates.state` and `zswapState`, `ContractActions.state` and `zswapState`, `Blocks.ledgerParameters`. Repair each column once: `UPDATE <table> SET <col> = decode(convert_from(<col>, 'UTF8'), 'base64') WHERE substring(<col> from 1 for 12) = convert_to('bWlkbmlnaHQ6', 'UTF8');`

The rows of 0.46 have no chain position. `scripts/apply-schema-delta.mjs` adds `blockHeight` and `indexInBlock` to `Transactions`, `ContractActions` and `UnshieldedUtxos` and fills them, on PostgreSQL in the step before the deploy and in one transaction. It writes every row of the three tables once. PostgreSQL drops all their indexes and constraints first and builds them again at the end, without the indexes on `createdAt`, which the position indexes replace. Before the update:

- Take a backup.
- Keep free disk space of about the size of the three tables. On PostgreSQL they grow by about half and keep that size. The WAL comes on top.
- On PostgreSQL the database user must own the tables. They are locked until the commit.
- The image's start runs the step itself, under `docker/watchdog.sh`. The watchdog restarts a container that does not listen after `NIGHTGATE_WATCHDOG_START_GRACE` seconds (default 900), and a restart discards the work. Run it as its own step with the server stopped instead, then start the server; its own run then finds nothing to do:

  ```bash
  docker compose -f docker/docker-compose.yml run --rm --no-deps --entrypoint node nightgate scripts/apply-schema-delta.mjs --postgres
  ```

  Without `--postgres` the tool looks for a SQLite file and stops without a change.
- A row whose transaction or block is missing gets no position and stops the step with the table and the count. Remove such rows and run it again.
- Duration on a copy of the preprod index (11.6 million transactions, PostgreSQL 16): 1,002 s, of which filling the positions took 489 s and the index build about 510 s. The three tables grew from 19.9 to 29.0 GB. A restored copy holds no dead rows, so a long-running database can grow more. Measure it on a copy of your own database.
- Afterwards on PostgreSQL, optional: the indexes built in that transaction also hold the old row versions. `REINDEX TABLE CONCURRENTLY` on the three tables returns that space while the server runs.
- Variables and `cds.requires.nightgate` keys under a former name are not read. The start names each one with its current name.

## Monitoring

The probes of the indexer service need no credentials. The metrics need a user with the admin role (`NIGHTGATE_HTTP_ROLES=admin` in the image).

```bash
curl "http://localhost:4004/odata/v4/midnight-indexer/getLiveness()"
curl -i "http://localhost:4004/odata/v4/midnight-indexer/getReadiness()"   # 503 names the failing check
curl "http://localhost:4004/odata/v4/midnight-indexer/getHealth()"
curl -u "nightgate:$NIGHTGATE_HTTP_PASSWORD" "http://localhost:4004/odata/v4/midnight-indexer/getMetrics()"   # Prometheus text in {"value": "..."}
```

`getHealth()` and `getSyncStatus()` count in the rate class `read` per client address. `getLiveness()` and `getReadiness()` are never refused.

The container HEALTHCHECK (`docker/healthcheck.mjs`) asks `getReadiness()`. Its database read gives up after `NIGHTGATE_READINESS_DB_TIMEOUT_MS`.

| `phase` | Meaning | `ready` |
|---|---|---|
| `starting` | Init not finished | false |
| `failed` | Init ended offline | false |
| `warming` | Sponsor pool prewarm running. Database, crawler and node checks do not count | true if runtime and init pass |
| `catching_up` | Crawler behind the tip | true |
| `ready` | All checks pass | true |
| `degraded` | A check fails now | false |

Two checks tell a fault of the node from a fault of the crawler. `runtimeWarnings` names the reason, for example `node: finalized head 3669089 has not moved for 420 s`.

| Check | `false` means | What helps |
|---|---|---|
| `node` | No answer from the node for 60 s, or its finalized head did not change for 5 minutes, or that head is behind the index | Repair the node. The server reconnects on its own, a restart of it changes nothing |
| `crawler` | The crawler stopped, or the node is ahead and no block was indexed for 5 minutes | `pauseCrawler` and `resumeCrawler`, then a restart |

While the node check fails, the crawler is not judged by its idle index. With the crawler paused, only the crawler check fails.

`getHealth()` is the crawler's view. With the crawler off, `indexedHeight` is frozen and `status` says nothing about wallets. Wallet health: `getWalletSyncProgress(sessionId)`.

Metrics in `getMetrics()`, prefix `odatano_nightgate_`:

| Metric | Meaning |
|---|---|
| `chain_height`, `indexed_height`, `sync_lag`, `sync_status`, `blocks_per_second`, `consecutive_errors` | Crawler |
| `absorbed_transport_faults_total` | Node transport faults the crawler retried |
| `jobs_queued`, `jobs_running`, `jobs_reconciliation_required`, `jobs_oldest_queued_seconds` | Jobs. Alert on a non-draining `jobs_reconciliation_required` |
| `wallet_worker_running`, `wallet_worker_inflight_rpcs`, `wallet_worker_exits_total`, `wallet_worker_rotations_total` | Wallet worker |
| `decode_worker_running`, `decode_worker_inflight_rpcs`, `decode_worker_exits_total` | Decode worker. It restarts on its next call |
| `event_loop_lag_p99_ms`, `event_loop_lag_max_ms` | Main thread, last 30 s window |
| `db_pool_*` | Database pool |
| `rate_limited_total` | 429 answers per rate class |
| `dust_collapse_ms`, `dust_collapse_p99_ms`, `dust_collapse_runs_total` | Per wallet, with `NIGHTGATE_DUST_SNAPSHOT_COLLAPSE=true` |
| `runtime_database_info`, `runtime_replicas`, `runtime_topology_valid`, `uptime_seconds` | Runtime |

Other probes:

- `getRuntimeInfo()`: `digestStale: true` means artifacts changed under the running server. Write jobs are refused until a restart.
- `getWorkerStatus()`: a rising `exitCount` is a crash loop, a growing `inFlightRpcs` is a stall.
- `getSponsorPoolStatus()`: `usable`, `caughtUp` and `lastError` per sponsor.
- `docker/watchdog.sh` acts on an unhealthy container from cron. A failing `node` check gets no restart, a failing `crawler` check a crawler cycle, anything else a restart. Its log carries the readiness answer of every decision. See [docker.md](docker.md#health-and-watchdog).

## Indexing next to submissions

The crawler runs on the main thread and catches up unthrottled. The image ships with it off. To index on a host that also submits:

1. Pick the first height you need. Nothing below it is indexed.
2. With the crawler off, set the limits. A container needs a recreate to read them.

   ```bash
   NIGHTGATE_CRAWLER_START_HEIGHT=2351371   # empty index only
   NIGHTGATE_CRAWLER_MAX_BPS=20
   NIGHTGATE_CRAWLER_FETCH_CONCURRENCY=1
   NIGHTGATE_CRAWLER_RPC_BATCH_SIZE=8
   ```

3. Start with admin `resumeCrawler`, stop with `pauseCrawler`. Neither survives a restart. `NIGHTGATE_CRAWLER_ENABLED` decides at boot.
4. Watch the `Catch-up:` log line and `SyncState.blocksPerSecond`.

`startHeight` applies only while the index is empty. Once blocks exist, a restart resumes at the cursor. Unset, the index starts at block 2 with block 1 as its anchor. A value below 2 is raised to 2, because block 0 has no events and cannot be stored.

### Removing a fee sponsor

A session in `NIGHTGATE_FEE_SPONSOR_SESSIONS` never expires, and while it is listed it only pays fees: it cannot send NIGHT, register for dust generation or act in any contract call. Take it out of the list to use it as a wallet again. Taken out of the list, it expires one session lifetime later (`sessionTtlMs`, default 24 h), and the cleanup then deletes its encrypted seed. Using that wallet again needs its mnemonic, so keep the mnemonic before you remove a sponsor. The boot log names each key-holding session with its expiry.

### Reorgs and reindexing

A reorg rollback or `reindexFromHeight(h)` resets every job and submission confirmed at or above `h` to a pending chain status. The confirmer confirms them again. Never pass a height below the oldest job you care about, and never 0 on a production database.

### A chain that was started again

A test network can be started again under its name. The new chain may keep the first blocks of the old one, so its genesis hash says nothing. The crawler therefore compares the newest block it shares with the node on every catch-up. When the node has another block there, indexing stops with `syncStatus` `error` and `lastError` `SYNC_STATE_CHAIN_MISMATCH`, naming the block and both hashes. The server keeps running. A node that is only behind the index is not an error: the crawler waits for it.

The crawler compares with the node it reads. A node that itself stayed on the old chain shows no difference, so check first that the node follows the new chain.

`scripts/adopt-chain.mjs` moves the database to the node's chain:

```bash
node scripts/adopt-chain.mjs            # reports only: the last block both have, what would go
node scripts/adopt-chain.mjs --apply    # with the server stopped
```

- It reads `NIGHTGATE_NODE_URL` or `NIGHTGATE_CRAWLER_NODE_URL`, and `NIGHTGATE_DB_URL` or `NIGHTGATE_DB_PATH`, like the server.
- It finds the last block the index and the node's finalized chain share, with about `log2` of the index height questions to the node.
- `--apply` removes the stored blocks above that block with everything indexed from them, and every saved wallet state. It refuses while a server holds the database.
- Sessions, keys, grants, contract registrations, private states and documents stay. A job confirmed above that block returns to a pending chain status and ends as `BROADCAST_NOT_INCLUDED` once the new chain is past its ttl.
- Exit 0 means the database is on the node's chain. Exit 1 means it is not, or the run failed.

After the start the crawler indexes the new chain from that block and every wallet syncs again. What lived on the old chain is gone: fund the sponsor wallets and register them for DUST again, deploy contracts again and put their addresses into the sponsor policy. Take a copy of the database before `--apply`.

### A block that will not index

A block that fails on every attempt stops catch-up and sets `syncStatus` to `error` with `lastError`. The log names the height. Recover with `pauseCrawler` then `resumeCrawler`, which retries it once, or `reindexFromHeight` below it. A transient failure, such as a node outage or empty `System.Events`, is retried every 30 s.

## Troubleshooting

### `no facade for sessionId=...`

`connectWalletForSigning` was never called, or the server restarted. Startup closes the previous process's sessions, except fee-sponsor sessions, and fails their queued jobs with `PROCESS_RESTART_SESSION_CLOSED`. Reconnect and submit again. `NIGHTGATE_CLOSE_SESSIONS_ON_RESTART=false` keeps sessions open.

### A wallet does not reach the tip

```bash
curl "http://localhost:4004/odata/v4/midnight/getWalletSyncProgress(sessionId='...')"
```

- `appliedIndex` rising with `eventsPerSecond` above 0: slow, see `etaSeconds` and the `genuine-sync` log line.
- `appliedIndex` static, or `isConnected: false`: stalled, check the indexer.
- Facades share a worker thread, so N parallel catch-ups each run at about 1/N speed.
- Do not delete `WalletSyncStates` rows to speed things up. That forces a sync from genesis.

### A restored wallet repeats `Error while applying sync update`

The restored snapshot is behind its own state, so every replayed event is rejected. After `NIGHTGATE_SNAPSHOT_REPLAY_RESET_MS` the worker replaces that sub-wallet with a fresh one syncing from genesis and logs `snapshot replay`. With the reset set to `0`, stop the server and delete the account's `WalletSyncStates` row.

### `Wallet.InsufficientFunds: could not balance dust`

The wallet has less DUST than the fee. Compare `getWalletBalance(sessionId).dustBalance` with the fee estimate.

- No NIGHT registered for dust: run `registerForDustGeneration`. Dust arrives after about two minutes.
- Coins or dust stay reserved after a failed send: the outcome was unknown, so the transaction may still land. They are free again once it landed and the wallet synced, or once the chain is past its expiry. A send the node refused frees them at once.
- Wallet at its dust cap: wait, or hold more NIGHT.
- Wedged wallet: `registeredNightUtxoCount > 0` with `dustUtxoCount`, `dustPendingCount` and `dustBalance` at 0 across restarts. Stop the server, delete the wallet's `WalletSyncStates` row and reconnect.

### `Wallet.Sync: [object ErrorEvent]` in the log

The indexer subscription dropped. Check the indexer:

```bash
curl -s -o /dev/null -w "HTTP %{http_code}\n" -X POST -H "Content-Type: application/json" \
  -d '{"query":"{__typename}"}' "$NIGHTGATE_INDEXER_HTTP_URL"
```

- `200`: indexer fine, the drop was transient.
- `403`: a hosted indexer refuses the token.
- `410`: the host is shut down, see [self-hosted.md](self-hosted.md).
- `503`: indexer down.

### Slow contract calls

With `DEBUG=nightgate:worker` every contract call and batch logs a `timing:` line with the duration of each phase. `prove` and `submit` normally dominate. A large `balance` means wallet sync lag.

### A proof takes longer than 5 minutes

Raise `NIGHTGATE_PROOF_TIMEOUT_MS` above the slowest proof and `MIDNIGHT_PROOF_SERVER_JOB_TIMEOUT` of the proof server above that. `NIGHTGATE_WORKER_RPC_TIMEOUT_MS` must exceed build, prove and submit together.

### Submit failed with `1000 Normal Closure` or `ECONNRESET`

The worker checks the indexer, then resends the same transaction up to `NIGHTGATE_SUBMIT_TRANSPORT_RETRIES` times. Node rejects such as `1010`, `1014` and `1016` are never resent. A failure after the retries is an outage, so submit again later.

### Sponsor jobs get slower over days

The restore check of the collapsed dust snapshot grows with the dust tree. Watch `dust_collapse_p99_ms`. Every `uncollapsed` run means a slow restore from that snapshot. A longer `NIGHTGATE_SAVE_INTERVAL_MS` runs the check less often, at the cost of a longer replay after a restart.

### Contract artifacts outside the package

Point `NIGHTGATE_CONTRACTS_DIR` at the directory. On a running server use admin `registerContract`, then `createAgentGrant` with `allowedContracts`. No restart is needed.

## Rotating the encryption key

Ciphertexts name their ring key id, so a rotation is additive.

1. Add and activate the new key, keep the old one: `ENCRYPTION_KEYS=k2=<new secret>`, `ENCRYPTION_KEY_ACTIVE=k2`. Restart.
2. Stop the server. Run `node scripts/rewrap-encryption-keys.mjs --dry-run`, then without the flag, with the server's database settings. Exit 0 means every value is under the new key. Exit 1 names the values it could not read, and the old key must stay.
3. Remove the old key and restart.

Every ring secret needs at least 32 characters in production. Removing a ring key before the rewrap loses the data keys it sealed.

## Contract signing keys

Each deploy stores a contract signing key in `ContractSigningKeys`. It can replace the contract's verifier keys. Export it once and keep it offline:

```
POST /odata/v4/midnight-admin/exportContractSigningKey
{ "sessionId": "<deploying session>", "contractAddress": "<address>", "password": "<16+ characters>" }
```

The result is an envelope sealed under the password, in the shape midnight-js writes: its `importSigningKeys` takes it, and the key inside is `{ tag, value }`. Save the answer as JSON.

`openContractSigningKey` of `@odatano/nightgate-tx/txbuilder` opens it for a maintenance update, see [Exported signing keys](txbuilder.md#exported-signing-keys). The server has no action that takes a key back. It never signs a maintenance update, so it needs none.

## Database resets

Stop the server first.

```bash
rm db/midnight.db* && npm run deploy   # everything
node -e "new (require('better-sqlite3'))('db/midnight.db').exec('DELETE FROM midnight_Blocks; DELETE FROM midnight_SyncState')"   # crawler only
node -e "new (require('better-sqlite3'))('db/midnight.db').exec('DELETE FROM midnight_WalletSyncStates')"                        # wallets sync from genesis again
```

## Backups

Back up the database and the encryption secrets. Without the ring keys the encrypted rows cannot be read. `WalletSyncStates` saves hours of sync per wallet. `PendingSubmissions` and `BackgroundJobs` hold the evidence of what was sent.

## Production checklist

- [ ] `ENCRYPTION_KEY`, or `ENCRYPTION_KEYS` with `ENCRYPTION_KEY_ACTIVE`, set to real secrets
- [ ] After a rotation, `node scripts/rewrap-encryption-keys.mjs` exited 0 before the old key was removed
- [ ] Database chosen: PostgreSQL, or SQLite with one instance. `scripts/migrate-sqlite-to-postgres.mjs` moves a SQLite file to PostgreSQL, see [docker.md](docker.md)
- [ ] One replica. A second process on the same database waits `NIGHTGATE_INSTANCE_LEASE_TTL_MS`, then stays offline
- [ ] Crawler on where indexed entities are needed. The image sets `NIGHTGATE_CRAWLER_ENABLED=false`
- [ ] CAP auth configured. `dummy` admits everyone
- [ ] Rate limits checked for production load
- [ ] Own indexer, if used, at `caught_up: true` with enough disk
- [ ] `NIGHTGATE_ALLOW_MAINNET_SUBMISSION` is `true` only where the server should spend real NIGHT and DUST on mainnet
- [ ] Backups of the database and the secrets
- [ ] `npm run check:release:full` passed
