// Extra indexes for frequent queries, created at startup if missing. CDS only creates keys and unique constraints.
// HANA is skipped because its own deployer manages indexes.
import { errorMessage } from './errors';
import type cds from '@sap/cds';
import type { DbRunner } from './db-types';

export interface IndexSpec {
    name: string;
    table: string;
    columns: string[];
    /** Column list for PostgreSQL, when it differs. SQLite does not accept NULLS FIRST or LAST in an index. */
    postgres?: string;
    unique?: boolean;
    /** The rows the index holds, as a condition. Without it every row. */
    where?: string;
    /** Older indexes this one stands for. They are dropped once it exists. */
    replaces?: readonly string[];
}

export const NIGHTGATE_INDEXES: readonly IndexSpec[] = [
    // One block per height. The crawler stores only finalized blocks, so a second row would be a bug.
    { name: 'ng_blocks_height_unique', table: 'midnight_Blocks', columns: ['height'], unique: true },
    // createdAt can be NULL, so Postgres sorts it DESC NULLS LAST. Only an index in exactly that order serves the read.
    { name: 'ng_blocks_createdat_desc', table: 'midnight_Blocks', columns: ['createdAt DESC'], postgres: 'createdAt DESC NULLS LAST' },
    // Chain order: blockHeight, indexInBlock, then the row's own index. Read forwards such an index gives the newest
    // rows first, read backwards the oldest.
    { name: 'ng_transactions_position', table: 'midnight_Transactions', columns: ['blockHeight DESC', 'indexInBlock DESC'], replaces: ['ng_transactions_createdat_desc'] },
    { name: 'ng_transactions_type_position', table: 'midnight_Transactions', columns: ['txType', 'blockHeight DESC', 'indexInBlock DESC'], replaces: ['ng_transactions_type_createdat'] },
    { name: 'ng_contractactions_position', table: 'midnight_ContractActions', columns: ['blockHeight DESC', 'indexInBlock DESC', 'actionIndex DESC'], replaces: ['ng_contractactions_createdat_desc'] },
    { name: 'ng_transactions_hash_position', table: 'midnight_Transactions', columns: ['extrinsicHash', 'blockHeight DESC', 'indexInBlock DESC'], replaces: ['ng_transactions_hash_createdat'] },
    { name: 'ng_transactions_ledgerhash', table: 'midnight_Transactions', columns: ['txHash'] },
    { name: 'ng_transactions_block', table: 'midnight_Transactions', columns: ['block_ID'] },
    { name: 'ng_transactions_sender', table: 'midnight_Transactions', columns: ['senderAddress'] },
    { name: 'ng_transactions_receiver', table: 'midnight_Transactions', columns: ['receiverAddress'] },
    { name: 'ng_transactionresults_tx', table: 'midnight_TransactionResults', columns: ['transaction_ID'] },
    // The key starts with txId. The decode pass and the rollback delete by transaction.
    { name: 'ng_transactionidentifiers_tx', table: 'midnight_TransactionIdentifiers', columns: ['transaction_ID'] },
    // Used when data from the Midnight indexer is updated or deleted per transaction.
    { name: 'ng_transactionfees_tx', table: 'midnight_TransactionFees', columns: ['transaction_ID'] },
    { name: 'ng_transactionsegments_result', table: 'midnight_TransactionSegments', columns: ['transactionResult_ID'] },
    { name: 'ng_contractbalances_action', table: 'midnight_ContractBalances', columns: ['contractAction_ID'] },
    { name: 'ng_zswapledgerevents_tx', table: 'midnight_ZswapLedgerEvents', columns: ['transaction_ID'] },
    { name: 'ng_dustledgerevents_tx', table: 'midnight_DustLedgerEvents', columns: ['transaction_ID'] },
    { name: 'ng_contractactions_address_position', table: 'midnight_ContractActions', columns: ['contractAddress', 'blockHeight DESC', 'indexInBlock DESC', 'actionIndex DESC'], replaces: ['ng_contractactions_address_createdat'] },
    { name: 'ng_contractactions_tx', table: 'midnight_ContractActions', columns: ['transaction_ID'] },
    { name: 'ng_unshieldedutxos_owner_position', table: 'midnight_UnshieldedUtxos', columns: ['owner', 'blockHeight DESC', 'indexInBlock DESC', 'outputIndex DESC'], replaces: ['ng_unshieldedutxos_owner_createdat'] },
    { name: 'ng_unshieldedutxos_spent_position', table: 'midnight_UnshieldedUtxos', columns: ['spentAtTransaction_ID', 'blockHeight DESC', 'indexInBlock DESC', 'outputIndex DESC'], replaces: ['ng_unshieldedutxos_spent_createdat'] },
    // PostgreSQL takes no order from an index whose first column is only compared with NULL, so the unspent rows get their own.
    { name: 'ng_unshieldedutxos_unspent_position', table: 'midnight_UnshieldedUtxos', columns: ['blockHeight DESC', 'indexInBlock DESC', 'outputIndex DESC'], where: 'spentAtTransaction_ID IS NULL' },
    { name: 'ng_nightbalances_balance_desc', table: 'midnight_NightBalances', columns: ['balance DESC'], postgres: 'balance DESC NULLS LAST' },
    { name: 'ng_unshieldedutxos_created', table: 'midnight_UnshieldedUtxos', columns: ['createdAtTransaction_ID'] },
    { name: 'ng_pendingsubmissions_txid', table: 'midnight_PendingSubmissions', columns: ['txId'], replaces: ['ng_pendingsubmissions_txhash'] },
    { name: 'ng_backgroundjobs_status', table: 'midnight_BackgroundJobs', columns: ['status', 'kind'] },
    { name: 'ng_backgroundjobs_parent', table: 'midnight_BackgroundJobs', columns: ['parentJobId'] },
    { name: 'ng_backgroundjobs_grant', table: 'midnight_BackgroundJobs', columns: ['grantId', 'queuedAt'] }
];

/** The CREATE INDEX statement for one index. Uses the PostgreSQL column list when `kind` is PostgreSQL and one is given. */
export function indexStatement(spec: IndexSpec, kind?: string): string {
    const columns = spec.postgres && kind && /postgres/i.test(kind) ? spec.postgres : spec.columns.join(', ');
    return `CREATE ${spec.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${spec.name} ON ${spec.table} (${columns})${spec.where ? ` WHERE ${spec.where}` : ''}`;
}

/** Creates every missing index. `kind` is the CAP database kind.
 *  A failing index is logged and skipped, and the older indexes it replaces stay. */
export async function ensureIndexes(
    db: DbRunner,
    kind: string | undefined,
    warn: (msg: string) => void = () => undefined
): Promise<number> {
    if (kind && /hana/i.test(kind)) return 0;
    let created = 0;
    for (const spec of NIGHTGATE_INDEXES) {
        try {
            await db.run(indexStatement(spec, kind));
            created++;
        } catch (err) {
            warn(`index ${spec.name} on ${spec.table} not created: ${errorMessage(err)}` +
                (spec.unique ? ` (duplicate ${spec.columns.join(', ')} values in ${spec.table}?)` : ''));
            continue;
        }
        for (const older of spec.replaces ?? []) {
            try {
                await db.run(`DROP INDEX IF EXISTS ${older}`);
            } catch (err) {
                warn(`index ${older} not dropped: ${errorMessage(err)}`);
            }
        }
    }
    return created;
}

/** The tables `cds deploy` creates for the `midnight` entities of a linked model, with their columns. */
export function modelTables(model: cds.linked.LinkedCSN): Array<{ entity: string; table: string; columns: string[] }> {
    const tables: Array<{ entity: string; table: string; columns: string[] }> = [];
    for (const def of model.each<cds.entity>('entity')) {
        // A linked projection also carries `query`.
        if (def.query || !def.name.startsWith('midnight.')) continue;
        if (def['@cds.persistence.skip'] || def['@cds.persistence.exists']) continue;
        const associations = def.associations ?? {};
        const columns = Object.values(def.elements).filter(el => !el.virtual && !(el.name in associations)).map(el => el.name);
        tables.push({ entity: def.name, table: def.name.replace(/\./g, '_'), columns });
    }
    return tables;
}

/** The columns a table has now, in lowercase. Empty when the table is missing or the database is HANA. */
export async function tableColumns(db: DbRunner, kind: string | undefined, table: string): Promise<string[]> {
    if (kind && /hana/i.test(kind)) return [];
    const rows: Array<{ name: unknown }> = await db.run(kind && /postgres/i.test(kind)
        ? `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table.toLowerCase()}'`
        : `SELECT name FROM pragma_table_info('${table}')`);
    return (rows ?? []).map(row => String(row.name).toLowerCase());
}
