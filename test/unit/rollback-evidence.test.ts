/** A rollback in srv/crawler/rollback.ts undoes what the indexer confirmer recorded at or above the fork height, in its own transaction.
 *  Jobs are matched by block height. Job txId, job txHash and the indexed extrinsic hash are three different values here.
 *  crawler-orchestration.test.ts covers the chain rows. */

import cds from '@sap/cds';
import { inTransaction, readSyncState, seedBlock, seedTransaction, setSyncState } from '../fixtures/chain-rows';
import { rollbackIndexedDataFromHeight } from '../../srv/crawler/rollback';
import type { DbRunner } from '../../srv/utils/db-types';
import { jobRows } from '../fixtures/job-rows';
import {
    Blocks, Transactions, PendingSubmissions, BackgroundJobs, Documents, UnshieldedUtxos, type BackgroundJob, type PendingSubmission, type Transaction
} from '#cds-models/midnight';

cds.test(__dirname + '/../..');

let db: cds.DatabaseService;

async function seedSubmission(ID: string, txId: string, status: PendingSubmission['status'], confirmedAt?: number, extra: Partial<PendingSubmission> = {}): Promise<void> {
    await db.run(cds.ql.INSERT.into(PendingSubmissions).entries({
        ID, txId, status, actionType: 'CALL', submittedAt: new Date().toISOString(),
        finalizedAt: status === 'finalized' ? new Date().toISOString() : null,
        blockHeight: confirmedAt ?? null,
        blockHash: confirmedAt != null ? `0xblock${confirmedAt}` : null,
        txHash: confirmedAt != null ? `0xindexer-${ID}` : null,
        ...extra
    }));
}

async function seedJob(ID: string, patch: Partial<BackgroundJob>): Promise<void> {
    await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows({
        ID, kind: 'submitContractCall', sessionId: 'sess-1', status: 'succeeded', chainStatus: 'success',
        chainFinalizedAt: new Date().toISOString(), ...patch
    })));
}

beforeAll(async () => {
    await cds.connect.to('db');
    db = cds.db;
});

beforeEach(async () => {
    for (const t of [Documents, BackgroundJobs, PendingSubmissions, Transactions, Blocks]) await db.run(cds.ql.DELETE.from(t));
    await setSyncState(db, { syncStatus: 'synced', lastIndexedHeight: 11 });
});

describe('rollbackIndexedDataFromHeight: submission evidence', () => {
    it('returns submissions and jobs confirmed at or above the fork height to their pre-inclusion state, by block height only', async () => {
        const b9 = await seedBlock(db, 9, { hash: '0x9' });
        const b10 = await seedBlock(db, 10, { hash: '0x10' });
        // The crawler's rows carry extrinsic hashes that match NOTHING a job stores.
        await seedTransaction(db, b9, { extrinsicHash: '0xextrinsic-keep' });
        await seedTransaction(db, b10, { extrinsicHash: '0xextrinsic-gone' });
        await seedTransaction(db, b10, { extrinsicHash: '0xextrinsic-failed', indexInBlock: 1 });
        // Ledger identifiers (what jobs and attempt rows store), confirmed by the indexer at a height.
        await seedSubmission('sub-keep', '00idkeep', 'finalized', 9);
        await seedSubmission('sub-gone', '00idgone', 'finalized', 10);
        await seedSubmission('sub-gone-included', '00idinc', 'included', 11);
        await seedSubmission('sub-unconfirmed', '00idopen', 'included');        // no evidence yet: untouched
        await seedSubmission('sub-failed', '00idfailed', 'failed');             // rejected before the mempool: no height, stays rejected
        await seedSubmission('sub-chain-failed', '00idchainfailed', 'failed', 10, { errorCode: 'CHAIN_EXECUTION_FAILED', errorMessage: 'contract call did not apply' });
        await seedJob('job-keep', { txId: '00idkeep', blockHeight: 9, blockHash: '0xblock9' });
        await seedJob('job-gone', { txId: '00idgone', blockHeight: 10, blockHash: '0xblock10', txHash: '0xindexer-gone' });
        await seedJob('job-chain-failed', { txId: '00idfailed', status: 'failed', chainStatus: 'failure', errorCode: 'CHAIN_EXECUTION_FAILED',
            errorMessage: 'Transaction 00idfailed is on-chain but its contract call did not apply', finishedAt: new Date().toISOString(),
            blockHeight: 10
        });
        await seedJob('job-unconfirmed', { txId: '00idopen', chainStatus: 'pending', chainFinalizedAt: null });
        await seedJob('job-other-failure', { txId: '00idgone', status: 'failed', chainStatus: null, errorCode: 'TIMEOUT', blockHeight: 10 });
        await db.run(cds.ql.INSERT.into(Documents).entries({
            ID: 'doc-1', payloadHash: 'ab'.repeat(32), anchoredTxHash: '00idgone', anchoredAt: new Date().toISOString()
        }));

        const result = await db.tx((tx) => rollbackIndexedDataFromHeight(tx, 10, { syncStatus: 'syncing' }));
        expect(result).toMatchObject({ blocksRolledBack: 1, transactionsRolledBack: 2, submissionsReverted: 3, jobsReverted: 2, reorgGeneration: 1 });
        expect(Number((await readSyncState(db)).reorgGeneration)).toBe(1);

        const subs = Object.fromEntries((await db.run(cds.ql.SELECT.from(PendingSubmissions))).map((r) => [r.ID, r]));
        expect(subs['sub-keep']).toMatchObject({ status: 'finalized', blockHeight: '9' });
        expect(subs['sub-gone']).toMatchObject({ status: 'pending', txId: '00idgone', txHash: '0xindexer-sub-gone', finalizedAt: null, blockHeight: null, blockHash: null });
        expect(subs['sub-gone-included']).toMatchObject({ status: 'pending', blockHeight: null });
        expect(subs['sub-unconfirmed']).toMatchObject({ status: 'included' });
        expect(subs['sub-failed']).toMatchObject({ status: 'failed' });
        // A chain-proven execution failure is inclusion evidence: back to pending with the job.
        expect(subs['sub-chain-failed']).toMatchObject({ status: 'pending', errorCode: null, errorMessage: null, blockHeight: null });

        const jobs = Object.fromEntries((await db.run(cds.ql.SELECT.from(BackgroundJobs))).map((r) => [r.ID, r]));
        expect(jobs['job-keep']).toMatchObject({ status: 'succeeded', chainStatus: 'success', blockHeight: '9' });
        expect(jobs['job-gone']).toMatchObject({ status: 'succeeded', chainStatus: 'pending', chainFinalizedAt: null, blockHeight: null, blockHash: null, txId: '00idgone', txHash: '0xindexer-gone' });
        expect(jobs['job-chain-failed']).toMatchObject({
            status: 'reconciliation_required', chainStatus: 'pending', errorCode: null, errorMessage: null, finishedAt: null, blockHeight: null
        });
        expect(jobs['job-unconfirmed']).toMatchObject({ status: 'succeeded', chainStatus: 'pending' });
        expect(jobs['job-other-failure']).toMatchObject({ status: 'failed', errorCode: 'TIMEOUT' });

        // The anchoring hash names the submitted transaction, not its inclusion: it stays.
        const doc = await db.run(cds.ql.SELECT.one.from(Documents).where({ ID: 'doc-1' }));
        expect(doc?.anchoredTxHash).toBe('00idgone');
    });

    it('reverts confirmed evidence at the height even when no local block is indexed there (crawler off, manual reindex)', async () => {
        await seedSubmission('sub-x', '00idx', 'finalized', 12);
        await seedJob('job-x', { txId: '00idx', blockHeight: 12 });
        const result = await db.tx((tx) => rollbackIndexedDataFromHeight(tx, 10, { syncStatus: 'stopped' }));
        expect(result).toMatchObject({ blocksRolledBack: 0, submissionsReverted: 1, jobsReverted: 1 });
        expect((await db.run(cds.ql.SELECT.one.from(BackgroundJobs).where({ ID: 'job-x' })))?.chainStatus).toBe('pending');
    });

    it('raises the reorg generation once, as the first write of the rollback, so the confirmer lock waits on it', async () => {
        const b10 = await seedBlock(db, 10, { hash: '0x10' });
        await seedTransaction(db, b10, { extrinsicHash: '0xgone' });
        await seedSubmission('sub-w', '00idwrite', 'finalized', 10);
        const before = Number((await readSyncState(db)).reorgGeneration ?? 0);
        const writes: string[] = [];
        await db.tx((tx) => rollbackIndexedDataFromHeight({
            run: (query: any) => {
                const write = typeof query === 'string' ? /^\s*(UPDATE|INSERT|DELETE)\b/i.exec(query)?.[1] : ['UPDATE', 'INSERT', 'UPSERT', 'DELETE'].find(k => k in query);
                if (write) writes.push(typeof query === 'string' ? query : write);
                return tx.run(query);
            }
        } as unknown as DbRunner, 10, { syncStatus: 'syncing' }));
        expect(writes[0]).toMatch(/SET reorgGeneration = COALESCE\(reorgGeneration, 0\) \+ 1/);
        expect(writes.filter(w => /reorgGeneration/.test(w))).toHaveLength(1);
        expect(writes.length).toBeGreaterThan(2);
        expect(Number((await readSyncState(db)).reorgGeneration)).toBe(before + 1);
    });

    it('reports zero reverts when nothing was confirmed at or above the fork height', async () => {
        const b10 = await seedBlock(db, 10, { hash: '0x10' });
        await seedTransaction(db, b10, { extrinsicHash: '0xforeign' });
        await seedSubmission('sub-x', '00idelsewhere', 'finalized', 9);
        const result = await db.tx((tx) => rollbackIndexedDataFromHeight(tx, 10, { syncStatus: 'syncing' }));
        expect(result).toMatchObject({ blocksRolledBack: 1, submissionsReverted: 0, jobsReverted: 0 });
        expect((await db.run(cds.ql.SELECT.one.from(PendingSubmissions).where({ ID: 'sub-x' })))?.status).toBe('finalized');
    });

    it('reports zero reverts when there is nothing to roll back', async () => {
        const result = await db.tx((tx) => rollbackIndexedDataFromHeight(tx, 10, { syncStatus: 'stopped' }));
        expect(result).toMatchObject({ blocksRolledBack: 0, submissionsReverted: 0, jobsReverted: 0 });
    });

    it('rolls back more blocks and transactions than one IN list holds', async () => {
        const count = 5_003; // more than one 5000-id chunk
        const blocks = Array.from({ length: count }, (_, i) => ({
            ID: cds.utils.uuid(), hash: `0xb${i}`, height: 10 + i, protocolVersion: 1, timestamp: 1_700_000_000 + i, stateRoot: '0xabcd'
        }));
        const txs = blocks.map((b, i): Partial<Transaction> => ({
            ID: cds.utils.uuid(), blockHeight: b.height, indexInBlock: 0, extrinsicHash: `0xt${i}`, protocolVersion: 1, transactionType: 'REGULAR', block_ID: b.ID
        }));
        await db.run(cds.ql.INSERT.into(Blocks).entries(blocks));
        await db.run(cds.ql.INSERT.into(Transactions).entries(txs));
        const survivor = await seedTransaction(db, await seedBlock(db, 9, { hash: '0x9' }), { extrinsicHash: '0xkeep' });
        const utxo = { owner: 'addr', tokenType: '00', value: '1', outputIndex: 0, initialNonce: '00' };
        // Created below the fork, spent in the last chunk: survives unspent.
        await db.run(cds.ql.INSERT.into(UnshieldedUtxos).entries({
            ID: 'u-keep', ...(await inTransaction(db, survivor)), ...utxo, intentHash: 'aa', createdAtTransaction_ID: survivor, spentAtTransaction_ID: txs[count - 1].ID
        }));

        const result = await db.tx((tx) => rollbackIndexedDataFromHeight(tx, 10, { syncStatus: 'stopped' }));

        expect(result).toMatchObject({ blocksRolledBack: count, transactionsRolledBack: count });
        expect(await db.run(cds.ql.SELECT.from(Blocks))).toHaveLength(1);
        expect(await db.run(cds.ql.SELECT.from(Transactions))).toHaveLength(1);
        expect((await db.run(cds.ql.SELECT.one.from(UnshieldedUtxos).where({ ID: 'u-keep' })))?.spentAtTransaction_ID).toBeNull();
    });
});
