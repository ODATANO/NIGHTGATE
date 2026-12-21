/**
 * Tests for the indexer lookups of a sent transaction in srv/midnight/worker/submit.ts.
 */

vi.mock('../../srv/midnight/worker/context', () => ({
    facades: new Map(), log: () => undefined, loadSdk: vi.fn(), loadNodeClientSdk: vi.fn(), loadLedger: vi.fn(), replaceSubWallet: vi.fn()
}));
vi.mock('../../srv/midnight/worker/facades', () => ({
    BALANCE_SYNC_TIMEOUT_MS: 1, getIndexerTip: vi.fn(), pushStateSaveAcked: vi.fn(), restoreSaveAckTimeoutMs: () => 1,
    waitForGenuineSync: vi.fn(), withSessionLocks: vi.fn()
}));
vi.mock('../../srv/midnight/worker/phased-submit', () => ({
    createPhasedSubmitService: vi.fn(), createSdkNodeAdapter: vi.fn(), submitPhaseOf: vi.fn()
}));
// The fake timers cover the global setTimeout only.
vi.mock('node:timers/promises', () => ({
    setTimeout: (ms: number, value?: unknown) => new Promise(resolve => setTimeout(() => resolve(value), ms))
}));
const indexerQuery = vi.hoisted(() => vi.fn());
vi.mock('../../srv/utils/indexer-graphql', async (actual) => ({ ...(await actual<typeof import('../../srv/utils/indexer-graphql')>()), indexerQuery }));

import { indexerBlockOfIdentifier, nextPollDelay, waitLandedOnIndexer } from '../../srv/midnight/worker/submit';

const URL_A = 'http://indexer/api/v4/graphql';
const inBlock = { transactions: [{ block: { height: 42 }, transactionResult: { status: 'SUCCESS', segments: [] } }] };

afterEach(() => {
    indexerQuery.mockReset();
    vi.useRealTimers();
});

describe('indexer lookups of a sent transaction', () => {
    it('callers asking for the same transaction share one request', async () => {
        let answer: (v: unknown) => void = () => {};
        indexerQuery.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
        const first = indexerBlockOfIdentifier(URL_A, 'id-1');
        const second = indexerBlockOfIdentifier(URL_A, 'id-1');
        expect(indexerQuery).toHaveBeenCalledTimes(1);
        answer(inBlock);
        expect(await first).toMatchObject({ height: 42 });
        expect(await second).toMatchObject({ height: 42 });
        indexerQuery.mockResolvedValueOnce(inBlock);
        await indexerBlockOfIdentifier(URL_A, 'id-1');
        expect(indexerQuery).toHaveBeenCalledTimes(2);
    });

    it('another transaction gets its own request', async () => {
        indexerQuery.mockReturnValue(new Promise(() => {}));
        void indexerBlockOfIdentifier(URL_A, 'id-2');
        void indexerBlockOfIdentifier(URL_A, 'id-3');
        expect(indexerQuery).toHaveBeenCalledTimes(2);
    });

    it('the pause doubles up to 30 s', () => {
        expect([5_000, 10_000, 20_000, 30_000].map(nextPollDelay)).toEqual([10_000, 20_000, 30_000, 30_000]);
        expect(nextPollDelay(1_500)).toBe(3_000);
    });

    it('waits for each answer and polls again with a growing pause', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const sent: number[] = [];
        indexerQuery.mockImplementation(async () => { sent.push(Date.now()); return { transactions: [] }; });
        const t0 = Date.now();
        const waiting = waitLandedOnIndexer({ indexerHttpUrl: URL_A } as never, 'id-4', 60_000);
        await vi.advanceTimersByTimeAsync(61_000);
        expect(await waiting).toBeNull();
        expect(sent.map(t => t - t0)).toEqual([0, 5_000, 15_000, 35_000, 60_000]);
    });
});
