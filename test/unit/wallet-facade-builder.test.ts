/** srv/submission/wallet-facade-builder.ts over a mocked worker and sync-state store: restore blob, init arguments, eviction and
 *  the state save sink. */

import cds from '@sap/cds';
import type { StateSaveSink } from '../../srv/midnight/wallet-worker-client';

const mockWalletInit = vi.hoisted(() => (vi.fn()));
const mockWalletEvict = vi.hoisted(() => (vi.fn()));
const mockSetStateSaveSink = vi.hoisted(() => vi.fn<(sink: StateSaveSink) => void>());
const mockLoadSyncState = vi.hoisted(() => (vi.fn()));
const mockSaveSyncState = vi.hoisted(() => (vi.fn()));
const mockGetWalletSdkVersion = vi.hoisted(() => (vi.fn(() => 'sdk-test')));
const mockEvictEncryptionKey = vi.hoisted(() => (vi.fn(async () => undefined)));

// Capture the worker-gone listener the module registers at load, so a test
// can fire it the way a crash or a stop would.
type GoneInfo = { workerId: string };
const workerGoneListeners = vi.hoisted(() => [] as Array<(r: "exit" | "stop", info: GoneInfo) => void | Promise<void>>);
// the one worker of a plain setup: every wallet lives in it
const GONE: GoneInfo = { workerId: 'user-0' };
// wallets a test puts into another worker; all others live in user-0
const workerOf = vi.hoisted(() => new Map<string, string>());
vi.mock('../../srv/midnight/wallet-worker-client', () => ({
    walletInit: mockWalletInit,
    walletEvict: mockWalletEvict,
    setStateSaveSink: mockSetStateSaveSink,
    workerIdFor: (key?: string) => (key && workerOf.get(key)) || 'user-0',
    onWorkerGone: (fn: (r: "exit" | "stop", info: GoneInfo) => void | Promise<void>) => { workerGoneListeners.push(fn); return () => { }; }
}));

vi.mock('../../srv/submission/wallet-sync-state-store', () => ({
    loadSyncState: mockLoadSyncState,
    saveSyncState: mockSaveSyncState,
    evictEncryptionKey: mockEvictEncryptionKey,
    syncDebugLog: () => () => undefined
}));

vi.mock('../../srv/utils/package-version', () => ({ getWalletSdkVersion: mockGetWalletSdkVersion }));

import {
    getOrBuildWalletFacade,
    evictWalletFacade,
    getFacadeOrigin,
    __getCacheSizeForTests,
    __getPersistenceSizeForTests,
    hasWalletFacade,
    listWalletFacades,
    __clearAllFacadesForTests,
    wireWorkerStateSaveSink,
    type WalletFacadeBuildArgs
} from '../../srv/submission/wallet-facade-builder';

const baseArgs: WalletFacadeBuildArgs = {
    seedHex: 'a'.repeat(64),
    networkId: 'preprod',
    indexerHttpUrl: 'https://indexer/',
    indexerWsUrl: 'wss://indexer/ws',
    proofServerUrl: 'http://proof',
    relayUrl: 'wss://relay/',
    syncStatePassphrase: 'pass-phrase-of-sufficient-length'
};

describe('wallet-facade-builder', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        __clearAllFacadesForTests();
        workerOf.clear();
        mockWalletInit.mockResolvedValue({ facadeReady: true, alreadyExisted: false, sdkVersion: 'sdk-test' });
        mockWalletEvict.mockResolvedValue({ evicted: true });
        mockLoadSyncState.mockResolvedValue(undefined);
        mockSaveSyncState.mockResolvedValue(undefined);
    });

    describe('worker lifecycle', () => {
        it('drops every registration when the worker is gone (no phantom facades)', async () => {
            // A crash or a stop of the worker takes all its facades. Kept registrations would count wallets the new worker
            // does not hold, and the sponsor status would treat them as warm.
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            try {
                await getOrBuildWalletFacade('cache-key-gone-1111', baseArgs);
                await getOrBuildWalletFacade('cache-key-gone-2222', baseArgs);
                expect(__getCacheSizeForTests()).toBe(2);
                expect(hasWalletFacade('cache-key-gone-1111')).toBe(true);

                expect(workerGoneListeners.length).toBeGreaterThan(0);
                expect(getFacadeOrigin('cache-key-gone-1111')).not.toBeNull();
                for (const fire of workerGoneListeners) await fire("exit", GONE);

                expect(__getCacheSizeForTests()).toBe(0);
                expect(hasWalletFacade('cache-key-gone-1111')).toBe(false);
                expect(listWalletFacades()).toEqual([]);
                // The origin of a facade that died with the worker is gone; the next build registers a fresh one.
                expect(getFacadeOrigin('cache-key-gone-1111')).toBeNull();
                await getOrBuildWalletFacade('cache-key-gone-1111', baseArgs);
                expect(getFacadeOrigin('cache-key-gone-1111')).not.toBeNull();
            } finally {
                logSpy.mockRestore();
            }
        });

        it('keeps persistence material so a save already in flight can still be written', async () => {
            // The worker sends `state-save` events before it dies, and they can queue behind a slow write. Without the passphrase
            // the sink cannot open the session and drops the snapshot, and the next start restores an older blob.
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            try {
                await getOrBuildWalletFacade('cache-key-inflight', baseArgs);
                wireWorkerStateSaveSink();
                const [sink] = mockSetStateSaveSink.mock.calls.at(-1)!;

                for (const fire of workerGoneListeners) await fire("exit", GONE);
                expect(hasWalletFacade('cache-key-inflight')).toBe(false);   // no longer warm
                expect(__getPersistenceSizeForTests()).toBe(1);              // still persistable

                await sink({ sessionId: 'cache-key-inflight', sdkVersion: 'sdk-test', blobs: { shielded: 'late-blob' }, seq: 1 });
                expect(mockSaveSyncState).toHaveBeenCalledWith(expect.objectContaining({
                    accountId: 'cache-key-inflight'
                }));
            } finally {
                logSpy.mockRestore();
            }
        });

        it('a planned stop drains the queued saves and THEN releases the passphrases', async () => {
            // A crash keeps the passphrases. A stop drops them: they are storage credentials of closed sessions,
            // and a restart in the same process would otherwise keep them for the life of the process.
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            try {
                await getOrBuildWalletFacade('cache-key-stop', baseArgs);
                wireWorkerStateSaveSink();
                const [sink] = mockSetStateSaveSink.mock.calls.at(-1)!;

                // A save still writing when the stop arrives.
                let finishSave: () => void = () => { };
                mockSaveSyncState.mockImplementationOnce(() => new Promise<void>(res => { finishSave = res; }));
                const pending = sink({ sessionId: 'cache-key-stop', sdkVersion: 'sdk-test', blobs: { dust: 'blob' }, seq: 1 });

                const stopped = Promise.all(workerGoneListeners.map(fire => fire('stop', GONE)));
                await Promise.resolve();
                // Still held: the queued save has not been written yet.
                expect(__getPersistenceSizeForTests()).toBe(1);

                finishSave();
                await pending;
                await stopped;

                expect(mockSaveSyncState).toHaveBeenCalledWith(expect.objectContaining({
                    accountId: 'cache-key-stop'
                }));
                expect(__getPersistenceSizeForTests()).toBe(0);
                expect(__getCacheSizeForTests()).toBe(0);
            } finally {
                logSpy.mockRestore();
            }
        });

        it('a stopped worker releases only its own wallets, so the final save of another worker is still stored', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            const warnSpy = vi.spyOn(cds.log('nightgate:facade'), 'warn').mockImplementation(() => {});
            try {
                workerOf.set('cache-key-sponsor', 'sponsor-cache-key-spons');
                await getOrBuildWalletFacade('cache-key-user', baseArgs);
                await getOrBuildWalletFacade('cache-key-sponsor', baseArgs);
                wireWorkerStateSaveSink();
                const [sink] = mockSetStateSaveSink.mock.calls.at(-1)!;

                // The empty user worker is done first, while the sponsor worker still writes its final save.
                for (const fire of workerGoneListeners) await fire('stop', GONE);
                expect(hasWalletFacade('cache-key-user')).toBe(false);
                expect(hasWalletFacade('cache-key-sponsor')).toBe(true);
                expect(getFacadeOrigin('cache-key-sponsor')).not.toBeNull();
                expect(__getPersistenceSizeForTests()).toBe(1);

                await expect(sink({ sessionId: 'cache-key-sponsor', sdkVersion: 'sdk-test', blobs: { dust: 'final' }, seq: 133 })).resolves.toBeUndefined();
                expect(mockSaveSyncState).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'cache-key-sponsor' }));
                expect(warnSpy).not.toHaveBeenCalled();

                for (const fire of workerGoneListeners) await fire('stop', { workerId: 'sponsor-cache-key-spons' });
                expect(__getPersistenceSizeForTests()).toBe(0);
                expect(__getCacheSizeForTests()).toBe(0);
            } finally {
                logSpy.mockRestore();
                warnSpy.mockRestore();
            }
        });

        it('a crashed worker takes only its own wallets out of the loaded set', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            try {
                workerOf.set('cache-key-other', 'user-1');
                await getOrBuildWalletFacade('cache-key-mine', baseArgs);
                await getOrBuildWalletFacade('cache-key-other', baseArgs);

                for (const fire of workerGoneListeners) await fire('exit', { workerId: 'user-1' });

                expect(hasWalletFacade('cache-key-other')).toBe(false);
                expect(getFacadeOrigin('cache-key-other')).toBeNull();
                expect(hasWalletFacade('cache-key-mine')).toBe(true);
                expect(getFacadeOrigin('cache-key-mine')).not.toBeNull();
                expect(__getPersistenceSizeForTests()).toBe(2);
            } finally {
                logSpy.mockRestore();
            }
        });
    });

    describe('getOrBuildWalletFacade', () => {
        it('forwards args to walletInit and registers the session for state-save persistence', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            try {
                const result = await getOrBuildWalletFacade('cache-key-aaaaaaaaaa', baseArgs);

                expect(mockLoadSyncState).toHaveBeenCalledWith(expect.objectContaining({
                    accountId: 'cache-key-aaaaaaaaaa',
                    passphrase: baseArgs.syncStatePassphrase,
                    expectedSdkVersion: 'sdk-test'
                }));
                expect(mockWalletInit).toHaveBeenCalledWith(expect.objectContaining({
                    sessionId: 'cache-key-aaaaaaaaaa',
                    seedHex: baseArgs.seedHex,
                    networkId: 'preprod',
                    indexerHttpUrl: baseArgs.indexerHttpUrl,
                    indexerWsUrl: baseArgs.indexerWsUrl,
                    proofServerUrl: baseArgs.proofServerUrl,
                    relayUrl: baseArgs.relayUrl
                }));
                expect(result).toBeUndefined();
                expect(__getCacheSizeForTests()).toBe(1);
            } finally {
                logSpy.mockRestore();
            }
        });

        it('passes the restored blobs into walletInit when loadSyncState returns a snapshot', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            mockLoadSyncState.mockResolvedValue({
                shielded: 'sh-blob',
                unshielded: 'un-blob',
                dust: 'du-blob'
            });
            try {
                await getOrBuildWalletFacade('cache-key', baseArgs);

                expect(mockWalletInit).toHaveBeenCalledWith(expect.objectContaining({
                    restoreBlobs: { shielded: 'sh-blob', unshielded: 'un-blob', dust: 'du-blob' }
                }));
            } finally {
                logSpy.mockRestore();
            }
        });

        it('a wallet the worker holds is not loaded or sent again; one the worker lost is', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            mockLoadSyncState.mockResolvedValue({ shielded: 'sh-blob', unshielded: 'un-blob', dust: 'du-blob' });
            try {
                await getOrBuildWalletFacade('cache-key', baseArgs);
                mockWalletInit.mockClear();
                mockLoadSyncState.mockClear();
                mockWalletInit.mockResolvedValueOnce({ facadeReady: true, alreadyExisted: true });
                await getOrBuildWalletFacade('cache-key', baseArgs);
                expect(mockLoadSyncState).not.toHaveBeenCalled();
                expect(mockWalletInit).toHaveBeenCalledTimes(1);
                expect(mockWalletInit.mock.calls[0][0]).toMatchObject({ onlyIfLoaded: true });
                expect(mockWalletInit.mock.calls[0][0].restoreBlobs).toBeUndefined();

                mockWalletInit.mockClear();
                mockWalletInit.mockResolvedValueOnce({ facadeReady: false, alreadyExisted: false });
                await getOrBuildWalletFacade('cache-key', baseArgs);
                expect(mockLoadSyncState).toHaveBeenCalledTimes(1);
                expect(mockWalletInit).toHaveBeenLastCalledWith(expect.objectContaining({ restoreBlobs: { shielded: 'sh-blob', unshielded: 'un-blob', dust: 'du-blob' } }));
            } finally {
                logSpy.mockRestore();
            }
        });

        // Restored snapshot vs cold start is recorded per build and logged at INFO.
        it('records the facade origin (restored + snapshotSavedAt) and says so at INFO', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            mockLoadSyncState.mockResolvedValue({ shielded: 'sh', unshielded: 'un', dust: 'du', savedAt: '2026-08-25T17:08:00.000Z' });
            try {
                await getOrBuildWalletFacade('origin-restored', baseArgs);
                expect(getFacadeOrigin('origin-restored')).toMatchObject({ restoredFromSnapshot: true, snapshotSavedAt: '2026-08-25T17:08:00.000Z' });
                // buildStartedAt is registered before the worker init, builtAt once it returned.
                expect(typeof getFacadeOrigin('origin-restored')?.buildStartedAt).toBe('string');
                expect(typeof getFacadeOrigin('origin-restored')?.builtAt).toBe('string');
                expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/sync state RESTORED from snapshot saved 2026-08-25T17:08/));
                expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/built in \d+s \(snapshot deserialised\)/));

                mockLoadSyncState.mockResolvedValue(null);
                await getOrBuildWalletFacade('origin-cold', baseArgs);
                expect(getFacadeOrigin('origin-cold')).toMatchObject({ restoredFromSnapshot: false, snapshotSavedAt: null });
                expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/COLD START/));

                await evictWalletFacade('origin-cold');
                expect(getFacadeOrigin('origin-cold')).toBeNull();
                expect(getFacadeOrigin('never-built')).toBeNull();

                // A failed worker init leaves no origin behind.
                mockWalletInit.mockRejectedValueOnce(new Error('worker init boom'));
                await expect(getOrBuildWalletFacade('origin-failed', baseArgs)).rejects.toThrow(/boom/);
                expect(getFacadeOrigin('origin-failed')).toBeNull();
            } finally {
                logSpy.mockRestore();
            }
        });

        it('skips persistence wiring when no syncStatePassphrase is provided', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            const { syncStatePassphrase: _drop, ...argsWithoutPass } = baseArgs;
            try {
                await getOrBuildWalletFacade('no-pass-key', argsWithoutPass as WalletFacadeBuildArgs);

                expect(mockLoadSyncState).not.toHaveBeenCalled();
                expect(mockWalletInit).toHaveBeenCalledWith(expect.objectContaining({
                    restoreBlobs: undefined
                }));
                // No persistence material, but the facade IS warm: residency
                // and persistence are separate registries with separate
                // lifetimes.
                expect(__getPersistenceSizeForTests()).toBe(0);
                expect(__getCacheSizeForTests()).toBe(1);
            } finally {
                logSpy.mockRestore();
            }
        });

    });

    describe('evictWalletFacade', () => {
        it('forwards eviction to the worker and clears the registry entry', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            try {
                await getOrBuildWalletFacade('evict-me', baseArgs);
                expect(__getCacheSizeForTests()).toBe(1);

                await evictWalletFacade('evict-me');

                expect(mockWalletEvict).toHaveBeenCalledWith('evict-me');
                expect(__getCacheSizeForTests()).toBe(0);
                // The memoized storage key goes with the facade, so key
                // material of disconnected wallets doesn't linger.
                expect(mockEvictEncryptionKey).toHaveBeenCalledWith('evict-me');
            } finally {
                logSpy.mockRestore();
            }
        });

        it('swallows errors from the worker and logs a warning', async () => {
            mockWalletEvict.mockRejectedValueOnce(new Error('worker gone'));
            const warnSpy = vi.spyOn(cds.log('nightgate:facade'), 'warn').mockImplementation(() => {});
            try {
                await expect(evictWalletFacade('any-key')).resolves.toBeUndefined();
                expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('evict failed'), expect.stringContaining('worker gone'));
                // Key eviction still runs when the worker RPC fails.
                expect(mockEvictEncryptionKey).toHaveBeenCalledWith('any-key');
            } finally {
                warnSpy.mockRestore();
            }
        });

        it('a failed key eviction is logged, not thrown', async () => {
            mockEvictEncryptionKey.mockRejectedValueOnce(new Error('zeroize boom'));
            const warnSpy = vi.spyOn(cds.log('nightgate:facade'), 'warn').mockImplementation(() => {});
            try {
                await expect(evictWalletFacade('any-key')).resolves.toBeUndefined();
                expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('key evict failed'), expect.stringContaining('zeroize boom'));
            } finally {
                warnSpy.mockRestore();
            }
        });
    });

    describe('wireWorkerStateSaveSink', () => {
        it('saves blobs via the sync-state store when a state-save event arrives', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            try {
                await getOrBuildWalletFacade('save-key', baseArgs);

                wireWorkerStateSaveSink();
                expect(mockSetStateSaveSink).toHaveBeenCalledTimes(1);
                const sink = mockSetStateSaveSink.mock.calls[0][0];

                await sink({
                    sessionId: 'save-key',
                    sdkVersion: 'sdk-test',
                    blobs: { shielded: 'sh', unshielded: 'un', dust: 'du' }
                });

                expect(mockSaveSyncState).toHaveBeenCalledWith(expect.objectContaining({
                    accountId: 'save-key',
                    passphrase: baseArgs.syncStatePassphrase,
                    sdkVersion: 'sdk-test',
                    states: { shielded: 'sh', unshielded: 'un', dust: 'du' }
                }));
            } finally {
                logSpy.mockRestore();
            }
        });

        it('rejects (no ack) when the session was evicted before the event arrived', async () => {
            wireWorkerStateSaveSink();
            const sink = mockSetStateSaveSink.mock.calls[0][0];

            // A dropped save THROWS so the worker-client does not ack
            // it and the worker re-pushes the blobs on a later tick.
            await expect(sink({
                sessionId: 'unknown-session',
                sdkVersion: 'sdk-test',
                blobs: {}
            })).rejects.toThrow('session not registered');

            expect(mockSaveSyncState).not.toHaveBeenCalled();
        });

        it('logs a warning when saveSyncState throws', async () => {
            const logSpy = vi.spyOn(cds.log('nightgate:facade'), 'info').mockImplementation(() => {});
            const warnSpy = vi.spyOn(cds.log('nightgate:facade'), 'warn').mockImplementation(() => {});
            mockSaveSyncState.mockRejectedValueOnce(new Error('db down'));
            try {
                await getOrBuildWalletFacade('warn-key', baseArgs);
                wireWorkerStateSaveSink();
                const sink = mockSetStateSaveSink.mock.calls[0][0];

                // The failure is logged AND rethrown so the
                // worker-client does not ack the save.
                await expect(sink({
                    sessionId: 'warn-key',
                    sdkVersion: 'sdk-test',
                    blobs: { shielded: 'sh' }
                })).rejects.toThrow('db down');

                expect(warnSpy).toHaveBeenCalledWith(
                    expect.stringContaining('save failed'),
                    expect.stringContaining('db down')
                );
            } finally {
                warnSpy.mockRestore();
                logSpy.mockRestore();
            }
        });
    });
});
