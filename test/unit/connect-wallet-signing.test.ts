/** The connectWalletForSigning action, registered on a stub service that captures the handlers. */

// startJob has its own suite. Here it answers a fixed jobId, so the answers of connectWalletForSigning are predictable.
const mockStartJob = vi.hoisted(() => (vi.fn(async (_args: Record<string, unknown>) => ({ jobId: 'job-prewarm-test', status: 'pending' as const }))));
vi.mock('../../srv/submission/background-jobs', async () => ({
    startJob: (...args: unknown[]) => (mockStartJob as any)(...args),
    registerBackgroundJobProcessor: vi.fn(),
    registerBackgroundJobReconciliationFinalizer: vi.fn(),
    runWithoutAmbientTx: (fn: () => Promise<unknown>) => fn(),
    supersedeQueuedJobs: vi.fn(async () => 0),
    JobAdmissionBusyError: (await vi.importActual<typeof import('../../srv/submission/job-store')>('../../srv/submission/job-store')).JobAdmissionBusyError
}));

// The check that seed and session belong together derives the viewing key with the SDK. Stubbed to the fixture
// session's key, and per test to another key for a mismatch. wallet-derivation-real-sdk.test.ts runs the real derivation.
const mockDeriveViewingKey = vi.hoisted(() => (vi.fn(async () => 'mn_shield-vk_alice')));
vi.mock('../../srv/utils/wallet-info', async () => {
    const actual: any = await vi.importActual('../../srv/utils/wallet-info');
    return {
        ...actual,
        deriveViewingKeyForAccount: (...args: unknown[]) => (mockDeriveViewingKey as any)(...args)
    };
});

import { registerWalletSessionHandlers } from '../../srv/sessions/wallet-sessions';
import { __resetRateLimitersForTests } from '../../srv/utils/rate-classes';
import { encrypt, decrypt, getEncryptionKey } from '../../srv/utils/crypto';
import { walletSessionSeedBinding, walletSessionViewingKeyBinding } from '../../srv/utils/envelope-bindings';
import { fakeRequest, fakeService, type FakeRequestOptions } from '../fixtures/fake-request';
import { fakeDb } from '../fixtures/fake-db';

const TEST_USER_ID = 'test-user';

/** Sessions are bound to a user, so every request carries the one the fake DB seeds. */
const makeReq = (data: Record<string, unknown>, options: FakeRequestOptions = {}) => fakeRequest(data, { user: { id: TEST_USER_ID }, ...options });

const makeFakeDb = () => fakeDb({ 'midnight.WalletSessions': [] });

const VALID_SEED = 'a'.repeat(128); // 64-byte BIP39 seed (128 hex chars)

function seedSession(db: ReturnType<typeof makeFakeDb>, overrides: any = {}) {
    db.tables['midnight.WalletSessions'].push({
        sessionId: 'sess-1',
        userId: TEST_USER_ID, // must match req.user.id for the user-scoped load
        isActive: true,
        encryptedViewingKey: encrypt('mn_shield-vk_alice', getEncryptionKey(), walletSessionViewingKeyBinding('sess-1')),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ...overrides
    });
}

beforeEach(() => { __resetRateLimitersForTests(); });

describe('connectWalletForSigning: argument validation', () => {
    function setup() {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        registerWalletSessionHandlers(srv, db);
        return { srv, db };
    }

    test('rejects missing sessionId', async () => {
        const { srv } = setup();
        const req = makeReq({ seedHex: VALID_SEED });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/sessionId/));
    });

    test('rejects missing seedHex', async () => {
        const { srv } = setup();
        const req = makeReq({ sessionId: 'sess-1' });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/seedHex/));
    });

    test('rejects non-hex seed', async () => {
        const { srv } = setup();
        const req = makeReq({ sessionId: 'sess-1', seedHex: 'g' + 'a'.repeat(127) });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/hex/));
    });

    test('rejects seed of wrong length', async () => {
        const { srv } = setup();
        const req = makeReq({ sessionId: 'sess-1', seedHex: 'ab' });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/hex/));
    });

    test('rejects negative and non-integer accountIndex', async () => {
        const { srv } = setup();
        const negative = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED, accountIndex: -1 });
        await srv.handlers['connectWalletForSigning'](negative);
        expect(negative.reject).toHaveBeenCalledWith(400, expect.stringMatching(/accountIndex/));

        const fractional = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED, accountIndex: 1.5 });
        await srv.handlers['connectWalletForSigning'](fractional);
        expect(fractional.reject).toHaveBeenCalledWith(400, expect.stringMatching(/accountIndex/));
    });
});

describe('connectWalletForSigning: seed/session consistency (fail-closed)', () => {
    function setup() {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        mockStartJob.mockClear();
        mockDeriveViewingKey.mockClear();
        registerWalletSessionHandlers(srv, db);
        return { srv, db };
    }

    test('derives the viewing key for the REQUESTED accountIndex and persists it', async () => {
        const { srv, db } = setup();
        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED, accountIndex: 1 });
        const result = await srv.handlers['connectWalletForSigning'](req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result.signingEnabled).toBe(true);
        expect(mockDeriveViewingKey).toHaveBeenCalledWith(VALID_SEED, 1);
        const row = db.tables['midnight.WalletSessions'][0];
        expect(row.accountIndex).toBe(1);
    });

    test('accountIndex defaults to 0 and is persisted as 0', async () => {
        const { srv, db } = setup();
        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        await srv.handlers['connectWalletForSigning'](req);

        expect(mockDeriveViewingKey).toHaveBeenCalledWith(VALID_SEED, 0);
        expect(db.tables['midnight.WalletSessions'][0].accountIndex).toBe(0);
    });

    test('400 when the seed does not derive the session viewing key; nothing persisted, no prewarm', async () => {
        const { srv, db } = setup();
        // Session connected for account 1, seed derives a DIFFERENT viewing
        // key at the requested account.
        mockDeriveViewingKey.mockResolvedValueOnce('mn_shield-vk_other-account');

        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED, accountIndex: 1 });
        await srv.handlers['connectWalletForSigning'](req);

        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/viewing key.*accountIndex 1/i));
        const row = db.tables['midnight.WalletSessions'][0];
        expect(row.encryptedSeedKey).toBeUndefined();
        expect(row.accountIndex).toBeUndefined();
        expect(mockStartJob).not.toHaveBeenCalled();
    });

    test('viewing-key comparison is case-insensitive', async () => {
        const { srv } = setup();
        mockDeriveViewingKey.mockResolvedValueOnce('MN_SHIELD-VK_ALICE');
        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).not.toHaveBeenCalled();
    });

    test('500 when the derivation itself fails (SDK error), without leaking details', async () => {
        const { srv, db } = setup();
        mockDeriveViewingKey.mockRejectedValueOnce(new Error('HDWallet.fromSeed failed: secret stuff'));
        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(500, 'wallet derivation failed');
        expect(db.tables['midnight.WalletSessions'][0].encryptedSeedKey).toBeUndefined();
    });
});

describe('connectWalletForSigning: state transitions', () => {
    test('encrypts seed, persists encryptedSeedKey, and returns prewarm jobId', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        mockStartJob.mockClear();
        registerWalletSessionHandlers(srv, db);

        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        const result = await srv.handlers['connectWalletForSigning'](req);

        expect(result).toEqual({
            sessionId:      'sess-1',
            signingEnabled: true,
            jobId:   'job-prewarm-test',
            status:  'pending',
            deduplicated: false
        });
        const row = db.tables['midnight.WalletSessions'][0];
        expect(row.encryptedSeedKey).toBeDefined();
        expect(row.encryptedSeedKey).not.toBe(VALID_SEED); // encrypted, not stored verbatim
        // round-trip, bound to the session row:
        expect(decrypt(String(row.encryptedSeedKey), getEncryptionKey(), walletSessionSeedBinding(String(row.sessionId)))).toBe(VALID_SEED);

        // The pre-warm job was scheduled with the right kind + a seed-less
        // request snapshot.
        expect(mockStartJob).toHaveBeenCalledTimes(1);
        const startArgs = mockStartJob.mock.calls[0][0];
        expect(startArgs.kind).toBe('connectWalletForSigning');
        expect(startArgs.sessionId).toBe('sess-1');
        expect(startArgs.request).not.toHaveProperty('seedHex');
        expect(startArgs).toMatchObject({ requestedBy: 'test-user', commandVersion: 1, command: { op: 'prewarm' } });
    });

    test('prewarm:false skips the prewarm job but still enables signing', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        mockStartJob.mockClear();
        registerWalletSessionHandlers(srv, db);

        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED, prewarm: false });
        const result = await srv.handlers['connectWalletForSigning'](req);

        expect(result).toEqual({
            sessionId:      'sess-1',
            signingEnabled: true,
            jobId:   null,
            status:  null,
            deduplicated: null
        });
        // Seed still encrypted + persisted; only the sync job was skipped.
        const row = db.tables['midnight.WalletSessions'][0];
        expect(decrypt(String(row.encryptedSeedKey), getEncryptionKey(), walletSessionSeedBinding(String(row.sessionId)))).toBe(VALID_SEED);
        expect(mockStartJob).not.toHaveBeenCalled();
    });

    test('forwards idempotencyKey to startJob when provided', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        mockStartJob.mockClear();
        registerWalletSessionHandlers(srv, db);

        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED, idempotencyKey: 'idem-pre-1' });
        await srv.handlers['connectWalletForSigning'](req);

        expect(mockStartJob.mock.calls[0][0].idempotencyKey).toBe('idem-pre-1');
    });

    test('a job that does not start fails the request instead of answering without a job', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        mockStartJob.mockClear();
        mockStartJob.mockRejectedValueOnce(new Error('worker offline'));
        registerWalletSessionHandlers(srv, db);

        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        await expect(srv.handlers['connectWalletForSigning'](req)).rejects.toThrow('worker offline');
    });

    test('a busy job admission answers 503 with its code and Retry-After', async () => {
        const { JobAdmissionBusyError } = await vi.importActual<typeof import('../../srv/submission/job-store')>('../../srv/submission/job-store');
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        mockStartJob.mockClear();
        mockStartJob.mockRejectedValueOnce(new JobAdmissionBusyError('connectWalletForSigning'));
        registerWalletSessionHandlers(srv, db);

        const set = vi.fn();
        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED }, { res: { set } });
        // CAP's reject throws, so the handler stops there.
        req.reject.mockImplementation((err: unknown) => { throw Object.assign(new Error('rejected'), err); });
        await expect(srv.handlers['connectWalletForSigning'](req)).rejects.toMatchObject({ status: 503, code: 'JOB_ADMISSION_BUSY', $sanitize: false });
        expect(set).toHaveBeenCalledWith('Retry-After', '2');
    });

    test('404 when session is missing', async () => {
        const srv = fakeService();
        const db = makeFakeDb(); // no session inserted
        registerWalletSessionHandlers(srv, db);

        const req = makeReq({ sessionId: 'missing', seedHex: VALID_SEED });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND' }));
    });

    test('410 when session is expired', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db, { expiresAt: new Date(Date.now() - 1000).toISOString() });
        registerWalletSessionHandlers(srv, db);

        const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(410, expect.stringMatching(/expired/i));
    });

    test('404 for a foreign principal: sessions are user-bound', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db); // owned by TEST_USER_ID
        registerWalletSessionHandlers(srv, db);

        // A different authenticated principal presents the (leaked) sessionId.
        const req: any = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        req.user = { id: 'attacker' };
        await srv.handlers['connectWalletForSigning'](req);
        // Non-leaking: reads back as not-found rather than acting on it.
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND' }));
    });

    test('401 for an unauthenticated caller', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        registerWalletSessionHandlers(srv, db);

        const req: any = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        req.user = undefined;
        await srv.handlers['connectWalletForSigning'](req);
        expect(req.reject).toHaveBeenCalledWith(401, expect.stringMatching(/authentication/i));
    });

    test('rate-limited after 10 attempts/hour per principal (default)', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        seedSession(db);
        registerWalletSessionHandlers(srv, db);

        // Every request runs as the same user, so the limit applies to all eleven.
        for (let i = 0; i < 10; i++) {
            const req = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
            await srv.handlers['connectWalletForSigning'](req);
            expect(req.reject).not.toHaveBeenCalled();
        }
        const eleventh = makeReq({ sessionId: 'sess-1', seedHex: VALID_SEED });
        await srv.handlers['connectWalletForSigning'](eleventh);
        expect(eleventh.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
    });
});

describe('disconnectWallet also nukes encryptedSeedKey', () => {
    test('seed key is cleared on explicit disconnect', async () => {
        const srv = fakeService();
        const db = makeFakeDb();
        const encSeed = encrypt(VALID_SEED, getEncryptionKey(), walletSessionSeedBinding('sess-1'));
        seedSession(db, { encryptedSeedKey: encSeed });
        registerWalletSessionHandlers(srv, db);

        const req = makeReq({ sessionId: 'sess-1' });
        await srv.handlers['disconnectWallet'](req);

        const row = db.tables['midnight.WalletSessions'][0];
        expect(row.encryptedSeedKey).toBeNull();
        expect(row.encryptedViewingKey).toBeNull();
        expect(row.isActive).toBe(false);
    });
});
