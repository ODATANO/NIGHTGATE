// A midnight-js PublicDataProvider that reads the chain through the NIGHTGATE API, for a builder that never submits itself.

import { createRequire } from 'node:module';
import { connect } from '../sdk/client.mjs';

const require = createRequire(import.meta.url);
const { bareHex } = require('../../srv/utils/hex-patterns.js');
const { deriveIndexerWsUrl } = require('../../srv/utils/indexer-url.js');
const { indexerQuery, IndexerHttpError, IndexerQueryError } = require('../../srv/utils/indexer-graphql.js');

/** The client behind `api`: a connected `connect()` client, or the options to create one. */
export function apiClientFor(api) {
    if (api && typeof api.contractStateAt === 'function' && typeof api.transactionByTxId === 'function') return api;
    if (api && typeof api === 'object' && api.baseUrl) return connect(api);
    throw new Error('api must be the options for connect() ({ baseUrl, agentToken, ... }) or a connected client');
}

const GATEWAY_KEY = /^oda_[0-9a-f]{40}$/i;

/** The gateway's indexer lane for `connect()` options with a gateway key (`oda_…`), the key in the query string; null otherwise. */
export function gatewayIndexerUrls(api) {
    const baseUrl = api?.baseUrl;
    const token = api?.token;
    if (typeof baseUrl !== 'string' || typeof token !== 'string' || !GATEWAY_KEY.test(token)) return null;
    const http = new URL(`${baseUrl.replace(/\/+$/, '')}/indexer/api/v4/graphql`);
    http.searchParams.set('key', token);
    return { indexerHttpUrl: http.toString(), indexerWsUrl: deriveIndexerWsUrl(http.toString()) };
}

/** The indexer a wallet syncs from: the two URLs given, else the gateway's lane for `api`. `who` names the caller in the error. */
export function indexerUrlsFor(opts, who) {
    const { indexerHttpUrl, indexerWsUrl } = opts ?? {};
    if (indexerHttpUrl && indexerWsUrl) return { indexerHttpUrl, indexerWsUrl };
    const lane = gatewayIndexerUrls(opts?.api);
    if (!lane) throw new Error(`${who}: indexerHttpUrl and indexerWsUrl are required, or api as the connect() options with a gateway key (token: oda_…), which syncs through the gateway`);
    return lane;
}

/**
 * Asks the indexer for its newest block once, before a wallet starts to sync from it. The wallet SDK waits on an indexer that does not answer without an error.
 */
export async function assertIndexerAnswers(indexerHttpUrl, who) {
    try {
        await indexerQuery(indexerHttpUrl, '{ block { height } }', { timeoutMs: 10_000 });
    } catch (e) {
        // It answered and speaks GraphQL, so the wallet can talk to it.
        if (e instanceof IndexerQueryError) return;
        const why = e instanceof IndexerHttpError
            ? `HTTP ${e.status}${e.detail ? `: ${e.detail}` : ''}`
            : e?.name === 'TimeoutError' ? 'no answer within 10 s' : [e?.cause?.code, e?.message ?? String(e)].filter(Boolean).join(' ');
        throw new Error(`${who}: no indexer answers at ${new URL(indexerHttpUrl).host} (${why}); pass indexerHttpUrl and indexerWsUrl of a running indexer, or api with a gateway key`, { cause: e });
    }
}

/** The wallet facade's submission service for a builder that never submits. Nothing is dialed. */
export function buildOnlySubmissionService() {
    return () => ({
        submitTransaction: async () => { throw new Error('this builder never submits: hand the built transaction to a sponsor'); },
        close: async () => undefined
    });
}

// The SDK's status names for the server's result status.
const TX_STATUS = { SUCCESS: 'SucceedEntirely', PARTIAL_SUCCESS: 'FailFallible', FAILURE: 'FailEntirely' };

const toBytes = (base64) => new Uint8Array(Buffer.from(base64, 'base64'));

function heightOf(config) {
    if (config == null) return null;
    if (config.type === 'blockHeight') return Number(config.blockHeight);
    throw new Error(`the NIGHTGATE API serves contract state by block height, not by ${String(config.type)}`);
}

// The ledger that wrote a transaction decodes it. Each one is loaded with the first record of its era.
const LEDGERS = { v8: () => import('@midnightntwrk/ledger-v8'), v9: () => import('@midnightntwrk/ledger-v9') };

/** The identifiers of a sealed transaction, and the one the SDK names a deploy by: the one at the position of the contract's action. */
async function deployIdentifiers(sealed, address) {
    const { Transaction } = await LEDGERS[sealed.era]();
    const tx = sealed.deserialize({ [sealed.era]: Transaction });
    const identifiers = Array.from(tx.identifiers(), String);
    if (identifiers.length === 0) throw new Error(`the ledger transaction of the deploy of contract ${address} carries no identifier`);
    const actions = [...(tx.intents ?? [])].sort(([a], [b]) => a - b).flatMap(([, intent]) => intent.actions);
    const position = actions.findIndex((action) => action.address === bareHex(address));
    // A transaction with fewer identifiers than actions has none at that position. Any identifier names the transaction.
    return { identifiers, txId: identifiers[position] ?? identifiers[0] };
}

const notInBuildOnly = (method) => () => {
    throw new Error(`${method} is not available: this builder reads the chain through the NIGHTGATE API and never submits itself`);
};

// `mjTypes` seals the served bytes for the SDK. `mjUtils` and `mjProtocol` name the ledger that wrote a state or a record.
// `protocolVersion` dates a read when the server names no block: the version at which ledger 9 starts on the chain.
// `maxLagBlocks`: a state further behind the chain is refused. `stateRetryMs`: how long a 429, 502, 503 or 504 of stateAt is retried.
export function apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion, pollMs = 2_000, watchTimeoutMs = 120_000, maxLagBlocks = 60, stateRetryMs = 120_000 }) {
    if (!client) throw new Error('apiPublicDataProvider: client is required');
    if (!mjTypes?.SerializedContractState?.fromBytes || !mjTypes?.LedgerTransaction?.fromBytes) throw new Error('apiPublicDataProvider: mjTypes module (midnight-js-types) is required');
    if (!mjUtils?.ledgerVersionOfContractState || !mjUtils?.ledgerVersionOfLedgerParameters) throw new Error('apiPublicDataProvider: mjUtils module (midnight-js-utils) is required');
    if (!mjProtocol?.versionOfRecord) throw new Error('apiPublicDataProvider: mjProtocol module (midnight-js-protocol) is required');
    if (!(Number.isInteger(protocolVersion) && protocolVersion > 0)) throw new Error('apiPublicDataProvider: protocolVersion must be a positive integer');

    const contractStateOf = (base64) => {
        const raw = toBytes(base64);
        return mjTypes.SerializedContractState.fromBytes(mjUtils.ledgerVersionOfContractState(raw), raw);
    };
    const ledgerParametersOf = (base64) => {
        const raw = toBytes(base64);
        return mjTypes.SerializedLedgerParameters.fromBytes(mjUtils.ledgerVersionOfLedgerParameters(raw), raw);
    };
    if (!(Number.isInteger(maxLagBlocks) && maxLagBlocks >= 0)) throw new Error('apiPublicDataProvider: maxLagBlocks must be a non-negative integer');
    if (!(Number.isInteger(stateRetryMs) && stateRetryMs >= 0)) throw new Error('apiPublicDataProvider: stateRetryMs must be a non-negative integer');

    // 503: the server's indexer has not reached the newest action yet. 429: its indexer budget is used up.
    // 502 and 504: its indexer or the way to it failed. A read changes nothing, so asking again is safe.
    const RETRIED = new Set([429, 502, 503, 504]);
    async function stateWithRetry(address, height, retryMs = stateRetryMs) {
        const deadline = Date.now() + retryMs;
        for (;;) {
            try {
                return await client.contractStateAt({ contractAddress: address, height });
            } catch (err) {
                const status = Number(err?.status);
                if (!RETRIED.has(status) || Date.now() >= deadline) throw err;
                const waitMs = Number(err?.retryAfterSeconds) > 0 ? Number(err.retryAfterSeconds) * 1000 : pollMs;
                await new Promise(r => setTimeout(r, Math.min(waitMs, Math.max(0, deadline - Date.now()))));
            }
        }
    }

    async function snapshotAt(address, height, retryMs) {
        const snapshot = await stateWithRetry(address, height, retryMs);
        if (snapshot?.coveredHeight != null && snapshot.chainHeight != null) {
            const lag = Number(snapshot.chainHeight) - Number(snapshot.coveredHeight);
            if (lag > maxLagBlocks) {
                throw new Error(`the NIGHTGATE server's contract states end at block ${snapshot.coveredHeight}, the chain is at ${snapshot.chainHeight} (${lag} blocks behind, allowed ${maxLagBlocks}); a build on this state could fail on chain, retry later or raise maxLagBlocks`);
            }
        }
        return snapshot;
    }

    const need = (snapshot, field, address) => {
        if (snapshot[field] == null) {
            throw new Error(`the NIGHTGATE server knows no ${field} for contract ${address} at height ${snapshot.height}; it needs crawler.indexerSupplement or a reachable indexer`);
        }
        return snapshot[field];
    };

    async function waitFor(what, read) {
        const deadline = Date.now() + watchTimeoutMs;
        for (;;) {
            const found = await read(Math.max(0, deadline - Date.now()));
            if (found) return found;
            if (Date.now() >= deadline) throw new Error(`${what} not indexed by the NIGHTGATE server within ${watchTimeoutMs}ms`);
            await new Promise(r => setTimeout(r, pollMs));
        }
    }

    // midnight-js pins the newest block first and then reads states by its hash, so the provider keeps hash -> height.
    // The newest pin reads the server's current state, which needs no indexer and is the state at that block.
    const blockHeights = new Map();
    let latestPin = null;
    const noBlockYet = () => new Error('apiPublicDataProvider: the NIGHTGATE server has no indexed block yet; building through { api } needs a server whose crawler runs');
    async function readBlock(height) {
        if (typeof client.blockAt !== 'function') throw new Error('apiPublicDataProvider: the client cannot read blocks (no blockAt)');
        const block = await client.blockAt(height);
        return block?.hash ? block : null;
    }
    async function blockAt(height) {
        const block = await readBlock(height);
        if (!block) return null;
        // midnight-js passes the hash on as the circuit's parent block hash: 64 hex characters, no prefix.
        const info = { hash: bareHex(block.hash), height: Number(block.height), protocolVersion: Number(block.protocolVersion ?? protocolVersion) };
        blockHeights.set(info.hash, info);
        if (height == null) latestPin = info.hash;
        return info;
    }
    const heightAt = (config) => {
        if (config?.type !== 'blockHash') return heightOf(config);
        const hash = bareHex(config.blockHash);
        if (hash === latestPin) return null;
        const known = blockHeights.get(hash);
        if (known === undefined) throw new Error(`the NIGHTGATE API reads by height; block ${config.blockHash} was not handed out by queryBlock`);
        return known.height;
    };

    // A read is dated by the block it was pinned to, when one was handed out. The bytes carry the era that wrote them.
    const datedBy = (config) => (config?.type === 'blockHash' ? blockHeights.get(bareHex(config.blockHash))?.protocolVersion : undefined) ?? protocolVersion;

    const contractState = async (address, config, retryMs) => {
        const snapshot = await snapshotAt(address, heightAt(config), retryMs);
        if (!snapshot?.state) return null;
        return {
            protocolVersion: datedBy(config),
            contractState: contractStateOf(snapshot.state),
            // The SDK refuses a call without them and names the reason, so a read that needs none stays possible.
            ...(snapshot.ledgerParameters ? { ledgerParameters: ledgerParametersOf(snapshot.ledgerParameters) } : {})
        };
    };

    return {
        queryContractState: contractState,

        async queryLatestProtocolVersion() {
            // Reads without pinning: a pin moved here would send the next read by hash to a block the operation did not choose.
            const block = await readBlock(null);
            if (!block) throw noBlockYet();
            return Number(block.protocolVersion ?? protocolVersion);
        },

        async queryBlock(config) {
            if (config?.type === 'blockHash') {
                heightAt(config);
                const hash = bareHex(config.blockHash);
                return { hash, ...blockHeights.get(hash) };
            }
            const height = heightOf(config);
            const block = await blockAt(height);
            if (!block && height == null) throw noBlockYet();
            return block;
        },

        async queryZSwapAndContractState(address, config) {
            const snapshot = await snapshotAt(address, heightAt(config));
            if (!snapshot?.state) return null;
            const ledgerParameters = ledgerParametersOf(need(snapshot, 'ledgerParameters', address));
            return {
                protocolVersion: datedBy(config),
                contractState: contractStateOf(snapshot.state),
                // The bytes of a zswap state name no ledger. It belongs to the ledger of its block's parameters.
                zswapChainState: mjTypes.SerializedZswapChainState.fromBytes(ledgerParameters.era, toBytes(need(snapshot, 'zswapState', address))),
                ledgerParameters
            };
        },

        async queryDeployContractState(address) {
            const deploy = await client.contractDeploy(address);
            if (!deploy) return null;
            const read = await contractState(address, { type: 'blockHeight', blockHeight: deploy.blockHeight });
            return read && Number.isInteger(deploy.protocolVersion) ? { ...read, protocolVersion: deploy.protocolVersion } : read;
        },

        async watchForDeployTxData(address) {
            const deploy = await waitFor(`the deploy of contract ${address}`, () => client.contractDeploy(address));
            const tx = await client.ledgerTransaction(deploy.txHash ?? deploy.extrinsicHash);
            if (!tx) throw new Error(`the NIGHTGATE server holds no ledger transaction for the deploy of contract ${address}`);
            const deployVersion = Number.isInteger(deploy.protocolVersion) ? deploy.protocolVersion : protocolVersion;
            const era = mjProtocol.versionOfRecord({ protocolVersion: deployVersion });
            const sealed = mjTypes.LedgerTransaction.fromBytes(era, 'Finalized', toBytes(tx));
            return {
                era,
                tx: sealed,
                status: TX_STATUS[deploy.status] ?? deploy.status ?? undefined,
                // The server hands out no identifiers, so they are read from the transaction itself.
                ...(await deployIdentifiers(sealed, address)),
                txHash: deploy.txHash ?? deploy.extrinsicHash,
                blockHeight: deploy.blockHeight,
                blockHash: deploy.blockHash,
                blockTimestamp: deploy.blockTimestamp,
                blockAuthor: null,
                indexerId: 0,
                protocolVersion: deployVersion,
                segmentStatusMap: undefined,
                unshielded: { created: [], spent: [] }
            };
        },

        // A watch retries those answers for its whole timeout, not only for stateRetryMs.
        watchForContractState: (address) => waitFor(`the state of contract ${address}`, (left) => contractState(address, undefined, left)),

        queryContractEvents: notInBuildOnly('queryContractEvents'),
        rawContractStateObservable: notInBuildOnly('rawContractStateObservable'),
        watchForTxData: notInBuildOnly('watchForTxData'),
        queryUnshieldedBalances: notInBuildOnly('queryUnshieldedBalances'),
        watchForUnshieldedBalances: notInBuildOnly('watchForUnshieldedBalances'),
        contractStateObservable: notInBuildOnly('contractStateObservable'),
        unshieldedBalancesObservable: notInBuildOnly('unshieldedBalancesObservable')
    };
}
