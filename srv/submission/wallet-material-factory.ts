// Turns a stored wallet session into the keys and providers a job needs.
// The account id and storage passwords derive from the viewing key, so a reconnect finds the same encrypted state.

import cds from '@sap/cds';
import { assertSeedHex, bareHex } from '../utils/hex-patterns';
import { AccountKeys, ContractSigningKeys, PrivateStates, WalletSessions, WalletSyncStates, type WalletSession } from '#cds-models/midnight';
import crypto from 'crypto';
import { decrypt, getEncryptionKey, hashViewingKey, KeyRing } from '../utils/crypto';
import { walletSessionViewingKeyBinding, walletSessionSeedBinding } from '../utils/envelope-bindings';
import { resolveAccountDek, privateStatePasswordFromDek, syncStatePassphraseFromDek, dropAccountDek, evictAccountDek } from './account-keys';
import { movePrivateRows } from '../midnight/CapDbPrivateStateProvider';
import { moveSyncState, evictEncryptionKey } from './wallet-sync-state-store';
import { deriveRoleSeeds, wipeRoleSeeds, type RoleSeeds } from '../utils/wallet-hd';
import { deriveAttesterId } from '../utils/wallet-info';
import { isSessionExpired } from '../utils/session-expiry';
import { getOrBuildWalletFacade, type WalletFacadeBuildArgs } from './wallet-facade-builder';
import type { WalletMaterial } from '../midnight/providers';
import type { DbRunner } from '../utils/db-types';
import { NightgateError, SessionNotFoundError, signingKeyMissing } from '../utils/errors';

const { SELECT } = cds.ql;

export { SessionNotFoundError };

export interface BuildWalletMaterialOptions {
    sessionId: string;
    /** The user who owns the session. Another user gets SessionNotFound. */
    expectedUserId?: string;
    /** For tests. Defaults to cds.connect.to('db'). */
    db?: DbRunner;
    /** For tests. Defaults to the process key from srv/utils/crypto.ts. */
    encryptionKey?: Buffer;
    /** How the worker builds the session's wallet. */
    facadeConfig: Omit<WalletFacadeBuildArgs, 'seedHex'>;
}

const ACCOUNT_ID_LABEL = 'nightgate-account-id-v1';
const PRIVATE_STATE_PASSWORD_LABEL = 'nightgate-private-state-password-v1';

/** What a job needs to build a session's wallet material. Tests inject their own. */
export type WalletMaterialFactory = (opts: BuildWalletMaterialOptions) => Promise<WalletMaterial>;

/** Loads a session that signs as `WalletMaterial`. A session connected by its viewing key only is refused. */
export async function buildWalletMaterialForSession(opts: BuildWalletMaterialOptions): Promise<WalletMaterial> {
    const db = opts.db ?? await cds.connect.to('db');
    const where: Record<string, unknown> = { sessionId: opts.sessionId, isActive: true };
    if (opts.expectedUserId) where.userId = opts.expectedUserId;
    const session = await db.run(
        SELECT.one.from(WalletSessions).where(where)
    );
    if (!session) throw new SessionNotFoundError(opts.sessionId);
    if (isSessionExpired(opts.sessionId, session.expiresAt)) {
        throw new SessionNotFoundError(opts.sessionId);
    }
    if (!session.encryptedViewingKey) {
        throw new SessionNotFoundError(opts.sessionId);
    }
    if (!session.encryptedSeedKey) throw signingKeyMissing();

    const encKey = opts.encryptionKey ?? getEncryptionKey();
    let viewingKey: string;
    try {
        viewingKey = decrypt(session.encryptedViewingKey, encKey, walletSessionViewingKeyBinding(session.sessionId));
    } catch (err) {
        throw new SessionNotFoundError(opts.sessionId);
    }

    const accountId = deriveAccountId(viewingKey);
    // The per-account data key is created here when first needed.
    const ring = encKey instanceof KeyRing ? encKey : Buffer.isBuffer(encKey) ? KeyRing.fromKek(encKey) : getEncryptionKey();
    const storagePassword = deriveStoragePassword(viewingKey);
    const dek = await resolveAccountDek({ db, ring, accountId, storagePassword });
    if (!dek) throw new SessionNotFoundError(opts.sessionId);
    const password = privateStatePasswordFromDek(dek, accountId);
    // The sync-state store finds the data key itself from this password.
    const syncStatePassphrase = storagePassword;
    // Taken from the session row, never from the caller, so it matches the viewing key's account.
    const accountIndex = session.accountIndex ?? 0;

    let seedHex: string;
    try {
        seedHex = decrypt(session.encryptedSeedKey, encKey, walletSessionSeedBinding(session.sessionId));
    } catch {
        throw new SessionNotFoundError(opts.sessionId);
    }
    assertSeedHex(seedHex);
    // Builds the wallet on first use, or again after it was dropped from memory.
    const facadeArgs = { ...opts.facadeConfig, seedHex, syncStatePassphrase, accountIndex };

    return {
        accountId,
        privateStoragePasswordProvider: () => password,
        ensureFacade: async () => { await getOrBuildWalletFacade(accountId, facadeArgs); }
    };
}

// ---- Determinism helpers --------------------------------------------------

/** Storage id derived from the viewing key with HMAC-SHA256. */
export function deriveAccountId(viewingKey: string): string {
    return crypto.createHmac('sha256', ACCOUNT_ID_LABEL).update(viewingKey).digest('hex');
}

/** Storage password derived from the viewing key. It uses its own label, so it never equals the account id. */
export function deriveStoragePassword(viewingKey: string): string {
    return crypto.createHmac('sha256', PRIVATE_STATE_PASSWORD_LABEL).update(viewingKey).digest('hex');
}

// ---- One account per viewing key ------------------------------------------

async function isAccountStored(db: DbRunner, accountId: string): Promise<boolean> {
    const reads = [
        () => db.run(SELECT.one.from(AccountKeys).columns('accountId').where({ accountId })),
        () => db.run(SELECT.one.from(PrivateStates).columns('accountId').where({ accountId })),
        () => db.run(SELECT.one.from(ContractSigningKeys).columns('accountId').where({ accountId })),
        () => db.run(SELECT.one.from(WalletSyncStates).columns('accountId').where({ accountId }))
    ];
    for (const read of reads) {
        if (await read()) return true;
    }
    return false;
}

/** Spellings of a viewing key that an account may still be stored under: the one the caller sent, and upper case. */
export function otherSpellings(viewingKey: string, sent?: string): string[] {
    const canonical = bareHex(viewingKey);
    const spellings = [sent?.replace(/^0x/i, ''), canonical.toUpperCase()];
    return [...new Set(spellings.filter((s): s is string => !!s && s !== canonical))];
}

/** The sessions whose stored viewing key has this spelling. */
export async function sessionsHolding(db: DbRunner, spelling: string): Promise<string[]> {
    const rows: Array<Pick<WalletSession, 'sessionId'>> = await db.run(SELECT.from(WalletSessions).columns('sessionId')
        .where({ viewingKeyHash: hashViewingKey(spelling), encryptedViewingKey: { '!=': null } })) ?? [];
    return rows.map(r => String(r.sessionId));
}

/** Moves what is stored under another spelling of a viewing key to the account of its lowercase spelling. Null when nothing is stored.
 *  Run it in one transaction. If that does not commit, call `forgetAccountKeys`. */
export async function moveAccountOfSpelling(db: DbRunner, ring: KeyRing, spelling: string): Promise<{ moved: number; left: number } | null> {
    const canonical = bareHex(spelling);
    const from = deriveAccountId(spelling);
    if (spelling === canonical || !await isAccountStored(db, from)) return null;
    const to = deriveAccountId(canonical);
    const fromPassword = deriveStoragePassword(spelling);
    const fromDek = await resolveAccountDek({ db, ring, accountId: from, storagePassword: fromPassword, create: false, readOnly: true });
    const toDek = await resolveAccountDek({ db, ring, accountId: to, storagePassword: deriveStoragePassword(canonical) });
    if (!toDek) throw new Error('the account key of the lowercase spelling could not be created');
    try {
        const rows = await movePrivateRows(db, {
            accountId: from,
            password: fromDek ? privateStatePasswordFromDek(fromDek, from) : undefined
        }, { accountId: to, password: privateStatePasswordFromDek(toDek, to) });
        await moveSyncState(db,
            { accountId: from, dekPassphrase: fromDek ? syncStatePassphraseFromDek(fromDek, from) : undefined },
            { accountId: to, dekPassphrase: syncStatePassphraseFromDek(toDek, to) });
        // Rows left behind are still encrypted with the old account's key.
        if (rows.left === 0) await dropAccountDek(db, from);
        return rows;
    } finally {
        fromDek?.fill(0);
        toDek.fill(0);
        evictAccountDek(from);
    }
}

/** Moves the accounts stored under other spellings of this key to its account. Refuses while an open session holds one of them. */
export async function adoptFormerSpellings(db: DbRunner, ring: KeyRing, viewingKey: string, sent?: string): Promise<{ moved: number; left: number } | null> {
    const found: Array<{ moved: number; left: number }> = [];
    for (const spelling of otherSpellings(viewingKey, sent)) {
        if ((await sessionsHolding(db, spelling)).length) {
            throw new NightgateError('ACCOUNT_MOVE_BLOCKED',
                'An open session holds this wallet under another spelling of its viewing key. Close that session, then connect again.');
        }
        const rows = await moveAccountOfSpelling(db, ring, spelling);
        if (rows) found.push(rows);
    }
    if (!found.length) return null;
    return { moved: found.reduce((n, r) => n + r.moved, 0), left: found.reduce((n, r) => n + r.left, 0) };
}

/** Drops the cached keys of a viewing key's account. Call it when the transaction that created or moved them did not commit. */
export async function forgetAccountKeys(viewingKey: string): Promise<void> {
    const accountId = deriveAccountId(bareHex(viewingKey));
    evictAccountDek(accountId);
    await evictEncryptionKey(accountId);
}

// ---- Values derived from the seed -----------------------------------------

// The seed of a live session always derives the same account, so a derived value holds until the session closes.
const sessionDerivations = new Map<string, Map<string, string>>();

export interface SessionSeedOptions {
    sessionId: string;
    db?: DbRunner;
    expectedUserId?: string;
    encryptionKey?: Buffer | KeyRing;
}
export type AttesterIdForSessionOptions = SessionSeedOptions;

type SeedSession = WalletSession & { encryptedSeedKey: string };

/** The session row when it is active, unexpired, holds a seed and belongs to `expectedUserId`. */
async function loadSeedSession(opts: SessionSeedOptions): Promise<SeedSession> {
    const db = opts.db ?? await cds.connect.to('db');
    const where: Record<string, unknown> = { sessionId: opts.sessionId, isActive: true };
    if (opts.expectedUserId) where.userId = opts.expectedUserId;
    const session = await db.run(SELECT.one.from(WalletSessions).where(where));
    if (!session || isSessionExpired(opts.sessionId, session.expiresAt) || !session.encryptedSeedKey) {
        throw new SessionNotFoundError(opts.sessionId);
    }
    return { ...session, encryptedSeedKey: session.encryptedSeedKey };
}

/** Runs `fn` with the session's HD role seeds and wipes them afterwards. The session must hold a seed. */
export async function withSessionRoleSeeds<T>(opts: SessionSeedOptions, fn: (roleSeeds: RoleSeeds) => T | Promise<T>): Promise<T> {
    return withRoleSeedsOf(await loadSeedSession(opts), opts.encryptionKey, fn);
}

async function withRoleSeedsOf<T>(session: SeedSession, encryptionKey: Buffer | KeyRing | undefined, fn: (roleSeeds: RoleSeeds) => T | Promise<T>): Promise<T> {
    let seedHex: string;
    try {
        seedHex = decrypt(session.encryptedSeedKey, encryptionKey ?? getEncryptionKey(), walletSessionSeedBinding(session.sessionId));
    } catch {
        throw new SessionNotFoundError(session.sessionId);
    }
    const seed = Buffer.from(seedHex, 'hex');
    let roleSeeds: RoleSeeds | undefined;
    try {
        roleSeeds = await deriveRoleSeeds(seed, session.accountIndex ?? 0);
        return await fn(roleSeeds);
    } finally {
        seed.fill(0);
        wipeRoleSeeds(roleSeeds);
    }
}

/** The value `derive` computes from the session's role seeds, kept per session under `name`. Every call checks the session first. */
export async function derivedForSession(opts: SessionSeedOptions, name: string, derive: (roleSeeds: RoleSeeds) => string | Promise<string>): Promise<string> {
    const session = await loadSeedSession(opts);
    const known = sessionDerivations.get(session.sessionId)?.get(name);
    if (known !== undefined) return known;
    const value = await withRoleSeedsOf(session, opts.encryptionKey, derive);
    const values = sessionDerivations.get(session.sessionId) ?? new Map<string, string>();
    values.set(name, value);
    sessionDerivations.set(session.sessionId, values);
    return value;
}

/** Drops the values derived for these sessions. */
export function forgetSessionDerivations(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) sessionDerivations.delete(sessionId);
}

/** The session's attester id in the vault contract, as `caller_id()` returns it. */
export async function attesterIdForSession(opts: AttesterIdForSessionOptions): Promise<string> {
    return derivedForSession(opts, 'attesterId', roleSeeds => deriveAttesterId(roleSeeds.zswap));
}

export function __resetSessionDerivationsForTests(): void {
    sessionDerivations.clear();
}
