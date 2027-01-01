/** A request that only repeated an earlier one gets its value budget back. */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const grants = vi.hoisted(() => ({
    consumeValueBudget: vi.fn(async () => true),
    refundValueBudget: vi.fn(async () => undefined),
    currentGrantPolicy: vi.fn()
}));
vi.mock('../../srv/sessions/agent-grants', () => grants);

import { jobAnswer, runSubmission, takeValueBudget } from '../../srv/submission/actions/common';
import { fakeRequest, requestGrant } from '../fixtures/fake-request';

const TYPE = 'AB'.repeat(32);
const db = { run: vi.fn() };
const request = (grant: boolean) => {
    const req = fakeRequest();
    if (grant) req.agentGrant = requestGrant({ ID: 'grant-1' });
    return req;
};

describe('the answer about a started job', () => {
    it('names the job and whether the key found an earlier one, and carries nothing of that job', () => {
        const repeated = { jobId: 'j1', status: 'succeeded' as const, deduplicated: true, result: { txId: '00aa' }, originalRequest: { anchorId: 'doc-1' } };
        expect(jobAnswer(repeated)).toStrictEqual({ jobId: 'j1', status: 'succeeded', deduplicated: true });
        expect(jobAnswer({ jobId: 'j2', status: 'pending' })).toStrictEqual({ jobId: 'j2', status: 'pending', deduplicated: false });
    });
});

describe('the value budget of a repeated request', () => {
    beforeEach(() => {
        grants.consumeValueBudget.mockClear().mockResolvedValue(true);
        grants.refundValueBudget.mockClear();
    });

    it('goes back when the job start only found the earlier job', async () => {
        const req = request(true);
        expect(await takeValueBudget(req, db, TYPE, 500n)).toBe(true);
        const result = await runSubmission(req, async () => ({ jobId: 'j1', status: 'pending', deduplicated: true }));
        expect(result).toMatchObject({ jobId: 'j1', deduplicated: true });
        expect(grants.refundValueBudget).toHaveBeenCalledWith(db, 'grant-1', TYPE.toLowerCase(), 500n);
    });

    it('stays taken when the request started a job', async () => {
        const req = request(true);
        await takeValueBudget(req, db, TYPE, 500n);
        await runSubmission(req, async () => ({ jobId: 'j2', status: 'pending' }));
        expect(grants.refundValueBudget).not.toHaveBeenCalled();
    });

    it('returns nothing for a call without a grant or when the budget refused', async () => {
        await takeValueBudget(request(false), db, TYPE, 500n);
        const refused = request(true);
        grants.consumeValueBudget.mockResolvedValueOnce(false);
        expect(await takeValueBudget(refused, db, TYPE, 500n)).toBe(false);
        await runSubmission(refused, async () => ({ deduplicated: true }));
        expect(grants.refundValueBudget).not.toHaveBeenCalled();
    });

    it('a failed return does not fail the request', async () => {
        const req = request(true);
        await takeValueBudget(req, db, TYPE, 500n);
        grants.refundValueBudget.mockRejectedValueOnce(new Error('database is locked'));
        await expect(runSubmission(req, async () => ({ jobId: 'j3', deduplicated: true }))).resolves.toMatchObject({ jobId: 'j3' });
        expect(req.reject).not.toHaveBeenCalled();
    });
});
