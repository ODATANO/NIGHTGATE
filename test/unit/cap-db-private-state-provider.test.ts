/** srv/midnight/CapDbPrivateStateProvider on a fake database that runs the provider's queries on
 *  PrivateStates and ContractSigningKeys in memory. */

import crypto from 'node:crypto';
import { StorageEncryption } from '../../srv/utils/storage-encryption';
import { CapDbPrivateStateProvider, privateStateStableSalt } from '../../srv/midnight/CapDbPrivateStateProvider';
import { fakeDb } from '../fixtures/fake-db';

const makeFakeDb = () => fakeDb({ 'midnight.PrivateStates': [], 'midnight.ContractSigningKeys': [] });

const PASSWORD = 'a-test-passphrase-of-sufficient-length';
const ACCOUNT  = 'addr_test1q...accountA';
const ACCOUNT_B = 'addr_test1q...accountB';
const CONTRACT = 'aa'.repeat(32);
const CONTRACT_B = 'bb'.repeat(32);
const sk = (n: number) => ({ tag: 'schnorr' as const, value: n.toString(16).padStart(64, '0') });

function newProvider(accountId = ACCOUNT, db = makeFakeDb()) {
    const provider = new CapDbPrivateStateProvider({
        accountId,
        privateStoragePasswordProvider: () => PASSWORD,
        db
    });
    return { provider, db };
}

// ---- Tests -----------------------------------------------------------------

describe('CapDbPrivateStateProvider: the account password', () => {
    test('every write marks the row dek1', async () => {
        const { provider, db } = newProvider();
        await provider.forContract(CONTRACT).set('ps-1', { v: 1 });
        await provider.setSigningKey(CONTRACT, sk(1));
        expect(db.tables['midnight.PrivateStates'][0].keyScheme).toBe('dek1');
        expect(db.tables['midnight.ContractSigningKeys'][0].keyScheme).toBe('dek1');
    });

    test('a row under another password does not open', async () => {
        const { provider: old, db } = newProvider();
        await old.forContract(CONTRACT).set('ps-1', { v: 1 });
        const current = new CapDbPrivateStateProvider({ accountId: ACCOUNT, privateStoragePasswordProvider: () => PASSWORD + '-rotated', db });
        await expect(current.forContract(CONTRACT).get('ps-1')).rejects.toThrow(/Salt mismatch/);
    });
});

describe('CapDbPrivateStateProvider: CRUD', () => {
    test('set + get round-trips a JSON-serializable state', async () => {
        const { provider } = newProvider();
        await provider.forContract(CONTRACT).set('counter', { value: 42 });
        const got = await provider.forContract(CONTRACT).get('counter');
        expect(got).toEqual({ value: 42 });
    });

    // The provider runs on the server thread, once per submission. A synchronous key derivation there stalls every request.
    test('the storage key is derived off the event loop', async () => {
        const sync = vi.spyOn(crypto, 'pbkdf2Sync');
        try {
            const { provider } = newProvider();
            await provider.forContract(CONTRACT).set('counter', { value: 1 });
            expect(await provider.forContract(CONTRACT).get('counter')).toEqual({ value: 1 });
            expect(sync).not.toHaveBeenCalled();
        } finally {
            sync.mockRestore();
        }
    });

    test('get returns null for unknown id', async () => {
        const { provider } = newProvider();
        expect(await provider.forContract(CONTRACT).get('does-not-exist')).toBeNull();
    });

    test('set on an existing id overwrites (no duplicate row)', async () => {
        const { provider, db } = newProvider();
        await provider.forContract(CONTRACT).set('counter', { value: 1 });
        await provider.forContract(CONTRACT).set('counter', { value: 2 });
        expect(await provider.forContract(CONTRACT).get('counter')).toEqual({ value: 2 });
        const rows = (db.tables['midnight.PrivateStates'] || []).filter(r => r.privateStateId === 'counter');
        expect(rows.length).toBe(1);
    });

    test('remove deletes the state', async () => {
        const { provider } = newProvider();
        await provider.forContract(CONTRACT).set('counter', { value: 1 });
        await provider.forContract(CONTRACT).remove('counter');
        expect(await provider.forContract(CONTRACT).get('counter')).toBeNull();
    });

    test('clear removes the private states of the current contract only', async () => {
        const { provider, db } = newProvider();
        await provider.forContract(CONTRACT).set('a', { x: 1 });
        await provider.forContract(CONTRACT_B).set('b', { y: 2 });
        await provider.forContract(CONTRACT_B).clear();
        const left = db.tables['midnight.PrivateStates'].filter(r => r.accountId === ACCOUNT);
        expect(left.map(r => r.privateStateId)).toEqual(['a']);
        expect(await provider.forContract(CONTRACT).get('a')).toEqual({ x: 1 });
    });

    test('forContract refuses an empty contract address', () => {
        const { provider } = newProvider();
        expect(() => provider.forContract('')).toThrow(/must not be empty/);
    });

    test('clearAll removes the private states of every contract of the account', async () => {
        const { provider, db } = newProvider();
        await provider.forContract(CONTRACT).set('a', { x: 1 });
        await provider.forContract(CONTRACT_B).set('b', { y: 2 });
        await provider.clearAll();
        expect(db.tables['midnight.PrivateStates'].filter(r => r.accountId === ACCOUNT)).toEqual([]);
    });
});

describe('CapDbPrivateStateProvider: account isolation', () => {
    test('account B cannot read account A keys (same DB)', async () => {
        const sharedDb = makeFakeDb();
        const a = new CapDbPrivateStateProvider({ accountId: ACCOUNT, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        const b = new CapDbPrivateStateProvider({ accountId: ACCOUNT_B, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        await a.forContract(CONTRACT).set('alice-key', { v: 'alice' });
        expect(await b.forContract(CONTRACT).get('alice-key')).toBeNull();
    });

    test('clear is account-scoped: A.clear() leaves B intact', async () => {
        const sharedDb = makeFakeDb();
        const a = new CapDbPrivateStateProvider({ accountId: ACCOUNT, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        const b = new CapDbPrivateStateProvider({ accountId: ACCOUNT_B, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        await a.forContract(CONTRACT).set('k', { v: 1 });
        await b.forContract(CONTRACT).set('k', { v: 2 });
        await a.forContract(CONTRACT).clear();
        expect(await b.forContract(CONTRACT).get('k')).toEqual({ v: 2 });
    });
});

describe('CapDbPrivateStateProvider: signing keys', () => {
    test('a row holding a bare hex key reads as a Schnorr key', async () => {
        const { provider, db } = newProvider();
        await provider.setSigningKey(CONTRACT, sk(1));
        const enc = new StorageEncryption(PASSWORD, privateStateStableSalt(ACCOUNT, PASSWORD));
        db.tables['midnight.ContractSigningKeys'][0].ciphertext = enc.encrypt('ab'.repeat(32));
        expect(await provider.getSigningKey(CONTRACT)).toEqual({ tag: 'schnorr', value: 'ab'.repeat(32) });
    });

    test('set + get signing key round-trip', async () => {
        const { provider } = newProvider();
        await provider.setSigningKey(CONTRACT, sk(3));
        expect(await provider.getSigningKey(CONTRACT)).toEqual(sk(3));
    });

    test('setSigningKey overwrites', async () => {
        const { provider, db } = newProvider();
        await provider.setSigningKey(CONTRACT, sk(4));
        await provider.setSigningKey(CONTRACT, sk(5));
        expect(await provider.getSigningKey(CONTRACT)).toEqual(sk(5));
        expect(db.tables['midnight.ContractSigningKeys'].length).toBe(1);
    });

    test('removeSigningKey + clearSigningKeys', async () => {
        const { provider } = newProvider();
        await provider.setSigningKey(CONTRACT, sk(6));
        await provider.setSigningKey(CONTRACT_B, sk(7));
        await provider.removeSigningKey(CONTRACT);
        expect(await provider.getSigningKey(CONTRACT)).toBeNull();
        expect(await provider.getSigningKey(CONTRACT_B)).toEqual(sk(7));
        await provider.clearSigningKeys();
        expect(await provider.getSigningKey(CONTRACT_B)).toBeNull();
    });
});

describe('CapDbPrivateStateProvider: stored forms', () => {
    test('a state with a big integer and bytes survives storing, and plain JSON from an older version still reads', async () => {
        const { provider, db } = newProvider();
        const state = { counter: 2n ** 70n, secret: new Uint8Array([1, 2, 255]), raw: Buffer.from('abcd', 'hex'), nested: { when: new Date(0), tags: new Set(['a']) } };
        await provider.forContract(CONTRACT).set('rich', state);
        const back = await provider.forContract(CONTRACT).get('rich') as typeof state;
        expect(back.counter).toBe(2n ** 70n);
        expect(back.secret).toBeInstanceOf(Uint8Array);
        expect([...back.secret]).toEqual([1, 2, 255]);
        expect(Buffer.isBuffer(back.raw)).toBe(true);
        expect(back.raw.toString('hex')).toBe('abcd');
        expect(back.nested.when).toEqual(new Date(0));
        expect([...back.nested.tags]).toEqual(['a']);

        // A row written before: plain JSON without the marker.
        const enc = new StorageEncryption(PASSWORD, privateStateStableSalt(ACCOUNT, PASSWORD));
        db.tables['midnight.PrivateStates'].push({ ...db.tables['midnight.PrivateStates'][0], privateStateId: 'older', ciphertext: enc.encrypt(JSON.stringify({ v: 7, json: 'not a marker' })) });
        expect(await provider.forContract(CONTRACT).get('older')).toEqual({ v: 7, json: 'not a marker' });
    });

    test('the address is stored in lowercase hex without 0x, so every spelling reaches the same rows', async () => {
        const { provider } = newProvider();
        await provider.forContract('0x' + CONTRACT.toUpperCase()).set('a', { n: 1 });
        await provider.setSigningKey('0x' + CONTRACT.toUpperCase(), sk(1));
        expect(provider.forContract('0x' + CONTRACT.toUpperCase()).contractAddress).toBe(CONTRACT);
        expect(await provider.forContract(CONTRACT).get('a')).toEqual({ n: 1 });
        expect(await provider.getSigningKey(CONTRACT)).toEqual(sk(1));
    });
});

describe('CapDbPrivateStateProvider: no export and no import', () => {
    test('the four methods midnight-js asks for throw and name themselves', async () => {
        const { provider, db } = newProvider();
        await provider.forContract(CONTRACT).set('a', { v: 1 });
        await provider.setSigningKey(CONTRACT, sk(1));
        const states = provider.forContract(CONTRACT);
        expect(() => states.exportPrivateStates()).toThrow("private-state 'exportPrivateStates' is not available: this store has no export and no import");
        expect(() => states.importPrivateStates({} as never)).toThrow(/'importPrivateStates' is not available/);
        expect(() => provider.exportSigningKeys()).toThrow(/'exportSigningKeys' is not available/);
        expect(() => provider.importSigningKeys()).toThrow(/'importSigningKeys' is not available/);
        expect(db.tables['midnight.PrivateStates']).toHaveLength(1);
        expect(db.tables['midnight.ContractSigningKeys']).toHaveLength(1);
    });
});

describe('CapDbPrivateStateProvider: config validation', () => {
    test('rejects construction without accountId', () => {
        expect(() => new CapDbPrivateStateProvider({
            accountId: '',
            privateStoragePasswordProvider: () => PASSWORD
        })).toThrow(/accountId/);
    });

    test('rejects construction without password provider', () => {
        expect(() => new CapDbPrivateStateProvider({
            accountId: ACCOUNT,
            privateStoragePasswordProvider: undefined as any
        })).toThrow(/privateStoragePasswordProvider/);
    });

    test('rejects passwords shorter than 16 chars at use time', async () => {
        const provider = new CapDbPrivateStateProvider({
            accountId: ACCOUNT,
            privateStoragePasswordProvider: () => 'too-short',
            db: makeFakeDb()
        });
        await expect(provider.forContract(CONTRACT).set('x', { v: 1 })).rejects.toThrow(/at least 16 characters/);
    });
});

describe('CapDbPrivateStateProvider: cross-instance reads', () => {
    // Each submission builds its own provider. The salt depends only on account and password,
    // so a later call with a new provider reads what a deploy wrote.
    test('a second provider instance reads what the first wrote', async () => {
        const sharedDb = makeFakeDb();
        const writer = new CapDbPrivateStateProvider({ accountId: ACCOUNT, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        await writer.forContract(CONTRACT).set('demo', { count: 7, nested: { ok: true } });

        const reader = new CapDbPrivateStateProvider({ accountId: ACCOUNT, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        await expect(reader.forContract(CONTRACT).get('demo')).resolves.toEqual({ count: 7, nested: { ok: true } });
    });

    test('cross-instance signing-key read round-trips too', async () => {
        const sharedDb = makeFakeDb();
        const writer = new CapDbPrivateStateProvider({ accountId: ACCOUNT, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        await writer.setSigningKey(CONTRACT, sk(8));

        const reader = new CapDbPrivateStateProvider({ accountId: ACCOUNT, privateStoragePasswordProvider: () => PASSWORD, db: sharedDb });
        await expect(reader.getSigningKey(CONTRACT)).resolves.toEqual(sk(8));
    });
});

describe('the salt of a stored private state', () => {
    it('stays the one rows were written with, so they stay readable', () => {
        expect(privateStateStableSalt('acct', 'pw').toString('hex')).toBe('040b775242956be44293875ce60c194e6c9990c1ea5dd5a99334f639b2eeb060');
    });
});
