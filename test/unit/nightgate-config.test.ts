/** The helpers of srv/utils/nightgate-config.ts without a booted server: invalid network, empty config, settings from the environment only. */

import {
    DEFAULT_NETWORK,
    getConfiguredNightgateNetwork,
    getConfiguredNightgateNodeUrl,
    getConfiguredNightgateCrawlerNodeUrl,
    isNightgateConfigured,
    isSelfServiceGranteeRegistrationAllowed,
    mainnetSubmissionBlockReason,
    normalizeNightgateNetwork,
    resolveNightgateRuntimeConfig,
    resolveOverrideIndexerEndpoints,
    VALID_NIGHTGATE_NETWORKS,
    isCloseSessionsOnRestartEnabled,
    resolveSubmissionEndpoints,
    resolveEffectiveProvingMode,
    deriveIndexerWsUrl,
    DEFAULT_INDEXER_URLS,
    missingEndpointsMessage,
    type NightgateConfig
} from '../../srv/utils/nightgate-config';
import { configNumber } from '../../srv/utils/config';

const ENV_KEYS = [
    'NIGHTGATE_NETWORK',
    'NIGHTGATE_NODE_URL',
    'NIGHTGATE_CRAWLER_NODE_URL',
    'NIGHTGATE_PRIVATE_STATE_BACKEND',
    'NIGHTGATE_CRAWLER_FETCH_CONCURRENCY',
    'NIGHTGATE_CRAWLER_RPC_BATCH_SIZE',
    'NIGHTGATE_CRAWLER_SUPPLEMENT_MAX_BPS',
    'NIGHTGATE_CRAWLER_INDEXER_URL',
    'NIGHTGATE_CRAWLER_ENABLED',
    'NIGHTGATE_ALLOW_SELF_SERVICE_GRANTEE_REGISTRATION',
    'NIGHTGATE_ALLOW_MAINNET_SUBMISSION',
    'NIGHTGATE_CLOSE_SESSIONS_ON_RESTART',
    'NIGHTGATE_INDEXER_HTTP_URL',
    'NIGHTGATE_INDEXER_WS_URL',
    'NIGHTGATE_PROOF_SERVER_URL',
    'NIGHTGATE_ZK_CONFIG_BASE'
] as const;

beforeEach(() => {
    for (const k of ENV_KEYS) vi.stubEnv(k, undefined);
});

describe('normalizeNightgateNetwork', () => {
    it('passes valid networks through unchanged', () => {
        expect(normalizeNightgateNetwork('preprod')).toEqual({ network: 'preprod' });
        expect(normalizeNightgateNetwork('stagenet')).toEqual({ network: 'stagenet' });
        expect(normalizeNightgateNetwork('undeployed')).toEqual({ network: 'undeployed' });
    });

    it('reports invalidNetwork and falls back to DEFAULT_NETWORK for unknown values', () => {
        const result = normalizeNightgateNetwork('martian-net');
        expect(result.network).toBe(DEFAULT_NETWORK);
        expect(result.invalidNetwork).toBe('martian-net');
        // A name of the SDK that the server has no network for is invalid too.
        expect(normalizeNightgateNetwork('testnet')).toEqual({ network: DEFAULT_NETWORK, invalidNetwork: 'testnet' });
        expect(VALID_NIGHTGATE_NETWORKS).toEqual(['preview', 'preprod', 'mainnet', 'stagenet', 'undeployed']);
    });

    it('returns DEFAULT_NETWORK with no invalidNetwork for undefined input', () => {
        expect(normalizeNightgateNetwork(undefined)).toEqual({ network: DEFAULT_NETWORK });
    });

    it('defaults to mainnet', () => {
        expect(DEFAULT_NETWORK).toBe('mainnet');
    });
});

describe('isNightgateConfigured', () => {
    it('returns false for undefined config', () => {
        expect(isNightgateConfigured(undefined)).toBe(false);
    });

    it('returns true when a network is set', () => {
        expect(isNightgateConfigured({ network: 'undeployed' })).toBe(true);
    });

    it('returns false for a bare empty object', () => {
        expect(isNightgateConfigured({})).toBe(false);
    });
});

describe('getConfigured* helpers', () => {
    it('reads network/nodeUrl/crawlerNodeUrl from env first, config second', () => {
        vi.stubEnv('NIGHTGATE_NETWORK', 'mainnet');
        vi.stubEnv('NIGHTGATE_NODE_URL', 'wss://env.example/');
        vi.stubEnv('NIGHTGATE_CRAWLER_NODE_URL', 'wss://env.crawler/');
        const config = { network: 'preprod', nodeUrl: 'wss://cfg/', crawler: { nodeUrl: 'wss://cfg.crawler/' } };
        expect(getConfiguredNightgateNetwork(config)).toBe('mainnet');
        expect(getConfiguredNightgateNodeUrl(config)).toBe('wss://env.example/');
        expect(getConfiguredNightgateCrawlerNodeUrl(config)).toBe('wss://env.crawler/');
    });

    it('falls back to config when env is unset', () => {
        const config = { network: 'preprod', nodeUrl: 'wss://cfg/', crawler: { nodeUrl: 'wss://cfg.crawler/' } };
        expect(getConfiguredNightgateNetwork(config)).toBe('preprod');
        expect(getConfiguredNightgateNodeUrl(config)).toBe('wss://cfg/');
        expect(getConfiguredNightgateCrawlerNodeUrl(config)).toBe('wss://cfg.crawler/');
    });

    it('returns undefined when neither env nor config provides a value', () => {
        expect(getConfiguredNightgateNetwork({})).toBeUndefined();
        expect(getConfiguredNightgateNodeUrl({})).toBeUndefined();
        expect(getConfiguredNightgateCrawlerNodeUrl({})).toBeUndefined();
    });
});

describe('isSelfServiceGranteeRegistrationAllowed', () => {
    it('defaults to DISABLED (secure default)', () => {
        expect(isSelfServiceGranteeRegistrationAllowed()).toBe(false);
        expect(isSelfServiceGranteeRegistrationAllowed({})).toBe(false);
    });

    it('config true opts in explicitly', () => {
        expect(isSelfServiceGranteeRegistrationAllowed({ allowSelfServiceGranteeRegistration: true })).toBe(true);
    });

    it('config false stays disabled', () => {
        expect(isSelfServiceGranteeRegistrationAllowed({ allowSelfServiceGranteeRegistration: false })).toBe(false);
    });

    it('env var overrides config (falsy spellings disable, truthy enables)', () => {
        for (const v of ['false', '0', 'no', 'off', 'FALSE']) {
            vi.stubEnv('NIGHTGATE_ALLOW_SELF_SERVICE_GRANTEE_REGISTRATION', v);
            expect(isSelfServiceGranteeRegistrationAllowed({ allowSelfServiceGranteeRegistration: true })).toBe(false);
        }
        vi.stubEnv('NIGHTGATE_ALLOW_SELF_SERVICE_GRANTEE_REGISTRATION', 'true');
        expect(isSelfServiceGranteeRegistrationAllowed({ allowSelfServiceGranteeRegistration: false })).toBe(true);
    });
});

describe('mainnetSubmissionBlockReason', () => {
    it('refuses mainnet until the operator turns submission on, by config or environment', () => {
        expect(mainnetSubmissionBlockReason({ network: 'mainnet' })).toMatch(/real NIGHT and DUST.*NIGHTGATE_ALLOW_MAINNET_SUBMISSION=true/);
        expect(mainnetSubmissionBlockReason({ network: 'mainnet', allowMainnetSubmission: true })).toBeNull();
        vi.stubEnv('NIGHTGATE_ALLOW_MAINNET_SUBMISSION', 'true');
        expect(mainnetSubmissionBlockReason({ network: 'mainnet' })).toBeNull();
        vi.stubEnv('NIGHTGATE_ALLOW_MAINNET_SUBMISSION', 'false');
        expect(mainnetSubmissionBlockReason({ network: 'mainnet', allowMainnetSubmission: true })).not.toBeNull();
    });

    it('never blocks another network', () => {
        expect(mainnetSubmissionBlockReason({ network: 'preprod' })).toBeNull();
    });
});

describe('isCloseSessionsOnRestartEnabled', () => {
    it('defaults ON: leaked handles from a dead process are the common case', () => {
        expect(isCloseSessionsOnRestartEnabled()).toBe(true);
        expect(isCloseSessionsOnRestartEnabled({})).toBe(true);
    });

    it('config false opts out for consumers holding session ids across restarts', () => {
        expect(isCloseSessionsOnRestartEnabled({ closeSessionsOnRestart: false })).toBe(false);
    });

    it('env var overrides config in both directions', () => {
        for (const v of ['false', '0', 'no', 'off', 'FALSE']) {
            vi.stubEnv('NIGHTGATE_CLOSE_SESSIONS_ON_RESTART', v);
            expect(isCloseSessionsOnRestartEnabled({ closeSessionsOnRestart: true })).toBe(false);
        }
        vi.stubEnv('NIGHTGATE_CLOSE_SESSIONS_ON_RESTART', 'true');
        expect(isCloseSessionsOnRestartEnabled({ closeSessionsOnRestart: false })).toBe(true);
    });
});

describe('resolveNightgateRuntimeConfig', () => {
    it('parses NIGHTGATE_CRAWLER_FETCH_CONCURRENCY / RPC_BATCH_SIZE env vars when present and positive', () => {
        vi.stubEnv('NIGHTGATE_CRAWLER_FETCH_CONCURRENCY', '7');
        vi.stubEnv('NIGHTGATE_CRAWLER_RPC_BATCH_SIZE', '42');
        const { crawlerConfig } = resolveNightgateRuntimeConfig({ network: 'preprod' });
        expect(crawlerConfig.fetchConcurrency).toBe(7);
        expect(crawlerConfig.rpcBatchSize).toBe(42);
    });

    it('parses NIGHTGATE_CRAWLER_SUPPLEMENT_MAX_BPS and otherwise leaves the config value alone', () => {
        vi.stubEnv('NIGHTGATE_CRAWLER_SUPPLEMENT_MAX_BPS', '1');
        expect(resolveNightgateRuntimeConfig({ network: 'preprod' }).crawlerConfig.supplementBlocksPerSecond).toBe(1);
        vi.stubEnv('NIGHTGATE_CRAWLER_SUPPLEMENT_MAX_BPS', undefined);
        const { crawlerConfig } = resolveNightgateRuntimeConfig({
            network: 'preprod',
            crawler: { supplementBlocksPerSecond: 5 }
        });
        expect(crawlerConfig.supplementBlocksPerSecond).toBe(5);
    });

    it('gives the supplement pass its own indexer only when asked, the submission indexer otherwise', () => {
        const shared = resolveNightgateRuntimeConfig({ network: 'preprod' });
        expect(shared.crawlerConfig.indexerUrl).toBe(shared.submissionEndpoints.indexerHttpUrl);

        const fromConfig = resolveNightgateRuntimeConfig({
            network: 'preprod',
            crawler: { indexerUrl: 'http://private-idx:8088/api/v4/graphql' }
        });
        expect(fromConfig.crawlerConfig.indexerUrl).toBe('http://private-idx:8088/api/v4/graphql');
        expect(fromConfig.submissionEndpoints.indexerHttpUrl).toBe(shared.submissionEndpoints.indexerHttpUrl);

        vi.stubEnv('NIGHTGATE_CRAWLER_INDEXER_URL', 'http://env-idx:8088/api/v4/graphql');
        const fromEnv = resolveNightgateRuntimeConfig({
            network: 'preprod',
            crawler: { indexerUrl: 'http://private-idx:8088/api/v4/graphql' }
        });
        expect(fromEnv.crawlerConfig.indexerUrl).toBe('http://env-idx:8088/api/v4/graphql');
    });

    it('ignores non-numeric / non-positive env tuning values', () => {
        vi.stubEnv('NIGHTGATE_CRAWLER_FETCH_CONCURRENCY', 'banana');
        vi.stubEnv('NIGHTGATE_CRAWLER_RPC_BATCH_SIZE', '0');
        const { crawlerConfig } = resolveNightgateRuntimeConfig({
            network: 'preprod',
            crawler: { fetchConcurrency: 3, rpcBatchSize: 25 }
        });
        expect(crawlerConfig.fetchConcurrency).toBe(3);
        expect(crawlerConfig.rpcBatchSize).toBe(25);
    });

    it('disables the crawler for every word the flag parser reads as false', () => {
        for (const val of ['false', '0', 'no', 'OFF']) {
            vi.stubEnv('NIGHTGATE_CRAWLER_ENABLED', val);
            const { crawlerConfig } = resolveNightgateRuntimeConfig({ network: 'preprod' });
            expect(crawlerConfig.enabled).toBe(false);
        }
    });

    it('enables the crawler for every word the flag parser reads as true, over a config that disables it', () => {
        for (const val of ['true', '1', 'yes', 'ON']) {
            vi.stubEnv('NIGHTGATE_CRAWLER_ENABLED', val);
            const { crawlerConfig } = resolveNightgateRuntimeConfig({ network: 'preprod', crawler: { enabled: false } });
            expect(crawlerConfig.enabled, val).toBe(true);
        }
    });

    it('flags an invalid configured network', () => {
        const result = resolveNightgateRuntimeConfig({ network: 'martian-net' });
        expect(result.network).toBe(DEFAULT_NETWORK);
        expect(result.invalidNetwork).toBe('martian-net');
    });

    it('defaults crawlerNodeUrl to nodeUrl when not separately configured', () => {
        const { crawlerNodeUrl } = resolveNightgateRuntimeConfig({ network: 'preprod', nodeUrl: 'wss://shared/' });
        expect(crawlerNodeUrl).toBe('wss://shared/');
    });

    it('resolves the undeployed local standalone network to localhost endpoints', () => {
        const resolved = resolveNightgateRuntimeConfig({ network: 'undeployed' });
        expect(resolved.network).toBe('undeployed');
        expect(resolved.invalidNetwork).toBeUndefined();
        // node defaults to the local standalone :9944 (not the preprod relay)
        expect(resolved.nodeUrl).toBe('ws://127.0.0.1:9944');
        expect(resolved.submissionEndpoints.indexerHttpUrl).toContain('127.0.0.1:8088');
        expect(resolved.submissionEndpoints.indexerWsUrl).toContain('127.0.0.1:8088');
    });

    it('resolves mainnet to nothing built in, never to another network\'s endpoints', () => {
        const resolved = resolveNightgateRuntimeConfig({ network: 'mainnet' });
        expect(resolved.nodeUrl).toBe('');
        expect(resolved.submissionEndpoints.indexerHttpUrl).toBe('');
        expect(resolved.submissionEndpoints.indexerWsUrl).toBe('');
        const own = resolveNightgateRuntimeConfig({ network: 'mainnet', nodeUrl: 'ws://node:9944', indexerHttpUrl: 'http://idx:8088/api/v4/graphql' });
        expect(own.nodeUrl).toBe('ws://node:9944');
        expect(own.submissionEndpoints.indexerWsUrl).toBe('ws://idx:8088/api/v4/graphql/ws');
    });

    it('honours an explicit nodeUrl override even on undeployed', () => {
        const { nodeUrl } = resolveNightgateRuntimeConfig({ network: 'undeployed', nodeUrl: 'ws://host.docker.internal:9944' });
        expect(nodeUrl).toBe('ws://host.docker.internal:9944');
    });
});

describe('deriveIndexerWsUrl', () => {
    it('maps http(s) to ws(s) and appends /ws', () => {
        expect(deriveIndexerWsUrl('https://indexer.preprod.midnight.network/api/v4/graphql'))
            .toBe('wss://indexer.preprod.midnight.network/api/v4/graphql/ws');
        expect(deriveIndexerWsUrl('http://localhost:8088/api/v4/graphql'))
            .toBe('ws://localhost:8088/api/v4/graphql/ws');
    });

    it('tolerates trailing slashes', () => {
        expect(deriveIndexerWsUrl('http://my-idx/graphql///')).toBe('ws://my-idx/graphql/ws');
    });

    it('keeps a single /ws on a WebSocket input and the query after it', () => {
        expect(deriveIndexerWsUrl('wss://h/api/v4/graphql/ws')).toBe('wss://h/api/v4/graphql/ws');
        expect(deriveIndexerWsUrl('https://h/api/v0?project_id=x')).toBe('wss://h/api/v0/ws?project_id=x');
        expect(deriveIndexerWsUrl('wss://idx.example/api/v0?project_id=t')).toBe('wss://idx.example/api/v0/ws?project_id=t');
    });

    it('reproduces every built-in default pairing', () => {
        for (const { http, ws } of Object.values(DEFAULT_INDEXER_URLS)) {
            expect(deriveIndexerWsUrl(http)).toBe(ws);
        }
    });
});

describe('resolveSubmissionEndpoints indexer ws derivation', () => {
    it('derives the ws url when only the http url is overridden (env)', () => {
        vi.stubEnv('NIGHTGATE_INDEXER_HTTP_URL', 'http://local-idx:8088/api/v4/graphql');
        const eps = resolveSubmissionEndpoints('preprod', {});
        expect(eps.indexerHttpUrl).toBe('http://local-idx:8088/api/v4/graphql');
        expect(eps.indexerWsUrl).toBe('ws://local-idx:8088/api/v4/graphql/ws');
    });

    it('derives the ws url when only the http url is overridden (config)', () => {
        const eps = resolveSubmissionEndpoints('preprod', { indexerHttpUrl: 'https://my-idx/graphql' });
        expect(eps.indexerWsUrl).toBe('wss://my-idx/graphql/ws');
    });

    it('an explicit ws override still wins over derivation', () => {
        const eps = resolveSubmissionEndpoints('preprod', {
            indexerHttpUrl: 'https://my-idx/graphql',
            indexerWsUrl: 'wss://elsewhere/subscriptions'
        });
        expect(eps.indexerWsUrl).toBe('wss://elsewhere/subscriptions');
    });

    it('keeps the per-network default pair when nothing is overridden', () => {
        const eps = resolveSubmissionEndpoints('preview', {});
        expect(eps.indexerHttpUrl).toBe(DEFAULT_INDEXER_URLS.preview!.http);
        expect(eps.indexerWsUrl).toBe(DEFAULT_INDEXER_URLS.preview!.ws);
    });

    it('puts /ws after the path of a configured indexer URL and keeps its query', () => {
        const eps = resolveSubmissionEndpoints('preprod', { indexerHttpUrl: 'https://indexer.example.com/api/v4/graphql?token=abc' });
        expect(eps.indexerWsUrl).toBe('wss://indexer.example.com/api/v4/graphql/ws?token=abc');
    });

    it('has no built-in endpoints for preprod and mainnet: empty, and a message that names both settings', () => {
        for (const network of ['preprod', 'mainnet'] as const) {
            const eps = resolveSubmissionEndpoints(network, {});
            expect(eps.indexerHttpUrl).toBe('');
            expect(eps.indexerWsUrl).toBe('');
            expect(resolveNightgateRuntimeConfig({ network }).nodeUrl).toBe('');
            const message = missingEndpointsMessage(network, '', '');
            expect(message).toMatch(/NIGHTGATE_NODE_URL/);
            expect(message).toMatch(/NIGHTGATE_INDEXER_HTTP_URL/);
            expect(message).toMatch(/your own node and indexer, no token needed/);
            expect(message).toMatch(new RegExp(`hosted ones for ${network} with the access token in the URL`));
        }
        expect(missingEndpointsMessage('preprod', 'wss://node', '')).toMatch(/^network "preprod".*NIGHTGATE_INDEXER_HTTP_URL/);
        expect(missingEndpointsMessage('preprod', 'wss://node', '')).not.toMatch(/NIGHTGATE_NODE_URL/);
        expect(missingEndpointsMessage('preprod', 'wss://node', 'https://idx/graphql')).toBeNull();
        for (const network of ['preview', 'undeployed'] as const) {
            expect(missingEndpointsMessage(network, resolveNightgateRuntimeConfig({ network }).nodeUrl, resolveSubmissionEndpoints(network, {}).indexerHttpUrl)).toBeNull();
        }
        // a local network names no hosted service
        expect(missingEndpointsMessage('undeployed', '', 'http://localhost:8088/api/v4/graphql')).toMatch(/^network "undeployed" has no built-in node: set NIGHTGATE_NODE_URL.*See docs\/self-hosted\.md\.$/);
        expect(missingEndpointsMessage('undeployed', '', '')).not.toMatch(/hosted ones/);
    });
});

describe('resolveOverrideIndexerEndpoints (cross-network verify indexer endpoints)', () => {
    it('falls back to the built-in public defaults for the override network', () => {
        const eps = resolveOverrideIndexerEndpoints('preview', {});
        expect(eps.indexerHttpUrl).toBe(DEFAULT_INDEXER_URLS.preview!.http);
        expect(eps.indexerWsUrl).toBe(DEFAULT_INDEXER_URLS.preview!.ws);
    });

    it('prefers cds.requires.nightgate.networks[<network>] over defaults', () => {
        const eps = resolveOverrideIndexerEndpoints('preprod', {
            networks: { preprod: { indexerHttpUrl: 'http://my-idx', indexerWsUrl: 'ws://my-idx' } }
        });
        expect(eps.indexerHttpUrl).toBe('http://my-idx');
        expect(eps.indexerWsUrl).toBe('ws://my-idx');
    });

    it('derives the ws endpoint when the networks entry sets only the http url', () => {
        const eps = resolveOverrideIndexerEndpoints('preprod', {
            networks: { preprod: { indexerHttpUrl: 'http://my-idx' } }
        });
        expect(eps.indexerHttpUrl).toBe('http://my-idx');
        expect(eps.indexerWsUrl).toBe('ws://my-idx/ws');
    });

    it('ignores top-level indexer config and NIGHTGATE_INDEXER_* env vars (they belong to the configured network)', () => {
        vi.stubEnv('NIGHTGATE_INDEXER_HTTP_URL', 'http://configured-net-only');
        vi.stubEnv('NIGHTGATE_INDEXER_WS_URL', 'ws://configured-net-only');
        const eps = resolveOverrideIndexerEndpoints('mainnet', {
            indexerHttpUrl: 'http://also-configured-net-only',
            indexerWsUrl: 'ws://also-configured-net-only'
        });
        // mainnet has no built-in indexer: nothing configured for it means no indexer, not the configured network's
        expect(eps.indexerHttpUrl).toBe('');
        expect(eps.indexerWsUrl).toBe('');
    });
});

describe('NIGHTGATE_PROOF_TIMEOUT_MS', () => {
    const proofTimeoutMs = (config?: NightgateConfig) => configNumber('NIGHTGATE_PROOF_TIMEOUT_MS', config);

    test('defaults to the midnight-js 5 min proof request timeout', () => {
        expect(proofTimeoutMs(undefined)).toBe(300_000);
        expect(proofTimeoutMs({})).toBe(300_000);
    });

    test('proofTimeoutMs from the cds config, invalid values ignored', () => {
        expect(proofTimeoutMs({ proofTimeoutMs: 7_200_000 })).toBe(7_200_000);
        expect(proofTimeoutMs({ proofTimeoutMs: '900000' })).toBe(900_000);
        expect(proofTimeoutMs({ proofTimeoutMs: 0 })).toBe(300_000);
        expect(proofTimeoutMs({ proofTimeoutMs: 'soon' })).toBe(300_000);
    });

    test('NIGHTGATE_PROOF_TIMEOUT_MS wins over the config', () => {
        vi.stubEnv('NIGHTGATE_PROOF_TIMEOUT_MS', '1200000');
        expect(proofTimeoutMs({ proofTimeoutMs: 7_200_000 })).toBe(1_200_000);
        vi.stubEnv('NIGHTGATE_PROOF_TIMEOUT_MS', 'x');
        expect(proofTimeoutMs({ proofTimeoutMs: 7_200_000 })).toBe(7_200_000);
    });
});

describe('resolveEffectiveProvingMode', () => {

    test('defaults to wasm when nothing is configured (fully public zero-config)', () => {
        expect(resolveEffectiveProvingMode(undefined)).toBe('wasm');
        expect(resolveEffectiveProvingMode({})).toBe('wasm');
    });

    test('an explicitly configured proof server selects server mode', () => {
        expect(resolveEffectiveProvingMode({ proofServerUrl: 'http://proof:6300' })).toBe('server');
        vi.stubEnv('NIGHTGATE_PROOF_SERVER_URL', 'http://proof-env:6300');
        expect(resolveEffectiveProvingMode({})).toBe('server');
    });

    test('NIGHTGATE_PROVING_MODE wins over the proof-server heuristic, case-insensitively', () => {
        vi.stubEnv('NIGHTGATE_PROOF_SERVER_URL', 'http://proof-env:6300');
        vi.stubEnv('NIGHTGATE_PROVING_MODE', ' WASM ');
        expect(resolveEffectiveProvingMode({})).toBe('wasm');
        vi.stubEnv('NIGHTGATE_PROVING_MODE', 'server');
        expect(resolveEffectiveProvingMode(undefined)).toBe('server');
    });

    test('an unknown mode value falls through to the proof-server heuristic', () => {
        vi.stubEnv('NIGHTGATE_PROVING_MODE', 'gpu');
        expect(resolveEffectiveProvingMode({})).toBe('wasm');
        expect(resolveEffectiveProvingMode({ proofServerUrl: 'http://proof:6300' })).toBe('server');
    });
});
