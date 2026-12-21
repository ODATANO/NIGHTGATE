/** The PublicDataProvider over the API in src/txbuilder/api-provider.mjs: which read answers which SDK call.
 *  The server client and the record types are stubs. txbuilder-real-sdk.test.ts checks the records against the real SDK. */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@midnightntwrk/ledger-v8', () => ({ Transaction: class V8Transaction {} }));
vi.mock('@midnightntwrk/ledger-v9', () => ({ Transaction: class V9Transaction {} }));

const importProvider = () => import('../../src/txbuilder/api-provider.mjs' as string);

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const ADDRESS = 'ab'.repeat(32);

/** Sealed records as plain objects, so the test can see which bytes went into which type. */
const sealed = (kind: string) => ({ fromBytes: (era: string, raw: Uint8Array) => ({ kind, era, text: Buffer.from(raw).toString('utf8') }) });
const mjTypes = {
    SerializedContractState: sealed('contract'),
    SerializedZswapChainState: sealed('zswap'),
    SerializedLedgerParameters: sealed('params'),
    LedgerTransaction: { fromBytes: (era: string, stage: string, raw: Uint8Array) => sealedTx(era, stage, Buffer.from(raw).toString('utf8')) }
};
/** The decoded deploy: its identifiers and its actions by segment. Each test may set its own. */
let decoded: { identifiers: string[]; intents: Map<number, { actions: Array<{ address: string }> }> };
const deployDecoded = () => ({ identifiers: ['id0', 'id1'], intents: new Map([[1, { actions: [{ address: ADDRESS }] }]]) });
function sealedTx(era: string, stage: string, text: string) {
    const tx = { era, stage, text };
    // Not enumerable, so a test compares the handle by its bytes alone.
    Object.defineProperty(tx, 'deserialize', {
        value: (decoders: Record<string, unknown>) => {
            if (!decoders[era]) throw new Error(`no decoder for ${era}`);
            return { identifiers: () => decoded.identifiers, intents: decoded.intents };
        }
    });
    return tx;
}
const V9 = 2_000_000;
const V8 = 1_000_300;
// Bytes that start with `v8` count as written by ledger 8, everything else as ledger 9.
const eraOfBytes = (raw: Uint8Array) => (Buffer.from(raw).toString('utf8').startsWith('v8') ? 'v8' : 'v9');
const mjUtils = { ledgerVersionOfContractState: eraOfBytes, ledgerVersionOfLedgerParameters: eraOfBytes };
const mjProtocol = { versionOfRecord: ({ protocolVersion }: { protocolVersion: number }) => (protocolVersion < V9 ? 'v8' : 'v9') };
const stateRead = (state: string, params: string) => ({ protocolVersion: V9, contractState: { kind: 'contract', era: 'v9', text: state }, ledgerParameters: { kind: 'params', era: 'v9', text: params } });

function fakeClient(over: Record<string, any> = {}) {
    return {
        contractStateAt: vi.fn(async () => ({ contractAddress: ADDRESS, height: 12, state: b64('s12'), zswapState: b64('z12'), ledgerParameters: b64('p12'), blockHash: '0xb12' })),
        transactionByTxId: vi.fn(async () => null),
        contractDeploy: vi.fn(async () => ({ extrinsicHash: '0xdeploy', blockHeight: 7, blockHash: '0xb7', status: 'SUCCESS', failedSegments: [] })),
        ledgerTransaction: vi.fn(async () => b64('tx')),
        ...over
    };
}

describe('apiPublicDataProvider: contract state', () => {
    it('retries a 429, 502, 503 or 504 of stateAt and gives up after stateRetryMs', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const behind = Object.assign(new Error('the indexer has not reached the action'), { status: 503 });
        const budget = Object.assign(new Error('indexer budget'), { status: 429, retryAfterSeconds: 0 });
        const upstream = Object.assign(new Error('indexer could not serve the contract state: fetch failed'), { status: 502 });
        const timeout = Object.assign(new Error('gateway timeout'), { status: 504 });
        const ok = { contractAddress: ADDRESS, height: 12, state: b64('s12'), zswapState: b64('z12'), ledgerParameters: b64('p12'), blockHash: '0xb12' };
        const contractStateAt = vi.fn().mockRejectedValueOnce(behind).mockRejectedValueOnce(budget)
            .mockRejectedValueOnce(upstream).mockRejectedValueOnce(timeout).mockResolvedValueOnce(ok);
        const provider: any = apiPublicDataProvider({ client: fakeClient({ contractStateAt }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 1 });
        expect(await provider.queryContractState(ADDRESS)).toEqual(stateRead('s12', 'p12'));
        expect(contractStateAt).toHaveBeenCalledTimes(5);

        const always = vi.fn(async () => { throw behind; });
        const impatient: any = apiPublicDataProvider({ client: fakeClient({ contractStateAt: always }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 1, stateRetryMs: 20 });
        await expect(impatient.queryContractState(ADDRESS)).rejects.toBe(behind);
        const refused = Object.assign(new Error('forbidden'), { status: 403 });
        const once = vi.fn(async () => { throw refused; });
        await expect((apiPublicDataProvider({ client: fakeClient({ contractStateAt: once }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 1 }) as any).queryContractState(ADDRESS)).rejects.toBe(refused);
        expect(once).toHaveBeenCalledTimes(1);
    });

    it('watchForContractState retries a 503 for its whole timeout, past stateRetryMs', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const behind = Object.assign(new Error('the indexer has not reached the action'), { status: 503 });
        const ok = { contractAddress: ADDRESS, height: 12, state: b64('s12'), zswapState: b64('z12'), ledgerParameters: b64('p12'), blockHash: '0xb12' };
        let calls = 0;
        const started = Date.now();
        const contractStateAt = vi.fn(async () => {
            calls++;
            if (Date.now() - started < 60) throw behind;
            return ok;
        });
        const provider: any = apiPublicDataProvider({ client: fakeClient({ contractStateAt }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 5, stateRetryMs: 10, watchTimeoutMs: 5_000 });
        expect(await provider.watchForContractState(ADDRESS)).toEqual(stateRead('s12', 'p12'));
        expect(calls).toBeGreaterThan(1);
    });

    it('queryContractState asks for the newest state, or the state at a block height', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const client = fakeClient();
        const provider: any = apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });

        expect(await provider.queryContractState(ADDRESS)).toEqual(stateRead('s12', 'p12'));
        expect(client.contractStateAt).toHaveBeenLastCalledWith({ contractAddress: ADDRESS, height: null });

        await provider.queryContractState(ADDRESS, { type: 'blockHeight', blockHeight: 9 });
        expect(client.contractStateAt).toHaveBeenLastCalledWith({ contractAddress: ADDRESS, height: 9 });
    });

    it('answers null for a contract the server does not know', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient({ contractStateAt: vi.fn(async () => null) }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        expect(await provider.queryContractState(ADDRESS)).toBeNull();
        expect(await provider.queryZSwapAndContractState(ADDRESS)).toBeNull();
    });

    it('queryZSwapAndContractState returns zswap state, contract state and the block\'s ledger parameters, in the SDK\'s order', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        expect(await provider.queryZSwapAndContractState(ADDRESS)).toEqual({
            protocolVersion: V9,
            zswapChainState: { kind: 'zswap', era: 'v9', text: 'z12' },
            contractState: { kind: 'contract', era: 'v9', text: 's12' },
            ledgerParameters: { kind: 'params', era: 'v9', text: 'p12' }
        });
    });

    it('refuses a snapshot without ledger parameters instead of building with the wrong ones', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const client = fakeClient({ contractStateAt: vi.fn(async () => ({ height: 12, state: b64('s'), zswapState: b64('z'), ledgerParameters: null })) });
        const provider: any = apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        await expect(provider.queryZSwapAndContractState(ADDRESS)).rejects.toThrow(/knows no ledgerParameters/);
    });

    it('a block hash is only read when queryBlock handed it out', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        await expect(provider.queryContractState(ADDRESS, { type: 'blockHash', blockHash: '0x1' })).rejects.toThrow(/not handed out by queryBlock/);
    });

    it('queryBlock pins the newest block and a state read by its hash asks for that height', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const blockAt = vi.fn(async (height?: number | null) => (height == null ? { hash: '0xAB20', height: 20 } : { hash: `ab${height}`, height }));
        const client = fakeClient({ blockAt });
        const provider: any = apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });

        // The server answers 0x-prefixed upper or lower case. midnight-js needs the bare hex.
        expect(await provider.queryBlock()).toEqual({ hash: 'ab20', height: 20, protocolVersion: V9 });
        expect(await provider.queryBlock({ type: 'blockHash', blockHash: '0xAB20' })).toEqual({ hash: 'ab20', height: 20, protocolVersion: V9 });
        expect(await provider.queryBlock({ type: 'blockHash', blockHash: 'ab20' })).toEqual({ hash: 'ab20', height: 20, protocolVersion: V9 });
        // The newest pin reads the current state, so the server needs no indexer for it.
        await provider.queryZSwapAndContractState(ADDRESS, { type: 'blockHash', blockHash: 'ab20' });
        expect(client.contractStateAt).toHaveBeenLastCalledWith({ contractAddress: ADDRESS, height: null });

        expect(await provider.queryBlock({ type: 'blockHeight', blockHeight: 9 })).toEqual({ hash: 'ab9', height: 9, protocolVersion: V9 });
        expect(blockAt).toHaveBeenLastCalledWith(9);
        expect(await provider.queryBlock({ type: 'blockHash', blockHash: 'ab9' })).toEqual({ hash: 'ab9', height: 9, protocolVersion: V9 });
        await provider.queryContractState(ADDRESS, { type: 'blockHash', blockHash: 'ab9' });
        expect(client.contractStateAt).toHaveBeenLastCalledWith({ contractAddress: ADDRESS, height: 9 });

        // A newer pin replaces the old one, which then reads at its own height.
        blockAt.mockImplementationOnce(async () => ({ hash: 'ab21', height: 21 }));
        await provider.queryBlock();
        await provider.queryContractState(ADDRESS, { type: 'blockHash', blockHash: 'ab20' });
        expect(client.contractStateAt).toHaveBeenLastCalledWith({ contractAddress: ADDRESS, height: 20 });
    });

    it('queryBlock answers null for an unknown height and names the missing crawler when the server has no block at all', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient({ blockAt: vi.fn(async () => null) }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        expect(await provider.queryBlock({ type: 'blockHeight', blockHeight: 9 })).toBeNull();
        await expect(provider.queryBlock()).rejects.toThrow(/no indexed block yet.*crawler runs/);
    });
});

describe('apiPublicDataProvider: the deploy', () => {
    beforeEach(() => { decoded = deployDecoded(); });

    it('queryDeployContractState reads the state at the deploy\'s block', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const client = fakeClient();
        const provider: any = apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        expect(await provider.queryDeployContractState(ADDRESS)).toEqual(stateRead('s12', 'p12'));
        expect(client.contractStateAt).toHaveBeenLastCalledWith({ contractAddress: ADDRESS, height: 7 });
    });

    it('watchForDeployTxData maps the server\'s result status to the SDK\'s names and waits for an unindexed deploy', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const deploy = { extrinsicHash: '0xdeploy', txHash: 'de01', blockHeight: 7, blockHash: '0xb7', status: 'PARTIAL_SUCCESS', failedSegments: [1] };
        const contractDeploy = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(deploy);
        const provider: any = apiPublicDataProvider({ client: fakeClient({ contractDeploy }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 1 });
        const data = await provider.watchForDeployTxData(ADDRESS);
        expect(contractDeploy).toHaveBeenCalledTimes(2);
        expect(data).toEqual(expect.objectContaining({ era: 'v9', status: 'FailFallible', txId: 'id0', txHash: 'de01', blockHeight: 7, blockHash: '0xb7', tx: { era: 'v9', stage: 'Finalized', text: 'tx' } }));
    });

    it('watchForDeployTxData falls back to the stored hash while the ledger hash is unknown', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const deploy = { extrinsicHash: '0xdeploy', txHash: null, blockHeight: 7, blockHash: '0xb7', status: 'SUCCESS', failedSegments: [] };
        const provider: any = apiPublicDataProvider({ client: fakeClient({ contractDeploy: vi.fn(async () => deploy) }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 1 });
        expect(await provider.watchForDeployTxData(ADDRESS)).toEqual(expect.objectContaining({ txHash: '0xdeploy' }));
    });

    it('reads the identifiers from the transaction and names the deploy by the one at its action', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const other = 'cd'.repeat(32);
        decoded = { identifiers: ['id0', 'id1', 'id2'], intents: new Map([[2, { actions: [{ address: ADDRESS }] }], [1, { actions: [{ address: other }] }]]) };
        const provider: any = apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        expect(await provider.watchForDeployTxData('0x' + ADDRESS.toUpperCase())).toEqual(expect.objectContaining({ identifiers: ['id0', 'id1', 'id2'], txId: 'id1' }));
        // Fewer identifiers than actions: any identifier names the transaction.
        decoded = { identifiers: ['id0'], intents: new Map([[1, { actions: [{ address: other }, { address: ADDRESS }] }]]) };
        expect(await provider.watchForDeployTxData(ADDRESS)).toEqual(expect.objectContaining({ identifiers: ['id0'], txId: 'id0' }));
        decoded = { identifiers: [], intents: new Map() };
        await expect(provider.watchForDeployTxData(ADDRESS)).rejects.toThrow(/carries no identifier/);
    });

    it('a deploy without a ledger transaction on the server is an error, not a record', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient({ ledgerTransaction: vi.fn(async () => null) }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 1 });
        await expect(provider.watchForDeployTxData(ADDRESS)).rejects.toThrow(/holds no ledger transaction/);
    });

    it('names the ledger of a deploy from before the fork, and of its states from their bytes', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const deploy = { extrinsicHash: '0xdeploy', blockHeight: 7, blockHash: '0xb7', status: 'SUCCESS', failedSegments: [], protocolVersion: V8 };
        const client = fakeClient({
            contractDeploy: vi.fn(async () => deploy),
            ledgerTransaction: vi.fn(async () => b64('v8tx')),
            contractStateAt: vi.fn(async () => ({ contractAddress: ADDRESS, height: 7, state: b64('v8state'), zswapState: b64('z'), ledgerParameters: b64('v8params'), blockHash: '0xb7' }))
        });
        const provider: any = apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        expect(await provider.watchForDeployTxData(ADDRESS)).toEqual(expect.objectContaining({ era: 'v8', protocolVersion: V8, tx: { era: 'v8', stage: 'Finalized', text: 'v8tx' } }));
        expect(await provider.queryDeployContractState(ADDRESS)).toEqual(expect.objectContaining({
            protocolVersion: V8,
            contractState: { kind: 'contract', era: 'v8', text: 'v8state' },
            ledgerParameters: { kind: 'params', era: 'v8', text: 'v8params' }
        }));
        expect(await provider.queryZSwapAndContractState(ADDRESS)).toEqual(expect.objectContaining({
            zswapChainState: { kind: 'zswap', era: 'v8', text: 'z' }
        }));
    });

    it('reads a translated state as ledger 9 even at a height from before the fork', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const deploy = { extrinsicHash: '0xdeploy', blockHeight: 7, blockHash: '0xb7', status: 'SUCCESS', failedSegments: [], protocolVersion: V8 };
        const provider: any = apiPublicDataProvider({ client: fakeClient({ contractDeploy: vi.fn(async () => deploy) }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        expect((await provider.queryDeployContractState(ADDRESS)).contractState.era).toBe('v9');
    });

    it('gives up waiting after watchTimeoutMs', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient({ contractDeploy: vi.fn(async () => null) }), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, pollMs: 1, watchTimeoutMs: 5 });
        await expect(provider.watchForDeployTxData(ADDRESS)).rejects.toThrow(/not indexed by the NIGHTGATE server within 5ms/);
    });
});

describe('apiPublicDataProvider: what a build-only provider does not do', () => {
    it('the submit-side methods throw, with the reason', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 });
        for (const method of ['watchForTxData', 'queryUnshieldedBalances', 'watchForUnshieldedBalances', 'contractStateObservable', 'unshieldedBalancesObservable']) {
            expect(() => provider[method]()).toThrow(/never submits itself/);
        }
    });

    it('requires a client, the record types and a protocol version', async () => {
        const { apiPublicDataProvider } = await importProvider();
        expect(() => apiPublicDataProvider({ mjTypes, mjUtils, mjProtocol, protocolVersion: V9 } as any)).toThrow(/client is required/);
        expect(() => apiPublicDataProvider({ client: fakeClient() } as any)).toThrow(/mjTypes module/);
        expect(() => apiPublicDataProvider({ client: fakeClient(), mjTypes } as any)).toThrow(/mjUtils module/);
        expect(() => apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils } as any)).toThrow(/mjProtocol module/);
        expect(() => apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol } as any)).toThrow(/protocolVersion must be/);
    });
});

describe('assertIndexerAnswers', () => {
    const URL_WITH_KEY = 'https://gateway.example/indexer/api/v4/graphql?key=oda_secret';
    const respond = (status: number, body: unknown) => vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
    const withFetch = async (fetchFn: unknown, run: () => Promise<unknown>) => {
        vi.stubGlobal('fetch', fetchFn);
        try { return await run(); } finally { vi.unstubAllGlobals(); }
    };

    it('passes for an indexer that answers, also when it only answers with a GraphQL error', async () => {
        const { assertIndexerAnswers } = await importProvider();
        const alive = respond(200, { data: { block: { height: 7 } } });
        await withFetch(alive, () => assertIndexerAnswers(URL_WITH_KEY, 'createSwapWallet'));
        expect(JSON.parse((alive.mock.calls[0] as unknown as [string, { body: string }])[1].body)).toEqual({ query: '{ block { height } }' });
        await withFetch(respond(200, { errors: [{ message: 'unknown field' }] }), () => assertIndexerAnswers(URL_WITH_KEY, 'createSwapWallet'));
    });

    it('names the host and the reason of an indexer that is gone, and never the key', async () => {
        const { assertIndexerAnswers } = await importProvider();
        const gone = respond(410, { errors: [{ message: 'indexer.example was decommissioned on 2026-10-09.' }] });
        const err = await withFetch(gone, () => assertIndexerAnswers(URL_WITH_KEY, 'createUnshieldedWallet').catch((e: Error) => e)) as Error;
        expect(err.message).toBe('createUnshieldedWallet: no indexer answers at gateway.example (HTTP 410: indexer.example was decommissioned on 2026-10-09.); ' +
            'pass indexerHttpUrl and indexerWsUrl of a running indexer, or api with a gateway key');
        expect(err.message).not.toMatch(/oda_secret/);
    });

    it('reports a gateway answer, a body it cannot read and a host that is not there', async () => {
        const { assertIndexerAnswers } = await importProvider();
        const message = (fetchFn: unknown) => withFetch(fetchFn, () => assertIndexerAnswers(URL_WITH_KEY, 'createTxBuilder').then(() => 'passed', (e: Error) => e.message));
        expect(await message(respond(402, { error: 'no units left on this key' }))).toMatch(/gateway\.example \(HTTP 402: no units left on this key\)/);
        expect(await message(respond(502, '<html>Bad Gateway</html>'))).toMatch(/gateway\.example \(HTTP 502\);/);
        const refused = vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
        expect(await message(refused)).toMatch(/gateway\.example \(ECONNREFUSED fetch failed\)/);
        const slow = vi.fn(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); });
        expect(await message(slow)).toMatch(/gateway\.example \(no answer within 10 s\)/);
    });
});

describe('apiClientFor and buildOnlySubmissionService', () => {
    it('takes a connected client as it is and builds one from connect() options', async () => {
        const { apiClientFor } = await importProvider();
        const client = fakeClient();
        expect(apiClientFor(client)).toBe(client);
        const built: any = apiClientFor({ baseUrl: 'https://ng.example' });
        expect(typeof built.contractStateAt).toBe('function');
        expect(typeof built.sponsorUnbound).toBe('function');
        expect(() => apiClientFor({} as any)).toThrow(/options for connect\(\)/);
    });

    it('the build-only submission service refuses to submit and closes without a connection', async () => {
        const { buildOnlySubmissionService } = await importProvider();
        const service = buildOnlySubmissionService()({});
        await expect(service.submitTransaction()).rejects.toThrow(/never submits/);
        await expect(service.close()).resolves.toBeUndefined();
    });
});

describe('apiPublicDataProvider: a stale database is refused', () => {
    it('refuses a state when the server is more than maxLagBlocks behind the chain, and serves it within the allowance', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const stale = fakeClient({ contractStateAt: vi.fn(async () => ({ height: 12, state: b64('s'), zswapState: b64('z'), ledgerParameters: b64('p'), coveredHeight: 100, chainHeight: 131 })) });
        const provider: any = apiPublicDataProvider({ client: stale, mjTypes, mjUtils, mjProtocol, protocolVersion: V9, maxLagBlocks: 30 });
        await expect(provider.queryZSwapAndContractState(ADDRESS)).rejects.toThrow(/31 blocks behind, allowed 30/);
        const within: any = apiPublicDataProvider({ client: stale, mjTypes, mjUtils, mjProtocol, protocolVersion: V9, maxLagBlocks: 31 });
        await expect(within.queryContractState(ADDRESS)).resolves.toEqual(stateRead('s', 'p'));
    });

    it('allows 60 blocks by default, the normal trailing distance with a margin', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const at = (chainHeight: number) => fakeClient({ contractStateAt: vi.fn(async () => ({ height: 12, state: b64('s'), zswapState: b64('z'), ledgerParameters: b64('p'), coveredHeight: 100, chainHeight })) });
        await expect((apiPublicDataProvider({ client: at(160), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 }) as any).queryContractState(ADDRESS)).resolves.toEqual(stateRead('s', 'p'));
        await expect((apiPublicDataProvider({ client: at(161), mjTypes, mjUtils, mjProtocol, protocolVersion: V9 }) as any).queryContractState(ADDRESS)).rejects.toThrow(/61 blocks behind, allowed 60/);
    });

    it('a snapshot without coverage figures is served as it is', async () => {
        const { apiPublicDataProvider } = await importProvider();
        const provider: any = apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, maxLagBlocks: 0 });
        await expect(provider.queryContractState(ADDRESS)).resolves.toEqual(stateRead('s12', 'p12'));
    });

    it('stateRetryMs must be a non-negative integer', async () => {
        const { apiPublicDataProvider } = await importProvider();
        expect(() => apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, stateRetryMs: -1 })).toThrow(/stateRetryMs must be a non-negative integer/);
        expect(() => apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, stateRetryMs: 1.5 })).toThrow(/stateRetryMs must be a non-negative integer/);
    });

    it('maxLagBlocks must be a non-negative integer', async () => {
        const { apiPublicDataProvider } = await importProvider();
        expect(() => apiPublicDataProvider({ client: fakeClient(), mjTypes, mjUtils, mjProtocol, protocolVersion: V9, maxLagBlocks: -1 })).toThrow(/non-negative integer/);
    });
});
