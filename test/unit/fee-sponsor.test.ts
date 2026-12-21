/** srv/submission/fee-sponsor.ts: the lookup of a sponsor session, scoped to the caller unless the sponsor is a platform one, its
 *  expiry and signing checks, the facade it gets, and the warm-up of the pool at start and after a worker exits. */

import crypto from 'crypto';

const getOrBuildWalletFacadeMock = vi.hoisted(() => vi.fn(async (..._args: any[]) => ({})));
vi.mock('../../srv/submission/wallet-facade-builder', () => ({
    getOrBuildWalletFacade: getOrBuildWalletFacadeMock
}));
const walletWaitForSyncedStateMock = vi.hoisted(() => vi.fn(async (..._args: any[]) => ({ synced: true })));
const workerGone = vi.hoisted(() => ({ listeners: new Set<(reason: string, info: { workerId: string }) => void>() }));
vi.mock('../../srv/midnight/wallet-worker-client', () => ({
    walletWaitForSyncedState: walletWaitForSyncedStateMock,
    assignDedicatedWorker: vi.fn(),
    walletWorkerPoolConfig: () => ({ walletWorkers: 1, sponsorWorkers: 'shared' }),
    workerIdFor: () => 'default',
    onWorkerGone: (l: (reason: string, info: { workerId: string }) => void) => {
        workerGone.listeners.add(l);
        return () => workerGone.listeners.delete(l);
    }
}));

import {
    resolveFeeSponsor,
    ensureFeeSponsorFacade,
    prewarmFeeSponsorPool,
    prewarmSyncBudgetMs,
    rewarmSponsorsAfterWorkerExit,
    FeeSponsorError
} from '../../srv/submission/fee-sponsor';
import { __resetSponsorAccountsForTests } from '../../srv/submission/sponsor-sync-gate';
import { assignDedicatedWorker } from '../../srv/midnight/wallet-worker-client';
import { readPrewarmState } from '../../srv/utils/runtime-state';
import { deriveAccountId, deriveStoragePassword } from '../../srv/submission/wallet-material-factory';
import { encrypt } from '../../srv/utils/crypto';
import { walletSessionSeedBinding, walletSessionViewingKeyBinding } from '../../srv/utils/envelope-bindings';

const TEST_KEY = crypto.createHash('sha256').update('fee-sponsor-test-key').digest();
const VIEWING_KEY = 'ab'.repeat(32);
const SEED_HEX = 'cd'.repeat(64);

function sponsorRow(overrides: Record<string, any> = {}) {
    const sessionId = overrides.sessionId ?? 'sponsor-session-1';
    return {
        ID: 'row-uuid',
        sessionId,
        userId: 'platform-operator',
        isActive: true,
        encryptedViewingKey: encrypt(VIEWING_KEY, TEST_KEY, walletSessionViewingKeyBinding(sessionId)),
        encryptedSeedKey: encrypt(SEED_HEX, TEST_KEY, walletSessionSeedBinding(sessionId)),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ...overrides
    };
}

/** Fake db capturing the query so the WHERE scope is assertable. */
function makeDb(row: Record<string, any> | null) {
    const queries: any[] = [];
    return {
        queries,
        run: vi.fn(async (q: any): Promise<any> => { queries.push(q); return row; })
    };
}

function whereOf(db: ReturnType<typeof makeDb>): string {
    return JSON.stringify(db.queries[0] ?? {});
}

afterEach(() => {
    getOrBuildWalletFacadeMock.mockClear();
});

describe('resolveFeeSponsor', () => {
    it('resolves a same-user sponsor session with derived account material', async () => {
        const db = makeDb(sponsorRow({ userId: 'alice' }));
        const sponsor = await resolveFeeSponsor({
            db,
            sponsorSessionId: 'sponsor-session-1',
            requestingUserId: 'alice',
            encryptionKey: TEST_KEY
        });
        expect(sponsor.sponsorSessionId).toBe('sponsor-session-1');
        expect(sponsor.accountId).toBe(deriveAccountId(VIEWING_KEY));
        expect(sponsor.seedHex).toBe(SEED_HEX);
        expect(sponsor.syncStatePassphrase).toBe(deriveStoragePassword(VIEWING_KEY));
        // Non-platform lookup is scoped to the requesting user.
        expect(whereOf(db)).toContain('userId');
    });

    it('rejects an unauthenticated caller for a non-platform sponsor with 403', async () => {
        const db = makeDb(sponsorRow());
        await expect(resolveFeeSponsor({
            db,
            sponsorSessionId: 'sponsor-session-1',
            encryptionKey: TEST_KEY
        })).rejects.toMatchObject({ name: 'FeeSponsorError', status: 403 });
        expect(db.run).not.toHaveBeenCalled();
    });

    it('reads a foreign non-platform session back as 404 (scoped lookup finds nothing)', async () => {
        const db = makeDb(null); // userId scope excludes the foreign row
        await expect(resolveFeeSponsor({
            db,
            sponsorSessionId: 'sponsor-session-1',
            requestingUserId: 'mallory',
            encryptionKey: TEST_KEY
        })).rejects.toMatchObject({ status: 404 });
    });

    it('allows a platform-listed sponsor across users (no user scope in the lookup)', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-session-1');
        const db = makeDb(sponsorRow({ userId: 'platform-operator' }));
        const sponsor = await resolveFeeSponsor({
            db,
            sponsorSessionId: 'sponsor-session-1',
            requestingUserId: 'some-producer',
            encryptionKey: TEST_KEY
        });
        expect(sponsor.accountId).toBe(deriveAccountId(VIEWING_KEY));
        expect(whereOf(db)).not.toContain('userId');
    });

    it('rejects an expired sponsor session with 410', async () => {
        const db = makeDb(sponsorRow({ userId: 'alice', expiresAt: new Date(Date.now() - 1000).toISOString() }));
        await expect(resolveFeeSponsor({
            db,
            sponsorSessionId: 'sponsor-session-1',
            requestingUserId: 'alice',
            encryptionKey: TEST_KEY
        })).rejects.toMatchObject({ status: 410 });
    });

    it('a CONFIGURED platform sponsor does not expire (infrastructure, not a caller session)', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-session-1');
        const db = makeDb(sponsorRow({ userId: 'platform-operator', expiresAt: new Date(Date.now() - 60_000).toISOString() }));
        const sponsor = await resolveFeeSponsor({ db, sponsorSessionId: 'sponsor-session-1', requestingUserId: 'anyone', encryptionKey: TEST_KEY });
        expect(sponsor.accountId).toBe(deriveAccountId(VIEWING_KEY));
    });

    it('rejects a viewing-key-only sponsor session with 412 (cannot pay dust without the seed)', async () => {
        const db = makeDb(sponsorRow({ userId: 'alice', encryptedSeedKey: null }));
        await expect(resolveFeeSponsor({
            db,
            sponsorSessionId: 'sponsor-session-1',
            requestingUserId: 'alice',
            encryptionKey: TEST_KEY
        })).rejects.toMatchObject({ status: 412 });
    });

    it('maps an undecryptable session to 500 without leaking material', async () => {
        const otherKey = crypto.createHash('sha256').update('other').digest();
        const db = makeDb(sponsorRow({
            userId: 'alice',
            encryptedViewingKey: encrypt(VIEWING_KEY, otherKey, walletSessionViewingKeyBinding('sponsor-session-1')),
            encryptedSeedKey: encrypt(SEED_HEX, otherKey, walletSessionSeedBinding('sponsor-session-1'))
        }));
        await expect(resolveFeeSponsor({
            db,
            sponsorSessionId: 'sponsor-session-1',
            requestingUserId: 'alice',
            encryptionKey: TEST_KEY
        })).rejects.toMatchObject({ status: 500, code: 'INTERNAL' });
    });

    it('errors are FeeSponsorError instances (handlers map status)', async () => {
        const db = makeDb(null);
        const err = await resolveFeeSponsor({
            db, sponsorSessionId: 'x', requestingUserId: 'u', encryptionKey: TEST_KEY
        }).catch(e => e);
        expect(err).toBeInstanceOf(FeeSponsorError);
    });
});

describe('ensureFeeSponsorFacade', () => {
    it('initialises the sponsor facade with the sponsor seed and passphrase', async () => {
        const sponsor = {
            sponsorSessionId: 's-1',
            accountId: 'acct-1',
            seedHex: SEED_HEX,
            syncStatePassphrase: 'pass-1',
            accountIndex: 3
        };
        const cfg = {
            networkId: 'preview' as const,
            indexerHttpUrl: 'http://i',
            indexerWsUrl: 'ws://i',
            proofServerUrl: 'http://p',
            relayUrl: 'ws://r',
            // The calling session's account; the sponsor's own must win.
            accountIndex: 1
        };
        await ensureFeeSponsorFacade(sponsor, cfg);
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledWith('acct-1', {
            ...cfg,
            seedHex: SEED_HEX,
            syncStatePassphrase: 'pass-1',
            accountIndex: 3
        });
    });
});

describe('ensureFeeSponsorFacade worker choice', () => {

    it('gives a worker of its own to a pool sponsor only', async () => {
        const cfg = { networkId: 'preview' as const, indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i', proofServerUrl: 'http://p', relayUrl: 'ws://r' };
        const sponsor = (sponsorSessionId: string) => ({ sponsorSessionId, accountId: `acct-${sponsorSessionId}`, seedHex: SEED_HEX, syncStatePassphrase: 'p', accountIndex: 0 });
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1');
        vi.mocked(assignDedicatedWorker).mockClear();
        await ensureFeeSponsorFacade(sponsor('pinned-1'), cfg);
        expect(assignDedicatedWorker).not.toHaveBeenCalled();
        await ensureFeeSponsorFacade(sponsor('pool-1'), cfg);
        expect(assignDedicatedWorker).toHaveBeenCalledWith('acct-pool-1');
    });
});

describe('prewarmFeeSponsorPool (boot)', () => {
    it('warms every configured pool sponsor one after another and skips (logs) the ones that fail', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-session-1,sponsor-session-2');
        const order: string[] = [];
        const db = {
            run: vi.fn(async (q: any): Promise<any> => {
                const id = JSON.stringify(q).includes('sponsor-session-1') ? 'sponsor-session-1' : 'sponsor-session-2';
                order.push(`resolve:${id}`);
                return id === 'sponsor-session-1' ? sponsorRow({ sessionId: id }) : null; // #2 unknown -> 404
            })
        };
        getOrBuildWalletFacadeMock.mockImplementation(async (accountId: string) => { order.push(`facade:${accountId.slice(0, 4)}`); return {}; });
        walletWaitForSyncedStateMock.mockImplementation(async (accountId: string) => { order.push(`tip:${accountId.slice(0, 4)}`); return { synced: true }; });
        const infos: string[] = [], warns: string[] = [];
        const out = await prewarmFeeSponsorPool({
            db, encryptionKey: TEST_KEY, log: { info: (m) => infos.push(m), warn: (m) => warns.push(m) },
            facadeConfig: { networkId: 'preprod', indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i', proofServerUrl: 'http://p', relayUrl: 'ws://n' } as any
        });
        expect(out.warmed).toEqual(['sponsor-session-1']);
        expect(out.failed).toEqual(['sponsor-session-2']);
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(1);
        expect(getOrBuildWalletFacadeMock.mock.calls[0][0]).toBe(deriveAccountId(VIEWING_KEY));
        // serialized to the TIP: sponsor 1 resolve -> facade -> synced -> then sponsor 2
        const acct = deriveAccountId(VIEWING_KEY).slice(0, 4);
        expect(order).toEqual(['resolve:sponsor-session-1', `facade:${acct}`, `tip:${acct}`, 'resolve:sponsor-session-2']);
        expect(walletWaitForSyncedStateMock).toHaveBeenCalledWith(deriveAccountId(VIEWING_KEY), 30 * 60 * 1000);
        expect(infos.join(' ')).toMatch(/sponsor- facade ready in \d+s/);
        expect(infos.join(' ')).toMatch(/sponsor- at tip after \d+s; next sponsor/);
        expect(warns.join(' ')).toMatch(/sponsor- failed .*fails over at use time/);
    });

    it('a sponsor still behind at the sync budget is logged and the loop moves on; budget 0 skips the wait', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-session-1');
        const db = { run: vi.fn(async (): Promise<any> => sponsorRow({ sessionId: 'sponsor-session-1' })) };
        getOrBuildWalletFacadeMock.mockImplementation(async () => ({}));
        walletWaitForSyncedStateMock.mockImplementation(async () => { throw new Error('wallet sync stalled: no progress for 12 min'); });
        const warns: string[] = [];
        const cfg = { networkId: 'preprod', indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i', proofServerUrl: 'http://p', relayUrl: 'ws://n' } as any;
        const out = await prewarmFeeSponsorPool({ db, encryptionKey: TEST_KEY, syncBudgetMs: 5000, log: { info: () => {}, warn: (m) => warns.push(m) }, facadeConfig: cfg });
        expect(out.warmed).toEqual(['sponsor-session-1']);      // the facade IS warm; only the tip wait gave up
        expect(warns.join(' ')).toMatch(/not at tip within 5s .*wallet sync stalled.*fails over to a synced member/);
        walletWaitForSyncedStateMock.mockClear();
        await prewarmFeeSponsorPool({ db, encryptionKey: TEST_KEY, syncBudgetMs: 0, facadeConfig: cfg });
        expect(walletWaitForSyncedStateMock).not.toHaveBeenCalled();
    });

    it('publishes its progress for readiness: running while sponsors warm, finished with the counts afterwards', async () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-session-1');
        const db = { run: vi.fn(async (): Promise<any> => sponsorRow({ sessionId: 'sponsor-session-1' })) };
        const seen: boolean[] = [];
        getOrBuildWalletFacadeMock.mockImplementation(async () => { seen.push(readPrewarmState().running); return {}; });
        walletWaitForSyncedStateMock.mockImplementation(async () => ({ synced: true }));
        const cfg = { networkId: 'preprod', indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i', proofServerUrl: 'http://p', relayUrl: 'ws://n' } as any;
        await prewarmFeeSponsorPool({ db, encryptionKey: TEST_KEY, facadeConfig: cfg });
        expect(seen).toEqual([true]);
        expect(readPrewarmState()).toMatchObject({ running: false, total: 1, warmed: 1, failed: 0 });
        expect(readPrewarmState().finishedAt).toBeTruthy();
    });

    it('prewarmSyncBudgetMs: default 30 min, env override, invalid values fall back', () => {
        expect(prewarmSyncBudgetMs({})).toBe(30 * 60 * 1000);
        expect(prewarmSyncBudgetMs({ NIGHTGATE_SPONSOR_PREWARM_SYNC_MS: '0' })).toBe(0);
        expect(prewarmSyncBudgetMs({ NIGHTGATE_SPONSOR_PREWARM_SYNC_MS: '600000' })).toBe(600000);
        expect(prewarmSyncBudgetMs({ NIGHTGATE_SPONSOR_PREWARM_SYNC_MS: 'abc' })).toBe(30 * 60 * 1000);
        expect(prewarmSyncBudgetMs({ NIGHTGATE_SPONSOR_PREWARM_SYNC_MS: '-5' })).toBe(30 * 60 * 1000);
    });

    it('is a no-op without a configured pool', async () => {
        const out = await prewarmFeeSponsorPool({ db: { run: vi.fn() }, facadeConfig: {} as any });
        expect(out).toEqual({ warmed: [], failed: [] });
        expect(getOrBuildWalletFacadeMock).not.toHaveBeenCalled();
    });
});

describe('rewarmSponsorsAfterWorkerExit', () => {
    const cfg = { networkId: 'preprod', indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i', proofServerUrl: 'http://p', relayUrl: 'ws://n' } as any;
    const exit = (reason: string, workerId = 'default') => { for (const l of workerGone.listeners) l(reason, { workerId }); };
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

    beforeEach(() => {
        vi.useFakeTimers();
        __resetSponsorAccountsForTests();
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-session-1');
        getOrBuildWalletFacadeMock.mockImplementation(async () => ({}));
        walletWaitForSyncedStateMock.mockImplementation(async () => ({ synced: true }));
    });
    afterEach(() => {
        vi.useRealTimers();
        workerGone.listeners.clear();
    });

    async function resolvedOnce(db: { run: any }) {
        // A sponsor is known to the gate only after it was resolved once, as at boot.
        await resolveFeeSponsor({ db, sponsorSessionId: 'sponsor-session-1', encryptionKey: TEST_KEY });
        getOrBuildWalletFacadeMock.mockClear();
    }

    it('loads the sponsors of an exited worker again after the delay', async () => {
        const db = { run: vi.fn(async (): Promise<any> => sponsorRow({ sessionId: 'sponsor-session-1' })) };
        await resolvedOnce(db);
        const warns: string[] = [];
        const stop = rewarmSponsorsAfterWorkerExit({ db, encryptionKey: TEST_KEY, facadeConfig: cfg, delayMs: 30_000, log: { info: () => {}, warn: (m) => warns.push(m) } });
        exit('exit');
        expect(warns.join(' ')).toMatch(/worker default exited; loading 1 pool sponsor\(s\) again in 30s/);
        await vi.advanceTimersByTimeAsync(29_000);
        expect(getOrBuildWalletFacadeMock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        await settle();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(1);
        expect(getOrBuildWalletFacadeMock.mock.calls[0][0]).toBe(deriveAccountId(VIEWING_KEY));
        stop();
    });

    it('ignores a planned stop, another worker and sponsors never resolved', async () => {
        const db = { run: vi.fn(async (): Promise<any> => sponsorRow({ sessionId: 'sponsor-session-1' })) };
        const stop = rewarmSponsorsAfterWorkerExit({ db, encryptionKey: TEST_KEY, facadeConfig: cfg, delayMs: 0 });
        exit('exit');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(getOrBuildWalletFacadeMock).not.toHaveBeenCalled();
        await resolvedOnce(db);
        exit('stop');
        exit('exit', 'user-1');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(getOrBuildWalletFacadeMock).not.toHaveBeenCalled();
        stop();
    });

    it('loads a sponsor once more when its worker exits during the load', async () => {
        const db = { run: vi.fn(async (): Promise<any> => sponsorRow({ sessionId: 'sponsor-session-1' })) };
        await resolvedOnce(db);
        let failWait!: (err: Error) => void;
        walletWaitForSyncedStateMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { failWait = reject; }));
        const stop = rewarmSponsorsAfterWorkerExit({ db, encryptionKey: TEST_KEY, facadeConfig: cfg, delayMs: 10_000, log: { info: () => {}, warn: () => {} } });
        exit('exit');
        await vi.advanceTimersByTimeAsync(10_000);
        await settle();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(1);
        exit('exit'); // the worker goes while the sponsor waits for the tip
        failWait(new Error('wallet worker exited'));
        await settle();
        await vi.advanceTimersByTimeAsync(20_000);
        await settle();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(2);
        stop();
    });

    it('retries a failed load with a doubled wait and stops on shutdown', async () => {
        const db = { run: vi.fn(async (): Promise<any> => sponsorRow({ sessionId: 'sponsor-session-1' })) };
        await resolvedOnce(db);
        getOrBuildWalletFacadeMock.mockImplementation(async () => { throw new Error('No response received from RPC endpoint in 60s'); });
        const stop = rewarmSponsorsAfterWorkerExit({ db, encryptionKey: TEST_KEY, facadeConfig: cfg, delayMs: 10_000, log: { info: () => {}, warn: () => {} } });
        exit('exit');
        exit('exit'); // a second exit while queued schedules nothing more
        await vi.advanceTimersByTimeAsync(10_000);
        await settle();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(19_000);
        await settle();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_000);
        await settle();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(2);
        stop();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(2);
        exit('exit');
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledTimes(2);
    });
});
