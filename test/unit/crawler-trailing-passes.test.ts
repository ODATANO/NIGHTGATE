/** The two passes behind the indexed tip, srv/crawler/LedgerPayloadDecoder.ts and IndexerSupplement.ts, on the in-memory CAP database.
 *  The wasm decode and the indexer call are replaced at their seams. The tests check the rows each pass writes and its cursor. */

import cds from '@sap/cds';
import { clearChainTables, inTransaction, readSyncState, seedBlock, seedTransaction, setSyncState } from '../fixtures/chain-rows';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

// The decode worker's method in production; here the facts are scripted per test.
const decodeLedgerPayload = vi.fn();

import { LedgerPayloadDecoder } from '../../srv/crawler/LedgerPayloadDecoder';
import { IndexerSupplement, RATE_LIMIT_BACKOFF_MS, type IndexerSupplementConfig } from '../../srv/crawler/IndexerSupplement';
import { createIndexerClient, type IndexerClient, type SupplementBlock, type SupplementContractAction } from '../../srv/crawler/indexer-supplement';
import { IndexerHttpError, isIndexerRateLimit } from '../../srv/utils/indexer-graphql';
import { rollbackIndexedDataFromHeight } from '../../srv/crawler/rollback';
import { redecodeFromHeight } from '../../srv/crawler/redecode';
import { capBinaryInput, readCapBinary } from '../../srv/crawler/cap-binary';
import { compact, unsignedExtrinsicBytes } from '../fixtures/node-encoding';
import { WorkerRpcUnansweredError } from '../../srv/midnight/worker-rpc/client';
import { Blocks, Transactions, TransactionResults, TransactionSegments, ContractActions, ContractBalances, UnshieldedUtxos, ZswapLedgerEvents, DustLedgerEvents, SyncState, SyncState_, ContractStates, TransactionIdentifiers, TransactionFees } from '#cds-models/midnight';
import {
    compactStoredContractState, contractStateAt, contractStatePolicy, ledgerParametersAt, IndexerBudgetExhausted, IndexerBehind, type ContractStatePolicy
} from '../../srv/crawler/contract-state';

cds.test(__dirname + '/../..');

const sha256 = (text: string): string => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

const CONTRACT = 'cc'.repeat(32);

let db: cds.DatabaseService;

/** A Midnight pallet extrinsic carrying a ledger payload of `payloadLength` bytes, as `Transactions.raw` holds it. */
function midnightExtrinsicRaw(payloadLength: number): Readable {
    const payload = Array.from({ length: payloadLength }, (_, i) => (i + 1) & 0xff);
    return capBinaryInput(unsignedExtrinsicBytes(5, 0, [...compact(payload.length), ...payload]).toString('base64'));
}

/** An extrinsic with no ledger payload at all (a system inherent). */
const inherentRaw = (): Readable => capBinaryInput(unsignedExtrinsicBytes(1, 0).toString('base64'));

/** An indexer answer in a test. Without `hash` it carries the hash of the indexed block at that height. */
type FakeBlock = Omit<SupplementBlock, 'hash'> & { hash?: string };

/** A fake indexer that fills in the hash of the indexed block where an answer names none. */
function agreeing(client: { fetchBlock: (height: number) => Promise<FakeBlock | null> }): IndexerClient {
    return {
        fetchBlock: async (height: number) => {
            // Read first: a fake may roll the index back while it answers.
            const row = await db.run(cds.ql.SELECT.one.from(Blocks).columns('hash').where({ height }));
            const answer = await client.fetchBlock(height);
            return answer && { ...answer, hash: answer.hash ?? String(row?.hash ?? '').toLowerCase() };
        }
    };
}

/** A supplement pass that asks `client` and checks its answers against the indexed blocks. */
function supplementOn(client: { fetchBlock: (height: number) => Promise<FakeBlock | null> }, config: Partial<IndexerSupplementConfig> = {}): IndexerSupplement {
    return new IndexerSupplement(
        { url: 'http://indexer.invalid', batchSize: 10, intervalMs: 1, lagBlocks: 2, requestTimeoutMs: 100, ...config },
        agreeing(client)
    );
}

/** A supplement pass whose indexer answers `answers` by height, and nothing for any other height. */
function supplementWith(answers: Record<number, FakeBlock>, contractState?: ContractStatePolicy): IndexerSupplement {
    return supplementOn({ fetchBlock: vi.fn(async (height: number) => answers[height] ?? null) }, { contractState });
}

async function identifierRowsOf(txId: string): Promise<string[]> {
    const rows = await db.run(cds.ql.SELECT.from(TransactionIdentifiers).columns('txId').where({ transaction_ID: txId }).orderBy('txId'));
    return rows.map((r) => r.txId);
}

const facts = (over: Record<string, any> = {}) => ({
    identifiers: ['aa', 'bb'],
    contractActions: [],
    zswapInputCount: 1,
    zswapOutputCount: 2,
    zswapTransientCount: 0,
    dustSpendCount: 1,
    dustRegistrationCount: 0,
    dustSpendValue: 42n,
    ...over
});

beforeAll(async () => {
    await cds.connect.to('db');
    db = cds.db;
});

beforeEach(async () => {
    vi.clearAllMocks();
    decodeLedgerPayload.mockReset();
    await clearChainTables(db);
});

describe('LedgerPayloadDecoder', () => {
    async function runDecoder(): Promise<any> {
        const decoder = new LedgerPayloadDecoder({ batchSize: 10, intervalMs: 1, lagBlocks: 2, decode: (bytes: Uint8Array) => decodeLedgerPayload(bytes) });
        await decoder.init(db);
        return decoder.runOnce();
    }

    it('decodes a stored payload onto the transaction and its contract call', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd1' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await db.run(cds.ql.INSERT.into(ContractActions).entries({
            ID: cds.utils.uuid(), ...(await inTransaction(db, txId)), actionIndex: 0, contractAddress: CONTRACT, actionType: 'CALL', transaction_ID: txId
        }));
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });
        decodeLedgerPayload.mockResolvedValue(facts({
            contractActions: [{ address: CONTRACT, entryPoint: 'increment' }]
        }));

        const result = await runDecoder();
        expect(result).toEqual(expect.objectContaining({ decoded: 1, failed: 0, absent: 0 }));

        const tx = await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: txId }));
        expect(tx).toEqual(expect.objectContaining({
            payloadDecode: 'decoded',
            identifiers: JSON.stringify(['aa', 'bb']),
            circuit: 'increment',
            isShielded: true,
            hasProof: true,
            zswapInputCount: 1,
            zswapOutputCount: 2,
            zswapTransientCount: 0,
            dustSpendCount: 1,
            dustRegistrationCount: 0
        }));
        expect(String(tx?.dustConsumed)).toBe('42');

        const action = await db.run(cds.ql.SELECT.one.from(ContractActions).where({ transaction_ID: txId }));
        expect(action?.circuit).toBe('increment');
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(10);
        expect(await identifierRowsOf(txId)).toEqual(['aa', 'bb']);
    });

    it('a replay rewrites the identifier rows instead of doubling them', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd1r' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });
        decodeLedgerPayload.mockResolvedValue(facts());
        await runDecoder();
        decodeLedgerPayload.mockResolvedValue(facts({ identifiers: ['bb', 'cc'] }));
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });
        await runDecoder();
        expect(await identifierRowsOf(txId)).toEqual(['bb', 'cc']);
    });

    it('sets isShielded and hasProof from the decoded payload', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd6' });
        const shielded = await seedTransaction(db, blockId, { indexInBlock: 0, raw: midnightExtrinsicRaw(20) });
        const call = await seedTransaction(db, blockId, { indexInBlock: 1, raw: midnightExtrinsicRaw(21) });
        // A pallet-map flag: the decoded payload overrules it.
        const transfer = await seedTransaction(db, blockId, {
            indexInBlock: 2, raw: midnightExtrinsicRaw(22), isShielded: true, hasProof: true
        });
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });
        const none = { zswapInputCount: 0, zswapOutputCount: 0, zswapTransientCount: 0 };
        decodeLedgerPayload.mockImplementation(async (bytes: Uint8Array) => {
            if (bytes.length === 20) return facts({ zswapInputCount: 0, zswapOutputCount: 1, zswapTransientCount: 0 });
            if (bytes.length === 21) return facts({ ...none, contractActions: [{ address: CONTRACT, entryPoint: 'increment' }] });
            return facts(none);
        });

        expect((await runDecoder()).decoded).toBe(3);

        const read = (ID: string) => db.run(cds.ql.SELECT.one.from(Transactions).where({ ID }));
        expect(await read(shielded)).toEqual(expect.objectContaining({ isShielded: true, hasProof: true }));
        expect(await read(call)).toEqual(expect.objectContaining({ isShielded: false, hasProof: true }));
        expect(await read(transfer)).toEqual(expect.objectContaining({ isShielded: false, hasProof: false }));
    });

    it('replaces the pallet default type of a call-free transaction, and only that', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd7' });
        const swap = await seedTransaction(db, blockId, { indexInBlock: 0, raw: midnightExtrinsicRaw(20), txType: 'contract_call' });
        const transfer = await seedTransaction(db, blockId, { indexInBlock: 1, raw: midnightExtrinsicRaw(21), txType: 'night_transfer' });
        const call = await seedTransaction(db, blockId, { indexInBlock: 2, raw: midnightExtrinsicRaw(22), txType: 'contract_call' });
        const feeOnly = await seedTransaction(db, blockId, { indexInBlock: 3, raw: midnightExtrinsicRaw(23), txType: 'contract_call' });
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });
        const none = { zswapInputCount: 0, zswapOutputCount: 0, zswapTransientCount: 0 };
        decodeLedgerPayload.mockImplementation(async (bytes: Uint8Array) => {
            if (bytes.length === 20) return facts({ zswapInputCount: 2, zswapOutputCount: 2 });
            if (bytes.length === 21) return facts({ zswapInputCount: 1, zswapOutputCount: 1 });
            if (bytes.length === 22) return facts({ ...none, contractActions: [{ address: CONTRACT, entryPoint: 'increment' }] });
            return facts(none);
        });

        expect((await runDecoder()).decoded).toBe(4);

        const typeOf = async (ID: string) => (await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID })))?.txType;
        expect(await typeOf(swap)).toBe('shielded_transfer');
        // the events named it: an unshielded movement with shielded coins next to it stays what it is
        expect(await typeOf(transfer)).toBe('night_transfer');
        expect(await typeOf(call)).toBe('contract_call');
        expect(await typeOf(feeOnly)).toBe('contract_call');
    });

    it('matches several calls on one contract in declaration order', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd2' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        for (const i of [0, 1]) {
            await db.run(cds.ql.INSERT.into(ContractActions).entries({
                ID: cds.utils.uuid(), ...(await inTransaction(db, txId)), actionIndex: i, contractAddress: CONTRACT, actionType: 'CALL', transaction_ID: txId
            }));
        }
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });
        decodeLedgerPayload.mockResolvedValue(facts({
            contractActions: [
                { address: CONTRACT, entryPoint: 'first' },
                { address: CONTRACT, entryPoint: 'second' }
            ]
        }));

        await runDecoder();
        // Paired in action order, not sorted into agreement.
        const entryPoints = (await db.run(cds.ql.SELECT.from(ContractActions).where({ transaction_ID: txId })))
            .sort((a: any, b: any) => a.actionIndex - b.actionIndex)
            .map((a) => a.circuit);
        expect(entryPoints).toEqual(['first', 'second']);
    });

    it('records a transaction without a payload as absent and a failure as failed', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd3' });
        const inherent = await seedTransaction(db, blockId, { indexInBlock: 0, raw: inherentRaw() });
        const broken = await seedTransaction(db, blockId, { indexInBlock: 1, raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });
        decodeLedgerPayload.mockRejectedValue(new Error('no marker combination fits'));

        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            const result = await runDecoder();
            expect(result).toEqual(expect.objectContaining({ absent: 1, failed: 1, decoded: 0 }));
        } finally {
            warn.mockRestore();
        }

        expect((await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: inherent })))?.payloadDecode).toBe('absent');
        const failed = await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: broken }));
        expect(failed?.payloadDecode).toBe('failed');
        // Not decoded means unknown, not "no".
        expect(failed?.isShielded).toBeNull();
        expect(failed?.hasProof).toBeNull();
        // A failed decode still advances the cursor: the pass is not a loop.
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(10);
    });

    it('replays a range when the cursor is reset, whatever the rows decoded to before', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd5' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: null });
        decodeLedgerPayload.mockRejectedValue(new Error('old decoder'));
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            expect((await runDecoder()).failed).toBe(1);
        } finally {
            warn.mockRestore();
        }
        expect((await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: txId })))?.payloadDecode).toBe('failed');

        // A fixed decoder plus a cursor reset has to pick the row up again.
        decodeLedgerPayload.mockReset();
        decodeLedgerPayload.mockResolvedValue(facts());
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: null });
        expect((await runDecoder()).decoded).toBe(1);
        expect((await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: txId })))?.payloadDecode).toBe('decoded');
    });

    it('reaches the first block of an index seeded at startHeight in one pass', async () => {
        await seedBlock(db, 1_400_000, { hash: '0xd6' });
        await setSyncState(db, { lastIndexedHeight: 1_400_010, lastDecodedHeight: null });
        decodeLedgerPayload.mockResolvedValue(facts());
        expect((await runDecoder()).blocks).toBe(1);
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(1_400_000);
    });

    it('a replayed regular row that does not decode goes from "no" to unknown; a system row keeps its no', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xd7' });
        const regular = await seedTransaction(db, blockId, { indexInBlock: 0, raw: midnightExtrinsicRaw(20), isShielded: false, hasProof: false });
        const noPayload = await seedTransaction(db, blockId, { indexInBlock: 1, raw: inherentRaw(), isShielded: false, hasProof: false });
        const system = await seedTransaction(db, blockId, { indexInBlock: 2, transactionType: 'SYSTEM', raw: inherentRaw(), isShielded: false, hasProof: false });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: null });
        decodeLedgerPayload.mockRejectedValue(new Error('does not decode'));
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            await runDecoder();
        } finally {
            warn.mockRestore();
        }
        const failed = await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: regular }));
        expect([failed?.payloadDecode, failed?.isShielded, failed?.hasProof]).toEqual(['failed', null, null]);
        const absent = await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: noPayload }));
        expect([absent?.payloadDecode, absent?.isShielded, absent?.hasProof]).toEqual(['absent', null, null]);
        const sys = await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: system }));
        expect([sys?.payloadDecode, sys?.isShielded, sys?.hasProof]).toEqual(['absent', false, false]);
    });

    describe('redecodeFromHeight', () => {
        it('lowers the cursor to just below the height and counts the blocks the pass will replay', async () => {
            for (const h of [10, 11, 12, 13]) await seedBlock(db, h, { hash: `0xe${h}` });
            await setSyncState(db, { lastIndexedHeight: 13, lastDecodedHeight: 12 });
            expect(await redecodeFromHeight(db, 11)).toEqual({ fromHeight: 11, previousDecodedHeight: 12, blocks: 3, changed: true });
            expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(10);
            expect(await redecodeFromHeight(db, 0)).toEqual({ fromHeight: 0, previousDecodedHeight: 10, blocks: 4, changed: true });
            expect((await readSyncState(db)).lastDecodedHeight).toBeNull();
        });

        it('never raises the cursor', async () => {
            await seedBlock(db, 10, { hash: '0xe9' });
            await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 10 });
            expect(await redecodeFromHeight(db, 20)).toEqual({ fromHeight: 20, previousDecodedHeight: 10, blocks: 0, changed: false });
            expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(10);
            await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: null });
            expect(await redecodeFromHeight(db, 5)).toMatchObject({ previousDecodedHeight: null, changed: false });
        });

        it('refuses anything but a non-negative integer height with a 400', async () => {
            await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 10 });
            for (const bad of [-1, 1.5, 'ten', '', null, undefined, {}]) {
                await expect(redecodeFromHeight(db, bad)).rejects
                    .toMatchObject({ code: 'INVALID_ARGUMENT', status: 400, message: 'height must be a non-negative integer' });
            }
            expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(10);
            // The OData layer may hand an Integer64 over as a decimal string.
            expect(await redecodeFromHeight(db, '5')).toMatchObject({ fromHeight: 5, changed: true });
        });

        it('refuses an index without a sync state with a 400', async () => {
            await db.run(cds.ql.DELETE.from(SyncState_));
            await expect(redecodeFromHeight(db, 5)).rejects
                .toMatchObject({ code: 'INVALID_ARGUMENT', status: 400, message: 'the index has no sync state yet' });
        });

        it('the pass picks the replay up from the lowered cursor', async () => {
            const blockId = await seedBlock(db, 10, { hash: '0xea' });
            const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20), payloadDecode: 'failed' });
            await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 25 });
            decodeLedgerPayload.mockResolvedValue(facts());
            expect((await runDecoder()).blocks).toBe(0);
            await redecodeFromHeight(db, 10);
            expect((await runDecoder()).decoded).toBe(1);
            expect((await db.run(cds.ql.SELECT.one.from(Transactions).where({ ID: txId })))?.payloadDecode).toBe('decoded');
        });
    });

    it('stays below the lag and does not re-decode a finished row', async () => {
        const blockId = await seedBlock(db, 19, { hash: '0xd4' });
        await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });

        // lagBlocks 2 puts the ceiling at 18, below this block.
        expect(await runDecoder()).toEqual(expect.objectContaining({ blocks: 0 }));
        expect(decodeLedgerPayload).not.toHaveBeenCalled();

        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: null });
        decodeLedgerPayload.mockResolvedValue(facts());
        expect((await runDecoder()).decoded).toBe(1);
        // Second pass with the cursor left where it landed: nothing above it.
        expect((await runDecoder()).decoded).toBe(0);
        expect(decodeLedgerPayload).toHaveBeenCalledTimes(1);
    });
});

describe('a decode worker that gives no answer', () => {
    const unanswered = () => new WorkerRpcUnansweredError("decode worker rpc 'decodeLedgerPayload' timed out after 60000ms");
    // One decoder for all passes of a test: it counts the unanswered tries per transaction.
    let decoder: LedgerPayloadDecoder;
    const runDecoder = (): Promise<any> => decoder.runOnce();
    beforeEach(async () => {
        decoder = new LedgerPayloadDecoder({ batchSize: 10, intervalMs: 1, lagBlocks: 2, decode: (bytes: Uint8Array) => decodeLedgerPayload(bytes) });
        await decoder.init(db);
    });

    it('ends the pass and tries the block again; the transaction is decoded once the worker answers', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xda1' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 9 });
        decodeLedgerPayload.mockRejectedValueOnce(unanswered()).mockRejectedValueOnce(unanswered()).mockResolvedValue(facts());

        await expect(runDecoder()).rejects.toBeInstanceOf(WorkerRpcUnansweredError);
        await expect(runDecoder()).rejects.toBeInstanceOf(WorkerRpcUnansweredError);
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(9);
        expect((await db.run(cds.ql.SELECT.one.from(Transactions).columns('payloadDecode').where({ ID: txId })))?.payloadDecode ?? null).toBeNull();

        expect((await runDecoder()).decoded).toBe(1);
        expect((await db.run(cds.ql.SELECT.one.from(Transactions).columns('payloadDecode').where({ ID: txId })))?.payloadDecode).toBe('decoded');
    });

    it('stores the transaction as failed after three tries, so one payload cannot hold up the pass', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xda2' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 9 });
        decodeLedgerPayload.mockRejectedValue(unanswered());
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            await expect(runDecoder()).rejects.toBeInstanceOf(WorkerRpcUnansweredError);
            await expect(runDecoder()).rejects.toBeInstanceOf(WorkerRpcUnansweredError);
            expect(await runDecoder()).toEqual(expect.objectContaining({ failed: 1 }));
        } finally {
            warn.mockRestore();
        }
        expect((await db.run(cds.ql.SELECT.one.from(Transactions).columns('payloadDecode').where({ ID: txId })))?.payloadDecode).toBe('failed');
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(10);
    });

    it('a payload the worker cannot decode is stored as failed at once', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xda3' });
        await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 9 });
        decodeLedgerPayload.mockRejectedValue(new Error('unknown transaction version'));
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            expect(await runDecoder()).toEqual(expect.objectContaining({ failed: 1 }));
        } finally {
            warn.mockRestore();
        }
    });
});

describe('IndexerSupplement', () => {
    it('fills segments, contract state, balances and both event streams', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xs1' });
        const txId = await seedTransaction(db, blockId, { txHash: 'abc' });
        const resultId = cds.utils.uuid();
        await db.run(cds.ql.INSERT.into(TransactionResults).entries({
            ID: resultId, status: 'PARTIAL_SUCCESS', transaction_ID: txId
        }));
        const actionId = cds.utils.uuid();
        await db.run(cds.ql.INSERT.into(ContractActions).entries({
            ID: actionId, ...(await inTransaction(db, txId)), actionIndex: 0, contractAddress: CONTRACT, actionType: 'CALL', transaction_ID: txId
        }));
        // The crawler writes a zero fee from the envelope.
        await db.run(cds.ql.INSERT.into(TransactionFees).entries({
            ID: cds.utils.uuid(), paidFees: '0', estimatedFees: '0', transaction_ID: txId
        }));
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: null });

        const pass = supplementWith({
            10: {
                ledgerParameters: null,
                transactions: [{
                    txHash: 'abc',
                    fee: '7',
                    estimatedFee: '6',
                    segments: [{ segmentId: 0, success: true }, { segmentId: 3283, success: false }],
                    contractActions: [{
                        actionType: 'CALL', address: CONTRACT,
                        state: Buffer.from('beef', 'hex').toString('base64'),
                        zswapState: null,
                        balances: [{ tokenType: '00', amount: '500' }]
                    }],
                    zswapEvents: [{ eventId: 3, maxId: 9, raw: null }],
                    dustEvents: [
                        { eventId: 4, maxId: 9, raw: null, eventType: 'DTIME_UPDATE', dustOutputNonce: null },
                        { eventId: 5, maxId: 9, raw: null, eventType: 'INITIAL_UTXO', dustOutputNonce: 'ab' }
                    ],
                    dustRegisteredOutputs: []
                }]
            }
        });
        await pass.init(db);
        const result = await pass.runOnce();

        expect(result).toEqual(expect.objectContaining({
            transactions: 1, fees: 1, segments: 2, balances: 1, zswapEvents: 1, dustEvents: 2
        }));
        const fees = await db.run(cds.ql.SELECT.one.from(TransactionFees).where({ transaction_ID: txId }));
        expect(String(fees?.paidFees)).toBe('7');
        expect(String(fees?.estimatedFees)).toBe('6');
        const segments = (await db.run(cds.ql.SELECT.from(TransactionSegments).where({ transactionResult_ID: resultId })))
            .sort((a: any, b: any) => a.segmentId - b.segmentId);
        expect(segments.map((s) => [s.segmentId, s.success])).toEqual([[0, true], [3283, false]]);
        expect(await db.run(cds.ql.SELECT.from(ContractBalances).where({ contractAction_ID: actionId }))).toHaveLength(1);
        expect(await db.run(cds.ql.SELECT.from(ZswapLedgerEvents))).toHaveLength(1);
        const dust = (await db.run(cds.ql.SELECT.from(DustLedgerEvents))).sort((a: any, b: any) => a.eventId - b.eventId);
        expect(dust.map((d) => [d.eventType, d.dustOutputNonce]))
            .toEqual([['DTIME_UPDATE', null], ['INITIAL_UTXO', 'ab']]);
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(10);
    });

    it('gives two calls on one contract their own state, not the first one twice', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xs6' });
        const txId = await seedTransaction(db, blockId, { txHash: 'abc' });
        const ids = [cds.utils.uuid(), cds.utils.uuid()];
        for (const [i, ID] of ids.entries()) {
            await db.run(cds.ql.INSERT.into(ContractActions).entries({
                ID, ...(await inTransaction(db, txId)), actionIndex: i, contractAddress: CONTRACT, actionType: 'CALL', transaction_ID: txId
            }));
        }
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: null });

        const call = (state: string, amount: string): SupplementContractAction => ({
            actionType: 'CALL', address: CONTRACT,
            state: Buffer.from(state, 'utf8').toString('base64'),
            zswapState: null,
            balances: [{ tokenType: '00', amount }]
        });
        const pass = supplementWith({
            10: {
                ledgerParameters: null,
                transactions: [{
                    txHash: 'abc', fee: null, estimatedFee: null, segments: [],
                    contractActions: [call('first', '1'), call('second', '2')],
                    zswapEvents: [], dustEvents: [], dustRegisteredOutputs: []
                }]
            }
        });
        await pass.init(db);
        await pass.runOnce();

        const rows = (await db.run(cds.ql.SELECT.from(ContractActions).columns('ID', 'actionIndex', 'state', 'stateHash', 'stateSize')))
            .sort((a: any, b: any) => a.actionIndex - b.actionIndex);
        expect(rows.map((r) => [r.stateHash, r.stateSize])).toEqual([[sha256('first'), 5], [sha256('second'), 6]]);
        for (const r of rows) expect(await readCapBinary(r.state)).toBeNull();

        const current = await db.run(cds.ql.SELECT.one.from(ContractStates).columns('height', 'state', 'stateHash', 'contractAction_ID'));
        expect((await readCapBinary(current?.state))?.toString('utf8')).toBe('second');
        expect(current).toEqual(expect.objectContaining({ stateHash: sha256('second'), contractAction_ID: ids[1] }));
        expect(Number(current?.height)).toBe(10);

        const amounts = [];
        for (const r of rows) {
            const b = await db.run(cds.ql.SELECT.one.from(ContractBalances).where({ contractAction_ID: r.ID }));
            amounts.push(String(b?.amount));
        }
        expect(amounts).toEqual(['1', '2']);
    });

    it('assigns no state when the two sides disagree on how many actions there were', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xs7' });
        const txId = await seedTransaction(db, blockId, { txHash: 'abc' });
        await db.run(cds.ql.INSERT.into(ContractActions).entries({
            ID: cds.utils.uuid(), ...(await inTransaction(db, txId)), actionIndex: 0, contractAddress: CONTRACT, actionType: 'CALL', transaction_ID: txId
        }));
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: null });

        // A partial success: the indexer declares two calls, one applied.
        const declared: SupplementContractAction = {
            actionType: 'CALL', address: CONTRACT,
            state: Buffer.from('x', 'utf8').toString('base64'), zswapState: null, balances: []
        };
        const pass = supplementWith({
            10: {
                ledgerParameters: null,
                transactions: [{
                    txHash: 'abc', fee: null, estimatedFee: null, segments: [],
                    contractActions: [declared, declared],
                    zswapEvents: [], dustEvents: [], dustRegisteredOutputs: []
                }]
            }
        });
        await pass.init(db);
        const debug = vi.spyOn(cds.log('nightgate:crawler'), 'debug').mockImplementation(() => {});
        try {
            await pass.runOnce();
        } finally {
            debug.mockRestore();
        }
        const row = await db.run(cds.ql.SELECT.one.from(ContractActions).columns('state'));
        expect(await readCapBinary(row?.state)).toBeNull();
    });

    it('turns the DUST registration flag on for the named outputs', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xs2' });
        const txId = await seedTransaction(db, blockId, { txHash: 'abc' });
        await db.run(cds.ql.INSERT.into(UnshieldedUtxos).entries({
            ID: cds.utils.uuid(), ...(await inTransaction(db, txId)), owner: 'mn_addr_x', tokenType: '00', value: '5',
            intentHash: 'i1', outputIndex: 0, initialNonce: 'n1', createdAtTransaction_ID: txId
        }));
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: null });

        const pass = supplementWith({
            10: {
                ledgerParameters: null,
                transactions: [{
                    txHash: 'abc', fee: null, estimatedFee: null, segments: [], contractActions: [],
                    zswapEvents: [], dustEvents: [],
                    dustRegisteredOutputs: [{ intentHash: 'i1', outputIndex: 0 }]
                }]
            }
        });
        await pass.init(db);
        await pass.runOnce();

        const utxo = await db.run(cds.ql.SELECT.one.from(UnshieldedUtxos).where({ intentHash: 'i1' }));
        expect(utxo?.registeredForDustGeneration).toBe(true);
    });

    it('stores ledger parameters only when they change', async () => {
        const first = await seedBlock(db, 10, { hash: '0xp1' });
        const second = await seedBlock(db, 11, { hash: '0xp2' });
        const third = await seedBlock(db, 12, { hash: '0xp3' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });

        const empty = (ledgerParameters: string): FakeBlock => ({ ledgerParameters, transactions: [] });
        const pass = supplementWith({
            10: empty('cGFyYW1zLUE='),
            11: empty('cGFyYW1zLUE='),
            12: empty('cGFyYW1zLUI=')
        });
        await pass.init(db);
        await pass.runOnce();

        const read = async (id: string) =>
            (await db.run(cds.ql.SELECT.one.from(Blocks).columns('ledgerParameters').where({ ID: id })))?.ledgerParameters;
        // CAP hands a LargeBinary back as a Readable.
        const asBase64 = async (v: unknown) => (await readCapBinary(v))?.toString('base64') ?? null;

        expect(await asBase64(await read(first))).toBe('cGFyYW1zLUE=');
        // Unchanged: left null, meaning "as at the last block below".
        expect(await asBase64(await read(second))).toBeNull();
        expect(await asBase64(await read(third))).toBe('cGFyYW1zLUI=');
    });

    it('reaches the first block of an index seeded at startHeight in one pass', async () => {
        await seedBlock(db, 1_400_000, { hash: '0xs6' });
        await setSyncState(db, { lastIndexedHeight: 1_400_010, lastSupplementedHeight: null });
        const pass = supplementWith({ 1_400_000: { ledgerParameters: null, transactions: [] } });
        await pass.init(db);
        expect((await pass.runOnce()).blocks).toBe(1);
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(1_400_000);
    });

    it('holds the cursor where the indexer has not caught up yet', async () => {
        await seedBlock(db, 10, { hash: '0xs3' });
        await seedBlock(db, 11, { hash: '0xs4' });
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: 9 });

        // The indexer answers for 10 and not for 11.
        const pass = supplementWith({ 10: { ledgerParameters: null, transactions: [] } });
        await pass.init(db);
        await pass.runOnce();
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(10);
    });

    it('re-running a block replaces its rows instead of doubling them', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xs5' });
        const txId = await seedTransaction(db, blockId, { txHash: 'abc' });
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: null });
        const answer = {
            10: {
                ledgerParameters: null,
                transactions: [{
                    txHash: 'abc', fee: null, estimatedFee: null, segments: [], contractActions: [],
                    zswapEvents: [{ eventId: 1, maxId: 2, raw: null }], dustEvents: [],
                    dustRegisteredOutputs: []
                }]
            }
        };
        for (const cursor of [null, null]) {
            await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: cursor });
            const pass = supplementWith(answer);
            await pass.init(db);
            await pass.runOnce();
        }
        expect(await db.run(cds.ql.SELECT.from(ZswapLedgerEvents).where({ transaction_ID: txId }))).toHaveLength(1);
    });
});

describe('cursor against a reorg', () => {
    it('the decoder does not write its cursor over one a rollback lowered', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xc1' });
        await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: null });

        const decoder = new LedgerPayloadDecoder({ batchSize: 10, intervalMs: 1, lagBlocks: 2, decode: (bytes: Uint8Array) => decodeLedgerPayload(bytes) });
        await decoder.init(db);
        // A reorg lands while the pass is between reading the cursor and writing it.
        decodeLedgerPayload.mockImplementation(async () => {
            await db.run(cds.ql.UPDATE.entity(SyncState).set({ lastDecodedHeight: 0 }).where({ ID: 'SINGLETON' }));
            return facts();
        });

        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            await decoder.runOnce();
        } finally {
            info.mockRestore();
        }
        // The rollback's position stands; the replacement blocks are not skipped.
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(0);
    });

    it('the supplement does not write its cursor over one a rollback lowered', async () => {
        await seedBlock(db, 10, { hash: '0xc2' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });

        const client = {
            fetchBlock: vi.fn(async () => {
                await db.run(cds.ql.UPDATE.entity(SyncState).set({ lastSupplementedHeight: 0 }).where({ ID: 'SINGLETON' }));
                return { ledgerParameters: null, transactions: [] };
            })
        };
        const pass = supplementOn(client);
        await pass.init(db);
        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            await pass.runOnce();
        } finally {
            info.mockRestore();
        }
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(0);
    });
});

describe('pacing, backoff and stop of the trailing passes', () => {
    /** Resolves `stopped` when `stop()` returns within two seconds of the pass ending. */
    async function stopDuringPass(pass: { start(): void; stop(): Promise<void> }, inFlight: Promise<void>, endPass: () => void): Promise<string> {
        pass.start();
        await inFlight;
        const stopped = pass.stop().then(() => 'stopped');
        endPass();
        return Promise.race([stopped, new Promise<string>(resolve => setTimeout(() => resolve('still sleeping'), 2000))]);
    }

    it('paces its indexer requests at maxBlocksPerSecond instead of firing the batch at once', async () => {
        for (const h of [10, 11, 12]) await seedBlock(db, h, { hash: `0xp${h}` });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });
        const client = { fetchBlock: vi.fn(async () => ({ ledgerParameters: null, transactions: [] })) };
        const pass = supplementOn(client, { maxBlocksPerSecond: 2 });
        await pass.init(db);
        let clock = 1_000_000;
        (pass as any).now = () => clock;
        const waits: number[] = [];
        (pass as any).pause.sleep = vi.fn(async (ms: number) => { waits.push(ms); clock += ms; });

        await pass.runOnce();

        expect(client.fetchBlock).toHaveBeenCalledTimes(3);
        // The first request goes out at once; each further one waits for its 500 ms slot.
        expect(waits).toEqual([500, 500]);
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(12);
    });

    it('backs off for minutes after a 403 or 429 and returns to the interval once a pass gets through', async () => {
        await seedBlock(db, 10, { hash: '0xr1' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });
        const client = {
            fetchBlock: vi.fn()
                .mockRejectedValueOnce(new IndexerHttpError(403))
                .mockRejectedValueOnce(new IndexerHttpError(429))
                .mockResolvedValue({ ledgerParameters: null, transactions: [] })
        };
        const pass = supplementOn(client, { intervalMs: 1000 });
        await pass.init(db);
        const waits: number[] = [];
        (pass as any).pause.sleep = vi.fn(async (ms: number) => {
            waits.push(ms);
            if (waits.length === 3) (pass as any).running = false;
        });
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            pass.start();
            await (pass as any).loop;
        } finally {
            warn.mockRestore();
            info.mockRestore();
        }
        // 60 s, then 120 s; the pass that got through resets the ladder and sleeps its interval.
        expect(waits).toEqual([RATE_LIMIT_BACKOFF_MS, RATE_LIMIT_BACKOFF_MS * 2, 1000]);
        expect((pass as any).refusals).toBe(0);
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(10);
    });

    it('stop() wakes a pass that is backing off instead of waiting the backoff out', async () => {
        await seedBlock(db, 10, { hash: '0xs1' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });
        const client = { fetchBlock: vi.fn().mockRejectedValue(new IndexerHttpError(403)) };
        const pass = supplementOn(client, { intervalMs: 1000 });
        await pass.init(db);
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            pass.start();
            // Until the loop sleeps its first minute.
            while (!(pass as any).pause.wakeUp) await new Promise(resolve => setTimeout(resolve, 5));
            const outcome = await Promise.race([
                pass.stop().then(() => 'stopped'),
                new Promise<string>(resolve => setTimeout(() => resolve('still sleeping'), 2000))
            ]);
            expect(outcome).toBe('stopped');
        } finally {
            warn.mockRestore();
        }
        expect(client.fetchBlock).toHaveBeenCalledTimes(1);
    });

    it('stop() during a supplement pass that ends refused does not wait the backoff out', async () => {
        await seedBlock(db, 10, { hash: '0xs1' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });
        let asked!: () => void;
        let refuse!: () => void;
        const inFlight = new Promise<void>((resolve) => { asked = resolve; });
        const gate = new Promise<void>((resolve) => { refuse = resolve; });
        const client = { fetchBlock: vi.fn(async () => { asked(); await gate; throw new IndexerHttpError(429); }) };
        const pass = supplementOn(client, { intervalMs: 1000 });
        await pass.init(db);
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            expect(await stopDuringPass(pass, inFlight, refuse)).toBe('stopped');
        } finally {
            warn.mockRestore();
        }
        expect(client.fetchBlock).toHaveBeenCalledTimes(1);
    });

    it('stop() during a decode pass does not wait out the pause between passes', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xs1' });
        await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 9 });
        let asked!: () => void;
        let answer!: () => void;
        const inFlight = new Promise<void>((resolve) => { asked = resolve; });
        const gate = new Promise<void>((resolve) => { answer = resolve; });
        decodeLedgerPayload.mockImplementation(async () => { asked(); await gate; return facts(); });
        const decoder = new LedgerPayloadDecoder({ batchSize: 10, intervalMs: 60_000, lagBlocks: 2, decode: (bytes: Uint8Array) => decodeLedgerPayload(bytes) });
        await decoder.init(db);
        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            expect(await stopDuringPass(decoder, inFlight, answer)).toBe('stopped');
        } finally {
            info.mockRestore();
        }
        expect(decodeLedgerPayload).toHaveBeenCalledTimes(1);
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(10);
    });

    it('stop() during a pass ends it after the block in flight and records the blocks done', async () => {
        for (const h of [10, 11, 12]) await seedBlock(db, h, { hash: `0xe${h}` });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });
        let pass: IndexerSupplement;
        const client = {
            fetchBlock: vi.fn(async () => {
                void pass.stop();
                return { ledgerParameters: null, transactions: [] };
            })
        };
        pass = supplementOn(client);
        await pass.init(db);

        const result = await pass.runOnce();

        expect(client.fetchBlock).toHaveBeenCalledTimes(1);
        expect(result.blocks).toBe(1);
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(10);
    });

    it('the client reports the HTTP status, so a refusal is told apart from an outage', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403, json: async () => ({}) })));
        try {
            const client = createIndexerClient('http://indexer.invalid', 100);
            await expect(client.fetchBlock(1)).rejects.toMatchObject({ status: 403, message: 'indexer answered 403' });
        } finally {
            vi.unstubAllGlobals();
        }
        expect(isIndexerRateLimit(new IndexerHttpError(429))).toBe(true);
        expect(isIndexerRateLimit(new IndexerHttpError(502))).toBe(false);
        expect(isIndexerRateLimit(new Error('indexer answered 403'))).toBe(false);
    });
});

describe('a rollback that leaves the cursor where it was', () => {
    // Cursor 5, a pass on block 10, a rollback to height 5: min(5, 5) leaves the cursor as it is,
    // so only the generation tells the pass that its work is gone.
    it('the decoder drops its pass when the generation moved but the cursor did not', async () => {
        // Block 5 survives, so the fork lands exactly on the cursor.
        for (const h of [5, 6, 10]) await seedBlock(db, h, { hash: `0xg${h}` });
        const blockId = await seedBlock(db, 11, { hash: '0xg11' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20) });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 5, reorgGeneration: 1 });

        const decoder = new LedgerPayloadDecoder({ batchSize: 10, intervalMs: 1, lagBlocks: 2, decode: (bytes: Uint8Array) => decodeLedgerPayload(bytes) });
        await decoder.init(db);
        decodeLedgerPayload.mockImplementation(async () => {
            // The rollback lands mid-pass and forks exactly at the cursor.
            await db.tx(async (tx) => {
                await rollbackIndexedDataFromHeight(tx, 6, { syncStatus: 'syncing' });
            });
            return facts();
        });

        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            await decoder.runOnce();
        } finally {
            info.mockRestore();
        }

        const sync = await readSyncState(db);
        expect(Number(sync.reorgGeneration)).toBe(2);
        // Still 5: blocks 6 upward are re-indexed and must be decoded again.
        expect(Number(sync.lastDecodedHeight)).toBe(5);
        // The rollback removed the transaction. Its decoded identifiers are not written for a row that is gone.
        expect(await identifierRowsOf(txId)).toEqual([]);
    });

    it('the supplement writes nothing for a transaction a rollback removed while the indexer answered', async () => {
        for (const h of [5, 6]) await seedBlock(db, h, { hash: `0xk${h}` });
        const blockId = await seedBlock(db, 10, { hash: '0xk10' });
        const txId = await seedTransaction(db, blockId, { txHash: 'f1' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 5, reorgGeneration: 1 });

        let rolledBack = false;
        const client = {
            fetchBlock: vi.fn(async (height: number) => {
                if (height === 10 && !rolledBack) {
                    rolledBack = true;
                    // Only the counter moves here. The rows stay, so a write that came through would be visible.
                    await db.run(cds.ql.UPDATE.entity(SyncState).set({ reorgGeneration: 2 }).where({ ID: 'SINGLETON' }));
                }
                return {
                    height, ledgerParameters: height === 10 ? 'cGFyYW1z' : null,
                    transactions: height === 10 ? [{
                        txHash: 'f1', fee: '7', estimatedFee: '6', segments: [], contractActions: [],
                        zswapEvents: [{ eventId: 3, maxId: 9, raw: null }], dustEvents: [], dustRegisteredOutputs: []
                    }] : []
                };
            })
        };
        const pass = supplementOn(client);
        await pass.init(db);
        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            expect(await pass.runOnce()).toEqual(expect.objectContaining({ blocks: 0 }));
            expect(info).toHaveBeenCalledWith(expect.stringContaining('indexer supplement pass dropped a write'));
        } finally {
            info.mockRestore();
        }

        expect(await db.run(cds.ql.SELECT.from(ZswapLedgerEvents).where({ transaction_ID: txId }))).toHaveLength(0);
        const block = await db.run(cds.ql.SELECT.one.from(Blocks).columns('ledgerParameters').where({ ID: blockId }));
        expect(block?.ledgerParameters ?? null).toBeNull();
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(5);
    });

    it('the supplement stops at a block whose hash the indexer names differently, and goes on once they agree', async () => {
        const first = await seedBlock(db, 10, { hash: '0xaa10' });
        const second = await seedBlock(db, 11, { hash: '0xaa11' });
        const txId = await seedTransaction(db, second, { txHash: 'f2' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9 });

        const foreign = { hash: 'ee11' };
        const answers: Record<number, FakeBlock> = {
            10: { ledgerParameters: 'cGFyYW1zLTEw', transactions: [] },
            11: {
                ledgerParameters: 'cGFyYW1zLTEx', ...foreign,
                transactions: [{
                    txHash: 'f2', fee: null, estimatedFee: null, segments: [], contractActions: [],
                    zswapEvents: [{ eventId: 1, maxId: 1, raw: null }], dustEvents: [], dustRegisteredOutputs: []
                }]
            }
        };
        const client = { fetchBlock: vi.fn(async (h: number) => answers[h] ?? null) };
        const pass = supplementOn(client);
        await pass.init(db);
        const warn = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            expect(await pass.runOnce()).toEqual(expect.objectContaining({ blocks: 1 }));
            await pass.runOnce();
            // Named once, however often the pass comes back to the same height within the hour.
            const named = () => warn.mock.calls.filter(([m]) => String(m).includes('stopped at height 11'));
            expect(named()).toHaveLength(1);
            expect(String(named()[0][0])).toContain("the indexer's block is ee11, the indexed one is aa11");
            // A pass that still stands an hour later says so again.
            const clock = vi.spyOn(pass as any, 'now').mockReturnValue(Date.now() + 3_600_001);
            await pass.runOnce();
            await pass.runOnce();
            clock.mockRestore();
            expect(named()).toHaveLength(2);
        } finally {
            warn.mockRestore();
        }
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(10);
        expect(await db.run(cds.ql.SELECT.from(ZswapLedgerEvents).where({ transaction_ID: txId }))).toHaveLength(0);
        expect((await db.run(cds.ql.SELECT.one.from(Blocks).columns('ledgerParameters').where({ ID: first })))?.ledgerParameters).toBeTruthy();
        expect((await db.run(cds.ql.SELECT.one.from(Blocks).columns('ledgerParameters').where({ ID: second })))?.ledgerParameters ?? null).toBeNull();

        delete answers[11].hash;
        expect(await pass.runOnce()).toEqual(expect.objectContaining({ blocks: 1, zswapEvents: 1 }));
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(11);
    });

    it('the supplement drops its pass on the same shape', async () => {
        for (const h of [5, 6, 10]) await seedBlock(db, h, { hash: `0xh${h}` });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 5, reorgGeneration: 1 });

        const client = {
            fetchBlock: vi.fn(async () => {
                await db.tx(async (tx) => {
                    await rollbackIndexedDataFromHeight(tx, 6, { syncStatus: 'syncing' });
                });
                return { ledgerParameters: null, transactions: [] };
            })
        };
        const pass = supplementOn(client);
        await pass.init(db);
        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            await pass.runOnce();
        } finally {
            info.mockRestore();
        }
        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(5);
    });

    it('re-reads the ledger parameters after a reorg instead of trusting the cache', async () => {
        const first = await seedBlock(db, 10, { hash: '0xlp1' });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 9, reorgGeneration: 1 });

        const params = 'cGFyYW1zLVg=';
        const answers: Record<number, FakeBlock> = {
            10: { ledgerParameters: params, transactions: [] }
        };
        const client = { fetchBlock: vi.fn(async (h: number) => answers[h] ?? null) };
        const pass = supplementOn(client);
        await pass.init(db);
        await pass.runOnce();
        expect((await readCapBinary(
            (await db.run(cds.ql.SELECT.one.from(Blocks).columns('ledgerParameters').where({ ID: first })))?.ledgerParameters
        ))?.toString()).toBe(Buffer.from(params, 'base64').toString());

        // Block 10 is rolled back and re-indexed with the same parameters.
        await db.tx(async (tx) => {
            await rollbackIndexedDataFromHeight(tx, 10, { syncStatus: 'syncing' });
        });
        const replacement = await seedBlock(db, 10, { hash: '0xlp2' });
        await setSyncState(db, {
            lastIndexedHeight: 30, lastSupplementedHeight: 9,
            reorgGeneration: Number((await readSyncState(db)).reorgGeneration ?? 2)
        });

        const second = supplementOn(client);
        await second.init(db);
        // Same instance state would say "unchanged"; the generation moved.
        (second as any).lastLedgerParameters = params;
        (second as any).cachedGeneration = 1;
        await second.runOnce();

        const stored = await readCapBinary(
            (await db.run(cds.ql.SELECT.one.from(Blocks).columns('ledgerParameters').where({ ID: replacement })))?.ledgerParameters
        );
        expect(stored?.toString()).toBe(Buffer.from(params, 'base64').toString());
    });
});

describe('a rollback between reading the cursor and the generation', () => {
    // Fires a rollback right after the first SyncState read. A pass that reads cursor and generation in one query
    // sees the rollback at its closing check. Two separate reads would straddle it.
    function rollbackAfterFirstSyncRead(): { restore: () => void } {
        const original: (...args: any[]) => Promise<unknown> = db.run.bind(db);
        let fired = false;
        const spy = vi.spyOn(db, 'run').mockImplementation(async (...args: any[]) => {
            const result = await original(...args);
            const target = String((args[0] as any)?.SELECT?.from?.ref?.[0] ?? '');
            if (!fired && target.includes('SyncState')) {
                fired = true;
                spy.mockRestore();
                await db.tx(async (tx) => {
                    await rollbackIndexedDataFromHeight(tx, 6, { syncStatus: 'syncing' });
                });
            }
            return result;
        });
        return { restore: () => spy.mockRestore() };
    }

    it('the decoder does not combine the old chain position with the new generation', async () => {
        for (const h of [5, 6, 20]) await seedBlock(db, h, { hash: `0xw${h}` });
        await setSyncState(db, { lastIndexedHeight: 30, lastDecodedHeight: 5, reorgGeneration: 1 });

        const decoder = new LedgerPayloadDecoder({ batchSize: 25, intervalMs: 1, lagBlocks: 10, decode: (bytes: Uint8Array) => decodeLedgerPayload(bytes) });
        await decoder.init(db);
        decodeLedgerPayload.mockResolvedValue(facts());

        const hook = rollbackAfterFirstSyncRead();
        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            await decoder.runOnce();
        } finally {
            hook.restore();
            info.mockRestore();
        }

        // Blocks 6 upward are gone and will be re-indexed; the cursor stays.
        expect(Number((await readSyncState(db)).lastDecodedHeight)).toBe(5);
    });

    it('the supplement does not combine the old chain position with the new generation', async () => {
        for (const h of [5, 6, 20]) await seedBlock(db, h, { hash: `0xv${h}` });
        await setSyncState(db, { lastIndexedHeight: 30, lastSupplementedHeight: 5, reorgGeneration: 1 });

        const client = {
            fetchBlock: vi.fn(async () => ({ ledgerParameters: null, transactions: [] }))
        };
        const pass = supplementOn(client, { batchSize: 25, lagBlocks: 10 });
        await pass.init(db);

        const hook = rollbackAfterFirstSyncRead();
        const info = vi.spyOn(cds.log('nightgate:crawler'), 'info').mockImplementation(() => {});
        try {
            await pass.runOnce();
        } finally {
            hook.restore();
            info.mockRestore();
        }

        expect(Number((await readSyncState(db)).lastSupplementedHeight)).toBe(5);
    });
});

describe('rollback', () => {
    it('pulls both trailing cursors back to the surviving tip', async () => {
        await seedBlock(db, 10, { hash: '0xr1' });
        await seedBlock(db, 11, { hash: '0xr2' });
        await setSyncState(db, { lastIndexedHeight: 11, lastDecodedHeight: 11, lastSupplementedHeight: 5 });

        await db.tx(async (tx) => {
            await rollbackIndexedDataFromHeight(tx, 11, { syncStatus: 'syncing' });
        });

        const sync = await readSyncState(db);
        expect(Number(sync.lastIndexedHeight)).toBe(10);
        // Above the fork: pulled back. Below it: left alone.
        expect(Number(sync.lastDecodedHeight)).toBe(10);
        expect(Number(sync.lastSupplementedHeight)).toBe(5);
    });

    it('leaves a cursor that never ran unset', async () => {
        await seedBlock(db, 10, { hash: '0xr3' });
        await seedBlock(db, 11, { hash: '0xr4' });
        await setSyncState(db, { lastIndexedHeight: 11, lastDecodedHeight: null, lastSupplementedHeight: null });

        await db.tx(async (tx) => {
            await rollbackIndexedDataFromHeight(tx, 11, { syncStatus: 'syncing' });
        });

        const sync = await readSyncState(db);
        expect(sync.lastDecodedHeight).toBeNull();
        expect(sync.lastSupplementedHeight).toBeNull();
    });

    it('removes the identifier rows of the rolled-back transactions and keeps the rest', async () => {
        const kept = await seedTransaction(db, await seedBlock(db, 10, { hash: '0xr5' }), { identifiers: JSON.stringify(['a1']) });
        const gone = await seedTransaction(db, await seedBlock(db, 11, { hash: '0xr6' }), { identifiers: JSON.stringify(['b1', 'b2']) });
        await db.run(cds.ql.INSERT.into(TransactionIdentifiers).entries([
            { txId: 'a1', transaction_ID: kept }, { txId: 'b1', transaction_ID: gone }, { txId: 'b2', transaction_ID: gone }
        ]));
        await setSyncState(db, { lastIndexedHeight: 11 });

        await db.tx(async (tx) => {
            await rollbackIndexedDataFromHeight(tx, 11, { syncStatus: 'syncing' });
        });

        expect(await identifierRowsOf(kept)).toEqual(['a1']);
        expect(await identifierRowsOf(gone)).toEqual([]);
    });
});

describe('contract state storage', () => {
    const OTHER = 'dd'.repeat(32);
    const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

    /** One block at `height` whose transaction carries one action per address, a CALL unless named. */
    type ActionType = SupplementContractAction['actionType'];

    async function seedCalls(height: number, addresses: Array<string | { address: string; actionType: ActionType }>): Promise<string[]> {
        const blockId = await seedBlock(db, height, { hash: `0xcs${height}` });
        const txId = await seedTransaction(db, blockId, { txHash: `tx${height}` });
        const ids: string[] = [];
        for (const [i, entry] of addresses.entries()) {
            const { address, actionType } = typeof entry === 'string' ? { address: entry, actionType: 'CALL' as const } : entry;
            const ID = cds.utils.uuid();
            ids.push(ID);
            await db.run(cds.ql.INSERT.into(ContractActions).entries({
                ID, ...(await inTransaction(db, txId)), actionIndex: i, contractAddress: address, actionType, transaction_ID: txId
            }));
        }
        return ids;
    }

    function answerFor(height: number, calls: Array<{ address: string; state: string; actionType?: ActionType }>): FakeBlock {
        return {
            ledgerParameters: null,
            transactions: [{
                txHash: `tx${height}`, fee: null, estimatedFee: null, segments: [],
                contractActions: calls.map(c => ({
                    actionType: c.actionType ?? 'CALL', address: c.address, state: b64(c.state), zswapState: null, balances: []
                })),
                zswapEvents: [], dustEvents: [], dustRegisteredOutputs: []
            }]
        };
    }

    async function storedStates(): Promise<Record<string, string | undefined>> {
        const rows = await db.run(cds.ql.SELECT.from(ContractActions).columns('contractAddress', 'state'));
        const out: Record<string, string | undefined> = {};
        for (const r of rows) out[String(r.contractAddress)] = (await readCapBinary(r.state))?.toString('utf8');
        return out;
    }

    async function supplyBlocks(blocks: Record<number, Array<{ address: string; state: string; actionType?: ActionType }>>, policy?: ContractStatePolicy): Promise<void> {
        const answers: Record<number, FakeBlock> = {};
        for (const [height, calls] of Object.entries(blocks)) {
            await seedCalls(Number(height), calls.map(c => ({ address: c.address, actionType: c.actionType ?? 'CALL' })));
            answers[Number(height)] = answerFor(Number(height), calls);
        }
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: null });
        const pass = supplementWith(answers, policy);
        await pass.init(db);
        await pass.runOnce();
    }

    it('keeps the full state per action under history `all`', async () => {
        await supplyBlocks({ 10: [{ address: CONTRACT, state: 'a1' }] }, contractStatePolicy('all'));
        expect(await storedStates()).toEqual({ [CONTRACT]: 'a1' });
    });

    it('keeps the full state only for watched contracts under history `watched`', async () => {
        await supplyBlocks(
            { 10: [{ address: CONTRACT, state: 'kept' }, { address: OTHER, state: 'dropped' }] },
            contractStatePolicy('watched', [`0x${CONTRACT.toUpperCase()}`])
        );
        expect(await storedStates()).toEqual({ [CONTRACT]: 'kept', [OTHER]: undefined });
        expect(await db.run(cds.ql.SELECT.from(ContractStates))).toHaveLength(2);
    });

    it('keeps the full state of a deploy under history `none`', async () => {
        await supplyBlocks({ 10: [{ address: CONTRACT, state: 'deployed', actionType: 'DEPLOY' }, { address: OTHER, state: 'called' }] });
        expect(await storedStates()).toEqual({ [CONTRACT]: 'deployed', [OTHER]: undefined });
    });

    it('does not let an older block replace a newer current state', async () => {
        await supplyBlocks({ 10: [{ address: CONTRACT, state: 'old' }], 12: [{ address: CONTRACT, state: 'new' }] });
        // A replay of block 10 (a reset cursor) must leave block 12's state.
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: 9 });
        const replay = supplementWith({ 10: answerFor(10, [{ address: CONTRACT, state: 'old' }]) });
        await replay.init(db);
        await replay.runOnce();

        const current = await db.run(cds.ql.SELECT.one.from(ContractStates).columns('height', 'state'));
        expect(Number(current?.height)).toBe(12);
        expect((await readCapBinary(current?.state))?.toString('utf8')).toBe('new');
    });

    const currentState = async (): Promise<string | undefined> => {
        const current = await db.run(cds.ql.SELECT.one.from(ContractStates).columns('state').where({ contractAddress: CONTRACT }));
        return (await readCapBinary(current?.state))?.toString('utf8');
    };

    it('the current state is the one after the last action of a transaction, whatever the types of its actions', async () => {
        await supplyBlocks({ 10: [
            { address: CONTRACT, state: 'call1' }, { address: CONTRACT, state: 'update', actionType: 'UPDATE' }, { address: CONTRACT, state: 'call2' }
        ] });
        expect(await currentState()).toBe('call2');
    });

    it('the current state is the one after the last transaction of a block, in whatever order the indexer lists them', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xcs10' });
        const answers: any[] = [];
        for (const [indexInBlock, txHash] of ['first', 'second'].entries()) {
            const txId = await seedTransaction(db, blockId, { txHash, indexInBlock });
            await db.run(cds.ql.INSERT.into(ContractActions).entries({
                ID: cds.utils.uuid(), ...(await inTransaction(db, txId)), actionIndex: 0, contractAddress: CONTRACT, actionType: 'CALL', transaction_ID: txId
            }));
            answers.push({ ...answerFor(10, [{ address: CONTRACT, state: `after ${txHash}` }]).transactions[0], txHash });
        }
        await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: null });
        const pass = supplementWith({ 10: { ledgerParameters: null, transactions: answers.reverse() } });
        await pass.init(db);
        await pass.runOnce();
        expect(await currentState()).toBe('after second');
    });

    it('drops current states from rolled-back blocks', async () => {
        await supplyBlocks({ 10: [{ address: CONTRACT, state: 'kept' }], 12: [{ address: OTHER, state: 'gone' }] });
        await db.tx(async (tx) => {
            await rollbackIndexedDataFromHeight(tx, 11, { syncStatus: 'syncing' });
        });
        const rows = await db.run(cds.ql.SELECT.from(ContractStates).columns('contractAddress'));
        expect(rows.map((r) => r.contractAddress)).toEqual([CONTRACT]);
    });

    describe('contractStateAt', () => {
        const twoStates = { 10: [{ address: CONTRACT, state: 's10' }], 12: [{ address: CONTRACT, state: 's12' }] };
        const text = (value: string | null): string | null => value == null ? null : Buffer.from(value, 'base64').toString('utf8');
        const stateAt = (d: any, address: string, height: number | null, fetchState: any, fetchParameters: any = async () => null) =>
            contractStateAt(d, address, height, fetchState, fetchParameters);
        const fetched = (state: string | null, height: number | null = null) => ({ height, state, zswapState: null, blockHash: null, ledgerParameters: null });

        /** The supplement stored the blocks' ledger parameters, so a snapshot needs nothing from the indexer. */
        async function storeParams(...heights: number[]): Promise<void> {
            for (const height of heights) {
                await db.run(cds.ql.UPDATE.entity(Blocks).set({ ledgerParameters: capBinaryInput(b64(`params${height}`)) }).where({ height }));
            }
        }

        it('serves the current state without asking the indexer', async () => {
            await supplyBlocks(twoStates);
            await storeParams(10, 12);
            const fetchState = vi.fn();
            const snap = await stateAt(db, `0x${CONTRACT}`, null, fetchState);
            expect(snap).toEqual(expect.objectContaining({ source: 'current', height: 12, stateHash: sha256('s12') }));
            expect(text(snap!.state)).toBe('s12');
            // A height at or above the newest action is the current state too.
            expect((await stateAt(db, CONTRACT, 15, fetchState))?.source).toBe('current');
            expect(fetchState).not.toHaveBeenCalled();
        });

        it('fetches an older state from the indexer and checks it against the stored hash', async () => {
            await supplyBlocks(twoStates);
            const fetchState = vi.fn(async () => fetched(b64('s10')));
            const snap = await stateAt(db, CONTRACT, 11, fetchState);
            // The indexer answers by the block of an action, so it is asked for the newest action at or below the height.
            expect(fetchState).toHaveBeenCalledWith(CONTRACT, 10);
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', height: 10, verified: true }));

            fetchState.mockResolvedValueOnce(fetched(b64('tampered')));
            expect((await stateAt(db, CONTRACT, 11, fetchState))?.verified).toBe(false);
        });

        it('stores a deploy state the database lacks once it matches the stored hash, then serves it from there', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10', actionType: 'DEPLOY' }], 12: [{ address: CONTRACT, state: 's12' }] });
            await storeParams(10, 12);
            await db.run(cds.ql.UPDATE.entity(ContractActions).set({ state: null }).where({ blockHeight: 10 }));
            const fetchState = vi.fn(async () => fetched(b64('tampered'), 10));
            expect((await stateAt(db, CONTRACT, 10, fetchState))?.verified).toBe(false);
            expect(await storedStates()).toEqual({ [CONTRACT]: undefined });

            fetchState.mockResolvedValueOnce(fetched(b64('s10'), 10));
            expect(await stateAt(db, CONTRACT, 10, fetchState)).toEqual(expect.objectContaining({ source: 'indexer', verified: true }));
            const again = await stateAt(db, CONTRACT, 10, fetchState);
            expect(again).toEqual(expect.objectContaining({ source: 'history', height: 10 }));
            expect(text(again!.state)).toBe('s10');
            expect(fetchState).toHaveBeenCalledTimes(2);
        });

        it('answers with the state when the write of the deploy state fails, and undoes the failed statement', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10', actionType: 'DEPLOY' }], 12: [{ address: CONTRACT, state: 's12' }] });
            await storeParams(10, 12);
            await db.run(cds.ql.UPDATE.entity(ContractActions).set({ state: null }).where({ blockHeight: 10 }));
            const original: (...args: any[]) => Promise<unknown> = db.run.bind(db);
            const statements: string[] = [];
            const spy = vi.spyOn(db, 'run').mockImplementation(async (...args: any[]) => {
                if (typeof args[0] === 'string') statements.push(args[0]);
                if ((args[0] as any)?.UPDATE) throw new Error('canceling statement due to statement timeout');
                return original(...args);
            });
            let snap;
            try {
                snap = await stateAt(db, CONTRACT, 10, vi.fn(async () => fetched(b64('s10'), 10)));
            } finally {
                spy.mockRestore();
            }
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', verified: true }));
            expect(statements).toEqual(['SAVEPOINT deploy_state', 'ROLLBACK TO SAVEPOINT deploy_state']);
            const kept = await db.run(cds.ql.SELECT.one.from(ContractActions).columns('state').where({ blockHeight: 10 }));
            expect(kept?.state).toBeNull();
        });

        it('serves a kept per-action state from the database', async () => {
            await supplyBlocks(twoStates, contractStatePolicy('all'));
            await storeParams(10, 12);
            const fetchState = vi.fn();
            const snap = await stateAt(db, CONTRACT, 11, fetchState);
            expect(snap).toEqual(expect.objectContaining({ source: 'history', height: 10 }));
            expect(text(snap!.state)).toBe('s10');
            expect(fetchState).not.toHaveBeenCalled();
        });

        it('does not compare against an older hash while a newer action is not supplemented', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10' }] });
            await seedCalls(12, [CONTRACT]);
            const fetchState = vi.fn(async () => fetched(b64('s12')));
            const snap = await stateAt(db, CONTRACT, 13, fetchState);
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', height: 12, verified: null }));
        });

        it('asks the indexer for the current state while a newer action is not supplemented', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10' }] });
            await storeParams(10);
            await seedCalls(12, [CONTRACT]);
            const fetchState = vi.fn(async () => fetched(b64('s12')));
            const snap = await stateAt(db, CONTRACT, null, fetchState);
            expect(fetchState).toHaveBeenCalledWith(CONTRACT, 12);
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', height: 12, verified: null }));
            expect(text(snap!.state)).toBe('s12');
        });

        it('asks the indexer while a later action of the same block is not supplemented', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 'first' }] });
            await storeParams(10);
            const block = await db.run(cds.ql.SELECT.one.from(Blocks).columns('ID').where({ height: 10 }));
            if (!block) throw new Error('block 10 is not stored');
            const txId = await seedTransaction(db, block.ID, { txHash: 'tx10b', indexInBlock: 1 });
            await db.run(cds.ql.INSERT.into(ContractActions).entries({
                ID: cds.utils.uuid(), ...(await inTransaction(db, txId)), actionIndex: 0, contractAddress: CONTRACT, actionType: 'CALL', transaction_ID: txId
            }));
            const fetchState = vi.fn(async () => fetched(b64('second')));
            const snap = await stateAt(db, CONTRACT, null, fetchState);
            expect(fetchState).toHaveBeenCalledWith(CONTRACT, 10);
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', height: 10, verified: null }));
            expect(text(snap!.state)).toBe('second');
        });

        it('refuses the indexer answer when the indexer has not reached the newest action', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10' }] });
            await storeParams(10);
            await seedCalls(12, [CONTRACT]);
            const behind = vi.fn(async () => ({ height: null, state: b64('s10'), zswapState: null, blockHash: '0xcs10', ledgerParameters: null }));
            await expect(stateAt(db, CONTRACT, null, behind)).rejects.toBeInstanceOf(IndexerBehind);
            const reached = vi.fn(async () => ({ height: null, state: b64('s12'), zswapState: null, blockHash: 'CS12', ledgerParameters: null }));
            expect((await stateAt(db, CONTRACT, null, reached))?.source).toBe('indexer');
        });

        it('answers IndexerBehind, not null, when the indexer knows no state at the newest action\'s block', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10' }] });
            await storeParams(10);
            await seedCalls(12, [CONTRACT]);
            await expect(stateAt(db, CONTRACT, null, async () => null)).rejects.toEqual(
                expect.objectContaining({ address: CONTRACT, height: 12 })
            );
        });

        it('asks the indexer above the indexed tip and leaves it unverified', async () => {
            await supplyBlocks(twoStates);
            await setSyncState(db, { lastIndexedHeight: 12 });
            const fetchState = vi.fn(async () => fetched(b64('s12')));
            const snap = await stateAt(db, CONTRACT, 15, fetchState);
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', height: null, verified: null }));
        });

        it('above the indexed tip takes the newest indexer state when its action is not above the height', async () => {
            await supplyBlocks(twoStates);
            await setSyncState(db, { lastIndexedHeight: 9 });
            const fetchState = vi.fn(async () => fetched(b64('s12'), 12));
            const snap = await stateAt(db, CONTRACT, 15, fetchState);
            expect(fetchState).toHaveBeenCalledTimes(1);
            expect(fetchState).toHaveBeenCalledWith(CONTRACT, null);
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', height: 12 }));

            const newer = vi.fn(async (_a: string, h: number | null) => (h == null ? fetched(b64('s20'), 20) : fetched(b64('s14'), 14)));
            expect(await stateAt(db, CONTRACT, 15, newer)).toEqual(expect.objectContaining({ height: 14 }));
            expect(newer).toHaveBeenLastCalledWith(CONTRACT, 15);
        });

        it('answers null when neither side knows the contract', async () => {
            expect(await stateAt(db, OTHER, null, async () => null)).toBeNull();
        });

        it('carries the hash and the ledger parameters of the state\'s block from the database', async () => {
            await supplyBlocks(twoStates);
            await db.run(cds.ql.UPDATE.entity(Blocks).set({ ledgerParameters: capBinaryInput(b64('params12')) }).where({ height: 12 }));
            const fetchState = vi.fn();
            const snap = await stateAt(db, CONTRACT, null, fetchState);
            expect(snap).toEqual(expect.objectContaining({ source: 'current', blockHash: 'cs12' }));
            expect(text(snap!.ledgerParameters)).toBe('params12');
            expect(fetchState).not.toHaveBeenCalled();
        });

        it('asks the indexer for the parameters when the supplement stored none, at the tip without a height', async () => {
            await supplyBlocks(twoStates);
            const fetchState = vi.fn();
            const fetchParameters = vi.fn(async () => b64('tip'));
            const snap = await stateAt(db, CONTRACT, null, fetchState, fetchParameters);
            expect(fetchParameters).toHaveBeenCalledWith(null);
            expect(fetchState).not.toHaveBeenCalled();
            expect(snap).toEqual(expect.objectContaining({ source: 'current', blockHash: 'cs12' }));
            expect(text(snap!.state)).toBe('s12');
            expect(text(snap!.ledgerParameters)).toBe('tip');
            await stateAt(db, CONTRACT, 15, fetchState, fetchParameters);
            expect(fetchParameters).toHaveBeenLastCalledWith(15);
        });
        it('serves the state with null parameters when that ask fails', async () => {
            await supplyBlocks(twoStates);
            const fetchParameters = vi.fn(async () => { throw new Error('indexer down'); });
            const snap = await stateAt(db, CONTRACT, null, vi.fn(), fetchParameters);
            expect(snap).toEqual(expect.objectContaining({ source: 'current', ledgerParameters: null }));
            expect(text(snap!.state)).toBe('s12');
        });

        it('reads the parameters in effect: the newest stored at or below the state\'s block', async () => {
            await supplyBlocks(twoStates);
            await storeParams(10);
            const fetchState = vi.fn();
            const snap = await stateAt(db, CONTRACT, null, fetchState);
            expect(snap).toEqual(expect.objectContaining({ height: 12, blockHash: 'cs12' }));
            expect(text(snap!.ledgerParameters)).toBe('params10');
            expect(fetchState).not.toHaveBeenCalled();
        });

        it('gives a contract at rest the parameters of the tip, not those of its last action', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10' }], 12: [{ address: OTHER, state: 'o12' }] });
            await storeParams(10, 12);
            const fetchState = vi.fn();
            const snap = await stateAt(db, CONTRACT, null, fetchState);
            expect(snap).toEqual(expect.objectContaining({ height: 10, blockHash: 'cs10' }));
            expect(text(snap!.state)).toBe('s10');
            expect(text(snap!.ledgerParameters)).toBe('params12');
            expect(text((await stateAt(db, CONTRACT, 11, fetchState))!.ledgerParameters)).toBe('params10');
        });

        it('takes the parameters of an indexer answer only when its action is past the database cursor', async () => {
            await supplyBlocks({ 10: [{ address: CONTRACT, state: 's10' }] });
            await storeParams(10);
            await seedCalls(12, [CONTRACT]);
            const fetchState = vi.fn(async () => ({ height: 12, state: b64('s12'), zswapState: null, blockHash: null, ledgerParameters: b64('p12') }));
            await setSyncState(db, { lastSupplementedHeight: 11 });
            expect(text((await stateAt(db, CONTRACT, null, fetchState))!.ledgerParameters)).toBe('p12');
            await setSyncState(db, { lastSupplementedHeight: 12 });
            expect(text((await stateAt(db, CONTRACT, null, fetchState))!.ledgerParameters)).toBe('params10');
        });

        it('reports a used-up indexer budget instead of a silent null', async () => {
            await supplyBlocks(twoStates);
            const fetchParameters = vi.fn(async () => { throw new IndexerBudgetExhausted(500); });
            await expect(stateAt(db, CONTRACT, null, vi.fn(), fetchParameters)).rejects.toBeInstanceOf(IndexerBudgetExhausted);
        });

        it('tells how far the database is: the supplement cursor and the chain tip', async () => {
            await supplyBlocks(twoStates);
            await storeParams(10);
            await setSyncState(db, { lastIndexedHeight: 20, lastSupplementedHeight: 18, chainHeight: 25 });
            const snap = await stateAt(db, CONTRACT, null, vi.fn());
            expect(snap).toEqual(expect.objectContaining({ coveredHeight: 18, chainHeight: 25 }));
            const fromIndexer = await stateAt(db, CONTRACT, 11, vi.fn(async () => fetched(b64('s10'))));
            expect(fromIndexer).toEqual(expect.objectContaining({ source: 'indexer', coveredHeight: null, chainHeight: 25 }));
        });

        it('returns the block hash and parameters the indexer answered with', async () => {
            await supplyBlocks(twoStates);
            const fetchState = vi.fn(async () => ({ height: null, state: b64('s10'), zswapState: null, blockHash: 'b10', ledgerParameters: b64('p10') }));
            const snap = await stateAt(db, CONTRACT, 11, fetchState);
            expect(snap).toEqual(expect.objectContaining({ source: 'indexer', blockHash: 'b10' }));
            expect(text(snap!.ledgerParameters)).toBe('p10');
        });

        it('ledgerParametersAt reads the stored change in effect, asks the indexer only without one, and is null when nobody knows', async () => {
            await supplyBlocks(twoStates);
            await storeParams(10, 12);
            await setSyncState(db, { lastSupplementedHeight: 12, chainHeight: 14 });
            const fetchParameters = vi.fn(async (height: number | null) => height === 5 ? b64('p5') : null);
            const tip = await ledgerParametersAt(db, null, fetchParameters);
            expect(tip).toEqual(expect.objectContaining({ height: null, coveredHeight: 12, chainHeight: 14 }));
            expect(text(tip!.ledgerParameters)).toBe('params12');
            expect(text((await ledgerParametersAt(db, 11, fetchParameters))!.ledgerParameters)).toBe('params10');
            expect(fetchParameters).not.toHaveBeenCalled();
            expect(text((await ledgerParametersAt(db, 5, fetchParameters))!.ledgerParameters)).toBe('p5');
            expect(await ledgerParametersAt(db, 4, fetchParameters)).toBeNull();
        });
    });

    describe('compactStoredContractState', () => {
        /** Rows as an older version stored them: full state per action, no hash. */
        async function legacyRows(): Promise<void> {
            const [a10] = await seedCalls(10, [CONTRACT]);
            const [a12, b12] = await seedCalls(12, [CONTRACT, OTHER]);
            for (const [ID, state] of [[a10, 'x'], [a12, 'y'], [b12, 'z']]) {
                await db.run(cds.ql.UPDATE.entity(ContractActions).set({ state: capBinaryInput(b64(state)) }).where({ ID }));
            }
        }

        it('moves the newest state per contract into ContractStates and hashes every action', async () => {
            await legacyRows();
            const report = await compactStoredContractState(db, { policy: contractStatePolicy('none'), batchSize: 2 });
            expect(report).toEqual({ contracts: 2, currentStatesWritten: 2, actionsHashed: 3, statesCleared: 3 });

            expect(await storedStates()).toEqual({ [CONTRACT]: undefined, [OTHER]: undefined });
            const hashes = (await db.run(cds.ql.SELECT.from(ContractActions).columns('stateHash'))).map((r) => r.stateHash).sort();
            expect(hashes).toEqual([sha256('x'), sha256('y'), sha256('z')].sort());
            const current = await db.run(cds.ql.SELECT.one.from(ContractStates).columns('height', 'state').where({ contractAddress: CONTRACT }));
            expect(Number(current?.height)).toBe(12);
            expect((await readCapBinary(current?.state))?.toString('utf8')).toBe('y');

            // Idempotent: nothing left to move.
            expect(await compactStoredContractState(db, { policy: contractStatePolicy('none') }))
                .toEqual({ contracts: 0, currentStatesWritten: 0, actionsHashed: 0, statesCleared: 0 });
        });

        it('keeps the state of a deploy in every mode', async () => {
            const [deploy] = await seedCalls(10, [{ address: CONTRACT, actionType: 'DEPLOY' }]);
            const [call] = await seedCalls(12, [CONTRACT]);
            for (const [ID, state] of [[deploy, 'd'], [call, 'c']]) {
                await db.run(cds.ql.UPDATE.entity(ContractActions).set({ state: capBinaryInput(b64(state)) }).where({ ID }));
            }
            const report = await compactStoredContractState(db, { policy: contractStatePolicy('none') });
            expect(report.statesCleared).toBe(1);
            const kept = await db.run(cds.ql.SELECT.from(ContractActions).columns('ID', 'state').where({ state: { '!=': null } }));
            expect(kept.map((r) => r.ID)).toEqual([deploy]);
        });

        it('writes nothing on a dry run and keeps watched states', async () => {
            await legacyRows();
            const dry = await compactStoredContractState(db, { policy: contractStatePolicy('none'), dryRun: true });
            expect(dry).toEqual({ contracts: 2, currentStatesWritten: 2, actionsHashed: 3, statesCleared: 3 });
            expect(await db.run(cds.ql.SELECT.from(ContractStates))).toHaveLength(0);

            const report = await compactStoredContractState(db, { policy: contractStatePolicy('watched', [OTHER]) });
            expect(report.statesCleared).toBe(2);
            expect(await storedStates()).toEqual({ [CONTRACT]: undefined, [OTHER]: 'z' });
        });
    });
});

describe('LedgerPayloadDecoder and system transactions', () => {
    it('marks a system transaction absent without trying to decode it', async () => {
        const blockId = await seedBlock(db, 10, { hash: '0xsys' });
        const txId = await seedTransaction(db, blockId, { raw: midnightExtrinsicRaw(20), transactionType: 'SYSTEM' });
        await setSyncState(db, { lastIndexedHeight: 20, lastDecodedHeight: null });

        const decoder = new LedgerPayloadDecoder({ batchSize: 10, intervalMs: 1, lagBlocks: 2, decode: (bytes: Uint8Array) => decodeLedgerPayload(bytes) });
        await decoder.init(db);
        const result = await decoder.runOnce();

        expect(result).toEqual(expect.objectContaining({ decoded: 0, failed: 0, absent: 1 }));
        expect(decodeLedgerPayload).not.toHaveBeenCalled();
        const tx = await db.run(cds.ql.SELECT.one.from(Transactions).columns('payloadDecode').where({ ID: txId }));
        expect(tx?.payloadDecode).toBe('absent');
    });
});
