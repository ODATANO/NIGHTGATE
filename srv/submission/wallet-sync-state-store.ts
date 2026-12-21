// Stores encrypted snapshots of the three sub-wallets so a wallet can resume its sync.
// Snapshots must stay strings, because the SDK cannot restore from a Uint8Array. All database writes run in one queue.

import crypto from 'crypto';
import cds from '@sap/cds';
import { WalletSyncStates, type WalletSyncState } from '#cds-models/midnight';
import { StorageEncryption, extractEncryptedComponents, stableSalt } from '../utils/storage-encryption';
import { getEncryptionKey } from '../utils/crypto';
import { resolveAccountDek, syncStatePassphraseFromDek, clearAllAccountDeks, DEK_SCHEME } from './account-keys';
import { withLockContentionRetry } from './db-write-retry';
import { configFlag } from '../utils/config';
import { errorMessage } from '../utils/errors';
import type { DbRunner } from '../utils/db-types';
import type { NightgateNetwork } from '../utils/nightgate-config';

const { SELECT, INSERT, UPDATE, DELETE } = cds.ql;
const log = cds.log('nightgate:sync');

const DEBUG_SYNC = configFlag('NIGHTGATE_DEBUG_WALLET_SYNC');
/** Debug lines of the wallet sync for one logger. They are written only under NIGHTGATE_DEBUG_WALLET_SYNC. */
export const syncDebugLog = (logger: { debug(msg: string): void }) => (msg: string): void => { if (DEBUG_SYNC) logger.debug(msg); };
const dbgSync = syncDebugLog(log);

export interface SerializedWalletStates {
    shielded?: string | null;
    unshielded?: string | null;
    dust?: string | null;
}

export interface SaveSyncStateArgs {
    accountId: string;
    passphrase: string;
    sdkVersion: string;
    states: SerializedWalletStates;
    networkId?: NightgateNetwork;
    seedFingerprint?: string;
}

export interface LoadSyncStateArgs {
    accountId: string;
    passphrase: string;
    expectedSdkVersion: string;
    expectedNetworkId?: NightgateNetwork;
    expectedSeedFingerprint?: string;
}

export interface LoadedSyncState {
    shielded?: string;
    unshielded?: string;
    dust?: string;
    savedAt?: string | null;
}

// ---- DB handle cache ------------------------------------------------------
let dbPromise: Promise<cds.DatabaseService> | null = null;

function getDb(): Promise<cds.DatabaseService> {
    dbPromise ??= cds.connect.to('db');
    return dbPromise;
}

// ---- Per-account encryption keys -------------------------------------------

// The encryption key is derived once per account and passphrase, then cached until disconnect or shutdown.
// A fixed salt is safe here because the passphrase is a strong per-account secret.
interface EncryptionCacheEntry {
    /** Hash of account id and passphrase. A changed passphrase derives a new key. */
    passHash: string;
    pending: Promise<StorageEncryption>;
}

const encryptionCache = new Map<string, EncryptionCacheEntry>();

// Snapshots are encrypted with a passphrase from the account's data key (account-keys.ts).
/** Salt label for snapshots under the account data key. Such rows have `keyScheme = 'dek1'`. */
const SALT_LABEL_DEK = 'nightgate-wallet-sync-salt-dek1';

/** The salt stored in a snapshot's header. */
export function deriveStableSalt(accountId: string, passphrase: string): Buffer {
    return stableSalt(accountId, passphrase, SALT_LABEL_DEK);
}

function getEncryption(accountId: string, passphrase: string): Promise<StorageEncryption> {
    const passHash = crypto
        .createHash('sha256')
        .update(`${accountId}|${passphrase}`)
        .digest('hex');
    const hit = encryptionCache.get(accountId);
    if (hit && hit.passHash === passHash) return hit.pending;
    if (hit) {
        void hit.pending.then(e => e.clear()).catch(() => undefined);
    }
    const pending = StorageEncryption.createAsync(passphrase, deriveStableSalt(accountId, passphrase));
    encryptionCache.set(accountId, { passHash, pending });
    // A failed key derivation must not stay cached.
    pending.catch(() => {
        if (encryptionCache.get(accountId)?.pending === pending) encryptionCache.delete(accountId);
    });
    return pending;
}

// Wiping a key waits for these saves. Wiping it mid-encrypt would store unreadable snapshots.
const inFlightSaves = new Map<string, Set<Promise<void>>>();

function trackInFlightSave(accountId: string, p: Promise<void>): void {
    let set = inFlightSaves.get(accountId);
    if (!set) {
        set = new Set();
        inFlightSaves.set(accountId, set);
    }
    const tracked = set;
    tracked.add(p);
    const untrack = (): void => {
        tracked.delete(p);
        if (tracked.size === 0 && inFlightSaves.get(accountId) === tracked) {
            inFlightSaves.delete(accountId);
        }
    };
    p.then(untrack, untrack);
}

/** Wipes an account's cached key once its running saves have finished. */
export async function evictEncryptionKey(accountId: string): Promise<void> {
    const pending = inFlightSaves.get(accountId);
    if (pending && pending.size > 0) await Promise.allSettled([...pending]);
    const hit = encryptionCache.get(accountId);
    if (!hit) return;
    encryptionCache.delete(accountId);
    try {
        (await hit.pending).clear();
    } catch {
        // No key was derived, so there is nothing to wipe.
    }
}

export async function clearAllEncryptionKeys(): Promise<void> {
    await Promise.allSettled([...encryptionCache.keys()].map(evictEncryptionKey));
    clearAllAccountDeks();
}

// ---- Write queue ----------------------------------------------------------

let saveChain: Promise<void> = Promise.resolve();

const BLOB_COLUMNS = ['shieldedStateBlob', 'unshieldedStateBlob', 'dustStateBlob'] as const;
type SnapshotBlobs = Pick<WalletSyncState, typeof BLOB_COLUMNS[number]>;

export function saveSyncState(args: SaveSyncStateArgs): Promise<void> {
    const p = saveSyncStateInner(args);
    if (args.accountId) trackInFlightSave(args.accountId, p);
    return p;
}

async function saveSyncStateInner(args: SaveSyncStateArgs): Promise<void> {
    const { accountId, passphrase, sdkVersion, states, networkId, seedFingerprint } = args;
    if (!accountId) throw new Error('saveSyncState: accountId is required');
    if (!passphrase) throw new Error('saveSyncState: passphrase is required');
    if (!sdkVersion) throw new Error('saveSyncState: sdkVersion is required');

    const db = await getDb();

    const callId = Math.random().toString(36).slice(2, 8);
    // Encrypt before queueing, so large snapshots do not hold up other writes.
    dbgSync(`${callId} resolving encryption key`);
    const t0 = Date.now();
    const ring = getEncryptionKey();
    const dek = await resolveAccountDek({ db, ring, accountId, storagePassword: passphrase });
    if (!dek) throw new Error('saveSyncState: the account key could not be resolved');
    const dekPassphrase = syncStatePassphraseFromDek(dek, accountId);
    dek.fill(0);
    const enc = await getEncryption(accountId, dekPassphrase);
    const fresh: SnapshotBlobs = {
        shieldedStateBlob: states.shielded ? enc.encrypt(states.shielded) : null,
        unshieldedStateBlob: states.unshielded ? enc.encrypt(states.unshielded) : null,
        dustStateBlob: states.dust ? enc.encrypt(states.dust) : null
    };
    dbgSync(`${callId} encrypt done in ${Date.now() - t0}ms`);
    // Only the blobs this save does not carry are read back. Each is megabytes.
    const absent = BLOB_COLUMNS.filter(column => !fresh[column]);

    const persistOnce = async (): Promise<void> => {
        const now = new Date().toISOString();
        const t1 = Date.now();
        const existing = await db.run(
            SELECT.one.from(WalletSyncStates).columns('sdkVersion', 'network', 'seedFingerprint', ...absent).where({ accountId })
        );
        dbgSync(`${callId} SELECT done in ${Date.now() - t1}ms, existing=${!!existing}`);

        if (existing) {
            // A sub-state this save does not carry keeps its stored blob. A blob written for another SDK,
            // network or seed, or under another account key, could not be restored and is dropped.
            const foreign = labelMismatch(existing, sdkVersion, networkId, seedFingerprint) !== null;
            const changed: Partial<SnapshotBlobs> = {};
            for (const column of BLOB_COLUMNS) {
                const stored = existing[column];
                if (fresh[column]) changed[column] = fresh[column];
                else if (stored && foreign) changed[column] = null;
                else if (stored && !saltOf(stored)?.equals(enc.salt)) { changed[column] = null; noteUnreadable(accountId); }
            }
            await db.run(
                UPDATE.entity(WalletSyncStates)
                    .set({
                        ...changed,
                        keyScheme: DEK_SCHEME,
                        sdkVersion,
                        network: networkId ?? existing.network,
                        seedFingerprint: seedFingerprint ?? existing.seedFingerprint,
                        updatedAt: now
                    })
                    .where({ accountId })
            );
        } else {
            await db.run(
                INSERT.into(WalletSyncStates).entries({
                    accountId,
                    ...fresh,
                    keyScheme: DEK_SCHEME,
                    sdkVersion,
                    network: networkId ?? null,
                    seedFingerprint: seedFingerprint ?? null,
                    createdAt: now,
                    updatedAt: now
                })
            );
        }
    };

    // Writing the same row twice is harmless, so a write blocked by a lock is simply retried.
    const work = async (): Promise<void> => {
        await withLockContentionRetry(`${callId} sync-state save`, persistOnce, msg => dbgSync(msg));
        dbgSync(`${callId} chain complete`);
    };

    dbgSync(`${callId} queued (accountId=${accountId.slice(0, 16)})`);
    const next = saveChain.then(work, work);
    // A failed save must not block the saves queued after it.
    saveChain = next.catch(() => undefined);
    await next;
}

type SnapshotLabels = { sdkVersion?: string | null; network?: string | null; seedFingerprint?: string | null };

/** Why a stored snapshot row must not be used under these labels, or null. Loading refuses such a row, saving carries none of its blobs. */
function labelMismatch(row: SnapshotLabels, sdkVersion: string, networkId?: string | null, seedFingerprint?: string | null): string | null {
    const stored = String(row.sdkVersion ?? '');
    // An unknown version says nothing about the format of the blobs, so it matches nothing, not even itself.
    if (stored.endsWith('@unknown') || sdkVersion.endsWith('@unknown')) return `sdkVersion is unknown (stored '${stored}', running '${sdkVersion}')`;
    if (stored !== sdkVersion) return `stored sdkVersion '${stored}' != expected '${sdkVersion}'`;
    if (networkId && row.network && row.network !== networkId) return `stored network '${row.network}' != expected '${networkId}'`;
    if (seedFingerprint && row.seedFingerprint && row.seedFingerprint !== seedFingerprint) return "stored seed fingerprint does not match the session's seed";
    return null;
}

/** Loads and decrypts an account's snapshots. Returns null on any mismatch or unreadable snapshot, and the whole wallet syncs from scratch. */
export async function loadSyncState(args: LoadSyncStateArgs): Promise<LoadedSyncState | null> {
    const { accountId, passphrase, expectedSdkVersion, expectedNetworkId, expectedSeedFingerprint } = args;
    if (!accountId) throw new Error('loadSyncState: accountId is required');
    if (!passphrase) throw new Error('loadSyncState: passphrase is required');
    if (!expectedSdkVersion) throw new Error('loadSyncState: expectedSdkVersion is required');

    const db = await getDb();
    const row = await db.run(
        SELECT.one.from(WalletSyncStates).where({ accountId })
    );
    if (!row) return null;

    const mismatch = labelMismatch(row, expectedSdkVersion, expectedNetworkId, expectedSeedFingerprint);
    if (mismatch) {
        log.warn(`refusing restore for ${accountId.slice(0, 16)}: ${mismatch} (cold start)`);
        return null;
    }
    const ring = getEncryptionKey();
    // Loading never creates the account data key.
    let dekPassphrase: string | undefined;
    try {
        const dek = await resolveAccountDek({ db, ring, accountId, storagePassword: passphrase, create: false });
        if (!dek) return null;
        dekPassphrase = syncStatePassphraseFromDek(dek, accountId);
        dek.fill(0);
    } catch (err) {
        log.warn(`sync state for ${accountId.slice(0, 16)}: ${errorMessage(err)}; starting from a cold sync`);
        return null;
    }
    const result: LoadedSyncState = { savedAt: row.updatedAt ?? null };
    const blobs: Array<[keyof Pick<LoadedSyncState, 'shielded' | 'unshielded' | 'dust'>, string | null | undefined]> = [
        ['shielded', row.shieldedStateBlob],
        ['unshielded', row.unshieldedStateBlob],
        ['dust', row.dustStateBlob]
    ];
    for (const [name, blob] of blobs) {
        if (!blob) continue;
        const plain = await decryptSyncBlob(accountId, blob, dekPassphrase);
        if (plain === null) return null;
        result[name] = plain;
    }
    return result;
}

const unreadableBlobNoted = new Set<string>();

function saltOf(blob: string): Buffer | null {
    try {
        return extractEncryptedComponents(Buffer.from(blob, 'base64')).salt;
    } catch {
        return null;
    }
}

/** Warns once per account that a stored snapshot is not under the account's data key. */
function noteUnreadable(accountId: string): void {
    if (unreadableBlobNoted.has(accountId)) return;
    unreadableBlobNoted.add(accountId);
    log.warn(`sync state for ${accountId.slice(0, 16)} cannot be read with the account key and is not used`);
}

// Decrypts one snapshot with the account's data key. Null when it is damaged or under another key.
// Key derivation never runs on the event loop, because snapshots are megabytes and saved every minute.
async function decryptSyncBlob(accountId: string, blob: string, dekPassphrase?: string): Promise<string | null> {
    const salt = saltOf(blob);
    if (salt && dekPassphrase && deriveStableSalt(accountId, dekPassphrase).equals(salt)) {
        try {
            return (await getEncryption(accountId, dekPassphrase)).decrypt(blob);
        } catch { return null; }
    }
    noteUnreadable(accountId);
    return null;
}

/** What opens an account's snapshots: the passphrase from its data key. */
export interface SnapshotKeys { accountId: string; dekPassphrase?: string }

/** Moves an account's snapshots to another account and encrypts them with its data key. Of two rows the newer one is kept.
 *  An unreadable snapshot is dropped, and that sub-wallet syncs again. */
export async function moveSyncState(db: DbRunner, from: SnapshotKeys, to: { accountId: string; dekPassphrase: string }): Promise<void> {
    const row: WalletSyncState | null | undefined = await db.run(SELECT.one.from(WalletSyncStates).where({ accountId: from.accountId }));
    if (!row) return;
    const own: Pick<WalletSyncState, 'updatedAt'> | null | undefined = await db.run(
        SELECT.one.from(WalletSyncStates).columns('updatedAt').where({ accountId: to.accountId }));
    const savedAt = (r: Pick<WalletSyncState, 'updatedAt'>): number => new Date(String(r.updatedAt ?? 0)).getTime() || 0;
    if (!own || savedAt(own) < savedAt(row)) {
        const enc = await getEncryption(to.accountId, to.dekPassphrase);
        const carry = async (blob: string | null | undefined): Promise<string | null> => {
            const plain = blob ? await decryptSyncBlob(from.accountId, blob, from.dekPassphrase) : null;
            return plain ? enc.encrypt(plain) : null;
        };
        const moved = {
            ...row,
            accountId: to.accountId,
            keyScheme: DEK_SCHEME,
            shieldedStateBlob: await carry(row.shieldedStateBlob),
            unshieldedStateBlob: await carry(row.unshieldedStateBlob),
            dustStateBlob: await carry(row.dustStateBlob)
        };
        if (own) await db.run(DELETE.from(WalletSyncStates).where({ accountId: to.accountId }));
        await db.run(INSERT.into(WalletSyncStates).entries(moved));
    }
    await db.run(DELETE.from(WalletSyncStates).where({ accountId: from.accountId }));
    await evictEncryptionKey(from.accountId);
}

/** Test-only. */
export function __resetDbHandleForTests(): void {
    dbPromise = null;
}

/** Test-only: drop all cached keys. The wipe itself runs in the background. */
export function __resetEncryptionCacheForTests(): void {
    for (const { pending } of encryptionCache.values()) {
        void pending.then(e => e.clear()).catch(() => undefined);
    }
    encryptionCache.clear();
}

/** Test-only: number of cached keys. */
export function __getEncryptionCacheSizeForTests(): number {
    return encryptionCache.size;
}
