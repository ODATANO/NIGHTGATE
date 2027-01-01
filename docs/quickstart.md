# Quickstart

From `npm ci` to a wallet-signed transaction, run from a clone of this repository.

## Prerequisites

- Node.js 22.12 or later
- A Midnight node and indexer. Mainnet needs your own or hosted ones in `NIGHTGATE_NODE_URL` and `NIGHTGATE_INDEXER_HTTP_URL`, see [self-hosted.md](self-hosted.md).
- For wallet operations: a 24-word BIP39 mnemonic, for example from [Lace](https://www.lace.io/)

## 1. Index blocks

`.env` in the repository root (gitignored, never commit a real seed):

```env
NIGHTGATE_NETWORK=mainnet
NIGHTGATE_NODE_URL=ws://<node-host>:9944
NIGHTGATE_INDEXER_HTTP_URL=http://<indexer-host>:8088/api/v4/graphql
ENCRYPTION_KEY=<output of openssl rand -hex 32>
```

```bash
npm ci
npm run deploy
npm start
```

`npm run deploy` creates the tables in `db/midnight.db`. Run it once: on SQLite a second run creates every table anew, and the index is gone. After an upgrade use the step in [operations.md](operations.md#schema-upgrades).

`npm start` builds the server and runs it. Started this way the server checks no credentials. It therefore listens on `127.0.0.1` only, and no other machine reaches it. [A server others reach](#a-server-others-reach) shows the other way.

The crawler catches up from block 1 on the first run and resumes afterwards. Block 0 has no events and is not indexed. Once the log shows `Live subscription active`:

```bash
curl "http://localhost:4004/odata/v4/midnight-indexer/getSyncStatus()"
curl "http://localhost:4004/odata/v4/midnight/Blocks?\$top=5&\$orderby=height desc"
```

## 2. Connect a wallet

Add the wallet to `.env`. `NIGHTGATE_CRAWLER_ENABLED=false` leaves CPU and memory to the wallet worker.

```env
NIGHTGATE_CRAWLER_ENABLED=false
LACE_VIEWING_KEY=<64 hex>
LACE_MNEMONIC="word1 word2 ... word24"
```

The running server derives the viewing key of a mnemonic. `viewingKey` of the answer is the value for `LACE_VIEWING_KEY`:

```bash
curl -X POST http://localhost:4004/odata/v4/midnight/deriveWalletInfo \
  -H "Content-Type: application/json" \
  -d '{ "mnemonic": "word1 word2 ... word24" }'
```

A first wallet sync needs several GB of heap. Stop the server of step 1 and start it with `serve:sync`, the same server with a 12 GB heap:

```bash
npm run serve:sync
```

In a second terminal:

```bash
npm run sync:start
```

It calls `connectWallet` and `connectWalletForSigning` and prints the session id. The wallet then syncs in the worker. A first sync takes long. Later runs resume from the saved state. Watch it with `getWalletSyncProgress(sessionId)` until `caughtUp` is true, then:

```bash
curl "http://localhost:4004/odata/v4/midnight/getWalletBalance(sessionId='<session>')"
```

## 3. Send a transaction

Mainnet submission is off by default, because the transaction spends real NIGHT and DUST. Until it is on, an action that submits answers 403. Set `NIGHTGATE_ALLOW_MAINNET_SUBMISSION=true`, or `cds.requires.nightgate.allowMainnetSubmission` to `true` in `package.json` or `.cdsrc.json`.

The wallet needs DUST. Estimate the fee first and compare it with `dustBalance`:

```bash
curl "http://localhost:4004/odata/v4/midnight/estimateSendTokenFee(sessionId='<session>',receiverAddress='mn_addr1...',amount='1000000')"
```

Send NIGHT:

```bash
curl -X POST http://localhost:4004/odata/v4/midnight/sendToken \
  -H "Content-Type: application/json" \
  -d '{ "sessionId": "<session>", "receiverAddress": "mn_addr1...", "amount": "1000000" }'
```

The answer is `{ "jobId": "...", "status": "pending", "deduplicated": false }`. Poll `getJobStatus` until `status` is `succeeded`. `result` holds the `txId`.

```bash
curl "http://localhost:4004/odata/v4/midnight/getJobStatus(jobId='<job>',sessionId='<session>')"
```

Deploy a contract:

```bash
curl -X POST http://localhost:4004/odata/v4/midnight/deployContract \
  -H "Content-Type: application/json" \
  -d '{ "contractName": "counter", "sessionId": "<session>", "initialPrivateState": {} }'
```

The job's `result` carries `txId`, `txHash` and `contractAddress`. `npm run deploy:e2e` runs connect, prewarm, dust registration and deploy end to end.

## Contracts

The contracts are npm dependencies, registered in `cds.requires.nightgate.contracts` with one `{ "package": "..." }` entry each: `@odatano/contract-counter`, `-attestation-vault`, `-attestation-vault-32`, `-token-factory`, `-holder-registry`. `counter` is the example contract of this guide. The development profile also registers `@odatano/contract-shielded-token`, a token the test runs mint. Sources: [NIGHTGATE-CONTRACTS](https://github.com/ODATANO/NIGHTGATE-CONTRACTS).

The packages ship verifier keys and zkir but no prover keys. The first deploy or call of a contract fetches them. `NIGHTGATE_ZK_ASSET_URL` overrides the source. For a server that will run without outbound access, run `node scripts/fetch-contract-keys.mjs <contract>` once while the machine is still online.

## Proving

- Default: wasm in-process. A proof costs tens of seconds to minutes of worker CPU.
- Production: `docker compose -f docker/docker-compose.yml up -d proof-server` and `NIGHTGATE_PROOF_SERVER_URL=http://localhost:6300`. A proof-server URL selects server proving. `NIGHTGATE_PROVING_MODE` overrides.

## A server others reach

A server for other machines checks credentials. Run the production profile with basic auth, as the image does. In that profile the server does not read `.env`, so the first line puts its variables into the shell:

```bash
set -a; . ./.env; set +a
export NODE_ENV=production NIGHTGATE_HTTP_PASSWORD=<password> NIGHTGATE_HTTP_ROLES=admin
export NIGHTGATE_DB_PATH=db/midnight.db
CDS_CONFIG="$(node docker/cds-config.mjs)" npm run serve:sync
```

The user is `nightgate` unless `NIGHTGATE_HTTP_USER` names another. Basic auth is plain text without TLS, so put a TLS reverse proxy in front. With `NIGHTGATE_DB_URL` the server uses PostgreSQL, see [docker.md](docker.md).

## Next

- [docker.md](docker.md): the container image
- [actions.md](actions.md): actions and functions
- [operations.md](operations.md): scripts, own indexer, troubleshooting
- [reference.md#configuration](reference.md#configuration): configuration
