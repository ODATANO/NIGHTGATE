// Checks that the Midnight SDK provider factories accept the argument shapes srv/midnight/providers.ts uses. No network calls.
// Run: node scripts/integration-test-providers.mjs

import WebSocket from 'ws';
import { indexerPublicDataProvider } from '@midnightntwrk/midnight-js-indexer-public-data-provider';
import { httpClientProofProvider }   from '@midnightntwrk/midnight-js-http-client-proof-provider';
import { NodeZkConfigProvider }      from '@midnightntwrk/midnight-js-node-zk-config-provider';
import { createRequire } from 'node:module';
import { finish, ok } from './lib/checks.mjs';

const { deriveIndexerWsUrl } = createRequire(import.meta.url)('../srv/utils/indexer-url.js');

// 1. zkConfigProvider, constructor takes a directory string
const zkConfigProvider = new NodeZkConfigProvider('/tmp/managed/test');
ok('NodeZkConfigProvider construct', zkConfigProvider != null);
ok('NodeZkConfigProvider.directory', zkConfigProvider.directory != null);

// 2. publicDataProvider, (httpUrl, wsUrl, optionalWsImpl); nothing is dialed here, so any well-formed URL does
const indexerHttpUrl = process.env.NIGHTGATE_INDEXER_HTTP_URL || 'http://127.0.0.1:8088/api/v4/graphql';
const publicDataProvider = indexerPublicDataProvider(
    indexerHttpUrl,
    process.env.NIGHTGATE_INDEXER_WS_URL || deriveIndexerWsUrl(indexerHttpUrl),
    WebSocket
);
ok('indexerPublicDataProvider', publicDataProvider != null);

// 3. proofProvider, (url, zkConfigProvider)
const proofProvider = httpClientProofProvider('http://localhost:6300', zkConfigProvider);
ok('httpClientProofProvider', proofProvider != null);

finish('All provider constructors accept the shapes srv/midnight/providers.ts uses.');
