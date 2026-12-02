/**
 * The export file of srv/utils/export-file: what it seals, what it opens and what it refuses.
 */

import { describe, it, expect } from 'vitest';
import { StorageEncryption } from '../../srv/utils/storage-encryption';
import {
    PRIVATE_STATE_EXPORT, SIGNING_KEY_EXPORT, ExportDecryptionError, InvalidExportFormatError,
    openExport, openSigningKeyExport, readStoredSigningKey, sealExport
} from '../../srv/utils/export-file';

const PASSWORD = 'export-pass-of-sufficient-length';
const ADDRESS = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const KEY = { tag: 'schnorr' as const, value: '11'.repeat(32) };
const KEYS = SIGNING_KEY_EXPORT.format;

const sealer = new StorageEncryption(PASSWORD);

/** An export file whose payload is `payload` as it is. */
function seal<F extends string>(format: F, payload: unknown) {
    return { format, encryptedPayload: sealer.encrypt(JSON.stringify(payload)), salt: sealer.salt.toString('hex') };
}

describe('export file', () => {
    it('seals a map with its length and opens it again', async () => {
        const states = { first: 'a', second: 'b' };
        const file = sealExport(PRIVATE_STATE_EXPORT, states, PASSWORD);
        expect(file).toEqual({ format: 'midnight-private-state-export', encryptedPayload: expect.any(String), salt: expect.stringMatching(/^[0-9a-f]{64}$/) });

        const { payload, entries } = await openExport(PRIVATE_STATE_EXPORT, file, PASSWORD, 10);
        expect(entries).toEqual(states);
        expect(payload).toMatchObject({ version: 1, stateCount: 2, exportedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    });

    it('seals only under a password of 16 characters', () => {
        expect(() => sealExport(SIGNING_KEY_EXPORT, {}, 'fifteen-chars-x')).toThrow('Export password must be at least 16 characters');
    });

    it('refuses a file of another kind, without a field or with a bad salt before it decrypts', async () => {
        const file = seal(KEYS, { version: 1, keyCount: 0, keys: {} });
        const refusals: Array<[object, string]> = [
            [{ ...file, format: PRIVATE_STATE_EXPORT.format }, 'Unrecognized export format'],
            [{ ...file, encryptedPayload: '' }, 'Missing required fields'],
            [{ ...file, salt: '' }, 'Missing required fields'],
            [{ ...file, salt: 'zz'.repeat(32) }, 'Invalid salt format'],
            [{ ...file, salt: 'ab'.repeat(31) }, 'Invalid salt format']
        ];
        for (const [bad, message] of refusals) {
            const refused = openExport(SIGNING_KEY_EXPORT, bad as typeof file, 'not the password, never used', 10);
            await expect(refused).rejects.toThrow(message);
            await expect(refused).rejects.toBeInstanceOf(InvalidExportFormatError);
        }
    });

    it('answers a wrong password and a payload without its fields with one error', async () => {
        const good = seal(KEYS, { version: 1, keyCount: 1, keys: { [ADDRESS]: KEY } });
        await expect(openExport(SIGNING_KEY_EXPORT, good, `${PASSWORD}x`, 10)).rejects.toBeInstanceOf(ExportDecryptionError);

        const payloads = [
            null,
            { version: 1, keyCount: 1 },
            { version: 1, keyCount: 1, keys: 'text' },
            { version: '1', keyCount: 1, keys: { [ADDRESS]: KEY } },
            { version: 1, keyCount: '1', keys: { [ADDRESS]: KEY } },
            { version: 1, keyCount: 2, keys: { [ADDRESS]: KEY } }
        ];
        for (const payload of payloads) {
            await expect(openExport(SIGNING_KEY_EXPORT, seal(KEYS, payload), PASSWORD, 10)).rejects.toMatchObject({ message: 'Failed to decrypt export' });
        }
    });

    it('refuses a version it does not know and a map over the limit', async () => {
        const newer = seal(KEYS, { version: 2, keyCount: 1, keys: { [ADDRESS]: KEY } });
        await expect(openExport(SIGNING_KEY_EXPORT, newer, PASSWORD, 10)).rejects.toThrow('Export version 2 is not supported. Supported versions: 1');

        const two = seal(KEYS, { version: 1, keyCount: 2, keys: { [ADDRESS]: KEY, [OTHER]: KEY } });
        await expect(openSigningKeyExport(two, PASSWORD, 1)).rejects.toThrow('Too many keys in export (2). Maximum allowed: 1');
    });

    it('reads a signing key as an object, as stored text and as hex text', async () => {
        const ecdsa = { tag: 'ecdsa' as const, value: '22'.repeat(32) };
        const third = 'ef'.repeat(32);
        const file = seal(KEYS, { version: 1, keyCount: 3, keys: { [ADDRESS]: KEY, [OTHER]: JSON.stringify(ecdsa), [third]: '33'.repeat(32) } });
        expect(await openSigningKeyExport(file, PASSWORD)).toEqual({ [ADDRESS]: KEY, [OTHER]: ecdsa, [third]: { tag: 'schnorr', value: '33'.repeat(32) } });

        for (const bad of [{ tag: 'rsa', value: KEY.value }, { tag: 'schnorr', value: 'short' }, 'not a key', 7, null]) {
            const refused = seal(KEYS, { version: 1, keyCount: 1, keys: { [ADDRESS]: bad } });
            await expect(openSigningKeyExport(refused, PASSWORD)).rejects.toThrow('Invalid signing key value');
        }
    });

    it('names the contract of a stored key it cannot read', () => {
        expect(readStoredSigningKey(KEY.value, ADDRESS)).toEqual(KEY);
        expect(readStoredSigningKey(JSON.stringify(KEY), ADDRESS)).toEqual(KEY);
        expect(() => readStoredSigningKey('{"tag":"schnorr"}', ADDRESS)).toThrow(`The signing key stored for contract '${ADDRESS}' is not a valid signing key`);
    });
});
