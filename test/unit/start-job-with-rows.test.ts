import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import cds from '@sap/cds';
import { startJobWithRows } from '../../srv/submission/actions/common';
import { Documents } from '#cds-models/midnight';

let insert: cds.ConstructedQuery<unknown>;

beforeAll(async () => {
    cds.model = cds.linked(await cds.load('db'));
    insert = cds.ql.INSERT.into(Documents).entries({ ID: 'doc-1' });
});
const isDelete = (q: any) => Boolean(q?.DELETE);

describe('startJobWithRows', () => {
    it('writes the rows before the job starts and keeps them for a new job', async () => {
        const order: string[] = [];
        const db = { run: vi.fn(async (q: any): Promise<any> => { order.push(isDelete(q) ? 'delete' : 'insert'); }) };
        const job = await startJobWithRows(db, Documents, ['doc-1'], insert, async () => {
            order.push('start');
            return { jobId: 'j', status: 'pending' as const, deduplicated: false };
        });
        expect(job.jobId).toBe('j');
        expect(order).toEqual(['insert', 'start']);
    });

    it('removes the rows when the job does not start', async () => {
        const db = { run: vi.fn(async (_q: unknown): Promise<any> => undefined) };
        await expect(startJobWithRows(db, Documents, ['doc-1'], insert, async () => { throw new Error('admission busy'); }))
            .rejects.toThrow('admission busy');
        expect(db.run.mock.calls.filter(([q]) => isDelete(q))).toHaveLength(1);
    });

    it('removes the rows when a repeated request reuses an earlier job', async () => {
        const db = { run: vi.fn(async (_q: unknown): Promise<any> => undefined) };
        await startJobWithRows(db, Documents, ['doc-1'], insert, async () => ({ jobId: 'old', status: 'succeeded' as const, deduplicated: true }));
        expect(db.run.mock.calls.filter(([q]) => isDelete(q))).toHaveLength(1);
    });

    describe('a cleanup that fails', () => {
        const failingDelete = () => ({ run: vi.fn(async (q: unknown): Promise<any> => { if (isDelete(q)) throw new Error('database is locked'); }) });
        const LEFT_BEHIND = '1 row(s) of a job that did not start were not removed: database is locked';
        let warn: MockInstance;
        beforeEach(() => { warn = vi.spyOn(cds.log('nightgate'), 'warn').mockImplementation(() => undefined); });
        afterEach(() => { warn.mockRestore(); });

        it('is logged and does not replace the reason no job started', async () => {
            const db = failingDelete();
            const reason = new Error('idempotency key was used with a different payload');
            await expect(startJobWithRows(db, Documents, ['doc-1'], insert, async () => { throw reason; })).rejects.toBe(reason);
            expect(db.run).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledWith(LEFT_BEHIND);
        });

        it('is logged and does not fail a repeated request', async () => {
            const earlier = { jobId: 'old', status: 'succeeded' as const, deduplicated: true };
            await expect(startJobWithRows(failingDelete(), Documents, ['doc-1'], insert, async () => earlier)).resolves.toBe(earlier);
            expect(warn).toHaveBeenCalledWith(LEFT_BEHIND);
        });
    });
});
