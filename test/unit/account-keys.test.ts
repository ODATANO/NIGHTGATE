/** srv/submission/account-keys.ts over real rows: the cache of opened account keys. */
import { describe, test, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import cds from '@sap/cds';
import { KeyRing, inspectCiphertext } from '../../srv/utils/crypto';
import type { DbRunner } from '../../srv/utils/db-types';
import { deriveAccountId, deriveStoragePassword } from '../../srv/submission/wallet-material-factory';
import { resolveAccountDek, clearAllAccountDeks, evictAccountDek, residentAccountDekCount, inflightAccountDekCount } from '../../srv/submission/account-keys';
import { AccountKeys } from '#cds-models/midnight';

cds.test(__dirname + '/../..');

const ring = new KeyRing({ activeId: 'k2', keys: [{ id: 'k2', secret: 'new-secret-of-thirty-two-chars!!' }] });
const OLD_KEY = { id: 'k1', secret: 'old-secret-of-thirty-two-chars!!' };

describe('the cache of opened account keys', () => {
    let db: DbRunner;

    beforeAll(async () => { db = await cds.connect.to('db'); });
    beforeEach(async () => {
        clearAllAccountDeks();
        await db.run(cds.ql.DELETE.from(AccountKeys));
    });
    afterEach(() => clearAllAccountDeks());

    test('an eviction during an in-flight resolution wins: the completed resolution does not repopulate the cache', async () => {
        const vk = 'ee'.repeat(32);
        const accountId = deriveAccountId(vk);
        const created = await resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk) });
        expect(created).not.toBeNull();
        expect(residentAccountDekCount()).toBe(1);
        evictAccountDek(accountId);
        expect(residentAccountDekCount()).toBe(0);
        const pending = resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk), create: false });
        evictAccountDek(accountId);
        const dek = await pending;
        expect(dek).not.toBeNull();
        expect(residentAccountDekCount()).toBe(0);
        await resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk), create: false });
        expect(residentAccountDekCount()).toBe(1);
        for (let i = 0; i < 1000; i++) evictAccountDek(`never-seen-${i}`);
        expect(inflightAccountDekCount()).toBe(0);
        clearAllAccountDeks();
        expect(residentAccountDekCount()).toBe(0);
    });

    test('concurrent resolutions of one account each get their own buffer: zeroing one leaves the others intact', async () => {
        const vk = 'ef'.repeat(32);
        const accountId = deriveAccountId(vk);
        await resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk) });
        clearAllAccountDeks();
        const [a, b, c] = await Promise.all([1, 2, 3].map(() =>
            resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk), create: false })));
        const key = Buffer.from(a!);
        a!.fill(0);
        expect(b!.equals(key)).toBe(true);
        expect(c!.equals(key)).toBe(true);
        expect(b).not.toBe(c);
    });
});

describe('a lookup that runs while another one for the account is in flight', () => {
    let db: DbRunner;

    beforeAll(async () => { db = await cds.connect.to('db'); });
    beforeEach(async () => {
        clearAllAccountDeks();
        await db.run(cds.ql.DELETE.from(AccountKeys));
    });
    afterEach(() => clearAllAccountDeks());

    /** An account with a stored key, and nothing cached. */
    async function storedAccount(vk: string) {
        const accountId = deriveAccountId(vk);
        await resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk) });
        clearAllAccountDeks();
        return accountId;
    }

    test('a caller that may create gets a key while a lookup that may not is running', async () => {
        const vk = 'f1'.repeat(32);
        const accountId = deriveAccountId(vk);
        const [none, created] = await Promise.all([
            resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk), create: false }),
            resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword(vk) })
        ]);
        expect(none).toBeNull();
        expect(created).toHaveLength(32);
    });

    test('a wrong viewing key is refused while a lookup without one is running, and after it', async () => {
        const accountId = await storedAccount('f2'.repeat(32));
        const wrong = deriveStoragePassword('f3'.repeat(32));
        const [opened, refused] = await Promise.allSettled([
            resolveAccountDek({ db, ring, accountId, create: false }),
            resolveAccountDek({ db, ring, accountId, storagePassword: wrong, create: false })
        ]);
        expect(opened.status).toBe('fulfilled');
        expect(refused).toMatchObject({ status: 'rejected', reason: { code: 'ACCOUNT_KEY_UNAVAILABLE' } });
        await expect(resolveAccountDek({ db, ring, accountId, storagePassword: wrong, create: false })).rejects.toMatchObject({ code: 'ACCOUNT_KEY_UNAVAILABLE' });
    });

    test('a caller without a viewing key gets the key while a lookup with a wrong one fails', async () => {
        const accountId = await storedAccount('f4'.repeat(32));
        const [refused, opened] = await Promise.allSettled([
            resolveAccountDek({ db, ring, accountId, storagePassword: deriveStoragePassword('f5'.repeat(32)), create: false }),
            resolveAccountDek({ db, ring, accountId, create: false })
        ]);
        expect(refused.status).toBe('rejected');
        expect(opened).toMatchObject({ status: 'fulfilled', value: expect.any(Buffer) });
    });

    test('a read-only lookup that leaves a stored copy under an older key does not cache it as current', async () => {
        const vk = 'f6'.repeat(32);
        const accountId = deriveAccountId(vk);
        const before = new KeyRing({ activeId: 'k1', keys: [OLD_KEY] });
        const after = new KeyRing({ activeId: 'k2', keys: [{ id: 'k2', secret: 'new-secret-of-thirty-two-chars!!' }, OLD_KEY] });
        const dek = await resolveAccountDek({ db, ring: before, accountId, storagePassword: deriveStoragePassword(vk) });
        clearAllAccountDeks();
        const storedKeyId = async () => inspectCiphertext((await db.run(cds.ql.SELECT.one.from(AccountKeys).where({ accountId })))!.wrappedDek!).keyId;

        expect(await resolveAccountDek({ db, ring: after, accountId, storagePassword: deriveStoragePassword(vk), create: false, readOnly: true })).toEqual(dek);
        expect(residentAccountDekCount()).toBe(0);
        expect(await storedKeyId()).toBe('k1');
        expect(await resolveAccountDek({ db, ring: after, accountId, storagePassword: deriveStoragePassword(vk), create: false })).toEqual(dek);
        expect(await storedKeyId()).toBe('k2');
        expect(residentAccountDekCount()).toBe(1);
    });
});
