/** Token types learned across the platform: the table behind `shareMintedTokenTypes`, read through a cache that policy resolution reads synchronously. */
const dbRun = vi.hoisted(() => vi.fn());
// The database the module finds at cds.db, absent until a test sets it.
const capDb = vi.hoisted(() => ({ current: null as { run: typeof dbRun } | null }));
const selectChain = vi.hoisted(() => {
    const chain: any = {};
    chain.columns = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    return chain;
});
const insertEntries = vi.hoisted(() => vi.fn((rows: unknown) => ({ rows })));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        get db() { return capDb.current; },
        ql: {
            SELECT: { from: vi.fn(() => selectChain), one: { from: vi.fn(() => selectChain) } },
            INSERT: { into: vi.fn(() => ({ entries: insertEntries })) }
        },
        log: mockedCdsLog()
    };
    cds.default = cds;
    return cds;
});
vi.mock('../../srv/submission/background-jobs', () => ({
    runWithoutAmbientTx: (fn: () => Promise<unknown>) => fn()
}));

import cds from '@sap/cds';
import {
    normalizeTokenTypes, recordLearnedTokenTypes, refreshLearnedTokenTypes, sharedLearnedTokenTypes, __resetLearnedTokenTypesForTests,
    MAX_LEARNED_TOKEN_TYPES,
    MAX_LEARNED_TOKEN_TYPES_PER_GRANT
} from '../../srv/submission/learned-token-types';

const logs = cds.log('nightgate:learned-token-types');

const T1 = 'ab'.repeat(32);
const T2 = 'cd'.repeat(32);
const db = { run: dbRun };

beforeEach(() => {
    __resetLearnedTokenTypesForTests();
    dbRun.mockReset();
    insertEntries.mockClear();
    selectChain.where.mockClear();
    capDb.current = null;
});

describe('normalizeTokenTypes', () => {
    it('keeps raw 64-hex types, lower-cased and de-duplicated', () => {
        expect(normalizeTokenTypes([T1, ' ' + T1.toUpperCase(), 'nope', '', null, T2])).toEqual([T1, T2]);
    });
});

describe('recordLearnedTokenTypes', () => {
    it('stops at the platform-wide ceiling and never fails the landed job', async () => {
        dbRun.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: MAX_LEARNED_TOKEN_TYPES }]);
        expect(await recordLearnedTokenTypes(db, [T2], { grantId: 'g1' })).toEqual([]);
        expect(insertEntries).not.toHaveBeenCalled();
        expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(`at most ${MAX_LEARNED_TOKEN_TYPES}`));
    });

    it('stops at one grant\'s share, so a single grant cannot use up the list', async () => {
        dbRun.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: 40 }]).mockResolvedValueOnce([{ count: MAX_LEARNED_TOKEN_TYPES_PER_GRANT }]);
        expect(await recordLearnedTokenTypes(db, [T2], { grantId: 'g1' })).toEqual([]);
        expect(selectChain.where).toHaveBeenLastCalledWith({ grantId: 'g1' });
        expect(insertEntries).not.toHaveBeenCalled();
        expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(`at most ${MAX_LEARNED_TOKEN_TYPES_PER_GRANT} per grant`));

        // A type minted without a grant is held back by the platform-wide ceiling only.
        dbRun.mockReset();
        dbRun.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: 40 }]).mockResolvedValueOnce(undefined);
        expect(await recordLearnedTokenTypes(db, [T2])).toEqual([T2]);
        expect(dbRun).toHaveBeenCalledTimes(3);
    });

    it('inserts only the types the platform has not seen, with their origin', async () => {
        dbRun.mockResolvedValueOnce([{ tokenType: T1 }]).mockResolvedValueOnce([{ count: 1 }]).mockResolvedValueOnce(undefined);
        const added = await recordLearnedTokenTypes(db, [T1, T2], { grantId: 'g1', sponsorSessionId: 's1', txHash: 'h1' });
        expect(added).toEqual([T2]);
        expect(selectChain.where).toHaveBeenCalledWith({ tokenType: [T1, T2] });
        expect(insertEntries).toHaveBeenCalledWith([{ tokenType: T2, grantId: 'g1', sponsorSessionId: 's1', txHash: 'h1' }]);
    });

    it('writes nothing for known or malformed types and never throws', async () => {
        dbRun.mockResolvedValueOnce([{ tokenType: T1 }]);
        expect(await recordLearnedTokenTypes(db, [T1, 'bad'])).toEqual([]);
        expect(insertEntries).not.toHaveBeenCalled();
        expect(await recordLearnedTokenTypes(db, [])).toEqual([]);
        dbRun.mockRejectedValueOnce(new Error('db gone'));
        expect(await recordLearnedTokenTypes(db, [T2])).toEqual([]);
        expect(logs.error).toHaveBeenCalled();
    });

    it('extends a loaded cache at once', async () => {
        __resetLearnedTokenTypesForTests([T1]);
        dbRun.mockResolvedValueOnce([]).mockResolvedValueOnce(undefined);
        await recordLearnedTokenTypes(db, [T2]);
        expect(sharedLearnedTokenTypes()).toEqual([T1, T2]);
    });
});

describe('sharedLearnedTokenTypes', () => {
    it('is empty before the first refresh and reads the table on refresh', async () => {
        expect(sharedLearnedTokenTypes()).toEqual([]);
        dbRun.mockResolvedValueOnce([{ tokenType: T2 }, { tokenType: 'junk' }, { tokenType: T1 }]);
        expect(await refreshLearnedTokenTypes(db)).toEqual([T2, T1]);
        expect(sharedLearnedTokenTypes()).toEqual([T2, T1]);
    });

    it('refreshes a stale cache in the background through cds.db and keeps answering meanwhile', async () => {
        vi.useFakeTimers();
        try {
            __resetLearnedTokenTypesForTests([T1]);
            capDb.current = db;
            vi.advanceTimersByTime(31_000);
            dbRun.mockResolvedValueOnce([{ tokenType: T1 }, { tokenType: T2 }]);
            expect(sharedLearnedTokenTypes()).toEqual([T1]);
            expect(dbRun).toHaveBeenCalledTimes(1);
            await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
            expect(sharedLearnedTokenTypes()).toEqual([T1, T2]);
            // fresh again: no second read
            expect(dbRun).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('a failed background refresh is logged and the old answer stays', async () => {
        vi.useFakeTimers();
        try {
            __resetLearnedTokenTypesForTests([T1]);
            capDb.current = db;
            vi.advanceTimersByTime(31_000);
            dbRun.mockRejectedValueOnce(new Error('pool exhausted'));
            expect(sharedLearnedTokenTypes()).toEqual([T1]);
            await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
            expect(sharedLearnedTokenTypes()).toEqual([T1]);
            expect(logs.warn).toHaveBeenCalledWith(expect.stringMatching(/pool exhausted/));
        } finally {
            vi.useRealTimers();
        }
    });
});
