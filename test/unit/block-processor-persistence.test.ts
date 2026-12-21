/** The persistence of srv/crawler/BlockProcessor.ts on the in-memory CAP database. The persist path runs for real,
 *  and the tests read the rows it wrote. The node provider is a fake per test. */

import cds from '@sap/cds';
import { BlockProcessor, type PreparedBlockFetched } from '../../srv/crawler/BlockProcessor';
import { AURA_AUTHORITIES_STORAGE_KEY } from '../../srv/crawler/block-author';
import { compact, timestampHex, unsignedExtrinsic, upgradeHex } from '../fixtures/node-encoding';
import { processorOn } from '../fixtures/block-processor';
import { clearChainTables, seedBlock, setSyncState } from '../fixtures/chain-rows';
import { TypeRegistry } from '@polkadot/types/create';
import auraHeaders from '../fixtures/aura-headers.json';
import { Blocks, Transactions, TransactionResults, TransactionFees, ContractActions, UnshieldedUtxos, NightBalances, SyncState } from '#cds-models/midnight';
import type { NightgateConfig } from '../../srv/utils/nightgate-config';

// Boot the in-memory CAP server. Not assigned to a `test` const on purpose
// (would shadow Vitest's global test()).
cds.test(__dirname + '/../..');

let db: cds.DatabaseService;

// ---------------------------------------------------------------------------
// Block-input builders.
// ---------------------------------------------------------------------------

function buildSignedTransferExtrinsic(senderByte: number, receiverByte: number, amount: number): string {
    const payload: number[] = [
        0x84, // signed v4
        0x00, // signer address type: AccountId32
        ...Array(32).fill(senderByte),
        0x01, // signature type: Sr25519
        ...Array(64).fill(0xbb),
        0x00, // immortal era
        0x00, // nonce compact(0)
        0x00, // tip compact(0)
        0x04, // Balances pallet
        0x00, // transfer call
        0x00, // destination address type: AccountId32
        ...Array(32).fill(receiverByte),
        ...compact(amount)
    ];
    return `0x${Buffer.concat([compact(payload.length), Buffer.from(payload)]).toString('hex')}`;
}

/** A node's storage at a block: its timestamp, `LastRuntimeUpgrade` naming `specVersion`, the `extra` keys, nothing else. */
function nodeStorage(seconds: number, specVersion: number, extra: Record<string, string> = {}) {
    return vi.fn(async (key: string) =>
        key === (BlockProcessor as any).TIMESTAMP_STORAGE_KEY ? timestampHex(BigInt(seconds) * 1000n)
            : key === (BlockProcessor as any).LAST_RUNTIME_UPGRADE_STORAGE_KEY ? upgradeHex(specVersion)
                : extra[key] ?? null);
}

beforeAll(async () => {
    await cds.connect.to('db');
    db = cds.db;

    // The [test] profile configures no pallet map. The BlockProcessor reads this one in its constructor.
    const nightgate: NightgateConfig = (cds.env.requires.nightgate ??= {});
    nightgate.palletMap = {
        ...nightgate.palletMap,
        4: { name: 'Balances', txType: 'night_transfer' },
        10: { name: 'Contracts', txType: 'contract_call' },
        15: { name: 'Zswap', txType: 'shielded_transfer', isShielded: true }
    };
});

beforeEach(async () => {
    vi.clearAllMocks();

    await clearChainTables(db);
    await setSyncState(db, { syncStatus: 'stopped', lastIndexedHeight: 0, chainHeight: 0, consecutiveErrors: 0 });
});

describe('BlockProcessor persistence paths', () => {
    // ------------------------------------------------------------------------
    // init() connects the real db.
    // ------------------------------------------------------------------------
    it('initializes the database connection through cds.connect', async () => {
        const processor = new BlockProcessor({} as any);
        await processor.init();

        // Behavioral: init() resolved the framework db. The same connection the
        // suite uses (cds.connect.to('db') is memoized to the in-memory service).
        expect((processor as any).db).toBeTruthy();
        expect((processor as any).db).toBe(db);
    });

    // ------------------------------------------------------------------------
    // Already-indexed short-circuit: no write, no full-block fetch.
    // ------------------------------------------------------------------------
    it('returns early for blocks that are already indexed', async () => {
        // Seed the block so blockExists() is true.
        await seedBlock(db, 42, { hash: 'known' });

        const provider = {
            getHeader: vi.fn().mockResolvedValue({ number: '0x2a' }),
            getBlock: vi.fn()
        };
        const processor = processorOn(db, provider);

        const result = await processor.processBlockByHash('0xknown');
        expect(result).toEqual(expect.objectContaining({
            blockHeight: 42,
            blockHash: '0xknown',
            transactionCount: 0
        }));
        expect(typeof result.processingTimeMs).toBe('number');

        expect(provider.getHeader).toHaveBeenCalledWith('0xknown');
        // The expensive full-block fetch was skipped.
        expect(provider.getBlock).not.toHaveBeenCalled();

        // No duplicate block, no transactions persisted.
        expect((await db.run(cds.ql.SELECT.from(Blocks).where({ hash: 'known' }))).length).toBe(1);
        expect((await db.run(cds.ql.SELECT.from(Transactions))).length).toBe(0);
    });

    it('names the block when the node has no header for an indexed block', async () => {
        await seedBlock(db, 43, { hash: 'gone' });
        const processor = processorOn(db, { getHeader: vi.fn().mockResolvedValue(null), getBlock: vi.fn() });

        await expect(processor.processBlockByHash('0xgone')).rejects.toThrow('No header for 0xgone');
    });

    // The extrinsic is stored as bytes. On PostgreSQL a string in a binary column would be decoded as base64.
    it('stores Transactions.raw as the extrinsic bytes and no second copy as ContractActions.state', async () => {
        const extrinsic = unsignedExtrinsic(10, 0); // contract_call per the injected palletMap
        const provider = {
            getBlock: vi.fn().mockResolvedValue({
                block: { header: { parentHash: '0xnoparent-raw', number: '0x09', stateRoot: '0xstate-raw' }, extrinsics: [extrinsic] },
                justifications: null
            }),
            getRuntimeVersion: vi.fn().mockResolvedValue({ specVersion: 77 }),
            getStorage: nodeStorage(1_700_000_000, 77)
        };
        const processor = processorOn(db, provider);
        // No event fixture: the block's extrinsics emitted nothing.
        vi.spyOn(processor as any, 'decodeBlockEvents').mockReturnValue(new Map());
        await processor.processBlockByHash('0xrawbytes');
        // LargeBinary is left out of a default projection; ask for it.
        const txRows = await db.run(cds.ql.SELECT.from(Transactions).columns('ID', 'raw'));
        expect(txRows).toHaveLength(1);
        // CAP hands a LargeBinary back as a Readable of the stored bytes.
        const raw = txRows[0].raw;
        const chunks: Buffer[] = [];
        for await (const c of raw as AsyncIterable<Buffer | string>) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const stored = Buffer.concat(chunks);
        expect(stored.toString('hex')).toBe(extrinsic.slice(2));
        const actions = await db.run(cds.ql.SELECT.from(ContractActions).columns('ID', 'state'));
        expect(actions).toHaveLength(1);
        expect(actions[0].state).toBeNull();
    });

    it('stores the validator and the slot of a block, read from a mainnet header', async () => {
        const [block] = auraHeaders.blocks;
        const authorities = new TypeRegistry().createType('Vec<H256>', block.parentAuthorities).toHex();
        const provider = {
            getBlock: vi.fn().mockResolvedValue({ block: { header: block.header, extrinsics: [] }, justifications: null }),
            getRuntimeVersion: vi.fn().mockResolvedValue({ specVersion: 77 }),
            getStorage: nodeStorage(1_700_000_000, 77, { [AURA_AUTHORITIES_STORAGE_KEY]: authorities })
        };
        const processor = processorOn(db, provider);
        vi.spyOn(processor as any, 'decodeBlockEvents').mockReturnValue(new Map());

        await processor.processBlockByHash(block.hash);

        const row = await db.run(cds.ql.SELECT.one.from(Blocks).columns('author', 'slot', 'height').where({ hash: block.hash.slice(2) }));
        expect(row?.author).toBe(block.author.slice(2));
        expect(Number(row?.slot)).toBe(block.slot);
        expect(Number(row?.height)).toBe(block.height);
        expect(provider.getStorage).toHaveBeenCalledWith(AURA_AUTHORITIES_STORAGE_KEY, block.header.parentHash);
    });

    it('persists a new block, transactions, and sync state in one DB transaction', async () => {
        // Seed the parent block so parent_ID resolves.
        const parentId = await seedBlock(db, 4, { hash: 'parent', protocolVersion: 77, timestamp: 1_699_999_999, stateRoot: 'state-parent' });

        const extrinsics = [
            unsignedExtrinsic(0, 0),   // System → system
            unsignedExtrinsic(10, 0),  // Contracts call 0 → contract_call
            unsignedExtrinsic(10, 1),  // Contracts call 1 → contract_deploy
            unsignedExtrinsic(10, 2),  // Contracts call 2 → contract_update
            unsignedExtrinsic(15, 0)   // Zswap → shielded_transfer (from injected palletMap)
        ];
        const provider = {
            getBlock: vi.fn().mockResolvedValue({
                block: {
                    header: {
                        parentHash: '0xparent',
                        number: '0x05',
                        stateRoot: '0xstate',
                        digest: {
                            logs: ['0x0642414245deadbeef']
                        }
                    },
                    extrinsics
                },
                justifications: null
            }),
            getRuntimeVersion: vi.fn().mockResolvedValue({ specVersion: 77 }),
            getStorage: nodeStorage(1_700_000_000, 77)
        };

        const processor = processorOn(db, provider);
        vi.spyOn(processor as any, 'getEventRegistry').mockResolvedValue({});
        // Outcomes only: the pallet named no contract and reported no ledger
        // transaction, so classification falls back to the pallet map.
        vi.spyOn(processor as any, 'decodeBlockEvents').mockReturnValue(
            new Map(extrinsics.map((_, index) => [index, {
                outcome: 'SUCCESS', applied: false, partialSuccess: false,
                created: [], spent: [], contracts: []
            }]))
        );

        const result = await processor.processBlockByHash('0xnew');

        expect(result).toEqual(expect.objectContaining({
            blockHeight: 5,
            blockHash: '0xnew',
            transactionCount: 5
        }));

        // --- Block row ---
        const blockRow = await db.run(cds.ql.SELECT.one.from(Blocks).where({ hash: 'new' }));
        expect(blockRow).toEqual(expect.objectContaining({
            hash: 'new',
            protocolVersion: 77,
            timestamp: '1700000000',
            // The digest names no AURA slot, so no validator is stored.
            author: null,
            slot: null,
            stateRoot: 'state',
            parent_ID: parentId
        }));
        // CAP returns an Integer64 as a string.
        expect(Number(blockRow?.height)).toBe(5);
        const blockId = blockRow?.ID;

        // --- Transactions (ordered by index within block) ---
        const txRows = (await db.run(cds.ql.SELECT.from(Transactions)))
            .sort((a: any, b: any) => a.indexInBlock - b.indexInBlock);
        expect(txRows).toHaveLength(5);
        expect(txRows.map((t) => t.txType)).toEqual([
            'system', 'contract_call', 'contract_deploy', 'contract_update', 'shielded_transfer'
        ]);
        expect(txRows.map((t) => t.transactionType)).toEqual([
            'SYSTEM', 'REGULAR', 'REGULAR', 'REGULAR', 'REGULAR'
        ]);
        // System: no. Regular: unknown until the payload is decoded, unless the pallet map says so.
        expect(txRows.map((t) => t.isShielded)).toEqual([false, null, null, null, true]);
        expect(txRows.map((t) => t.size)).toEqual([4, 4, 4, 4, 4]);
        expect(txRows.map((t) => t.hasProof)).toEqual([false, null, null, null, true]);
        // A circuit name comes from the decoded payload. The pallet call is no circuit.
        expect(txRows.map((t) => t.circuit)).toEqual([null, null, null, null, null]);
        // No contract address is minted from the extrinsic hash: the ledger
        // payload is not decoded, so the column is null for every row.
        expect(txRows.every((t) => t.contractAddress === null)).toBe(true);
        expect(txRows.every((t) => t.block_ID === blockId)).toBe(true);
        expect(txRows.every((t) => /^[0-9a-f]{64}$/.test(t.extrinsicHash))).toBe(true);

        // --- Transaction results: one SUCCESS per tx, linked to the tx ---
        const txIds = new Set(txRows.map((t) => t.ID));
        const resultRows = await db.run(cds.ql.SELECT.from(TransactionResults));
        expect(resultRows).toHaveLength(5);
        expect(resultRows.every((r) => r.status === 'SUCCESS')).toBe(true);
        expect(resultRows.every((r) => r.outcomeSource === 'substrate-system-events')).toBe(true);
        expect(resultRows.every(r => r.transaction_ID !== null && txIds.has(r.transaction_ID))).toBe(true);

        // --- Transaction fees: one zero-fee row per tx ---
        const feeRows = await db.run(cds.ql.SELECT.from(TransactionFees));
        expect(feeRows).toHaveLength(5);
        expect(feeRows.every((f) => String(f.paidFees) === '0' && String(f.estimatedFees) === '0')).toBe(true);
        expect(feeRows.every(f => f.transaction_ID !== null && txIds.has(f.transaction_ID))).toBe(true);

        // --- Contract actions: CALL/DEPLOY/UPDATE for the three Contracts txs ---
        const actionRows = (await db.run(cds.ql.SELECT.from(ContractActions).orderBy('blockHeight', 'indexInBlock', 'actionIndex')));
        expect(actionRows).toHaveLength(3);
        // In the order of the chain. No circuit name until the payload is decoded.
        expect(actionRows.map((a) => a.circuit)).toEqual([null, null, null]);
        expect(actionRows.map((a) => a.actionType)).toEqual(['CALL', 'DEPLOY', 'UPDATE']);
        expect(actionRows.every((a) => a.contractAddress === null)).toBe(true);
        expect(actionRows.every((a) => txIds.has(a.transaction_ID))).toBe(true);

        // --- SyncState advanced to the new tip ---
        const sync = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
        expect(Number(sync?.lastIndexedHeight)).toBe(5);
        expect(sync?.lastIndexedHash).toBe('new');
        expect(sync?.syncStatus).toBe('syncing');
        expect(typeof sync?.lastIndexedAt).toBe('string');
    });

    // ------------------------------------------------------------------------
    // A block without a readable runtime version or timestamp is refused.
    // ------------------------------------------------------------------------
    it('refuses to persist a block whose runtime version or timestamp cannot be determined (no wall-clock, no version 0)', async () => {
        const provider = {
            getBlock: vi.fn().mockResolvedValue({
                block: {
                    header: {
                        parentHash: '0xmissing-parent',
                        number: '0x06',
                        stateRoot: '0xstate-2'
                    },
                    extrinsics: ['0x' + 'aa'.repeat(60)]
                },
                justifications: null
            }),
            getRuntimeVersion: vi.fn().mockRejectedValue(new Error('runtime unavailable')),
            getStorage: vi.fn().mockResolvedValue(null)
        };
        const processor = processorOn(db, provider);
        const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            // runtime version unavailable -> refused, never a previous version's map
            await expect(processor.processBlockByHash('0xfallback')).rejects.toThrow(/No runtime version for block 0xfallback/);
            expect(await db.run(cds.ql.SELECT.one.from(Blocks).where({ hash: 'fallback' }))).toBeFalsy();

            // runtime known, timestamp storage empty and no inherent -> refused, nothing persisted
            provider.getRuntimeVersion.mockResolvedValue({ specVersion: 7 });
            await expect(processor.processBlockByHash('0xfallback')).rejects.toThrow(/No timestamp for block 0xfallback/);
            expect(await db.run(cds.ql.SELECT.one.from(Blocks).where({ hash: 'fallback' }))).toBeFalsy();
            expect(await db.run(cds.ql.SELECT.from(Transactions))).toHaveLength(0);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('refuses to persist a block with extrinsics whose events cannot be read', async () => {
        const provider = {
            getBlock: vi.fn().mockResolvedValue({
                block: { header: { parentHash: '0xnoparent-ev', number: '0x0b', stateRoot: '0xstate-ev' }, extrinsics: [unsignedExtrinsic(10, 0)] },
                justifications: null
            }),
            getRuntimeVersion: vi.fn().mockResolvedValue({ specVersion: 77 }),
            getStorage: nodeStorage(1_700_000_000, 77)
        };
        const processor = processorOn(db, provider);
        await expect(processor.processBlockByHash('0xnoevents')).rejects.toThrow(/System.Events/);
        expect(await db.run(cds.ql.SELECT.one.from(Blocks).where({ hash: 'noevents' }))).toBeFalsy();
        expect(await db.run(cds.ql.SELECT.from(Transactions).where({ extrinsicHash: { like: '%' } }))).toHaveLength(0);
    });

    // ------------------------------------------------------------------------
    // A signed transfer is NOT projected into a UTXO or sender/receiver balances.
    // ------------------------------------------------------------------------
    it('does not project a transfer, sender or balance from an undecoded extrinsic', async () => {
        // The payload is not decoded. A signed extrinsic whose arguments parse as MultiAddress and Compact
        // must not become a NIGHT transfer and must not touch UnshieldedUtxos or NightBalances.
        await seedBlock(db, 8, { hash: 'parent-3', protocolVersion: 88, timestamp: 1_700_099_999, stateRoot: 'state-parent-3' });

        const transferExtrinsic = buildSignedTransferExtrinsic(0x11, 0x22, 100);
        const provider = {
            getBlock: vi.fn().mockResolvedValue({
                block: {
                    header: {
                        parentHash: '0xparent-3',
                        number: '0x09',
                        stateRoot: '0xstate-3',
                        digest: { logs: [] }
                    },
                    extrinsics: [transferExtrinsic]
                },
                justifications: null
            }),
            getRuntimeVersion: vi.fn().mockResolvedValue({ specVersion: 88 }),
            getStorage: nodeStorage(1_700_100_000, 88)
        };

        const processor = processorOn(db, provider);
        // No event fixture: the block's extrinsics emitted nothing.
        vi.spyOn(processor as any, 'decodeBlockEvents').mockReturnValue(new Map());
        await expect(processor.processBlockByHash('0xtransfer')).resolves.toEqual(expect.objectContaining({
            blockHeight: 9,
            transactionCount: 1
        }));

        const txRows = await db.run(cds.ql.SELECT.from(Transactions));
        expect(txRows).toHaveLength(1);
        expect(txRows[0]).toEqual(expect.objectContaining({
            senderAddress: null,
            receiverAddress: null,
            nightAmount: null,
            contractAddress: null
        }));
        expect(await db.run(cds.ql.SELECT.from(UnshieldedUtxos))).toHaveLength(0);
        expect(await db.run(cds.ql.SELECT.from(NightBalances))).toHaveLength(0);
    });
});

// persistPreparedBlock and processBlockByHeight refuse a block after block 0 whose parent is not indexed. Such a gap
// fails loudly instead of writing parent_ID = null. processBlockByHash stores the block without a parent.
describe('parent enforcement (height-sequenced paths)', () => {
    function preparedBlock(height: number, hash: string, parentHash: string): PreparedBlockFetched {
        return {
            blockHash: hash,
            height,
            signedBlock: {
                block: {
                    header: {
                        parentHash,
                        number: `0x${height.toString(16)}`,
                        stateRoot: '0xstate',
                        extrinsicsRoot: '0x00',
                        digest: { logs: [] }
                    },
                    extrinsics: []
                },
                justifications: null
            },
            protocolVersion: 1,
            palletMap: new Map(),
            timestamp: 1_700_000_000 + height,
            extrinsicEvents: null,
            fetchStartedAt: Date.now(),
            fetchCompletedAt: Date.now(),
            alreadyIndexed: false
        };
    }

    it('rejects a pipeline block whose parent is missing and persists nothing', async () => {
        const processor = processorOn(db, {});

        await expect(
            processor.persistPreparedBlock(preparedBlock(7, '0xorphan', '0xmissing-parent'))
        ).rejects.toThrow('refusing to persist an orphan');

        const rows = await db.run(cds.ql.SELECT.from(Blocks).where({ hash: 'orphan' }));
        expect(rows.length).toBe(0);
    });

    it('stores a block fetched by hash whose parent is not indexed, without a parent', async () => {
        const provider = {
            getBlock: vi.fn().mockResolvedValue({
                block: { header: { parentHash: '0xmissing-parent', number: '0x09', stateRoot: '0xstate', digest: { logs: [] } }, extrinsics: [] },
                justifications: null
            }),
            getRuntimeVersion: vi.fn().mockResolvedValue({ specVersion: 77 }),
            getStorage: nodeStorage(1_700_000_000, 77)
        };
        const processor = processorOn(db, provider);
        vi.spyOn(processor as any, 'getEventRegistry').mockResolvedValue({});
        vi.spyOn(processor as any, 'decodeBlockEvents').mockReturnValue(new Map());

        await expect(processor.processBlockByHash('0xby-hash')).resolves.toMatchObject({ blockHeight: 9 });
        const row = await db.run(cds.ql.SELECT.one.from(Blocks).where({ hash: 'by-hash' }));
        expect(row).toBeTruthy();
        expect(row?.parent_ID).toBeNull();
    });

    it('writes a block and the sync state in one transaction: a failing last write leaves no block behind', async () => {
        await seedBlock(db, 6, { hash: 'parent-6' });
        const processor = processorOn(db, {});
        // Every statement runs as before, only the closing sync state update fails.
        const failing = Object.create(db);
        failing.tx = (fn: (tx: any) => Promise<unknown>) => db.tx((tx: any) => fn(new Proxy(tx, {
            get: (target, key) => key !== 'run' ? Reflect.get(target, key) : (q: any) =>
                JSON.stringify(q?.UPDATE?.entity ?? '').includes('SyncState') ? Promise.reject(new Error('sync state write failed')) : target.run(q)
        })));
        (processor as any).db = failing;

        await expect(processor.persistPreparedBlock(preparedBlock(7, '0xchild-7', '0xparent-6'))).rejects.toThrow('sync state write failed');
        expect(await db.run(cds.ql.SELECT.from(Blocks).where({ hash: 'child-7' }))).toHaveLength(0);
        const sync = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
        expect(Number(sync?.lastIndexedHeight)).toBe(0);
    });

    it('persists genesis (height 0) without a parent', async () => {
        const processor = processorOn(db, {});

        const result = await processor.persistPreparedBlock(preparedBlock(0, '0xgenesis', '0x' + '00'.repeat(32)));
        expect(result.blockHeight).toBe(0);

        const row = await db.run(cds.ql.SELECT.one.from(Blocks).where({ hash: 'genesis' }));
        expect(row).toBeTruthy();
        expect(row?.parent_ID).toBeNull();
    });

    it('persists and links a pipeline block whose parent is indexed', async () => {
        const parentId = await seedBlock(db, 6, { hash: 'parent-6' });
        const processor = processorOn(db, {});

        const result = await processor.persistPreparedBlock(preparedBlock(7, '0xchild-7', '0xparent-6'));
        expect(result.blockHeight).toBe(7);

        const row = await db.run(cds.ql.SELECT.one.from(Blocks).where({ hash: 'child-7' }));
        expect(row?.parent_ID).toBe(parentId);
    });

    it('treats a block another writer landed meanwhile as already indexed instead of failing it', async () => {
        await seedBlock(db, 6, { hash: 'parent-6' });
        const processor = processorOn(db, {});
        const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});

        try {
            // Both preps were fetched before either landed: alreadyIndexed is false on both.
            const first = await processor.persistPreparedBlock(preparedBlock(7, '0xchild-7', '0xparent-6'));
            expect(first.blockHeight).toBe(7);

            const twin = await processor.persistPreparedBlock(preparedBlock(7, '0xchild-7', '0xparent-6'));
            expect(twin).toMatchObject({ blockHeight: 7, blockHash: '0xchild-7', transactionCount: 0 });
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('indexed by another writer'));

            const rows = await db.run(cds.ql.SELECT.from(Blocks).where({ hash: 'child-7' }));
            expect(rows.length).toBe(1);
            const state = await db.run(cds.ql.SELECT.one.from(SyncState).where({ ID: 'SINGLETON' }));
            expect(Number(state?.lastIndexedHeight)).toBe(7);
            expect(state?.syncStatus).toBe('syncing');
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('propagates a unique violation when the block is not there (a real fault, not a twin)', async () => {
        const processor = processorOn(db, {});
        vi.spyOn(processor as any, 'blockExists').mockResolvedValue(false);
        const dbSpy = vi.spyOn(db, 'tx').mockRejectedValue(new Error('duplicate key value violates unique constraint "midnight_transactions_hash"'));

        try {
            await expect(
                processor.persistPreparedBlock(preparedBlock(0, '0xgenesis-dup', '0x' + '00'.repeat(32)))
            ).rejects.toThrow('duplicate key value');
        } finally {
            dbSpy.mockRestore();
        }
    });
});
