/** The handlers of NightgateAdminService against a mocked database. */

const mockDbRun = vi.hoisted(() => (vi.fn()));
const mockDbConnect = vi.hoisted(() => (vi.fn().mockResolvedValue({ run: mockDbRun })));
const selectWhereSpy = vi.hoisted(() => (vi.fn()));
const updateWhereSpy = vi.fn();
const updateSetSpy = vi.hoisted(() => (vi.fn().mockReturnValue({ where: (...a: any[]) => updateWhereSpy(...a) })));

const registeredHandlers: Record<string, Function> = vi.hoisted(() => ({}));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog, mockedApplicationService } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        log: mockedCdsLog(),
        connect: { to: mockDbConnect },
        ql: {
            SELECT: {
                one: {
                    from: vi.fn().mockReturnValue({
                        where: selectWhereSpy,
                        // getJobStats reads the oldest pending job: .columns().where().orderBy()
                        columns: () => ({ where: (...args: any[]) => { selectWhereSpy(...args); return { orderBy: (column: string) => ({ orderedBy: column }) }; } })
                    })
                },
                from: () => {
                    // getJobStats aggregates in SQL: .columns().where().groupBy()
                    const withGroupBy = (...args: any[]) => {
                        selectWhereSpy(...args);
                        return { groupBy: (column: string) => ({ groupedBy: column }) };
                    };
                    return {
                        where: selectWhereSpy,
                        columns: vi.fn().mockReturnValue({ where: withGroupBy })
                    };
                }
            },
            UPDATE: {
                entity: vi.fn().mockReturnValue({
                    set: (...a: any[]) => updateSetSpy(...a)
                })
            }
        },
        ApplicationService: mockedApplicationService(registeredHandlers)
    };
    cds.default = cds;
    return cds;
});

const mockRegisterAtRuntime = vi.hoisted(() => vi.fn());
const mockUnregisterAtRuntime = vi.hoisted(() => vi.fn());
const mockListContracts = vi.hoisted(() => vi.fn(() => []));
vi.mock('../../srv/submission/contract-registrations', () => {
    class ContractRegistrationError extends Error {
        readonly code = 'CONTRACT_REGISTRATION_REJECTED';
        constructor(public readonly status: number, message: string) { super(message); this.name = 'ContractRegistrationError'; }
    }
    return {
        ContractRegistrationError,
        listContracts: (...a: unknown[]) => (mockListContracts as any)(...a),
        registerContractAtRuntime: (...a: unknown[]) => (mockRegisterAtRuntime as any)(...a),
        unregisterContractAtRuntime: (...a: unknown[]) => (mockUnregisterAtRuntime as any)(...a)
    };
});

const evictOrder = vi.hoisted(() => [] as string[]);
const mockRedecode = vi.hoisted(() => vi.fn());
vi.mock('../../srv/crawler/redecode', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/crawler/redecode')>()),
    redecodeFromHeight: mockRedecode
}));
vi.mock('../../srv/submission/wallet-facade-builder', () => ({
    evictWalletFacade: vi.fn(async (accountId: string) => { evictOrder.push(`evict:${accountId}`); })
}));
vi.mock('../../srv/utils/keyed-lock', () => ({
    withKeyedLock: vi.fn(async (key: string, fn: () => Promise<unknown>) => {
        evictOrder.push(`lock:${key}`);
        try { return await fn(); } finally { evictOrder.push(`unlock:${key}`); }
    })
}));
vi.mock('../../srv/utils/crypto', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    decrypt: vi.fn(() => 'vk-plain'),
    getEncryptionKey: vi.fn(() => Buffer.alloc(32))
}));
const mockReconcileBalances = vi.hoisted(() => vi.fn());
vi.mock('../../srv/crawler/night-balance-reconcile', () => ({ reconcileNightBalances: mockReconcileBalances }));
const mockWalletCpuProfile = vi.hoisted(() => vi.fn());
vi.mock('../../srv/midnight/wallet-worker-client', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/midnight/wallet-worker-client')>()),
    walletCpuProfile: mockWalletCpuProfile
}));
const mockProfileCurrentThread = vi.hoisted(() => vi.fn());
vi.mock('../../srv/midnight/cpu-profile', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/midnight/cpu-profile')>()),
    profileCurrentThread: mockProfileCurrentThread
}));
const mockExportSigningKey = vi.hoisted(() => vi.fn());
vi.mock('../../srv/submission/signing-key-export', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/submission/signing-key-export')>()),
    exportContractSigningKeyForSession: mockExportSigningKey
}));
const mockForgetSessionDerivations = vi.hoisted(() => vi.fn());
vi.mock('../../srv/submission/wallet-material-factory', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    deriveAccountId: vi.fn(() => 'acct-1'),
    forgetSessionDerivations: mockForgetSessionDerivations
}));

import NightgateAdminService from '../../srv/admin-service';
import { ContractRegistrationError } from '../../srv/submission/contract-registrations';
import { SigningKeyExportError } from '../../srv/submission/signing-key-export';
import { PROFILE_ROOT } from '../../srv/midnight/cpu-profile';
import { fakeRequest } from '../fixtures/fake-request';
import path from 'node:path';

const ADMIN = { user: { id: 'admin-1' } };
const NO_USER = { user: undefined };

describe('NightgateAdminService', () => {
    let service: NightgateAdminService;

    beforeEach(async () => {
        vi.clearAllMocks();
        Object.keys(registeredHandlers).forEach(k => delete registeredHandlers[k]);
        service = new NightgateAdminService();
        await service.init();
    });

    // Runtime contract registration through the admin service.
    describe('registerContract / unregisterContract / listContracts', () => {
        const INPUT = { name: 'customer-vault', artifactPath: 'customer/contract/index.cjs', zkConfigPath: 'customer', privateStateId: 'ps' };

        it('rejects 400 when a required field is missing, before touching the registry', async () => {
            const req = fakeRequest({ ...INPUT, zkConfigPath: '' }, ADMIN);
            await registeredHandlers['registerContract'](req);
            expect(req.reject).toHaveBeenCalledWith(400, expect.stringContaining('zkConfigPath'));
            expect(mockRegisterAtRuntime).not.toHaveBeenCalled();
        });

        it('delegates with the admin principal and network, returning the listing', async () => {
            vi.stubEnv('NIGHTGATE_NETWORK', 'preprod');
            mockRegisterAtRuntime.mockResolvedValueOnce({ name: 'customer-vault', source: 'runtime', slotWidth: 16, artifactDigest: 'd'.repeat(64), hasProverKeys: true });
            const req = fakeRequest({ ...INPUT, slotWidth: 16 }, ADMIN);
            const out = await registeredHandlers['registerContract'](req);
            expect(mockRegisterAtRuntime).toHaveBeenCalledWith(expect.anything(),
                expect.objectContaining({ name: 'customer-vault', slotWidth: 16 }),
                { registeredBy: 'admin-1', network: 'preprod' });
            expect(out).toMatchObject({ name: 'customer-vault', source: 'runtime' });
        });

        it('passes a ContractRegistrationError on with its code and status', async () => {
            mockRegisterAtRuntime.mockRejectedValueOnce(new ContractRegistrationError(409, 'the config is the immutable floor'));
            const req = fakeRequest(INPUT, ADMIN);
            await registeredHandlers['registerContract'](req);
            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'CONTRACT_REGISTRATION_REJECTED', status: 409, message: expect.stringContaining('floor') }));

            mockUnregisterAtRuntime.mockRejectedValueOnce(new ContractRegistrationError(409, 'cannot be removed at runtime'));
            const req2 = fakeRequest({ name: 'floor' }, ADMIN);
            await registeredHandlers['unregisterContract'](req2);
            expect(req2.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'CONTRACT_REGISTRATION_REJECTED', status: 409, message: expect.stringContaining('removed') }));

            mockRegisterAtRuntime.mockRejectedValueOnce(new ContractRegistrationError(400, 'artifactPath is outside the contract roots'));
            const req3 = fakeRequest({ ...INPUT, artifactPath: '../elsewhere/index.cjs' }, ADMIN);
            await registeredHandlers['registerContract'](req3);
            expect(req3.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'CONTRACT_REGISTRATION_REJECTED', status: 400, message: expect.stringContaining('outside') }));
        });

        it('lets any other failure of the registry through as it is', async () => {
            const broken = new Error('disk full');
            mockRegisterAtRuntime.mockRejectedValueOnce(broken);
            const register = fakeRequest(INPUT, ADMIN);
            await expect(registeredHandlers['registerContract'](register)).rejects.toBe(broken);
            mockUnregisterAtRuntime.mockRejectedValueOnce(broken);
            const unregister = fakeRequest({ name: ' customer-vault ' }, ADMIN);
            await expect(registeredHandlers['unregisterContract'](unregister)).rejects.toBe(broken);
            expect(mockUnregisterAtRuntime).toHaveBeenCalledWith(expect.anything(), 'customer-vault');
            expect(register.reject).not.toHaveBeenCalled();
            expect(unregister.reject).not.toHaveBeenCalled();
        });

        it('refuses to unregister without a name', async () => {
            const req = fakeRequest({ name: '  ' }, ADMIN);
            await registeredHandlers['unregisterContract'](req);
            expect(req.reject).toHaveBeenCalledWith(400, 'name is required');
            expect(mockUnregisterAtRuntime).not.toHaveBeenCalled();
        });

        it('lists the registered contracts', async () => {
            const listing = [{ name: 'customer-vault', source: 'runtime', slotWidth: 16, artifactDigest: 'd'.repeat(64), hasProverKeys: true }];
            mockListContracts.mockReturnValueOnce(listing as any);
            await expect(registeredHandlers['listContracts'](fakeRequest({}, ADMIN))).resolves.toBe(listing);
        });
    });

    describe('invalidateSession', () => {
        it('should invalidate an active session', async () => {
            const handler = registeredHandlers['invalidateSession'];
            expect(handler).toBeDefined();

            // SELECT returns an active session
            mockDbRun.mockResolvedValueOnce({
                sessionId: 'session-123',
                isActive: true,
                viewingKey: 'vk_test'
            });
            // UPDATE succeeds
            mockDbRun.mockResolvedValueOnce(1);

            const req = fakeRequest({ sessionId: 'session-123' }, NO_USER);
            const result = await handler(req);

            expect(req.reject).not.toHaveBeenCalled();
            expect(result).toEqual({ sessionId: 'session-123', isActive: false });
            expect(mockDbRun).toHaveBeenCalledTimes(2);
            expect(selectWhereSpy).toHaveBeenCalledWith({ sessionId: 'session-123' });
            expect(updateWhereSpy).toHaveBeenCalledWith({ sessionId: 'session-123', isActive: true });
            expect(mockForgetSessionDerivations).toHaveBeenCalledWith(['session-123']);
            // Forced invalidation clears BOTH encrypted secrets.
            expect(updateSetSpy).toHaveBeenCalledWith(expect.objectContaining({
                isActive: false,
                encryptedViewingKey: null,
                encryptedSeedKey: null
            }));
        });

        it('evicts the facade under the build lock, after the session is deactivated', async () => {
            const handler = registeredHandlers['invalidateSession'];
            evictOrder.length = 0;
            mockDbRun.mockResolvedValueOnce({ sessionId: 'session-9', isActive: true, encryptedViewingKey: 'enc' });
            mockDbRun.mockImplementationOnce(async () => { evictOrder.push('update'); return 1; });

            const req = fakeRequest({ sessionId: 'session-9' }, NO_USER);
            await handler(req);

            expect(req.reject).not.toHaveBeenCalled();
            expect(evictOrder).toEqual(['update', 'lock:acct-1', 'evict:acct-1', 'unlock:acct-1']);
        });

        it('should reject when sessionId is missing', async () => {
            const handler = registeredHandlers['invalidateSession'];

            const req = fakeRequest({}, NO_USER);
            await handler(req);

            expect(req.reject).toHaveBeenCalledWith(400, 'sessionId is required');
        });

        it('should reject when session not found', async () => {
            const handler = registeredHandlers['invalidateSession'];

            mockDbRun.mockResolvedValueOnce(null);

            const req = fakeRequest({ sessionId: 'nonexistent' }, NO_USER);
            await handler(req);

            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND' }));
        });

        it('should reject when session already inactive', async () => {
            const handler = registeredHandlers['invalidateSession'];

            mockDbRun.mockResolvedValueOnce({
                sessionId: 'session-123',
                isActive: false
            });

            const req = fakeRequest({ sessionId: 'session-123' }, NO_USER);
            await handler(req);

            expect(req.reject).toHaveBeenCalledWith(409, expect.stringContaining('already inactive'));
        });

        it('a session another call closed after the read keeps its closing time and is not evicted twice', async () => {
            const handler = registeredHandlers['invalidateSession'];
            evictOrder.length = 0;
            mockDbRun.mockResolvedValueOnce({ sessionId: 'session-7', isActive: true, encryptedViewingKey: 'enc' });
            mockDbRun.mockResolvedValueOnce(0);

            const req = fakeRequest({ sessionId: 'session-7' }, NO_USER);
            await handler(req);

            expect(req.reject).toHaveBeenCalledWith(409, expect.stringContaining('already inactive'));
            expect(mockForgetSessionDerivations).not.toHaveBeenCalled();
            expect(evictOrder).toEqual([]);
        });
    });

    describe('invalidateAllSessions', () => {
        it('should invalidate all active sessions', async () => {
            const handler = registeredHandlers['invalidateAllSessions'];
            expect(handler).toBeDefined();

            // The handler reads the active sessions first, to evict their facades, then closes them.
            mockDbRun.mockResolvedValueOnce([]); // no active session holds a facade
            mockDbRun.mockResolvedValueOnce(5);  // UPDATE: 5 sessions closed

            const result = await handler();
            expect(result).toEqual({ invalidated: 5 });
        });

        it('evicts every active facade after the bulk deactivation', async () => {
            const handler = registeredHandlers['invalidateAllSessions'];
            evictOrder.length = 0;
            mockDbRun.mockResolvedValueOnce([{ sessionId: 's1', encryptedViewingKey: 'e1' }, { sessionId: 's2', encryptedViewingKey: 'e2' }]);
            mockDbRun.mockImplementationOnce(async () => { evictOrder.push('update'); return 2; });

            expect(await handler()).toEqual({ invalidated: 2 });
            expect(evictOrder[0]).toBe('update');
            expect(evictOrder.filter(e => e.startsWith('evict:'))).toHaveLength(2);
            expect(mockForgetSessionDerivations).toHaveBeenCalledWith(['s1', 's2']);
        });

        it('should return 0 when no active sessions exist', async () => {
            const handler = registeredHandlers['invalidateAllSessions'];

            mockDbRun.mockResolvedValueOnce([]); // SELECT: no active rows
            mockDbRun.mockResolvedValueOnce(0);  // UPDATE: 0 invalidated

            const result = await handler();
            expect(result).toEqual({ invalidated: 0 });
        });
    });

    describe('getSponsorPolicy', () => {
        const ENV = ['NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS', 'NIGHTGATE_SPONSOR_ALLOWED_CIRCUITS', 'NIGHTGATE_SPONSOR_ALLOWED_TOKEN_TYPES',
            'NIGHTGATE_SPONSOR_POLICY_FILE', 'NIGHTGATE_SPONSOR_ALLOW_CONTRACT_MINTS', 'NIGHTGATE_SPONSOR_ALLOW_DEPLOY'];
        const T = 'ab'.repeat(32);
        const grant = (over: Record<string, unknown> = {}) => ({
            ID: 'grant-1', userId: 'operator-1', sessionId: 'sess-1', allowedActions: '["sponsorUnbound"]',
            isActive: true, revokedAt: null, validUntil: null,
            allowedContracts: JSON.stringify(['A']), allowedCircuits: null, allowedTokenTypes: JSON.stringify([T]),
            deployedContracts: JSON.stringify(['D']), allowDeploy: true, maxDeploys: 2, deploysUsed: 1, ...over
        });
        beforeEach(() => {
            for (const k of ENV) vi.stubEnv(k, undefined);
            vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_CONTRACTS', 'A,B');
            vi.stubEnv('NIGHTGATE_SPONSOR_ALLOWED_TOKEN_TYPES', T);
            vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_DEPLOY', 'true');
            vi.stubEnv('NIGHTGATE_SPONSOR_ALLOW_CONTRACT_MINTS', 'true');
        });
        afterEach(() => { for (const k of ENV) vi.stubEnv(k, undefined); });

        it('without a grant: the platform policy and its source', async () => {
            const req = fakeRequest({}, ADMIN);
            const result = await registeredHandlers['getSponsorPolicy'](req);
            expect(req.reject).not.toHaveBeenCalled();
            expect(mockDbRun).not.toHaveBeenCalled();
            expect(result).toMatchObject({
                source: 'env', path: null, loadedAt: null, ignoredEnv: [], floorError: null, grant: null, effectiveError: null,
                floor: { allowedContracts: ['A', 'B'], allowedCircuits: [], allowedTokenTypes: [T], allowContractMints: true },
                effective: { allowedContracts: ['A', 'B'], allowedTokenTypes: [T], allowDeploy: true, allowContractMints: true }
            });
            expect(result.floor).not.toHaveProperty('allowDeploy');
        });

        it('with a grant: its lists and what the platform policy leaves of them', async () => {
            mockDbRun.mockResolvedValueOnce(grant());
            const result = await registeredHandlers['getSponsorPolicy'](fakeRequest({ grantId: 'grant-1' }, ADMIN));
            expect(selectWhereSpy).toHaveBeenCalledWith({ ID: 'grant-1' });
            expect(result).toMatchObject({
                grant: { grantId: 'grant-1', isActive: true, allowedContracts: ['A'], allowedTokenTypes: [T], deployedContracts: ['D'], allowDeploy: true, maxDeploys: 2, deploysUsed: 1 },
                effective: { allowedContracts: ['A', 'D'], ownContracts: ['D'], allowedTokenTypes: [T], allowDeploy: true, allowContractMints: true },
                effectiveError: null
            });
        });

        it('a used-up deploy budget closes allowDeploy in the effective policy', async () => {
            mockDbRun.mockResolvedValueOnce(grant({ deploysUsed: 2 }));
            const result = await registeredHandlers['getSponsorPolicy'](fakeRequest({ grantId: 'grant-1' }, ADMIN));
            expect(result.effective.allowDeploy).toBe(false);
        });

        it('says why nothing is left: lists that share nothing, a revoked grant', async () => {
            mockDbRun.mockResolvedValueOnce(grant({ allowedContracts: JSON.stringify(['C']) }));
            const empty = await registeredHandlers['getSponsorPolicy'](fakeRequest({ grantId: 'grant-1' }, ADMIN));
            expect(empty).toMatchObject({ effective: null, effectiveError: expect.stringMatching(/allowedContracts \(C\) share nothing/) });

            mockDbRun.mockResolvedValueOnce(grant({ isActive: false }));
            const revoked = await registeredHandlers['getSponsorPolicy'](fakeRequest({ grantId: 'grant-1' }, ADMIN));
            expect(revoked).toMatchObject({ grant: { isActive: false }, effective: null, effectiveError: 'the grant is revoked or expired' });
        });

        it('an unknown grant is 404', async () => {
            mockDbRun.mockResolvedValueOnce(null);
            const req = fakeRequest({ grantId: 'grant-x' }, ADMIN);
            await registeredHandlers['getSponsorPolicy'](req);
            expect(req.reject).toHaveBeenCalledWith(404, 'Grant not found');
        });
    });

    describe('redecodeFromHeight', () => {
        it('hands the height to the cursor reset and returns its result', async () => {
            mockRedecode.mockResolvedValueOnce({ fromHeight: 100, previousDecodedHeight: 250, blocks: 151, changed: true });
            const req = fakeRequest({ height: 100 }, ADMIN);
            const result = await registeredHandlers['redecodeFromHeight'](req);
            expect(mockRedecode).toHaveBeenCalledWith(expect.anything(), 100);
            expect(result).toEqual({ fromHeight: 100, previousDecodedHeight: 250, blocks: 151, changed: true });
            expect(req.reject).not.toHaveBeenCalled();
        });

        it('a refusal of the cursor reset reaches the caller as it is', async () => {
            const refused = new Error('the index has no sync state yet');
            mockRedecode.mockRejectedValueOnce(refused);
            const req = fakeRequest({ height: 1 }, ADMIN);
            await expect(registeredHandlers['redecodeFromHeight'](req)).rejects.toBe(refused);
            expect(req.reject).not.toHaveBeenCalled();
        });
    });

    describe('reconcileNightBalances', () => {
        it('hands the address, the page start and the page size to the reconcile and returns its report', async () => {
            const report = { checked: 2, next: 'mn_addr_test1next', drifted: [] };
            mockReconcileBalances.mockResolvedValueOnce(report);
            const req = fakeRequest({ address: null, after: 'mn_addr_test1after', limit: 2 }, ADMIN);
            await expect(registeredHandlers['reconcileNightBalances'](req)).resolves.toBe(report);
            expect(mockReconcileBalances).toHaveBeenCalledWith(expect.objectContaining({ run: mockDbRun }), { address: null, after: 'mn_addr_test1after', limit: 2 });
        });
    });

    describe('profileWorker', () => {
        const PROFILE = { seconds: 20, file: null, sampledMs: 19000, idlePercent: 90, gcPercent: 1, wasmPercent: 0, topFunctions: [], topFiles: [] };

        it('profiles the wallet worker for 20 seconds into the profile folder by default', async () => {
            mockWalletCpuProfile.mockResolvedValueOnce({ thread: 'worker', facadeCount: 3, ...PROFILE });
            const req = fakeRequest({}, ADMIN);
            await expect(registeredHandlers['profileWorker'](req)).resolves.toMatchObject({ thread: 'worker', facadeCount: 3 });
            expect(mockWalletCpuProfile).toHaveBeenCalledWith(20, PROFILE_ROOT);
            expect(mockProfileCurrentThread).not.toHaveBeenCalled();
        });

        it('profiles the main thread itself and names no wallet count', async () => {
            mockProfileCurrentThread.mockResolvedValueOnce(PROFILE);
            const req = fakeRequest({ seconds: 5, dir: 'run-1', thread: 'main' }, ADMIN);
            await expect(registeredHandlers['profileWorker'](req)).resolves.toEqual({ thread: 'main', facadeCount: null, ...PROFILE });
            expect(mockProfileCurrentThread).toHaveBeenCalledWith(5, { dir: path.join(PROFILE_ROOT, 'run-1'), filePrefix: 'main' });
            expect(mockWalletCpuProfile).not.toHaveBeenCalled();
        });

        it('refuses a length outside 1 to 120 seconds and a folder outside the profile folder', async () => {
            for (const seconds of [0, 121, 'soon']) {
                const req = fakeRequest({ seconds }, ADMIN);
                await registeredHandlers['profileWorker'](req);
                expect(req.reject).toHaveBeenCalledWith(400, 'seconds must be between 1 and 120');
            }
            const outside = fakeRequest({ dir: path.join('..', 'elsewhere') }, ADMIN);
            await registeredHandlers['profileWorker'](outside);
            expect(outside.reject).toHaveBeenCalledWith(400, expect.stringContaining(PROFILE_ROOT));
            expect(mockWalletCpuProfile).not.toHaveBeenCalled();
            expect(mockProfileCurrentThread).not.toHaveBeenCalled();
        });

        it('answers a profile that could not be taken with 503 and the reason', async () => {
            mockWalletCpuProfile.mockRejectedValueOnce(new Error('inspector is already connected'));
            const req = fakeRequest({ thread: 'worker' }, ADMIN);
            await registeredHandlers['profileWorker'](req);
            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({
                code: 'UNAVAILABLE', status: 503, message: 'worker profile failed: inspector is already connected', $sanitize: false
            }));
        });
    });

    describe('exportContractSigningKey', () => {
        const ARGS = { sessionId: 'sess-1', contractAddress: 'ab'.repeat(32), password: 'a long enough password' };
        const EXPORT = { format: 'midnight-signing-key-export', encryptedPayload: 'sealed', salt: 'cd'.repeat(32), contractAddress: ARGS.contractAddress, accountId: 'ef'.repeat(32) };

        it('returns the sealed file and logs who exported which key, never the password', async () => {
            mockExportSigningKey.mockResolvedValueOnce(EXPORT);
            const cdsMock: any = ((await import('@sap/cds')) as any).default;
            const req = fakeRequest(ARGS, ADMIN);
            await expect(registeredHandlers['exportContractSigningKey'](req)).resolves.toBe(EXPORT);
            expect(mockExportSigningKey).toHaveBeenCalledWith(expect.objectContaining({ run: mockDbRun }), expect.any(Buffer), 'sess-1', ARGS.contractAddress, ARGS.password);
            const logged = cdsMock.log('nightgate:admin').info.mock.calls.at(-1);
            expect(logged).toEqual(['signing key exported', ARGS.contractAddress.slice(0, 16), 'account', EXPORT.accountId.slice(0, 16), 'by', 'admin-1']);
            expect(JSON.stringify(logged)).not.toContain(ARGS.password);
        });

        it('hands missing parameters over as empty text, so the export names the missing one', async () => {
            mockExportSigningKey.mockRejectedValueOnce(new SigningKeyExportError(400, 'sessionId is required'));
            const req = fakeRequest({}, ADMIN);
            await registeredHandlers['exportContractSigningKey'](req);
            expect(mockExportSigningKey).toHaveBeenCalledWith(expect.anything(), expect.anything(), '', '', '');
            expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'SIGNING_KEY_EXPORT_REJECTED', status: 400, message: 'sessionId is required' }));
        });

        it('lets any other failure through as it is', async () => {
            const broken = new Error('connection terminated');
            mockExportSigningKey.mockRejectedValueOnce(broken);
            const req = fakeRequest(ARGS, ADMIN);
            await expect(registeredHandlers['exportContractSigningKey'](req)).rejects.toBe(broken);
            expect(req.reject).not.toHaveBeenCalled();
        });
    });

    describe('getJobStats', () => {
        /** The handler's three aggregates in order: counts per status, counts per error code, the oldest pending job.
         *  They are computed in SQL, so no window of rows is pulled into the process. */
        function aggregates(oldestPendingAgeMs: number | null = 300_000) {
            mockDbRun
                .mockResolvedValueOnce([
                    { status: 'succeeded', count: 2 },
                    { status: 'failed', count: 3 },
                    { status: 'pending', count: 2 }
                ])
                .mockResolvedValueOnce([
                    { errorCode: 'UNKNOWN_ERROR', count: 1 },
                    { errorCode: '1010/188', count: 2 }
                ])
                .mockResolvedValueOnce(oldestPendingAgeMs === null ? null : { createdAt: new Date(Date.now() - oldestPendingAgeMs).toISOString() });
        }

        it('counts by status and ranks the error codes that are piling up', async () => {
            aggregates();
            const result: any = await registeredHandlers['getJobStats'](fakeRequest({}, ADMIN));

            expect(result.total).toBe(7);
            expect(result.byStatus).toEqual([
                { status: 'failed', count: 3 },
                { status: 'succeeded', count: 2 },
                { status: 'pending', count: 2 }
            ]);
            // The ranking is the point: it turns "many jobs failed" into a
            // diagnosis, here batched calls crossing the fallible boundary.
            expect(result.topErrors[0]).toEqual({ errorCode: '1010/188', count: 2 });
        });

        it('aggregates in the database instead of loading the window', async () => {
            aggregates();
            await registeredHandlers['getJobStats'](fakeRequest({}, ADMIN));
            expect(mockDbRun.mock.calls.map(([query]) => query)).toEqual([
                { groupedBy: 'status' }, { groupedBy: 'errorCode' }, { orderedBy: 'createdAt' }
            ]);
        });

        it('ages the OLDEST queued job', async () => {
            aggregates(300_000);
            const result: any = await registeredHandlers['getJobStats'](fakeRequest({}, ADMIN));
            expect(result.oldestQueuedSeconds).toBeGreaterThanOrEqual(290);
            expect(result.oldestQueuedSeconds).toBeLessThan(320);
            // A job queued before the window is the one that matters, so this read has no window.
            expect(selectWhereSpy).toHaveBeenCalledWith({ status: 'pending', createdAt: { '!=': null } });
        });

        it('reports zero queue age when nothing is pending', async () => {
            aggregates(null);
            const result: any = await registeredHandlers['getJobStats'](fakeRequest({}, ADMIN));
            expect(result.oldestQueuedSeconds).toBe(0);
        });

        it('defaults to 24 hours and clamps the window at both ends', async () => {
            mockDbRun.mockResolvedValue([]);
            const call = async (windowHours?: number) =>
                (await registeredHandlers['getJobStats'](fakeRequest({ windowHours }, ADMIN))) as any;

            expect((await call()).windowHours).toBe(24);
            expect((await call(0)).windowHours).toBe(24);   // 0 is falsy → default
            expect((await call(-5)).windowHours).toBe(1);
            expect((await call(10_000)).windowHours).toBe(720);
        });

        it('survives an empty queue', async () => {
            mockDbRun.mockResolvedValue([]);
            const result: any = await registeredHandlers['getJobStats'](fakeRequest({}, ADMIN));
            expect(result).toMatchObject({ total: 0, byStatus: [], topErrors: [] });
        });
    });
});
