/** srv/submission/wallet-material-factory.ts: the account id of a viewing key, the session lookup errors,
 *  the encryption boundary, the refusal of a session without a signing key, and the wallet the worker builds. */

import assert from 'node:assert/strict';
import crypto from 'crypto';
import { openDekByViewingKey, privateStatePasswordFromDek, clearAllAccountDeks } from '../../srv/submission/account-keys';
import { accountDekBinding, walletSessionSeedBinding, walletSessionViewingKeyBinding } from '../../srv/utils/envelope-bindings';

const getOrBuildWalletFacadeMock = vi.hoisted(() => vi.fn(async () => ({ facade: {} })));
vi.mock('../../srv/submission/wallet-facade-builder', () => ({
    getOrBuildWalletFacade: getOrBuildWalletFacadeMock
}));

import {
    buildWalletMaterialForSession,
    deriveAccountId,
    deriveStoragePassword,
    derivedForSession,
    attesterIdForSession,
    forgetSessionDerivations,
    __resetSessionDerivationsForTests,
    SessionNotFoundError
} from '../../srv/submission/wallet-material-factory';
import { deriveRoleSeeds } from '../../srv/utils/wallet-hd';
import { deriveAttesterId } from '../../srv/utils/wallet-info';
import type { WalletSession } from '#cds-models/midnight';
import { fakeDb, type FakeDb } from '../fixtures/fake-db';
import { encrypt, KeyRing, decrypt } from '../../srv/utils/crypto';
import { HEX64_RE } from '../../srv/utils/hex-patterns';

// ---- Fake DB --------------------------------------------------------------

/** A database with one wallet session row, or none, and no account key yet. */
function makeDbWithSession(row: Partial<WalletSession> | null): FakeDb {
    return fakeDb({ 'midnight.WalletSessions': row ? [row] : [] });
}

const TEST_KEY = crypto.createHash('sha256').update('test-encryption-key').digest();
const VALID_SEED = 'a'.repeat(128); // 64-byte BIP39 seed
const FACADE_CONFIG = {
    networkId: 'preview' as const,
    indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i',
    proofServerUrl: 'http://p', relayUrl: 'ws://r'
};

/** A session connected for signing: viewing key and seed, both sealed under TEST_KEY. */
function buildEncryptedSession(viewingKey: string, overrides: Partial<WalletSession> = {}): Partial<WalletSession> {
    return {
        sessionId: 'sess-1',
        isActive: true,
        encryptedViewingKey: encrypt(viewingKey, TEST_KEY, walletSessionViewingKeyBinding('sess-1')),
        encryptedSeedKey: encrypt(VALID_SEED, TEST_KEY, walletSessionSeedBinding('sess-1')),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ...overrides
    };
}

/** The options a job passes, for the session row `sess-1` of `db`. */
const optsFor = (db: FakeDb, extra: { sessionId?: string; expectedUserId?: string } = {}) =>
    ({ sessionId: 'sess-1', db, encryptionKey: TEST_KEY, facadeConfig: FACADE_CONFIG, ...extra });

// ---- Determinism ----------------------------------------------------------

describe('deriveAccountId / deriveStoragePassword', () => {
    test('different viewing keys → different accountIds', () => {
        expect(deriveAccountId('vk-A')).not.toBe(deriveAccountId('vk-B'));
    });

    test('accountId is 64-char hex', () => {
        const a = deriveAccountId('any-input');
        expect(a).toMatch(HEX64_RE);
    });

    test('storage password is 64-char hex', () => {
        const p = deriveStoragePassword('any-input');
        expect(p).toMatch(HEX64_RE);
    });

    test('accountId and storage password use distinct domain separation', () => {
        const vk = 'vk-X';
        expect(deriveAccountId(vk)).not.toBe(deriveStoragePassword(vk));
    });

    test('a viewing key gives the account id and storage password it always gave', () => {
        // Stored rows are found under these values. A change here moves every account.
        const vk = 'mn_shield-vk_reconnect-test';
        expect(deriveAccountId(vk)).toBe('315382a9839b5c25a06d3b50621699a150b56394665a8e85eaef1e922b33d14c');
        expect(deriveStoragePassword(vk)).toBe('827a6ec40f828f9bfdf10fd3bb7eab08bd83dfc1e24e742669de611321b5c0a3');
    });
});

// ---- buildWalletMaterialForSession ----------------------------------------

describe('buildWalletMaterialForSession', () => {
    beforeEach(() => { clearAllAccountDeks(); getOrBuildWalletFacadeMock.mockClear(); });

    test('returns the account id of the viewing key and the password of the account key', async () => {
        const viewingKey = 'mn_shield-vk_alice';
        const db = makeDbWithSession(buildEncryptedSession(viewingKey));

        const material = await buildWalletMaterialForSession(optsFor(db));

        expect(material.accountId).toBe(deriveAccountId(viewingKey));
        const pw = await material.privateStoragePasswordProvider();
        // Derived from the account DEK the factory created on first use, sealed under the ring (TEST_KEY as key 1) and the viewing key.
        const ring = KeyRing.fromKek(TEST_KEY);
        const [entry] = db.tables['midnight.AccountKeys'] ?? [];
        assert(entry, 'the factory stored an account key');
        const { accountId, wrappedDek, wrappedDekByViewingKey } = entry;
        assert(typeof accountId === 'string' && typeof wrappedDek === 'string' && typeof wrappedDekByViewingKey === 'string');
        expect(accountId).toBe(material.accountId);
        // Both seals are ring envelopes bound to the account; the viewing-key seal needs the ring too.
        expect(wrappedDekByViewingKey).toMatch(/^v3:/);
        const dek = Buffer.from(decrypt(wrappedDek, ring, accountDekBinding(accountId)), 'hex');
        expect(dek).toHaveLength(32);
        expect(openDekByViewingKey(wrappedDekByViewingKey, deriveStoragePassword(viewingKey), ring, accountId).equals(dek)).toBe(true);
        expect(pw).toBe(privateStatePasswordFromDek(dek, material.accountId));
        expect(pw).not.toBe(deriveStoragePassword(viewingKey));
        expect(pw.length).toBeGreaterThanOrEqual(16);
    });

    test('builds no wallet until ensureFacade, which hands the worker the seed, the sync passphrase and the account index', async () => {
        const viewingKey = 'mn_shield-vk_ensure';
        const seedHex = 'ab'.repeat(64);
        const db = makeDbWithSession(buildEncryptedSession(viewingKey, {
            encryptedSeedKey: encrypt(seedHex, TEST_KEY, walletSessionSeedBinding('sess-1')),
            accountIndex: 2
        }));
        const material = await buildWalletMaterialForSession(optsFor(db));
        expect(getOrBuildWalletFacadeMock).not.toHaveBeenCalled();

        await material.ensureFacade();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledWith(deriveAccountId(viewingKey), {
            ...FACADE_CONFIG, seedHex, syncStatePassphrase: deriveStoragePassword(viewingKey), accountIndex: 2
        });
    });

    test('a session row without accountIndex builds account 0', async () => {
        const material = await buildWalletMaterialForSession(optsFor(makeDbWithSession(buildEncryptedSession('vk-legacy'))));
        await material.ensureFacade();
        expect(getOrBuildWalletFacadeMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ accountIndex: 0 }));
    });

    test('refuses a session connected by its viewing key only, before it creates an account key', async () => {
        const db = makeDbWithSession(buildEncryptedSession('vk-view-only', { encryptedSeedKey: null }));
        await expect(buildWalletMaterialForSession(optsFor(db))).rejects.toMatchObject({
            code: 'PRECONDITION_FAILED', status: 412, message: 'Session has no signing key. Call connectWalletForSigning first.'
        });
        expect(db.tables['midnight.AccountKeys'] ?? []).toHaveLength(0);
    });

    test('refuses a stored seed that is not 64 bytes of hex', async () => {
        const db = makeDbWithSession(buildEncryptedSession('vk-short-seed', {
            encryptedSeedKey: encrypt('ab'.repeat(32), TEST_KEY, walletSessionSeedBinding('sess-1'))
        }));
        await expect(buildWalletMaterialForSession(optsFor(db))).rejects.toThrow(/seedHex must be 128 hex chars/);
    });

    test('throws SessionNotFoundError when session is missing', async () => {
        await expect(buildWalletMaterialForSession(optsFor(makeDbWithSession(null), { sessionId: 'missing' })))
            .rejects.toBeInstanceOf(SessionNotFoundError);
    });

    test('scopes the session load to expectedUserId', async () => {
        // An empty table: a foreign or absent session reads as SessionNotFoundError.
        const db = fakeDb();
        await expect(buildWalletMaterialForSession(optsFor(db, { sessionId: 's1', expectedUserId: 'owner-1' })))
            .rejects.toBeInstanceOf(SessionNotFoundError);
        const serialized = JSON.stringify(db.run.mock.calls[0][0]);
        expect(serialized).toContain('userId');
        expect(serialized).toContain('owner-1');
    });

    test('omits the userId filter when expectedUserId is not provided', async () => {
        const db = fakeDb();
        await expect(buildWalletMaterialForSession(optsFor(db, { sessionId: 's1' })))
            .rejects.toBeInstanceOf(SessionNotFoundError);
        expect(JSON.stringify(db.run.mock.calls[0][0])).not.toContain('userId');
    });

    test('throws SessionNotFoundError when expiresAt is in the past', async () => {
        const db = makeDbWithSession(buildEncryptedSession('vk', { expiresAt: new Date(Date.now() - 60_000).toISOString() }));
        await expect(buildWalletMaterialForSession(optsFor(db))).rejects.toBeInstanceOf(SessionNotFoundError);
    });

    test('throws SessionNotFoundError when encryptedViewingKey is absent (logged-out session)', async () => {
        const db = makeDbWithSession(buildEncryptedSession('vk', { encryptedViewingKey: null }));
        await expect(buildWalletMaterialForSession(optsFor(db))).rejects.toBeInstanceOf(SessionNotFoundError);
    });

    test('treats a viewing key sealed under another key as SessionNotFoundError (avoid oracle)', async () => {
        const otherKey = crypto.createHash('sha256').update('other-key').digest();
        const db = makeDbWithSession(buildEncryptedSession('vk', {
            encryptedViewingKey: encrypt('vk-victim', otherKey, walletSessionViewingKeyBinding('sess-1'))
        }));
        await expect(buildWalletMaterialForSession(optsFor(db))).rejects.toBeInstanceOf(SessionNotFoundError);
    });

    test('treats a seed sealed under another key as SessionNotFoundError', async () => {
        const otherKey = crypto.createHash('sha256').update('other').digest();
        const db = makeDbWithSession(buildEncryptedSession('vk', {
            encryptedSeedKey: encrypt(VALID_SEED, otherKey, walletSessionSeedBinding('sess-1'))
        }));
        await expect(buildWalletMaterialForSession(optsFor(db))).rejects.toBeInstanceOf(SessionNotFoundError);
    });
});

// ---- Values derived from the seed -----------------------------------------

describe('derivedForSession', () => {
    beforeEach(() => { __resetSessionDerivationsForTests(); });

    /** A session of 'owner-1' that holds VALID_SEED, and a derive that counts its runs. */
    function setup() {
        const row = { ...buildEncryptedSession('vk-derive'), userId: 'owner-1' };
        const db = makeDbWithSession(row);
        const derive = vi.fn(async (roleSeeds: { zswap: Uint8Array }) => Buffer.from(roleSeeds.zswap).toString('hex'));
        const opts = { sessionId: 'sess-1', db, encryptionKey: TEST_KEY, expectedUserId: 'owner-1' };
        return { row, derive, opts };
    }

    test('derives once per session and name, from the role seeds of the stored seed', async () => {
        const { derive, opts } = setup();
        const value = await derivedForSession(opts, 'a', derive);
        const roleSeeds = await deriveRoleSeeds(Buffer.from(VALID_SEED, 'hex'), 0);
        expect(value).toBe(Buffer.from(roleSeeds.zswap).toString('hex'));
        expect(await derivedForSession(opts, 'a', derive)).toBe(value);
        expect(derive).toHaveBeenCalledTimes(1);
        await derivedForSession(opts, 'b', derive);
        expect(derive).toHaveBeenCalledTimes(2);
    });

    test('a kept value is never handed to another user, nor after the session expired or closed', async () => {
        const { row, derive, opts } = setup();
        await derivedForSession(opts, 'a', derive);
        await expect(derivedForSession({ ...opts, expectedUserId: 'intruder' }, 'a', derive)).rejects.toBeInstanceOf(SessionNotFoundError);
        row.expiresAt = new Date(Date.now() - 1000).toISOString();
        await expect(derivedForSession(opts, 'a', derive)).rejects.toBeInstanceOf(SessionNotFoundError);
        Object.assign(row, { expiresAt: new Date(Date.now() + 60_000).toISOString(), isActive: false });
        await expect(derivedForSession(opts, 'a', derive)).rejects.toBeInstanceOf(SessionNotFoundError);
        expect(derive).toHaveBeenCalledTimes(1);
    });

    test('a forgotten session derives again', async () => {
        const { derive, opts } = setup();
        await derivedForSession(opts, 'a', derive);
        forgetSessionDerivations(['sess-1']);
        await derivedForSession(opts, 'a', derive);
        expect(derive).toHaveBeenCalledTimes(2);
    });

    test('attesterIdForSession is the attester id of the zswap role seed', async () => {
        const { opts } = setup();
        const roleSeeds = await deriveRoleSeeds(Buffer.from(VALID_SEED, 'hex'), 0);
        expect(await attesterIdForSession(opts)).toBe(await deriveAttesterId(roleSeeds.zswap));
    });
});
