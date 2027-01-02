# Changelog

## 1.0.0-rc.1 - 2027-01-02

The release candidate for 1.0.0. `@odatano/nightgate-tx` 1.0.0-rc.1 ships
with it under the npm tag `rc`. The API is the one of 0.53.0: no action,
answer, error code, table or column changes, and `$metadata` is the same.
From 1.0.0 the API follows semantic versioning.

### Changes

- API versioning, as `docs/actions.md` states it: a major release is
  needed when a correct call answers differently or fails after the
  upgrade. A minor release may add an answer field, an optional parameter
  or an enum value. What goes away is marked `@deprecated` and stays for
  at least one minor release and 90 days. A patch release never changes
  the API.
- `@odatano/nightgate-tx` 1.0.0-rc.1 has the functions and answer types of
  0.31.0. Install it with `npm install @odatano/nightgate-tx@rc`; a range
  such as `^1.0.0` does not match a candidate. Keep the client on the same
  major version as the server.
- The image tag `latest` and the npm tag `latest` stay on 0.53.0 and
  nightgate-tx 0.31.0.
- Dependencies: `@sap/cds` 10.2.3 and `@odatano/cap-auth` 0.2.0. The
  lockfile carries `@noble/hashes` 2.5.1 for the Midnight packages.
- With `@odatano/cap-auth` 0.2.0 the login throttle counts a caller by
  its address without the port and without the brackets of an IPv6
  literal.
- The message of a 409 `IDEMPOTENCY_KEY_CONFLICT` names no key.
- `docker/docker-compose.yml` runs image 1.0.0-rc.1 unless
  `NIGHTGATE_IMAGE_TAG` names another.
- The script `check:server:hosted` is gone. `npm run check:server -- <url>`
  checks any server.
- The lanes `txbuilder:e2e`, `burst-sponsor:e2e`, `sponsored-deploy:e2e`
  and `width32:e2e` build through the server's API and sync no wallet.
  They need a server whose index is at the chain's tip and no longer read
  `NIGHTGATE_INDEXER_HTTP_URL`, `NIGHTGATE_INDEXER_WS_URL` and
  `NIGHTGATE_NODE_URL`.

### Upgrade

- From 0.53.0: replace the image or update the clone. No schema step, on
  PostgreSQL or on SQLite.
- From 0.50.x to 0.52.x: follow the entries below. A database older than
  0.50 starts once on 0.50.2 first, see `docs/operations.md`.

## 0.53.0 - 2027-01-01

`@odatano/nightgate-tx` 0.31.0 ships with it. BREAKING for readers of
`registerGranteeIdentity`, of a `verifyDocument` that does not match, of
`SyncState`, of error texts, of one job error code and of a chain table
read without `$orderby`. `$metadata` changes. No table and no column
changes, two views do, see Upgrade.

### Breaking

- `registerGranteeIdentity` answers `granteeIdentityId` where it answered
  `ID`.
- `verifyDocument` with a hash that does not match answers `payloadHash`,
  `anchoredTxHash` and `anchoredAt` as null. A document id alone no longer
  returns the recorded hash and its transaction.
- `verifyDocument` reads the contract state only for a document that has
  its contract recorded. `contractAddress` and `contractName` of the call
  confirm the recorded values and never stand in for them.
- The indexer service's `SyncState` no longer shows `lastError`. The text
  is in the admin service's `SyncState`. `lastErrorAt` and
  `consecutiveErrors` stay in both.
- The admin service's `SyncState` no longer shows
  `identifiersBackfilledAt`, `authorBackfillHeight` and
  `authorsBackfilledAt`. The columns are unused.
- `getSyncStatus` returns `SyncState`. The type `PublicSyncStatus` is gone
  from `$metadata`, the fields are the same.
- A job whose wallet did not reach the chain tip ends with the
  `errorCode` `WALLET_NOT_SYNCED`, no longer `NETWORK_OR_TIMEOUT`. The code
  is retryable, nothing was sent.
- The job results of `registerForDustGeneration` and
  `deregisterFromDustGeneration` carry `txId: null` when nothing was sent,
  no longer an empty text.
- `getRuntimeInfo`: `digestError` and `node.errors` carry the reason of a
  failure for an admin only. Any other caller gets a fixed text and the
  names of the failed node calls.
- `getSponsorPoolStatus`: `lastError` of a wallet that could not be read
  is the error's text for an admin and a fixed sentence for any other
  caller.
- `errorMessage` of a job that failed with `UNKNOWN_ERROR` shows `<url>`
  in place of a URL.
- `Blocks`, `Transactions`, `ContractActions` and `BlockStatistics` answer
  a read without `$orderby` newest first: by `height`, or by `blockHeight`,
  `indexInBlock` and `actionIndex`, all descending. Such a read was sorted
  by `ID`.

### Changes

- A read of `ContractActions` by `contractAddress` without `$orderby`
  reads only the actions of that contract. Sorted by `ID`, PostgreSQL read
  a large part of the table for the deploy lookup of
  `@odatano/nightgate-tx` (`contractDeploy`).
- `@odatano/nightgate-tx`: a write function returns the job result
  together with what the action answered at its start, such as
  `deduplicated`, `anchorId`, `attesterId`, `envelopeJson` or
  `predicateAttestationId`. The job result wins where both name a field.
- `@odatano/nightgate-tx`: `isRetryable` knows the job code
  `WALLET_NOT_SYNCED`.
- `docker/watchdog.sh` writes `watchdog.log` next to the script unless
  `NIGHTGATE_WATCHDOG_LOG` names a file. `NIGHTGATE_HOST_GUARD` has no
  default: no command vetoes a restart unless the variable names one.
- The start no longer drops the indexes that earlier versions replaced.
  Every database of 0.50.x has dropped them.
- The model documents what it left open: `sponsorSwap` and
  `sponsorTransfer` take an offer file or base64, `anchorDocument` marks
  its optional parameters, a `SchemaSlot` names `kind` and `scale` as
  numbers.
- `docs/quickstart.md`: `npm run deploy` runs once, because on SQLite it
  creates every table anew. The production profile reads no `.env`, the
  guide loads the file into the shell.
- `SECURITY.md` says how to report a vulnerability.

### Upgrade

- PostgreSQL: the image rebuilds the two `SyncState` views on its start.
- SQLite: run `node scripts/apply-schema-delta.mjs` once with the server
  stopped, see `docs/operations.md`.
- A watchdog that used the former default of `NIGHTGATE_HOST_GUARD`,
  `/root/host-guard.sh`, names it in its cron line:
  `* * * * * NIGHTGATE_HOST_GUARD=/root/host-guard.sh /path/to/watchdog.sh`.
  Without the variable no guard is asked.
- The former default of `NIGHTGATE_WATCHDOG_LOG` was
  `/root/nightgate-api/watchdog.log`. A script in another directory now
  logs next to itself.

## 0.52.0 - 2027-01-01

`@odatano/nightgate-tx` 0.30.0 ships with it. BREAKING for readers of a
repeated job answer, of four error codes and of the admin `SwapOffers`.
`$metadata` changes, no schema change.

### Breaking

- An action that takes an `idempotencyKey` answers `jobId`, `status`,
  `deduplicated` and its own fields. A repeat under the same key no longer
  answers `result` and `originalRequest`. `getJobStatus` reads the result.
- The error codes `PRIVATE_STATE_EXPORT_INVALID` and
  `PRIVATE_STATE_EXPORT_UNREADABLE` are `SIGNING_KEY_EXPORT_INVALID` and
  `SIGNING_KEY_EXPORT_UNREADABLE`.
- The error codes `SUBMIT_PHASE_FAILED` and `SUBMIT_WATCH_TIMEOUT` are
  gone. No request and no job answered them.
- The `ledgerCode` value `closing-socket` is gone. No failure carried it.
- The admin service's `SwapOffers` no longer shows `takerSecretHash`. The
  column is unused.

### Changes

- `deduplicated` is declared in the answer of every action that takes an
  `idempotencyKey`: `false` for a new job, `true` for the job found under
  the key. `connectWalletForSigning` with `prewarm: false` answers `null`.
- `attestAgentOutput` declares the `attesterId` it answers.
- `SPONSOR_DUST_UNAVAILABLE` is retryable, as the answer of a request and
  as the code of a job. A job that ends with it sent nothing.
- The texts of `SPONSOR_ATTEMPT_REJECTED` and
  `REJECTED_ATTEMPT_BOOKKEEPING_PENDING` describe the refused attempt.
- `uptime` of `getLiveness` and `getRuntimeInfo` is documented in seconds.
- `@odatano/nightgate-tx`: `isRetryable` knows
  `SPONSOR_DUST_UNAVAILABLE`, and `ConnectWalletForSigningAnswer` has
  `deduplicated`.
- `ws` 8.23.4 in the server.
- `@sap/cds-dk` is no longer a development dependency. `npm run deploy`
  runs `scripts/deploy-schema.mjs`, and `npm run dev` needs `@sap/cds-dk`
  installed globally. The quickstart starts the server with `npm start`.

## 0.51.0 - 2026-12-30

`@odatano/nightgate-tx` stays at 0.29.1. No change to the API, no schema
change. An upgrade from a version before 0.50 goes through 0.50.2, see
Upgrade.

### Changes

- The start no longer brings the columns, keys and stored rows of 0.46.x
  to 0.49.x to the current form, and it no longer looks for rows in older
  formats. It reads fewer stored rows.
- The start checks the key ids of the stored ciphertexts without the job
  commands. A queued job under a key outside the ring fails and names the
  key id. `scripts/rewrap-encryption-keys.mjs` checks every column.
- On PostgreSQL the image runs `scripts/deploy-schema.mjs` alone on a
  start. `scripts/apply-schema-delta.mjs` is the SQLite tool, its
  `--postgres` mode is removed.
- The start no longer warns for a variable or a `cds.requires.nightgate`
  key under a former name, or for a variable an older version read. None
  of them is read.
- `pg` is a development dependency. The image has it through
  `@cap-js/postgres`.
- `integration:schema-delta` builds its older database from the current
  model. `integration:postgres` no longer upgrades a database of 0.46.3.

### Upgrade

- A database of 0.46.x to 0.49.x starts once with 0.50.2 first. This
  version neither updates such a database nor checks for it.
- Let jobs stored before 0.47.0 finish on 0.50.2. This version reads a
  stored command under its current names only.

## 0.50.2 - 2026-12-28

Development tooling only. The server and `@odatano/nightgate-tx` 0.29.1 are
unchanged, no schema change.

### Changes

- `@sap/cds-dk` 10.2.2 brings the fixed tar and ws. `npm run check:audit`
  has no exception left.

## 0.50.1 - 2026-12-22

`@odatano/nightgate-tx` 0.29.1 ships with it. No schema change.

### Fixes

- A production server refuses to start when its active `ENCRYPTION_KEY` is
  the placeholder of `.env.example`. Elsewhere it warns. The file no longer
  sets the key.
- Sponsoring refuses an unshielded transfer whose coins belong to more than
  one owner. Such a transfer could be read as one to another recipient.
- `reindexFromHeight` without `height` answers 400. A missing height read
  as 0, which rolls back the whole index. `effectiveStartHeight` names the
  crawler's start height when no block is left.
- `mintFactoryToken` and `burnFactoryToken` without `contractAddress`
  answer 403 for a grant whose `allowedContracts` leave out the server's
  factory.
- `registerGranteeIdentity.scope` takes 500 characters and
  `grantDisclosureToHolders.contentType` 100, and `$metadata` names both
  lengths. A longer value answers 400. It was cut before.
- Sponsoring an unbound transaction: a job fails with `FEE_SPONSOR_UNUSABLE`
  when the sponsor wallet was unloaded or did not report its state, and with
  `SPONSOR_DUST_UNAVAILABLE` when its dust selections fall short. Both had
  no code.
- A sponsor wallet paused after a failed unbound transaction stays held by
  the bound job that uses it.
- A workflow job parked before its first step runs again. It stayed without
  an outcome.
- The crawler indexes a block announced during a catch-up when the catch-up
  ends. It waited for the next block before.
- nightgate-tx: the parameters of a function call are URL-encoded, so a
  value with `&`, `#` or `+` arrives as sent.
- Operator tools refuse a SQLite file given together with
  `NIGHTGATE_DB_URL`. `scripts/migrate-sqlite-to-postgres.mjs` reads the
  source in one transaction and stops when a server still holds it.
  `scripts/presync-wallets.mjs --only` with an unknown label exits 2.
  `scripts/check-server.mjs` reads `dustAvailableCount`.

### Changes

- `scripts/derive-keys.mjs` is removed. `deriveWalletInfo` on a running
  server answers the same, see `docs/quickstart.md`.
- `RUNTIME_UNAVAILABLE` names `resumeCrawler` when only the crawler did not
  start.
- `integration:postgres` covers two requests with one idempotency key. The
  script `test:pg-idempotency` is removed.
- `check:release` builds first and generates the model types once.

## 0.50.0 - 2026-12-21

`@odatano/nightgate-tx` 0.29.0 ships with it. BREAKING for readers of
`getSponsorPoolStatus`, `getGrantUsage`, `getSyncStatus`, `NightBalances`,
four metrics and four error codes. The schema changes, see Upgrade.

### Breaking

- `getSponsorPoolStatus` names its fields as `getWalletBalance` does:
  `registeredNightUtxoCount`, `dustAvailableCount` and `dustPendingCount`
  were `registeredNightUtxos`, `dustNotes` and `pendingDustNotes`.
- `getGrantUsage` no longer answers `jobsUsedToday` and `maxJobsPerDay`.
  `limits.jobsPerDay` carries both.
- The anonymous `getSyncStatus()` answers without `lastError`, and the
  indexer service's `SyncState` shows no `nodeUrl`. The admin service's
  `SyncState` keeps both.
- `NightBalances` no longer shows `firstSeenAt`, `lastActivityAt` and
  `lastUpdatedAt`. They held the time of indexing, not of the block. The
  time of a height is in `Blocks`.
- `getMetrics()`: `absorbed_transport_faults`, `wallet_worker_exits`,
  `wallet_worker_rotations` and `decode_worker_exits` end in `_total`.
- The error codes `WALLET_SIGNING_NOT_AVAILABLE`,
  `WALLET_MATERIAL_UNAVAILABLE`, `PRIVATE_STATE_IMPORT_CONFLICT` and
  `PROCESS_RESTART_BEFORE_EXECUTION` are gone. A session without a signing
  key answers 412 `PRECONDITION_FAILED` in every action that signs or
  sends, and a waiting job on it ends with that code.
- Decimal values in the answers of actions and functions are text, as in
  entity reads: `getHealth.blocksPerSecond` is `"1.50"`, likewise
  `getWalletSyncProgress.eventsPerSecond` and
  `getAverageTransactionsPerBlock`.
- `verifyAttestation` answers `null` for a value it did not find
  (`attesterId`, `payloadHash`, `recordKey`, `documentId`), where it
  answered an empty text. `verifyDocument` answers `payloadHash` and
  `anchoredTxHash` as `null` when the hash does not match or nothing is
  anchored.
- `waitMs` of `getJobStatus` and `listSwapOffers` outside 0 to 25000
  answers 400 `ASSERT_RANGE` with target `waitMs`.
- `label` of `connectWallet`, `createAgentGrant`, `updateAgentGrant` and
  each entry of `createAgentGrants.labels` take at most 100 characters,
  `createAgentGrants.label` at most 97. CAP answers 400 before the handler.
- `@odatano/nightgate-tx`: Int64 and Decimal fields in answer types are
  `string`, as the server sends them. `contractDeploy()` of the API
  provider no longer returns `identifiers` and `txId`.

### Changes

- The answers of `verifyAttestation`, `verifyPredicate` and
  `verifyDisclosure` are the named types `AttestationVerification`,
  `PredicateVerification` and `DisclosureVerification`, the same in both
  services. `@odatano/nightgate-tx` exports them.
- `verifyDocument` and `verifyPredicateAttestation` answer a failed read
  of the contract state with its error, 502 or 503 with `Retry-After: 10`,
  instead of `verified: false`. `stateChecked` is true only after a read.
  A state read no longer fetches prover keys.
- `$metadata`: fields the server always sets are `Nullable="false"` in
  `TransactionInclusion`, `ContractStateSnapshot`, `Receipt`,
  `ChainSegment`, `getJobStatus`, `getBoardStatus` and `getReceiptKey`.
  Status fields are enums, hex fields hex types, `estimateSendTokenFee.fee`
  is `BigInt`. JSON values are unchanged.
- `getWalletBalance` declares `dustAvailableCount`. `getJobStatus` answers
  the real `maxAttempts`.
- New job code `ARTIFACT_GENERATION_MISMATCH` (409): the contract name now
  points to another build than the job's. `CONTRACT_REGISTRATION_REJECTED`
  answers 409 when the name belongs to the configuration.
- A job settled from the chain after a lost answer gets the result of its
  action, built by the same code as a normal run, plus `reconciled: true`,
  and writes the same table rows, also when its contract name points to
  another build by then. A landed job whose kind has no finalizer stays
  `reconciliation_required`.
- Job messages say whether a call may be sent again under the same
  `idempotencyKey`. A failed job frees its key.
- `revokeAgentGrant` on an own grant that is already revoked answers
  `{ revoked: true }`. `rotateAgentGrantToken` and `updateAgentGrant` on a
  revoked grant answer 409 `GRANT_REVOKED`. `invalidateSession` answers 409
  when another call closed the session first.
- A wallet job on an expired or closed session ends with
  `SESSION_NOT_FOUND`. `deriveTokenType` counts in rate class `read`.
- `claimDisclosure` without a live indexer answers 501 `NOT_IMPLEMENTED`
  with a message. `grantDisclosureToHolders` without `expiresAt` keeps the
  stored expiry and answers 400 `INVALID_ARGUMENT` once that has passed.
  `reindexDisclosures.deactivated` counts changed rows only.
- A setting in milliseconds ends at 2147483647, the longest Node timer.
  `NIGHTGATE_SESSION_TTL_MS` is no timer and ends at 365 days.
- `proveClaims` answers the proof circuits of the batch in
  `proof.circuits` and stores `unit` only for numeric claims. The `prove*`
  actions and `proveClaims` check each claim kind with the same code and
  messages.
- `scripts/apply-schema-delta.mjs` takes the lease a running server holds.
  It waits out a lease a stopped server left and exits with 1 while a
  server still renews it.
- `npm run check:release` runs `integration:offline`, the lanes that need
  no network. The release workflow starts the image and waits for
  `healthy` before it pushes.
- `@odatano/nightgate-tx`: `isRetryable` is true for a failed job whose
  code the server table calls retryable. `readSwapTerms`,
  `readTransferShape` and `readUnshieldedTransfer` check by the sponsor's
  rule. `SwapWallet.pending()` lists the reserved coins. `buildSponsorable`
  frees its booked coins after a failed signature or proof. `probeLanded`
  and `waitLanded` honour `timeoutMs` with `api`. `createSwapWallet` and
  `createUnshieldedWallet` read no undeclared `forks` and `sdk`. Enum
  settings are read in any letter case, and an unknown value counts as
  unset.

### Fixes

- A lost connection with WebSocket close code 1010, 1014 or 1016 counted
  as a refusal of the node: the job freed its booked coins and could build
  again although the transaction might be sent. URLs and close codes are
  removed before a text is read as a node code.
- A timeout before the job announced its transaction is
  `NETWORK_OR_TIMEOUT`; after it, `SUBMIT_AMBIGUOUS`, and the job waits
  for the indexer. An error with its own code keeps it.
- A transaction in a block without a known outcome counts as landed and
  neither applied nor failed. The worker waits for the outcome up to
  `NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS`.
- The crawler reads an upgrade block that ran on the old runtime with the
  version of `LastRuntimeUpgrade` and its parent's metadata, also with a
  cold cache. A block without a header is refused as a missing body.
- When the crawler's error breaker stops catch-up, `SyncState.syncStatus`
  is `error`. The live subscription no longer sets `synced` over it.
- The instance lease and the job leases use one instance id per process.
- Account keys: a call during a running read of the same account gets an
  answer for its own arguments. The attester id and issuer key of a
  session are checked against owner, activity and expiry before the cache,
  and dropped when the session closes.
- Wallet worker: a final save leaves out a part that misses the deadline
  and saves the others. With `NIGHTGATE_DUST_SNAPSHOT_COLLAPSE` the final
  save leaves the dust part out when the check refuses it. A save tick no
  longer saves a wallet that was unloaded or got a new dust wallet during
  the tick. Unloading wipes the seeds also when stopping fails.
- `deregisterFromDustGeneration` with a sponsor frees the caller's NIGHT
  at once when the send is proven not included. `sponsorUnbound` raises
  the amount asked when the notes fall short of the fee with their own
  spends.
- A node refusal after connection failures alone is final. A text with
  `1014:` and "invalid transaction" is a 1010.
- `grantDisclosure` keeps the pending level of a running request when a
  job start fails.

### Upgrade

- `BackgroundJobs.sessionId`, `command`, `commandVersion`,
  `commandEncoding` and `requestedBy` are not null, `sessionId` is a UUID.
  The start and `scripts/apply-schema-delta.mjs --postgres` refuse a
  database with jobs that lack them (`job-without-command`).
- On PostgreSQL the image runs `scripts/apply-schema-delta.mjs --postgres`
  before the deploy. It shortens `BackgroundJobs.sessionId` and
  `LearnedTokenTypes.sponsorSessionId` to 36 characters and stops with the
  table and count when a value is longer. Stop the old server first.
- `Transactions.circuit` and `PendingSubmissions.circuit` hold 256
  characters, the network columns use the type `Network`.
- A sponsor call repeated under an `idempotencyKey` used before the upgrade
  answers 409 `IDEMPOTENCY_KEY_CONFLICT` and names the job.

## 0.49.1 - 2026-12-17

`@odatano/nightgate-tx` unchanged. No schema change.

### Security

- `Dockerfile` builds both stages from `node:26.15.1-slim`. Node.js 26.15.1
  fixes CVE-2026-143945 in `JSON.parse()`: a malformed, deeply nested
  document can crash the process or run code.

### Changes

- The release workflow leaves the text of an existing GitHub release alone.

## 0.49.0 - 2026-12-10

`@odatano/nightgate-tx` 0.28.0 ships with it. BREAKING for contracts built
with an earlier Compact toolchain and for clients of an earlier release.

### Changes

- midnight-js 6.0.0, `@midnightntwrk/compact-js` 6.1.0 (moved from the scope
  `@midnight-ntwrk`) and `@midnight-ntwrk/compact-runtime` 0.22.0. Ledger,
  wallet SDK and DApp connector API are unchanged.
- Contract packages 0.4.0, compiled with Compact toolchain 0.37.0. The
  verifier keys of `counter`, `attestation-vault` and `attestation-vault-32`
  are unchanged, so deployed contracts of these keep working. `mint` of
  `shielded-token`, `mint` and `burn` of `token-factory` and
  `registerHolder` of `holder-registry` have new verifier keys. A deployed
  contract of these needs a maintenance update of those keys or a new deploy.
- BREAKING: runtime 0.22 does not load a module compiled for 0.21. Compile an
  own contract with Compact toolchain 0.37 before `registerContract`. A saved
  registration of an older build is skipped at start with a warning.
- BREAKING: a client reads `/zk-config` only when the runtime in its
  `compiler/contract-manifest.json` is the one its midnight-js knows. A
  client on `@odatano/nightgate-tx` 0.27 or earlier fails against this
  server, and 0.28 fails against an earlier one. Update the server and the
  clients that fetch from it together.
- The e2e lanes send `initialPrivateState` as an object. `deploy:e2e` and
  `wasm-contract:e2e` take `NIGHTGATE_HTTP_USER` and `NIGHTGATE_HTTP_PASSWORD`
  for a server with a login.

No schema change.

## 0.48.0 - 2026-12-06

`@odatano/nightgate-tx` 0.27.1 ships with it.

### Changes

- `Dockerfile` builds both stages from `node:26.14.0-slim`. CI tests on
  Node 22, 24 and 26, the release gates run on Node 26.
- SAP CAP 10.2: `@sap/cds` 10.2.2, `@cap-js/sqlite` and `@cap-js/postgres`
  3.1.3, `@cap-js/db-service` 3.2.0. Every other dependency is on the newest
  version in its range.
- `@sap/cds-dk` is a development dependency and no longer in the image. The
  entrypoint deploys the schema with `scripts/deploy-schema.mjs`, which logs
  no database credentials. `scripts/apply-schema-delta.mjs` compiles the
  model in the process only.
- The database pool is CAP's own again. The dependency `generic-pool` is
  gone, so a start with `cds.features.use_generic_pool` set fails. Remove
  `CDS_FEATURES_USE__GENERIC__POOL` or the key in `CDS_CONFIG` before the
  upgrade.
- `$metadata`: lists of hex values in `NightgateService` and
  `NightgateAdminService` are `Collection(<service>.Hex64)` and
  `Collection(<service>.HexEncoded)`, each with a `TypeDefinition`. Request
  and answer bodies are unchanged.
- A list item that is not hex answers 400 `ASSERT_FORMAT` with the item as
  target, for example `siblings[3]`, before the handler runs.
- `npm run check:audit`, part of `check:release`, fails on a high or
  critical advisory in the production tree, and in the whole tree on one
  without a dated exception in `scripts/audit-exceptions.json`. The release
  workflow audits the image before it pushes it.
- An error that wraps another error carries it as `cause`, also in
  `@odatano/nightgate-tx` (transaction builder, swap and unshielded
  transfers, batch ordering).
- Development: TypeScript 6, vitest 5, ESLint 10.16, typescript-eslint 8.74,
  cds-typer 0.41 and cds-types 0.20. A test compares the `$metadata` of each
  service with the files in `test/snapshots/metadata`. Database reads use
  CAP's query types, the sources hold no `any`, and `npm run lint` fails on
  an unused `eslint-disable` comment.

### Fixes

- `docker/watchdog.sh` keeps the count of checks in which every check passes
  in a file of its own. A restart skipped in the start grace no longer resets
  it, and a failing check starts it again.
- A proof workflow whose step finishes without a transaction hash fails with
  a message that names the step, instead of recording the proof without a
  hash.

No schema change.

## 0.47.13 - 2026-12-04

### Fixes

- `ContractStates/stateAt` on PostgreSQL answers with the state when the write
  of a deploy state fails. The write runs behind a savepoint, so a failed
  statement does not end the transaction of the read.
- A pool sponsor is loaded once more when its worker exits while the sponsor
  is being loaded after an earlier exit.
- The log line of a parked job that ends as `BROADCAST_NOT_INCLUDED` names
  the code it was parked under.
- The stop logs `stopped after <n> ms` only for a part that stopped. A failed
  stop logs `stop error after <n> ms`.

### Changes

- `Dockerfile` builds both stages from `node:22.23.5-slim`, the Node security
  release of 2026-11-11: fixes in the HTTP parser (llhttp 9.4.4), in HTTP/2,
  TLS and zlib, and dependency updates.

No schema change. `@odatano/nightgate-tx` is unchanged.

## 0.47.12 - 2026-12-03

### Changes

- `getReadiness()`: `node` fails after 60 s without an answer, 5 minutes without
  a new finalized head, or a head behind the index. `crawler` fails when the
  crawler stopped or does not follow the node. `runtimeWarnings` says why.
- `docker/watchdog.sh` does not restart for a failing `node` check, and its
  log carries the readiness answer of each decision. It needs this server.
- Every parked job is logged when it ends or runs again, with code and result.

No schema change. `@odatano/nightgate-tx` is unchanged.

## 0.47.11 - 2026-12-02

### Changes

- `openContractSigningKey(exported, password)` in
  `@odatano/nightgate-tx/txbuilder` opens the answer of
  `exportContractSigningKey` on the caller's machine and returns
  `{ contractAddress, signingKey }` for a maintenance update. It also reads a
  file that holds the key as hex text.
- The type `ContractSigningKey` is the ledger's `SigningKey`.

No schema change. `@odatano/nightgate-tx` 0.27.0 ships with it.

## 0.47.10 - 2026-12-02

### Changes

- `@odatano/contract-kit` and the contract packages are pinned at 0.3.0. The
  compiled contracts and their digests are unchanged, so nothing is redeployed.
- Each contract package names the SHA-256 of its compiler manifest as
  `manifestHash` in `contract.json`. `connectContract` takes it as
  `expectedManifestHash`.

No schema change. `@odatano/nightgate-tx` 0.26.2 ships with it.

## 0.47.9 - 2026-11-29

### Fixes

- The worker asks the indexer about a sent transaction with one request at
  a time. Callers that ask about the same transaction share it.
- The pause between two lookups doubles, from 5 s while a send waits for
  its block and 1.5 s after it, up to 30 s.

No schema change. `@odatano/nightgate-tx` unchanged.

## 0.47.8 - 2026-11-28

### Fixes

- A stop no longer waits without limit for the crawler. The background
  passes and the in-flight batch share 30 s, the unsubscribe at the node,
  the sync status write and the node disconnect get 5 s each.
- The wallet worker stops beside the crawler, not after it. Its final
  saves no longer depend on how long the crawler takes.
- The log names how long the crawler and the wallet worker took to stop.

No schema change. `@odatano/nightgate-tx` unchanged.

## 0.47.7 - 2026-11-28

### Fixes

- A wallet worker that exits on its own no longer leaves its pool sponsors
  unloaded. After `NIGHTGATE_SPONSOR_REWARM_DELAY_MS` (default 30 s) the
  server loads them again and waits for the chain tip, as at the start. A
  failed load is retried with a doubled wait, at most 10 minutes.

No schema change. `@odatano/nightgate-tx` unchanged.

## 0.47.6 - 2026-11-26

### Changed

- `Blocks`, `Transactions`, `TransactionResults`, `TransactionFees`,
  `ContractActions`, `DustLedgerEvents` and `BlockStatistics` filter and
  sort by indexed columns only. A `$filter` without a condition on an
  indexed column, or a `$orderby` that does not start with one, answers
  400 `QUERY_NOT_INDEXED`. A read along a key or a navigation takes any
  filter, `$count=true` stays allowed.
- At most 4 reads of one caller run at the same time
  (`NIGHTGATE_QUERY_CONCURRENCY`); one more answers 429.
- The time limit `NIGHTGATE_QUERY_TIMEOUT_MS` also bounds the read
  functions, such as `byHash`, `stateAt` and the analytics counts.

### Fixes

- Index `ng_transactionidentifiers_tx` on
  `TransactionIdentifiers.transaction_ID`. The crawler deleted the rows of
  each decoded transaction by reading the whole table.

No schema change. The index is created at the start.

## 0.47.5 - 2026-11-26

`@odatano/nightgate-tx` 0.26.1 ships with it; the bullets that name it are its changes.

### Fixes

- `Transactions/byHash` answers with the columns of the service entity. It
  returned `identifiers`, `merkleTreeRoot`, `startIndex` and `endIndex`,
  which the service leaves out.
- nightgate-tx: the README names the pinned packages with their scopes and
  midnight-js 5.0.3.

No schema change.

## 0.47.4 - 2026-11-26

`@odatano/nightgate-tx` 0.26.0 ships with it; the bullets that name it are its changes.

### Changed

- midnight-js 5.0.3 under the scope `@midnightntwrk`. Midnight publishes
  midnight-js there since 5.0.2; `@midnight-ntwrk/midnight-js-*` ends at
  5.0.1. `compact-js`, `compact-runtime` and `ledger-v9` are unchanged.
- nightgate-tx: depends on `@midnightntwrk/midnight-js-*` 5.0.3. A consumer
  that imports midnight-js itself moves to the same names, or it installs
  two copies.
- `proofTimeoutMs` is the deadline of one proof request with its retries.
  midnight-js retries 429, 500 and 503, no longer a request that timed out,
  and refuses a redirect from the proof server.

### Fixes

- A batch keeps its call order when midnight-js moved a call's segment
  because two calls drew the same segment id. Such a batch failed before.

No schema change. Docs: `docs/reference.md`, `docs/txbuilder.md`.

## 0.47.3 - 2026-11-25

`@odatano/nightgate-tx` 0.25.3 ships with it; the bullets that name it are its changes.

### Fixes

- nightgate-tx: `createTxBuilder` takes `stateRetryMs` and hands it to the
  reader over `{ api }`. The default is 120 s instead of 30 s, so an indexer
  restart of about a minute no longer fails the next call before it is sent.

No schema change, no server change. Docs: `docs/txbuilder.md`.

## 0.47.2 - 2026-11-25

`@odatano/nightgate-tx` 0.25.2 ships with it; the bullets that name it are its changes.

### Fixes

- `ContractStates/stateAt` keeps a state from the indexer at the block of one
  of the contract's actions once the index holds that block under the same
  hash. Such a state never changes, so repeated reads, such as the deploy
  state every call reads, no longer ask the indexer. New
  `NIGHTGATE_STATE_AT_CACHE_MB`, default 64, `0` keeps none.
- Every deploy keeps its full state in `ContractActions` under each
  `contractStateHistory` mode, so `stateAt` at a deploy height reads the
  database. A deploy whose state the database lacks stores the indexer's
  answer on the first read once it matches the stored hash.
  `compactStoredContractState` keeps deploy states.
- nightgate-tx: the builder over `{ api }` retries a 502 or 504 of `stateAt`
  within `stateRetryMs`, as it did for 503 and 429. A short indexer outage no
  longer fails a call before it is sent.

No schema change. Docs: `docs/reference.md`.

## 0.47.1 - 2026-11-25

`@odatano/nightgate-tx` 0.25.1 ships with it; the bullets that name it are its changes.

### Fixes

- A sponsored maintenance update counts against the grant's
  `maxMaintenanceUpdates` and shows in `getGrantUsage.maintenanceUpdatesUsed`.
  The submit notice of the wallet worker reached the job store without its
  `maintained` contract, so no update was reserved. The right
  `allowMaintenance` and the check that the grant deployed the contract applied.
- The same notice keeps `segments`, `nullifiers`, `unshielded` and `transfer`,
  which the recovery of a job after a restart reads.

### Added

- `Blocks/ledgerParametersAt(height?)` returns the ledger parameters in effect
  at `height`, default the chain tip, with `coveredHeight` and `chainHeight`.
  A builder needs them for a deploy, which has no contract state to read them
  from. It shares the indexer budget of `stateAt` and answers 404 when
  neither the database nor the indexer knows them.
- nightgate-tx: `connect()` gains `ledgerParametersAt({ height })`, null on
  404, and `getGrantUsage({ grantId, since, until })`. Both answers are typed.

No schema change. Docs: `docs/actions.md`, `docs/reference.md`.

## 0.47.0 - 2026-11-24

The last 0.x release. `@odatano/nightgate-tx` 0.25.0 ships with it; the bullets that name it are its changes.

### Breaking

- This version updates a database of 0.46.x only. The start refuses a
  database that still holds rows in a format it does not read, and names
  each with its fix: rows encrypted before the per-account data key or
  without the bound `v3` envelope (run `nightgate-rewrap-keys` of 0.46.x
  first), contract addresses of private states and signing keys not in
  lowercase hex, contract states stored on every action, and base64 text
  in PostgreSQL binary columns. docs/operations.md has the steps.
- The start no longer rewrites stored hashes with a `0x` prefix, no longer
  fills `TransactionIdentifiers` and block validators for older rows, and
  no longer deletes `TransactionResults` without an outcome source.
  `scripts/apply-schema-delta.mjs` no longer repairs databases from before
  0.25.
- The server reads only the stored formats of 0.46: values in the bound
  `v3` envelope and rows under the account data key.
  `scripts/rewrap-encryption-keys.mjs` only rotates the key ring;
  `--drop-legacy-sync-state` is gone.
- `NIGHTGATE_ACCEPT_UNBOUND_ENVELOPES` and `NIGHTGATE_ASSUME_DB_NETWORK`
  are no longer read, and a start warns when one is set. A `SyncState` row
  without a network refuses the start.
- A wallet snapshot of an earlier wallet SDK no longer restores. That
  wallet syncs again.
- The off-chain disclosure tiers are gone: the admin actions `grantRole`
  and `revokeRole`, the admin entity `DisclosureRoles`, the type
  `DisclosureRole`, and the subpaths `./sdk/AttestationService` and
  `./sdk/AttestationService.cds` with `registerAttestationServiceHandlers`
  and `toPredicateEnvelope`. Who may read a disclosure is the grant in the
  contract, which `verifyDisclosure` reads. The tables
  `midnight_Attestations` and `midnight_DisclosureRoles` stay in the
  database, and nothing reads or writes them.
- `@odatano/nightgate` is no longer published to npm. The server runs from
  the image or a clone, the operator tools are `node scripts/<tool>.mjs`
  (`nightgate-schema-delta` is `scripts/apply-schema-delta.mjs` and so on).
  The client paths are in `@odatano/nightgate-tx`: `./client` and `./sdk`
  are `./client` and `.`, `./browser` and `./browser/providers.mjs` are
  `./calls`, `./txbuilder` and `./set-root` keep their names, and
  `./browser/attestation-vault` and `-32` are `./attestation-vault` and
  `-32`. `./types` is gone.
- In `/contract-manifest`, `artifactRef` names the package of every
  contract registered from one, such as
  `@odatano/contract-attestation-vault`.
- `@odatano/nightgate-tx/calls` no longer exports `prepareRetract`. Use
  `prepareRetractAttestation` or `preparePurgeExpired`.
- `Transactions` no longer shows `merkleTreeRoot`, `startIndex` and
  `endIndex`, and `NightBalances` no longer shows `dustAddress` and
  `isDustRegistered`. The crawler never filled them. The columns stay in
  the database.
- A transaction's three values have one name each, the names of the Midnight
  SDK. `txId` is a ledger identifier of the transaction, known once it is
  built. `txHash` is the ledger hash, the one explorers and the Midnight
  indexer show. `extrinsicHash` is the hash of the node's extrinsic. Before,
  `txHash` meant the identifier in most job results and the ledger hash in
  others.
- `getJobStatus` answers `txId` and `txHash`. `transactionId` and
  `transactionHash` are gone. `txHash` is set before the transaction is sent
  and no longer needs the crawler.
- Every job result that named `txHash` names `txId` and `txHash`. In the
  results of sponsored transactions, swaps and transfers `txHash` was the
  identifier and is now the ledger hash.
- `Transactions`: `hash` is `extrinsicHash`, `ledgerTxHash` is `txHash`, and
  `transactionId`, the position in the block, is `indexInBlock`.
  `Transactions/byIdentifier(identifier)` is `Transactions/byTxId(txId)` and
  answers `{ txId, extrinsicHash, txHash, ... }`.
  `Transactions/ledgerTransaction` answers `extrinsicHash` in place of `hash`.
- `PendingSubmissions` and the admin projection `BackgroundJobs`: `txHash` is
  `txId`, `indexerTxHash` is `txHash`.
- `anchoredTxHash`, `provenTxHash`, `grantedTxHash`, `revokedTxHash` and the
  board's `filledTxHash` always hold the ledger hash. Rows settled from the
  chain after a restart, and every `filledTxHash`, held the identifier.
- Receipts carry `v: 2` with `txId` and `txHash` in place of `txHash` and
  `transactionHash`. A receipt issued before still verifies.
- `@odatano/nightgate-tx`: a finished job answers `txId` and `txHash`;
  `transactionByIdentifier` is `transactionByTxId`; `contractDeploy` answers
  `extrinsicHash` and `txHash` in place of `txHash` and `ledgerTxHash`;
  `txIdentifiers` is `txIds`. The browser's `call`, `batch` and `deploy`
  answer `{ txId, txHash, blockHeight }`.
- The upgrade renames the columns in place, without rewriting a table.
  `scripts/apply-schema-delta.mjs` does it on SQLite. On PostgreSQL the
  image runs `scripts/apply-schema-delta.mjs --postgres` before
  `cds deploy`; an installation that deploys by other means runs it
  first, else the deploy stops at a dropped element. The step needs the
  model CAP stored in `cds_model` and works on the schema of
  `credentials.schema` when one is set. The first start then moves a
  ledger hash that a job stored as its identifier to `txHash`. The identifier of such a job is read from
  the index, and is null without it.
- The hash of a document is `payloadHash` on the document path too:
  `anchorDocument(payloadHash, ...)`, `verifyDocument(anchorId,
  payloadHash, ...)` with `payloadHash` in its answer, and
  `Documents.payloadHash`. It was `sha256`, `providedSha256` and
  `originalSha256`. The value is whatever hash the caller anchors, not
  necessarily a SHA-256. The column is renamed in place. A retry of
  `anchorDocument` under an idempotency key used before the upgrade answers
  409.
- `documentId` means one thing: the id the vault contract binds to an
  attester, as in `verifyAttestation`. The server's own id of an
  anchored document is `anchorId`: `anchorDocument` and `attestAgentOutput`
  answer it, `verifyDocument(anchorId, payloadHash, ...)` takes it, and the
  result of an anchor job names it.
- `registerPassport` is `registerDocument`, the name of the contract's
  circuit, and takes `documentId` only. The parameter `passportId` and the
  field `passportId` of the job result are gone. The client keeps
  `registerDocument` and drops `registerPassport`. The browser export drops
  `prepareRegisterPassport` and `prepareBindPassport`, whose
  `prepareRegisterDocument` and `prepareBindDocument` stay.
- An action has one name, the same in the client. The proof actions are
  `proveFieldPredicate`, `proveFieldEquality`, `proveFieldMembership`,
  `proveDocumentIntegrity`, `proveDocumentDiff` and `proveClaims` (were
  `issueFieldPredicateAttestation`, `issueFieldEqualityAttestation`,
  `issueFieldMembershipAttestation`, `issueDocumentIntegrityAttestation`,
  `issueDocumentDiffAttestation`, `issueFieldPredicateAttestationBatch`).
  The state checks are `verifyAttestation`, `verifyPredicate` and
  `verifyDisclosure` (were `verifyAttestationState`, `verifyPredicateState`,
  `verifyDisclosureState`), on the public verify service too. The sponsor
  actions are `sponsorFinalized` and `sponsorUnbound` (were
  `sponsorFinalizedTransaction`, `sponsorUnboundTransaction`). The client's
  `proveFieldPredicatesBatch` is `proveClaims`.
- `sendNight` is `sendToken` and `estimateSendNightFee` is
  `estimateSendTokenFee`, in the client too. The action sends any token,
  NIGHT by default.
- `getJobStatus` is a function, read with GET:
  `getJobStatus(jobId='...',sessionId='...',waitMs=20000)`. A POST answers
  405. The client polls that way and no longer falls back for a server that
  lacks `waitMs` or `untilChain`.
- Reads have limits. Every entity read, the bound read functions,
  `getJobStatus` and the analytics functions count in the new rate class
  `query`, 600 per minute per caller (`NIGHTGATE_QUERY_RATE_LIMIT`); a token
  counts by its grant. Past it the answer is 429 with `Retry-After`.
  `getGrantUsage` counts in `read`. Before, none of them was counted.
- A `$batch` carries at most 20 requests (`NIGHTGATE_BATCH_MAX_PARTS`), and
  each counts as one read. A larger one answers 429 `BATCH_TOO_MANY_REQ`.
- On PostgreSQL an entity read that runs longer than 15 seconds
  (`NIGHTGATE_QUERY_TIMEOUT_MS`, `0` = no limit) is stopped and answers 504
  `QUERY_TIMEOUT`. SQLite has no such limit.
- A server that checks no credentials listens on `127.0.0.1` only. That is
  every start with `auth.kind` `dummy` or `mocked`, such as `npm run dev`
  and `npm run serve` from a clone. Before, such a server listened on every
  address and treated every caller as an admin. For other machines run it
  with credentials, see the quickstart.
- The image always checks credentials. `NIGHTGATE_AUTH` is gone, and with
  it the image's mode without a password.
- `getWorkerStatus` needs the admin role, before any user could call it.
  In its `facades` the field `sessionId` is `walletKey`: it was never a
  session id. `pool` and `workers` are declared in the model; the
  wallets of one worker are `workers[].walletKeys`, before `facades`.
- `FEE_SPONSOR_UNUSABLE` reaches the caller on every path. Its status says
  why the session named by `sponsorSessionId` cannot pay: 403, 404, 410 or
  412, as the table of error codes lists. Before, `createAgentGrant` and
  `deregisterFromDustGeneration` answered with the generic code of the
  status, and the table named 400, which never came. A server that cannot
  decrypt the keys of the session answers 500 `INTERNAL`.
- Exports of a contract's signing key and private state have the shape
  midnight-js writes, and imports take that shape. The key inside an
  export of `exportContractSigningKey` is `{ tag, value }`; before it was
  the stored text, which midnight-js refused. A private state is exported
  as the text of midnight-js' serializer. An export of an older version
  still imports.
- Private contract state is stored with the serializer of midnight-js,
  which keeps big integers and bytes. Plain JSON, as stored before, threw
  on a big integer and turned bytes into an object. Stored rows stay
  readable. `superjson` is a dependency.
- The server gives a contract its witnesses by what the contract is, not
  by its name. A build gets the witnesses of an installed contract package
  when its files have the digest that package's `contract.json` states,
  under any name and registered by package or by path. Before, every name
  starting with `attestation-vault` or `token-factory` got them, also a
  foreign contract, which then received the caller's secret; and a vault
  registered under another name got none. A changed build of a vault no
  longer gets witnesses on the server: build its calls with the
  transaction builder. The same rule decides whether a deploy gets the
  vault's constructor arguments.
- `listSwapOffers` with `since` lists the oldest change first, and a full
  page ends with every offer changed at the same instant as its last
  one. Before, it listed the newest first, so a feed that went on from
  the newest `changedAt` lost the changes beyond `limit`. Without `since`
  the order is unchanged.
- `listSwapOffers` rows carry no `offer`. `getSwapOffer(offerId)` returns
  the half. Before, every row held the half, up to 256 KB each.
- A retry under the same `idempotencyKey` with a changed `validUntil`,
  `unit` or `schemaId` of a proof action, a changed `independentCalls` of
  `submitContractCallBatch`, or a changed `storageRef`, `contentType` or
  `size` of `anchorDocument` answers 409 `IDEMPOTENCY_KEY_CONFLICT`.
  Before, it returned the first job, built with the first values. A
  retry of a job started before the upgrade answers 409 as well.
- The compose file starts the proof server with the command of its image,
  and `NIGHTGATE_PROOF_NETWORK` is gone. The proof server has no network
  option, and its image 9.0.2 does not start when it is given one.
- The network name `testnet` is gone. It had the built-in endpoints of
  `undeployed`, the name of a local node, and no network of its own. A
  server configured with it refuses to start and names the valid ones:
  `preview`, `preprod`, `mainnet`, `stagenet`, `undeployed`.
- `NIGHTGATE_PRIVATE_STATE_BACKEND` and `privateStateBackend` are gone.
  The value `level` was accepted and every contract submission then
  refused it. Private contract state is stored encrypted in the database.
  The package `@midnight-ntwrk/midnight-js-level-private-state-provider`
  is no longer a dependency.
- `NIGHTGATE_ZK_CONFIG_BASE` and `zkConfigBasePath` are gone. Nothing read
  them. A relative `artifactPath` or `zkConfigPath` counts from the
  working directory.
- `@odatano/nightgate-tx` declares no `any`. In TypeScript:
  `callFunction` and `callAction` return `unknown` unless called with
  the answer type, as `callFunction<T>`. Fourteen read methods return a
  named answer type instead of `any`, among them `verifyAttestation`,
  `verifyPredicate`, `verifyDocument`, `prepareDocumentProof`,
  `connectWallet`, `getWalletBalance` and `getHealth`. In the browser
  export, `connector` is a `ContractConnector`, `webSocket` a WebSocket
  class and `proofMod` the proof provider module, and
  `providers.d.mts` declares what `index.d.ts` declares.
- The model marks the fields an answer always carries as `not null`, so
  `$metadata` says `Nullable="false"` for them: all of
  `verifyAttestation`, `verifyPredicate`, `deriveTokenType`,
  `prepareMembershipSet`, `disconnectWallet`, `deriveWalletInfo` and
  `getWalletBalance`, and the fixed part of `verifyDisclosure`,
  `verifyPredicateAttestation`, `verifyDocument`, `prepareDocumentProof`,
  `connectWallet`, `connectWalletForSigning` and `getWalletSyncProgress`.
  No answer changed.
- `@odatano/nightgate-tx/txbuilder`: `onProgress` is typed. Each of the
  ten events has its own type, joined in `BuilderProgressEvent`, so the
  fields of an event are known once its `phase` is checked. Before, an
  event was any object.
- The batch code of the builder and the browser export writes nothing to
  the console any more. The builder reports through `onProgress`: phase
  `batch-order` with `before`, `after` and `stageGrouped`, and phase
  `batch-gas-check` when the gas check could not decide. The server logs
  the same through its logger.
- Browser export: `FetchZkConfigProvider` is the class of midnight-js,
  handed on unchanged. It is built as
  `new FetchZkConfigProvider(baseUrl, { fetchFunc })`; the own form
  `(baseUrl, fetchFn)` is gone. `keyMaterialProvider()` is gone from the
  result of `createNightgateConnectorProviders`: `proving: 'wallet'`
  proves in the wallet.
- `@odatano/nightgate-tx/txbuilder`: the builder supplies the vault's
  witnesses for a batch and a deploy when the contract class is the one
  of an installed attestation vault package, under any `contractName`.
  Before, it went by a name starting with `attestation-vault`. For any
  other contract the caller passes the witnesses.
- `@odatano/nightgate-tx/txbuilder` exports what its types declare and no
  more. Sixteen helpers that were importable without a declaration are
  gone from it: `walletSyncMode`, `walletConfiguration`, `syncedWallets`,
  `sharedShieldedWallet`, `isShieldedWallet`, `syncProgressEvent`,
  `watchSync`, `revertBuilt`, `runSingleCall`, `buildOnlyWalletProvider`,
  `explainPreForkMismatch`, `gasHeadroomFactor`, `scaleTranscriptGas`,
  `timeToDismissLimits`, `headroomThatFits`, `applyGasHeadroom`. Seven
  more that no document described are gone as well:
  `proofProviderConfig`, `recipientKeyMap`, `trackingWebSocket`,
  `apiPublicDataProvider`, `buildOnlySubmissionService`,
  `spendableWithin`, `chooseSwapCoin`.
- Browser export: `buildProofProvider` takes the proof server as
  `proofServerUrl`, the name every other option uses. It was
  `proverServerUri`.
- `@odatano/nightgate-tx`: `computeRecordKey(attesterId, payloadHash)` of
  the builder returns a Promise. It is the function of the contract kit
  now, so the builder and the server compute the key in one place.
- SQLite with one instance is a supported way to run, in production too.
  `NIGHTGATE_ALLOW_PRODUCTION_SQLITE` and `allowProductionSqlite` are
  gone, and so is the warning at every start of the image with SQLite.
  The rule of one instance holds for every database, as before.
- `NIGHTGATE_BATCH_SEGMENT_MODE` is gone. Its mode `observe` only logged a
  batch and skipped the check of the call order and the gas check before
  proving. A batch is always ordered and checked.
- A start warns when a retired setting is still set, as a variable or as
  a key under `cds.requires.nightgate`.
- `NIGHTGATE_DUST_COLD_START` is marked as diagnostic in the settings
  table: it can change or go without notice.
- Seven environment variables have new names. The former name is not
  read, and a start warns when it is set:
  `NIGHTGATE_SIGNING_KEY_RATE_LIMIT` is `NIGHTGATE_SIGNING_RATE_LIMIT`,
  `NIGHTGATE_FEE_SPONSOR_SESSION` is `NIGHTGATE_FEE_SPONSOR_SESSIONS`,
  `NIGHTGATE_SPONSOR_WAIT` is `NIGHTGATE_SUBMIT_WAIT`,
  `NIGHTGATE_SPONSOR_INDEXER_VISIBLE_MS` is
  `NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS`,
  `NIGHTGATE_SPONSOR_SWAP_MAX_INPUTS` is `NIGHTGATE_SPONSOR_MAX_INPUTS`,
  `NIGHTGATE_FETCH_CONCURRENCY` is `NIGHTGATE_CRAWLER_FETCH_CONCURRENCY`,
  `NIGHTGATE_RPC_BATCH_SIZE` is `NIGHTGATE_CRAWLER_RPC_BATCH_SIZE`. The
  CDS keys `signingKeyRateLimit`, `sponsorWait`,
  `sponsorIndexerVisibleMs` and `sponsorSwapMaxInputs` moved with their
  variables and are not read either.
- A setting has one key under `cds.requires.nightgate`, the one the
  settings table names in its new column `CDS key`. For fourteen settings
  the camel case of the variable was read as a second, undocumented key
  and won over the documented one: `crawlerEnabled`, `crawlerNodeUrl`,
  `fetchConcurrency`, `rpcBatchSize`, `crawlerStartHeight`,
  `crawlerMaxBps`, `crawlerDecodePayloads`, `crawlerIndexerSupplement`,
  `crawlerIndexerUrl`, `crawlerContractStateHistory`,
  `crawlerContractStateWatch`, `crawlerSupplementMaxBps`, `zkConfigBase`
  and `feeSponsorSession`. They are no longer read. The keys are
  `crawler.<name>` and `feeSponsorSessions`, and a
  start warns for each former key it finds. Environment variables are
  not affected.
- A wallet session that does not exist, is inactive or belongs to another
  user answers 404 `SESSION_NOT_FOUND` on every action. Before, the wallet
  actions answered 404 `NOT_FOUND` and the proof, contract and disclosure
  actions 401 `UNAUTHENTICATED`.
- Every error code of this server is upper case with underscores, also
  in `getJobStatus.errorCode`. Renamed: `TxFailed` to `TX_FAILED`,
  `NetworkOrTimeout` to `NETWORK_OR_TIMEOUT`, `SubmitAmbiguous` to
  `SUBMIT_AMBIGUOUS`, `PoolInvalid` to `POOL_INVALID`,
  `SubmitIntentRejected` to `SUBMIT_INTENT_REJECTED`,
  `SubmitIntentTimeout` to `SUBMIT_INTENT_TIMEOUT`,
  `SponsorPolicyRefused` to `SPONSOR_REFUSED`, `BatchCausalityViolation`
  to `BATCH_CAUSALITY_VIOLATION`, `BatchGasBudgetExceeded` to
  `BATCH_GAS_BUDGET_EXCEEDED`, `MalformedResult` to `MALFORMED_RESULT`,
  `WalletSigningNotAvailable` to `WALLET_SIGNING_NOT_AVAILABLE`.
  `OnChainStatus:<status>` is `TX_FAILED` with the status in the message.
  The three SDK error names for a wrongly configured contract call are
  `CONTRACT_CONFIG_INVALID`. The numbers of the node, such as `1010/104`,
  stay.
- A job no longer ends with the name of a JavaScript error as its code.
  A failure of this server keeps its own code, for example
  `ARG_COERCION_FAILED`; any other failure is `UNKNOWN_ERROR` and the
  message starts with the name of the error.
- The two batch errors of the transaction builder and of the browser
  export carry `code: 'BATCH_CAUSALITY_VIOLATION'` and
  `'BATCH_GAS_BUDGET_EXCEEDED'`.
- An instant a caller sends is a timestamp. `validUntil` of the six
  `prove*` actions takes ISO 8601 text, before UNIX seconds; a number
  answers 400 `ASSERT_DATA_TYPE`. `sendToken` and `estimateSendTokenFee`
  take `expiresAt` as a timestamp in place of the text parameter
  `ttlIso`, which answers 400.
- A page size outside its range answers 400 `ASSERT_RANGE`. Before,
  `getReorgHistory` and `reconcileNightBalances` cut a larger `limit`
  down without notice, and `listSwapOffers` answered 400 with a text of
  its own. The ranges are in the model: `getReorgHistory` 1 to 100,
  `reconcileNightBalances` 1 to 500, `listSwapOffers` 1 to 200.
- `circuit` of `Transactions` and `ContractActions` is a circuit name or
  null. Before, a row whose payload was not decoded held the index of the
  pallet call there, such as `5:0`, also for a deploy. The upgrade clears
  those values in the pass that fills the chain position.
- A read of `Transactions`, `ContractActions` or `UnshieldedUtxos` sorted
  by `createdAt` has no index any more and can run into the read limit on
  a large database. Sort by the chain position, see Changes. The indexes
  on `createdAt` of the three tables are dropped.
- A threshold is a decimal string, like the field value it is compared
  with: `"threshold": "50000"` in `proveFieldPredicate`, in a claim of
  `proveClaims` and in `verifyPredicate`, where the URL quotes it
  (`threshold='50000'`). A JSON number answers 400 `ASSERT_DATA_TYPE`, a
  text that is no decimal integer 400 `ASSERT_FORMAT`; the same holds for
  `proveFieldPredicate.value`. A threshold goes up to 2^64-1 as the
  circuit does, before the limit was 2^63-1. Answers carry the same
  text: the claims of `proveClaims`, `verifyPredicateAttestation`, the
  table `PredicateAttestations`.
- `PredicateAttestations` has a column `k` for a document diff, whose
  `threshold` is null. Before, the diff kept its `k` in `threshold`. The
  column `threshold` is text. `scripts/apply-schema-delta.mjs` changes its type
  in an older database, on PostgreSQL in the step before the deploy, on
  SQLite by building the table again, and the server moves the `k` of
  stored diffs at start.
- `verifyPredicateAttestation` answers `null` for a field its predicate
  does not use. Before, `threshold` was `0` and the texts were empty,
  also for a proof that has no threshold. A document diff has its `k` in
  `k`, no longer in `threshold`. New in the answer: `contractAddress`,
  `attesterId`, `payloadHash`, `fieldKey` and `attesterIdB`, the inputs of
  `verifyPredicate`. `provenTxHash` is `null` until the proof is on chain.
- `getJobStatus.result` is a JSON object, before it was text that held
  JSON. A reader drops its `JSON.parse`; parsing an object throws.
  `chainSegments` is a list of `{ segment, calls, applied }`, empty for a
  job that is no batch, before it was JSON text or null. `gc.byKind` of
  `profileWorker` is an object. The client of nightgate-tx follows.
- The main service shows what belongs to the contract, the admin service
  the operator's tables. `PendingSubmissions` left the main service; a
  caller follows a send with `getJobStatus`. `AgentGrants` there lost its
  lists as JSON text and its counters (`allowedActions`,
  `allowedContracts`, `jobsUsedToday`, `budgetWindow`, `deploysUsed` and
  the like); the lists come back from the create and update actions, the
  use from `getGrantUsage`. `Transactions` lost `identifiers`, for which
  `byTxId` exists. `SyncState` and `getSyncStatus()` lost
  `identifiersBackfilledAt`, `authorBackfillHeight` and
  `authorsBackfilledAt`. The admin service has `AgentGrants`,
  `PendingSubmissions` and `SyncState` in full. An agent token no longer
  reads `PendingSubmissions`.
- Every block height and the block time are 64-bit integers and arrive as
  text, in a table read and in the answer of an action or function.
  Changed from a JSON number: `getJobStatus.blockHeight`,
  `Blocks.timestamp`, `UnshieldedUtxos.ctime`, `byTxId().blockHeight`, the
  heights of `stateAt()`, `getHealth()` with `lag` and `finalizedLag`,
  `getSyncStatus()`, `reindexFromHeight()`, `redecodeFromHeight()` and
  `getReorgHistory()`, `startIndex` and `endIndex` of `byHash()`. The
  payload of a receipt keeps `blockHeight` as a number. On PostgreSQL the
  first start widens four columns, which rewrites `Blocks` and
  `UnshieldedUtxos` once, before the server listens.
- Values from a fixed list are declared as that list in the model, for
  parameters and results. A parameter outside its list answers 400
  `ASSERT_ENUM` before the action runs: `listSwapOffers.status` (no longer
  case-insensitive, no empty text), `network` and `predicate` of the
  verify functions, `grantRole.role`, `profileWorker.thread`.
  `grantDisclosure.level` takes 0 to 2 and `registerDocument.mode` 0 to 4,
  else 400 `ASSERT_RANGE`.
- `getReadiness.phase` reports `catching_up`, before `catching-up`. Own
  states are lowercase with underscores, values of the Midnight indexer
  keep its upper case, names of checks read like action names.
- Amounts and addresses are typed. Every `amount` parameter takes digits
  only: a sign, a space, a decimal point, `1e3` or `0x10` answer 400
  `ASSERT_FORMAT` with the parameter in `target`, before the action runs.
  `receiverAddress` and `dustReceiverAddress` answer the same for a text
  that is not an address of their kind. In the model, results that are a
  hash, a token type, an amount or an address carry that type instead of
  `String`.
- `NIGHTGATE_SPONSOR_ALLOW_DEPLOY` and `allowDeploy` in the sponsor policy
  file are gone. A deploy the caller built is sponsored for a token whose
  grant has `allowDeploy` and budget left, and for a caller without a
  token, who is the operator. Before, the server-wide switch had to be on
  as well. Check the grants before the upgrade: every active grant with
  `allowDeploy` gets deploys sponsored from the first start. A leftover
  setting or policy file key is ignored with a warning in the log.
  `getSponsorPolicy` no longer returns `floor.allowDeploy`.
- A sponsor pays maintenance updates. A grant with `allowMaintenance` and
  budget left (`maxMaintenanceUpdates`, default 8, lifetime) gets an update
  of a contract it deployed sponsored paid, one update per transaction under
  `NIGHTGATE_SPONSOR_MAX_MAINTENANCE_BYTES` (default 40960). An update may
  insert or remove verifier keys and replace the authority. Other contracts
  stay refused; a caller without a token may update any. New grant columns
  `allowMaintenance`, `maxMaintenanceUpdates`, `maintenanceUpdatesUsed`.
  nightgate-tx: `buildMaintenanceSponsorable({ update, bind })` proves a
  signed `MaintenanceUpdate` and hands it over without a fee.
- `docker/docker-compose.yml` publishes the node (9944, 30333) and the
  indexer (8088) on `127.0.0.1` only. `NODE_BIND_ADDRESS=0.0.0.0` and
  `INDEXER_BIND_ADDRESS=0.0.0.0` publish them on all addresses, as before.
  The indexer has no default secret any more and does not start without
  `INDEXER_SECRET`. An indexer that ran on the default keeps its data with
  `INDEXER_SECRET=deadbeefcafebabedeadbeefcafebabedeadbeefcafebabedeadbeefcafebabe`;
  a new secret needs a fresh sync.
- `getMetrics()` needs the admin role. It was readable without credentials
  and shows queues, pools and a series per wallet. A scraper sends the
  operator's basic auth. `getHealth()` and `getSyncStatus()` stay open and
  count in the rate class `read` per client address. `getLiveness()` and
  `getReadiness()` are never refused.
- Every action answers an object. `connectWalletForSigning` answers `jobId`
  and `status`, like every other action that starts a job (were
  `prewarmJobId` and `prewarmStatus`). `disconnectWallet` and
  `invalidateSession` answer `{ sessionId, isActive }`,
  `invalidateAllSessions` answers `{ invalidated }`, `grantRole` the granted
  role and `revokeRole` `{ revoked }` in place of a bare number.
- A request under a former action name answers 404, and `allowedActions` of
  a grant refuses one with 400. docs/actions.md lists the former names.
- The `kind` of a job is the name of the action that started it:
  `registerDocument`, `retractAttestation`, `purgeExpired` and
  `buildSponsorable` (were `registerPassport`, `retract`, `buildSponsorableTx`).
  The first start gives stored jobs and the `allowedActions` of every grant
  the current names.
- A field has one name in every action, answer and table:
  - `tokenType`, not `tokenTypeHex`: `sendToken`, `estimateSendTokenFee`,
    the answer of `deriveTokenType`.
  - `contractName`, not `compiledArtifactRef`: every action and function
    that names a registered contract, `Documents` and
    `PredicateAttestations`. The browser's `connectContract` and
    `createNightgateConnectorProviders` take `contractName` where they took
    `contract`. The builder called it `contractName` before. A request that
    still sends `compiledArtifactRef` answers 400.
  - `circuit`, not `circuitName` (`Transactions`, `PendingSubmissions`) or
    `entryPoint` (`ContractActions`).
  - `contractAddress`, not `address`: `ContractActions`, `ContractStates`,
    the parameter and the answer of `stateAt`, and the client's
    `contractStateAt({ contractAddress })`.
  - `blockHeight` and `blockHash`, not `chainBlockHeight` and
    `chainBlockHash`: `getJobStatus`, `PendingSubmissions`, `BackgroundJobs`.
  - `receiverCoinPublicKey`, not `recipientCoinPublicKey`:
    `mintFactoryToken`.
  - `isActive`, not `active`: `DisclosureGrants`, `HolderDisclosureGrants`,
    the `grant` part of `getSponsorPolicy`.
  - `network`, not `networkId`: `SyncState`, `ContractRegistrations`,
    `WalletSyncStates`.
  - `label`, not `agentLabel`: `createAgentGrant`, `createAgentGrants`,
    `updateAgentGrant`, their answers and `AgentGrants`.
- A read that a query on the entity answers has no function of its own.
  Ten bound read functions are gone and answer 404:
  - `Blocks/latest()` is `Blocks?$orderby=height desc&$top=1`.
  - `Blocks/byHeight(height)` is `Blocks?$filter=height eq <height>`.
  - `Blocks/range(startHeight, endHeight)` is
    `Blocks?$filter=height ge <start> and height le <end>&$orderby=height`.
  - `Transactions/byType(txType)` is `Transactions?$filter=txType eq
    '<type>'&$orderby=blockHeight desc,indexInBlock desc`.
  - `ContractActions/byAddress(contractAddress)` is
    `ContractActions?$filter=contractAddress eq
    '<address>'&$orderby=blockHeight,indexInBlock,actionIndex`. `history`
    is the same with every column `desc`.
  - `UnshieldedUtxos/byOwner(owner)` is `UnshieldedUtxos?$filter=owner eq
    '<address>'&$orderby=blockHeight desc,indexInBlock desc,outputIndex desc`.
  - `UnshieldedUtxos/unspent()` is the same sort with
    `$filter=spentAtTransaction_ID eq null`.
  - `NightBalances/getBalance(address)` is `NightBalances('<address>')`, 404
    for an address without a row.
  - `NightBalances/getTopHolders(limit)` is
    `NightBalances?$orderby=balance desc&$top=<limit>`.

  `limit` and `skip` are `$top` and `$skip`. A query returns at most 1000
  rows and carries `@odata.nextLink` when more exist. The functions took up
  to 5000. A query answers a list, also where the function answered one row.
  `Transactions/byHash`, `byTxId`, `ledgerTransaction` and
  `ContractStates/stateAt` stay.
- `@odatano/nightgate-tx`: `blockAt(height?)` reads the block at a height,
  default the newest. A builder created with `api` reads its blocks with it.
- The test token is no part of the product. `mintShieldedTestToken` is gone
  from the service and from the client. Its contract `shielded-token` is
  registered in the development profile only, is a dev dependency, and the
  image no longer carries its prover keys. To mint it, register the contract
  and call its circuit `mint` with `submitContractCall`. Tokens with a name
  of their own come from the token factory (`mintFactoryToken`).
- `deriveTokenType` requires `domainSeparator` and answers 400 without it.
  Before, a call without one answered the type of the test token for any
  contract.
- A wallet session has one id, `sessionId`. It is the key of
  `WalletSessions`, so one session is read as `WalletSessions(<sessionId>)`.
  The row id `ID` is gone from the entity and from the answer of
  `connectWallet`. The upgrade moves the key and drops the column:
  `scripts/apply-schema-delta.mjs` on SQLite,
  `scripts/apply-schema-delta.mjs --postgres` before `cds deploy` on
  PostgreSQL. A start on a database that still has
  the column is refused and names the tool.
- The request of a sponsor job stores the hash of the submitted bytes as
  `contentHash`, not `txHash`. A request repeated under an idempotency
  key used before the upgrade answers 409 and names the job, when its
  action or one of its parameters was renamed.
- The offer board lists only offers anyone can take. `postSwapOffer` no longer
  takes `takerSecretHash`, `sponsorSwap` no longer takes `takerSecret`, and
  the rows of `postSwapOffer`, `listSwapOffers` and `getSwapOffer` carry no
  `directed` field. A call that still sends one of the two parameters answers
  400. For a deal with one partner, hand the offer file to that partner:
  `sponsorSwap` takes it as `makerHalfB64`.
- The first start retires every open offer that was posted with a
  `takerSecretHash`. Its poster reads it as `retired` in `listSwapOffers`.
- `PredicateAttestations` and `DisclosureGrants` are owner-scoped like
  `Documents`: a caller lists the rows of its own proofs and grants, an agent
  token those of its session, an admin all of them. Before, every user and
  every token listed the rows of all users, with the claim in plain text and
  with attempts that never landed. A third party checks a claim or a grant
  with `verifyPredicate`, `verifyPredicateAttestation` and
  `verifyDisclosure`, which read the chain.
- Both tables gain `userId` and `sessionId` (`scripts/apply-schema-delta.mjs` on
  SQLite, `cds deploy` on PostgreSQL). The first start gives each
  existing row the user and session of the job that wrote it. A grant row
  that only came from the chain keeps no owner and is listed for admins only,
  until its attester calls `grantDisclosure` for it.

### Changes

- `verifyAttestation`, `verifyPredicate` and `verifyDisclosure` return
  `blockHeight`: the indexer's newest block, at which the state was read.
  Null only without a live provider.
- `/odata/v4/midnight-verify` declares the same `not null` answer fields
  as the main service.
- `NIGHTGATE_ALLOW_MAINNET_SUBMISSION=true` turns on mainnet submission,
  also in the image. It overrides `allowMainnetSubmission`. The 403 of a
  submitting action on mainnet names it.
- `docs/actions.md` states the versioning rule from 1.0.
- Both package manifests no longer depend on the alias
  `@midnight-ntwrk/wallet-sdk-address-format`, and the server no longer
  names `@midnight-ntwrk/dapp-connector-api` as an optional peer. Nothing
  imported either. `@sap/cds`, `@sap/cds-dk`, `@cap-js/sqlite`,
  `@cap-js/postgres` and `better-sqlite3` are dependencies of the server.
- The start no longer warns about `crawlerlessChainConfirm`, an option
  without effect.
- Compose passes `ENCRYPTION_KEYS`, `ENCRYPTION_KEY_ACTIVE`,
  `NIGHTGATE_TRUST_PROXY`, `NIGHTGATE_DB_DEPLOY`, `NIGHTGATE_PUBLIC_VERIFY`,
  `NIGHTGATE_FEE_SPONSOR_SESSIONS`, `NIGHTGATE_SPONSOR_POLICY_FILE`,
  `NODE_OPTIONS` and `NIGHTGATE_NODE_FLAGS`, and with `--profile postgres`
  starts the server once the database answers.
- The image holds no dev packages.
- `getWalletSyncProgress` reports `stale` once the snapshot is older than
  `NIGHTGATE_SYNC_PROGRESS_STALE_S` or two `NIGHTGATE_PROGRESS_WATCH_MS`,
  whichever is longer, the rule the sponsor check uses. A caught-up wallet
  no longer shows `stale` between two reports.
- A sponsored job whose sponsor has no free dust note ends with
  `SPONSOR_DUST_UNAVAILABLE`, and one whose sponsor wallet is not loaded
  with `FEE_SPONSOR_UNUSABLE` (412). Both ended with `UNKNOWN_ERROR`. A
  later attempt may succeed; the server does not repeat the job itself.
- The start checks every table and column of the model, not a fixed list.
- A job keeps every code of the error table across a restart. The start
  turned a code not marked for jobs, such as `WALLET_NOT_SYNCED`, into
  `UNKNOWN_ERROR`.
- `@odatano/nightgate-tx/txbuilder`: `readUnshieldedTransfer(tx, { networkId })`
  returns the recipient as `to` in the form wallets show (`mn_addr_...`),
  as `buildTransfer().terms.to` and the receipt do, and as raw hex in
  `toHex`. Before, its `to` was the raw hex.
- `@odatano/nightgate-tx`: `read(table, query)` returns the rows of a table
  of the main or the indexer service, with `filter`, `orderby`, `top`,
  `skip` and `select`. It is the client's way to the queries that replace
  the read functions removed in this release.
- `@odatano/nightgate-tx/txbuilder`: `waitForWalletSync(facade, forks)`
  waits until the sub-wallets of an own wallet SDK facade caught up and
  read the chain at ledger 9. The facade's `waitForSyncedState()` is done
  a moment earlier for a fresh wallet, and a fee balanced then is refused.
  The example `self-funded.mjs` uses it.
- `@odatano/nightgate-tx`: `buildSponsorable` returns `nextPrivateState`,
  the contract's private state after the call, after the last call of a
  batch. The builder keeps none between builds: store the value once the
  transaction landed and pass it as `initialPrivateState` of the next
  build. A contract whose private state changes with a call can so be
  called more than once.
- `@odatano/nightgate-tx`: `buildDeploySponsorable` returns `signingKey`,
  the key that may maintain the deployed contract, and `nextPrivateState`,
  the private state after the constructor. It takes an own `signingKey`.
  A deploy built before kept no key, so such a contract cannot be
  maintained.
- `@odatano/nightgate-tx`: `NightgateApiError.job` names the job that holds
  the key on a 409 `IDEMPOTENCY_KEY_CONFLICT`, as the server sends it.
- `@odatano/nightgate-tx`: the result of a write action and of `waitForJob`
  carries `chainStatus` and `blockHeight`. `JobStatus` declares every field
  of `getJobStatus`, `BoardStatus` has `version`, `BuilderPackage` has
  `ledger8` and `slotWidth`.
- `@odatano/nightgate-tx` declares Node 22.12 or newer, as its
  dependencies need.
- A JSON number above 2^53 is refused with 400 where it would enter a
  proof: `merkleProof.fieldValue` and every `Uint` argument of a circuit.
  JSON rounds such a number on the way, so the proof was about another
  value than the one sent. The same value as a decimal string is taken
  as before. A text that is no decimal integer, such as `0x10`, is
  refused in the same places.
- An error with a code that comes out of the wallet worker reaches the
  caller with its own message. Before, it carried the text of the error
  around it with every cause appended. A message a server error keeps in
  production stays kept across the worker.
- A job cut off by a restart of its worker ends with `WORKER_ROTATED`,
  now a code of the table.
- `SPONSORED_CALL_NOT_APPLIED` is gone from the table of error codes. It
  was never raised: a sponsored call that lands and does not apply ends
  with `TX_FAILED`.
- `NIGHTGATE_SESSION_TTL_MS` sets the lifetime of a wallet session, next
  to the CDS key `sessionTtlMs`. The value is checked like every setting
  of the table: text is read as a number, and for less than a minute the
  default applies. Before, a `sessionTtlMs` given as text made
  `connectWallet` fail.
- One table holds every error code: those a request is refused with and
  those a job ends with. The table of error codes in the reference and
  the retry list of the client are written from it by
  `npm run errors:table`. The first start gives stored jobs and attempts
  the current codes.
- The order of the chain is on the row. `Transactions`, `ContractActions`
  and `UnshieldedUtxos` carry `blockHeight` and `indexInBlock`, the place
  of the transaction in its block; a UTXO has those of the transaction
  that created it. `ContractActions.actionIndex` is never null. A read
  sorted by `blockHeight`, `indexInBlock` and the row's `actionIndex` or
  `outputIndex`, all ascending or all descending, is served by an index:
  eight indexes named `ng_…_position` take the place of those on
  `createdAt`. Before, the sort was the time a row was stored, which is the
  same for every row of a block, so two actions of a contract in one block
  came back in any order. `byHash()`, `ledgerTransaction()` and
  `stateAt()` sort by the position too.
- `scripts/apply-schema-delta.mjs` adds the position columns to an older
  database and fills them, on PostgreSQL in the step before the deploy. It
  writes every row of the three tables once and builds their indexes again, which
  takes minutes on a large database: 5 minutes for 2 million transactions,
  2 million actions and 1 million UTXOs on a developer machine. A row
  without its transaction or block stops the step.
- `connectWallet.viewingKey` is `Hex64`: it takes `0x` and any letter case,
  and one key is one account in every spelling. Before, the account id was
  derived from the text as sent, so upper case opened a second, empty account.
- An account stored under another spelling moves to the account of the
  lowercase spelling: private states, contract signing keys and the saved
  wallet state, re-encrypted under that account's data key. The first start
  does it for every session that holds a viewing key, a connect does it for
  the spelling it was sent in and for upper case. A row the lowercase account
  already has stays where it is, of two saved wallet states the newer one is
  kept.
- New error code `ACCOUNT_MOVE_BLOCKED` (409): an open session still holds
  the wallet under another spelling. Close it, then connect again.
- The crawler notices a node on another chain. On every catch-up it compares
  the newest block it shares with the node's finalized chain. A different
  hash stops indexing with `syncStatus` `error` and the new error code
  `SYNC_STATE_CHAIN_MISMATCH` in `lastError`, naming the block and both
  hashes. Before, such a node showed as an index gap or as a reorg deeper
  than 100 blocks. A node behind the index is logged as that and waited for.
- `sendToken` and `estimateSendTokenFee` take a mainnet address. They
  looked for `mn_addr_` and `mn_shield-addr_`, and a mainnet address has
  no network part after the kind (`mn_addr1...`), so both refused it.
- An agent token reads only the jobs its own grant started, also when
  `getJobStatus` names the sponsor session. Before, naming the pool opened
  every pool job of the same user to a token that knew the job id.
- The idempotency key of a sponsor action is per grant. Before, the grants
  of one user shared their keys, so one token's key answered 409 to
  another. A job a grant started under the shared form keeps its key.
- A warning at start when `ENCRYPTION_KEY` begins or ends with whitespace.
  The key is used as given.
- `sponsorTransfer` refuses an `amount` above `2^128 - 1` with 400. The
  amount stands in the signed receipt, and no token can hold more.
- New tool `scripts/adopt-chain.mjs` for a network that was started again
  under its name. It finds the last block the index and the node share,
  reports what is above it, and with `--apply` rolls the index back to that
  block and drops the saved wallet states. It runs with the server stopped
  and refuses while one holds the database.

## 0.46.3 - 2026-11-20

### Changes

- A fresh index starts at block 2, with block 1 as its anchor. Block 0 has no
  events and cannot be stored, so with the former default the crawler never
  got past it. `NIGHTGATE_CRAWLER_START_HEIGHT` has a minimum of 2.
- `submitContractCall`, `submitContractCallBatch` and `buildSponsorable`
  answer 400 for a circuit the contract does not have, for a wrong number of
  arguments and for a `$bytes` or `$uint` tag that contradicts the parameter
  type. A `Vector` argument is checked by length and entry type, a `Field`
  takes a number or a decimal string.
- `anchorDocument.contentType` (100 characters), `anchorDocument.storageRef`
  and `attestAgentOutput.storageRef` (500) and `unit` of the predicate
  actions (50) carry the length of their column. A longer value answers 400.
  Before, PostgreSQL answered 500 and SQLite stored it.
- The verify functions and `claimDisclosure` answer 502 `BAD_GATEWAY` with
  `Retry-After` and the indexer's reason when the indexer cannot serve the
  contract state, and 409 `CONFLICT` for a state last written under ledger 8.
  Both answered 500 before.
- `mintFactoryToken` answers 403 for a grant the platform pool pays for, and
  such a grant can no longer list the action. A sponsor wallet pays the fee
  and never issues a token: build the mint with `@odatano/nightgate-tx` and
  hand it to `sponsorUnboundTransaction`, then the caller's own key is the
  issuer. The call answered 404 before.
- A wallet listed in `NIGHTGATE_FEE_SPONSOR_SESSION` only pays fees. As
  `sessionId` it answers 403 for every action that signs, moves coins or
  registers, for its owner too: the contract, document, proof, disclosure
  and token actions, `sendNight`, `estimateSendNightFee`,
  `registerForDustGeneration` and `deregisterFromDustGeneration`. A grant
  bound to it can list only the sponsor and offer board actions. A sponsor
  gets its dust by delegation: another wallet registers with the sponsor's
  dust address as `dustReceiverAddress`.
- `retireSwapOffer` stops a take that was accepted and is not sent yet. The
  `sponsorSwap` job checks its offer when it starts and again right before
  the send, and fails without sending when the offer is retired or expired.
  Before, the swap went through. A swap that was already sent still lands.
- A send with an unknown outcome keeps its coins and its dust reserved. They
  are freed at once only when the transaction is surely in no block: nothing
  was sent, or the node refused it. Otherwise the wallet's sync settles them,
  or they are freed once the chain is past the transaction's expiry and the
  indexer does not have it. Before, every failed send freed them, and the
  next call could offer coins a landed transaction had spent.
- `sendNight`, `registerForDustGeneration` and `deregisterFromDustGeneration`
  wait for the strict sync check, like every contract call. A wallet behind
  the tip answers `WALLET_NOT_SYNCED` instead of building a transaction the
  node refuses.
- In production a server with `auth.kind` `dummy` or `mocked` does not start
  unless `NIGHTGATE_ALLOW_UNAUTHENTICATED=true`. Before, it logged the
  refusal and went on serving every request as a privileged user.
- `NIGHTGATE_TRUST_PROXY` (default `0`) names the number of reverse proxies in
  front of the server. With it the rate limits per address and the login
  throttle see the caller's address instead of the proxy's.
- The main service takes request bodies up to 2 MB. The limit was 100 KB, so
  the documented 1 MiB of disclosure content could not be sent.
- A request body that is not JSON answers 400 `The request body is not valid
  JSON`. The former message and the log line quoted part of the body.
- Two more parked job codes: `RESULT_PERSIST_FAILED` and `LEASE_EXPIRED`.
- One grant holds at most 32 of the 256 entries of `LearnedTokenTypes`.
- `docker/watchdog.sh` gives a server that still answers 90 seconds
  (`NIGHTGATE_WATCHDOG_STOP_WAIT`) to save its wallet states before a
  restart, and 5 only when it does not answer. Its crawler cycle needs
  `NIGHTGATE_HTTP_ROLES=admin`, and the log names a refusal.
- The release workflow moves the image tag `latest` only for a version
  without a suffix.

### Fixes

Jobs:

- A second run of `nightgate-schema-delta` on a migrated SQLite database
  cleared indexed data: `UnshieldedUtxos`, `NightBalances` and the addresses
  and amounts on transactions. The cleanup runs only where it finds rows in
  the old format.
- A claim's expiry is fixed when the action is called. A proof workflow that
  ran a second time took a later default and built other steps.
- A job whose transaction was sent keeps that fact: a result that cannot be
  stored, a process that stops reporting and a restart park it for
  reconciliation instead of failing it or leaving it running. A job that more
  than three restarts interrupted fails with `LEASE_EXPIRED`.
- At start, a workflow with a finished step is parked instead of failed.
- A sponsored transaction that landed and whose bookkeeping then failed is
  settled from the chain. It was marked failed and built again before.
- A reconciled deploy names its contract address, and `feeSponsor` appears
  only where a sponsor paid.
- A timeout before a send was announced no longer counts as "may have been
  sent". After a send, the private state and the signing key of a deploy stay
  reachable until the worker answered.

Wallets and grants:

- `connectWalletForSigning` on a session that was just closed answers 404.
- `estimateSendNightFee` uses the given token type and its amount limit, and
  waits for a submit of the same wallet instead of reserving its coins.
- One save that hangs no longer stops the periodic saves of every wallet.
- A partial save drops snapshot parts stored for another SDK version, network
  or seed. A snapshot under an unknown SDK version is never restored.
- A grant gets its job unit back for a 503 that says "retry later", and pays
  none for a call the starting server refuses. A repeated request under a
  used idempotency key gets its value budget back.
- A grant with a circuit list can use `postSwapOffer`, `retireSwapOffer`,
  `grantDisclosureToHolders` and `revokeHolderDisclosure`. They answered 403.
- `createAgentGrants`, `updateAgentGrant` and `rotateAgentGrantToken` work
  while the server starts.
- Contract addresses in `NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS` and in the
  policy file match with `0x` and in either letter case, as does
  `NIGHTGATE_TOKEN_FACTORY_CONTRACT`.
- The sponsor's coin check also runs on an offer that holds only transient
  coins.
- `sponsorUnboundTransaction`, `sponsorSwap` and `sponsorTransfer` price the
  fee again when the wait for a free dust backing took longer than a block.
- A stop saves every wallet inside the time the server gives it. The wait
  for running submits and the final saves share one deadline, a wallet whose
  submit still runs is saved without waiting for it, and a dust check that
  cannot finish in time leaves the last confirmed dust save in place.

Offer board:

- A swap that lands marks its offer `filled` with the transaction hash, also
  when the offer was retired or expired after the swap was sent.
- `listSwapOffers` with `tag` lets the database narrow the rows.

Proofs and disclosure:

- A registry address that holds another contract, or one the indexer cannot
  serve, no longer fails every `claimDisclosure` for that payload.
- `reindexDisclosures` on a contract that is no vault answers zero counts.
- A batch comparison claim that names the batch attester as `attesterIdB`
  equals one that leaves it out, and its row stores that attester.
- `prepareMembershipSet` treats an explicit `null` as a value left out.
- In `submitContractCallBatch`, `merkleProof.fieldValue` is bounded to
  `Uint<64>`, and the hashes of a proof bundle take `0x` and either letter
  case. `registerGranteeIdentity` takes a key or an id the same way.

Crawler and start:

- A database error while a block is stored is retried. It halted the crawler
  at that block before.
- A block batch the node refuses as too large is fetched in halves. Before,
  every call in it ran into its timeout and the same batch was asked again.
- The decode pass and the indexer supplement write nothing for rows a
  rollback removed. The supplement stores indexer data only for a block
  whose hash matches the indexed one. At a block that differs it stops,
  warns once an hour and goes on as soon as both agree.
- A failed extrinsic gets no contract action row.
- A transaction whose decode got no answer from the worker is tried again,
  up to three times, instead of being stored as failed at once.
- The identifier backfill pages by key and skips no row. The start-up writes
  run only once the process holds the instance lease.
- When the crawler could not start at boot because the node did not answer,
  a successful `resumeCrawler` ends the offline state. `pauseCrawler`
  answers 409 while a start is running.
- A disconnected node provider stays disconnected, and a node that never
  answers the opening handshake fails the connect.
- `getJobStats.oldestQueuedSeconds` counts jobs older than the window.

`@odatano/nightgate-tx` 0.24.2:

- `verifyReceipt` is exported from `./client`, as its types said.
- A write that got no answer is sent once more under the same key, so a job
  the server did start is not started twice. When the repeat gets no answer
  either, the error carries `idempotencyKey`, the key the client made for the
  call. `isRetryable` is false for such an error: repeat the call with the
  key.
- `serializeWalletState()` leaves out a shared `shieldedWallet`, so its
  output can go back into `createTxBuilder`.
- `createTxBuilder` that fails leaves no wallet syncing: everything that can
  fail is checked before the wallet starts, and a start that fails stops it.
- `probeLanded` throws for an indexer that answers 400, 401, 403, 404 or
  410. A state read of a swap or unshielded wallet leaves no timer behind.
- `connectContract` throws at once when nothing can prove. `proving: 'auto'`
  goes on to the proof server when the wallet refuses to prove.

No schema change. Docs: `docs/actions.md`, `docs/txbuilder.md`,
`docs/browser.md`, `docs/docker.md`, `docs/operations.md`,
`docs/quickstart.md`, `docs/reference.md`.

## 0.46.2 - 2026-11-20

### Fixes

- `connectWallet` takes `viewingKey` exactly as sent again. 0.46.1 lowercased
  it before deriving the wallet's account from it, so a wallet first connected
  with uppercase hex got a new, empty account on its next `connectWallet`,
  while its private state, contract signing keys and sync state stayed under
  the old one. Sessions that were already open were not affected. A viewing
  key with `0x` answers 400, as before 0.46.1.
- A wallet connected under 0.46.1 with an uppercase key reaches what it
  stored there by connecting with the lowercase key.

No schema change. `@odatano/nightgate-tx` unchanged. Docs: `docs/actions.md`.

## 0.46.1 - 2026-11-20

### Features

- Every hex parameter of an action or function takes its value with or
  without `0x`, in either letter case, also inside a list or a structure:
  the 64-character values such as `payloadHash`, `attesterId`, `fieldKey`,
  salts, digests and token types, and `contractAddress`, `registryAddress`,
  `viewingKey` and `seedHex` (`viewingKey` no longer since 0.46.2). The server works with lowercase hex without
  `0x`, so rows and answers keep one spelling. A 64-character value with
  `0x` answered 400 before.

### Changes

- `contractAddress` and `registryAddress` are checked before the handler: a
  value that is not hex answers 400 `ASSERT_FORMAT` with `must be hex`.
  `viewingKey` and `seedHex` answer `ASSERT_FORMAT` with `must be 64 hex
  characters` and `must be 128 hex characters`.
- `$metadata` carries the pattern of these parameters as
  `Validation.Pattern`.

### Fixes

- `getGrantUsage.dustPaid` finds the transaction of a job by its identifier,
  its extrinsic hash or its ledger hash and counts each transaction once. It
  compared the job's hash with the extrinsic hash only, so a job that holds
  an identifier or the ledger hash added nothing.

No schema change, no circuit change. `@odatano/nightgate-tx` unchanged. Docs:
`docs/actions.md`.

## 0.46.0 - 2026-11-20

### Breaking

- Block hashes, state roots, validators and extrinsic hashes carry no `0x`
  prefix any more: `Blocks.hash`, `Blocks.stateRoot`, `Blocks.author`,
  `Transactions.hash`, `SyncState.lastIndexedHash`,
  `SyncState.lastFinalizedHash`, `ReorgLog.oldTipHash` and
  `ReorgLog.newTipHash`. They are lowercase hex without the prefix, like every
  other hex value and like the Midnight indexer writes them. The same holds
  for `blockHash` of `ContractStates/stateAt` and for `hash` and `blockHash`
  of `Transactions/byIdentifier`. A client that compares one of these with a
  `0x` string of its own drops the prefix.
- The first start on an existing database removes the prefix from the stored
  rows before the server listens, in one transaction: it drops the indexes
  the rewrite would change entry by entry, updates the rows and builds the
  same indexes again. On PostgreSQL these are all indexes and constraints of
  `midnight_blocks` and `midnight_transactions`, and both tables are locked
  for that time. On SQLite it is the index on `Transactions.hash`. A start
  that fails or is stopped leaves the database as it was. An older version
  cannot index on the rewritten database, so take a backup before the
  upgrade.
- A value that is not hex answers 400 instead of an empty list: `ASSERT_FORMAT`
  on the parameters of `Transactions/byHash`, `byIdentifier`,
  `ledgerTransaction`, `ContractActions/byAddress`, `history` and
  `ContractStates/stateAt`, and `<field> must be hex` on a `$filter` or a key
  that compares a hex field.

### Features

- A read finds a hex value in either spelling, with or without `0x` and in
  either letter case. This holds for `$filter`, also inside `$expand`, behind
  an association and in `any()`, for keys such as `ContractStates('0x…')` and
  for the read functions named above, on the main, the indexer and the admin
  service.
- `Transactions/byHash` and `Transactions/ledgerTransaction` find a
  transaction by its extrinsic hash or by its ledger hash, the hash the
  Midnight indexer shows.

### Changes

- `$metadata` carries the pattern of every hex property as
  `Validation.Pattern`.

No schema change, no circuit change. Docs: `docs/actions.md`,
`docs/operations.md`.

## 0.45.1 - 2026-11-18

### Changes

- Midnight packages raised to the tooling patch of 2026-11-17, all pinned
  exactly: midnight-js 5.0.1, compact-js 3.0.2, `@midnightntwrk/ledger-v9`
  1.0.2, `@midnightntwrk/zkir-v3` 3.2.1 and the wallet SDK packages facade
  5.0.1, dust wallet 5.1.0, shielded wallet, unshielded wallet, capabilities
  and address format 4.0.1, prover client and node client 2.0.1.
  `@midnightntwrk/onchain-runtime-v4` resolves to 4.0.2. The tree holds one
  copy of each wasm package, without `overrides`.
- Wallet states saved under wallet SDK 5.0.0 or 4.1.0 restore under 5.0.1, so
  no wallet syncs from the start after the upgrade.
- The ledger assigns the calls of a batch to the guaranteed and the fallible
  section differently, so stages in logs and in a `BatchCausalityViolation`
  can differ from 0.45.0. On a vault with 257 records a batch of `attest`,
  `anchorContentRoot` and `grantDisclosure` had its second call in the
  fallible section and failed the causality check. All three are guaranteed
  now.
- `docker/docker-compose.yml` runs proof server 9.0.2, node 2.1.101 and
  indexer 4.4.101. Indexer 4.4.101 does not read a chain of node 2.1.0-rc.4,
  so both move together.
- `@odatano/nightgate-tx` 0.24.1 carries the same pins.

### Fixes

- A contract loads again after a map write left its state in a trie shape
  that the earlier ledger refused. Before, `verifyAttestationState`,
  `verifyPredicateState`, `verifyDisclosureState` and every call build on such
  a contract failed with `Unable to deserialize ContractState`.
- A contract call whose fee one DUST spend pays no longer fails the time to
  dismiss (`1010/231`). The ledger sizes the guaranteed section of a call for
  a fee intent with one DUST spend, the shape of a sponsored call.
- A contract call that spends a shielded coin the contract holds and writes
  the change back is no longer refused with `1010/104`.
- Proof server mode: the wallet SDK keeps at most 10 requests waiting at the
  proof server and repeats a request the server answered with 429, 502, 503 or
  504, for up to 5 minutes.
- With several wallet workers (`NIGHTGATE_WALLET_WORKERS` above 1 or
  `NIGHTGATE_SPONSOR_WORKERS=dedicated`) a stop stores the final state of
  every wallet. Before, the worker that finished first released the save
  material of all wallets: the final saves of the others were dropped
  (`DROPPED save for ...: no session in registry`), each of those workers
  waited 30 s for the confirmation, and the next start restored a state up to
  one save interval old.

No schema change, no circuit change. The contract packages stay on Compact
0.36.0: no recompile, no redeploy. Docs: `docs/operations.md`.

## 0.45.0 - 2026-11-17

### Breaking

- The CAP plugin mode is removed. `cds-plugin.js` and the exports
  `./cds-plugin` and `./cds-plugin.js` are gone, so installing
  `@odatano/nightgate` into a CAP application no longer adds the services.
  Run the container image or a clone of the repository, see
  `docs/self-hosted.md`.
- The npm package keeps `/browser`, `/txbuilder`, `/client`, `/sdk`, the bins
  and `db/*.cds`. The script `build:plugin` is now `build`.

### Features

- Browser export: `connectContract({ connector, contract, contractClass,
  manifestUrl, contractAddress })` connects one contract through a DApp
  connector wallet and returns `call(call)`, `batch(calls, opts?)` and
  `deploy(input?)`. The wallet balances, pays and submits. It works for every
  contract in the server's `/contract-manifest`.
- A call is `{ circuitId, args?, witnesses?, before? }`, the shape the
  `prepare*` helpers return.
- `batch()` runs up to 8 calls in one transaction, in array order. A batch the
  ledger would refuse fails before proving with `code:
  'BatchCausalityViolation'` or `code: 'BatchGasBudgetExceeded'`.
  `independentCalls` and `orderedPrefix` work as in `buildSponsorable`.
- Browser export, from `@odatano/contract-kit` 0.2.2:
  `prepareVaultBatch(calls, { attestationSecret })` returns the calls and the
  one witnesses object of a vault batch, `computeAttesterId(attestationSecret)`
  the attester id of an attestation secret.
- `proofServerUrl` on `connectContract` and
  `createNightgateConnectorProviders` names a proof server other than the one
  the wallet reports.
- `@odatano/nightgate-tx` 0.24.0: the same under
  `@odatano/nightgate-tx/calls`.

### Changes

- The server, the builder and the browser export run the same batch code:
  call order, causality check and gas check.

No schema change, no circuit change. Docs: `docs/browser.md`.

## 0.44.0 - 2026-11-16

### Features

- `verifyDisclosureState(contractAddress, attesterId, payloadHash, grantee,
  minLevel?, compiledArtifactRef?, network?)` returns `{ verified, granted,
  level }`: the disclosure level an attester granted a grantee on a payload
  hash, read from the contract on chain. `verified` is true when a grant
  exists and its level is at least `minLevel`, default 0. A revoked grant and
  a retracted attestation leave no grant. The function needs no
  `DisclosureGrants` row, no session and no crawler.
- It is also served without credentials under `/odata/v4/midnight-verify`
  when `NIGHTGATE_PUBLIC_VERIFY=true`, and an agent token may call it without
  listing it in the grant.
- `@odatano/nightgate-tx` 0.23.0: `ng.verifyDisclosure(params)`.

### Changes

- State verification decodes a contract's state once per change.
  `verifyAttestationState`, `verifyPredicateState`, `verifyDisclosureState`
  and the other state readers still ask the indexer on every call, and reuse
  the decoded state while it returns the same bytes. Calls for one contract
  that overlap share one indexer request. On a vault with 1000 records a
  repeated check takes under a millisecond instead of about 0.6 s.
  `NIGHTGATE_STATE_DECODE_CACHE_MB` (64) bounds the kept states by the size of
  their serialized form, `0` decodes on every read.
- New rate class `verify`: the three functions count 600 calls per minute per
  caller on the service that needs credentials (`NIGHTGATE_VERIFY_RATE_LIMIT`,
  or `rateLimits.verify` in the policy file). The first two had no limit
  there. `getGrantUsage.limits.classes` lists the class. The public service
  keeps `public-verify`.
- A contract that is not a vault answers `verified: false` in all three
  functions. Before, `verifyAttestationState` and `verifyPredicateState`
  answered 500.

### Fixes

- Browser export: a contract call through the DApp connector failed with
  `provider-cannot-declare-era`. `FetchZkConfigProvider` is now the provider
  of `@midnight-ntwrk/midnight-js-fetch-zk-config-provider`. It names the
  runtime version of the artifacts and checks every key and zkir against the
  compiler manifest at `/zk-config/<contract>/compiler/contract-manifest.json`.
  A host that passes `/zk-config` through must pass that file too.
- `proving: 'wallet'` proves through `dappConnectorProofProvider` of
  `@midnight-ntwrk/midnight-js-dapp-connector-proof-provider`, which resolves
  the key locations a wallet asks for. `keyMaterialProvider()` resolves them
  too.
- `createNightgateConnectorProviders({ expectedManifestHash })` pins the
  manifest by its SHA-256. `FetchZkConfigProvider` needs an absolute base URL
  and takes the integrity options of midnight-js as a third parameter.

No schema change, no circuit change.

## 0.43.1 - 2026-11-11

### Changes

- `getJobStatus` needs only `jobId`. A caller reads the jobs it started, an
  agent token the jobs of its own grant; any other job is 404. `sessionId`
  stays as an optional parameter and must then be the session the job runs
  under, as before.
- A 409 `IDEMPOTENCY_KEY_CONFLICT` names the job that holds the key: the
  error body carries `@nightgate.job` with `{ jobId, status, chainStatus }`.
  Only the caller that started that job sees it, a token only for a job of
  its own grant. A client that rebuilt a transaction under the same key can
  read that job instead of sending a second one.
- `@odatano/nightgate-tx` 0.22.1: `sync()` of `createUnshieldedWallet` and
  `createSwapWallet` and `waitForSync()` of the builder resolve once the
  wallet caught up and reads the chain at ledger 9. Before, they resolved a
  moment earlier, and a transfer built in that moment failed with `expected
  header tag 'midnight:transaction[v12]...'`. With coins from before the
  change to ledger 9 that moment lasted long enough to fail the first build
  after `sync()`. `buildTransfer` of the unshielded wallet refuses with a
  clear message while the wallet is not there yet.
- `@odatano/nightgate-tx` 0.22.1: a wallet does not start against an indexer
  that does not answer. `createUnshieldedWallet`, `createSwapWallet` and a
  `createTxBuilder` that syncs wallets ask the indexer for its newest block
  first and fail with the reason it gave, for example `no indexer answers at
  indexer.preprod.midnight.network (HTTP 410: ... was decommissioned on
  2026-10-09 ...)`. Before, `sync()` waited there without an error.

## 0.43.0 - 2026-11-11

### Changes

- `sponsorTransfer` takes a plain unshielded transfer, NIGHT included. The
  caller builds and signs the payment from its own coins, the sponsor adds the
  fee. Needs `NIGHTGATE_SPONSOR_ALLOW_TRANSFERS` and
  `NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS`; a token needs `sponsorTransfer`
  in `allowedActions` and `allowUnshieldedOffers` on its grant. The type is
  NIGHT or one in `allowedUnshieldedTokenTypes`. A grant that holds both rights
  can send these types to any address.
- An unshielded transfer shows its terms, so the server reads type, amount and
  recipient from the transaction and refuses a `tokenType` or `amount` that
  differs. The job result carries `transfer.to`, the receipt `declared: false`.
  `amount` counts against the grant's `maxValuePerDay`.
- `@odatano/nightgate-tx` 0.22.0: `createUnshieldedWallet` syncs the seed's
  unshielded coins and builds the transfer with `buildTransfer({ amount, to })`.
  `readUnshieldedTransfer(tx)` reads its terms by the server's rule. See
  `docs/txbuilder.md`.
- The sponsor asks the ledger for the cost of the finished transaction before
  it sends it. A transaction the node would refuse for its cost fails with
  `SPONSOR_REFUSED` and the ledger's reason: over the time to dismiss for its
  size, or over a block limit. `sponsorUnboundTransaction`, `sponsorSwap` and
  `sponsorTransfer` check before the dust spend is proven. Before, the job
  failed with the node's `1010/231`.
- `@odatano/nightgate-tx` 0.22.0: `gasHeadroom` is an upper bound. The builder
  reads the chain's limits on the time to dismiss and lowers the factor to what
  fits once a sponsor added its dust spend. `onProgress` reports the applied
  factor as `factor` and the asked one as `requested`. Before, a heavy call
  with headroom was proven and then refused by the node with `1010/231`.

## 0.42.3 - 2026-11-09

### Fixes

- Wallet snapshots saved under wallet SDK 4.1.0 restore under wallet SDK 5.0.0.
  Before, every wallet synced from the start once after the upgrade. The
  restore logs one line, and the next save stores the snapshot under 5.0.0.
  Any other SDK version still starts a cold sync.

## 0.42.2 - 2026-11-09

### Fixes

- `sponsorUnboundTransaction`, `sponsorSwap`, `sponsorTransfer`: after the rebuilds
  of a known dust race (`1010/170`, `1010/171`, `1010/196`) the next sponsor in the
  pool takes over. The sponsor is not paused. Before, the job failed on the first
  sponsor. A generic pool rejection still fails the job after one rebuild.
- `TransactionFees.estimatedFees` is filled from the indexer. Before, it stayed 0.
  Rows already past `lastSupplementedHeight` keep 0 until that cursor is moved back.

## 0.42.1 - 2026-11-09

### Changes

- `@odatano/nightgate-tx` 0.21.1 builds calls on contracts deployed before
  ledger 9. Such a contract keeps its ledger 8 verifier keys, so the builder
  takes the package version compiled for ledger 8, npm tag `ledger8`, or an own
  ledger 8 build through `contractClass` and `zkConfigDir`. The result is a
  ledger 9 transaction, and a sponsor handles it like any other. One call per
  transaction; a batch and `buildDeploySponsorable` are refused. See
  `docs/txbuilder.md`.
- `getJobStatus` takes `untilChain`. With `waitMs` it keeps holding a
  `succeeded` job while `chainStatus` is `pending`.
- SDK client: `ng.waitForReceipt({ jobId, sessionId })` waits for the receipt of
  a sponsored transfer or swap. It throws when the job fails or can have none.
  On a server without `untilChain` it polls.

### Fixes

- `ContractStates/stateAt` returns `ledgerParameters` for the requested height,
  without a height for the chain's tip. Before, they came from the block of the
  contract's newest action, so a contract idle since before a fork got the
  parameters of the old ledger and a builder failed with
  `PublicStatesEraMismatchError`.
- The builder's chain reads over `{ api }` read the era of a deploy, a contract
  state and the ledger parameters from their bytes. A deploy from before ledger
  9 failed with `MIDNIGHT_JS_PR_INVALID_TRANSACTION_HANDLE`.
- The server's own contract actions refuse a contract deployed before ledger 9
  with a message that names the builder and `sponsorUnboundTransaction`. Before,
  they reported a mismatch of verifier keys.

## 0.42.0 - 2026-11-08

### Breaking

- Runs on ledger 9 networks only. Server, sponsor and `@odatano/nightgate-tx`
  build, sign, prove and submit ledger 9 transactions. Node and indexer must run
  ledger 9. A network before its fork stays on 0.41.x.
- Package set: midnight-js 5.0.0, wallet SDK 5.0.0, compact-js 3.0.0,
  compact-runtime 0.21.0, `@midnightntwrk/ledger-v9` 1.0.0. Ledger 8 and zkir
  come from `@midnightntwrk/ledger-v8` and `@midnightntwrk/zkir-v2`. A consumer
  needs no `overrides`.
- Contract packages are compiled with compactc 0.36. Their verifier keys are
  new, so contracts are deployed again and documents anchored again.
- Saved wallet states from wallet SDK 4 are not restored. Each wallet syncs
  from the start once. Presync the sponsor wallets before the upgrade, see
  `docs/operations.md`.
- Contract signing keys are stored as `{ tag, value }`. A stored key in the
  older hex form is read as a Schnorr key.
- The browser `InMemoryPrivateStateProvider` reaches private state through
  `forContract(address)`, which has `set`, `get`, `remove`, `clear`,
  `exportPrivateStates` and `importPrivateStates`. These methods and
  `setContractAddress` are removed from the provider itself.
- The `/api/v1/...` service paths are removed. The services answer on
  `/odata/v4/midnight...` only, and `getMetrics()` drops
  `legacy_path_requests_total`.
- A job or result recorded with the CommonJS artifact digest without the
  module-format section is refused. It is issued again.
- The default network is `mainnet`, for the server, the image, the compose
  file, the proof server and `networkId` of the transaction builder. Submission
  on mainnet stays off until `allowMainnetSubmission` is `true`.
- The transaction builder keeps the wallet's proving material under
  `<proverMaterialDir>/ledger-v9/<version>`. The wallet SDK downloads each file from its
  host and checks it against the ledger release. `createProverMaterialProvider`
  takes `dir`, `baseUrl` and `onProgress`; `createSwapWallet` drops `fetchFn`.

### Changes

- The crawler decodes the transactions of a block with the ledger of its
  runtime: ledger 8 below runtime version 2000000, ledger 9 from it.
- Unbound sponsoring prices the fee with the ledger parameters of the tip block
  and a margin of 5 blocks, also for a spend from one dust note.
- A failed job releases its idempotency key, so a retry with the same key
  starts a new job. A job that may be on chain and a workflow step keep their
  key.
- A failed build of a transfer, a dust registration or a deregistration
  releases the coins the wallet booked for it.
- `/zk-config/<contract>/compiler/contract-manifest.json` serves the prover
  manifest of a registered contract that has one.
- `ContractStates/stateAt` asks the indexer at the block of the contract's
  newest action, and indexer errors keep their cause in production.
- `sponsorFinalizedTransaction` refuses an unbound transaction.
  `sponsorUnboundTransaction` keeps the binding of the bytes it is given.
- `getRuntimeInfo().node` reports the node the crawler reads: node version,
  runtime `specVersion` and `transactionVersion`, ledger version, peers and
  `isSyncing`. A call that fails leaves its field null and names itself in
  `errors`. It is null while no crawler runs.

### Fixes

- `ZswapLedgerEvents.raw` and `DustLedgerEvents.raw` are written as binary on
  PostgreSQL. Rows written before keep their text form.
- The chain-outcome confirmer waits before it asks again about a job without
  an outcome: 5 s, doubling up to `NIGHTGATE_CHAIN_CONFIRM_BACKOFF_MAX_MS`
  (30 min). All its lookups share `NIGHTGATE_CHAIN_CONFIRM_LOOKUPS_PER_MINUTE`
  (120). A `succeeded` job whose transaction the indexer does not know past its
  ttl gets `chainStatus: dropped`, and so does a workflow parent with a dropped
  child.
- `reindexFromHeight` removes 2000 blocks per committed transaction and
  answers `status: running` after `NIGHTGATE_REINDEX_REPLY_WAIT_MS` (20 s)
  while the rest finishes in the background. `pauseCrawler`, `resumeCrawler`
  and a second reindex answer 409 meanwhile. `SyncState.reindexTargetHeight`,
  a new nullable column, keeps the target. A failed slice sets `syncStatus` to
  `error`. A restart or `resumeCrawler` finishes the rollback before the crawler
  indexes again.
- `Transactions/ledgerTransaction(hash)` returns the ledger transaction of an
  indexed transaction as base64. `createTxBuilder({ api })` reads the deploy with it.
- `apiPublicDataProvider` takes `{ client, mjTypes, protocolVersion }` and answers
  with the SDK's sealed records. `@odatano/contract-kit` 0.2.1 has `forContract`.
- Wasm proving reads the zkir v3 of compiled contracts through
  `@midnightntwrk/zkir-v3` 3.2.0, a new dependency. The ledger's standard circuits
  stay on zkir v2.
- A sponsor taken out of `NIGHTGATE_FEE_SPONSOR_SESSION` keeps its keys for one
  session lifetime, not until the next cleanup. The cleanup logs a warning for
  each signing key it removes.
- A sponsor without dust for the fee fails over to the next pool member at once
  instead of holding the job for `NIGHTGATE_BACKING_WAIT_MS`. A sponsor whose
  backings stay busy past that wait fails over too.
- A prover key download on the server and in the txbuilder gets up to three
  more tries after a lost connection, a torn body, HTTP 429 or a 5xx. The last
  error names its cause.
- `createTxBuilder`: a wallet that `walletSync` leaves out starts on ledger 9.
  A synced wallet starts on the version of the chain's first block and reads the
  history from there.
- SDK client: a finished job returns its `sessionId`, and `receipt` when there is
  one. A pool job's receipt can be read with `getJobStatus` from those.
- SDK client: every job call except `buildSponsorable` sends an
  `idempotencyKey` of its own unless the caller gives one. A request lost on a
  closed keep-alive connection goes out once more without a second job.
- A failed node readiness check of the wallet SDK no longer logs an
  `RPC-CORE: chain()` error line per retry. The worker logs one `indexer check`
  line when the wallet's comparison of indexer and node changes its result.
- A failed confirmer lookup pauses a job at most 60 s, so confirmations follow
  soon after an indexer outage.
- `getWalletSyncProgress` reports `phase: idle` once no job waits for the
  wallet.
- An unloaded wallet drops its unshielded signing key. A signature asked for
  after that fails instead of using the key.
- `@odatano/nightgate-tx` 0.21.0. `createTxBuilder({ api })` needs a server
  whose crawler runs and says so when the server has no indexed block. The
  wasm prover reads the ledger 9 key material of the standard circuits; it read
  the ledger 8 files before. The prover material cache keeps a download in
  progress of another builder.

## 0.41.0 - 2026-11-06

### Fixes

- `Blocks.author` holds the validator that produced the block: its AURA
  public key as `0x` hex. Before, it held the engine id and the slot bytes,
  a value that differs for every block. The validator is the authority of the
  block's slot, taken from the authority list in the parent block's state.
  The crawler stores it only when the header seal verifies against that key.
  A block without an AURA slot, or with a seal that does not match, has
  `author` null.

### Changes

- `Blocks.slot`: the AURA slot of the block.
- The crawler reads the authority list from the node once per run. After
  that it follows the list changes that block headers announce.
- Blocks indexed by an earlier version are rewritten in the background while
  the crawler runs. Each header is read again, a few hundred blocks per
  second. `SyncState.authorBackfillHeight` is the height up to which blocks
  carry the validator. `SyncState.authorsBackfilledAt` is set once all do.
- Schema delta: three nullable columns, `Blocks.slot`,
  `SyncState.authorBackfillHeight` and `SyncState.authorsBackfilledAt`.
- New dependency `@polkadot/wasm-crypto`, which checks the seal.
- `@odatano/nightgate-tx` unchanged.

## 0.40.3 - 2026-11-01

### Fixes

- `@odatano/nightgate-tx` 0.20.2. A batch with several calls of the same
  circuit applies them in array order. Before, they ran in the order the
  merged transaction listed them. A call budgeted against an earlier state
  could then run out of gas, and the node refused the batch with `1010/104`.
- Before proving, a batch runs on a local ledger with the contract's current
  state and the chain's ledger parameters, in the default segment mode. A call that runs out of gas stops the build with
  `BatchGasBudgetExceeded`. Nothing is proven or sent. The code is the same in
  the builder and in server jobs, and `classifyNodeReject` returns
  `sequencing` for it.

### Changes

- Unbound sponsoring pays a fee that no single dust note covers from several
  notes together. It takes up to `NIGHTGATE_SPONSOR_MAX_DUST_NOTES` free
  backings, default 4, largest first. The fee is priced with all their spends.
  A fee that one note covers still uses one backing. While such a note is
  busy, the request waits for it.

## 0.40.2 - 2026-10-31

### Changes

- Tooling and docs; no API change, `@odatano/nightgate-tx` unchanged.
- Docs, `.env.example`, compose comments and the startup message for a
  missing node or indexer name no hosting provider. Examples use your own
  node and indexer, which need no token; hosted ones take the access token in
  the URL.
- vitest runs at most 6 test files in parallel, fewer on machines with fewer cores.
- `check:release` records the source tree it passed. `npm publish` skips a
  second run when the tree is unchanged since then.
- CI test workflow runs on branch pushes; a tag runs the release workflow only.

## 0.40.1 - 2026-10-31

### Changes

- `@odatano/nightgate-tx` 0.20.1: `builder.revert(tx)` releases the coins a
  built transaction reserved, for example the NIGHT of a pay-in the sponsor
  refused. Before, only closing the builder released them, and the next
  builder synced again. It reverts in all sub-wallets, a shared shielded
  wallet included, and drops the transaction from the wallet's pending list.
  Takes an offer file, base64 or bytes. `docs/txbuilder.md`: the return value.
- `buildSponsorable({ bind: false })`: a call that needs a balancing
  transaction now releases the coins balancing reserved before it throws.

## 0.40.0 - 2026-10-30

### Changes

- `@odatano/nightgate-tx` 0.20.0: a wallet syncs through the ODATANO
  gateway. `createTxBuilder({ api })` and `createSwapWallet({ api })` with
  `connect()` options that hold a gateway key (`token: 'oda_…'`) take the
  gateway's indexer lane (`/indexer/api/v4/graphql` and its `/ws`, the key in
  the query string) when no `indexerHttpUrl` and `indexerWsUrl` are given, so
  a sponsored swap, transfer or coin call needs no indexer of its own.
  `gatewayIndexerUrls(options)` exported for callers that build the URLs
  themselves. An `api` connection without a gateway key still needs the
  indexer URLs for a sync. `docs/txbuilder.md`: the option rows.
- No built-in node or indexer for preprod and mainnet. Midnight retired its
  hosted endpoints there (preprod 2026-10-09, mainnet 2026-09-30; the indexer
  hosts answer HTTP 410), so `network: "preprod"` alone used to start and fail
  at the first indexer call. Startup now refuses with a message that names
  `NIGHTGATE_NODE_URL` and `NIGHTGATE_INDEXER_HTTP_URL` and both ways to fill
  them: an own node and indexer, or hosted ones with the access token in the URL.
  Preview keeps its public defaults. `DEFAULT_NODE_URL` is gone from the
  package exports; `DEFAULT_NODE_URLS` and `DEFAULT_INDEXER_URLS` list the
  networks that have one.
- `deriveIndexerWsUrl` keeps a query string: `…/api/v0?project_id=x` becomes
  `…/api/v0/ws?project_id=x`, where it used to append `/ws` after the query.
- `getBoardStatus` answers `version`, the running NIGHTGATE version, so a
  client reads it instead of guessing from docs.
- `@odatano/nightgate-tx`: `resolveBuilderPackage` fails before proving when
  the lineage package's `contract.json` names another `compactRuntime`
  major.minor than the builder runs (`runtimeVersionProblem`), instead of the
  runtime's late `Version mismatch`.
- Docs: `docs/self-hosted.md` (what each part needs, hosted or own node
  and indexer, which to pick); README, quickstart, operations, reference,
  docker, txbuilder and `.env.example` name no retired host any more and
  split hosted from self-hosted use. Reference: an empty
  `NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS` allows every call but names no payee
  for an unshielded offer; a payout from a contract is never sponsored
  (actions.md, reference.md).
- `retireSwapOffer` on an offer that is already closed answers 200 with its
  status (`expired`, `retired`, `filled`) instead of `409 SWAP_OFFER_NOT_OPEN`,
  so a client tells "nothing to retire" from a board it could not reach. An
  open row past its expiry is saved as expired on the way. 404 and 403 stay.
- `@odatano/nightgate-tx` swap wallet: `revert(offer)` releases the coins of a
  half or transfer whose build-time `revert()` is gone with its process, from
  the offer file (the board keeps it past expiry), base64 or bytes; `pending()`
  lists the reserved coins with the SDK's ttl for each. A half that was never
  handed over used to keep its coins reserved in the saved state until a sync
  from genesis.
- The standalone image refuses to start on preprod and mainnet without
  `NIGHTGATE_NODE_URL` and `NIGHTGATE_INDEXER_HTTP_URL` (entrypoint), instead
  of staying offline behind a failing health check. `.env.example` leaves the
  two lines commented, so a copied file gets the startup message rather than a
  placeholder URL. Local defaults (`testnet`, `undeployed`) use `127.0.0.1`.
- The server's `{ package }` registration checks the lineage package's
  `compactRuntime` against the loaded runtime like the builder does
  (`srv/utils/runtime-version.ts`, shared by both), so a package built for
  another runtime is refused at registration, not in the worker.
- `SWAP_OFFER_NOT_OPEN` is gone from the error codes; nothing raises it.
- Breaking: `Transactions/byHash` returns `array of Transactions`. A hash can
  occur in more than one block; the timestamp transaction repeats its hash in
  every block. `Blocks/byHeight`, `Transactions/byHash` and
  `ContractActions/history` are bound to the collection.
- Breaking: every chain list function takes `limit` and `skip` and returns one
  page in a fixed order: `range`, `byHash`, `byType`, `byAddress`, `history`,
  `byOwner`, `unspent`, `getTopHolders`. The default page is 100, 1000 for
  `byOwner` and `unspent`, 10 for `getTopHolders`; `limit` is 1 to 5000.
  `byAddress` reads oldest first, `range` by height, the others newest first.
  A value outside these ranges, or an unknown `txType` or a negative height,
  is a 400. `byAddress`, `byOwner`,
  `unspent` and `byHash` used to return every row. Indexes on hash, address,
  owner and spent state with `createdAt` replace the single-column ones; the
  first boot builds them. actions.md lists every chain read function.
- A sponsored call may pay out what the called contract requires. With
  `allowUnshieldedOffers`, an unshielded output to any address is accepted
  when the call's proven result claims it (`claimedUnshieldedSpends`: same
  token type, same recipient, at most that amount) and the segment balances
  on the ledger. A claim, a refund or a prize from a contract no longer needs
  a self-funded call. The other offer rules stay.
- Rate classes: `grantDisclosureToHolders` and `revokeHolderDisclosure`
  count as `compute`; `verifyDocument` and `verifyPredicateAttestation`
  count as `read`.
- `NIGHTGATE_RECEIPT_SIGNING_KEY` is read from the environment only, like the
  `ENCRYPTION_*` keys, never from `cds.requires.nightgate`.
- `getHealth`: an enabled crawler that stopped or failed makes the server
  `unhealthy`; one without progress for 5 minutes makes it `degraded`.
- Crawler: a transient or transport error schedules a new run instead of
  stopping the crawler. A hard failure stops it with status `error`. The live
  subscription halts after more than 10 consecutive non-transient errors. A
  new head below the tip whose parent matches is checked against the node's
  block hash at that height and handled as a fork when they differ.
- Job finalizers write in the same database transaction that closes the job.
  The offer board update and the disclosure reindex run after the commit.
- `anchorDocument` and the `issue*` actions remove their rows again when the
  job does not start or the request is a repeat of an earlier one.
- A failed child step fails its workflow with `CHILD_FAILED`; the message
  names the step, the steps already on chain and the need for a new
  `idempotencyKey`.
- `exportSigningKeys` reads keys stored under the previous password.
- A sponsored transaction whose fee estimate fails uses a fixed fallback fee
  and logs the failure.
- Indexer GraphQL calls share one client with a per-call timeout and report
  HTTP and GraphQL errors. Block timestamps are read in seconds or
  milliseconds.
- The wallet worker rejects calls when it exits before it is ready, forgets
  progress and dust figures of a closed session, and waits for running calls
  before it shuts down.
- `slotWidth` accepts 16 or 32 at every registration path.
- `deriveIndexerWsUrl` adds `/ws` only when the path does not end in it.
- A grant that mints from a pool wallet skips the session owner check.
- `registerPassport.passportId` is `Hex64`.
- `issueFieldPredicateAttestationBatch` lists every claim field; fields the
  predicate does not use are `null`.
- `rxjs` is a declared dependency.
- `@odatano/nightgate-tx` types: `ZkAssetResult.refreshed` and `verified`,
  `BuiltSwapHalf.tx`, `BuiltTransfer.tx`, `JobStatus.transactionHash`.
- Docs: the job code table lists `CHILD_FAILED`, `getHealth` lists all fields
  and status rules, `getReceiptKey` is documented, `getBoardStatus` lists
  `factoryContract` and `version`, the `issue*` signatures show `validUntil`.
- `verifyDocument` and `verifyPredicateAttestation` report `included: true`
  for a landed transaction. They found the indexed row by the extrinsic hash
  only, while a job records the ledger hash, so `included` stayed false.
- A request with more than one invalid parameter answers 400 with every
  problem in `details`, instead of a 500 without a message. The status comes
  from the parts, as in CAP.
- The wallet worker waits at most 40 s for running submits at shutdown and
  then saves every wallet, instead of waiting until the main thread's 60 s
  limit ended it without a final save.
- `.dockerignore` keeps local notes, agent files and wallet files out of an
  image built from a working tree.
- Schema: the `getBoardStatus` return type gains `version`; the image tag
  moves to 0.40.0.

## 0.39.4 - 2026-10-29

### Changes

- `@odatano/nightgate-tx` 0.19.0: one shielded wallet per seed.
  `createTxBuilder({ shieldedWallet })` takes a started shielded wallet and
  neither starts nor stops it; `createSwapWallet` hands its own out as
  `shieldedWallet`. A process that swaps and calls contracts on one seed runs
  one sync, one saved state and one view of the spent coins, where every
  builder used to sync the chain on its own from genesis and could pick a coin
  a half had spent. The swap wallet picks coins one build at a time, so a
  call's balancing never uses a half's coin plan. `docs/txbuilder.md` shows
  the setup.

## 0.39.3 - 2026-10-29

### Changes

- `@odatano/nightgate-tx` 0.18.0: `createTxBuilder({ walletSync: 'coins' })`
  syncs the shielded and the NIGHT coins and leaves the dust wallet out, which
  no sponsor-paid call needs (the dust history alone takes hours on preprod);
  `waitForSync()` and `serializeWalletState()` cover the same set. `onProgress`
  reports `{ phase: 'sync', wallet, appliedIndex, highestIndex, isConnected }`
  while a wallet syncs. `docs/txbuilder.md` lists which call needs which mode.

### Fixes

- A sponsored call that pays the caller's NIGHT into the contract is accepted.
  The unshielded-offer check summed the offer's inputs against its outputs and
  demanded zero, but a circuit that takes value in (`receiveUnshielded`)
  creates no output: the offer spends the UTXO and returns the change, the
  intake sits in the call. Every real pay-in was refused with `does not net to
  zero`. The check now reads the ledger's balance of the offer's segment
  (`tx.imbalances`), which counts the intake, and requires zero per offered
  type; the offer may not create more than it spends. The job result's
  `unshielded` list gains one entry for what the circuit takes in without an
  output of its own, with `to` the called contract.

## 0.39.2 - 2026-10-29

### Fixes

- A queued job keeps the grant's transfer and unshielded-offer rights. The
  executor re-reads the grant when the job runs, and that reading lacked
  `allowTransfers`, `allowUnshieldedOffers` and `allowedUnshieldedTokenTypes`,
  so the worker refused `sponsorTransfer` and sponsored calls with an unshielded
  offer for every grant holder while the request check and the admin
  `getSponsorPolicy` had allowed them. One mapping of the grant row now serves
  the request check, the job executor and the admin view
  (`grantRowPolicy` in `srv/sessions/agent-grants.ts`).

## 0.39.1 - 2026-10-29

### Fixes

- Shielded addresses decode at their full length. The address format's `parse`
  leaves the length limit to `@scure/base`, whose 2.4.0 applies the 90-character
  bech32 default to `decodeToBytes`; a shielded address has 132 characters.
  `sendNight` to a shielded address, `registerForDustGeneration` with a
  `dustReceiverAddress` and the builder's `buildTransfer` now decode without a
  limit (`srv/utils/midnight-address.ts`), in every `@scure/base` 2.x.
- `@odatano/nightgate-tx` 0.17.1: `buildTransfer({ to })` accepts the address
  `createSwapWallet().address` and `deriveIdentity` encode.

## 0.39.0 - 2026-10-28

### Changes

- `sponsorTransfer(transferTxB64, tokenType, amount, idempotencyKey?)`: the
  sponsor pays the fee of a plain shielded transfer the caller built from its
  own coins. The transfer carries an offer and nothing else, nets to zero and
  spends at most `NIGHTGATE_SPONSOR_SWAP_MAX_INPUTS` coins; recipient and amount
  are commitments, so the declared type and amount are recorded, not verified.
  Off by default: `NIGHTGATE_SPONSOR_ALLOW_TRANSFERS` (policy file
  `allowTransfers`); a token caller needs `sponsorTransfer` in its grant. Job
  kind `sponsorTransfer`, result `transfer: { tokenType, amount }`. A landed
  transfer closes open offers whose half spent one of its coins.
- Unshielded offers in sponsored calls: grant right `allowUnshieldedOffers`
  with `allowedUnshieldedTokenTypes` (floor
  `NIGHTGATE_SPONSOR_ALLOW_UNSHIELDED_OFFERS` and
  `NIGHTGATE_SPONSOR_ALLOWED_UNSHIELDED_TOKEN_TYPES`, both also in the policy
  file). A call may then move the caller's own NIGHT, or a listed type, into
  the contract it calls: the offer sits next to a call of its intent, nets to
  zero per type, sends every output to a sponsorable contract or back to a
  spender, and spends no UTXO of the sponsor. Caller dust actions stay refused.
  Job result and submit intent carry `unshielded: [{ type, amount, to }]`.
- `burnFactoryToken(contractAddress?, name, amount, issuerKey?, sessionId,
  idempotencyKey?, sponsorSessionId?)`: burns an amount of a factory token the
  session holds; `issuerKey` names a token another issuer minted. Grantable,
  circuit `burn`.
- `mintFactoryToken`: `contractAddress` defaults to
  `NIGHTGATE_TOKEN_FACTORY_CONTRACT`; a token caller may leave out `sessionId`
  and mints from the session that pays its sponsored jobs (the grant's pin,
  else the first pool wallet), which is then the issuer. Rate class `sponsor`,
  as documented. A platform-pool grant may allow `mintFactoryToken`.
  `getBoardStatus.factoryContract` names the default factory.
- Receipts: `getJobStatus.receipt` on a landed `sponsorSwap` or
  `sponsorTransfer`: `{ payload, signature, publicKey, algorithm }`, Ed25519
  over canonical JSON of the chain facts and the terms. The key is
  `NIGHTGATE_RECEIPT_SIGNING_KEY`, else derived from the active encryption key;
  `getReceiptKey()` on the indexer service publishes it without credentials.
- Directed offers: `postSwapOffer(…, takerSecretHash)` and
  `sponsorSwap(…, takerSecret)`; board rows carry `directed`. A directed offer
  is sponsored only with the secret its poster handed out.
- Value budgets on grants: `maxValuePerDay: [{ tokenType, amount }]` on
  `createAgentGrant(s)` and `updateAgentGrant`. Sponsored swaps (what the
  caller gives), transfers, mints and burns of a listed type count against it
  per UTC day; over the limit is 429 `grant-value` with `Retry-After`.
  `getGrantUsage.limits.valuePerDay` shows the state.
- Admin `getSponsorPolicy`: `allowTransfers`, `allowUnshieldedOffers` and
  `allowedUnshieldedTokenTypes` on floor, grant and effective policy.
- Schema: `AgentGrants` gains `allowUnshieldedOffers`,
  `allowedUnshieldedTokenTypes`, `maxValuePerDay`, `valueUsedToday` and
  `valueWindow`; `SwapOffers` gains `takerSecretHash`. All nullable;
  `nightgate-schema-delta` adds them.
- `@odatano/nightgate-tx` 0.17.0: swap wallet `buildTransfer({ tokenType,
  amount, to, bind? })` and `readTransferShape`; client `sponsorTransfer`,
  `mintFactoryToken`, `burnFactoryToken`, `getBoardStatus`, `getReceiptKey` and
  `verifyReceipt(receipt, publicKey)`.

## 0.38.0 - 2026-10-28

### Changes

- `listSwapOffers(…, waitMs)`: holds the call up to 25 s while nothing
  matches, until an offer matches or the time is up. A poller with
  `status: 'all'` and `since` makes one call per change instead of one per
  interval. Reads run in short transactions; past 100 waiting calls the
  server answers at once. A held call ends as soon as its client disconnects,
  on `listSwapOffers` and on `getJobStatus`.
- `@odatano/nightgate-tx` 0.16.0: the swap wallet's `pendingBalances()` sums
  per token type what the halves built there bring back once their swaps
  land, the change and the wanted coins. `balances()` stays the free coins.

## 0.37.2 - 2026-10-27

### Changes

- Policy file `contractCircuits`: a contract address mapped to `"*"` or a
  list of circuit names. The entry replaces `allowedCircuits` for calls on
  that contract and allows the contract without a second entry in
  `allowedContracts`. A grant's `allowedCircuits` narrows every rule; a grant
  list that only a rule names is accepted and reaches the ruled contracts only.
- Admin `getSponsorPolicy`: `floor.contractCircuits` and
  `effective.contractCircuits` (`contract`, `allCircuits`, `circuits`).
- The refusal of a circuit outside the rules names the contract.

## 0.37.1 - 2026-10-26

### Fixes

- `@odatano/nightgate-tx` 0.15.1: pins `@midnight-ntwrk/onchain-runtime-v3`
  3.0.0. A fresh install no longer gets a second copy of the runtime, which
  failed every build with `expected instance of StateValue`.
- `check:slim` fails when the clean install holds a Midnight package in more
  than one version.

## 0.37.0 - 2026-10-25

### Changes

- `getJobStatus` returns `transactionId`, the ledger identifier (same as
  `txHash`), and `transactionHash`, the hash explorers show, `null` until the
  transaction is indexed.
- `getJobStatus(…, waitMs)`: holds the call up to 25 s until the job reaches
  `succeeded`, `failed` or `reconciliation_required`. Reads run in short
  transactions; past 100 waiting calls the server answers at once.
- `GET /zk-config/<contract>` lists the contract's circuits and the files served
  below it, instead of 404.
- `ContractStates/stateAt`: `NIGHTGATE_STATE_AT_INDEXER_RATE` (default 2 per
  second) sets the indexer budget; equal requests share one indexer read, a
  state at a fixed height is kept 5 s. A stale stored state is read at the
  newest action's block, and the answer is 503 while the indexer has not
  reached that block.
- `@odatano/nightgate-tx` 0.15.0:
  - `waitForJob` and the write actions long-poll with `waitMs`
    (`connect({ longPollMs })`, default 20000, 0 polls); a server without
    `waitMs` is polled as before. The job result carries `transactionHash`.
  - The API provider retries a 503 or 429 of `stateAt` up to `stateRetryMs`
    (default 30000).
  - Prover keys download to a temporary file per writer, so builders sharing a
    cache directory no longer overwrite each other's half-written key.
  - `example/anchor.mjs` reads the chain through the API and verifies on the
    public route; `example/self-funded.mjs` requires `INDEXER_HTTP_URL`.
  - README: `oda_` keys as `token`, `attestation-vault-32`, the seed format.

## 0.36.2 - 2026-10-25

### Fixes

- `Transactions/byIdentifier` finds a transaction seconds after its block is
  finalized. The decode pass no longer trails the indexed tip by ten blocks;
  the crawler stores only finalized blocks.
- The indexer supplement no longer trails by ten blocks. A block the indexer
  has not reached yet is retried on the next run.
- `ContractStates/stateAt` without a height asks the indexer when the crawler
  holds a newer action of the contract than the stored state.
- `@odatano/nightgate-tx` 0.14.3: `probeLanded({ api })` and the API
  provider's `watchForDeployTxData` return the ledger transaction hash as
  `txHash`, the hash explorers show.

## 0.36.1 - 2026-10-24

### Fixes

- `@odatano/nightgate-tx` 0.14.2: the README example of `connect()` passes
  `document` and `proofFields` as in 0.36.0. The builder code is unchanged;
  `connect()` forwards action parameters as given.

## 0.36.0 - 2026-10-24

Proof inputs as typed OData parameters. BREAKING for callers of the proof
actions: the `*Json` string parameters are gone, the same values go as arrays
and objects. No schema change, no circuit change.

### Changes

- `issueFieldPredicateAttestation`, `issueFieldEqualityAttestation`,
  `issueFieldMembershipAttestation`: `siblings: array of Hex64` and
  `dirs: array of Boolean` replace `siblingsJson` / `dirsJson`. Membership
  takes `allowedValues: array of String` or `setRoot` + `setSiblings` +
  `setDirs`.
- `issueFieldPredicateAttestationBatch`: `claims: array of BatchClaim`
  replaces `claimsJson`; the response `claims` is an array of `IssuedClaim`.
- `issueDocumentIntegrityAttestation`, `issueDocumentDiffAttestation`:
  `schema: array of SchemaSlot`, `openingA` and `openingB: DocumentOpening`
  replace the three JSON strings.
- `prepareDocumentProof(document: Map, proofFields: array of ProofField)`
  replaces `documentJson` / `proofFieldsJson`; `fields`, `emptyFields`,
  `schema`, `leaves` and `opening` come back as arrays and an object.
- `prepareMembershipSet(allowedValues: array of String)` replaces
  `allowedValuesJson`; the path comes back as `setSiblings` / `setDirs`,
  empty without `value` / `valueDigest`.
- Types `ProofField`, `PreparedField`, `SchemaSlot`, `SlotOpening`,
  `DocumentOpening`, `BatchClaim`, `IssuedClaim` in `$metadata`. CAP answers
  400 before the handler runs for a non-array, a wrong element type, an enum
  value outside the list, a number outside its range, a malformed hash inside
  a structured type, a string where an object is expected and an unknown
  parameter name.
- `deployContract`, `submitContractCall`, `submitContractCallBatch`:
  `initialPrivateState: Map` replaces the JSON string.
- `postSwapOffer`: `tags: array of String` replaces the JSON string.
- `predicate` on `issueFieldPredicateAttestation` and `verifyPredicateState`
  and `kind` on `purgeExpired` are enums in `$metadata`; the values are
  unchanged.
- `submitContractCallBatch.calls`, `args`, `anchorDocument.metadata` and
  `attestAgentOutput.envelopeJson` stay JSON text: circuit arguments are
  untyped, metadata and envelope are the hashed bytes.
- `@odatano/nightgate-mcp` 0.16.0 sends the new shapes.

### Migration

| before | after |
|---|---|
| `siblingsJson: '["…"]'`, `dirsJson: '[true,…]'` | `siblings: ["…"]`, `dirs: [true, …]` |
| `setSiblingsJson`, `setDirsJson` | `setSiblings`, `setDirs` |
| `allowedValuesJson: '["EEA"]'` | `allowedValues: ["EEA"]` |
| `claimsJson: '[{…}]'` | `claims: [{…}]` |
| `schemaJson`, `openingAJson`, `openingBJson` | `schema`, `openingA`, `openingB` |
| `documentJson: '{…}'`, `proofFieldsJson: '[{…}]'` | `document: {…}`, `proofFields: [{…}]` |
| `initialPrivateState: '{…}'` | `initialPrivateState: {…}` |
| `tags: '["…"]'` | `tags: ["…"]` |
| responses `fields`, `emptyFields`, `schema`, `leaves`, `opening`, `claims`, `setSiblingsJson`, `setDirsJson` as JSON text | arrays and objects; `setSiblings`, `setDirs` |

## 0.35.2 - 2026-10-22

### Changed

- `Dockerfile` builds both stages from `node:22.23.4-slim` (Node security
  release of 2026-10-21: Brotli decoder out-of-bounds write, TLS hostname
  checks, keep-alive response desync, dependency updates). The base image is
  pinned to the exact Node version instead of the floating `node:22-slim`.
  No code change.

## 0.35.1 - 2026-10-19

### Fixes

- `@odatano/nightgate-tx` 0.14.1: the transaction builder imports
  `@midnight-ntwrk/compact-runtime` instead of requiring it. Under a loader
  that serves `require()` of an ESM package separately (tsx), the `api`
  builder's contract state came from a second runtime instance and every
  circuit call failed with `'contractState' parameter ... has unexpected
  type`. Plain Node was not affected.

## 0.35.0 - 2026-10-18

Services under `/odata/v4/midnight…`; the `/api/v1/…` paths keep answering
until 1.0. No schema change, no circuit change.

### Changes

- Service paths: `NightgateService` `/odata/v4/midnight`, `NightgateIndexerService`
  `/odata/v4/midnight-indexer`, `NightgateVerifyService` `/odata/v4/midnight-verify`,
  `NightgateAnalyticsService` `/odata/v4/midnight-analytics`, `NightgateAdminService`
  `/odata/v4/midnight-admin`. Names, model and handlers unchanged;
  `/contract-manifest` and `/zk-config/*` stay where they are.
- The agent-token lane and the public verify lane (CORS `*`) sit on the new paths.
- Container healthcheck and watchdog read `/odata/v4/midnight-indexer/getReadiness()`.
- `getMetrics()`: `legacy_path_requests_total{path}`, requests on each old
  path since process start.
- `@odatano/nightgate-tx` 0.14.0: `connect()` defaults `servicePath` to
  `/odata/v4/midnight` and the new `indexerServicePath` (`getHealth()`) to
  `/odata/v4/midnight-indexer`. Against a server below 0.35.0 pass
  `servicePath: '/api/v1/nightgate', indexerServicePath: '/api/v1/indexer'`.

### Deprecated

- `/api/v1/nightgate`, `/api/v1/indexer`, `/api/v1/verify`, `/api/v1/analytics`,
  `/api/v1/admin`: rewritten to the new paths before the services
  (`srv/utils/legacy-service-paths.ts`), logged once per path, counted in
  `getMetrics()`. They go with 1.0.

## 0.34.0 - 2026-10-15

One throughput policy: rate classes, grant budgets per hour, one 429 answer.
Schema delta: three nullable columns on `AgentGrants`. No circuit change.

### Changes

- Rate classes replace the per-action limiters. Each class has a fixed window
  and one count, `NIGHTGATE_<CLASS>_RATE_LIMIT` or `rateLimits.<class>` in
  `NIGHTGATE_SPONSOR_POLICY_FILE`, which applies without a restart: `prove`
  60/hour per session (contract calls and batches, token operations, the
  `issue*` attestations counting their claims, anchoring, document registry,
  disclosure, `buildSponsorable`), `deploy` 5/hour per session, `sponsor`
  120/hour (the three sponsor actions and `mintFactoryToken`), `compute`
  120/hour (`prepareDocumentProof`, `prepareMembershipSet`, `claimDisclosure`,
  `postSwapOffer`, `retireSwapOffer`, `reindexDisclosures` per contract),
  `read` 60/minute (offer board, `getBoardStatus`, `getRuntimeInfo`, wallet
  diagnostics), `wallet` 10/minute (`connectWallet`, `sendNight`, dust
  registration), `signing` 10/hour, `admin` 10/hour, `public-verify`
  60/minute per client address. `NIGHTGATE_GRANT_ADMIN_RATE_LIMIT` is
  `NIGHTGATE_ADMIN_RATE_LIMIT`. The old numbers: deploy 5/h, call 30/min,
  anchor 10/h, predicate 10/h, disclosure 30/h, registrar 30/h, reindex
  60/h, sponsor 120/h, swap offer 60/h, swap list 600/h, holder claim
  60/h, build 30/h, prepare 120/h, board status 60/min, runtime info 30/min,
  connect 10/min, send 10/min, dust registration 10/h, diagnostics 60/min.
- `AgentGrants.maxJobsPerHour` next to `maxJobsPerDay`: a budget per UTC
  hour that survives a restart, on `createAgentGrant`, `createAgentGrants`
  and `updateAgentGrant`; a unit goes back when the request fails with a
  4xx, a rate class that refuses after the take included.
  `NIGHTGATE_GRANT_DEFAULT_JOBS_PER_HOUR` and `_PER_DAY` fill a budget the
  creation leaves out.
- `sponsorFinalizedTransaction`, `sponsorUnboundTransaction` and `sponsorSwap`
  deserialize the caller's bytes before a job exists: input that is not a
  proven transaction answers 400 at once instead of failing in a proving slot.
- Every 429 names its limit and carries `Retry-After`: `Rate limited
  (prove: 60 per hour). Retry after 58s`. Answers under a limit carry
  `RateLimit-Policy` and `RateLimit` (IETF httpapi draft).
- `getGrantUsage` returns `limits`: the hour and day budgets as
  `{ max, used, resetsAt }` and the rate classes a grant can reach as
  `{ name, windowSeconds, max, remaining }`. A token may leave `grantId`
  empty.
- `getMetrics()`: `rate_limited_total{limit}`.
- Wallet worker pool. `NIGHTGATE_WALLET_WORKERS` (default 1) runs user wallets on
  several threads, a wallet always in the same one; `NIGHTGATE_SPONSOR_WORKERS=dedicated`
  gives every pool sponsor a thread of its own, warms the sponsors side by side at
  boot, and lets sponsored jobs of different sponsors run in parallel (one thread
  carried every sponsor before: ~20 sponsored jobs a minute on the hosted box).
  Saves are ordered per wallet, a crash or rotation of one worker touches only its
  wallets. A bound call whose sponsor lives in another worker answers 412; keep
  `shared` for bound sponsoring on pool wallets. `getMetrics()` and the status
  report the pool and every worker.
- `@odatano/nightgate-tx` 0.13.0: `NightgateApiError.retryAfterSeconds`
  from `Retry-After`.

### Fixes

- `sponsorUnboundTransaction` and `sponsorSwap` keep the dust backing reserved
  after the spend went out until the sponsor wallet no longer lists the spent
  note (`NIGHTGATE_NOTE_SPENT_WAIT_MS`, default 30 s). The reservation ended
  at inclusion before, and the next job on that backing built a second spend
  of the same note, which the node rejected (`1010/196`) and the job rebuilt.
- A submit that died on the client's own closing socket counts as a resend:
  a copy the node refuses is looked up on the indexer and reported as landed,
  instead of being rebuilt as a dust race. The resend, refusal and dust-race
  log lines carry the transaction identifier.

## 0.33.3 - 2026-10-13

### Fixes

- `@odatano/nightgate-tx` 0.12.2: a builder on `api` deserialized the contract
  state with the ledger class; circuits run on compact-runtime's class of the
  same name and refused it ('contractState' parameter has unexpected type).
  `apiPublicDataProvider` takes `runtime` (compact-runtime) for the contract
  state and `ledger` for the zswap state and the ledger parameters.

## 0.33.2 - 2026-10-13

### Fixes

- Binary columns updated on PostgreSQL (`ContractStates`, `ContractActions`
  state and zswap state, `Blocks.ledgerParameters`) were stored as base64 text
  and read back encoded twice; `stateAt` served them that way and a builder on
  the API failed with `expected header tag 'midnight:contract-state[v6]:'`.
  Writes hand the driver bytes now. Rows written before: one SQL run, see
  `docs/operations.md`.

## 0.33.1 - 2026-10-13

### Changes

- `@odatano/nightgate-tx` 0.12.1: `maxLagBlocks` defaults to 60. A server's
  contract states trail the chain by its indexer pass, some ten blocks in
  normal operation, which the old default of 10 refused.

## 0.33.0 - 2026-10-12

### Changes

- `ContractStates/stateAt` returns `blockHash`, the `ledgerParameters` (base64)
  in effect at the state's block, `coveredHeight` (the database holds every
  contract state up to this block) and `chainHeight`. The parameters come from
  `Blocks` when the indexer supplement stored them, else from the indexer once;
  a used-up indexer budget is a 429, `null` when the indexer cannot answer.
- `Transactions/byIdentifier(identifier)`: the transaction a ledger identifier
  belongs to, as `hash`, `ledgerTxHash`, `blockHeight`, `blockHash`, `status`
  and `failedSegments`. 404 while the indexer has not seen it. Allowed under
  every agent token.
- Schema: table `TransactionIdentifiers` (one row per identifier and
  transaction), written by the decode pass, removed by a reorg rollback, filled
  for existing rows in the background at the first start
  (`SyncState.identifiersBackfilledAt` marks the finished run).
- `@odatano/nightgate-tx` 0.12.0: `createTxBuilder({ api })` reads contract
  state and the deploy through a NIGHTGATE server instead of an indexer and a
  node (`walletSync: false`; with `api` the builder dials no node);
  `probeLanded` and `waitLanded` take `{ api }` (a refused request is thrown,
  only an outage reads as unknown); `maxLagBlocks` (default 10) refuses a state
  from a server further behind the chain; `connect()` gains `contractStateAt`,
  `transactionByIdentifier` and `contractDeploy`.
- A sponsor action that cannot read the handed-over transaction names the
  base64 characters received, the bytes decoded and the full reason of each
  attempt.

## 0.32.0 - 2026-10-12

### Breaking

- `sponsorFinalizedTransaction`, `sponsorUnboundTransaction` and `sponsorSwap`
  take no `sponsorSessionId`. The platform pool (`NIGHTGATE_FEE_SPONSOR_SESSION`)
  pays; a grant pinned to a wallet session (`createAgentGrant` `sponsorSessionId`)
  pays from that session. A request that still carries the parameter is a 400.
- Without a pool and without a pinned grant the three actions answer 503.

### Changes

- `getJobStatus` under any agent grant may poll pool jobs, under the reserved
  pool session id the sponsor actions return.
- `@odatano/nightgate-tx` 0.11.0: `sponsorFinalized`, `sponsorUnbound` and
  `sponsorSwap` send no sponsor session; the poll uses the session the server
  returns.

## 0.31.2 - 2026-10-07

### Changes

- Dust snapshot check budget (`NIGHTGATE_DUST_COLLAPSE_BUDGET_MS`) counts from
  the moment the helper thread begins a check and defaults to 120 s. A check
  past it ends only that one: checks waiting behind it move to the restarted
  helper instead of failing with it.
- Save ticks of all wallets run one after another, so the wallet thread
  collapses one dust state at a time and the helper checks one at a time. A
  timer that fires while its wallet's previous tick still runs is skipped.
- Worker thread RPC: the worker announces the start of a call on its port.

## 0.31.1 - 2026-10-07

### Changes

- Dust snapshot collapse: the restore check of the collapsed state runs in a
  helper thread of the wallet worker; the wallet thread only collapses and
  serializes. A check past `NIGHTGATE_DUST_COLLAPSE_BUDGET_MS` (30 s) saves the
  full snapshot once and restarts the helper.
- A save tick skips the dust part while the dust state is unchanged since the
  last confirmed save (applied ledger event, coin and pending coin counts).
- `getMetrics()` gains `dust_collapse_ms`, `dust_collapse_p99_ms` and
  `dust_collapse_runs_total{outcome}` per wallet; a collapse over 5 s is logged
  at INFO.
- `scripts/profile-workers.mjs`: CPU profile of the main thread and every
  worker thread through the inspector.
- One worker-thread RPC module (`srv/midnight/worker-rpc/`) serves the decode
  worker and the new helper.

## 0.31.0 - 2026-10-07

### Changes

- `getReadiness()` reports a `phase` (`starting`, `warming`, `catching-up`, `ready`,
  `degraded`, `failed`) and stays `ready` while the sponsor pool warms; the database read
  gives up after `NIGHTGATE_READINESS_DB_TIMEOUT_MS` (2 s) instead of queueing
  behind a saturated pool.
- Contract state for `verifyAttestationState`, `verifyPredicateState`,
  `verifyDocument`, `verifyPredicateAttestation`, `claimDisclosure` and the
  disclosure reindex, and the crawler's ledger payload decoding, run in a second
  worker thread (`NIGHTGATE_DECODE_WORKER_RPC_TIMEOUT_MS`). The main thread no
  longer runs wasm.
- Snapshot decryption derives keys off the event loop; a carried snapshot already
  under the account key is kept as is (was re-derived and decrypted on every save).
- Event-loop lag is logged above `NIGHTGATE_EVENT_LOOP_LAG_WARN_MS` (500 ms) with
  the pool wait depth; `getMetrics()` gains `event_loop_lag_p99_ms`,
  `event_loop_lag_max_ms` and the `decode_worker_*` gauges.
- `docker/watchdog.sh` skips restarts for `NIGHTGATE_WATCHDOG_START_GRACE` (900 s)
  after a container start and logs each skip.
- `scripts/presync-wallets.mjs` syncs sponsor wallets on any machine;
  `scripts/import-wallet-state.mjs` loads the states into a stopped server.

## 0.30.4 - 2026-10-05

### Changes

- 32-byte hex parameters are typed `Hex64`: CAP rejects a malformed value with
  `400 ASSERT_FORMAT` ("must be 64 hex characters") before the handler runs.
  Also `anchorDocument.sha256` and `verifyDocument.providedSha256`.
- Results carry every declared field, `null` where it does not apply (was left out):
  `prepareMembershipSet` without a member, `claimDisclosure`, `getSponsorPolicy`
  (unset lists are `[]`).
- `estimateSendNightFee` rejects a missing `amount` like `sendNight`.

### Schema

- `Transactions.proofHash` removed. PostgreSQL needs a step before and after the
  first boot, see `docs/operations.md` (Schema upgrades).
- `NOT NULL` with their defaults: `BackgroundJobs.status`, `attempt`, `maxAttempts`,
  `PendingSubmissions.status`. `nightgate-schema-delta` fills NULL rows with the default.
- Enums on unchanged columns: `SwapOffers.status`, `BackgroundJobs.chainStatus`
  (incl. `dropped`), `BackgroundJobs.commandEncoding`.

### Development

- cds-typer in its default output with `propertiesOptional: false` and
  `IEEE754Compatible: true`; handlers register with the generated action constants.
- `npm run lint`: `no-explicit-any` is an error outside a shrinking per-file
  baseline; `scripts/check-conventions.mjs` guards typed models and comments.
- `@odatano/nightgate-tx` 0.10.3: doc comments, ships `srv/utils/errors.js`.

## 0.30.3 - 2026-10-03

### Fixes

- `listSwapOffers` and `getSwapOffer` return `tags` as an array of strings (`many String`),
  no longer as JSON text. `postSwapOffer` still takes `tags` as a JSON array in text.

## 0.30.2 - 2026-10-03

### Features

- `@odatano/nightgate-tx` 0.10.2, the token factory on the caller's side:
  `tokenFactoryIssuerSecret({ seedHex })` derives the issuer secret of a seed by the
  rule the server applies to a session on the same seed; `prepareMint`, `prepareBurn`,
  `tokenTypeOf`, `tokenName`, `TOKEN_FACTORY_CIRCUITS` re-exported from
  `@odatano/contract-kit`. A mint built with
  `createTxBuilder({ package: '@odatano/contract-token-factory' })` goes through
  `sponsorUnboundTransaction` like any sponsorable call.
- The issuer rule lives in `@odatano/contract-kit` 0.1.1 (`deriveTokenFactoryIssuerSecret`);
  the server derives a session's issuer secret through it. Issuer keys unchanged.

## 0.30.1 - 2026-10-02

### Features

- Offer board reads: `getSwapOffer(offerId)` (one offer, open or closed);
  `listSwapOffers` takes `status` (`open` default, `filled` | `retired` | `expired` | `all`,
  closed ones ordered by last change), `since` (offers changed after an instant: the
  board's change feed; an offer the clock ran out counts as changed at `expiresAt`) and
  `mine` (the caller's own posts, a token's grant); every row carries `status`,
  `filledTxHash`, `closedAt`, `changedAt`. Admin projection `SwapOffers` with the
  posters. `getSwapOffer` is open to every token.
- `getBoardStatus()` on the indexer service, anonymous like the probes: open offers,
  offers filled and sponsored swaps succeeded today, sponsors configured and ready (from
  the worker's last pushed reading, no worker call). Computed at most every 10 s; 60/min
  per client.
- `createAgentGrants(count, sessionId, allowedActions, labels?, ...)`: 1 to 50 grants of
  one shape on one session in one call, tokens returned once, labels given or
  `<agentLabel | 'agent'>-1..n`; same checks and rate limit as `createAgentGrant`.
- `mintFactoryToken(contractAddress, name, amount, recipientCoinPublicKey, sessionId,
  idempotencyKey?, sponsorSessionId?)` on the `token-factory` lineage: the session is the
  issuer (issuer secret derived from its seed, witness held by the worker), the result
  names `issuerKey`, `domain` and `tokenType` before the job runs, a landed mint is
  recorded in `LearnedTokenTypes` and on the grant, also when the indexer proves it after
  a lost broadcast. `LearnedTokenTypes` holds at most 256 types. Grantable
  (`mintFactoryToken`, circuit `mint`). Code `TOKEN_FACTORY_UNAVAILABLE` (404).
- `@odatano/nightgate-tx` 0.10.1: `createTxBuilder({ package, from? })` takes class, name,
  private-state id and keys directory from an installed lineage package;
  `ensureZkAssets({ package })` fetches its missing prover keys from the package's release
  assets, verified against `keys/manifest.json` (a given `zkConfigBaseUrl` still wins);
  `resolveBuilderPackage` exposes what it reads. `zkAssets.source: 'package'`.

No schema change, no circuit change.

## 0.30.0 - 2026-10-02

### Features

- Contract lineages as npm packages, repository `ODATANO/NIGHTGATE-CONTRACTS`:
  `@odatano/contract-attestation-vault`, `-attestation-vault-32`, `-holder-registry`,
  `-shielded-token`, `-token-factory`, `-counter`, each with `contract.json` (role, digest, compiler and
  runtime versions, prover-key source) and the Compact source; companion code (hex,
  hashing, content roots, set roots, claim keys, witnesses, call helpers, artifact
  digest, key manifest, token-factory names and calls) in `@odatano/contract-kit`.
  `token-factory` is a sixth registered lineage (shielded tokens on demand, named by
  their issuer, with a supply ledger and burn; served under `/zk-config/token-factory`).
  `cds.requires.nightgate.contracts`
  entries take `{ "package": "<name>" }`; the path form stays for foreign artifacts.
  Prover keys are fetched from the package's release assets (`contract.json#zkAssetUrl`,
  flat layout); `nightgate-fetch-keys <name|package>` prefetches them, the image does so
  at build. `getRuntimeInfo.contracts[]` carries `package` and `version`. The
  generation check runs before any key fetch.
- Offer board: `postSwapOffer(offer, expiresAt?, tags?)`, `listSwapOffers(givesType?,
  wantsType?, tag?, limit?)`, `retireSwapOffer(offerId)`. A posted maker half is checked
  like a sponsored half, its terms read from the half; it closes when one of its input
  nullifiers lands in a sponsored swap, on expiry, or by its poster. `sponsorSwap` takes
  `offerId` instead of `makerHalfB64`. Table `SwapOffers`; codes `SWAP_OFFER_INVALID`
  (400), `SWAP_OFFER_NOT_OPEN` (409); rate limits 60/hour (post, retire) and 600/hour
  (list). Grantable, also on a pool grant; listing is open to every token.
- Token types learned platform-wide: `NIGHTGATE_SPONSOR_SHARE_MINTED_TOKEN_TYPES` /
  policy file `shareMintedTokenTypes` (needs `allowContractMints`) lists every type a
  landed sponsored mint created for every grant; a grant may narrow to a subset. Table
  `LearnedTokenTypes`, read-only admin projection.
- Disclosure to token holders: contract `holder-registry` (`registerHolder(coin,
  claim_key)` passes a coin of the type through the contract and records
  `holderEntry(type, claim_key)`; `unregisterHolder`), actions
  `grantDisclosureToHolders(payloadHash, tokenType, registryAddress, content?,
  contentType?, expiresAt?)`, `revokeHolderDisclosure(holderGrantId)`,
  `claimDisclosure(payloadHash, tokenType, claimSecret)`. Content is stored encrypted
  and must hash to the payload; a claim reads the registry live. Table
  `HolderDisclosureGrants`. txbuilder: `holderClaimKey`, `HOLDER_REGISTRY_CIRCUITS`.
- Worker: `describeSwapHalf` RPC; a sponsored swap's result and submit intent carry the
  halves' input nullifiers.
- `@odatano/nightgate-tx` 0.10.0: depends on `@odatano/contract-kit` and the two vault
  packages instead of shipping copies; `./attestation-vault[-32]` re-export them.

### Changes

- `contracts/` left this package; `./browser/attestation-vault[-32]` re-export the
  lineage packages for one release line. `hashing`, `set-root`, `predicate-state` claim
  keys, `document-proof` builders, `contract-witnesses`, `artifact-digest` and the browser
  helpers are re-exports of the kit. Scripts `check:vault-parity`, `keys:manifest`,
  `test:contract` and the circuit integration tests moved to the contracts repository.
  `NIGHTGATE_CONTRACTS_DIR` defaults to the working directory's `contracts/` only.
- Generation digests of `attestation-vault`, `attestation-vault-32` and `holder-registry`
  are unchanged; `counter` and `shielded-token` were recompiled from their sources and
  carry new digests.

Schema delta: three tables, no column change; `nightgate-schema-delta` on SQLite,
`cds deploy` on PostgreSQL. No circuit of the vault lineages changed.

## 0.29.2 - 2026-10-01

### Fixes

- The wallet worker's indexer tip read (the sync gate's freshness check) falls back to
  the indexer's `blocks` subscription when the HTTP query fails, then to the last
  successful read within `NIGHTGATE_INDEXER_TIP_GRACE_MS` (default 3 min, `0` = off);
  the reused timestamp still ages against `NIGHTGATE_SYNC_FRESHNESS_MS`. A refused or
  timed-out HTTP query alone no longer takes a synced sponsor out of the pool.
  `getWalletSyncProgress` reports `indexerError` with `indexerFresh: true` for a reuse;
  the worker logs each change of the read path once.

## 0.29.1 - 2026-09-30

### Features

- Admin `redecodeFromHeight(height)`: lowers the ledger payload decode cursor so the
  decode pass replays the indexed blocks from `height` and rewrites `txType`,
  `isShielded`, `hasProof`, the counts and circuit names from the payloads. Returns
  `{ fromHeight, previousDecodedHeight, blocks, changed }`; the cursor is never raised.

### Fixes

- A replayed regular transaction whose payload does not decode ends with `isShielded`
  and `hasProof` `null` (was: kept a stored `false`).
- Job code `1010/103` (shielded offer invalid: a coin already spent, a stale zswap
  proof) carries its meaning in the message; a swap offer filled twice ends there,
  nothing is rebuilt.

## 0.29.0 - 2026-09-29

### Features

- `sponsorSwap(makerHalfB64, takerHalfB64, sponsorSessionId, idempotencyKey?)`: the
  sponsor pays the dust of a shielded swap handed over as two proven halves, bound or
  unbound, each as offer file (bech32m, `swapoffer1...`) or base64.
  Each half gives one token type and wants another, both in `allowedTokenTypes`; the
  halves mirror each other. Off by default: `NIGHTGATE_SPONSOR_ALLOW_SWAPS` / policy
  file `allowSwaps`, and `sponsorSwap` in a grant's `allowedActions`. Job result
  `{ txHash, swap: { gives, wants } }`. `NIGHTGATE_SPONSOR_SWAP_MAX_INPUTS` (4).
- `NIGHTGATE_SPONSOR_ALLOW_CONTRACT_MINTS` / policy file `allowContractMints` (default
  off): the sponsor pays the offer of a token a call of the same transaction mints,
  without an `allowedTokenTypes` entry. The contract has to be sponsorable, the
  offer creates at most the declared amount.
- A landed mint under a grant records the type (`AgentGrants.mintedTokenTypes`); it
  counts as listed for that grant while contract mints are sponsored.
- Admin `getSponsorPolicy(grantId?)`: platform policy, its source and load time,
  the grant's lists, the effective policy or the reason it is empty.
- `@odatano/nightgate-tx` 0.8.0 (txbuilder):
  - `createSwapWallet`: shielded-only wallet, `buildHalf`, `takeOffer`, `revert`,
    `serializeState` / `walletState`; coin selection within `maxInputs` (4),
    `coins()`, `spendable(tokenType)`.
  - `encodeOffer`, `decodeOffer`, `readSwapTerms`, `sameSwapTerms`.
  - `createTxBuilder`: `walletSync: 'shielded'`, `walletState`, `waitForSync()`,
    `serializeWalletState()`, `shieldedKeys`.
  - `buildSponsorable` / `buildDeploySponsorable`: `recipients` for coins created
    for another wallet.
  - `deriveIdentity` returns `addresses.shielded` and `shieldedKeys`; `deriveRoleSeeds`.
  - Client `ng.sponsorSwap(...)`.

### Fixes

- `createAgentGrant` / `updateAgentGrant` answer 400 for contract or circuit lists
  that share nothing with the platform's and for a token type the platform does not
  list (were accepted, the grant then failed at its next sponsored call).
- Grant token types that share nothing with the platform's sponsor no offer; the
  grant's calls without an offer keep working (was `403 SPONSOR_POLICY_EMPTY` on
  every sponsored call).
- A WARN names the sponsor env settings a policy file replaces.
- `Transactions.txType` of a transaction without contract action or unshielded
  movement is `shielded_transfer` or `dust_registration` once decoded
  (`crawler.decodePayloads`; was `contract_call`).

### Schema

- `AgentGrants.mintedTokenTypes`; additive, probed at startup (`nightgate-schema-delta`).

### Dependencies

- `@scure/base` ^2.2.0 (bech32m), already in the tree through the wallet SDK.

## 0.28.2 - 2026-09-29

### Fixes

- `Transactions.isShielded` and `hasProof` come from the decoded ledger payload
  (`crawler.decodePayloads`): zswap inputs, outputs or transients; a contract
  call or zswap proof. Both are `null` until a row is decoded (were always `false`).
- `Transactions.proofHash` is no longer set (was the extrinsic hash).
- `palletMap` `isShielded` applies only until the payload is decoded.

### Schema

- `Transactions.isShielded` / `hasProof` lose their `false` default; no migration.

## 0.28.1 - 2026-09-28

### Features

- Admin `revokeRole(userId, role, scope?)`: ends active disclosure-role grants
  (`validUntil` = now, rows kept), returns the number ended; caller needs `authority`.

### Fixes

- `grantRole` rejects a `validUntil` that is not a timestamp or not in the future (400).
- `verifyDocument` returns `originalSha256` only when the provided hash matches, else `''`.
- A worker RPC waits at most `NIGHTGATE_SUBMIT_INTENT_ACK_TIMEOUT_MS` for pending
  submit-intent hooks before it answers the caller.

## 0.28.0 - 2026-09-27

### Breaking

- `error.code` of a reject that names only a status is a string: `INVALID_ARGUMENT`,
  `NOT_FOUND`, ... instead of `"400"`; in-process callers (`srv.send`) read the
  number from `status`. HTTP statuses are unchanged.

### Features

- One error registry (`docs/reference.md#http-error-codes`, `npm run errors:table`);
  error classes carry their code, also across the wallet-worker boundary. A 5xx
  keeps its code in production; its body is reduced to code and message.
- `getJobStatus.chainSegments` for confirmed batches: `[{ segment, calls, applied }]`.
- Admin `reconcileNightBalances(address?, after?, limit?)`: drift report, no writes.
- One process per database runs jobs, restart recovery and crawler (`InstanceLeases`,
  `NIGHTGATE_INSTANCE_LEASE_TTL_MS`, 90 s). A process whose lease was taken over
  dispatches no job, refuses write actions and broadcasts, and reports offline.
- A timed-out worker RPC is cancelled at the worker's next wait point (sync,
  backing, before proving); never after the submit intent.
- `@odatano/nightgate-tx` 0.7.0: `isRetryable(err)`, `RETRYABLE_ERROR_CODES`.

### Fixes

- A wallet not at the tip before the build fails retryable (`NetworkOrTimeout`,
  `wallet-not-synced`) and a sponsored job fails over (was `SubmitAmbiguous`).
- A job refused by a revoked grant or the sponsor policy fails with
  `AGENT_GRANT_REVOKED` / `SPONSOR_POLICY_UNAVAILABLE` / `SPONSOR_POLICY_EMPTY`
  (was `Error`).
- Missing prover keys answer 503 `PROVER_KEYS_UNAVAILABLE` (was a 500).
- `BlockStatistics` counts per returned row; default page 100, max 1000.
- The crawler's error counter increments in the statement; spent UTXOs are
  looked up once per block.

### Schema

- `BackgroundJobs.chainSegments`, new entity `InstanceLeases`; additive, probed at startup.

## 0.27.2 - 2026-09-27

### Fixes

- A sponsor held back by the indexer freshness check says why: `indexer
  unreachable (HTTP 403)` (or `timeout`) when the tip read failed, `indexer's
  newest block is Ns old` when it lags. A failed read used to be reported as
  `indexer not fresh` like a lagging indexer; an answer from the indexer's edge
  that is not JSON is recognised as a refusal.
- `getWalletSyncProgress` gains `indexerTipAgeSeconds` and `indexerError`; the
  worker's idle-sync log line carries `indexerError`.
- Disconnecting a session no longer evicts the wallet's facade while another
  user's session that holds the signing key uses it; another user's
  viewing-only session still never keeps the keys in memory.
- A worker RPC whose message cannot be posted settles at once instead of
  holding its entry until the timeout.
- Node notifications buffered for subscription ids that are never registered
  are capped (16 per id, 32 ids) and dropped on unsubscribe.
- The SCALE parser skips 65 bytes for an ECDSA extrinsic signature (was 64,
  which misread the rest of such an extrinsic).
- A fork search deeper than 100 blocks throws instead of returning an
  unverified height; nothing is rolled back and the next head retries.
- `CapDbPrivateStateProvider.clear()` removes the current contract's private
  states only, like `get`/`set`/`remove` and the SDK's own provider (it
  removed every contract's states of the account).
- `grantDisclosure` replayed under its idempotency key restores the
  `pendingLevel` it found; the replay starts no job, so nothing cleared it.
- An `idempotencyKey` over 128 characters is refused with 400
  `IDEMPOTENCY_KEY_INVALID` (was a database error, 500 on PostgreSQL).
- `attestAgentOutput` records its `anchorDocument` job under the caller's agent
  grant (revocation and per-grant usage cover it).
- A worker exit counts as a rotation only for the worker that announced it; a
  stopped worker's announcement no longer hides the next worker's crash.
- The worker's deploy-query cache is bounded (256 entries).
- `NIGHTGATE_JOB_LEASE_TTL_MS` is at least 60 s (twice the heartbeat); a
  shorter lease reclaimed running jobs.
- `profileWorker` writes only inside `nightgate-profiles/` in the OS temp dir;
  `dir` names a folder there, a path outside it is a 400.
- Reconciliation lookups that fail log at debug level instead of silently.

## 0.27.1 - 2026-09-27

### Fixes

- Tests: the predicate handler tests compare each proof argument exactly; a
  time-derived argument containing the field value's digits failed them.

## 0.27.0 - 2026-09-27

### Breaking

- The indexer supplement no longer stores the full contract state on every
  `ContractActions` row. Each action gets `stateHash`/`zswapStateHash`
  (sha256) and `stateSize`/`zswapStateSize`; the full state stays only under
  `crawler.contractStateHistory` `watched` (addresses in
  `crawler.contractStateWatch`) or `all`
  (`NIGHTGATE_CRAWLER_CONTRACT_STATE_HISTORY`, `_WATCH`). Default `none`.

### Features

- `ContractStates`: the newest state per contract, written by the supplement
  (a higher block wins, the same block replaces); a rollback drops the rows at
  or above the fork height.
- `ContractStates/stateAt(address, height)`: the state after the contract's
  newest action at or below `height`, from `ContractStates`, a kept per-action
  state, or the indexer (supplement URL, then `NIGHTGATE_INDEXER_HTTP_URL`),
  with `source` and `verified` (indexer bytes against the stored hash).
  Above the crawler's indexed tip, or when the newest action at that height
  has no hash yet, `verified` is null. Indexer reads are capped at 2 per
  second across callers (429 + `Retry-After`).
- `nightgate-compact-contract-state` (`scripts/compact-contract-state.mjs`,
  `--dry-run`, `--batch`): moves stored per-action states to the new layout,
  honours the history setting, idempotent.

### Fixes

- The payload decoder marks `SYSTEM` transactions `absent` instead of trying to
  deserialize them as a ledger `Transaction`, which failed on every one and
  logged a warning each.

### Schema

- New columns on `ContractActions`, new entity `ContractStates`; additive
  (`cds deploy` on PostgreSQL, `nightgate-schema-delta` on SQLite). The startup
  preflight probes both.

## 0.26.0 - 2026-09-26

### Breaking

- A v1/v2 ciphertext in a column bound to a purpose and a row (wallet session
  keys, account keys, job commands) is refused (`UnboundEnvelopeError`); run
  `nightgate-rewrap-keys` before the upgrade, or set
  `NIGHTGATE_ACCEPT_UNBOUND_ENVELOPES=true` until it ran. The tool itself
  still reads them.
- `auth.kind: dummy` refuses to start in production unless
  `NIGHTGATE_ALLOW_UNAUTHENTICATED=true`.
- Image: the basic-auth user carries no role unless `NIGHTGATE_HTTP_ROLES`
  names one (was `admin`); set `NIGHTGATE_HTTP_ROLES=admin` for the admin
  service.
- Compose publishes port 4004 on `127.0.0.1` only
  (`NIGHTGATE_BIND_ADDRESS=0.0.0.0` restores the old binding).
- `AttestationService` tiers (`Public`, `Disclosed`, `Authority`) require an
  authenticated user, also in a host projection without the tier handlers.

### Fixes and hardening

- Concurrent resolutions of one account key each get their own buffer
  (`resolveAccountDek`); a caller that zeroes its copy after use no longer
  zeroes the key of the others.
- Contract deploys, calls and batches read private states still under a legacy
  password: the worker-routed provider gets `privateStoragePasswordFallbacks`.
- `invalidateSession` / `invalidateAllSessions` deactivate the session first
  and evict the facade under the facade build lock, so a build in flight cannot
  put the keys back.
- The crawler never stores a block with extrinsics whose `System.Events` are
  empty or undecodable: empty is a transient error (retried), undecodable a
  permanent one (the block latches). Such a block used to be stored without its
  UTXO rows and balance deltas.
- A crawl pass that fails on a transient error records `lastError` and runs
  again after 30 s; finalized head and header reads go through the retry. A
  permanent failure sets `syncStatus` to `error`, and `resumeCrawler` restarts
  a crawler that stopped that way (it used to answer "already running").
- Ledger error `171` (OutOfDustValidityWindow, a lagging node) is a dust race:
  rebuilt and resubmitted like `170` and `196`.
- A workflow step that is on chain but whose record fails after lock-contention
  retries parks the workflow as `reconciliation_required` instead of failing
  it; the re-run reuses the landed step.
- An idempotency key reused with a different payload answers 409
  `IDEMPOTENCY_KEY_CONFLICT` (was a masked 500).
- `attestAgentOutput` retried under the same `idempotencyKey` without
  `producedAt` reuses the first call's `producedAt` (recorded in the anchor
  job's request), so the retry yields the same envelope and job instead of a
  409.
- Heavy job kinds share ONE concurrency cap (`jobs.concurrency.heavy`, 4)
  instead of 4 per kind; workflow parents have their own cap of the same size,
  so a parent never holds a slot its children need.
- A wallet build that outlives the worker RPC timeout is joined by the next
  `init` instead of started twice; an evict during the build zeroes the
  finished keys instead of registering them.
- The node connection pings every 30 s; a socket without an
  answer for one interval is closed and reconnected.
- Rollback and `reindexFromHeight` query and delete in chunks of 5000 ids
  (PostgreSQL caps a statement at 65535 parameters).
- Indexes: `UnshieldedUtxos.createdAtTransaction_ID`; `Blocks.height` becomes
  unique (`ng_blocks_height_unique` replaces `ng_blocks_height`; with
  duplicate heights the old index stays and startup warns).
- SCALE compact decoding reads the four-byte mode unsigned.
- The node URL in the unreachable-node warning is logged without credentials.
- Version in `package.json`, lock and the compose default tag.

## 0.25.10 - 2026-09-26

- `NIGHTGATE_DUST_SNAPSHOT_COLLAPSE=true` saves the dust snapshot with every
  generation-tree leaf collapsed that does not back one of the wallet's own
  dust UTXOs (`night_indices`). The ledger re-expands foreign leaves on each
  dtime update and never collapses them again, so the snapshot and its restore
  (`DustLocalState.deserialize`, one synchronous wasm call) grew with the
  chain: 6 MB and 5 to 7 minutes on preprod, 7 KB and 4 s with the flag.
  Roots, balance and spends are unchanged. Default off.
- The collapsed state is restored once before it is saved and must give the
  same roots, balance and UTXO count; otherwise, and on any error in that path,
  the save keeps the SDK snapshot and logs the reason once
  (`srv/midnight/worker/dust-collapse.ts`).
- Snapshot state and `offset` come from one emitted wallet state, so a restore
  replays from the offset that matches the saved state.
- Version in `package.json`, lock and the compose default tag.

## 0.25.9 - 2026-09-26

- `getSponsorPoolStatus` keeps showing a sponsor while the wallet worker does
  not answer (e.g. while it restores another wallet's dust snapshot, a single
  synchronous call of several minutes): the row carries the last dust figures
  the worker pushed, `stale: true` and `asOf`, `usable: false`,
  `unshieldedNight: null`, `lastError` with the reason. It used to read
  `dustNotes: 0` for every sponsor. A live read answers `stale: false` with
  the read time as `asOf`.
- The worker attaches `dust` figures (balance, free and pending notes,
  restore count, NIGHT UTXO counts, `at`) to the sync snapshot it pushes when
  a facade reaches the tip and on every progress-watch tick
  (`dustFiguresOf`); a push without them keeps the previous ones.
- Two additive fields on the `getSponsorPoolStatus` return type; no schema
  change, no migration, no config change.
- Version in `package.json`, lock and the compose default tag.

## 0.25.8 - 2026-09-25

- A parked job whose kind has a reconciliation finalizer and whose command is
  stored encrypted (`aes-gcm-v1`) resolves again: the finalizer decrypted the
  command without its job binding (`jobCommandBinding`), the decrypt threw and
  the job stayed `reconciliation_required` although the indexer had its
  outcome. Affects `sponsorUnboundTransaction`, `sponsorFinalizedTransaction`,
  `submitContractCallBatch`, `anchorDocument`, `grantDisclosure`,
  `revokeDisclosure`, `registerPassport`, `retract` and
  `fieldPredicateBatchProof` since 0.23.4. Parked jobs resolve on the next
  confirm pass after the upgrade.
- Version in `package.json`, lock and the compose default tag.

## 0.25.7 - 2026-09-25

- `NIGHTGATE_INDEXES` (`srv/utils/db-indexes.ts`) gains five indexes the
  indexer supplement updates and deletes through: `TransactionFees.transaction_ID`,
  `TransactionSegments.transactionResult_ID`, `ContractBalances.contractAction_ID`,
  `ZswapLedgerEvents.transaction_ID`, `DustLedgerEvents.transaction_ID`.
- Four for newest-first reads: `Blocks.createdAt`, `Transactions.createdAt`,
  `ContractActions.createdAt`, `Transactions(txType, createdAt)`; DESC, on
  PostgreSQL `DESC NULLS LAST` to match the ORDER BY of the nullable column
  (`IndexSpec.postgres`, `indexStatement(spec, kind)`). Serves
  `$orderby=createdAt desc`, `byType` and `history`.
- Created at start with IF NOT EXISTS. On a large live PostgreSQL create all
  nine once with `CREATE INDEX CONCURRENTLY` first; the start is then a no-op.
- `network: mainnet` defaults to the public mainnet endpoints:
  `wss://rpc.mainnet.midnight.network/` (`DEFAULT_NODE_URLS.mainnet`, before: the
  preprod relay) and `indexer.mainnet.midnight.network` (before:
  `indexer.midnight.network`, which does not answer).
- Version in `package.json`, lock and the compose default tag.

## 0.25.6 - 2026-09-24

- The indexer supplement pass is paced: `crawler.supplementBlocksPerSecond` /
  `NIGHTGATE_CRAWLER_SUPPLEMENT_MAX_BPS` (default 2) spaces its requests per
  block; the batch of 25 per second used to go out at once. The public
  indexers block the whole host IP with a 403 from their load balancer at
  roughly 15 per second, and that block also hit the sponsor facades'
  WebSocket on the hosted box (2026-09-24, after ~1200 blocks).
- On a 403 or 429 the pass backs off for one minute, doubling up to fifteen,
  instead of retrying every four seconds and keeping the block alive
  (`IndexerHttpError` with the status, `isIndexerRateLimit()` in
  `srv/crawler/indexer-supplement.ts`); a pass that gets through resets it.
- The pass can read its own indexer: `crawler.indexerUrl` /
  `NIGHTGATE_CRAWLER_INDEXER_URL` (default: the submission side's
  `NIGHTGATE_INDEXER_HTTP_URL`). A private indexer keeps the backfill off the
  public one; the start log names the host and the rate.
- `stop()` wakes a pass that is backing off and ends a pass in flight after
  the block it is on (cursor recorded); `pauseCrawler` and the shutdown no
  longer wait a backoff out.
- Tests: the 500 ms slots at two per second, the 60 s / 120 s / interval
  ladder across a 403, a 429 and a success, the client's status on a 403,
  the two env overrides, stop during a backoff and during a pass.
- Version in `package.json`, lock and the compose default tag.

## 0.25.5 - 2026-09-24

- One catch-up at a time: `catchUp()` in `srv/crawler/Crawler.ts` joins a
  run in flight instead of starting a twin (`catchUpInFlight`). The
  pipeline's second pass and the live gap handler fired within milliseconds
  of each other once a long catch-up ended (two `Catch-up: 2684838 → 2684909`
  lines on the hosted box), both persisted the same blocks, and the loser's
  `duplicate key value violates unique constraint "midnight_blocks_hash"`
  latched as a poison block: `syncStatus = error`, readiness 503, watchdog
  restart, sponsor facades gone. Twice on 2026-09-24 (05:11 and 05:29 UTC),
  each time right after the catch-up the previous restart had caused.
- A block another writer landed meanwhile is already indexed, not a fault:
  `persistFromNode` returns the zero-count result when the unique violation
  names a block that exists (`isUniqueViolation()` in `srv/utils/retry.ts`:
  PostgreSQL, SQLite and HANA messages). A unique violation without the row
  still propagates and still latches.
- `docker/watchdog.sh`, two stages: when readiness reports only the crawler
  down (database, runtime, initialization fine) it cycles the crawler in
  place (`pauseCrawler` + `resumeCrawler` through the operator API inside the
  container) and restarts the container only if that has not helped three
  checks later; any other failing check restarts at once. `docs/docker.md`
  points at the script instead of carrying its own copy.
- `resolveSpecVersion`: a node answer that disagrees with the shared
  `LastRuntimeUpgrade` value stays with the block that asked (the one
  carrying the upgrade); a block that waited on that lookup asks for itself.
  Two batches fetched at once used to give the upgrade block's version to
  its predecessor.
- ORDER BY on PostgreSQL keeps the NULLS clause for a NOT NULL column
  reached through a join and for a column alias of one
  (`$orderby=parent/height`: the outer join yields NULL); only the query's
  own columns drop it (`stripNullsForNotNull` reads the query's `from` and
  `columns`).
- `docker/watchdog.sh` defaults to the compose file's container name
  `odatano-nightgate`; another name goes in the cron line as
  `NIGHTGATE_CONTAINER=<name>`, and a container `docker inspect` cannot find
  is logged instead of silently skipped.
- Tests: the join, a live head arriving as the subscription opens, the twin
  writer against the real unique index, the helper's messages, the parallel
  runtime lookup, ORDER BY through a join.
- Version in `package.json`, lock and the compose default tag.

## 0.25.4 - 2026-09-23

- ORDER BY on PostgreSQL no longer carries a NULLS clause for key and
  `not null` columns. `@cap-js/postgres` renders every ordering term as
  `ASC NULLS FIRST` / `DESC NULLS LAST` (SQLite's null order), the opposite
  of a Postgres btree index, so the planner sorted the whole table for any
  `ORDER BY … LIMIT` on such a column. CAP orders every `$top` read by the
  key: `Blocks?$top=1` was `ORDER BY "$b".ID ASC NULLS FIRST LIMIT 1`, a
  parallel seq scan and top-N sort over 2M rows, 0.8 to 7.6 s on the hosted
  box; `Blocks/latest()` (`height DESC NULLS LAST`) 0.9 s although
  `ng_blocks_height` exists; `ContractActions?$top=1` 0.9 s. With the
  clause gone the primary keys and the existing secondary indexes serve
  these reads (`srv/utils/pg-order-nulls.ts`, installed from `src/index.ts`
  before `ensureIndexes` when the db kind is postgres; rendered through the
  real driver in the unit test). No new index, no schema change.

## 0.25.3 - 2026-09-23

- Agent tokens may call the bound read functions of the indexer entities
  without an allowlist entry: `Blocks/latest`, `byHeight`, `range`,
  `Transactions/byHash`, `byType`, `ContractActions/byAddress`, `history`,
  `UnshieldedUtxos/byOwner`, `unspent`, `NightBalances/getBalance`,
  `getTopHolders` (`AGENT_ALWAYS_ALLOWED_EVENTS`). They read the same public
  rows `READ` already admits, but a bound function arrives as its own event
  and the names were not grantable either, so a gateway key got 403
  on `Blocks/latest()` although the gateway's reference offered the call.

## 0.25.2 - 2026-09-23

- The crawler no longer asks the node for the runtime version of every block.
  `state_getRuntimeVersion` at a historical hash makes a Substrate node load
  and compile that block's runtime unless it is one of the two it keeps
  instantiated (`--runtime-cache-size`); against the public preprod RPC that
  was 2 to 8 s per call for every block behind a runtime upgrade, eight of them
  in each batch frame, so the frame took 17 to 38 s against a 30 s timeout and
  the catch-up fell from 20 to 0.5 blocks/s at height 1,568,000 (the upgrade to
  spec 1000000) while every retry looked transient. The batch frame now reads
  `System.LastRuntimeUpgrade` instead, a plain storage read at any height, and
  the node is asked for the version once per distinct value: an upgrade still
  applies from its first block, a million blocks under one runtime cost one
  call. The node remains the authority; the decoded value cross-checks it, and
  an answer that disagrees with the value (the block carrying an upgrade still
  reports the previous one) is used for that block only, never cached under the
  value. A block without that storage (pruned or racing node) is asked per block
  as before. Same for the on-demand path (`processBlockByHash`).
- A batch-frame timeout names the frame (`in a batch frame of N calls`), not
  only the first call in it: the old message blamed `chain_getBlock` for a
  frame that was waiting on something else.
- The `Timestamp.Now` storage key was wrong (its second half hashed to no
  pallet item), so the node answered null for every block and the block time
  came from the `Timestamp.set` inherent: one wasted read per block, and a
  dependency on the pallet map for a value the state holds directly. The key
  is now twox128("Timestamp") + twox128("Now"); the inherent stays the
  fallback for a pruned or racing node. Same value, same column.

## 0.25.1 - 2026-09-22

- `SyncState.syncProgress` reports the share of the CHAIN that is indexed
  (`lastIndexedHeight / chainHeight`), not the progress of the current
  catch-up run. A run starts wherever the cursor left off, so the old figure
  fell on every restart while the index kept growing: 36 % indexed read as
  5.7 %. The column now says which of the two it is, and a chain that is still
  at genesis reports 100 rather than null.
- A node transport fault no longer shuts the server down. CAP ends the process
  on any unhandled rejection, so a crawler talking to a slow or incomplete node
  could take the submission side with it, and every restart costs each sponsor
  facade its warm-up. Faults carrying the node transport's signature are logged
  and counted (`getMetrics()`, `absorbed_transport_faults`); everything else
  reaches `cds.shutdown`, the same end CAP would have brought about, after any
  listener that was already registered has seen it: an error reporter listens
  here too and ends nothing, so a captured listener is never taken for a
  shutdown. A fault
  qualifies only when the message reads like the node transport AND the stack
  comes from the crawler or its provider: a defect thrown inside the crawler,
  or a connection reset on the submission side, still ends the process. `NIGHTGATE_CRAWLER_FAULT_GUARD=false`
  restores the old behaviour.
- A prefetched block batch carries a rejection handler from the moment it is
  queued. It sits in the queue until the loop reaches it and can fail before
  anything awaits it; the queue's own `await` still reports the failure.

## 0.25.0 - 2026-09-21

- The crawler indexes unshielded UTXOs. `Midnight.UnshieldedTokens` in
  `System.Events` carries a transaction's consumed and produced outputs, and
  the crawler already fetched and decoded those records; `UnshieldedUtxos` and
  `NightBalances` now fill from them. The Bech32m owner and the DUST
  `initialNonce` are derived per row and match the Midnight indexer's values.
- `ContractActions` carry their `address` and record a maintenance update as
  `UPDATE`, one row per action the chain reported, so a transaction that only
  moved tokens no longer produces a spurious `CALL` row. These are the actions
  that APPLIED; a call in a failed segment is not among them.
- `Transactions` carry `ledgerTxHash`, `contractAddress`, and
  `senderAddress` / `receiverAddress` / `nightAmount` for an unambiguous
  one-to-one transfer. `txType` follows the reported events, so deploys,
  maintenance updates and plain transfers are told apart.
- `TransactionResults` record `PARTIAL_SUCCESS`, which the model had and
  nothing ever wrote.
- Two optional passes trail the indexed tip, both off by default.
  `crawler.decodePayloads` / `NIGHTGATE_CRAWLER_DECODE_PAYLOADS` decodes the
  stored ledger payload into circuit names, identifiers and the zswap and DUST
  counts, recording the outcome in `Transactions.payloadDecode`.
  `crawler.indexerSupplement` / `NIGHTGATE_CRAWLER_INDEXER_SUPPLEMENT` fills
  what a block does not carry from the Midnight indexer: `TransactionFees`,
  `TransactionSegments`, `ContractActions.state`, `ContractBalances`, both
  ledger-event streams and `registeredForDustGeneration`.
- Both passes keep a cursor on `SyncState` and read it with `reorgGeneration`
  in one query, advancing only when neither moved: a rollback to the cursor's
  own height leaves the cursor alone, so the generation is the signal that a
  pass's work is gone. Resetting a cursor replays the range.
- `NightBalances` counts NIGHT only; other tokens in the same UTXO set were
  being added to it.
- `Blocks.stateRoot` holds the substrate header's state root, which was being
  written into a column named `ledgerParameters`. That column now holds the
  ledger parameters, filled by the supplement and only when they change.
- **Schema delta.** `UnshieldedUtxos` is unique on `(intentHash, outputIndex)`:
  one transaction can carry several intents whose outputs both start at 0.
  New columns on `Transactions`, `ContractActions`, `Blocks` and `SyncState`.
  `npx nightgate-schema-delta` migrates SQLite. An index built before this
  release holds no UTXO rows; a full history needs a re-index.

## 0.24.5 - 2026-09-21

- The crawler can index next to the submission side. `crawler.startHeight` /
  `NIGHTGATE_CRAWLER_START_HEIGHT` begins at a chosen height instead of
  genesis: while the index is empty the block below it is indexed as the
  anchor, the one block allowed to have no parent, and catch-up starts above
  it. Once the index holds blocks the cursor decides, so a restart resumes
  where it stopped and a rollback that empties the table seeds again.
  `crawler.maxBlocksPerSecond` / `NIGHTGATE_CRAWLER_MAX_BPS` caps the
  catch-up rate; persist is the pacer and the fetch queue is bounded, so the
  cap bounds fetching too. Both are unset by default.
- A block that fails deterministically no longer runs on a loop. Catch-up
  ended with `syncStatus` at `error`, the live subscription overwrote it with
  `synced`, and every finalized head re-entered the same block about once per
  six seconds. The height is latched instead: `chainHeight` keeps following
  the chain, nothing is indexed, and the log and `lastError` name it.
  `pauseCrawler` + `resumeCrawler`, `reindexFromHeight` or a restart retries
  it. A transient failure, a node outage above all, is not latched.
- `getReadiness()` answers 503 when a check fails. It returned 200 with
  `ready: false` in the payload, which orchestrators and the container
  healthcheck read as healthy. A host that restarts unhealthy containers will
  now act on a process that is persistently not ready.

## 0.24.4 - 2026-09-19

- One status surface. The plain `/nightgate/metrics|health|ready` routes,
  `NIGHTGATE_STATUS_TOKEN`, `NIGHTGATE_STATUS_ROUTES`,
  `NIGHTGATE_STATUS_ROUTES_PREFIX` and the internal token the image
  entrypoint generated for its own healthcheck are removed. The read-only
  probes of the indexer service (`getLiveness`, `getReadiness`,
  `getMetrics`, `getSyncStatus`, `getHealth`) are anonymous at the model
  level since 0.24.3 and answer the same payloads through CAP; the container
  HEALTHCHECK now asks `getReadiness()`. `getMetrics()` keeps returning the
  Prometheus text inside the OData envelope. A scraper that used
  `/nightgate/metrics` reads `getMetrics()` and unwraps `value`.

## 0.24.3 - 2026-09-19

- Transport auth of the standalone image moves to `@odatano/cap-auth`
  (`cds.requires.auth.impl`, `kind: basic`, `realm: nightgate`). The
  package runs its basic lane (timing-safe compare, 20 failures per 15 min
  per client address and user, then 429 with `Retry-After`), then the
  registered lanes, then CAP's own strategy for `kind`; it sends no
  terminal 401 of its own. NIGHTGATE registers two lanes from the plugin
  (`srv/utils/transport-lanes.ts`): the agent token on `/api/v1/nightgate`
  (marker principal, the grant hook authenticates, also per `$batch` part)
  and the public verify lane under `NIGHTGATE_PUBLIC_VERIFY`. A request
  without credentials is CAP's: the anonymous indexer probes (getLiveness,
  getReadiness, getMetrics, getSyncStatus, getHealth) answer 200 through
  the model on the image now (0.24.2 opened them in the model; the image's
  middleware still refused them before CAP saw the request), everything
  `authenticated-user` gets CAP's `WWW-Authenticate` challenge. A wrong
  basic credential never reaches a lane. The model test pins a
  service-level `@requires` on every served service; the package's
  contract table runs against the booted services
  (`test/unit/transport-auth-contract.test.ts`).
  `srv/utils/agent-token-auth.ts` is gone. Consumer hosts are unaffected
  (the lanes only act under `@odatano/cap-auth`).

## 0.24.2 - 2026-09-19

- `NightgateIndexerService.getLiveness()` answered 401 without credentials
  under `NODE_ENV=production`. CAP authorizes the service before the
  operation, and a service without a service-level `@requires` is implicitly
  `authenticated-user` in production, so the function's own `any` was never
  reached (seen live behind a gateway: its credential-free
  probe had to fall back to operator auth). The service is now `@requires:
  'any'` with the requirement on every element. The read-only probes the
  model always meant for K8s and Prometheus (getLiveness, getReadiness,
  getMetrics, getSyncStatus, getHealth) are public now, as their test
  claimed; SyncState, ReorgLog, getReorgHistory, getRuntimeInfo and
  getWorkerStatus stay `authenticated-user`, pause/resume/reindex stay
  `admin`. The hosted gateway still requires a key for
  `/api/v1/indexer/*`. A model test pins the layout
  (`test/unit/service-auth-annotations.test.ts`).
- `eslint` is pinned exactly (10.11.0). `@sap/cds-dk` bundles `@eslint/js`,
  whose `eslint` peer range npm re-resolves against the registry during
  `npm ci`; with a caret range every new eslint release made the lockfile
  look out of sync and failed CI.

## 0.24.1 - 2026-09-17

- Every submit goes out on its own phased node client (connect / request /
  watch budgets, indexer lookup on an ambiguous outcome). Bound submits
  (deploys, calls, batches, sends, dust registration, bound sponsoring) used
  the wallet SDK's `submitTransaction`, whose promise settles only when the
  node closes the shared socket: a `1010` reject held the worker for
  minutes, and the sponsor pool read as unsynced meanwhile. The wallet's
  pending bookkeeping is kept (pend before the send, revert on failure);
  `NIGHTGATE_SUBMIT_TRANSPORT_RETRIES` now also covers a failed connect
  phase; `NIGHTGATE_SPONSOR_WAIT` applies to all submits (default InBlock,
  the indexer confirmer records finality on the job). A landed transaction
  whose call did not apply fails as `TxFailedError` with the block height on
  every path, after `InBlock` and after `Finalized` alike. A submit whose
  every attempt failed before a send restores the dust snapshot like a
  pre-mempool reject (the SDK revert frees the pending marker, not the note).
  Once a send may have reached the node and the indexer does not show it,
  every later failure of the same submit is `ambiguous` (`SubmitAmbiguous`,
  identifier kept, no rebuild, no dust restore), whatever the later attempt
  answered.
- Sync gate: a failed read of the ledger-event stream tip (one-shot indexer
  subscription) reuses the last read for `NIGHTGATE_STREAM_TIP_GRACE_MS`
  (default 3 min, `0` = off) instead of reporting the tip unknown, which
  failed the gate for that tick and took a sponsor out of the pool for a
  minute at a time.
- Compose: `init: true` on the `nightgate` service (tini reaps the zombies a
  killed health check leaves behind node as PID 1).
- Docs: anchored roots, schema ids, set roots and claim keys are bound to
  the artifact generation (`transientHash`); `payloadHash` is not. Keep the
  `opening`, a vault on a new compiler generation is re-anchored from it.

## 0.24.0 - 2026-09-12

Vault lineage 4 (both widths), `@odatano/nightgate-tx` 0.6.0. BREAKING:
redeploy and re-anchor. Schema delta: `BackgroundJobs.grantId`,
`Documents.attesterId`, `DisclosureGrants.attesterId` / `changedAtHeight`,
`PredicateAttestations.attesterId` / `attesterIdB` (`nightgate-schema-delta`).

- Records keyed by `recordKey(attesterId, payloadHash)`; commit-reveal,
  sequence and epoch removed; an attest is one transaction.
- `retract(mode, key)`: own record (0) or expired claim (1). Claims carry
  `valid_until` (max five years), extend-only on re-proof.
- Claim keys embed record key, content root and schema id.
- `registerDocument` / `bindDocument` replace the passport circuits; a
  re-registered id drops a foreign binding. Constructor `(registrar,
  recovery)`; recovery re-points the registrar (mode 3) or itself (mode 4).
- Actions: `anchorDocument` returns `attesterId`; `issue*` take `attesterId`
  and `validUntil` (`NIGHTGATE_CLAIM_LIFETIME_S`); `verifyAttestationState`
  by `attesterId` + `payloadHash` or `documentId`, reports `recordKey`,
  `bindingRegistered`; `registerPassport` `mode` 0-4; `deployContract`
  `recoveryId`; new `retractAttestation`, `purgeExpired`.
- `verifyDocument` / `verifyPredicateAttestation`: `verified` needs the live
  read; `included` and `stateChecked` reported separately.
- Browser / txbuilder: proof helpers take `recordKey` and `validUntil`;
  `prepareRegisterDocument`, `prepareBindDocument`, `prepareRetract`;
  vault `constructorArgs` `[registrarId, recoveryId]`; `keys/manifest.json`
  covers verifier keys and zkir.
- `submitContractCallBatch` `merkleProof` carries `fieldSalt`, accepts
  `docPair`; `threshold` at most 2^63 - 1.
- Disclosure projection ordered by block height; confirmation writes never
  overwrite a newer row; a failed post-submit reindex retries as a
  `reindexDisclosures` job (`NIGHTGATE_DISCLOSURE_REINDEX_RETRY_MS`).
- Jobs re-read their agent grant at execution (`AGENT_GRANT_REVOKED`,
  `AGENT_GRANT_SCOPE`).
- `updateAgentGrant`, `rotateAgentGrantToken`, `getGrantUsage`
  (`NIGHTGATE_GRANT_ADMIN_RATE_LIMIT`); public verify lane `/api/v1/verify`
  (`NIGHTGATE_PUBLIC_VERIFY`, `NIGHTGATE_PUBLIC_VERIFY_RATE_LIMIT`).
- Submit: late intent ack fails the job (`SubmitIntentTimeout`,
  `NIGHTGATE_SUBMIT_INTENT_ACK_TIMEOUT_MS`); unbound dust intent takes the
  lowest free segment; `1010/104` rebuilt (`NIGHTGATE_STALE_TRANSCRIPT_RETRIES`).
- Wallet: rejected snapshot replay resets the sub-wallet
  (`NIGHTGATE_SNAPSHOT_REPLAY_RESET_MS`); `sync-state` log
  (`NIGHTGATE_SYNC_STATE_LOG_MS`); `getSponsorPoolStatus.caughtUp` is the
  sync gate; pool jobs prefer members at the gate.
- `/metrics` reports the database pool; `qs` overridden to 6.16.0.

## 0.23.4 - 2026-09-11

Authorization, key handling and runtime gating. No circuit change; schema delta:
two nullable columns (`DisclosureGrants.pendingLevel`, `Documents.sessionId`),
added by `cds deploy` at boot. Stored `v2` envelopes stay readable; run
`nightgate-rewrap-keys` to bind them.

- **A disclosure level changes only once the chain took it.** `grantDisclosure`
  on an existing grant used to write the requested level into the row before
  the session check and before any confirmation, and the off-chain read ACL
  trusts that row. The row is now written after the session check, an existing
  row keeps its confirmed `level` and carries the request as `pendingLevel`
  (new nullable column, additive); the executor and the reconciliation
  finalizer move it into `level` on inclusion and drop it when the chain
  refuses. A refused caller leaves the row untouched.
- **Write actions answer 503 while the runtime is down.** Initialisation
  failed or not completed: every action that needs the wallet worker, node or
  proof server (`connectWallet`, sends, deploys, submits, grants) is refused
  with `RUNTIME_UNAVAILABLE`, `Retry-After` and a message that survives
  production sanitising and names no internals (the startup error stays in
  the log and the admin status), instead of creating half-backed state. Reads,
  readiness and the compute-only actions (`prepareDocumentProof`,
  `prepareMembershipSet`, `deriveWalletInfo`, `getJobStatus`, grant admin)
  stay reachable.
- **Agent-token reads stop at the session.** A token could list every
  `Documents` row of its operator, `storageRef` included, because entity
  reads were only owner-scoped. Tokens now read an explicit entity set
  (chain projections, plus `WalletSessions`, `PendingSubmissions`,
  `Documents` narrowed to the grant's session and the grant's own
  `AgentGrants` row); everything else answers 403. Schema delta: one
  nullable `Documents.sessionId` column, filled by `anchorDocument`; rows
  from before the column stay owner-readable and never token-readable.
- **Grant lists bound every action.** `allowedContracts` /
  `allowedCircuits` now refuse (403) any token action outside them, not only
  sponsored calls; an empty list is still no restriction. The circuits are
  derived from the action itself (`grantDisclosure` runs `grantDisclosure`,
  `anchorDocument` commits with `attestGuarded`, or `attest` with `guarded:
  false`, the `issue*` actions their proof circuits plus `anchorContentRoot`) and from
  batch `calls`, not only from a `circuit` field; an action whose circuits
  cannot be derived is refused while a circuit list is set. The execution-time policy treats a grant past `validUntil`
  like a revoked one, so an expired grant sponsors no queued job.
- **Tier gates resolve the role themselves.** The SDK's `Disclosed` /
  `Authority` before-handlers read `req.disclosureRole` that the `*` hook
  attaches; CAP starts both at once, so a reader could be refused before
  the role was there. The gate now attaches the role itself when it is
  missing, and both dispatch orders give the same answer.
- **Stored envelopes are bound to their row.** New ciphertexts are `v3`
  envelopes whose AAD carries key id, purpose and row id (session id, job
  id, account id); a value copied to another row or column does not
  decrypt. `v2` stays readable; `nightgate-rewrap-keys` rewrites it.
- **The viewing-key seal of the account key needs the ring too.** The
  `vk1` seal is now wrapped in a ring envelope: a database copy plus a
  viewing key opens no data key, private state or contract signing key
  without `ENCRYPTION_KEY`. Bare seals are wrapped on first use and by the
  rewrap tool. A ring key that leaves without a rewrap can no longer be
  replaced by the viewing key; run the rewrap first.
- **Signing-key custody.** Admin action `exportContractSigningKey(sessionId,
  contractAddress, password)` returns one contract's maintenance authority
  as the `midnight-signing-key-export` envelope `importSigningKeys` restores;
  procedure in docs/operations.md. Production refuses an encryption secret
  shorter than 32 characters instead of warning.
- The real-circuit contract checks are Vitest suites now:
  `test/integration/attestation-vault.test.ts` (76 scenarios) and
  `attestation-vault-32.test.ts` (18), one test per guard, each describe on
  a fresh contract state; `npm test` runs them, `npm run test:contract`
  runs just those. The sequential scripts
  `scripts/integration-test-attestation-vault[-32].mjs` and their npm
  aliases are gone; `check:release` no longer needs the compiled srv twins
  for them.
- **SDK client survives a closed keep-alive socket, without doubling a write.**
  A caller that proves locally between two requests came back to a pooled
  socket the server had already closed and got `fetch failed` /
  `ECONNRESET`. `connect()` now retries such a request once on a fresh
  connection, but only when a second delivery cannot create a second effect:
  GETs, and POSTs that carry an `idempotencyKey` the server dedupes on. A
  write without a key surfaces the error after one attempt; pass
  `idempotencyKey` on submit actions to get the retry.
- **Wording.** Comments and docs describe the vault in terms of documents,
  canonical JSON and external identifiers; the circuit and action names
  (`registerPassport`, `bindPassport`, `passportId`) are unchanged API.

## 0.23.3 - 2026-09-10

A production hang and a lost broadcast. No schema or circuit change.

- **A lost broadcast ends the job.** A sponsored transaction the node never
  included (four in ~2100 sponsorings: no reject, no status, never on the
  indexer) parked its job in `reconciliation_required` forever. Every
  submit intent now records the transaction's `ttl` on the attempt row;
  once the indexer tip is past it plus `NIGHTGATE_BROADCAST_EXPIRY_MARGIN_MS`
  (5 min) and the indexer has no record, the job ends
  `failed / BROADCAST_NOT_INCLUDED`, `chainStatus: dropped`. Only absence
  counts (an indexed transaction without a confirmable result stays
  parked), the tip comes from the same indexer answer as the absence (the
  older one when identifier and hash are both tried), and without a tip
  there is no verdict. A lost sponsored deploy refunds its deploy
  reservation; a workflow parent whose child was lost ends
  `failed / CHILD_FAILED`. Rows from before this release use the submit
  time plus one hour.
- **`BROADCAST_UNCONFIRMED` while parked.** The ambiguous submit outcome
  has its own park code; `EXTERNAL_EXECUTION_FAILED` stays for a failure
  after the broadcast.
- **The submit says which phase died.** The dedicated-client submit
  (unbound sponsoring) drives the node client's event stream itself
  (`srv/midnight/worker/phased-submit.ts`) with one budget per phase:
  connect (`NIGHTGATE_SUBMIT_CONNECT_TIMEOUT_MS`, 20 s; nothing sent,
  retried once on a fresh client, then a clean pre-inclusion failure),
  request (`NIGHTGATE_SUBMIT_REQUEST_TIMEOUT_MS`, 30 s, until the node's
  first status; ambiguous `no-reply`) and watch
  (`NIGHTGATE_SUBMIT_WATCH_TIMEOUT_MS`, 75 s, until InBlock; ambiguous).
  Every status and socket event is logged with its offset; a timed-out
  attempt keeps listening for `NIGHTGATE_SUBMIT_LATE_GRACE_MS` (5 min) and
  logs a late reject or InBlock under the identifier; closing an abandoned
  client is bounded. `@midnightntwrk/wallet-sdk-node-client` and `effect`
  are direct dependencies now.
- **No concurrent recompilation in the container.** A live 0.23.1 server
  stopped answering for an hour: a lock-order deadlock inside V8 (node
  22.23.2) between the main thread at a GC safepoint and a background
  TurboFan compile holding the same transition-array lock. The entrypoint
  starts node with `--no-concurrent-recompilation`; `NIGHTGATE_NODE_FLAGS`
  overrides the flag list (V8 flags are refused in `NODE_OPTIONS`).
- `docs/docker.md` carries a cron watchdog on the healthcheck: Docker never
  restarts an unhealthy container by itself.
- Image tag `0.23.3`.

## 0.23.2 - 2026-09-06

`@odatano/nightgate-tx` 0.5.1, the fix for a 0.5.0 packaging break.

- **nightgate-tx 0.5.1.** Every in-process (wasm) build of 0.5.0 failed on
  load with `Cannot find module '../utils/config'`: the shipped proof
  provider and the batch scope imported the server's config table
  statically, and the table is not in the package (server proving was
  unaffected). Both now read through `srv/midnight/runtime-config`: the
  config table inside the server, the environment in the package.
  `check:slim` walks every relative require of a shipped runtime file and
  refuses one that resolves outside the package; the real-install probe
  loads the proof provider from the clean install and checks the
  environment fallback.
- The package README documents the ledger-v8 override a fresh consumer
  install needs: the wallet SDK declares `^8.1.x`, a second copy (8.1.1)
  next to the pinned 8.1.0 fails the dust wallet with `expected instance
  of DustParameters`; pin `"@midnight-ntwrk/ledger-v8": "8.1.0"` in
  `overrides`.
- Image tag `0.23.2`; no server behaviour change.

## 0.23.1 - 2026-09-06

`@odatano/nightgate-tx` 0.5.0, the caller-side companion of 0.23.0. The
server release carried the generated package at 0.4.5, which builds
lineage-2 vault calls.

- **nightgate-tx 0.5.0 (BREAKING).** Ships the lineage-3 vault modules
  (`attestation-vault`, `attestation-vault-32`); `prepareAttestCommit` takes
  `expiresAt` and `prepareAttestReveal` emits the five-argument
  `attestGuarded`, so a 0.4.x caller fails against a redeployed vault. The
  witness builder and hex codec are the shared `src/browser` sources; the
  zk-asset fetch accepts gzip-encoded responses; `prepublishOnly` refuses a
  stale generated tree.
- Image tag `0.23.1`; no server code change.

## 0.23.0 - 2026-09-05

Hardening release across the whole server: authentication, submission
bookkeeping, encryption at rest, crawler correctness, worker structure,
configuration and packaging. Schema delta: `ContractActions.address`
nullable, inclusion columns on `BackgroundJobs` and `PendingSubmissions`,
`SyncState.reorgGeneration`, new `AccountKeys` table, `keyScheme` marker on
the private-state tables; `nightgate-schema-delta` applies all of it, the
image redeploys. Breaking items first; every deployed attestation vault
must be redeployed and its documents re-anchored.

### Breaking

- **Vault lineage 3.** `attestGuarded(mode, payload, meta, nonce,
  expires_at)`: a commitment is bound to its committer, expires at block
  time (7-day cap), a fresh reveal inherits the commitment's sequence and a
  revealed attestation is final. `anchorDocument` is guarded by default
  (`guarded: false` for public hashes); `commitDocumentAnchor` and browser
  `prepareAttestCommit` take `expiresAt`. Both widths recompiled.
- **Prover keys leave the npm tarball** (0.72 MB packed, was 86.9 MB). A
  missing `keys/<circuit>.prover` is fetched from `NIGHTGATE_ZK_ASSET_URL`
  (default: the release's GitHub tree for shipped contracts) and verified
  against `keys/manifest.json`; `nightgate-fetch-keys` pre-fetches for
  offline installs. The artifact digest covers verifier keys, zkir, module
  and manifest; 0.22 digests still match as `legacy`.
- **Nothing is derived from the extrinsic envelope.** No contract address
  from the extrinsic hash, no NIGHT transfer, UTXO or balance from a signed
  extrinsic's call args. Those `Transactions` columns and
  `ContractActions.address` are null until the ledger payload is decoded;
  `ContractStatistics` counts per action type. The delta clears old values.
- **Canonical JSON follows RFC 8785**: integer-like keys sort as strings.
- **`/contract-manifest` emits relative URLs** unless
  `NIGHTGATE_ZK_CONFIG_PUBLIC_URL` is set; a dApp on another origin passes
  `manifestUrl` to `createNightgateConnectorProviders` or uses
  `resolveManifestUrl`.
- **Removed:** `probeCrossServerSponsor` (action, executor, worker handler),
  `crawlerlessChainConfirm` (the confirmer is always on), the lease fields
  of `getJobStatus`. **Node 22.12 or newer.**

### Security

- `$batch` parts are authenticated from the envelope token; the transport
  principal without a token is rejected. Owner-scoped entity reads under a
  token return the caller's rows.
- The agent token never reaches the request log: CAP's JSON format prints
  every header and masked only its defaults. `src/cap-log-mask-boot.ts`
  adds `x-agent-token` to `log.mask_headers` as the first import of every
  entry point (the formatter freezes the list on a logger's first use);
  the image config states it too. Rotate tokens issued earlier if the
  container logs were readable by anyone but the operator.
- Rate limits are keyed by grant, then user, then address, 64 keys per
  principal with LRU eviction; new limits on the sponsor actions (120/h)
  and `buildSponsorable` (30/h). Failed basic-auth attempts are throttled
  per address (20 per 15 min, then 429 with `Retry-After`).
- Sponsor policy is resolved when the job runs (`AGENT_GRANT_REVOKED` for a
  revoked grant); an unpinned grant cannot name a sponsor; a wallet facade
  stays warm only for the same user's sessions; admin `WalletSessions` and
  `DisclosureRoles` are read-only; `prepareDocumentProof` resolves own
  properties only and accepts decimal numeric strings only.

### Encryption at rest

- Key ring: `ENCRYPTION_KEYS=id=secret,...` + `ENCRYPTION_KEY_ACTIVE`
  (`ENCRYPTION_KEY` alone = id `1`). Ciphertexts are v2 envelopes (per-row
  DEK under an HKDF-stretched KEK, key id in the AAD); legacy `iv:tag:data`
  still reads. The dev fallback key is random per process.
- Account data keys (`AccountKeys`): private states, contract signing keys
  and sync-state blobs are encrypted under a per-account DEK sealed under
  the ring and under the viewing-key password. `nightgate-rewrap-keys`
  rotates every account without a viewing key and exits 1 while legacy
  rows remain; the boot preflight refuses an unknown key id. Cached DEKs are
  zeroed on disconnect and shutdown, and a resolution in flight at eviction
  time does not repopulate the cache.

### Submission

- Every submit path announces the transaction identifier before it
  broadcasts and persists it as the job's `txHash` first; rejected attempts
  are closed, refunded and taken off the job in one transaction; restart
  recovery fails hash-less `external_execution` rows plainly
  (`PROCESS_RESTART_BEFORE_BROADCAST`).
- Chain evidence is the indexer confirmer's block: `chainBlockHeight`,
  `chainBlockHash`, `indexerTxHash` on job and attempt row, written in one
  transaction and never without a height. Every commit is reorg-safe: each
  rollback increments `SyncState.reorgGeneration` as its first write (one
  atomic `+ 1` that holds the row lock for the whole rollback), a confirmer
  captures the generation before its lookup and refuses the commit when it
  moved. A reorg rollback and `reindexFromHeight` revert every job and
  attempt confirmed at or above the fork by that height, chain-failed
  attempts included. A failure the worker proves directly goes through the
  same lookup or parks as `CHAIN_EXECUTION_FAILED_UNCONFIRMED`.
- Submit failures are classified once in the worker (`pre-mempool-reject`,
  `dust-race`, `transport`, `ambiguous`, `landed-not-applied`, `policy`,
  `causality`, `internal`) and travel the RPC as data (`WorkerSubmitError`);
  both sponsor channels share one decision table
  (`NIGHTGATE_SPONSOR_DUST_RETRIES`). A wait that ended without a reply is
  ambiguous, never resent.
- Unbound sponsoring picks the free dust backing with the most headroom,
  values the notes at the spend's block time and refuses a backing whose
  fresh note no longer covers the fee before proving (three re-selects).
- Job kinds declare their traits in one table (`srv/submission/job-kinds.ts`);
  the heavy, workflow-parent, identifier-keyed and session-bound sets derive
  from it. Expired leases are reclaimed (`NIGHTGATE_JOB_LEASE_TTL_MS`), the
  poller claims rows up to free capacity, the equality/membership/integrity/
  diff workflow parents reconcile.
- Worker rotation drains submitting calls only, bounded by
  `NIGHTGATE_WORKER_DRAIN_MAX_MS`; rotation and shutdown flush every facade
  with an acked save; reads cut by a rotation are repeated once
  (`WORKER_ROTATED`); sync waits and private-state round trips are bounded.

### Crawler

- `Transactions.raw` is a binary value (PostgreSQL-safe; the delta clears
  lossy text values, `reindexFromHeight(0)` restores them). Block timestamps
  come from storage or the `Timestamp.set` inherent, never the wall clock.
  The runtime version rides per block; registry and pallet map are cached
  per `specVersion` and a block is classified with its own runtime's map.
  A missing or invalid runtime version, an unreadable metadata or one that
  lists no pallets fails the block instead of guessing.
- The node provider never stops reconnecting, `stop()` waits for the
  in-flight persist, a failed header lookup during the fork search
  propagates, secondary indexes are created at startup, lock contention is
  recognised by SQLSTATE (40001, 40P01, 55P03, 57014) with a shared retry.

### Structure

- The wallet worker is eleven modules under `srv/midnight/worker/`;
  `wallet-worker.ts` is the composition root. Artifact snapshots live per
  install (`<base>/<install>/<digest>` with holder files).
- One typed config table (`srv/utils/config-table.ts`, 80 keys): uniform
  parsing, every key settable via `cds.requires.nightgate`, the worker reads
  the resolved snapshot from `workerData`, `docs/reference.md` is generated
  (`npm run config:table`) and pinned by a test.
- One witness builder and one hex codec (`src/browser/witnesses.mjs`,
  `hex.mjs`) for server, worker and browser; `npm run check:vault-parity`
  keeps the 16- and 32-slot sources in step; `slotWidth` is 16 or 32.
  Main-thread artifact readers are generation-pinned; a job resolve compares
  the memoised digest instead of re-hashing the prover keys.

### Packaging and operations

- PostgreSQL integration lane (`npm run integration:postgres`), a CI job and
  part of the tag gate (`check:release:full`). `nightgate-schema-delta` needs
  no cds-dk. `check:exports` verifies every `bin`, every manifest circuit's
  verifier/zkir/bzkir in the tarball, and that packed build output has a
  tracked source.
- Image runs as `node`; `.dockerignore` excludes `packages/`, `deploy/`,
  `.github/`; `deploy/contabo/` removed; the compose tag is pinned to the
  package version by a test; `packages/nightgate-tx` publishes only from a
  fresh generated tree; the txbuilder's asset fetch accepts gzip responses.
- `getRuntimeInfo().apiVersion` and a written 0.x API rule;
  `estimateSendNightFee` takes `tokenTypeHex`; `mintShieldedTestToken` runs
  under the heavy cap; bins are linted.

## 0.22.2 - 2026-09-02

Midnight SDK line moved to midnight-js 4.1.1 / compact-js 2.5.1 / ledger-v8
8.1.0 (exact pins) in `@odatano/nightgate` and `@odatano/nightgate-tx` 0.4.5.
No schema change, no circuit change, no action change.

- **One copy of every Midnight package.** midnight-js 4.1.1 routes all its
  ledger, compact-js, compact-runtime, onchain-runtime and platform-js
  imports through the new `@midnight-ntwrk/midnight-js-protocol`, which pins
  ledger-v8 8.1.0, compact-js 2.5.1, compact-runtime 0.16.0 exactly. Both
  packages now pin the same set exactly (midnight-js 4.1.1, compact-js
  2.5.1, ledger-v8 8.1.0, compact-runtime 0.16.0, zkir-v2 2.1.0); a consumer
  on that line dedupes without overrides. Two copies of a wasm-bearing
  package reject each other's objects with messages like `expected instance
  of ContractMaintenanceAuthority`. compact-js 2.5.3 is NOT the target: it
  depends on a ledger-v9 alpha. The 0.22.1 tree itself carried a second
  compact-runtime (0.15.0 nested under compact-js 2.5.0); gone.
- **Zswap offers follow the transcript segment** (upstream, midnight-js
  contracts 4.1.1): shielded outputs, inputs and transients of a contract
  call are placed in the guaranteed or fallible segment according to where
  the contract's transcript claims them, instead of always in segment 0.
  The sponsor's offer check already inspected both `guaranteedOffer` and
  `fallibleOffer`; nothing to change on the NIGHTGATE side.
- **LevelDB private-state backend password** (dev-only opt-in
  `privateStateBackend: 'level'`): midnight-js 4.1.1 validates the storage
  password (16+ characters, three character classes, no runs, no
  sequences); the derived 64-char hex has two classes. `levelStoragePassword`
  re-encodes it deterministically for the level provider only (byte pairs
  joined by `-`, fixed suffix). A level store written before 0.22.2 does not
  open with the new key; the default CAP-DB backend is unaffected.
- **Upstream additions worth knowing:** the indexer provider moved to Apollo
  client 4 and throws typed `IndexerQueryError`/`IndexerDataError`/
  `IndexerSubscriptionDataError` instead of bare `Error`s; midnight-js warns
  on the console when a proof-server or indexer URL uses `http:`/`ws:` to a
  non-loopback host (the compose proof server at `http://proof-server:6300`
  logs it once per provider bundle); `NodeZkConfigProvider` rejects circuit
  ids outside `[a-zA-Z0-9._-]` (the standard-circuit lookups such as
  `midnight/zswap/spend` keep failing over to the wallet SDK's key material
  as before).
- **Sizing note for in-process wasm proving**, measured on the vault's
  `proveDocumentComparison`: k=17 (38.5 MB prover key) peaks at 1.82 GB
  RSS, k=18 (72.9 MB) at 3.45 GB; ~47x the prover key, doubling per k. The
  JS heap stays around 50 MB, the rest is wasm linear memory, which never
  shrinks (a second prove in the same process adds ~46 MB). Two proves in
  one process serialize and peak at the maximum, not the sum. Under
  `provingMode: 'server'` the client still loads the prover key (it travels
  in every `/prove` request) but not the proving working set. Documented in
  `docs/txbuilder.md`.

## 0.22.1 - 2026-08-31

Single-call `before` hooks and self-funded submission, under
`@odatano/nightgate/txbuilder` and `@odatano/nightgate-tx` 0.4.4 alike. No
server behavior change, no schema change, no circuit change.

- **`before` hooks run for single calls**: `buildSponsorable({ call })` (and a
  one-entry `calls`) now invokes the call's `before` hook immediately before
  proving, exactly like a batch entry. Previously the hook was batch-only: a
  single call proved with the witnesses as they stood, and a batch split into
  single-call transactions silently dropped its hooks; an unarmed witness
  holder then proves value 0 with a zero salt, which on an insert-style
  circuit lands as a commitment nobody can open.
- **Self-funded submission** exports on `/txbuilder`, for callers that pay
  their own dust and submit to the node themselves: `submitFinalized`
  (extrinsic encoding over HTTP via `@polkadot/api`, a new optional peer
  dependency; submit over a one-shot WebSocket, the node's HTTP gateway 403s
  bodies over ~14 KB) plus `submitExtrinsic`, `deserializeTransaction`,
  `txIdentifiers`, `probeLanded` (confirm by identifier, reports
  `applied: false` for in-a-block-but-call-failed), `classifyNodeReject`
  (170/171/196 stale dust proof, 138/173 funds, 219-224 sequencing, 117
  malformed), `isPreMempoolReject`, `isTransportFailure` (probe, then resend
  the SAME bytes), `isAlreadyImported` (1013 after a resend = the first send
  reached the pool, confirm by identifier instead of failing), `waitLanded`
  (`probeLanded` in a bounded loop; ANY refused resend can mean the first
  send landed while the indexer lags, so wait for the identifier before
  trusting the reject) and
  `withDustGuard` (dust sub-wallet snapshot before a
  build, restore on a pre-mempool reject). `probeLanded` reads a missing
  transaction result, an HTTP failure or a GraphQL error as unknown (null),
  never as applied; a socket close before the submit reply fails immediately
  as transport instead of waiting out the timeout. Docs: `docs/txbuilder.md`,
  "Self-funded submission"; the packaged README carries the same flow.
- **Image chores**: `.dockerignore` mirrors the `.gitignore` rules for DB
  backups, wallet-state dumps and env files, recursively (`**/.env*` with an
  `.env.example` exception; dockerignore patterns are rooted, so `*.log` and
  `.env.*` never covered subdirectories and a local `COPY . .` build shipped
  operational data); compose default image tag 0.22.1.

## 0.22.0 - 2026-08-30

Custom-token balances, struct circuit arguments, proof request timeout,
same-transaction resend, contract artifacts outside the package, sponsored
zswap offers of a contract's own token. Additive schema migration (one
nullable `AgentGrants` column). No circuit change. `@odatano/nightgate-tx`
0.4.3.

- **`getWalletBalance.shieldedTokens[]`**: every shielded token type other
  than NIGHT with a non-zero balance, `{ tokenType, amount }` (raw 64-hex
  type, atoms). Pairs with `deriveTokenType` and `sendNight(tokenTypeHex)`;
  a contract-minted token was spendable but invisible.
- **Struct circuit arguments** on `submitContractCall` /
  `submitContractCallBatch`: a `contract-info.json` `Struct` parameter
  (`ShieldedCoinInfo`, `QualifiedShieldedCoinInfo`, own structs) is coerced
  field by field with the field's own type, tagged or introspected, nested
  structs included; missing field / non-object / field errors keep the
  `args[i]` prefix. `Vector` / `Maybe` / `Either` still pass through.
- **`proofTimeoutMs`** (cds) / `NIGHTGATE_PROOF_TIMEOUT_MS`: HTTP timeout of
  one proof request in server proving mode, default 300000 (midnight-js'
  default), pinned into the env at init like the proving mode. A proof past
  the timeout failed the job and midnight-js re-requested it up to three
  times. The proof server's `MIDNIGHT_PROOF_SERVER_JOB_TIMEOUT` goes with it.
- **Same-transaction resend on a transport failure**: when the SEND of a
  finalized transaction fails (websocket closed at submit, `1000 Normal
  Closure`, `ECONNRESET`, no reply), the worker asks the indexer for the
  identifier, then hands the SAME transaction back to
  `facade.submitTransaction` (which re-pends the spends):
  `NIGHTGATE_SUBMIT_TRANSPORT_RETRIES` (2), `_BACKOFF_MS` (5 s),
  `NIGHTGATE_SUBMIT_LANDED_PROBE_MS` (30 s). A landed transaction is
  reported as submitted only with ledger result `SUCCESS`; in a block
  but not applied (`FAILURE` / `PARTIAL_SUCCESS`) fails as `TxFailed`
  (fee spent, rebuild). Any refused resend (validity reject, `1013
  Already Imported`) is checked against the indexer before the refusal
  propagates. Transport = socket closed/reset/refused, submit timeouts
  (`TimeoutError`, `timed out`, `no reply`). Every bound submit (deploy/call/batch,
  sends, dust registration, bound sponsoring). Before: the job failed and a
  re-run rebuilt and re-proved the call (live: a 13 min proof twice). Node
  rejects are never resent. `classifySubmissionError` counts the transport
  lines as `NetworkOrTimeout`.
- **Contract artifacts outside the package**: the `registerContract`
  validation probe imports the artifact from a disposable copy next to a
  `node_modules` link to NIGHTGATE's runtime (as the worker's snapshots do),
  so `NIGHTGATE_CONTRACTS_DIR` points at a consumer's own directory without a
  node_modules there. Documented as the supported layout.
- **Sponsored zswap offers, `allowedTokenTypes`**: the sponsor shape check
  refused every non-empty offer, so a token contract's `mint` (minted coin
  to the caller) or `burn` / `receiveShielded` (caller's coin into the
  contract) could never be sponsored although no sponsor value moves.
  Floor `NIGHTGATE_SPONSOR_ALLOWED_TOKEN_TYPES` / policy-file
  `allowedTokenTypes`, grant `createAgentGrant(..., allowedTokenTypes)`
  (new nullable column, effective = floor ∩ grant, the floor must open
  it; empty = no offers, unchanged). With a list, an offer passes iff every
  net change (`deltas`, public per raw token type) is on a listed type and
  never NIGHT, every contract-owned coin belongs to a sponsorable contract,
  and a net change exists or a coin in the offer is owned by a sponsorable
  contract (the ledger drops zero deltas: a zero-net offer says nothing and
  is refused, except when the contract itself received or spent a coin in
  it, which is what a burn looks like: user input, contract transient,
  burn-address output, net zero). User outputs are commitments, so a
  transfer of a listed type between users riding along is accepted by
  design. Entries are raw 64-hex types (`deriveTokenType`); an invalid
  floor entry fails closed (503).
- **txbuilder `proofTimeoutMs`** (`@odatano/nightgate-tx` 0.4.3):
  `createTxBuilder({ provingMode: 'server', proofServerUrl, proofTimeoutMs })`
  passes the HTTP timeout of one proof request to the SDK (default 5 min,
  the same ceiling as the server's). The TTL is stamped after proving.
- Packaging: `files` names the four shipped contracts explicitly
  (`counter`, `attestation-vault`, `attestation-vault-32`,
  `shielded-token`) instead of `contracts/**`, so a foreign directory
  under `contracts/` never reaches the tarball; `.dockerignore` drops
  `scratch/` and those directories from local image builds. Compose:
  image tag 0.22.0, `NIGHTGATE_PROOF_TIMEOUT_MS` passed to the server,
  `MIDNIGHT_PROOF_SERVER_JOB_TIMEOUT` (default 600) to the proof-server
  container, both in `.env.example`. `proofTimeoutMs` in the plugin's
  `cds.schema`; `shieldedTokens` on the client/token-ops return types;
  txbuilder `proofProviderConfig()` exported.
- Docs: `docs/reference.md` (config + env), `docs/actions.md` (struct
  arguments, `shieldedTokens`, sponsored offers), `docs/operations.md`
  (upgrade note, three troubleshooting entries), `docs/txbuilder.md`.

## 0.21.9 - 2026-08-29

Stage-grouped segment order for independent batch calls. No schema change,
no SDK change, no circuit change. `@odatano/nightgate-tx` 0.4.2.

- **`independentCalls`** on `submitContractCallBatch`, the worker's batch op
  and txbuilder `buildSponsorable({ calls })`: the calls past
  `orderedPrefix` share no state and are grouped by execution stage before
  proving (guaranteed-only first, call order within a group).
  `issueFieldPredicateAttestationBatch` sets it itself, with its optional
  in-batch `anchorContentRoot` pinned first. Why: a proof cart is a set of
  claims with distinct keys, and on a grown vault `partitionTranscripts`
  puts the same circuit in different stages for different keys (measured
  on a hosted vault: `proveFieldPredicate` 5.86G
  guaranteed vs 6.05G fallible, budget in between), so call order alone
  failed the causality pre-check on about every second cart while a valid
  order existed. Dependent batches leave the flag unset and keep call
  order, including the fail-fast.
- **Structured refusal.** The pre-check throws `BatchCausalityError`
  (`code: 'BatchCausalityViolation'`, `calls: [{ name, segId, stages }]` in
  apply order) and appends the same list to the message
  (`Stages in apply order: ...`); the txbuilder restores `calls` from the
  message when the SDK wrapper drops the typed error.
- `orderBatchSegments`/`withOrderedBatchSegments`/`runBatchInScope` take
  `{ independentCalls, orderedPrefix }`; `batchCallStages(tx)` exported.

## 0.21.8 - 2026-08-29

txbuilder: wallet sync cost, socket leak, identity. No schema change, no
SDK change, no circuit change. `@odatano/nightgate-tx` 0.4.1.

- **`close()` stopped nothing.** It called `facade.close?.()`; the facade
  has `stop()`, so the call was a no-op and every builder's wallet sync
  (three indexer streams, from genesis) ran until the process exited. Now
  `facade.stop()` plus the public-data provider's sockets:
  `indexerPublicDataProvider` has no close, so the builder hands it a
  tracking `ws` subclass (`trackingWebSocket`) and terminates what it
  opened. Measured (attest, bind:false, fresh seed, wasm): idle CPU with
  the builder open 89-101 %, after `close()` 93 % before / 0 % now; indexer
  sockets 1-2 before / 0 after.
- **`walletSync: false`** on `createTxBuilder` skips `facade.start()`. A
  call that moves no value needs no wallet state to build, prove and sign
  (balancing returns the tx untouched, signing is the keystore alone); a
  value-moving call fails at balancing. Measured against the default: build
  27.7 s vs 24.5 s (proving dominates), event-loop lag p50 7 ms vs 108 ms
  during the build, idle CPU 2 % vs 101 %, identical 5284 bytes. Sponsored
  on preprod from a never-synced seed: 006f31fc4a5831e05dddf3d2598912ff0f7b2fdc4c86f4482646b1a3d87fbf9b8e (66 s incl. dust proof in wasm; verifyAttestationState confirms the caller attester id).
- **`deriveIdentity({ seedHex, networkId?, accountIndex?, attestationSecret? })`**:
  `attesterId`, attestation secret and NIGHT address without a builder or
  the network (~150 ms; was a full `createTxBuilder`). Exported from
  `@odatano/nightgate/txbuilder` and the `nightgate-tx` root.
- Docs: everything the builder does runs on the calling thread; host it in
  a `worker_threads` worker (`docs/txbuilder.md`, slim README, example).

## 0.21.7 - 2026-08-28

Graceful container stop. No schema change, no SDK change.

- Entrypoint runs `exec node /app/node_modules/@sap/cds/bin/serve.js`:
  node is PID 1 and receives SIGTERM, so cds runs its shutdown hooks
  (wallet state flush, worker exit). `exec npx cds-serve` put npm -> sh ->
  node in between and `sh -c` does not forward the signal: every
  `docker stop` ended in SIGKILL after 10 s ("Container failed to exit
  within 10s of kill" in the docker journal), and one recreate raced on the
  kill and left the new container in `Created` (a hosted server, ~10 min
  outage, 2026-08-28 12:54 UTC).
- Compose `nightgate` service: `stop_grace_period: 90s`.
- `test/unit/docker-cds-config.test.ts` pins the entrypoint's exec form and
  LF line endings.

## 0.21.6 - 2026-08-28

Worker GC load from the save tick. No schema change, no SDK change.

- **Save tick 60 s, configurable.** `NIGHTGATE_SAVE_INTERVAL_MS` (default
  60000, min 10000; was a fixed 30 s). Measured on the hosted pool with
  `profileWorker` (0.21.5, three warm facades): 63 scavenges of ~180 ms in a
  20 s window, GC 42 % of the worker, `DustWallet.serialize` the only hot
  path; the dust blob changes with practically every block, so each tick
  re-serialized and pushed multi-MB strings per facade.
- **Worker young generation 128 MB.** `NIGHTGATE_WORKER_YOUNG_GEN_MB`
  (default 128, `0` = V8 default 16 MB, 16..2048) sets
  `resourceLimits.maxYoungGenerationSizeMb` on the wallet worker; the
  old-generation limit still comes from NODE_OPTIONS (verified: a worker with
  only the young size set keeps the inherited `heap_size_limit`).
- Hosted box: the host image's hourly `drop_caches` cron was found and
  disabled (operations note); it explains the hourly IO stalls behind the
  0.21.3 pool incident.

## 0.21.5 - 2026-08-28

`profileWorker` sees both threads and the heap. No schema change, no SDK
change.

- `profileWorker(seconds, dir, thread)`: `thread: 'main'` profiles the CAP
  process's main thread (request handling, state-save pipeline, pollers)
  with the same in-thread profiler; `'worker'` stays the default. Both
  return `heapBefore`/`heapAfter` (used/total/limit/external heap, malloced,
  RSS, ArrayBuffers in MB of that isolate) and `gc` (collections in the
  window, total ms, JSON `byKind`). Shared implementation
  `srv/midnight/cpu-profile.ts`. Measured live: five
  minutes after a sponsored call the hosted worker sampled at GC 77 % /
  idle 14 % with the heap far below its 8 GB limit, and the main thread
  carried a steady 35 % of a core.
- `profileWorker` failures keep their message in production (`$sanitize:
  false`), a 503 no longer reads "Service Unavailable" only.

## 0.21.4 - 2026-08-28

Sponsor pool on one worker thread: the cheap fixes from the sharding
analysis. No schema change, no SDK change.

- **Prewarm serializes catch-up to the tip.** `prewarmFeeSponsorPool` waits
  for each sponsor to reach the chain tip (`walletWaitForSyncedState`) before
  starting the next one, so the first pool member is usable after 1/N of
  the wall clock instead of all N crawling together on the shared thread
  (measured: one wallet alone 113 events/s, three together ~26 each).
  `NIGHTGATE_SPONSOR_PREWARM_SYNC_MS` caps the wait per sponsor (default
  30 min; 0 = build only, the old behaviour); a sponsor still behind is
  logged and the loop moves on.
- **Boot sweep keeps sessions holding a signing key.**
  `closeSessionsFromPreviousProcess` closes viewing-only leftovers only; a
  session upgraded with a mnemonic (a pool member taken out of the config,
  a consumer's custodial wallet) stays active and is rebuilt lazily. Before,
  removing an id from `NIGHTGATE_FEE_SPONSOR_SESSION` and restarting revoked
  its key for good.
- **Idle progress watch.** The worker peeks every facade's dust progress
  every `NIGHTGATE_PROGRESS_WATCH_MS` (default 60 s), refreshes the cached
  `getWalletSyncProgress` snapshot and logs `idle-sync ... behindEvents=`
  while a facade is behind with no job waiting. A far-behind idle wallet no
  longer looks like a hang.
- `getSponsorPoolStatus`: per-sponsor status read cap 45 s (was 20 s;
  `NIGHTGATE_SPONSOR_STATUS_TIMEOUT_MS`). Three warm facades on one thread
  make a read take 5-30 s; 20 s reported healthy sponsors as not warm.
- **Admin `profileWorker(seconds?, dir?)`**: CPU profile of the wallet worker
  thread with the in-thread V8 profiler (`node:inspector` inside the worker,
  1..120 s, worker keeps serving); returns self time by function/file,
  inclusive hot paths and the idle/GC/wasm shares
  (`srv/midnight/cpu-profile-summary.ts`), writes the raw `.cpuprofile` for
  DevTools. Reference point: a warm facade at tip idles > 90 % (local
  measurement: 8 % of the worker for one facade, dust serialisation + GC).

## 0.21.3 - 2026-08-28

CAP connection pool under load. No schema change, no SDK change.

- **`features.use_generic_pool` defaults to true** (`src/cap-pool-default.ts`,
  applied at plugin registration; an explicit host value stays). CAP's
  built-in pool (`@cap-js/db-service` 3.0.x, `generic-pool.js` `#dispense`)
  loses a connection whenever it dispenses one to a request that already
  timed out: with the kind default of 1 s the pool emptied on
  a hosted server after a night of checkpoint stalls and every request
  failed with `Pool resource could not be acquired` (2026-08-28 04:25 UTC).
  `generic-pool` (new dependency) does not have the defect; the repro is
  pinned against the installed db-service in `test/unit/cap-db-pool.test.ts`.
- Standalone image, PostgreSQL: `requires.db.pool` = max 20, acquire 30 s,
  destroy 5 s, idle 60 s, eviction 60 s, testOnBorrow; `requires.db.client`
  `connectionTimeoutMillis` 10 s (`docker/cds-config.mjs`; CAP's
  `cds_requires_db_pool_*` env vars override). Compose `nightgate-postgres`:
  `shared_buffers=1GB max_wal_size=4GB checkpoint_timeout=15min
  wal_buffers=64MB`.

## 0.21.2 - 2026-08-27

Sponsored deploys under a circuit floor. No schema change, no SDK change.

- Calls on a contract deployed under a grant (`deployedContracts`) are
  exempt from `allowedCircuits`: the effective policy carries the grant's
  deployed addresses as `ownContracts`, the sponsor command passes them
  through and the worker's shape check skips the circuit list for a call
  on one of them. The contract list and the byte ceiling still apply. On a
  server with `NIGHTGATE_SPONSOR_ALLOWED_CIRCUITS` (or a policy file with
  `allowedCircuits`) the deploy used to land and every follow-up call was
  refused with `circuit '<name>' is not sponsorable` (a hosted server,
  `counter.increment`, 2026-08-27).

## 0.21.1 - 2026-08-27

PostgreSQL in the standalone image. No schema change, no SDK change.

- **`NIGHTGATE_DB_URL`.** `postgres://…` selects PostgreSQL in the container
  (`docker/cds-config.mjs` builds the CDS config; unit-tested); the schema is
  deployed with `cds deploy` on every boot (additive evolution),
  `NIGHTGATE_DB_DEPLOY=never` skips it. Without the URL the SQLite path is
  unchanged. Compose gains a `postgres:16-alpine` under `--profile postgres`
  (`NIGHTGATE_PG_PASSWORD`).
- **`nightgate-db-migrate`** (`scripts/migrate-sqlite-to-postgres.mjs`):
  copies every persisted entity of the loaded model from a SQLite file into
  a deployed, empty PostgreSQL database through CAP (0/1 -> boolean, JSON
  columns as text, views skipped; `.texts` and CAP's own tables such as
  `cds_outbox_Messages` included), rows streamed via the statement iterator
  in batches of 500 (flat memory on large indexer databases), integers read
  as BigInt (`Integer64` exact; a `Decimal` SQLite already holds as a REAL
  beyond 2^53 aborts, `scripts/migrate-values.mjs`), source tables the model
  does not define are listed and abort with rows unless `--ignore-unknown`,
  per-table row-count check, `--dry-run`, `--force`; the `SyncState`
  singleton a previous boot wrote is replaced. Needs `@cap-js/postgres` +
  `better-sqlite3` in a plugin host (named in the error when missing).
  Documented invocation: `docker compose run --rm --no-deps nightgate migrate
  --from /data/nightgate.db` (same volume, network and env as the service).
  `migrate` mode branches off before the server checks: it needs only
  `NIGHTGATE_DB_URL` (`cds-config.mjs --db-only`, no `ENCRYPTION_KEY`, no
  HTTP password) and waits for the PostgreSQL listener
  (`NIGHTGATE_DB_WAIT_SECONDS`, default 60, validated 1..86400, per-attempt
  socket timeout capped at the time left) before `cds deploy`.
- `NIGHTGATE_DB_URL` `?sslmode=`: `disable`, `require` (TLS unverified) or
  `verify-full` (chain + hostname, `sslrootcert=<pem>`); `allow`/`prefer`/
  `verify-ca` cannot be honoured exactly by node-postgres and refuse, as do
  unknown modes.
- Compose: no `:?` required variables anymore. `NIGHTGATE_PG_PASSWORD` broke
  the SQLite quickstart (compose interpolates before profile selection),
  `ENCRYPTION_KEY`/`NIGHTGATE_HTTP_PASSWORD` broke `up proof-server`; the
  containers refuse to start on an empty value instead (entrypoint,
  `cds-config.mjs`, postgres image). Image `migrate` mode runs deploy + migration as a
  one-off container (`docker run --rm ... <image> migrate --from
  /data/nightgate.db`).
- Compose default image tag 0.21.1.

## 0.21.0 - 2026-08-25

Runtime contract registration, per-grant sponsor policy, sponsored deploys,
generation-pinned artifacts, honest 503/sync/dust reporting. Additive schema
migration (six nullable `AgentGrants` columns, `ContractRegistrations`
table). No vault redeploy, no circuit change. `@odatano/nightgate-tx` 0.4.0.

- **Runtime contract registration.** Admin `registerContract` /
  `unregisterContract` / `listContracts`. Paths must lie inside
  `NIGHTGATE_CONTRACTS_DIR` (several roots, canonical, relative paths tried
  under each); module validated in a disposable worker thread, verifier keys
  and `zkir/` directory required; persisted in `ContractRegistrations`,
  reloaded at boot, pinned by generation digest; register/unregister per
  name serialised. Config contracts are the immutable floor (409).
- **Sponsor policy per grant.** `createAgentGrant(allowedContracts,
  allowedCircuits)`; effective policy of a token call = platform floor ∩
  grant (absent grant list = floor, empty floor = grant, empty intersection
  = `403 SPONSOR_POLICY_EMPTY` at admission). Revoking the grant removes its
  reach.
- **Sponsor policy file.** `NIGHTGATE_SPONSOR_POLICY_FILE`: JSON
  `{ allowedContracts, allowedCircuits, allowDeploy }`, re-read per sponsored
  call behind an mtime cache, replaces the env lists while set. Invalid or
  missing file: last good policy, else `503 SPONSOR_POLICY_UNAVAILABLE`; a
  missing file is logged once.
- **Sponsored deploys.** Grant `allowDeploy` + `maxDeploys` (lifetime,
  default 1, `deploysUsed`); floor `NIGHTGATE_SPONSOR_ALLOW_DEPLOY` or policy
  file `allowDeploy`. Shape check admits one `ContractDeploy` per
  transaction under `NIGHTGATE_SPONSOR_MAX_DEPLOY_BYTES` (40960); maintenance
  updates refused. Budget reserved at the submit-intent in one DB
  transaction with the `PendingSubmissions` row (`actionType: DEPLOY`,
  `deployed`, `deployReservation` in `submitIntentData`) and the job
  transition (`reportBroadcastOn`). Rejected attempt: row closed, refund,
  hash cleared in one transaction (`reportSubmissionRejectedOn`); if that
  cannot commit, the job parks under `REJECTED_ATTEMPT_BOOKKEEPING_PENDING`
  and `settleRejectedSponsorAttempts` re-runs the bookkeeping each
  reconciliation tick (job ends `SPONSOR_ATTEMPT_REJECTED`). Chain-failed
  deploys keep their reservation. Landed address recorded in
  `AgentGrants.deployedContracts`, added to the effective policy after the
  intersection; the reconciliation finalizer records it on both the crawler
  and the indexer-confirmer path.
- **txbuilder.** `buildDeploySponsorable({ initialPrivateState,
  constructorArgs, witnesses, bind })` returns the deploy transaction and
  `contractAddress` (exactly one deploy action required).
  `buildSponsorable({ calls, witnesses })` batches on any contract under one
  shared witnesses object (per-call `before` hooks; the vault family may omit
  it). `createTxBuilder({ zkConfigDir })` uses local `keys/` + `zkir/`
  (directories, verifier key per circuit, prover key + bzkir per circuit to
  prove); default `circuits` = circuits of `contractClass`, else the vault's
  set. `ZkAssetResult.source` (`remote` | `local`), `describeLocalZkAssets`,
  `readDeployAddress`. `@odatano/nightgate-tx` 0.4.0.
- **Artifact generations.** Digest (`srv/submission/artifact-digest.ts`)
  over module bytes, `privateStateId`, non-default slot width, prover and
  verifier keys, zkir, and module format (`moduleFormat:commonjs` section for
  CommonJS only; 0.20 digests of CommonJS artifacts accepted as legacy, ESM
  digests unchanged). Worker verifies the digest on disk, materialises an
  immutable snapshot `NIGHTGATE_ARTIFACT_SNAPSHOT_DIR/<install>/<pid>/<digest>/
  {module/artifact.mjs|.cjs,keys,zkir}` (temp build, verify, rename;
  `node_modules` link for bare imports; foreign `node_modules` = refuse) and
  imports class and assets from it only. Scaffold and zk/proving provider
  caches bounded by `NIGHTGATE_WORKER_GENERATION_CACHE` (8); snapshots
  released with their generation, dead-process roots and snapshots older
  than `NIGHTGATE_ARTIFACT_SNAPSHOT_TTL_DAYS` (14) swept at first use;
  indexer WebSocket client shared per endpoint. Worker rotation after
  `NIGHTGATE_WORKER_MAX_GENERATIONS` (32, 0 = never): admission closed
  (`WORKER_ROTATING`, retried by the client), in-flight calls complete,
  clean exit, respawn on next call; `getWorkerStatus().rotationCount`,
  metric `wallet_worker_rotations`. Main process imports no artifact for
  jobs (`resolveContract(name, digest, { compile: true })` only on request).
- **Retryable 503s.** `JOB_ADMISSION_BUSY`, `WALLET_SYNCING` and retryable
  submission classifications keep `error.code` and message under
  `NODE_ENV=production` (`$sanitize: false`) and set `Retry-After`, also on
  `registerForDustGeneration`, `deregisterFromDustGeneration`, `sendNight`.
- **Sync progress.** `getWalletSyncProgress`: `stale`, `staleSeconds`
  (`NIGHTGATE_SYNC_PROGRESS_STALE_S`, 60), `lastProgressAt`, prewarm
  `jobId`/`jobStatus`, `restoredFromSnapshot`, `snapshotSavedAt`,
  `facadeBuildStartedAt`, `facadeBuiltAt`; INFO line RESTORED/COLD START
  under `nightgate:facade`. Facade origins dropped with the worker.
- **Prewarm bound.** Fails on no `appliedIndex` progress for
  `NIGHTGATE_PREWARM_STALL_MS` (10 min, also when the wallet state cannot be
  read); absolute ceiling `NIGHTGATE_PREWARM_SYNC_TIMEOUT_MS` (12 h).
- **Dust race.** `1010/170` and `1010/196` are one retryable classification
  (`srv/submission/dust-race.ts`, `transient: "dust-race"`); bound
  deploy/call/batch paths rebuild-retry before a txHash exists
  (`NIGHTGATE_DUST_RACE_RETRIES` 2, `NIGHTGATE_DUST_RACE_BACKOFF_MS` 5 s).
- **Dust registration.** `registerForDustGeneration` returns `changed`,
  `reason` (`already-registered` | `no-night-utxos`, from the full coin
  set), `requestedReceiver`, `dustReceiverAddress` only when applied,
  `totalNightUtxos`, `registeredUtxosBefore`, `registeredUtxosAfter`,
  `settled`, `consolidated`, `message` (`NIGHTGATE_DUST_REGISTER_SETTLE_MS`,
  90 s).
- **Misc.** Compose default image tag 0.21.0; snapshot copies the module's
  source map with rebased `sourceRoot`; worker client
  `RegisterDustGenerationOutcome` type; `sponsored-deploy:e2e` lane;
  `burst-sponsor:e2e` takes `NIGHTGATE_AGENT_TOKEN`.

## 0.20.0 - 2026-08-24

Monitoring surface. What a dashboard or a scraper needs was already known
inside the process and unreachable from outside. Additive, with one migration.

- **Plain status routes.** `getMetrics()` builds Prometheus text and CAP wraps
  it as `{"value": "# HELP ..."}`, which no scraper parses; a container probe
  cannot express `/api/v1/indexer/getReadiness()` either. The same payloads are
  now served as `text/plain` and plain JSON from the same code
  (`srv/monitoring/status.ts`), and ready answers 200 or 503.

  They mount during CAP's bootstrap, BEFORE its authentication middlewares, so
  they are **fail-closed**: nothing mounts until an operator sets
  `NIGHTGATE_STATUS_TOKEN` (bearer, constant-time compare) or
  `NIGHTGATE_STATUS_ROUTES=public`. And they are **namespaced** under
  `/nightgate` (`NIGHTGATE_STATUS_ROUTES_PREFIX`): CAP registers its own
  `/health` right after that event, so a generic path would let a NIGHTGATE
  database problem decide an unrelated service's health.
- **`getRuntimeInfo()`**: version, network, proving mode, and two artifact
  digests per registered contract. `artifactDigest` is the generation this
  process loaded, `currentDigest` what is on disk now; a mismatch is exactly
  the state where every write job fails the generation guard until restart.
  Memoised behind a stat fingerprint (365 ms to 12.8 ms).
- **`getWorkerStatus()`**: wallet worker health, exit history included. The
  per-facade list is admin-only (it names the wallets this process holds); the
  count is not. Residency comes from the facade registry and is dropped when
  the worker exits, so a pool restored at the tip is neither under- nor
  over-reported.
- **`getSponsorPoolStatus()`**: fee-sponsor pool health in one call.
  `dustNotes` is the parallelism and counts FREE notes only. It is not
  `registeredNightUtxos`, the sponsor's own NIGHT registered for dust
  generation: generation is delegable, so a foreign wallet pointing its NIGHT
  here grows the notes while the own count stays put (measured, 3 to 14).
  Never builds a cold facade, and not grantable to agent tokens.
- **`getJobStats()`** on the admin service, aggregating in SQL rather than over
  every row of the window.
- **Readiness includes initialisation.** A process whose `initialize()` bailed
  answered ready:true whenever the crawler was disabled. It now requires
  `initialized` AND a non-offline mode, and a failed submission bootstrap
  counts as a failed initialisation rather than a warning.
- **A worker crash and a planned stop are told apart.** Both drop facade
  residency, since a facade lives in the worker. A crash then keeps the storage
  passphrases that state-saves the worker already delivered still need, because
  it cannot be waited on; a planned stop drains those saves and releases the
  passphrases, so a `shutdown()` plus re-initialise in one process does not
  leave credentials of closed sessions referenced.
- **One session-expiry rule** (`srv/utils/session-expiry.ts`), replacing nine
  bare date comparisons that each had to remember the platform-sponsor
  exemption. Facade eviction uses it too.
- **Registered contracts with witnesses can be deployed.** An unknown contract
  got an empty witness object, and a Compact constructor checks every declared
  name, so anything with a witness died before the deploy started. The
  fallback is now a stub that satisfies the check and throws when a circuit
  reaches for it.
- **Job admission survives a busy database.** Five attempts over ~14 s instead
  of three over 5.5 s, and an exhausted budget answers 503 ("nothing was
  written, retry") instead of a bare 500. A workflow whose earlier step is
  already on chain escalates to `reconciliation_required` rather than failing,
  and does so conservatively when the child state cannot be read either.
- **Optional `label` on wallet sessions**, settable at `connectWallet`.
  Cosmetic, never used for lookup or authorisation.
- **The image health-checks NIGHTGATE, not just its HTTP port**
  (`docker/healthcheck.mjs`); a 401 or an unexpected 404 is a failure.

**Migration:** `WalletSessions` gains `label`. Run `nightgate-schema-delta`
before upgrading; the entrypoint only deploys a schema when the database file
does not exist. A 0.19 database keeps the server offline with the missing
column named, rather than failing on the first `connectWallet`.

No SDK release: nothing under `packages/`, `src/txbuilder`, `src/browser` or
`src/sdk` changed.

## Earlier releases

0.1.0 to 0.19.0: [docs/changelog-0.x.md](docs/changelog-0.x.md).
