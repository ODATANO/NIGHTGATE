/** srv/submission/wallet-sync-state-store.ts against an in-memory `cds` mock. */

import { CURRENT_ENCRYPTION_VERSION } from '../../srv/utils/storage-encryption';

const store = new Map<string, any>();

// Two tables share the fake: WalletSyncStates rows in `store`, the account
// keys (account-keys.ts) in `keysStore`, both keyed by accountId.
const keysStore = vi.hoisted(() => new Map<string, any>());
const runMock = vi.hoisted(() => (vi.fn(async (q: any) => {
    if (!q || typeof q !== 'object') return undefined;
    const table = q.entity === AccountKeys ? keysStore : store;
    if (q.kind === 'selectOne') {
        return table.get(q.where.accountId) ?? null;
    }
    if (q.kind === 'insert') {
        const entry = Array.isArray(q.entry) ? q.entry[0] : q.entry;
        table.set(entry.accountId, { ...entry });
        return undefined;
    }
    if (q.kind === 'update') {
        const existing = table.get(q.where.accountId);
        if (existing) table.set(q.where.accountId, { ...existing, ...q.set });
        return undefined;
    }
    if (q.kind === 'delete') {
        table.delete(q.where.accountId);
        return undefined;
    }
    return undefined;
})));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog, taggedQl } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const { SELECT, INSERT, UPDATE, DELETE } = taggedQl();
    const cds: any = {
        log: mockedCdsLog(),
        ql: { SELECT, INSERT, UPDATE, DELETE },
        connect: { to: vi.fn(async () => ({ run: runMock })) },
        env: { requires: {} }
    };
    cds.default = cds;
    return cds;
});

import {
    saveSyncState,
    loadSyncState,
    evictEncryptionKey,
    clearAllEncryptionKeys,
    __resetDbHandleForTests,
    __resetEncryptionCacheForTests,
    __getEncryptionCacheSizeForTests,
    deriveStableSalt,
    type SaveSyncStateArgs
} from '../../srv/submission/wallet-sync-state-store';
import { extractEncryptedComponents, StorageEncryption, decryptWithPassword } from '../../srv/utils/storage-encryption';
import { getEncryptionKey, __resetKeyRingForTests, inspectCiphertext } from '../../srv/utils/crypto';
import { resolveAccountDek, syncStatePassphraseFromDek, clearAllAccountDeks } from '../../srv/submission/account-keys';
import nodeCrypto from 'node:crypto';
import { AccountKeys, WalletSyncStates } from '#cds-models/midnight';

const PASS = 'a-deterministic-passphrase-32-bytes-or-more-please';
const SDK  = 'wallet-sdk-facade@1.2.3';

beforeEach(() => {
    store.clear();
    keysStore.clear();
    runMock.mockClear();
    __resetDbHandleForTests();
    __resetEncryptionCacheForTests();
    clearAllAccountDeks();
});

/** The account's DEK-derived blob passphrase, as the store derives it. */
async function dekPassphraseOf(accountId: string, passphrase: string): Promise<string> {
    const dek = await resolveAccountDek({ db: { run: runMock }, ring: getEncryptionKey(), accountId, storagePassword: passphrase, create: false });
    if (!dek) throw new Error('no account key');
    return syncStatePassphraseFromDek(dek, accountId);
}

describe('saveSyncState / loadSyncState round-trip', () => {
    test('persists all three sub-state blobs and restores them byte-identical', async () => {
        await saveSyncState({
            accountId: 'acct-A',
            passphrase: PASS,
            sdkVersion: SDK,
            states: {
                shielded:   'shielded-state-string-1',
                unshielded: 'unshielded-state-string-2',
                dust:       'dust-state-string-3'
            }
        });
        const loaded = await loadSyncState({
            accountId: 'acct-A',
            passphrase: PASS,
            expectedSdkVersion: SDK
        });
        expect(loaded).not.toBeNull();
        expect(loaded!.shielded).toBe('shielded-state-string-1');
        expect(loaded!.unshielded).toBe('unshielded-state-string-2');
        expect(loaded!.dust).toBe('dust-state-string-3');
    });

    test('returns null when no row exists', async () => {
        const loaded = await loadSyncState({
            accountId: 'never-saved',
            passphrase: PASS,
            expectedSdkVersion: SDK
        });
        expect(loaded).toBeNull();
    });

    test('refuses a snapshot of an older and of a newer SDK', async () => {
        await saveSyncState({ accountId: 'acct-sdk', passphrase: PASS, sdkVersion: 'wallet-sdk-facade@5.0.1', states: { dust: 'du-5' } });
        expect(await loadSyncState({ accountId: 'acct-sdk', passphrase: PASS, expectedSdkVersion: 'wallet-sdk-facade@5.0.2' })).toBeNull();
        expect(await loadSyncState({ accountId: 'acct-sdk', passphrase: PASS, expectedSdkVersion: 'wallet-sdk-facade@5.0.0' })).toBeNull();
        expect(await loadSyncState({ accountId: 'acct-sdk', passphrase: PASS, expectedSdkVersion: 'wallet-sdk-facade@5.0.1' })).toMatchObject({ dust: 'du-5' });
    });

    test('a partial save drops the parts stored for another SDK, network or seed', async () => {
        const full = { shielded: 'sh-old', unshielded: 'un-old', dust: 'du-old' };
        type Labels = Pick<SaveSyncStateArgs, 'sdkVersion' | 'networkId' | 'seedFingerprint'>;
        const cases: Array<{ id: string; before: Labels; after: Labels }> = [
            { id: 'acct-relabel-sdk', before: { sdkVersion: 'wallet-sdk-facade@1.0.0' }, after: { sdkVersion: SDK } },
            { id: 'acct-relabel-net', before: { sdkVersion: SDK, networkId: 'preview' }, after: { sdkVersion: SDK, networkId: 'preprod' } },
            { id: 'acct-relabel-seed', before: { sdkVersion: SDK, seedFingerprint: 'fp-A' }, after: { sdkVersion: SDK, seedFingerprint: 'fp-B' } }
        ];
        for (const { id, before, after } of cases) {
            await saveSyncState({ accountId: id, passphrase: PASS, states: full, ...before });
            await saveSyncState({ accountId: id, passphrase: PASS, states: { shielded: 'sh-new' }, ...after });
            const loaded = await loadSyncState({
                accountId: id, passphrase: PASS, expectedSdkVersion: after.sdkVersion,
                expectedNetworkId: after.networkId, expectedSeedFingerprint: after.seedFingerprint
            });
            expect(loaded, id).toMatchObject({ shielded: 'sh-new' });
            expect(loaded!.unshielded ?? null, id).toBeNull();
            expect(loaded!.dust ?? null, id).toBeNull();
        }
    });

    test('a partial save keeps the parts of the same labels', async () => {
        const full = { shielded: 'sh-old', unshielded: 'un-old', dust: 'du-old' };
        await saveSyncState({ accountId: 'acct-keep-same', passphrase: PASS, sdkVersion: SDK, states: full, networkId: 'preview', seedFingerprint: 'fp-A' });
        await saveSyncState({ accountId: 'acct-keep-same', passphrase: PASS, sdkVersion: SDK, states: { dust: 'du-new' }, networkId: 'preview', seedFingerprint: 'fp-A' });
        expect(await loadSyncState({ accountId: 'acct-keep-same', passphrase: PASS, expectedSdkVersion: SDK }))
            .toMatchObject({ shielded: 'sh-old', unshielded: 'un-old', dust: 'du-new' });
    });

    test('a snapshot under an unknown SDK version is never restored, not even under the same label', async () => {
        const unknown = 'wallet-sdk-facade@unknown';
        await saveSyncState({ accountId: 'acct-unknown', passphrase: PASS, sdkVersion: unknown, states: { dust: 'du-u' } });
        expect(await loadSyncState({ accountId: 'acct-unknown', passphrase: PASS, expectedSdkVersion: unknown })).toBeNull();
        expect(await loadSyncState({ accountId: 'acct-unknown', passphrase: PASS, expectedSdkVersion: SDK })).toBeNull();
    });

    test('refuses restore when the stored networkId differs (cold start)', async () => {
        await saveSyncState({
            accountId: 'acct-net', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-1' }, networkId: 'preview'
        });
        expect(await loadSyncState({
            accountId: 'acct-net', passphrase: PASS, expectedSdkVersion: SDK,
            expectedNetworkId: 'preprod'
        })).toBeNull();
        expect(await loadSyncState({
            accountId: 'acct-net', passphrase: PASS, expectedSdkVersion: SDK,
            expectedNetworkId: 'preview'
        })).not.toBeNull();
    });

    test('refuses restore when the stored seedFingerprint differs', async () => {
        await saveSyncState({
            accountId: 'acct-seed', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-2' }, seedFingerprint: 'fp-wallet-A'
        });
        expect(await loadSyncState({
            accountId: 'acct-seed', passphrase: PASS, expectedSdkVersion: SDK,
            expectedSeedFingerprint: 'fp-wallet-B'
        })).toBeNull();
        expect(await loadSyncState({
            accountId: 'acct-seed', passphrase: PASS, expectedSdkVersion: SDK,
            expectedSeedFingerprint: 'fp-wallet-A'
        })).not.toBeNull();
    });

    test('legacy rows (no networkId/seedFingerprint) still restore with guards requested', async () => {
        await saveSyncState({
            accountId: 'acct-legacy', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-3' }
        });
        expect(await loadSyncState({
            accountId: 'acct-legacy', passphrase: PASS, expectedSdkVersion: SDK,
            expectedNetworkId: 'preview', expectedSeedFingerprint: 'fp-any'
        })).not.toBeNull();
    });

    test('returns null when passphrase is wrong (decrypt failure)', async () => {
        await saveSyncState({
            accountId: 'acct-C',
            passphrase: PASS,
            sdkVersion: SDK,
            states: { shielded: 'sh-42' }
        });
        const loaded = await loadSyncState({
            accountId: 'acct-C',
            passphrase: 'wrong-passphrase',
            expectedSdkVersion: SDK
        });
        expect(loaded).toBeNull();
    });

    test('omitted sub-state survives across saves (preserves prior blob)', async () => {
        await saveSyncState({
            accountId: 'acct-D',
            passphrase: PASS,
            sdkVersion: SDK,
            states: { shielded: 'sh-first', dust: 'du-9' }
        });
        await saveSyncState({
            accountId: 'acct-D',
            passphrase: PASS,
            sdkVersion: SDK,
            states: { shielded: 'sh-second' }
        });
        const loaded = await loadSyncState({
            accountId: 'acct-D',
            passphrase: PASS,
            expectedSdkVersion: SDK
        });
        expect(loaded).not.toBeNull();
        expect(loaded!.shielded).toBe('sh-second');
        expect(loaded!.dust).toBe('du-9');
        expect(loaded!.unshielded).toBeUndefined();
    });
});

describe('concurrent save serialization', () => {
    test('concurrent saves never interleave their read and write, and the last write stays', async () => {
        const plain = runMock.getMockImplementation()!;
        const steps: string[] = [];
        // Each snapshot query yields to the event loop, so saves that were not queued would interleave here.
        runMock.mockImplementation(async (q: any) => {
            if (q?.entity !== WalletSyncStates) return plain(q);
            steps.push(q.kind === 'selectOne' ? 'read' : 'write');
            await new Promise(resolve => setImmediate(resolve));
            return plain(q);
        });
        try {
            await Promise.all([0, 1, 2, 3, 4].map(i => saveSyncState({
                accountId: 'acct-conc', passphrase: PASS, sdkVersion: SDK, states: { shielded: `sh-${i}` }
            })));
        } finally {
            runMock.mockImplementation(plain);
        }
        expect(steps).toEqual(Array(5).fill(['read', 'write']).flat());

        const written = runMock.mock.calls.map(([q]) => q)
            .filter((q: any) => q?.entity === WalletSyncStates && q.kind !== 'selectOne');
        const lastBlob = (q: any) => (q.kind === 'insert' ? [q.entry].flat()[0] : q.set).shieldedStateBlob;
        const loaded = await loadSyncState({ accountId: 'acct-conc', passphrase: PASS, expectedSdkVersion: SDK });
        expect(store.get('acct-conc').shieldedStateBlob).toBe(lastBlob(written.at(-1)));
        expect(['sh-0', 'sh-1', 'sh-2', 'sh-3', 'sh-4']).toContain(loaded!.shielded);
    });
});

describe('encryption format', () => {
    test('persisted blob has the SDK encryption header (version byte first)', async () => {
        await saveSyncState({
            accountId: 'acct-F',
            passphrase: PASS,
            sdkVersion: SDK,
            states: { shielded: 'sh-encr' }
        });
        const row = store.get('acct-F');
        expect(row).toBeDefined();
        const raw = Buffer.from(row.shieldedStateBlob, 'base64');
        expect(raw[0]).toBe(CURRENT_ENCRYPTION_VERSION);
    });
});

describe('memoized key derivation', () => {
    const saltOf = (blobB64: string) =>
        extractEncryptedComponents(Buffer.from(blobB64, 'base64')).salt;

    test('repeated saves for the same account reuse the derived key (stable salt)', async () => {
        await saveSyncState({
            accountId: 'acct-memo', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-1' }
        });
        const salt1 = saltOf(store.get('acct-memo').dustStateBlob);
        await saveSyncState({
            accountId: 'acct-memo', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-2' }
        });
        const salt2 = saltOf(store.get('acct-memo').dustStateBlob);
        expect(salt1.equals(salt2)).toBe(true);
        // And the blob still loads through the salt-in-header path.
        const loaded = await loadSyncState({
            accountId: 'acct-memo', passphrase: PASS, expectedSdkVersion: SDK
        });
        expect(loaded!.dust).toBe('du-2');
    });

    test('different accounts derive different salts (and keys) from the same passphrase', async () => {
        await saveSyncState({
            accountId: 'acct-memo-A', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-A' }
        });
        await saveSyncState({
            accountId: 'acct-memo-B', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-B' }
        });
        const saltA = saltOf(store.get('acct-memo-A').dustStateBlob);
        const saltB = saltOf(store.get('acct-memo-B').dustStateBlob);
        expect(saltA.equals(saltB)).toBe(false);
    });
});

describe('key eviction', () => {
    test('evictEncryptionKey drops the memoized key; the next save re-derives and round-trips', async () => {
        await saveSyncState({
            accountId: 'acct-evict', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-before' }
        });
        expect(__getEncryptionCacheSizeForTests()).toBe(1);

        await evictEncryptionKey('acct-evict');
        expect(__getEncryptionCacheSizeForTests()).toBe(0);

        await saveSyncState({
            accountId: 'acct-evict', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-after' }
        });
        const loaded = await loadSyncState({
            accountId: 'acct-evict', passphrase: PASS, expectedSdkVersion: SDK
        });
        expect(loaded!.dust).toBe('du-after');
    });

    test('evictEncryptionKey waits for the in-flight save (no blob garbled mid-encrypt)', async () => {
        // Kick off the save and evict IMMEDIATELY: the save is still deriving
        // its key. Eviction must wait, or the zeroed key would encrypt the
        // blob into garbage that silently cold-starts the next restore.
        const inFlight = saveSyncState({
            accountId: 'acct-evict-race', passphrase: PASS, sdkVersion: SDK,
            states: { dust: 'du-racing' }
        });
        await evictEncryptionKey('acct-evict-race');
        await inFlight;

        const loaded = await loadSyncState({
            accountId: 'acct-evict-race', passphrase: PASS, expectedSdkVersion: SDK
        });
        expect(loaded).not.toBeNull();
        expect(loaded!.dust).toBe('du-racing');
    });

    test('evictEncryptionKey is a no-op for unknown accounts', async () => {
        await expect(evictEncryptionKey('never-connected')).resolves.toBeUndefined();
    });

    test('clearAllEncryptionKeys empties the cache across accounts', async () => {
        await saveSyncState({
            accountId: 'acct-all-1', passphrase: PASS, sdkVersion: SDK, states: { dust: 'd1' }
        });
        await saveSyncState({
            accountId: 'acct-all-2', passphrase: PASS, sdkVersion: SDK, states: { dust: 'd2' }
        });
        expect(__getEncryptionCacheSizeForTests()).toBe(2);

        await clearAllEncryptionKeys();
        expect(__getEncryptionCacheSizeForTests()).toBe(0);
    });
});

describe('validation', () => {
    test('saveSyncState throws on missing accountId', async () => {
        await expect(saveSyncState({
            accountId: '',
            passphrase: PASS,
            sdkVersion: SDK,
            states: {}
        })).rejects.toThrow(/accountId/);
    });
    test('saveSyncState throws on missing passphrase', async () => {
        await expect(saveSyncState({
            accountId: 'x',
            passphrase: '',
            sdkVersion: SDK,
            states: {}
        })).rejects.toThrow(/passphrase/);
    });
    test('loadSyncState throws on missing expectedSdkVersion', async () => {
        await expect(loadSyncState({
            accountId: 'x',
            passphrase: PASS,
            expectedSdkVersion: ''
        })).rejects.toThrow(/expectedSdkVersion/);
    });
});

describe('account-key binding of the blob passphrase', () => {
    const RING_ENV = ['ENCRYPTION_KEY', 'ENCRYPTION_KEYS', 'ENCRYPTION_KEY_ACTIVE'] as const;
    let saved: Record<string, string | undefined> = {};
    beforeEach(() => {
        saved = Object.fromEntries(RING_ENV.map(k => [k, process.env[k]]));
        for (const k of RING_ENV) vi.stubEnv(k, undefined);
        __resetKeyRingForTests();
    });
    afterEach(() => {
        for (const k of RING_ENV) { if (saved[k] === undefined) vi.stubEnv(k, undefined); else vi.stubEnv(k, saved[k]); }
        __resetKeyRingForTests();
    });
    const saltOf = (blobB64: string) => extractEncryptedComponents(Buffer.from(blobB64, 'base64')).salt;

    test('a blob is written under the account key, sealed under the ring AND the viewing key; the passphrase alone does not open it', async () => {
        await saveSyncState({ accountId: 'acct-ring', passphrase: PASS, sdkVersion: SDK, states: { dust: 'du-ring' } });
        const row = store.get('acct-ring');
        const key = keysStore.get('acct-ring');
        expect(row.keyScheme).toBe('dek1');
        expect(inspectCiphertext(key.wrappedDek)).toEqual({ keyId: getEncryptionKey().activeId });
        // The viewing-key seal is wrapped in the ring envelope, not stored bare.
        expect(inspectCiphertext(key.wrappedDekByViewingKey)).toEqual({ keyId: getEncryptionKey().activeId });
        const dekPass = await dekPassphraseOf('acct-ring', PASS);
        expect(saltOf(row.dustStateBlob).equals(deriveStableSalt('acct-ring', dekPass))).toBe(true);
        expect(() => decryptWithPassword(row.dustStateBlob, PASS)).toThrow();
        expect(decryptWithPassword(row.dustStateBlob, dekPass)).toBe('du-ring');
    });

    test('a blob from before the account key does not load: the wallet syncs again', async () => {
        const old = new StorageEncryption(PASS, nodeCrypto.createHash('sha256').update(`${PASS}|acct-old|nightgate-wallet-sync-salt-v1`).digest());
        store.set('acct-old', { accountId: 'acct-old', sdkVersion: SDK, keyScheme: null, shieldedStateBlob: old.encrypt('sh-old'), unshieldedStateBlob: null, dustStateBlob: null });
        expect(await loadSyncState({ accountId: 'acct-old', passphrase: PASS, expectedSdkVersion: SDK })).toBeNull();
    });

    test('a save that carries blobs already under the account key keeps their bytes and derives no key on the event loop', async () => {
        await saveSyncState({ accountId: 'acct-carry', passphrase: PASS, sdkVersion: SDK, states: { shielded: 'sh-1', unshielded: 'un-1', dust: 'du-1' } });
        const before = store.get('acct-carry');
        const syncDerivations = vi.spyOn(nodeCrypto, 'pbkdf2Sync');
        await saveSyncState({ accountId: 'acct-carry', passphrase: PASS, sdkVersion: SDK, states: { dust: 'du-2' } });
        syncDerivations.mockRestore();
        const after = store.get('acct-carry');
        expect(syncDerivations).not.toHaveBeenCalled();
        expect(after.shieldedStateBlob).toBe(before.shieldedStateBlob);
        expect(after.unshieldedStateBlob).toBe(before.unshieldedStateBlob);
        expect(after.dustStateBlob).not.toBe(before.dustStateBlob);
        const again = await loadSyncState({ accountId: 'acct-carry', passphrase: PASS, expectedSdkVersion: SDK });
        expect(again).toMatchObject({ shielded: 'sh-1', unshielded: 'un-1', dust: 'du-2' });
    });

    test('a partial save writes only the blobs it changes: a kept one is not written back, one under another key is dropped', async () => {
        const id = 'acct-partial';
        await saveSyncState({ accountId: id, passphrase: PASS, sdkVersion: SDK, states: { shielded: 'sh-1', unshielded: 'un-1', dust: 'du-1' } });
        const elsewhere = new StorageEncryption('a-passphrase-of-another-account-key', nodeCrypto.randomBytes(32));
        store.set(id, { ...store.get(id), unshieldedStateBlob: elsewhere.encrypt('un-elsewhere') });
        runMock.mockClear();

        await saveSyncState({ accountId: id, passphrase: PASS, sdkVersion: SDK, states: { dust: 'du-2' } });
        const update = runMock.mock.calls.map(([q]) => q).find(q => q?.kind === 'update' && 'sdkVersion' in q.set);
        expect(Object.keys(update.set)).not.toContain('shieldedStateBlob');
        expect(update.set.unshieldedStateBlob).toBeNull();
        expect(update.set.dustStateBlob).toEqual(expect.any(String));
        const loaded = await loadSyncState({ accountId: id, passphrase: PASS, expectedSdkVersion: SDK });
        expect(loaded).toMatchObject({ shielded: 'sh-1', dust: 'du-2' });
        expect(loaded!.unshielded).toBeUndefined();
    });

    test('a rotation with the old key still in the ring re-seals the account key under the active key; a key that left without a rewrap is a cold start', async () => {
        vi.stubEnv('ENCRYPTION_KEYS', 'k1=' + 'a'.repeat(32));
        vi.stubEnv('ENCRYPTION_KEY_ACTIVE', 'k1');
        __resetKeyRingForTests();
        await saveSyncState({ accountId: 'acct-dek', passphrase: PASS, sdkVersion: SDK, states: { dust: 'du-dek' } });
        expect(inspectCiphertext(keysStore.get('acct-dek').wrappedDek).keyId).toBe('k1');
        expect(inspectCiphertext(keysStore.get('acct-dek').wrappedDekByViewingKey).keyId).toBe('k1');

        // Both keys in the ring, k2 active: the load re-seals both seals under k2.
        vi.stubEnv('ENCRYPTION_KEYS', 'k1=' + 'a'.repeat(32) + ',k2=' + 'b'.repeat(32));
        vi.stubEnv('ENCRYPTION_KEY_ACTIVE', 'k2');
        __resetKeyRingForTests();
        __resetEncryptionCacheForTests();
        clearAllAccountDeks();
        const loaded = await loadSyncState({ accountId: 'acct-dek', passphrase: PASS, expectedSdkVersion: SDK });
        expect(loaded!.dust).toBe('du-dek');
        expect(inspectCiphertext(keysStore.get('acct-dek').wrappedDek).keyId).toBe('k2');
        expect(inspectCiphertext(keysStore.get('acct-dek').wrappedDekByViewingKey).keyId).toBe('k2');
        expect(keysStore.get('acct-dek').rotatedAt).toBeTruthy();

        // k2 leaves without a rewrap: the viewing-key seal is wrapped in the ring too, so the passphrase alone
        // opens nothing, a cold start, never a crash.
        vi.stubEnv('ENCRYPTION_KEYS', 'k3=' + 'c'.repeat(32));
        vi.stubEnv('ENCRYPTION_KEY_ACTIVE', 'k3');
        __resetKeyRingForTests();
        __resetEncryptionCacheForTests();
        clearAllAccountDeks();
        await expect(loadSyncState({ accountId: 'acct-dek', passphrase: PASS, expectedSdkVersion: SDK })).resolves.toBeNull();
    });
});

describe('the salt of a stored snapshot', () => {
    it('stays the one snapshots were written with, so they stay readable', () => {
        expect(deriveStableSalt('acct', 'pw').toString('hex')).toBe('05be5a43455b883c8cac5694cc5300be8484366a8d6f9a2a2e90e660cac38a06');
    });
});
