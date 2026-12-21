import { describe, expect, it } from 'vitest';
import { indexerQuery, indexerTimestampMs, IndexerHttpError, IndexerQueryError, isIndexerRateLimit, nonNegativeInteger, txApplied, txOutcome } from '../../srv/utils/indexer-graphql';

const answer = (body: unknown, init: { ok?: boolean; status?: number } = {}) =>
    (async () => ({ ok: init.ok ?? true, status: init.status ?? 200, json: async () => body })) as unknown as typeof fetch;

describe('indexerQuery', () => {
    it('returns data and sends variables beside the query', async () => {
        let sent: any;
        const fetchFn = (async (_url: string, init: { body: string }) => {
            sent = JSON.parse(init.body);
            return { ok: true, status: 200, json: async () => ({ data: { block: { height: 7 } } }) };
        }) as unknown as typeof fetch;
        expect(await indexerQuery('http://i', 'query($h: Int) { block { height } }', { variables: { h: 7 }, fetchFn })).toEqual({ block: { height: 7 } });
        expect(sent).toEqual({ query: 'query($h: Int) { block { height } }', variables: { h: 7 } });
    });

    it('throws the HTTP status and the GraphQL messages as typed errors', async () => {
        await expect(indexerQuery('http://i', '{ x }', { fetchFn: answer({}, { ok: false, status: 429 }) })).rejects.toBeInstanceOf(IndexerHttpError);
        expect(isIndexerRateLimit(new IndexerHttpError(429))).toBe(true);
        const gone = (async () => new Response(JSON.stringify({ errors: [{ message: 'decommissioned on 2026-10-09' }] }), { status: 410 })) as unknown as typeof fetch;
        const httpErr = await indexerQuery('http://i', '{ x }', { fetchFn: gone }).catch((e: IndexerHttpError) => e);
        expect(httpErr).toMatchObject({ status: 410, detail: 'decommissioned on 2026-10-09', message: 'indexer answered 410' });
        const page = (async () => new Response('<html>Bad Gateway</html>', { status: 502 })) as unknown as typeof fetch;
        expect((await indexerQuery('http://i', '{ x }', { fetchFn: page }).catch((e: IndexerHttpError) => e) as IndexerHttpError).detail).toBeUndefined();
        const err = await indexerQuery('http://i', '{ x }', { fetchFn: answer({ errors: [{ message: 'bad offset' }] }) }).catch((e: IndexerQueryError) => e);
        expect(err).toBeInstanceOf(IndexerQueryError);
        expect((err as IndexerQueryError).messages).toEqual(['bad offset']);
    });
});

describe('indexerTimestampMs', () => {
    it('reads seconds and milliseconds, numbers and digit strings', () => {
        expect(indexerTimestampMs(1_700_000_000)).toBe(1_700_000_000_000);
        expect(indexerTimestampMs(1_700_000_000_000)).toBe(1_700_000_000_000);
        expect(indexerTimestampMs('1700000000')).toBe(1_700_000_000_000);
    });

    it('answers null for anything that is not a positive whole timestamp', () => {
        for (const raw of [null, undefined, 0, -5, 'soon', '12.5', NaN]) expect(indexerTimestampMs(raw)).toBeNull();
    });
});

describe('the outcome of a transaction on the indexer', () => {
    it('applied on SUCCESS, not applied on FAILURE and PARTIAL_SUCCESS, unknown otherwise', () => {
        expect(txApplied('SUCCESS')).toBe(true);
        expect(txApplied('FAILURE')).toBe(false);
        expect(txApplied('PARTIAL_SUCCESS')).toBe(false);
        for (const status of [null, undefined, '', 'SOMETHING_NEW', 1]) expect(txApplied(status)).toBeNull();
    });

    it('reads the block height, the status and the failed segments', () => {
        const tx = { block: { height: '43' }, transactionResult: { status: 'PARTIAL_SUCCESS', segments: [{ id: 1, success: false }, { id: 0, success: true }, { id: 'x', success: false }] } };
        expect(txOutcome(tx)).toEqual({ height: 43, status: 'PARTIAL_SUCCESS', applied: false, failedSegments: [1] });
    });

    it('a transaction in a block without a status has no known result', () => {
        expect(txOutcome({ block: { height: 44 }, transactionResult: null })).toEqual({ height: 44, status: null, applied: null, failedSegments: [] });
        expect(txOutcome({ block: { height: 44 } })).toMatchObject({ status: null, applied: null });
    });

    it('null without a block height', () => {
        for (const tx of [null, undefined, {}, { block: null }, { block: { height: null } }, { block: { height: '' } }, { block: { height: -1 } }]) {
            expect(txOutcome(tx)).toBeNull();
        }
    });

    it('nonNegativeInteger takes numbers and digit strings, nothing else', () => {
        expect([0, 7, '12', ' 5 '].map(nonNegativeInteger)).toEqual([0, 7, 12, 5]);
        for (const raw of [null, undefined, '', -1, 1.5, '1.5', 'abc', '9007199254740993']) expect(nonNegativeInteger(raw)).toBeNull();
    });
});
