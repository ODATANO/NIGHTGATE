// Stores a contract's private state in the CAP database instead of the SDK's LevelDB store.
// One instance serves one account, its contracts are reached through `forContract`.

import type { SuperJSON } from 'superjson';
import cds from '@sap/cds';
import { StorageEncryption, extractEncryptedComponents, stableSalt } from '../utils/storage-encryption';
import { readStoredSigningKey, type SigningKey } from '../utils/export-file';
import { DEK_SCHEME } from '../submission/account-keys';
import { PrivateStates, ContractSigningKeys, type PrivateState, type ContractSigningKey } from '#cds-models/midnight';
import type { DbRunner } from '../utils/db-types';
import { bareHex } from '../utils/hex-patterns';
import type { ContractPrivateStates, PrivateStateId, PrivateStateProvider } from '@midnightntwrk/midnight-js-types';

const { SELECT, INSERT, UPDATE, DELETE } = cds.ql;

type ContractAddress = string;

let codec: Promise<SuperJSON> | undefined;

/** The serializer midnight-js uses for private state, with its rule for a Buffer. It keeps big integers and bytes, which plain JSON does not. */
function stateCodec(): Promise<SuperJSON> {
    codec ??= import('superjson').then(({ SuperJSON: Codec }) => {
        const own = new Codec();
        own.registerCustom<Buffer, string>({
            isApplicable: (v): v is Buffer => v instanceof Buffer,
            serialize: v => v.toString('hex'),
            deserialize: v => Buffer.from(v, 'hex')
        }, 'buffer');
        return own;
    });
    return codec;
}

// A stored state is this prefix plus the serializer's text. A row without it is plain JSON from an older version.
const STATE_PREFIX = 'sj1:';

async function encodeState(state: unknown): Promise<string> {
    return STATE_PREFIX + (await stateCodec()).stringify(state);
}

async function decodeState(stored: string): Promise<unknown> {
    return stored.startsWith(STATE_PREFIX) ? (await stateCodec()).parse(stored.slice(STATE_PREFIX.length)) : JSON.parse(stored);
}

/** The interface of midnight-js asks for export and import. This store moves no state and no key in or out. */
function noExchange(method: string): never {
    throw new Error(`private-state '${method}' is not available: this store has no export and no import`);
}

export interface CapDbPrivateStateProviderConfig {
    accountId: string;
    /** The account's storage password. Every row is written with it. */
    privateStoragePasswordProvider: () => Promise<string> | string;
    db?: DbRunner;
}

const PRIVATE_STATE_SALT_LABEL = 'nightgate-private-state-salt-v1';

export function privateStateStableSalt(accountId: string, password: string): Buffer {
    return stableSalt(accountId, password, PRIVATE_STATE_SALT_LABEL);
}

/** The account whose rows move, and its password. Without a password nothing can be read, and every row stays. */
export interface PrivateRowsSource { accountId: string; password?: string }

/** Moves an account's private states and signing keys to another account and encrypts them with its password.
 *  A row the target already has stays, and so does a row that cannot be read. Returns how many rows moved and stayed. */
export async function movePrivateRows(
    db: DbRunner, from: PrivateRowsSource, to: { accountId: string; password: string }
): Promise<{ moved: number; left: number }> {
    let reader: Promise<StorageEncryption> | undefined;
    let writer: Promise<StorageEncryption> | undefined;
    const rewritten = async (ciphertext: string | null | undefined): Promise<string | null> => {
        if (!ciphertext) return null;
        let salt: Buffer;
        try { salt = extractEncryptedComponents(Buffer.from(ciphertext, 'base64')).salt; } catch { return null; }
        const password = from.password;
        if (!password || !privateStateStableSalt(from.accountId, password).equals(salt)) return null;
        reader ??= StorageEncryption.createAsync(password, salt);
        let plain: string;
        try { plain = (await reader).decrypt(ciphertext); } catch { return null; }
        writer ??= StorageEncryption.createAsync(to.password, privateStateStableSalt(to.accountId, to.password));
        return (await writer).encrypt(plain);
    };
    let moved = 0;
    let left = 0;
    const move = async (ciphertext: string | null | undefined, taken: unknown, insert: (fresh: string) => unknown, remove: () => unknown): Promise<void> => {
        const fresh = taken ? null : await rewritten(ciphertext);
        if (fresh === null) { left++; return; }
        await insert(fresh);
        await remove();
        moved++;
    };
    try {
        const states: PrivateState[] = await db.run(SELECT.from(PrivateStates).where({ accountId: from.accountId })) ?? [];
        for (const row of states) {
            const key = { contractAddress: row.contractAddress, privateStateId: row.privateStateId };
            await move(
                row.ciphertext,
                await db.run(SELECT.one.from(PrivateStates).columns('accountId').where({ accountId: to.accountId, ...key })),
                fresh => db.run(INSERT.into(PrivateStates).entries({ ...row, accountId: to.accountId, ciphertext: fresh, keyScheme: DEK_SCHEME })),
                () => db.run(DELETE.from(PrivateStates).where({ accountId: from.accountId, ...key })));
        }
        const keys: ContractSigningKey[] = await db.run(SELECT.from(ContractSigningKeys).where({ accountId: from.accountId })) ?? [];
        for (const row of keys) {
            const key = { contractAddress: row.contractAddress };
            await move(
                row.ciphertext,
                await db.run(SELECT.one.from(ContractSigningKeys).columns('accountId').where({ accountId: to.accountId, ...key })),
                fresh => db.run(INSERT.into(ContractSigningKeys).entries({ ...row, accountId: to.accountId, ciphertext: fresh, keyScheme: DEK_SCHEME })),
                () => db.run(DELETE.from(ContractSigningKeys).where({ accountId: from.accountId, ...key })));
        }
    } finally {
        for (const key of [reader, writer]) void key?.then(k => k.clear(), () => undefined);
    }
    return { moved, left };
}

export class CapDbPrivateStateProvider<PSI extends PrivateStateId = PrivateStateId, PS = unknown> implements PrivateStateProvider<PSI, PS> {
    private db: DbRunner | undefined;
    private encryptionPromise: Promise<StorageEncryption> | undefined;

    constructor(private readonly config: CapDbPrivateStateProviderConfig) {
        if (!config.accountId) throw new Error('accountId is required');
        if (!config.privateStoragePasswordProvider) throw new Error('privateStoragePasswordProvider is required');
        if (config.db) this.db = config.db;
    }

    /** Rows are keyed by the address in lowercase hex without `0x`, the form the SDK's providers report. */
    forContract(given: ContractAddress): ContractPrivateStates<PSI, PS> {
        const contractAddress = bareHex(given);
        if (!contractAddress) throw new Error('Contract address must not be empty');
        return {
            contractAddress,
            set: (privateStateId, state) => this.set(contractAddress, privateStateId, state),
            get: (privateStateId) => this.get(contractAddress, privateStateId),
            remove: (privateStateId) => this.remove(contractAddress, privateStateId),
            clear: () => this.clear(contractAddress),
            exportPrivateStates: () => noExchange('exportPrivateStates'),
            importPrivateStates: () => noExchange('importPrivateStates')
        };
    }

    async clearAll(): Promise<void> {
        const db = await this.getDb();
        await db.run(DELETE.from(PrivateStates).where({ accountId: this.config.accountId }));
    }

    private async set(contractAddress: ContractAddress, privateStateId: PSI, state: PS): Promise<void> {
        const enc = await this.getEncryption();
        const ciphertext = enc.encrypt(await encodeState(state));
        await this.upsert(PrivateStates, { contractAddress, privateStateId }, ciphertext);
    }

    private async get(contractAddress: ContractAddress, privateStateId: PSI): Promise<PS | null> {
        const db = await this.getDb();
        const row = await db.run(
            SELECT.one.from(PrivateStates).where({
                accountId: this.config.accountId,
                contractAddress,
                privateStateId
            })
        );
        if (!row) return null;
        const stored = await this.decryptStored(row.ciphertext);
        return await decodeState(stored) as PS;
    }

    private async remove(contractAddress: ContractAddress, privateStateId: PSI): Promise<void> {
        const db = await this.getDb();
        await db.run(
            DELETE.from(PrivateStates).where({
                accountId: this.config.accountId,
                contractAddress,
                privateStateId
            })
        );
    }

    private async clear(contractAddress: ContractAddress): Promise<void> {
        const db = await this.getDb();
        await db.run(
            DELETE.from(PrivateStates).where({ accountId: this.config.accountId, contractAddress })
        );
    }

    async setSigningKey(address: ContractAddress, signingKey: SigningKey): Promise<void> {
        const enc = await this.getEncryption();
        const ciphertext = enc.encrypt(JSON.stringify(signingKey));
        await this.upsert(ContractSigningKeys, { contractAddress: bareHex(address) }, ciphertext);
    }

    async getSigningKey(address: ContractAddress): Promise<SigningKey | null> {
        const db = await this.getDb();
        const row = await db.run(
            SELECT.one.from(ContractSigningKeys).where({
                accountId: this.config.accountId,
                contractAddress: bareHex(address)
            })
        );
        if (!row) return null;
        return readStoredSigningKey(await this.decryptStored(row.ciphertext), address);
    }

    async removeSigningKey(address: ContractAddress): Promise<void> {
        const db = await this.getDb();
        await db.run(
            DELETE.from(ContractSigningKeys).where({
                accountId: this.config.accountId,
                contractAddress: bareHex(address)
            })
        );
    }

    async clearSigningKeys(): Promise<void> {
        const db = await this.getDb();
        await db.run(
            DELETE.from(ContractSigningKeys).where({ accountId: this.config.accountId })
        );
    }

    exportSigningKeys(): never {
        return noExchange('exportSigningKeys');
    }

    importSigningKeys(): never {
        return noExchange('importSigningKeys');
    }

    private async getDb(): Promise<DbRunner> {
        if (this.db) return this.db;
        this.db = await cds.connect.to('db');
        return this.db;
    }

    private async getStoragePassword(): Promise<string> {
        const pw = await this.config.privateStoragePasswordProvider();
        if (typeof pw !== 'string' || pw.length < 16) {
            throw new Error('Private storage password must be a string of at least 16 characters');
        }
        return pw;
    }

    /** Fixed salt, because each submission has its own provider and must read what another wrote.
     *  The key is derived off the event loop: this runs on the server thread for every submission. */
    private getEncryption(): Promise<StorageEncryption> {
        if (!this.encryptionPromise) {
            this.encryptionPromise = this.getStoragePassword().then(pw =>
                StorageEncryption.createAsync(pw, this.deriveStableSalt(pw)));
        }
        return this.encryptionPromise;
    }

    private deriveStableSalt(password: string): Buffer {
        return privateStateStableSalt(this.config.accountId, password);
    }

    private async decryptStored(ciphertext: string): Promise<string> {
        return (await this.getEncryption()).decrypt(ciphertext);
    }

    private upsert(entity: typeof PrivateStates, key: { contractAddress: string; privateStateId: string }, ciphertext: string): Promise<void>;
    private upsert(entity: typeof ContractSigningKeys, key: { contractAddress: string }, ciphertext: string): Promise<void>;
    private async upsert(entity: typeof PrivateStates | typeof ContractSigningKeys, key: { contractAddress: string; privateStateId?: string }, ciphertext: string): Promise<void> {
        const db = await this.getDb();
        const now = new Date().toISOString();
        const row = { accountId: this.config.accountId, ...key };
        const written = { ciphertext, keyScheme: DEK_SCHEME, updatedAt: now };
        if (await db.run(SELECT.one.from(entity).where(row))) {
            await db.run(UPDATE.entity(entity).set(written).where(row));
        } else {
            await db.run(INSERT.into(entity).entries({ ...row, ...written, createdAt: now }));
        }
    }
}
