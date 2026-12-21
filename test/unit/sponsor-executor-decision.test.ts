/** The sponsoring executors decide on the worker's failure code: a dust race rebuilds on the same sponsor, a policy refusal fails
 *  without touching the pool, and a sponsor health failure benches the wallet and moves to another. A dust race past its
 *  rebuilds benches the wallet on the bound path only. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { codedSubmitError } from '../fixtures/worker-errors';
import { NightgateError } from '../../srv/utils/errors';

const sponsorCalls = vi.hoisted(() => ({ finalized: vi.fn(), unbound: vi.fn() }));

vi.mock('../../srv/submission/background-jobs', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/submission/background-jobs')>()),
    startJob: vi.fn(async () => ({ jobId: 'j', status: 'pending' })),
    runChildCommand: vi.fn(),
    ...(await vi.importActual<typeof import('../fixtures/job-registrations')>('../fixtures/job-registrations')).jobRegistrations
}));
vi.mock('../../srv/midnight/wallet-worker-client', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/midnight/wallet-worker-client')>()),
    walletSponsorFinalizedTx: (...args: unknown[]) => sponsorCalls.finalized(...args),
    walletSponsorUnboundTx: (...args: unknown[]) => sponsorCalls.unbound(...args)
}));
vi.mock('../../srv/submission/fee-sponsor', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/submission/fee-sponsor')>()),
    resolveFeeSponsor: vi.fn(async ({ sponsorSessionId }: { sponsorSessionId: string }) => ({ sponsorSessionId, accountId: `acct-${sponsorSessionId}` })),
    ensureFeeSponsorFacade: vi.fn(async () => undefined)
}));
import { registerSubmissionHandlers } from '../../srv/submission/handlers';
import { __resetSponsorPoolForTests, sponsorCandidatesNonExclusive, PLATFORM_POOL_SENTINEL } from '../../srv/submission/sponsor-pool';
import { fakeService } from '../fixtures/fake-request';
import { jobRow } from '../fixtures/job-rows';
import { processorOf } from '../fixtures/job-registrations';

function boot(): void {
    registerSubmissionHandlers(fakeService(), { run: vi.fn(async (): Promise<any> => 1) }, {});
}

const JOB = jobRow('job-1', { sessionId: 'sp-1', requestedBy: 'user-1', kind: 'sponsorFinalized' });

describe('sponsor executors follow the failure code', () => {
    beforeEach(() => {
        __resetSponsorPoolForTests();
        sponsorCalls.finalized.mockReset();
        sponsorCalls.unbound.mockReset();
        vi.stubEnv('NIGHTGATE_NETWORK', 'preprod');
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_RETRIES', '2');
        vi.stubEnv('NIGHTGATE_SPONSOR_DUST_BACKOFF_MS', '0');
        vi.stubEnv('NIGHTGATE_SPONSOR_LEASE_WAIT_MS', '1000');
        vi.stubEnv('NIGHTGATE_SPONSOR_POLICY_FILE', undefined);
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
    });

    it('finalized: a dust race rebuilds on the same sponsor, and a rebuild that passes leaves it unbenched', async () => {
        boot();
        const run = processorOf('sponsorFinalized');
        sponsorCalls.finalized
            .mockRejectedValueOnce(codedSubmitError('dust-race', { ledgerCode: '1010/170' }, 'wallet not genuinely synced within 1ms <- 1010: Custom error: 170'))
            .mockResolvedValueOnce({ txHash: 'h', circuits: ['attest'], contractAddress: 'c' });
        const out: any = await run({ op: 'sponsorFinalized', finalizedTxB64: 'AAAA', sponsorSessionId: 'sp-1' }, JOB);
        expect(out.feeSponsor).toBe('sp-1');
        expect(sponsorCalls.finalized).toHaveBeenCalledTimes(2);
        expect(sponsorCalls.finalized.mock.calls.map((c: any[]) => c[0].sponsorSessionId)).toEqual(['acct-sp-1', 'acct-sp-1']);
        expect(sponsorCandidatesNonExclusive(['sp-1'])).toEqual(['sp-1']); // not benched
    });

    it('finalized: a known dust race past its rebuilds benches the wallet and fails over inside the pool', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sp-1,sp-2');
        boot();
        const run = processorOf('sponsorFinalized');
        const race = codedSubmitError('dust-race', { ledgerCode: '1010/170' });
        sponsorCalls.finalized
            .mockRejectedValueOnce(race).mockRejectedValueOnce(race).mockRejectedValueOnce(race)
            .mockResolvedValueOnce({ txHash: 'h', circuits: ['attest'], contractAddress: 'c' });
        const out: any = await run({ op: 'sponsorFinalized', finalizedTxB64: 'AAAA', sponsorSessionId: PLATFORM_POOL_SENTINEL }, { ...JOB, sessionId: PLATFORM_POOL_SENTINEL });
        expect(out.feeSponsor).toBe('sp-2');
        expect(sponsorCalls.finalized).toHaveBeenCalledTimes(4);
        expect(sponsorCandidatesNonExclusive(['sp-1', 'sp-2'])).toEqual(['sp-2']);
    });

    it('finalized: a policy refusal fails at once, the sponsor stays usable', async () => {
        boot();
        const run = processorOf('sponsorFinalized');
        sponsorCalls.finalized.mockRejectedValueOnce(codedSubmitError('policy', {}, "refusing to sponsor: circuit 'x' is not sponsorable"));
        await expect(run({ op: 'sponsorFinalized', finalizedTxB64: 'AAAA', sponsorSessionId: 'sp-1' }, JOB)).rejects.toThrow(/not sponsorable/);
        expect(sponsorCalls.finalized).toHaveBeenCalledTimes(1);
        expect(sponsorCandidatesNonExclusive(['sp-1'])).toEqual(['sp-1']);
    });

    it('finalized: a sponsor-health failure benches the wallet and fails over inside the pool', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sp-1,sp-2');
        boot();
        const run = processorOf('sponsorFinalized');
        sponsorCalls.finalized
            .mockRejectedValueOnce(new NightgateError('WALLET_NOT_SYNCED', 'wallet not genuinely synced within 180000ms'))
            .mockResolvedValueOnce({ txHash: 'h', circuits: ['attest'], contractAddress: 'c' });
        const out: any = await run({ op: 'sponsorFinalized', finalizedTxB64: 'AAAA', sponsorSessionId: PLATFORM_POOL_SENTINEL }, { ...JOB, sessionId: PLATFORM_POOL_SENTINEL });
        expect(out.feeSponsor).toBe('sp-2');
        expect(sponsorCandidatesNonExclusive(['sp-1', 'sp-2'])).toEqual(['sp-2']); // sp-1 benched
    });

    it('unbound: the generic pool Invalid gets one rebuild, then fails without benching', async () => {
        boot();
        const run = processorOf('sponsorUnbound');
        sponsorCalls.unbound
            .mockRejectedValueOnce(codedSubmitError('dust-race', { ledgerCode: 'pool-invalid' }))
            .mockRejectedValueOnce(codedSubmitError('dust-race', { ledgerCode: 'pool-invalid' }));
        await expect(run({ op: 'sponsorUnbound', unboundTxB64: 'AAAA', sponsorSessionId: 'sp-1' }, { ...JOB, kind: 'sponsorUnbound' })).rejects.toThrow(/worker failure/);
        expect(sponsorCalls.unbound).toHaveBeenCalledTimes(2);
        expect(sponsorCandidatesNonExclusive(['sp-1'])).toEqual(['sp-1']);
    });

    it('unbound: a known dust race moves to the next sponsor after its rebuilds, without benching', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sp-1,sp-2');
        boot();
        const run = processorOf('sponsorUnbound');
        const race = codedSubmitError('dust-race', { ledgerCode: '1010/170' });
        sponsorCalls.unbound
            .mockRejectedValueOnce(race).mockRejectedValueOnce(race).mockRejectedValueOnce(race)
            .mockResolvedValueOnce({ txHash: 'h', circuits: ['attest'], contractAddress: 'c' });
        const out: any = await run({ op: 'sponsorUnbound', unboundTxB64: 'AAAA', sponsorSessionId: PLATFORM_POOL_SENTINEL }, { ...JOB, kind: 'sponsorUnbound', sessionId: PLATFORM_POOL_SENTINEL });
        expect(out.feeSponsor).toBe('sp-2');
        expect(sponsorCalls.unbound).toHaveBeenCalledTimes(4);
        expect(sponsorCandidatesNonExclusive(['sp-1', 'sp-2']).sort()).toEqual(['sp-1', 'sp-2']);
    });

    it('unbound: a known dust race on the only sponsor fails the job with that race', async () => {
        boot();
        const run = processorOf('sponsorUnbound');
        sponsorCalls.unbound.mockRejectedValue(codedSubmitError('dust-race', { ledgerCode: '1010/170' }));
        await expect(run({ op: 'sponsorUnbound', unboundTxB64: 'AAAA', sponsorSessionId: 'sp-1' }, { ...JOB, kind: 'sponsorUnbound' })).rejects.toThrow(/worker failure/);
        expect(sponsorCalls.unbound).toHaveBeenCalledTimes(3);
        expect(sponsorCandidatesNonExclusive(['sp-1'])).toEqual(['sp-1']);
    });

    it('unbound: an ambiguous outcome is thrown untouched for reconciliation, no rebuild', async () => {
        boot();
        const run = processorOf('sponsorUnbound');
        sponsorCalls.unbound.mockRejectedValueOnce(codedSubmitError('ambiguous', {}, 'submit watch timed out'));
        await expect(run({ op: 'sponsorUnbound', unboundTxB64: 'AAAA', sponsorSessionId: 'sp-1' }, { ...JOB, kind: 'sponsorUnbound' })).rejects.toThrow(/timed out/);
        expect(sponsorCalls.unbound).toHaveBeenCalledTimes(1);
    });
});
