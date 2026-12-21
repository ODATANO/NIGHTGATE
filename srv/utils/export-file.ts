// The signing key export file of midnight-js: a JSON payload sealed under a password.
// A file written here opens in a midnight-js app, and a file of midnight-js opens here.

import type { PrivateStateProvider, SigningKeyExport } from '@midnightntwrk/midnight-js-types';
import { NightgateError } from './errors';
import { HEX64_ANY_CASE_RE, HEX_ANY_CASE_RE } from './hex-patterns';
import { StorageEncryption, decryptWithPasswordAsync, SALT_LENGTH } from './storage-encryption';

export type SigningKey = Parameters<PrivateStateProvider['setSigningKey']>[1];

const EXPORT_FORMAT: SigningKeyExport['format'] = 'midnight-signing-key-export';
const MAX_EXPORT_SIGNING_KEYS = 10_000;
const CURRENT_EXPORT_VERSION = 1;
const SUPPORTED_EXPORT_VERSIONS = [1];

export class ExportDecryptionError extends NightgateError {
    constructor() { super('PRIVATE_STATE_EXPORT_UNREADABLE', 'Failed to decrypt export'); }
}
export class InvalidExportFormatError extends NightgateError {
    constructor(msg: string) { super('PRIVATE_STATE_EXPORT_INVALID', msg); }
}

/** `value` as a signing key, or undefined when it is none. */
function asSigningKey(value: unknown): SigningKey | undefined {
    const key = value as Partial<SigningKey> | null | undefined;
    if (key && typeof key === 'object' && (key.tag === 'schnorr' || key.tag === 'ecdsa') && typeof key.value === 'string' && HEX64_ANY_CASE_RE.test(key.value)) {
        return { tag: key.tag, value: key.value };
    }
    return undefined;
}

/** A stored signing key is JSON text of `{ tag, value }`. An older row holds a bare hex Schnorr key. */
export function readStoredSigningKey(stored: string, contractAddress: string): SigningKey {
    if (HEX64_ANY_CASE_RE.test(stored)) return { tag: 'schnorr', value: stored };
    let parsed: unknown;
    try { parsed = JSON.parse(stored); } catch { parsed = undefined; }
    const key = asSigningKey(parsed);
    if (key) return key;
    throw new Error(`The signing key stored for contract '${contractAddress}' is not a valid signing key`);
}

/** Packs already decrypted signing keys into an export encrypted with `password`, and wipes the derived key afterwards. */
export function buildSigningKeyExport(keys: Record<string, SigningKey>, password: string): SigningKeyExport {
    if (typeof password !== 'string' || password.length < 16) {
        throw new Error('Export password must be at least 16 characters');
    }
    const payload = { version: CURRENT_EXPORT_VERSION, exportedAt: new Date().toISOString(), keyCount: Object.keys(keys).length, keys };
    const exporter = new StorageEncryption(password);
    try {
        return { format: EXPORT_FORMAT, encryptedPayload: exporter.encrypt(JSON.stringify(payload)), salt: exporter.salt.toString('hex') };
    } finally {
        exporter.clear();
    }
}

/** The signing keys of an export file by contract address. A key is `{ tag, value }`, and in a file of an older version the stored text. */
export async function openSigningKeyExport(exportData: SigningKeyExport, password: string, maxKeys = MAX_EXPORT_SIGNING_KEYS): Promise<Record<string, SigningKey>> {
    if (exportData?.format !== EXPORT_FORMAT) throw new InvalidExportFormatError('Unrecognized export format');
    if (!exportData.encryptedPayload || !exportData.salt) throw new InvalidExportFormatError('Missing required fields');
    if (typeof exportData.salt !== 'string' || !HEX_ANY_CASE_RE.test(exportData.salt) || exportData.salt.length !== SALT_LENGTH * 2) {
        throw new InvalidExportFormatError('Invalid salt format');
    }
    let payload: { version?: unknown; keyCount?: unknown; keys?: unknown } | null;
    try {
        payload = JSON.parse(await decryptWithPasswordAsync(exportData.encryptedPayload, password));
    } catch {
        throw new ExportDecryptionError();
    }
    const entries = payload?.keys;
    if (!payload || !entries || typeof entries !== 'object' || typeof payload.version !== 'number' || typeof payload.keyCount !== 'number') {
        throw new ExportDecryptionError();
    }
    if (!SUPPORTED_EXPORT_VERSIONS.includes(payload.version)) {
        throw new InvalidExportFormatError(`Export version ${payload.version} is not supported. Supported versions: ${SUPPORTED_EXPORT_VERSIONS.join(', ')}`);
    }
    const addresses = Object.keys(entries);
    if (addresses.length !== payload.keyCount) throw new ExportDecryptionError();
    if (addresses.length > maxKeys) {
        throw new InvalidExportFormatError(`Too many keys in export (${addresses.length}). Maximum allowed: ${maxKeys}`);
    }
    const keys: Record<string, SigningKey> = {};
    for (const [address, value] of Object.entries(entries)) {
        let key: SigningKey | undefined;
        try { key = typeof value === 'string' ? readStoredSigningKey(value, address) : asSigningKey(value); } catch { key = undefined; }
        if (!key) throw new InvalidExportFormatError('Invalid signing key value');
        keys[address] = key;
    }
    return keys;
}
