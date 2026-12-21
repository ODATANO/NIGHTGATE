import cds from '@sap/cds';
import { Blocks, SyncState, SyncState_, Transactions, type Block, type Transaction } from '#cds-models/midnight';
import type { DbRunner } from '../../srv/utils/db-types';
import { bareHex } from '../../srv/utils/hex-patterns';

/** The tables the crawler writes, children before parents, as a rollback deletes them. */
export const CHAIN_TABLES = [
    'midnight.ContractBalances', 'midnight.TransactionSegments', 'midnight.ContractActions', 'midnight.UnshieldedUtxos',
    'midnight.ZswapLedgerEvents', 'midnight.DustLedgerEvents', 'midnight.TransactionFees', 'midnight.TransactionResults',
    'midnight.TransactionIdentifiers', 'midnight.Transactions', 'midnight.Blocks',
    'midnight.ContractStates', 'midnight.NightBalances', 'midnight.ReorgLog'
] as const;

export async function clearChainTables(db: DbRunner): Promise<void> {
    for (const table of CHAIN_TABLES) await db.run(cds.ql.DELETE.from(table));
}

/** Inserts a block and returns its ID. A `hash` in the node's spelling is stored without `0x`, as the crawler stores it. */
export async function seedBlock(db: DbRunner, height: number, row: Partial<Block> = {}): Promise<string> {
    const ID = cds.utils.uuid();
    await db.run(cds.ql.INSERT.into(Blocks).entries({
        ID, height, protocolVersion: 1, timestamp: 1_700_000_000 + height, stateRoot: 'abcd', ...row, hash: bareHex(row.hash ?? `block${height}`)
    }));
    return ID;
}

/** Inserts a transaction of the block and returns its ID. It takes the next free position in the block unless `row` names one. */
export async function seedTransaction(db: DbRunner, blockId: string, row: Partial<Transaction> = {}): Promise<string> {
    const ID = cds.utils.uuid();
    const inBlockSoFar = await db.run(cds.ql.SELECT.from(Transactions).columns('ID').where({ block_ID: blockId }));
    await db.run(cds.ql.INSERT.into(Transactions).entries({
        ID,
        ...(await inBlock(db, blockId)),
        indexInBlock: inBlockSoFar.length,
        extrinsicHash: `tx-${ID.slice(0, 8)}`,
        protocolVersion: 1,
        transactionType: 'REGULAR',
        block_ID: blockId,
        ...row
    }));
    return ID;
}

/** Replaces the SyncState row by one with `fields`. */
export async function setSyncState(db: DbRunner, fields: Partial<SyncState> = {}): Promise<void> {
    await db.run(cds.ql.DELETE.from(SyncState_));
    await db.run(cds.ql.INSERT.into(SyncState).entries({ ID: 'SINGLETON', ...fields }));
}

export async function readSyncState(db: DbRunner): Promise<SyncState> {
    const row = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
    if (!row) throw new Error('no SyncState row');
    return row;
}

/** The position column of a transaction row in a test: the height of its block, as the crawler sets it. */
export async function inBlock(db: DbRunner, blockId: string): Promise<{ blockHeight: number }> {
    const block = await db.run(cds.ql.SELECT.one.from(Blocks).columns('height').where({ ID: blockId }));
    return { blockHeight: Number(block?.height ?? 0) };
}

/** The position columns of an action or UTXO row in a test: those of its transaction, as the crawler sets them. */
export async function inTransaction(db: DbRunner, txId: string): Promise<{ blockHeight: number; indexInBlock: number }> {
    const tx = await db.run(cds.ql.SELECT.one.from(Transactions).columns('blockHeight', 'indexInBlock').where({ ID: txId }));
    return { blockHeight: Number(tx?.blockHeight ?? 0), indexInBlock: Number(tx?.indexInBlock ?? 0) };
}
