vi.mock('@sap/cds', async () => {
    const { mockedCdsLog, taggedQl } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        env: {
            requires: {
                nightgate: {
                    network: 'undeployed'
                }
            }
        },
        ql: taggedQl(),
        log: mockedCdsLog()
    };
    cds.default = cds;
    return cds;
});

import cds from '@sap/cds';
import { MidnightCrawler } from '../../srv/crawler/Crawler';
import { dbAnswering } from '../fixtures/fake-db';

const log = cds.log('nightgate:crawler');

/** A crawler with three tries per call and a sleep that returns at once. */
function retryingCrawler(processor: object = {}): any {
    const crawler: any = new MidnightCrawler({} as any, { enabled: true, maxRetries: 3, retryDelay: 10 });
    crawler.processor = processor;
    crawler.sleep = vi.fn().mockResolvedValue(undefined);
    return crawler;
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('withRetry', () => {
    it('tries a transient failure again and returns the next answer', async () => {
        const crawler = retryingCrawler();
        const run = vi.fn().mockRejectedValueOnce(new Error('Request timeout')).mockResolvedValueOnce('done');
        await expect(crawler.withRetry('Block 5', run)).resolves.toBe('done');
        expect(run).toHaveBeenCalledTimes(2);
        expect(crawler.sleep).toHaveBeenCalledTimes(1);
        expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/^Block 5 attempt 1 failed \(transient\): Request timeout, retrying in \d+ms$/));
    });

    it('stops at the first permanent failure', async () => {
        const crawler = retryingCrawler();
        const run = vi.fn().mockRejectedValue(new Error('Invalid block data at height 7'));
        await expect(crawler.withRetry('Block 7', run)).rejects.toThrow('Invalid block data at height 7');
        expect(run).toHaveBeenCalledTimes(1);
        expect(crawler.sleep).not.toHaveBeenCalled();
        expect(log.error).toHaveBeenCalledWith('Block 7 permanent error: Invalid block data at height 7');
    });

    it('throws the last error once every try failed', async () => {
        const crawler = retryingCrawler();
        const run = vi.fn().mockRejectedValue(new Error('ECONNRESET: connection reset by peer'));
        await expect(crawler.withRetry('Batch 10-10', run)).rejects.toThrow('connection reset');
        expect(run).toHaveBeenCalledTimes(3);
        expect(crawler.sleep).toHaveBeenCalledTimes(2);
    });
});

describe('retry wrappers', () => {
    it('processBlockWithRetry asks the processor again for the same height', async () => {
        const result = { blockHeight: 5, blockHash: '0x5', transactionCount: 1, processingTimeMs: 12 };
        const processor = { processBlockByHeight: vi.fn().mockRejectedValueOnce(new Error('Request timeout')).mockResolvedValueOnce(result) };
        await expect(retryingCrawler(processor).processBlockWithRetry(5)).resolves.toBe(result);
        expect(processor.processBlockByHeight.mock.calls).toEqual([[5], [5]]);
    });

    it('fetchBlockBatchWithRetry fetches the whole batch again', async () => {
        const batch = [{ blockHash: '0xa', height: 10, alreadyIndexed: true, fetchStartedAt: 1 }];
        const processor = { fetchBlockBatch: vi.fn().mockRejectedValueOnce(new Error('Request timeout')).mockResolvedValueOnce(batch) };
        await expect(retryingCrawler(processor).fetchBlockBatchWithRetry([10, 11])).resolves.toBe(batch);
        expect(processor.fetchBlockBatch.mock.calls).toEqual([[[10, 11]], [[10, 11]]]);
        expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/^Batch 10-11 attempt 1 failed \(transient\)/));
    });
});

describe('recordError and sleep', () => {
    it('records the first 500 characters of an error on SyncState and marks the crawler errored', async () => {
        const crawler = new MidnightCrawler({} as any, { enabled: true });
        const db = dbAnswering();
        (crawler as any).db = db;

        await expect((crawler as any).recordError('x'.repeat(600))).resolves.toBeUndefined();
        expect(db.run.mock.calls).toEqual([[expect.objectContaining({
            kind: 'update',
            where: { ID: 'SINGLETON' },
            set: expect.objectContaining({ lastError: 'x'.repeat(500), syncStatus: 'error' })
        })]]);
    });

    it('swallows failures while recording crawler errors', async () => {
        const crawler = new MidnightCrawler({} as any, { enabled: true });
        const db = {
            run: vi.fn().mockRejectedValue(new Error('db down'))
        };

        (crawler as any).db = db;

        await expect((crawler as any).recordError('boom')).resolves.toBeUndefined();
    });

    it('resolves sleep after the requested delay', async () => {
        vi.useFakeTimers();
        const crawler = new MidnightCrawler({} as any, { enabled: true });
        let resolved = false;

        try {
            const promise = (crawler as any).sleep(25).then(() => {
                resolved = true;
            });

            await vi.advanceTimersByTimeAsync(24);
            expect(resolved).toBe(false);

            await vi.advanceTimersByTimeAsync(1);
            await promise;
            expect(resolved).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});
