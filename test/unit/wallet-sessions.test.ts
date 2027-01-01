/** The wallet session handlers of srv/sessions/wallet-sessions.ts on a stub service. */

import { runInJobExecutionContext } from '../../srv/submission/job-execution-context';
const mockDbRun = vi.fn();
const selectWhereSpy = vi.hoisted(() => (vi.fn()));
const updateWhereSpy = vi.hoisted(() => (vi.fn()));
const updateSetSpy = vi.hoisted(() => (vi.fn()));
const insertEntriesSpy = vi.hoisted(() => (vi.fn()));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        env: {
            requires: {
                nightgate: {}
            }
        },
        ql: {
            SELECT: {
                one: {
                    from: vi.fn().mockReturnValue({
                        where: selectWhereSpy
                    })
                },
                from: vi.fn().mockReturnValue({
                    columns: vi.fn().mockReturnValue({ where: vi.fn() })
                })
            },
            INSERT: {
                into: vi.fn().mockReturnValue({
                    entries: insertEntriesSpy
                })
            },
            UPDATE: {
                entity: vi.fn().mockReturnValue({
                    set: updateSetSpy.mockReturnValue({
                        where: updateWhereSpy
                    })
                })
            }
        },
        utils: {
            uuid: vi.fn(() => 'generated-id')
        },
        log: mockedCdsLog()
    };
    cds.default = cds;
    return cds;
});

const mockEvictWalletFacade = vi.hoisted(() => (vi.fn()));
const mockGetOrBuildWalletFacade = vi.hoisted(() => (vi.fn()));
const mockDeriveAccountId = vi.hoisted(() => (vi.fn()));
const mockDeriveStoragePassword = vi.hoisted(() => (vi.fn()));
const mockWalletRegisterDustGeneration = vi.hoisted(() => (vi.fn()));
const mockWalletDeregisterDustGeneration = vi.hoisted(() => (vi.fn()));
const mockWalletTransferToken = vi.hoisted(() => (vi.fn()));
const mockWalletGetBalance = vi.hoisted(() => (vi.fn()));
const mockWalletEstimateTransferFee = vi.hoisted(() => (vi.fn()));
const mockWalletWaitForSyncedState = vi.hoisted(() => (vi.fn()));
const mockWalletGetSyncProgress = vi.hoisted(() => (vi.fn()));

vi.mock('../../srv/midnight/wallet-worker-client', () => ({
    walletWaitForSyncedState: mockWalletWaitForSyncedState,
    walletGetSyncProgress: mockWalletGetSyncProgress,
    walletRegisterDustGeneration: mockWalletRegisterDustGeneration,
    walletDeregisterDustGeneration: mockWalletDeregisterDustGeneration,
    walletTransferToken: mockWalletTransferToken,
    walletGetBalance: mockWalletGetBalance,
    walletEstimateTransferFee: mockWalletEstimateTransferFee
}));

const mockHasWalletFacade = vi.hoisted(() => (vi.fn(() => false)));
const mockGetFacadeOrigin = vi.hoisted(() => vi.fn((): any => null));
vi.mock('../../srv/submission/wallet-facade-builder', () => ({
    evictWalletFacade: mockEvictWalletFacade,
    getOrBuildWalletFacade: mockGetOrBuildWalletFacade,
    hasWalletFacade: mockHasWalletFacade,
    getFacadeOrigin: (...a: unknown[]) => (mockGetFacadeOrigin as any)(...a)
}));

const mockAdoptFormerSpellings = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
const mockForgetAccountKeys = vi.hoisted(() => vi.fn(async () => undefined));
const mockForgetSessionDerivations = vi.hoisted(() => vi.fn());
vi.mock('../../srv/submission/wallet-material-factory', () => ({
    deriveAccountId: mockDeriveAccountId,
    deriveStoragePassword: mockDeriveStoragePassword,
    adoptFormerSpellings: mockAdoptFormerSpellings,
    forgetAccountKeys: mockForgetAccountKeys,
    forgetSessionDerivations: mockForgetSessionDerivations
}));

// connectWalletForSigning's fail-closed check derives the seed's viewing key
// via the real ESM SDK; stub it to activeSessionRow()'s viewing key so the
// happy paths pass. Real derivation: wallet-derivation-real-sdk.test.ts.
const mockDeriveViewingKeyForAccount = vi.hoisted(() => (vi.fn(async () => 'a'.repeat(64))));
vi.mock('../../srv/utils/wallet-info', async () => {
    const actual = await vi.importActual<typeof import('../../srv/utils/wallet-info')>('../../srv/utils/wallet-info');
    return {
        ...actual,
        deriveViewingKeyForAccount: (...args: unknown[]) => (mockDeriveViewingKeyForAccount as any)(...args),
        // The real code until a test sets its own answer; mockReset brings the real code back.
        deriveWalletInfo: vi.fn(actual.deriveWalletInfo),
        resolveBip39SeedHex: vi.fn(actual.resolveBip39SeedHex)
    };
});

// startJob answers a fixed jobId per kind. A test runs the stored command itself with runPersistedCommand.
const mockStartJob = vi.hoisted(() => (vi.fn(async (args: any) => ({ jobId: `job-${args.kind}-test`, status: 'pending' as const }))));
// Pass-through spy: the ambient-tx detach is an integration concern; handler
// logic under test must behave identically inside and outside the scope, but
// tests assert the read handlers actually route their session reads through it.
const mockRunWithoutAmbientTx = vi.hoisted(() => (vi.fn((fn: () => Promise<unknown>) => fn())));
const mockSupersedeQueuedJobs = vi.hoisted(() => (vi.fn(async () => 0)));
const mockFindLatestJob = vi.hoisted(() => (vi.fn(async (): Promise<{ ID: string; status: string } | null> => null)));
const MockJobAdmissionBusyError = vi.hoisted(() => class MockJobAdmissionBusyError extends Error {
    readonly status = 503; readonly code = 'JOB_ADMISSION_BUSY'; readonly retryAfterSeconds = 2; readonly $sanitize = false;
});
vi.mock('../../srv/submission/background-jobs', async () => ({
    JobAdmissionBusyError: MockJobAdmissionBusyError,
    startJob: (...args: unknown[]) => (mockStartJob as any)(...args),
    ...(await vi.importActual<typeof import('../fixtures/job-registrations')>('../fixtures/job-registrations')).jobRegistrations,
    runWithoutAmbientTx: (fn: () => Promise<unknown>) => (mockRunWithoutAmbientTx as any)(fn),
    supersedeQueuedJobs: (...args: unknown[]) => (mockSupersedeQueuedJobs as any)(...args),
    findLatestJob: (...args: unknown[]) => (mockFindLatestJob as any)(...args)
}));

import cds from '@sap/cds';
import { decrypt, encrypt, getEncryptionKey } from '../../srv/utils/crypto';
import { walletSessionSeedBinding, walletSessionViewingKeyBinding } from '../../srv/utils/envelope-bindings';
import { RateLimiter } from '../../srv/utils/rate-limiter';
import { registerWalletSessionHandlers, startSessionCleanup, closeSessionsFromPreviousProcess } from '../../srv/sessions/wallet-sessions';
import { __resetRateLimitersForTests } from '../../srv/utils/rate-classes';
import type { WalletBalanceSnapshot } from '../../srv/midnight/wallet-worker-client';
import { fakeRequest, fakeService, type FakeRequestOptions } from '../fixtures/fake-request';
import { jobRow } from '../fixtures/job-rows';
import { finalizerOf, processorOf } from '../fixtures/job-registrations';
import { evidenceOf, runFinalizer } from '../fixtures/run-finalizer';
import { deriveWalletInfo, resolveBip39SeedHex, type WalletInfo } from '../../srv/utils/wallet-info';
import { TEST_MNEMONIC } from '../fixtures/mnemonic';
import { setRequires } from '../fixtures/cds-env';

/** A full worker balance. Free dust notes follow the worker's rule when a test leaves them out. */
function balanceOf(partial: Partial<WalletBalanceSnapshot>): WalletBalanceSnapshot {
    const total = partial.dustUtxoCount ?? 0;
    const pending = partial.dustPendingCount ?? 0;
    return {
        shieldedNight: '0', unshieldedNight: '0', shieldedTokens: [], dustBalance: '0',
        registeredNightUtxoCount: 0, totalNightUtxoCount: 0, dustUtxoCount: total, dustPendingCount: pending,
        dustPendingValue: '0', dustRestoreCount: 0, dustAvailableCount: Math.max(0, total - pending), ...partial
    };
}

async function runPersistedCommand(args: any): Promise<unknown> {
    const processor = processorOf(args.kind, args.commandVersion);
    const encKey = getEncryptionKey();
    mockDbRun.mockResolvedValueOnce({
        ID: 'row-command', sessionId: args.sessionId, isActive: true,
        encryptedViewingKey: encrypt('a'.repeat(64), encKey, walletSessionViewingKeyBinding(args.sessionId)),
        encryptedSeedKey: encrypt('a'.repeat(128), encKey, walletSessionSeedBinding(args.sessionId)),
        expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    return processor(args.command, jobRow('job-test', {
        kind: args.kind, sessionId: args.sessionId, requestedBy: args.requestedBy,
        commandVersion: args.commandVersion, command: JSON.stringify(args.command)
    }));
}

const TEST_USER_ID = 'test-user';

/** Sessions are bound to a user, so every request carries one. */
/** Runs one pass of the sweep that startSessionCleanup schedules every 15 minutes, and returns its timer. */
async function runCleanupPass(db: Parameters<typeof startSessionCleanup>[0]): Promise<ReturnType<typeof startSessionCleanup>> {
    let pass: (() => Promise<void>) | undefined;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => Promise<void>) => {
        pass = handler;
        return {} as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval);
    let timer: ReturnType<typeof startSessionCleanup>;
    try {
        timer = startSessionCleanup(db);
    } finally {
        setIntervalSpy.mockRestore();
    }
    if (!pass) throw new Error('startSessionCleanup scheduled no sweep');
    await pass();
    return timer;
}

const createMockRequest = (data: Record<string, unknown>, options: FakeRequestOptions = {}) => fakeRequest(data, { user: { id: TEST_USER_ID }, ...options });

// nightgate-config.ts reads these variables before the mocked cds.env, so a value from the shell would win.
const NIGHTGATE_ENV_KEYS = [
    'NIGHTGATE_NETWORK',
    'NIGHTGATE_NODE_URL',
    'NIGHTGATE_CRAWLER_NODE_URL',
    'NIGHTGATE_CRAWLER_ENABLED',
    'NIGHTGATE_INDEXER_HTTP_URL',
    'NIGHTGATE_INDEXER_WS_URL',
    'NIGHTGATE_PROOF_SERVER_URL'
] as const;

describe('wallet session handlers', () => {
    const mockService = fakeService();
    const registeredHandlers = mockService.handlers;

    beforeEach(() => {
        __resetRateLimitersForTests();
        vi.clearAllMocks();
        for (const key of NIGHTGATE_ENV_KEYS) vi.stubEnv(key, undefined);
        mockDbRun.mockReset();
        selectWhereSpy.mockReset();
        updateWhereSpy.mockReset();
        updateSetSpy.mockClear();
        insertEntriesSpy.mockReset();
        Object.keys(registeredHandlers).forEach(k => delete registeredHandlers[k]);
        setRequires({ nightgate: { network: 'preprod' } });
        mockDeriveAccountId.mockReturnValue('acct-derived');
        mockDeriveStoragePassword.mockReturnValue('storage-pass-derived');
        mockGetOrBuildWalletFacade.mockResolvedValue({ facade: {} });
        mockWalletWaitForSyncedState.mockResolvedValue({ synced: true });
        mockEvictWalletFacade.mockResolvedValue(undefined);
        registerWalletSessionHandlers(mockService, { run: mockDbRun });
    });

    /** Build an active session row whose encrypted fields decrypt back to known values. */
    function activeSessionRow(opts: { withSeed?: boolean; expiresInMs?: number; sessionId?: string } = {}) {
        const encKey = getEncryptionKey();
        const future = opts.expiresInMs ?? 60_000;
        const sessionId = opts.sessionId ?? 'sess-1';
        return {
            ID: 'row-1',
            sessionId,
            isActive: true,
            encryptedViewingKey: encrypt('a'.repeat(64), encKey, walletSessionViewingKeyBinding(sessionId)),
            encryptedSeedKey: opts.withSeed === false ? null : encrypt('b'.repeat(128), encKey, walletSessionSeedBinding(sessionId)),
            expiresAt: new Date(Date.now() + future).toISOString()
        };
    }

    it('connectWallet rejects rate-limited clients before validating or inserting a session', async () => {
        const checkSpy = vi.spyOn(RateLimiter.prototype, 'checkMany').mockReturnValue({ allowed: false, retryAfterMs: 1500, limit: 10, remaining: 0, resetMs: 1500 });

        try {
            const handler = registeredHandlers['connectWallet'];
            const req = createMockRequest({ viewingKey: 'not-even-validated' });

            await handler(req);

            expect(checkSpy).toHaveBeenCalledWith(expect.stringMatching(/^user=.*:wallet$/), 1);
            expect(req.reject).toHaveBeenCalledWith(429, 'Rate limited (wallet: 10 per minute). Retry after 2s');
            expect(insertEntriesSpy).not.toHaveBeenCalled();
        } finally {
            checkSpy.mockRestore();
        }
    });

    it('connectWallet creates a new active session for valid viewing keys', async () => {
        mockDbRun.mockResolvedValueOnce(1);

        const handler = registeredHandlers['connectWallet'];
        const req = createMockRequest({ viewingKey: 'a'.repeat(64) });
        const result = await handler(req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(insertEntriesSpy).toHaveBeenCalledWith(expect.objectContaining({
            viewingKeyHash: expect.any(String),
            encryptedViewingKey: expect.any(String),
            isActive: true
        }));
        expect(result).toEqual(expect.objectContaining({
            sessionId: 'generated-id',
            isActive: true
        }));
        expect(result.sessionToken).toBeUndefined();
        expect('ID' in result).toBe(false);
        expect('ID' in insertEntriesSpy.mock.calls[0][0]).toBe(false);
    });

    it('connectWallet looks for the wallet under another spelling before it stores the session', async () => {
        const order: string[] = [];
        mockAdoptFormerSpellings.mockImplementationOnce(async () => { order.push('adopt'); return null; });
        mockDbRun.mockImplementationOnce(async () => { order.push('insert'); return 1; });

        const req = createMockRequest({ viewingKey: 'a'.repeat(64) });
        await registeredHandlers['connectWallet'](req);

        expect(order).toEqual(['adopt', 'insert']);
        expect(mockAdoptFormerSpellings).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'a'.repeat(64), undefined);
    });

    it('connectWallet stores no session when the move of the wallet is refused', async () => {
        const blocked = Object.assign(new Error('held under another spelling'), { code: 'ACCOUNT_MOVE_BLOCKED' });
        mockAdoptFormerSpellings.mockRejectedValueOnce(blocked);

        const req = createMockRequest({ viewingKey: 'a'.repeat(64) });
        await expect(registeredHandlers['connectWallet'](req)).rejects.toBe(blocked);
        expect(insertEntriesSpy).not.toHaveBeenCalled();
    });

    it('connectWallet forgets the keys in memory when its request fails', async () => {
        mockDbRun.mockResolvedValueOnce(1);
        const req = createMockRequest({ viewingKey: 'a'.repeat(64) });
        await registeredHandlers['connectWallet'](req);

        const [event, onFailed] = req.on.mock.calls[0];
        expect(event).toBe('failed');
        expect(mockForgetAccountKeys).not.toHaveBeenCalled();
        onFailed();
        expect(mockForgetAccountKeys).toHaveBeenCalledWith('a'.repeat(64));
    });

    it('connectWallet keys the rate limit by principal and uses the default TTL when no config is present', async () => {
        const checkSpy = vi.spyOn(RateLimiter.prototype, 'checkMany');
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        setRequires({});
        mockDbRun.mockResolvedValueOnce(1);

        try {
            const handler = registeredHandlers['connectWallet'];
            const req = createMockRequest({ viewingKey: 'a'.repeat(64) });
            const result = await handler(req);

            expect(checkSpy).toHaveBeenCalledWith(expect.stringMatching(/^user=.*:wallet$/), 1);
            expect(result.expiresAt).toBe(new Date(1_700_086_400_000).toISOString());
            expect(insertEntriesSpy).toHaveBeenCalledWith(expect.objectContaining({
                expiresAt: new Date(1_700_086_400_000).toISOString()
            }));
        } finally {
            nowSpy.mockRestore();
            checkSpy.mockRestore();
        }
    });

    it('connectWallet uses the configured session TTL from nightgate config', async () => {
        const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        setRequires({ nightgate: { sessionTtlMs: 60_000 } });
        mockDbRun.mockResolvedValueOnce(1);

        try {
            const handler = registeredHandlers['connectWallet'];
            const req = createMockRequest({ viewingKey: 'a'.repeat(64) });
            const result = await handler(req);

            expect(result.expiresAt).toBe(new Date(1_700_000_060_000).toISOString());
            expect(insertEntriesSpy).toHaveBeenCalledWith(expect.objectContaining({
                expiresAt: new Date(1_700_000_060_000).toISOString()
            }));
        } finally {
            nowSpy.mockRestore();
        }
    });

    it('connectWallet rejects invalid viewing keys before inserting a session', async () => {
        const handler = registeredHandlers['connectWallet'];
        const req = createMockRequest({ viewingKey: 'not-hex' });

        await handler(req);

        expect(req.reject).toHaveBeenCalledWith(400, 'viewingKey must be hex-encoded');
        expect(insertEntriesSpy).not.toHaveBeenCalled();
    });

    it('disconnectWallet rejects requests without a sessionId', async () => {
        const handler = registeredHandlers['disconnectWallet'];
        const req = createMockRequest({});

        await handler(req);

        expect(req.reject).toHaveBeenCalledWith(400, 'sessionId is required');
        expect(mockDbRun).not.toHaveBeenCalled();
    });

    it('disconnectWallet rejects unknown sessions', async () => {
        mockDbRun.mockResolvedValueOnce(null);

        const handler = registeredHandlers['disconnectWallet'];
        const req = createMockRequest({ sessionId: 'missing-session' });
        await handler(req);

        expect(selectWhereSpy).toHaveBeenCalledWith({ sessionId: 'missing-session', userId: TEST_USER_ID });
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND' }));
    });

    it('disconnectWallet looks sessions up by sessionId', async () => {
        mockDbRun.mockResolvedValueOnce({
            sessionId: 'public-session-1',
            isActive: true,
            expiresAt: new Date(Date.now() + 60_000).toISOString()
        });
        mockDbRun.mockResolvedValueOnce(1);

        const handler = registeredHandlers['disconnectWallet'];
        const req = createMockRequest({ sessionId: 'public-session-1' });
        const result = await handler(req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({ sessionId: 'public-session-1', isActive: false });
        expect(selectWhereSpy).toHaveBeenCalledWith({ sessionId: 'public-session-1', userId: TEST_USER_ID });
        expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: 'public-session-1', userId: TEST_USER_ID, isActive: true });
        expect(mockForgetSessionDerivations).toHaveBeenCalledWith(['public-session-1']);
    });

    it('disconnectWallet marks expired sessions by sessionId before rejecting', async () => {
        mockDbRun.mockResolvedValueOnce({
            sessionId: 'public-session-2',
            isActive: true,
            expiresAt: new Date(Date.now() - 60_000).toISOString()
        });
        mockDbRun.mockResolvedValueOnce(1);

        const handler = registeredHandlers['disconnectWallet'];
        const req = createMockRequest({ sessionId: 'public-session-2' });
        await handler(req);

        expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: 'public-session-2', userId: TEST_USER_ID, isActive: true });
        expect(mockForgetSessionDerivations).toHaveBeenCalledWith(['public-session-2']);
        expect(req.reject).toHaveBeenCalledWith(410, 'Session expired');
    });

    // Boot hygiene: a session is a per-connect handle owned by a caller in a
    // specific process, so an ungraceful stop leaks it for the full 24h TTL.
    describe('closeSessionsFromPreviousProcess', () => {

        it('closes every active session and clears its key material', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
            const db = {
                run: vi.fn()
                    .mockResolvedValueOnce([{ sessionId: 'a' }, { sessionId: 'b' }])
                    .mockResolvedValueOnce(2)
            };

            expect(await closeSessionsFromPreviousProcess(db)).toEqual(['a', 'b']);
            expect(updateSetSpy).toHaveBeenCalledWith(expect.objectContaining({
                isActive: false,
                encryptedViewingKey: null,
                encryptedSeedKey: null
            }));
            expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: { in: ['a', 'b'] } });
        });

        // Their ids are pinned in the deployment config and usable by ANY
        // caller, so they are deliberately process-independent. Closing one
        // would break sponsored submissions until an operator pinned a new id.
        it('exempts configured fee-sponsor sessions', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-1');
            const db = {
                run: vi.fn()
                    .mockResolvedValueOnce([{ sessionId: 'a' }, { sessionId: 'sponsor-1' }])
                    .mockResolvedValueOnce(1)
            };

            expect(await closeSessionsFromPreviousProcess(db)).toEqual(['a']);
            expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: { in: ['a'] } });
        });

        // Closing a session revokes its signing key, and only a new connectWalletForSigning brings it back.
        // So a pool member left out of the config for a while keeps its key across a restart.
        it('keeps sessions holding a signing key, closes the rest', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
            const db = {
                run: vi.fn()
                    .mockResolvedValueOnce([
                        { sessionId: 'viewing-only', encryptedSeedKey: null },
                        { sessionId: 'keyed', encryptedSeedKey: 'enc:seed' },
                        { sessionId: 'other', encryptedSeedKey: '' }
                    ])
                    .mockResolvedValueOnce(2)
            };

            expect(await closeSessionsFromPreviousProcess(db)).toEqual(['viewing-only', 'other']);
            expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: { in: ['viewing-only', 'other'] } });
        });

        it('does not write when only exempt sessions are active', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-1');
            const db = { run: vi.fn().mockResolvedValueOnce([{ sessionId: 'sponsor-1' }]) };

            expect(await closeSessionsFromPreviousProcess(db)).toEqual([]);
            expect(db.run).toHaveBeenCalledTimes(1);
        });

        it('chunks the UPDATE so a large backlog stays within driver limits', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
            const many = Array.from({ length: 450 }, (_, i) => ({ sessionId: `s${i}` }));
            const db = { run: vi.fn().mockResolvedValueOnce(many).mockResolvedValue(200) };

            expect(await closeSessionsFromPreviousProcess(db)).toHaveLength(450);
            // 1 SELECT + 3 UPDATEs (200 + 200 + 50).
            expect(db.run).toHaveBeenCalledTimes(4);
        });
    });

    it('session cleanup moves the expiry of pool sponsors and warns before it removes a signing key', async () => {
        const warn = vi.mocked(cds.log('nightgate:sessions').warn);
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-in-pool');
        const db = {
            run: vi.fn()
                .mockResolvedValueOnce(1)
                .mockResolvedValueOnce(1)
                .mockResolvedValueOnce([{ sessionId: 'removed-sponsor-1', encryptedSeedKey: 'seed', userId: 'u' }])
                .mockResolvedValue([])
        };
        updateWhereSpy.mockClear();
        await runCleanupPass(db);
        const movedExpiry = updateWhereSpy.mock.calls.filter(([where]: any[]) => where?.sessionId?.in?.[0] === 'sponsor-in-pool');
        expect(movedExpiry).toHaveLength(2);
        expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: { in: ['removed-sponsor-1'] } });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('removed-'));
    });

    it('startSessionCleanup is a no-op when nothing is expiring', async () => {
        vi.useFakeTimers();
        // Cleanup SELECTs the expiring rows first; with none, it neither
        // UPDATEs nor evicts.
        const db = { run: vi.fn().mockResolvedValueOnce([]) };

        try {
            const timer = startSessionCleanup(db);
            await vi.advanceTimersByTimeAsync(15 * 60 * 1000);

            expect(db.run).toHaveBeenCalledTimes(1);
            expect(mockEvictWalletFacade).not.toHaveBeenCalled();
            clearInterval(timer);
        } finally {
            vi.useRealTimers();
        }
    });

    // The sweep must not evict a facade that another active session of the
    // same wallet still uses.

    it('session cleanup keeps the facade when another active session uses the same wallet', async () => {
        const encKey = getEncryptionKey();
        const db = {
            run: vi.fn()
                .mockResolvedValueOnce([{ sessionId: 'old-1', viewingKeyHash: 'hash-a', encryptedViewingKey: encrypt('a'.repeat(64), encKey, walletSessionViewingKeyBinding('old-1')), userId: 'owner-1' }])
                .mockResolvedValueOnce(1)                          // deactivate UPDATE (runs FIRST)
                .mockResolvedValueOnce([{ sessionId: 'live-1', userId: 'owner-1' }]) // guard: live sibling remains
        };
        await runCleanupPass(db);
        expect(mockEvictWalletFacade).not.toHaveBeenCalled();
        expect(db.run).toHaveBeenCalledTimes(3);
    });

    it('session cleanup skips configured platform sponsor sessions (they do not expire, their keys stay)', async () => {
        const encKey = getEncryptionKey();
        const row = (id: string, hash: string) => ({ sessionId: id, viewingKeyHash: hash, encryptedViewingKey: encrypt('a'.repeat(64), encKey, walletSessionViewingKeyBinding(id)), userId: 'owner-1' });
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-sponsor-1');
        const db = {
            run: vi.fn()
                .mockResolvedValueOnce(1)   // expiry of the pool sponsors, at the start
                .mockResolvedValueOnce(1)   // and on this run
                .mockResolvedValueOnce([row('pool-sponsor-1', 'hash-pool'), row('caller-1', 'hash-c')])
                .mockResolvedValueOnce(1)   // deactivate UPDATE: ONLY the caller row
                .mockResolvedValueOnce([])  // guard for the caller's wallet
        };
        await runCleanupPass(db);
        // The deactivating UPDATE names ONLY the caller row (the cds mock's
        // updateWhereSpy records the where clause).
        expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: { in: ['caller-1'] } });
        expect(mockForgetSessionDerivations).toHaveBeenCalledWith(['caller-1']);
        expect(mockEvictWalletFacade).toHaveBeenCalledTimes(1); // the caller's wallet only
    });

    it('session cleanup keeps the facade when the surviving sibling is an EXPIRED platform sponsor', async () => {
        // A SQL `expiresAt > now` does not know that a platform sponsor never expires. Disconnecting a sibling session
        // of the same wallet would then evict the facade the pool sponsors from.
        const encKey = getEncryptionKey();
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-sponsor-9');
        const longAgo = new Date(Date.now() - 86_400_000).toISOString();
        const db = {
            run: vi.fn()
                .mockResolvedValueOnce(1)   // expiry of the pool sponsors, at the start
                .mockResolvedValueOnce(1)   // and on this run
                .mockResolvedValueOnce([{ sessionId: 'caller-9', viewingKeyHash: 'hash-shared', encryptedViewingKey: encrypt('a'.repeat(64), encKey, walletSessionViewingKeyBinding('caller-9')), userId: 'owner-9' }])
                .mockResolvedValueOnce(1)
                // The guard reads active rows WITH their expiry and judges
                // them itself: the sponsor row is long past its TTL and still counts.
                .mockResolvedValueOnce([{ sessionId: 'pool-sponsor-9', expiresAt: longAgo, userId: 'owner-9' }])
        };
        await runCleanupPass(db);
        expect(mockEvictWalletFacade).not.toHaveBeenCalled();
        expect(db.run).toHaveBeenCalledTimes(5);
    });

    it('session cleanup evicts once per wallet when only expiring rows reference it', async () => {
        const encKey = getEncryptionKey();
        const expiringRow = (id: string) => ({ sessionId: id, viewingKeyHash: 'hash-a', encryptedViewingKey: encrypt('a'.repeat(64), encKey, walletSessionViewingKeyBinding(id)), userId: 'owner-1' });
        const db = {
            run: vi.fn()
                .mockResolvedValueOnce([expiringRow('old-1'), expiringRow('old-2')])
                .mockResolvedValueOnce(2)   // deactivate UPDATE first (both rows)
                .mockResolvedValueOnce([])  // guard: no live session left for this wallet
        };
        await runCleanupPass(db);
        // One wallet -> one guard lookup -> one eviction, despite two rows.
        expect(mockEvictWalletFacade).toHaveBeenCalledTimes(1);
        expect(mockEvictWalletFacade).toHaveBeenCalledWith('acct-derived');
        expect(db.run).toHaveBeenCalledTimes(3);
    });

    it('session cleanup still evicts legacy rows without a viewingKeyHash; a key that does not decrypt or is cleared stops nothing', async () => {
        const encKey = getEncryptionKey();
        const db = {
            run: vi.fn()
                .mockResolvedValueOnce([
                    { sessionId: 'old-legacy', encryptedViewingKey: encrypt('a'.repeat(64), encKey, walletSessionViewingKeyBinding('old-legacy')) },
                    { sessionId: 'old-garbage', encryptedViewingKey: 'garbage-not-decryptable' },
                    { sessionId: 'old-cleared', encryptedViewingKey: null }
                ])
                .mockResolvedValueOnce(3)   // deactivate UPDATE
        };
        await runCleanupPass(db);
        expect(mockEvictWalletFacade).toHaveBeenCalledTimes(1);
        expect(mockEvictWalletFacade).toHaveBeenCalledWith('acct-derived');
        expect(db.run).toHaveBeenCalledTimes(2); // no guard SELECT without a hash
    });

    it('startSessionCleanup ignores cleanup errors and supports timers without unref', async () => {
        const db = { run: vi.fn().mockRejectedValue(new Error('cleanup failed')) };

        await expect(runCleanupPass(db)).resolves.toEqual({});
    });

    describe('deriveWalletInfo handler', () => {
        const INFO: WalletInfo = {
            viewingKey: 'a'.repeat(64), shieldedAddress: 'mn_shield-addr_test', nightAddress: 'mn_addr_test',
            dustAddress: 'mn_dust_test', attesterId: 'b'.repeat(64), accountIndex: 0, network: 'preview'
        };
        beforeEach(() => {
            vi.mocked(resolveBip39SeedHex).mockReturnValue('c'.repeat(128));
            vi.mocked(deriveWalletInfo).mockResolvedValue(INFO);
        });
        afterEach(() => {
            vi.mocked(resolveBip39SeedHex).mockReset();
            vi.mocked(deriveWalletInfo).mockReset();
        });

        it('rejects rate-limited clients with 429 before deriving', async () => {
            const spy = vi.spyOn(RateLimiter.prototype, 'checkMany')
                .mockReturnValue({ allowed: false, retryAfterMs: 30_000, limit: 10, remaining: 0, resetMs: 30_000 });
            try {
                const req = createMockRequest({ mnemonic: TEST_MNEMONIC });
                await registeredHandlers['deriveWalletInfo'](req);
                expect(req.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
            } finally {
                spy.mockRestore();
            }
            expect(deriveWalletInfo).not.toHaveBeenCalled();
        });

        it('rejects unauthenticated callers with 401', async () => {
            const req = createMockRequest({ mnemonic: TEST_MNEMONIC }, { user: undefined });
            await registeredHandlers['deriveWalletInfo'](req);
            expect(req.reject).toHaveBeenCalledWith(401, 'authentication required');
        });

        it('answers a missing secret with the message of the validator (400)', async () => {
            vi.mocked(resolveBip39SeedHex).mockReset();
            const req = createMockRequest({});
            await registeredHandlers['deriveWalletInfo'](req);
            expect(req.reject).toHaveBeenCalledWith(400, 'either mnemonic or seedHex (64-byte BIP39 seed, 128 hex chars) is required');
        });

        it.each([[-1], [1.5]])('rejects invalid accountIndex %s with 400', async (accountIndex) => {
            const req = createMockRequest({ mnemonic: TEST_MNEMONIC, accountIndex });
            await registeredHandlers['deriveWalletInfo'](req);
            expect(req.reject).toHaveBeenCalledWith(400, 'accountIndex must be a non-negative integer');
        });

        it('derives with the configured network and account 0 by default', async () => {
            setRequires({ nightgate: { network: 'preview' } });
            const req = createMockRequest({ mnemonic: TEST_MNEMONIC });
            expect(await registeredHandlers['deriveWalletInfo'](req)).toEqual(INFO);
            expect(deriveWalletInfo).toHaveBeenCalledWith({ mnemonic: TEST_MNEMONIC, seedHex: undefined, accountIndex: 0, network: 'preview' });
        });

        it('maps a derivation failure to a generic 500 and logs only the error name, never the secret', async () => {
            vi.mocked(deriveWalletInfo).mockRejectedValue(new Error(`SDK exploded while processing ${TEST_MNEMONIC}`));
            const req = createMockRequest({ mnemonic: TEST_MNEMONIC });
            await registeredHandlers['deriveWalletInfo'](req);
            expect(req.reject).toHaveBeenCalledWith(500, 'wallet derivation failed');
            const logged = vi.mocked(cds.log('nightgate:sessions').error);
            expect(logged).toHaveBeenCalledWith('deriveWalletInfo failed:', 'Error');
            expect(JSON.stringify([req.reject.mock.calls, logged.mock.calls])).not.toContain('abandon');
        });
    });

    // ------------------------------------------------------------------
    // connectWalletForSigning
    // ------------------------------------------------------------------

    describe('connectWalletForSigning', () => {
        const VALID_SEED = 'a'.repeat(128); // 64-byte BIP39 seed (128 hex chars)

        // The derivation between the read and the write is slow. A seed must not land on a session closed meanwhile.
        it('a session closed during the derivation answers 404 and starts no job', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow()).mockResolvedValueOnce(0);
            setRequires({ nightgate: { network: 'preprod', nodeUrl: 'wss://node' } });

            const req = createMockRequest({ sessionId: 's1', seedHex: VALID_SEED });
            await registeredHandlers['connectWalletForSigning'](req);

            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND' }));
            expect(mockStartJob).not.toHaveBeenCalled();
        });

        it('persists encryptedSeedKey, schedules the pre-warm job, and returns its jobId', async () => {
            const session = activeSessionRow({ sessionId: 's1' });
            mockDbRun.mockResolvedValueOnce(session).mockResolvedValueOnce(1);
            setRequires({ nightgate: { network: 'preprod', nodeUrl: 'wss://node' } });

            const req = createMockRequest({ sessionId: 's1', seedHex: VALID_SEED });
            const result = await registeredHandlers['connectWalletForSigning'](req);

            expect(req.reject).not.toHaveBeenCalled();
            expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: 's1', userId: TEST_USER_ID, isActive: true });
            const [stored] = updateSetSpy.mock.calls.at(-1)!;
            expect(stored).toEqual({ encryptedSeedKey: expect.any(String), accountIndex: 0 });
            expect(decrypt(stored.encryptedSeedKey, getEncryptionKey(), walletSessionSeedBinding('s1'))).toBe(VALID_SEED);
            expect(mockGetOrBuildWalletFacade).not.toHaveBeenCalled();

            expect(result).toEqual({
                sessionId:      's1',
                signingEnabled: true,
                jobId:   'job-connectWalletForSigning-test',
                status:  'pending',
                deduplicated: false
            });

            // startJob was called with the right kind + a seed-less request.
            const args = mockStartJob.mock.calls[0][0];
            expect(args.kind).toBe('connectWalletForSigning');
            expect(args.sessionId).toBe('s1');
            expect(args.request).not.toHaveProperty('seedHex');

            await runPersistedCommand(args);
            expect(mockGetOrBuildWalletFacade).toHaveBeenCalledWith('acct-derived', expect.objectContaining({
                seedHex:   VALID_SEED,
                networkId: 'preprod',
                relayUrl:  'wss://node'
            }));
            // The prewarm waits until the wallet reached the tip, so a deploy never balances against old dust (error 170).
            // The third argument is the stall bound from the config table.
            expect(mockWalletWaitForSyncedState).toHaveBeenCalledWith('acct-derived', expect.any(Number), 600000);
        });

        it('supersedes older prewarm jobs of the session, excluding the fresh one', async () => {
            mockSupersedeQueuedJobs.mockClear();
            mockDbRun.mockResolvedValueOnce(activeSessionRow()).mockResolvedValueOnce(1);
            const req = createMockRequest({ sessionId: 's1', seedHex: VALID_SEED });
            await registeredHandlers['connectWalletForSigning'](req);
            expect(mockSupersedeQueuedJobs).toHaveBeenCalledWith(
                'connectWalletForSigning', 's1', 'job-connectWalletForSigning-test'
            );
        });

        it('a failed supersede sweep does not fail the connect', async () => {
            mockSupersedeQueuedJobs.mockRejectedValueOnce(new Error('db busy'));
            mockDbRun.mockResolvedValueOnce(activeSessionRow()).mockResolvedValueOnce(1);
            const req = createMockRequest({ sessionId: 's1', seedHex: VALID_SEED });
            const result = await registeredHandlers['connectWalletForSigning'](req);
            expect(req.reject).not.toHaveBeenCalled();
            expect(result).toMatchObject({
                signingEnabled: true,
                jobId: 'job-connectWalletForSigning-test'
            });
        });
    });

    // ------------------------------------------------------------------
    // registerForDustGeneration / deregisterFromDustGeneration
    // ------------------------------------------------------------------

    describe('a wallet job settled from the chain', () => {
        const SHIELDED = 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        const db = { run: mockDbRun };

        it('every wallet kind that sends has a finalizer, the prewarm has none', () => {
            for (const kind of ['registerForDustGeneration', 'deregisterFromDustGeneration', 'sendToken']) expect(finalizerOf(kind)).toBe(finalizerOf('sendToken'));
            expect(() => finalizerOf('connectWalletForSigning')).toThrow(/no finalizer registered/);
        });

        it('a send gets the result of a normal run', async () => {
            const command = { op: 'sendToken', receiverAddress: SHIELDED, amount: '1' };
            mockWalletTransferToken.mockResolvedValueOnce({ txId: 'tx-send', toLedger: 'shielded', amount: '1', receiverAddress: SHIELDED });
            const executed = await runPersistedCommand({ kind: 'sendToken', sessionId: 's1', requestedBy: TEST_USER_ID, commandVersion: 1, command });
            const finalized = await runFinalizer(finalizerOf('sendToken'), command, jobRow('job-send', { kind: 'sendToken', txId: 'tx-send' }), evidenceOf({ txId: 'tx-send' }), db);
            expect(finalized).toEqual(executed);
        });

        it('a dust job gets the fields it knows without the wallet', async () => {
            const finalize = finalizerOf('registerForDustGeneration');
            expect(await runFinalizer(finalize, { op: 'registerDust' }, jobRow('job-reg', { kind: 'registerForDustGeneration' }), evidenceOf({ txId: 'tx-reg', txHash: 'ab'.repeat(32) }), db))
                .toEqual({ txId: 'tx-reg', txHash: 'ab'.repeat(32), changed: true });
            expect(await runFinalizer(finalize, { op: 'deregisterDust', sponsorSessionId: 'sp-1' }, jobRow('job-dereg', { kind: 'deregisterFromDustGeneration' }), evidenceOf({ txId: 'tx-dereg' }), db))
                .toEqual({ txId: 'tx-dereg', feeSponsor: 'sp-1' });
            expect(await runFinalizer(finalize, { op: 'deregisterDust' }, jobRow('job-dereg2', { kind: 'deregisterFromDustGeneration' }), evidenceOf({ txId: 'tx-dereg2' }), db))
                .toEqual({ txId: 'tx-dereg2' });
        });

        it('a command of another kind is refused, so the job stays parked', async () => {
            await expect(runFinalizer(finalizerOf('sendToken'), { op: 'registerDust' }, jobRow('job-x', { kind: 'sendToken' }), evidenceOf({ txId: 'tx-x' }), db))
                .rejects.toThrow(/incompatible with sendToken/);
            await expect(runFinalizer(finalizerOf('sendToken'), { op: 'sendToken' }, jobRow('job-y', { kind: 'sendToken' }), evidenceOf({ txId: 'tx-y' }), db))
                .rejects.toThrow(/no wallet command/);
        });
    });

    describe('a wallet job checks its session when it runs', () => {
        const SEND = { op: 'sendToken', receiverAddress: 'mn_addr_' + 'a'.repeat(44), amount: '1' };
        it.each([
            ['a session that is gone', null, 'SESSION_NOT_FOUND'],
            ['a closed session', { encryptedViewingKey: null, encryptedSeedKey: null }, 'SESSION_NOT_FOUND'],
            ['an expired session', { expiresAt: new Date(Date.now() - 1000).toISOString() }, 'SESSION_NOT_FOUND'],
            ['a session without a signing key', { encryptedSeedKey: null }, 'PRECONDITION_FAILED']
        ])('fails the job for %s with %s, before any wallet is built', async (_case, patch, code) => {
            mockDbRun.mockResolvedValueOnce(patch === null ? null : { ...activeSessionRow({ sessionId: 's1' }), ...patch });
            const job = jobRow('job-run', { kind: 'sendToken', sessionId: 's1', requestedBy: TEST_USER_ID, commandVersion: 1, command: JSON.stringify(SEND) });
            await expect(processorOf('sendToken', 1)(SEND, job)).rejects.toMatchObject({ code });
            expect(mockWalletTransferToken).not.toHaveBeenCalled();
        });
    });

    describe('dust-registration handlers', () => {
        it('rejects 412 when the session lacks a signing key', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow({ withSeed: false }));
            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['registerForDustGeneration'](req);
            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 412, code: 'PRECONDITION_FAILED', message: expect.stringContaining('connectWalletForSigning first') }));
        });

        it('returns { jobId, status } and defers registerNightUtxosForDust to the job runner', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletRegisterDustGeneration.mockResolvedValueOnce({
                txId: 'tx-1',
                registeredCount: 3,
                totalNightUtxos: 5,
                dustReceiverAddress: 'mn_addr_dust'
            });
            const req = createMockRequest({ sessionId: 's1', dustReceiverAddress: 'mn_addr_x' });
            const result = await registeredHandlers['registerForDustGeneration'](req);

            expect(result).toEqual({
                jobId:  'job-registerForDustGeneration-test',
                status: 'pending',
                deduplicated: false
            });
            expect(mockWalletRegisterDustGeneration).not.toHaveBeenCalled();

            const args = mockStartJob.mock.calls[0][0];
            expect(args.kind).toBe('registerForDustGeneration');
            expect(args.sessionId).toBe('s1');
            expect(args.request).toEqual({ sessionId: 's1', dustReceiverAddress: 'mn_addr_x' });
            expect(args).toMatchObject({ commandVersion: 1, command: { op: 'registerDust' } });

            await runPersistedCommand(args);
            expect(mockWalletRegisterDustGeneration).toHaveBeenCalledWith(expect.objectContaining({
                sessionId:           'acct-derived',
                dustReceiverAddress: 'mn_addr_x'
            }), expect.any(Function));
        });

        it('forwards idempotencyKey to startJob when supplied', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            const req = createMockRequest({ sessionId: 's1', idempotencyKey: 'idem-dust-1' });
            await registeredHandlers['registerForDustGeneration'](req);
            expect(mockStartJob.mock.calls[0][0].idempotencyKey).toBe('idem-dust-1');
        });

        it('a database error before the job is queued rejects the request with that error', async () => {
            mockDbRun.mockRejectedValueOnce(new Error('db unreachable'));
            const req = createMockRequest({ sessionId: 's1' });
            await expect(registeredHandlers['registerForDustGeneration'](req)).rejects.toThrow('db unreachable');
        });

        it('rejects 429 when rate-limited', async () => {
            const checkSpy = vi.spyOn(RateLimiter.prototype, 'checkMany').mockReturnValue({ allowed: false, retryAfterMs: 1000, limit: 10, remaining: 0, resetMs: 1000 });
            try {
                const req = createMockRequest({ sessionId: 's1' });
                await registeredHandlers['registerForDustGeneration'](req);
                expect(req.reject).toHaveBeenCalledWith(429, expect.stringContaining('Rate limited'));
            } finally {
                checkSpy.mockRestore();
            }
        });

        // These actions return startJob's result directly, bypassing runSubmission; a busy admission still answers 503 + code + Retry-After.
        it.each(['registerForDustGeneration', 'deregisterFromDustGeneration'])('%s answers a busy admission with 503 JOB_ADMISSION_BUSY and Retry-After', async (action) => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockStartJob.mockRejectedValueOnce(new MockJobAdmissionBusyError('admission busy, retry'));
            const set = vi.fn();
            const req = createMockRequest({ sessionId: 's1' }, { res: { set } });
            const result = await registeredHandlers[action](req);
            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 503, code: 'JOB_ADMISSION_BUSY', $sanitize: false, message: expect.stringMatching(/busy/) }));
            expect(set).toHaveBeenCalledWith('Retry-After', '2');
            // The handler answers with what reject returned.
            expect(result).toBe(req.reject.mock.results[0].value);
        });

        it('other startJob failures still propagate unchanged', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockStartJob.mockRejectedValueOnce(new Error('disk full'));
            const req = createMockRequest({ sessionId: 's1' });
            await expect(registeredHandlers['deregisterFromDustGeneration'](req)).rejects.toThrow(/disk full/);
        });

        it('sendToken: the announced identifier is persisted before the send and taken off the job on a definitive node reject', async () => {
            const calls: any[] = [];
            const ctx = {
                reportExternalExecution: async (h: any) => { calls.push(['externalExecution', h]); },
                reportSubmitted: async (h: any) => { calls.push(['submitted', h]); },
                reportBroadcastOn: async (_r: any, h: any) => { calls.push(['broadcastOn', h]); },
                reportSubmissionRejectedOn: async (_r: any, h: any) => { calls.push(['rejectedOn', h]); }
            };
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            const req = createMockRequest({ sessionId: 's1', receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', amount: '1' });
            await registeredHandlers['sendToken'](req);
            const args = mockStartJob.mock.calls.at(-1)![0];
            mockWalletTransferToken.mockImplementationOnce(async (_args: unknown, onSubmitIntent: any) => {
                await onSubmitIntent({ txId: '0xsend-announced', txHash: '0xsend-hash' });
                throw new Error('1010: Invalid Transaction: Custom error: 188');
            });
            await expect(runInJobExecutionContext(ctx as any, () => runPersistedCommand(args))).rejects.toThrow(/188/);
            expect(calls.map(c => c[0])).toEqual(['externalExecution', 'broadcastOn', 'rejectedOn']);
            expect(calls[1][1]).toEqual({ txId: '0xsend-announced', txHash: '0xsend-hash', firstBoundary: false });
            expect(calls[2][1]).toEqual({ txId: '0xsend-announced' });
        });

        it('sendToken: an ambiguous failure after the announcement keeps the identifier on the job', async () => {
            const calls: any[] = [];
            const ctx = {
                reportExternalExecution: async () => { calls.push('externalExecution'); },
                reportSubmitted: async () => { calls.push('submitted'); },
                reportBroadcastOn: async () => { calls.push('broadcastOn'); },
                reportSubmissionRejectedOn: async () => { calls.push('rejectedOn'); }
            };
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            const req = createMockRequest({ sessionId: 's1', receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', amount: '1' });
            await registeredHandlers['sendToken'](req);
            const args = mockStartJob.mock.calls.at(-1)![0];
            mockWalletTransferToken.mockImplementationOnce(async (_args: unknown, onSubmitIntent: any) => {
                await onSubmitIntent({ txId: '0xsend-maybe', txHash: '0xsend-maybe-hash' });
                throw new Error('submit watch timed out after 240000ms without a Finalized status');
            });
            await expect(runInJobExecutionContext(ctx as any, () => runPersistedCommand(args))).rejects.toThrow(/watch timed out/);
            expect(calls).toEqual(['externalExecution', 'broadcastOn']);
        });

        it('deregisterFromDustGeneration returns { jobId, status } and defers the inner call to startJob', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletDeregisterDustGeneration.mockResolvedValueOnce({
                txId: 'tx-d',
                deregisteredCount: 2,
                totalNightUtxos: 4
            });
            const req = createMockRequest({ sessionId: 's1' });
            const result = await registeredHandlers['deregisterFromDustGeneration'](req);

            expect(result).toEqual({
                jobId:  'job-deregisterFromDustGeneration-test',
                status: 'pending',
                deduplicated: false
            });
            expect(mockWalletDeregisterDustGeneration).not.toHaveBeenCalled();

            const args = mockStartJob.mock.calls[0][0];
            expect(args.kind).toBe('deregisterFromDustGeneration');
            expect(args.sessionId).toBe('s1');
            await runPersistedCommand(args);
            expect(mockWalletDeregisterDustGeneration).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'acct-derived' }), expect.any(Function));
        });

        it('deregisterFromDustGeneration forwards idempotencyKey to startJob', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            const req = createMockRequest({ sessionId: 's1', idempotencyKey: 'idem-d-1' });
            await registeredHandlers['deregisterFromDustGeneration'](req);
            expect(mockStartJob.mock.calls[0][0].idempotencyKey).toBe('idem-d-1');
        });
    });

    // ------------------------------------------------------------------
    // sendToken
    // ------------------------------------------------------------------

    describe('sendToken', () => {
        const SEND = { sessionId: 'sess-1', receiverAddress: 'mn_addr_' + 'x'.repeat(60), amount: '1000' };

        it('is blocked on mainnet by default (403)', async () => {
            setRequires({ nightgate: { network: 'mainnet' } });
            const req = createMockRequest(SEND);
            await registeredHandlers['sendToken'](req);
            expect(req.reject).toHaveBeenCalledWith(403, expect.stringMatching(/mainnet/i));
        });

        it('rejects unauthenticated callers with 401', async () => {
            const req = createMockRequest(SEND, { user: undefined });
            await registeredHandlers['sendToken'](req);
            expect(req.reject).toHaveBeenCalledWith(401, 'authentication required');
        });

        it('rejects rate-limited clients with 429', async () => {
            const spy = vi.spyOn(RateLimiter.prototype, 'checkMany')
                .mockReturnValue({ allowed: false, retryAfterMs: 5000, limit: 10, remaining: 0, resetMs: 5000 });
            try {
                const req = createMockRequest(SEND);
                await registeredHandlers['sendToken'](req);
                expect(req.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
            } finally {
                spy.mockRestore();
            }
        });

        it.each([
            ['an unknown session', null, [expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND' })]],
            ['a session without a viewing key', { encryptedViewingKey: null }, [404, 'Session has no viewing key']],
            ['a session without a signing key', { encryptedSeedKey: null }, [expect.objectContaining({ status: 412, code: 'PRECONDITION_FAILED', message: 'Session has no signing key. Call connectWalletForSigning first.' })]],
            ['an expired session', { expiresAt: new Date(Date.now() - 1000).toISOString() }, [410, 'Session expired']]
        ])('refuses %s', async (_case, patch, expected) => {
            mockDbRun.mockResolvedValueOnce(patch === null ? null : { ...activeSessionRow(), ...patch });
            const req = createMockRequest(SEND);
            await registeredHandlers['sendToken'](req);
            expect(req.reject).toHaveBeenCalledWith(...expected);
        });

        it('queues the job when the stored viewing key does not decrypt: the job decrypts it, the request does not', async () => {
            mockDbRun.mockResolvedValueOnce({ ...activeSessionRow(), encryptedViewingKey: 'deadbeef' });
            const req = createMockRequest(SEND);
            expect(await registeredHandlers['sendToken'](req)).toMatchObject({ status: 'pending' });
            expect(req.reject).not.toHaveBeenCalled();
        });

        const TO = { sessionId: 's', receiverAddress: 'mn_addr_' + 'a'.repeat(44) };
        it.each<[string, Record<string, unknown>, string | RegExp]>([
            ['no sessionId', {}, 'sessionId is required'],
            ['no receiverAddress', { sessionId: 's' }, 'receiverAddress is required'],
            ['no amount', TO, 'amount is required'],
            ['a receiver with a foreign prefix', { sessionId: 's', receiverAddress: 'unrecognised_prefix_abcdef0123456789abcdef01234567', amount: '1' }, /must start with 'mn_shield-addr' /],
            ['a receiver that is too short', { sessionId: 's', receiverAddress: 'mn_addr_too-short', amount: '1' }, /receiverAddress too short/],
            ['an amount that is no number', { ...TO, amount: 'NaN' }, /decimal integer/],
            ['a fractional amount', { ...TO, amount: '12.5' }, /decimal integer/],
            ['amount 0', { ...TO, amount: '0' }, 'amount must be > 0'],
            ['an amount above the bound', { ...TO, amount: '1000000000000000000000' }, 'amount exceeds sanity bound of 10^18 atoms'],
            ['an expiresAt that is no timestamp', { ...TO, amount: '1', expiresAt: 'not-a-date' }, 'expiresAt must be an ISO-8601 timestamp'],
            ['an expiresAt in the past', { ...TO, amount: '1', expiresAt: new Date(Date.now() - 10_000).toISOString() }, 'expiresAt must be in the future']
        ])('rejects %s with 400', async (_case, data, expected) => {
            const req = createMockRequest(data);
            await registeredHandlers['sendToken'](req);
            expect(req.reject).toHaveBeenCalledWith(400, typeof expected === 'string' ? expected : expect.stringMatching(expected));
        });

        it('lowercases tokenType before persisting the command (SDK matches exact lowercase)', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            const req = createMockRequest({
                sessionId: 's1',
                receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                amount: '1',
                tokenType: 'AB'.repeat(32)
            });
            await registeredHandlers['sendToken'](req);
            const args = mockStartJob.mock.calls[0][0];
            expect(args.command.tokenType).toBe('ab'.repeat(32));
            expect(args.request.tokenType).toBe('ab'.repeat(32));
        });

        it('returns { jobId, status, deduplicated } and defers sendToken to the job runner', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            const req = createMockRequest({
                sessionId: 's1',
                receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                amount: '1'
            });
            const result = await registeredHandlers['sendToken'](req);

            expect(result).toEqual({ jobId: 'job-sendToken-test', status: 'pending', deduplicated: false });
            expect(mockWalletTransferToken).not.toHaveBeenCalled();
            // Funds-moving command: must persist encrypted.
            expect(mockStartJob.mock.calls[0][0].encryptCommand).toBe(true);

            const args = mockStartJob.mock.calls[0][0];
            expect(args.kind).toBe('sendToken');
            expect(args.sessionId).toBe('s1');
            expect(args.request).toEqual({
                sessionId: 's1',
                receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                amount: '1',
                ttlIso: null,
                tokenType: null
            });
            mockWalletTransferToken.mockResolvedValueOnce({
                txId: 'tx-send', toLedger: 'shielded', amount: '1', receiverAddress: 'mn_shield-addr_x'
            });
            const workResult = await runPersistedCommand(args);
            expect(mockWalletTransferToken).toHaveBeenCalledWith(expect.objectContaining({
                sessionId: 'acct-derived',
                amount: '1'
            }), expect.any(Function));
            expect(workResult).toMatchObject({ txId: 'tx-send', toLedger: 'shielded' });
        });

        it('a stored send without an expiry reaches the worker without one, so the worker picks its default', async () => {
            const command = { op: 'sendToken', receiverAddress: 'mn_shield-addr_' + 'a'.repeat(48), amount: '1', ttlIso: null };
            mockWalletTransferToken.mockResolvedValueOnce({ txId: 'tx-null-ttl' });
            await runPersistedCommand({ kind: 'sendToken', sessionId: 's1', requestedBy: TEST_USER_ID, commandVersion: 1, command });
            expect(mockWalletTransferToken).toHaveBeenCalledWith(
                { sessionId: 'acct-derived', receiverAddress: command.receiverAddress, amount: '1', ttlIso: undefined, tokenType: undefined }, expect.any(Function));
        });

        it('forwards idempotencyKey through to startJob', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            const req = createMockRequest({
                sessionId: 's1',
                receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                amount: '1',
                idempotencyKey: 'idem-send-1'
            });
            await registeredHandlers['sendToken'](req);
            expect(mockStartJob.mock.calls[0][0].idempotencyKey).toBe('idem-send-1');
        });
    });

    // ------------------------------------------------------------------
    // getWalletBalance + estimateSendTokenFee
    // ------------------------------------------------------------------

    describe('diagnostics handlers', () => {
        describe.each([
            { op: 'getWalletBalance', base: { sessionId: 'sess-1' }, util: mockWalletGetBalance },
            { op: 'estimateSendTokenFee', base: { sessionId: 'sess-1', receiverAddress: 'mn_shield-addr_' + 'x'.repeat(60), amount: '5' }, util: mockWalletEstimateTransferFee }
        ])('$op', ({ op, base, util }) => {
            it('rejects unauthenticated callers with 401', async () => {
                const req = createMockRequest(base, { user: undefined });
                await registeredHandlers[op](req);
                expect(req.reject).toHaveBeenCalledWith(401, 'authentication required');
            });

            it('rejects an unknown session with 404', async () => {
                mockDbRun.mockResolvedValueOnce(null);
                const req = createMockRequest(base);
                await registeredHandlers[op](req);
                expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND' }));
            });

            it('reads on mainnet too, and answers a failure of the worker call with 500', async () => {
                setRequires({ nightgate: { network: 'mainnet' } });
                mockDbRun.mockResolvedValueOnce(activeSessionRow());
                util.mockRejectedValueOnce(new Error('worker offline'));
                const req = createMockRequest(base);
                await registeredHandlers[op](req);
                expect(req.reject).toHaveBeenCalledWith(500, expect.stringMatching(/failed: worker offline/));
            });

            it('returns the answer of the worker call', async () => {
                mockDbRun.mockResolvedValueOnce(activeSessionRow());
                util.mockResolvedValueOnce({ ok: true, marker: op });
                const req = createMockRequest(base);
                expect(await registeredHandlers[op](req)).toEqual({ ok: true, marker: op });
                expect(req.reject).not.toHaveBeenCalled();
            });
        });

        it('estimateSendTokenFee rejects a foreign receiver prefix (400)', async () => {
            const req = createMockRequest({ sessionId: 'sess-1', receiverAddress: '0xabcdef' + 'x'.repeat(50), amount: '5' });
            await registeredHandlers['estimateSendTokenFee'](req);
            expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/must start with 'mn_shield-addr' /));
        });

        it('getWalletSyncProgress reports the worker snapshot without calling the worker', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetSyncProgress.mockReturnValueOnce({
                sessionId: 'acct-1', appliedIndex: '1200', streamTip: '1500',
                behindEvents: '300', eventsPerSecond: 12.5, etaSeconds: 24,
                blockHeight: '1951462', isConnected: true, indexerFresh: true,
                indexerTipAgeMs: 12_400, indexerError: null,
                caughtUp: false, elapsedMs: 45_000, label: 'prewarm',
                updatedAt: '2026-08-04T09:00:00.000Z'
            });
            const req = createMockRequest({ sessionId: 's1' });
            const result = await registeredHandlers['getWalletSyncProgress'](req);

            expect(result).toMatchObject({
                known: true, caughtUp: false, appliedIndex: '1200',
                behindEvents: '300', eventsPerSecond: 12.5, etaSeconds: 24,
                indexerTipAgeSeconds: 12, indexerError: null,
                phase: 'prewarm'
            });
            expect(req.reject).not.toHaveBeenCalled();
        });

        // The snapshot age is derived once here and the job behind the numbers is named.
        it('getWalletSyncProgress reports the snapshot age, stale past the threshold, and the prewarm job', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockFindLatestJob.mockResolvedValueOnce({ ID: 'job-prewarm-1', status: 'failed' });
            const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
            mockWalletGetSyncProgress.mockReturnValueOnce({
                sessionId: 'acct-1', appliedIndex: '1200', streamTip: '1500',
                behindEvents: '300', eventsPerSecond: 12.5, etaSeconds: 24,
                blockHeight: '1951462', isConnected: true, indexerFresh: true,
                caughtUp: false, elapsedMs: 45_000, label: 'prewarm',
                updatedAt: twoHoursAgo, lastProgressAt: twoHoursAgo
            });
            mockGetFacadeOrigin.mockReturnValueOnce({ restoredFromSnapshot: true, snapshotSavedAt: '2026-08-25T17:08:00.000Z', buildStartedAt: '2026-08-25T17:11:00.000Z', builtAt: '2026-08-25T17:11:30.000Z' });
            const req = createMockRequest({ sessionId: 's1' });
            const result = await registeredHandlers['getWalletSyncProgress'](req);

            expect(result.stale).toBe(true);
            expect(result.staleSeconds).toBeGreaterThanOrEqual(7190);
            expect(result.lastProgressAt).toBe(twoHoursAgo);
            expect(result).toMatchObject({ jobId: 'job-prewarm-1', jobStatus: 'failed' });
            expect(mockFindLatestJob).toHaveBeenCalledWith('connectWalletForSigning', 's1');
            // Restored snapshot vs cold start is reported before the sync is over.
            expect(result).toMatchObject({
                restoredFromSnapshot: true, snapshotSavedAt: '2026-08-25T17:08:00.000Z',
                facadeBuildStartedAt: '2026-08-25T17:11:00.000Z', facadeBuiltAt: '2026-08-25T17:11:30.000Z'
            });
            expect(mockGetFacadeOrigin).toHaveBeenCalledWith('acct-derived');
        });

        it('getWalletSyncProgress reports restoredFromSnapshot=null while no facade exists', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetSyncProgress.mockReturnValueOnce(null);
            mockGetFacadeOrigin.mockReturnValueOnce(null);
            const result = await registeredHandlers['getWalletSyncProgress'](createMockRequest({ sessionId: 's1' }));
            expect(result).toMatchObject({ known: false, restoredFromSnapshot: null, snapshotSavedAt: null, facadeBuiltAt: null });
        });

        it('getWalletSyncProgress: a fresh snapshot is not stale', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetSyncProgress.mockReturnValueOnce({
                sessionId: 'acct-1', appliedIndex: '1200', streamTip: '1500',
                behindEvents: '300', eventsPerSecond: 12.5, etaSeconds: 24,
                blockHeight: '1951462', isConnected: true, indexerFresh: true,
                caughtUp: false, elapsedMs: 45_000, label: 'prewarm',
                updatedAt: new Date().toISOString(), lastProgressAt: new Date().toISOString()
            });
            const req = createMockRequest({ sessionId: 's1' });
            const result = await registeredHandlers['getWalletSyncProgress'](req);
            expect(result.stale).toBe(false);
            expect(result.staleSeconds).toBeLessThan(5);
            expect(result.jobId).toBeNull();
        });

        it('getWalletSyncProgress: a caught-up wallet between two reports is not stale', async () => {
            // A caught-up wallet reports every NIGHTGATE_PROGRESS_WATCH_MS (60 s); the reading stays valid for two of them.
            const at = new Date(Date.now() - 90_000).toISOString();
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetSyncProgress.mockReturnValueOnce({
                sessionId: 'acct-1', appliedIndex: '1500', streamTip: '1500', behindEvents: '0',
                blockHeight: '1951462', isConnected: true, indexerFresh: true,
                caughtUp: true, elapsedMs: 0, label: 'idle-sync', updatedAt: at, lastProgressAt: at
            });
            const result = await registeredHandlers['getWalletSyncProgress'](createMockRequest({ sessionId: 's1' }));
            expect(result.staleSeconds).toBeGreaterThanOrEqual(89);
            expect(result.stale).toBe(false);
        });

        it('getWalletSyncProgress reports known=false when no snapshot exists yet', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetSyncProgress.mockReturnValueOnce(null);
            const req = createMockRequest({ sessionId: 's1' });
            const result = await registeredHandlers['getWalletSyncProgress'](req);

            expect(result.known).toBe(false);
            expect(result.appliedIndex).toBeNull();
            expect(req.reject).not.toHaveBeenCalled();
        });

        it('a fee sponsor wallet moves no coin and registers nothing: it only pays fees', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'sponsor-1');
            const receiverAddress = 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
            const calls: Array<[string, Record<string, unknown>]> = [
                ['sendToken', { sessionId: 'sponsor-1', receiverAddress, amount: '1' }],
                ['estimateSendTokenFee', { sessionId: 'sponsor-1', receiverAddress, amount: '1' }],
                ['registerForDustGeneration', { sessionId: 'sponsor-1' }],
                ['deregisterFromDustGeneration', { sessionId: 'sponsor-1' }]
            ];
            const jobsBefore = mockStartJob.mock.calls.length;
            for (const [action, data] of calls) {
                const req = createMockRequest(data);
                await registeredHandlers[action](req);
                expect(req.reject, action).toHaveBeenCalledWith(403, expect.stringMatching(/is a fee sponsor: it pays fees and does nothing else/));
            }
            expect(mockStartJob.mock.calls.length).toBe(jobsBefore);
            expect(mockWalletTransferToken).not.toHaveBeenCalled();
            expect(mockWalletEstimateTransferFee).not.toHaveBeenCalled();
        });

        it('estimateSendTokenFee prices the token it is asked about, with the amount bound of that token', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletEstimateTransferFee.mockResolvedValueOnce({ fee: '7', toLedger: 'shielded' });
            const req = createMockRequest({
                sessionId: 's1',
                receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                amount: '2000000000000000000',
                tokenType: 'AB'.repeat(32)
            });
            await registeredHandlers['estimateSendTokenFee'](req);
            expect(req.reject).not.toHaveBeenCalled();
            expect(mockWalletEstimateTransferFee).toHaveBeenCalledWith(expect.objectContaining({ tokenType: 'ab'.repeat(32), amount: '2000000000000000000' }));
        });

        it('estimateSendTokenFee rejects bad amount before any inner call', async () => {
            const req = createMockRequest({
                sessionId: 's1',
                receiverAddress: 'mn_shield-addr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                amount: '0'
            });
            await registeredHandlers['estimateSendTokenFee'](req);
            expect(req.reject).toHaveBeenCalledWith(400, 'amount must be > 0');
            expect(mockWalletEstimateTransferFee).not.toHaveBeenCalled();
        });

        // Session reads detach from the request tx, worker waits are bounded
        // (a worker wait inside a request tx would starve the DB pool).

        it('getWalletBalance resolves the session read outside the ambient request tx', async () => {
            mockRunWithoutAmbientTx.mockClear();
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetBalance.mockResolvedValueOnce({
                shieldedNight: '1', unshieldedNight: '2', dustBalance: '0',
                registeredNightUtxoCount: 0, totalNightUtxoCount: 0
            });
            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['getWalletBalance'](req);
            expect(mockRunWithoutAmbientTx).toHaveBeenCalled();
        });

        it('getWalletBalance forwards the bounded sync gate to the worker call', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetBalance.mockResolvedValueOnce({
                shieldedNight: '1', unshieldedNight: '2', dustBalance: '0',
                registeredNightUtxoCount: 0, totalNightUtxoCount: 0
            });
            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['getWalletBalance'](req);
            expect(mockWalletGetBalance).toHaveBeenCalledWith(
                expect.objectContaining({ syncTimeoutMs: 10_000 })
            );
        });

        it('getWalletBalance maps a sync-gate timeout to 503 WALLET_SYNCING', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockWalletGetBalance.mockRejectedValueOnce(new Error('getBalance: sync timeout'));
            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['getWalletBalance'](req);
            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({
                code: 'WALLET_SYNCING',
                status: 503
            }));
        });
    });

    // ------------------------------------------------------------------
    // disconnectWallet pre-eviction flow
    // ------------------------------------------------------------------

    describe('disconnectWallet (facade eviction)', () => {
        it('deactivates the session and then evicts the cached facade for the account', async () => {
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockDbRun.mockResolvedValueOnce(1);

            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['disconnectWallet'](req);

            expect(mockEvictWalletFacade).toHaveBeenCalledWith('acct-derived');
            expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: 's1', userId: TEST_USER_ID, isActive: true });
        });

        it('runs its DB work detached so the evict await never holds a request tx', async () => {
            mockRunWithoutAmbientTx.mockClear();
            mockDbRun.mockResolvedValueOnce(activeSessionRow());
            mockDbRun.mockResolvedValueOnce(1);

            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['disconnectWallet'](req);

            // Session SELECT + final deactivating UPDATE both detach.
            expect(mockRunWithoutAmbientTx).toHaveBeenCalledTimes(2);
        });

        // Logout of one session must not evict the facade a sibling active
        // session still uses.

        it('keeps the facade when another active session still uses the wallet', async () => {
            mockDbRun.mockResolvedValueOnce({ ...activeSessionRow(), viewingKeyHash: 'hash-a', userId: TEST_USER_ID });
            mockDbRun.mockResolvedValueOnce(1);                             // deactivate UPDATE (runs first)
            mockDbRun.mockResolvedValueOnce([{ sessionId: 'other-live', userId: TEST_USER_ID }]); // guard: live sibling

            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['disconnectWallet'](req);

            expect(mockEvictWalletFacade).not.toHaveBeenCalled();
            // The disconnecting row itself is still deactivated.
            expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: 's1', userId: TEST_USER_ID, isActive: true });
        });

        it("keeps the facade when another user's session holding the signing key uses the wallet", async () => {
            mockDbRun.mockResolvedValueOnce({ ...activeSessionRow(), viewingKeyHash: 'hash-a', userId: TEST_USER_ID });
            mockDbRun.mockResolvedValueOnce(1);
            mockDbRun.mockResolvedValueOnce([{ sessionId: 'owner-live', userId: 'owner', encryptedSeedKey: 'enc' }]);

            await registeredHandlers['disconnectWallet'](createMockRequest({ sessionId: 's1' }));

            expect(mockEvictWalletFacade).not.toHaveBeenCalled();
        });

        it("evicts when only another user's viewing-only session is left", async () => {
            mockDbRun.mockResolvedValueOnce({ ...activeSessionRow(), viewingKeyHash: 'hash-a', userId: TEST_USER_ID });
            mockDbRun.mockResolvedValueOnce(1);
            mockDbRun.mockResolvedValueOnce([{ sessionId: 'viewer-live', userId: 'auditor', encryptedSeedKey: null }]);

            await registeredHandlers['disconnectWallet'](createMockRequest({ sessionId: 's1' }));

            expect(mockEvictWalletFacade).toHaveBeenCalledWith('acct-derived');
        });

        it('evicts when the disconnecting session was the only live reference', async () => {
            mockDbRun.mockResolvedValueOnce({ ...activeSessionRow(), viewingKeyHash: 'hash-a', userId: TEST_USER_ID });
            mockDbRun.mockResolvedValueOnce(1);  // deactivate UPDATE (runs first)
            mockDbRun.mockResolvedValueOnce([]); // guard: own row already inactive, nobody else

            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['disconnectWallet'](req);

            expect(mockEvictWalletFacade).toHaveBeenCalledWith('acct-derived');
        });

        // The expired-disconnect path must run the
        // same shared-session-aware eviction, or a sole session's in-memory
        // keys outlive the row forever (the sweep only selects active rows).

        it('expired disconnect evicts the facade when it was the only live reference', async () => {
            mockDbRun.mockResolvedValueOnce({ ...activeSessionRow({ expiresInMs: -1000 }), viewingKeyHash: 'hash-a', userId: TEST_USER_ID });
            mockDbRun.mockResolvedValueOnce(1);  // deactivate UPDATE
            mockDbRun.mockResolvedValueOnce([]); // guard: no live session left

            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['disconnectWallet'](req);

            expect(mockEvictWalletFacade).toHaveBeenCalledWith('acct-derived');
            expect(req.reject).toHaveBeenCalledWith(410, 'Session expired');
        });

        it('expired disconnect keeps the facade when another active session uses the wallet', async () => {
            mockDbRun.mockResolvedValueOnce({ ...activeSessionRow({ expiresInMs: -1000 }), viewingKeyHash: 'hash-a', userId: TEST_USER_ID });
            mockDbRun.mockResolvedValueOnce(1);                             // deactivate UPDATE
            mockDbRun.mockResolvedValueOnce([{ sessionId: 'other-live', userId: TEST_USER_ID }]); // guard: live sibling

            const req = createMockRequest({ sessionId: 's1' });
            await registeredHandlers['disconnectWallet'](req);

            expect(mockEvictWalletFacade).not.toHaveBeenCalled();
            expect(req.reject).toHaveBeenCalledWith(410, 'Session expired');
        });
    });

    describe('connectWallet label', () => {
        it('stores the operator-facing label and returns it', async () => {
            mockDbRun.mockResolvedValueOnce(undefined);
            const req = createMockRequest({ viewingKey: 'a'.repeat(64), label: 'sponsor-pool-1' });
            const result: any = await registeredHandlers['connectWallet'](req);

            expect(insertEntriesSpy.mock.calls[0][0].label).toBe('sponsor-pool-1');
            expect(result.label).toBe('sponsor-pool-1');
        });

        it('stores null when no label is given, so nothing changes for existing callers', async () => {
            mockDbRun.mockResolvedValueOnce(undefined);
            await registeredHandlers['connectWallet'](createMockRequest({ viewingKey: 'a'.repeat(64) }));
            expect(insertEntriesSpy.mock.calls[0][0].label).toBeNull();
        });
    });

    describe('platform-sponsor expiry exemption', () => {
        const SPONSOR_SESSION = 'sponsor-session-x';

        it('reads the balance of an EXPIRED session that is configured as a sponsor', async () => {
            // The pool's own sessions have long-past expiresAt (they are
            // exempt where they act as infrastructure); an ordinary read must
            // not answer 410 for a wallet that pays for everyone's transactions.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR_SESSION);
            mockDbRun.mockResolvedValueOnce(activeSessionRow({ expiresInMs: -60_000, sessionId: SPONSOR_SESSION }));
            mockWalletGetBalance.mockResolvedValueOnce({ dustBalance: '42', registeredNightUtxoCount: 1 });

            const req = createMockRequest({ sessionId: SPONSOR_SESSION });
            const result: any = await registeredHandlers['getWalletBalance'](req);

            expect(req.reject).not.toHaveBeenCalled();
            expect(result.dustBalance).toBe('42');
        });

        it('still rejects an expired session that is NOT a configured sponsor', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
            mockDbRun.mockResolvedValueOnce(activeSessionRow({ expiresInMs: -60_000 }));

            const req = createMockRequest({ sessionId: 'sess-1' });
            await registeredHandlers['getWalletBalance'](req);

            expect(req.reject).toHaveBeenCalledWith(410, 'Session expired');
        });
    });

    describe('getSponsorPoolStatus', () => {
        const SPONSOR = 'sponsor-session-1';

        function adminRequest() {
            const req = createMockRequest({});
            req.user.is = (role: string) => role === 'admin';
            return req;
        }

        beforeEach(() => {
            // Default to a WARM facade: the handler refuses to read a balance
            // from a cold one, so every other case here needs progress present.
            mockWalletGetSyncProgress.mockReturnValue({ caughtUp: true, updatedAt: new Date().toISOString() });
            mockHasWalletFacade.mockReturnValue(false);
        });

        it('is empty when no sponsor pool is configured', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
            const result: any = await registeredHandlers['getSponsorPoolStatus'](createMockRequest({}));
            expect(result).toEqual([]);
            expect(mockDbRun).not.toHaveBeenCalled();
        });

        it('reports backings as the parallel sponsoring capacity', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = { ...activeSessionRow({ sessionId: SPONSOR }), userId: 'someone-else' };
            mockDbRun.mockResolvedValueOnce(row);   // visibility lookup
            mockDbRun.mockResolvedValueOnce(row);   // loadSigningSessionAccountId
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({
                dustBalance: '5000',
                registeredNightUtxoCount: 4, dustUtxoCount: 4,
                dustPendingCount: 0,
                dustRestoreCount: 1
            }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result).toHaveLength(1);
            expect(result[0]).toMatchObject({
                sessionId: SPONSOR,
                usable: true,
                registeredNightUtxoCount: 4, dustAvailableCount: 4,
                dustPendingCount: 0,
                dustRestoreCount: 1,
                lastError: null
            });
        });

        it('is not usable with backings but no dust', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '0', registeredNightUtxoCount: 2 }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0].usable).toBe(false);
        });

        it('counts DELEGATED dust notes as the capacity, not the sponsor own registrations', async () => {
            // Other wallets can delegate dust generation to this sponsor. Their registered UTXOs give notes here,
            // while the sponsor's own registration count stays the same, so the own count would hide a growing pool.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({
                dustBalance: '6510232317207628087',
                registeredNightUtxoCount: 0,   // owns nothing registered
                dustUtxoCount: 14,             // fourteen notes, all delegated
                dustPendingCount: 0,
                dustRestoreCount: 0
            }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ usable: true, registeredNightUtxoCount: 0, dustAvailableCount: 14 });
        });

        it('counts only FREE dust notes, since a pending one cannot back another sponsorship', async () => {
            // `dustUtxoCount` is the SDK's total, which is available PLUS
            // pending. Reading it as capacity would promise more parallel
            // sponsorships than the wallet can serve.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({
                dustBalance: '5000', registeredNightUtxoCount: 4,
                dustUtxoCount: 4, dustPendingCount: 2, dustRestoreCount: 0
            }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ dustAvailableCount: 2, dustPendingCount: 2 });
        });

        it('prefers the worker own free-note count over the subtraction', async () => {
            // The worker reports `dustAvailableCount` where the SDK exposes an
            // available list; trust it rather than re-deriving the arithmetic.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({
                dustBalance: '5000', registeredNightUtxoCount: 4,
                dustUtxoCount: 9, dustAvailableCount: 3, dustPendingCount: 2, dustRestoreCount: 0
            }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ dustAvailableCount: 3 });
        });

        it('a wallet whose notes are ALL pending is not usable', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({
                dustBalance: '5000', registeredNightUtxoCount: 4,
                dustUtxoCount: 2, dustPendingCount: 2, dustRestoreCount: 0
            }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ usable: false, dustAvailableCount: 0 });
        });

        it('hides the exact balance from a caller who is neither admin nor owner, keeping the flags', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = { ...activeSessionRow({ sessionId: SPONSOR }), userId: 'someone-else' };
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({
                dustBalance: '5000',
                registeredNightUtxoCount: 4, dustUtxoCount: 4,
                dustPendingCount: 2
            }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](createMockRequest({}));
            expect(result[0].dustBalance).toBeNull();
            // Still enough to answer "can the pool pay, and is it wedged".
            expect(result[0]).toMatchObject({ usable: true, registeredNightUtxoCount: 4, dustAvailableCount: 2, dustPendingCount: 2 });
        });

        it('shows the exact balance to the session owner', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = { ...activeSessionRow({ sessionId: SPONSOR }), userId: TEST_USER_ID };
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '5000', registeredNightUtxoCount: 1 }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](createMockRequest({}));
            expect(result[0].dustBalance).toBe('5000');
        });

        it('does NOT call a configured sponsor expired, the way resolveFeeSponsor does not', async () => {
            // A configured platform sponsor is infrastructure and does not
            // expire while it is configured; the cleanup sweep exempts it for
            // the same reason.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const expired = activeSessionRow({ expiresInMs: -60_000, sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(expired).mockResolvedValueOnce(expired);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '900', registeredNightUtxoCount: 3, dustUtxoCount: 3 }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0].lastError).toBeNull();
            expect(result[0]).toMatchObject({ usable: true, registeredNightUtxoCount: 3, dustAvailableCount: 3 });
        });

        it('names a configured sponsor that is missing or inactive', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            mockDbRun.mockResolvedValueOnce(undefined);

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ usable: false, registeredNightUtxoCount: 0, dustAvailableCount: 0 });
            expect(result[0].lastError).toContain('missing or inactive');
            expect(mockWalletGetBalance).not.toHaveBeenCalled();
        });

        it('names a sponsor that cannot sign, which looks configured and is not', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            mockDbRun.mockResolvedValueOnce(activeSessionRow({ withSeed: false, sessionId: SPONSOR }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0].usable).toBe(false);
            expect(result[0].lastError).toContain('no signing key');
        });

        it('reads a resident facade that has not reported yet, without calling it usable', async () => {
            // A facade built moments ago is resident before the worker's first
            // progress-watch tick. Its balance is readable; whether it passes the
            // sync gate is not known yet, and a sponsored job would wait on it.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetSyncProgress.mockReturnValue(null);
            mockHasWalletFacade.mockReturnValue(true);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '700', registeredNightUtxoCount: 2, dustUtxoCount: 2 }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ usable: false, caughtUp: false, registeredNightUtxoCount: 2, dustAvailableCount: 2 });
            expect(result[0].lastError).toContain('has not reported');
        });

        it('is not usable while the wallet is behind the sync gate, notes in hand or not', async () => {
            // A successful balance read does not mean the wallet passes the
            // gate a sponsored job waits on: a sponsor 22 events behind fails
            // every job while its balance reads fine.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetSyncProgress.mockReturnValue({
                caughtUp: false, appliedIndex: '1520690', streamTip: '1520712', behindEvents: '22',
                isConnected: true, indexerFresh: true, updatedAt: new Date().toISOString()
            });
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '9000', registeredNightUtxoCount: 4, dustUtxoCount: 13 }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ usable: false, caughtUp: false, dustAvailableCount: 13 });
            expect(result[0].lastError).toContain('22 events behind');
            expect(result[0].lastError).toContain('appliedIndex 1520690');
        });

        it('shows the last pushed dust figures, marked stale, when the worker does not answer', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = { ...activeSessionRow({ sessionId: SPONSOR }), userId: 'someone-else' };
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            const at = new Date(Date.now() - 300_000).toISOString();
            mockWalletGetSyncProgress.mockReturnValue({
                caughtUp: true, updatedAt: new Date().toISOString(),
                dust: { balance: '5000', availableNotes: 4, pendingNotes: 1, restoreCount: 2, registeredNightUtxos: 3, totalNightUtxos: 5, at }
            });
            mockWalletGetBalance.mockRejectedValueOnce(new Error('worker RPC getBalance timed out after 45000ms'));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](createMockRequest({}));
            expect(result[0]).toMatchObject({
                usable: false, stale: true, asOf: at, caughtUp: true,
                dustAvailableCount: 4, dustPendingCount: 1, dustRestoreCount: 2,
                registeredNightUtxoCount: 3, totalNightUtxoCount: 5,
                dustBalance: null, unshieldedNight: null
            });
            // The text of the error is for an admin. Any other caller learns only that the read failed.
            expect(result[0].lastError).toBe('the sponsor wallet could not be read');
        });

        it('shows the stale balance amount to an admin only', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = { ...activeSessionRow({ sessionId: SPONSOR }), userId: 'someone-else' };
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetSyncProgress.mockReturnValue({
                caughtUp: true, updatedAt: new Date().toISOString(),
                dust: { balance: '5000', availableNotes: 4, pendingNotes: 0, restoreCount: 0, registeredNightUtxos: 3, totalNightUtxos: 3, at: new Date().toISOString() }
            });
            mockWalletGetBalance.mockRejectedValueOnce(new Error('timed out'));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ stale: true, dustBalance: '5000' });
        });

        it('stays an empty row when the worker never pushed dust figures', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockRejectedValueOnce(new Error('timed out'));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ usable: false, stale: false, asOf: null, dustAvailableCount: 0 });
        });

        it('marks a live read as fresh with its read time', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '900', registeredNightUtxoCount: 3, dustUtxoCount: 3 }));

            const before = Date.now();
            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0].stale).toBe(false);
            expect(Date.parse(result[0].asOf)).toBeGreaterThanOrEqual(before);
        });

        it('does not trust a gate verdict nobody refreshes any more', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetSyncProgress.mockReturnValue({ caughtUp: true, updatedAt: new Date(Date.now() - 3_600_000).toISOString() });
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '900', registeredNightUtxoCount: 3, dustUtxoCount: 3 }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result[0]).toMatchObject({ usable: false, caughtUp: false });
            expect(result[0].lastError).toMatch(/sync reading is \d+s old/);
        });

        it('never builds a cold facade: a status read must not create work', async () => {
            // getWalletBalance builds the facade and that build outlives the
            // capped request, so polling a freshly booted server would pile up
            // worker RPCs. The progress cache decides instead.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetSyncProgress.mockReturnValue(null);

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(mockWalletGetBalance).not.toHaveBeenCalled();
            expect(result[0].usable).toBe(false);
            expect(result[0].lastError).toContain('not warm yet');
        });

        it('caps a sponsor whose facade never answers instead of parking the caller', async () => {
            // A status endpoint must not hang. The read-sync gate bounds the
            // catch-up wait, but BUILDING a cold facade happens before it and
            // is unbounded, so the whole per-sponsor read carries its own cap.
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            vi.stubEnv('NIGHTGATE_SPONSOR_STATUS_TIMEOUT_MS', '80');
            const row = activeSessionRow({ sessionId: SPONSOR });
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockImplementationOnce(() => new Promise(() => { /* never settles */ }));

            const started = Date.now();
            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(Date.now() - started).toBeLessThan(3000);
            expect(result[0].usable).toBe(false);
            expect(result[0].lastError).toContain('warming up');
        });

        it('keeps reporting the rest of the pool when one sponsor is unreadable', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', `${SPONSOR},sponsor-session-2`);
            const first = activeSessionRow({ sessionId: SPONSOR });
            const second = activeSessionRow({ sessionId: 'sponsor-session-2' });
            mockDbRun
                .mockResolvedValueOnce(first).mockResolvedValueOnce(first)
                .mockResolvedValueOnce(second).mockResolvedValueOnce(second);
            mockWalletGetBalance
                .mockRejectedValueOnce(new Error('wallet not genuinely synced'))
                .mockResolvedValueOnce(balanceOf({ dustBalance: '900', registeredNightUtxoCount: 2, dustUtxoCount: 2 }));

            const result: any = await registeredHandlers['getSponsorPoolStatus'](adminRequest());
            expect(result).toHaveLength(2);
            expect(result[0].lastError).toContain('not genuinely synced');
            expect(result[1].usable).toBe(true);
        });

        it('looks a platform sponsor up WITHOUT the owner constraint', async () => {
            vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR);
            const row = { ...activeSessionRow({ sessionId: SPONSOR }), userId: 'someone-else' };
            mockDbRun.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
            mockWalletGetBalance.mockResolvedValueOnce(balanceOf({ dustBalance: '1', registeredNightUtxoCount: 1 }));

            await registeredHandlers['getSponsorPoolStatus'](createMockRequest({}));
            // Same rule resolveFeeSponsor() applies: a configured sponsor is
            // infrastructure, not a caller's session.
            for (const call of selectWhereSpy.mock.calls) {
                expect(call[0]).not.toHaveProperty('userId');
            }
        });
    });
});
