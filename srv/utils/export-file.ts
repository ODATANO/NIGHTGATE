// The export files of midnight-js for signing keys and private states: a JSON payload sealed under a password.
// A file written here opens in a midnight-js app, and a file of midnight-js opens here.
// SPDX-License-Identifier: Apache-2.0

import type { PrivateStateExport, PrivateStateProvider, SigningKeyExport } from '@midnightntwrk/midnight-js-types';
import { NightgateError } from './errors';
import { StorageEncryption, decryptWithPasswordAsync, SALT_LENGTH } from './storage-encryption';

export type SigningKey = Parameters<PrivateStateProvider['setSigningKey']>[1];

/** One kind of export file: its format name and the names of its map and of the map's length in the payload. */
export interface ExportKind<F extends string = string> { format: F; entries: string; count: string }

export const SIGNING_KEY_EXPORT: ExportKind<SigningKeyExport['format']> = { format: 'midnight-signing-key-export', entries: 'keys', count: 'keyCount' };
export const PRIVATE_STATE_EXPORT: ExportKind<PrivateStateExport['format']> = { format: 'midnight-private-state-export', entries: 'states', count: 'stateCount' };

export const MAX_EXPORT_SIGNING_KEYS = 10_000;
const CURRENT_EXPORT_VERSION = 1;
const SUPPORTED_EXPORT_VERSIONS = [1];

export class ExportDecryptionError extends NightgateError {
    constructor() { super('PRIVATE_STATE_EXPORT_UNREADABLE', 'Failed to decrypt export'); }
}
export class InvalidExportFormatError extends NightgateError {
    constructor(msg: string) { super('PRIVATE_STATE_EXPORT_INVALID', msg); }
}

const HEX_KEY = /^[0-9a-fA-F]{64}$/;

/** `value` as a signing key, or undefined when it is none. */
export function asSigningKey(value: unknown): SigningKey | undefined {
    const key = value as Partial<SigningKey> | null | undefined;
    if (key && typeof key === 'object' && (key.tag === 'schnorr' || key.tag === 'ecdsa') && typeof key.value === 'string' && HEX_KEY.test(key.value)) {
        return { tag: key.tag, value: key.value };
    }
    return undefined;
}

/** A stored signing key is JSON text of `{ tag, value }`. An older row holds a bare hex Schnorr key. */
export function readStoredSigningKey(stored: string, contractAddress: string): SigningKey {
    if (HEX_KEY.test(stored)) return { tag: 'schnorr', value: stored };
    let parsed: unknown;
    try { parsed = JSON.parse(stored); } catch { parsed = undefined; }
    const key = asSigningKey(parsed);
    if (key) return key;
    throw new Error(`The signing key stored for contract '${contractAddress}' is not a valid signing key`);
}

export function validateExportPassword(password: string): void {
    if (typeof password !== 'string' || password.length < 16) {
        throw new Error('Export password must be at least 16 characters');
    }
}

/** Seals `entries` as an export file of `kind` under `password` and wipes the derived key afterwards. */
export function sealExport<F extends string>(kind: ExportKind<F>, entries: Record<string, unknown>, password: string): { format: F; encryptedPayload: string; salt: string } {
    validateExportPassword(password);
    const payload = { version: CURRENT_EXPORT_VERSION, exportedAt: new Date().toISOString(), [kind.count]: Object.keys(entries).length, [kind.entries]: entries };
    const exporter = new StorageEncryption(password);
    try {
        return { format: kind.format, encryptedPayload: exporter.encrypt(JSON.stringify(payload)), salt: exporter.salt.toString('hex') };
    } finally {
        exporter.clear();
    }
}

/** Opens an export file of `kind` with `password`. Returns the payload and its map of at most `max` entries. */
export async function openExport(
    kind: ExportKind,
    exportData: { format: string; encryptedPayload: string; salt: string },
    password: string,
    max: number
): Promise<{ payload: Record<string, unknown>; entries: Record<string, unknown> }> {
    if (exportData?.format !== kind.format) throw new InvalidExportFormatError('Unrecognized export format');
    if (!exportData.encryptedPayload || !exportData.salt) throw new InvalidExportFormatError('Missing required fields');
    if (typeof exportData.salt !== 'string' || !/^[0-9a-fA-F]+$/.test(exportData.salt) || exportData.salt.length !== SALT_LENGTH * 2) {
        throw new InvalidExportFormatError('Invalid salt format');
    }
    let payload: Record<string, unknown> | null;
    try {
        payload = JSON.parse(await decryptWithPasswordAsync(exportData.encryptedPayload, password));
    } catch {
        throw new ExportDecryptionError();
    }
    const entries = payload?.[kind.entries];
    if (!payload || !entries || typeof entries !== 'object' || typeof payload.version !== 'number' || typeof payload[kind.count] !== 'number') {
        throw new ExportDecryptionError();
    }
    if (!SUPPORTED_EXPORT_VERSIONS.includes(payload.version)) {
        throw new InvalidExportFormatError(`Export version ${payload.version} is not supported. Supported versions: ${SUPPORTED_EXPORT_VERSIONS.join(', ')}`);
    }
    const names = Object.keys(entries);
    if (names.length !== payload[kind.count]) throw new ExportDecryptionError();
    if (names.length > max) {
        throw new InvalidExportFormatError(`Too many ${kind.entries} in export (${names.length}). Maximum allowed: ${max}`);
    }
    return { payload, entries: entries as Record<string, unknown> };
}

/** Packs already decrypted signing keys into an export encrypted with `password`. */
export function buildSigningKeyExport(keys: Record<string, SigningKey>, password: string): SigningKeyExport {
    return sealExport(SIGNING_KEY_EXPORT, keys, password);
}

/** The signing keys of an export file by contract address. A key is `{ tag, value }`, and in a file of an older version the stored text. */
export async function openSigningKeyExport(exportData: SigningKeyExport, password: string, maxKeys = MAX_EXPORT_SIGNING_KEYS): Promise<Record<string, SigningKey>> {
    const { entries } = await openExport(SIGNING_KEY_EXPORT, exportData, password, maxKeys);
    const keys: Record<string, SigningKey> = {};
    for (const [address, value] of Object.entries(entries)) {
        let key: SigningKey | undefined;
        try { key = typeof value === 'string' ? readStoredSigningKey(value, address) : asSigningKey(value); } catch { key = undefined; }
        if (!key) throw new InvalidExportFormatError('Invalid signing key value');
        keys[address] = key;
    }
    return keys;
}
