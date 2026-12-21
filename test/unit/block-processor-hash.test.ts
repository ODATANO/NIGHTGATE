/** BlockProcessor parsing: extrinsic hashes and types, outcomes, timestamps, runtime metadata and versions, public helpers. */

const selectColumnsWhereSpy = vi.hoisted(() => (vi.fn()));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        log: mockedCdsLog(),
        env: {
            requires: {
                nightgate: {
                    palletMap: {
                        10: { name: 'Contracts', txType: 'contract_call' },
                        15: { name: 'Zswap', txType: 'shielded_transfer', isShielded: true }
                    }
                }
            }
        },
        ql: {
            SELECT: {
                one: {
                    from: vi.fn().mockReturnValue({
                        columns: vi.fn().mockReturnValue({
                            where: selectColumnsWhereSpy
                        })
                    })
                }
            },
            INSERT: {
                into: vi.fn().mockReturnValue({
                    entries: vi.fn()
                })
            },
            UPDATE: {
                entity: vi.fn().mockReturnValue({
                    set: vi.fn().mockReturnValue({
                        where: vi.fn()
                    })
                })
            }
        },
        connect: {
            to: vi.fn()
        },
        utils: {
            uuid: vi.fn(() => 'uuid-1')
        }
    };
    cds.default = cds;
    return cds;
});

import cds from '@sap/cds';
import { BlockProcessor } from '../../srv/crawler/BlockProcessor';
import { isTransientError } from '../../srv/utils/retry';
import { compact, timestampHex, unsignedExtrinsic } from '../fixtures/node-encoding';

// ============================================================================
// blake2b-256 Extrinsic Hashing
// ============================================================================

describe('hashExtrinsic: blake2b-256', () => {
    const processor = new BlockProcessor({} as any);

    it('produces 64 lowercase hex characters without 0x', () => {
        const hex = '0xdeadbeef01020304';
        const result = (processor as any).hashExtrinsic(hex);
        expect(result).toMatch(/^[0-9a-f]{64}$/);
    });

    it('handles hex without 0x prefix', () => {
        const withPrefix = (processor as any).hashExtrinsic('0xdeadbeef');
        const withoutPrefix = (processor as any).hashExtrinsic('deadbeef');
        expect(withPrefix).toBe(withoutPrefix);
    });

    it('produces the published blake2b-256 of empty input', () => {
        expect((processor as any).hashExtrinsic('0x')).toBe('0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8');
    });
});

describe('classifyExtrinsic and mapPalletCall', () => {
    const processor = new BlockProcessor({} as any);

    it('classifies too-short extrinsics as system', () => {
        expect((processor as any).classifyExtrinsic('0x12')).toMatchObject({
            txType: 'system',
            isShielded: false,
            isSystem: true
        });
    });

    it('maps Contracts calls to specific tx types', () => {
        expect((processor as any).classifyExtrinsic(unsignedExtrinsic(10, 0)).txType).toBe('contract_call');
        expect((processor as any).classifyExtrinsic(unsignedExtrinsic(10, 1)).txType).toBe('contract_deploy');
        expect((processor as any).classifyExtrinsic(unsignedExtrinsic(10, 2)).txType).toBe('contract_update');
    });

    it('uses pallet overrides from config for classification', () => {
        expect((processor as any).classifyExtrinsic(unsignedExtrinsic(15, 0))).toMatchObject({
            txType: 'shielded_transfer',
            isShielded: true,
            isSystem: false
        });
    });

    it('returns unknown for unmapped pallet indices', () => {
        expect((processor as any).mapPalletCall(99, 0)).toEqual({
            txType: 'unknown',
            isShielded: false,
            isSystem: false
        });
    });

    it('derives deterministic metadata helpers for contract transactions', () => {
        expect((processor as any).toContractActionType('contract_call')).toBe('CALL');
        expect((processor as any).toContractActionType('night_transfer')).toBeNull();
        expect((processor as any).extrinsicSize('0x0c040a02')).toBe(4);
    });
});

// ============================================================================
// Extrinsic outcomes from System.Events
// ============================================================================

describe('System.Events outcome decoding', () => {
    test('maps canonical success/failure events by applyExtrinsic index and leaves missing outcomes unknown', () => {
        const processor = new BlockProcessor({} as any);
        const record = (index: number, method: string, section = 'system') => ({
            phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => index } },
            event: { section, method }
        });
        const registry = {
            createType: vi.fn(() => [
                record(0, 'ExtrinsicSuccess'),
                record(1, 'SomethingElse', 'midnight'),
                record(2, 'ExtrinsicSuccess'),
                record(2, 'ExtrinsicFailed')
            ])
        };

        const events: Map<number, any> = (processor as any).decodeBlockEvents('0xevents', registry, 'block', 3);
        expect([...events.entries()].filter(([, e]) => e.outcome).map(([i, e]) => [i, e.outcome])).toEqual([[0, 'SUCCESS'], [2, 'FAILURE']]);
        expect(events.get(1)?.outcome).toBeUndefined();
    });

    test('refuses a block with extrinsics whose events are missing or undecodable', () => {
        const processor = new BlockProcessor({} as any);
        expect((processor as any).decodeBlockEvents(null, {}, 'block 7', 0)).toBeNull();
        let err: Error | undefined;
        try { (processor as any).decodeBlockEvents(null, {}, 'block 7', 2); } catch (e) { err = e as Error; }
        expect(err?.message).toMatch(/No System.Events for block 7/);
        expect(isTransientError(err!)).toBe(true);
        const broken = { createType: () => { throw new Error('bad metadata'); } };
        try { (processor as any).decodeBlockEvents('0xbad', broken, 'block 8', 1); err = undefined; } catch (e) { err = e as Error; }
        expect(err?.message).toMatch(/do not decode: bad metadata/);
        expect(isTransientError(err!)).toBe(false);
    });
});

// ============================================================================
// Block timestamp
// ============================================================================

describe('block timestamp: SCALE u64 LE parsing', () => {
    const provider = {
        getStorage: vi.fn()
    } as any;
    const processor = new BlockProcessor(provider);

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('parses a known SCALE u64 LE timestamp correctly', async () => {
        // 1700000000000 ms = 1700000000 seconds (2023-11-14T22:13:20Z)
        // LE bytes: 00 68 E5 CF 8B 01 00 00
        const hex = '0x0068e5cf8b010000';
        provider.getStorage.mockResolvedValueOnce(hex);
        await expect((processor as any).getBlockTimestampHex('0xblock').then((hex: string | null) => (processor as any).parseTimestampHex(hex))).resolves.toBe(1700000000);
    });

    it('parses zero timestamp', async () => {
        const hex = '0x0000000000000000';
        provider.getStorage.mockResolvedValueOnce(hex);
        await expect((processor as any).getBlockTimestampHex('0xblock').then((hex: string | null) => (processor as any).parseTimestampHex(hex))).resolves.toBe(0);
    });

    it('handles typical Substrate timestamp (ms precision)', async () => {
        // 1577836800000 ms = 1577836800 s (2020-01-01 00:00:00 UTC)
        provider.getStorage.mockResolvedValueOnce(timestampHex(1_577_836_800_000n));
        await expect((processor as any).getBlockTimestampHex('0xblock').then((hex: string | null) => (processor as any).parseTimestampHex(hex))).resolves.toBe(1577836800);
    });

    it('returns null (never the wall clock) when the storage lookup fails', async () => {
        const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        provider.getStorage.mockRejectedValueOnce(new Error('storage unavailable'));

        try {
            await expect((processor as any).getBlockTimestampHex('0xblock').then((hex: string | null) => (processor as any).parseTimestampHex(hex))).resolves.toBeNull();
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to read on-chain timestamp'));
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('resolveTimestamp takes the Timestamp.set inherent when the storage is gone, and refuses without either', () => {
        // Extrinsic 0 is Timestamp.set (pallet 1, call 0) with the milliseconds as a compact number.
        const hex = unsignedExtrinsic(1, 0, [...compact(1_700_000_000_000n)]);
        expect((processor as any).resolveTimestamp(null, [hex], 'height 9')).toBe(1_700_000_000);
        expect(() => (processor as any).resolveTimestamp(null, ['0x' + 'aa'.repeat(20)], 'height 9')).toThrow(/No timestamp for height 9/);
        expect(() => (processor as any).resolveTimestamp(null, [], 'height 9')).toThrow(/No timestamp/);
    });
});

// ============================================================================
// Runtime metadata and spec version
// ============================================================================

describe('pallet map and spec version of a runtime', () => {
    const processor = new BlockProcessor({} as any);

    it('resolves the pallet map from runtime metadata by NAME (renumbered pallets cannot become unknown silently)', () => {
        const warnSpy = vi.spyOn(cds.log('nightgate:crawler'), 'warn').mockImplementation(() => {});
        try {
            const fakeRegistry = { metadata: { pallets: [
                { name: 'System', index: 0 },
                { name: 'Timestamp', index: 1 },
                { name: 'Midnight', index: 7 },        // moved from 5
                { name: 'BrandNewPallet', index: 5 }   // took the old ledger index
            ] } };
            const map = (processor as any).palletMapFromMetadata(fakeRegistry, 4242);
            expect((processor as any).mapPalletCall(7, 0, map)).toMatchObject({ txType: 'contract_call' });
            expect((processor as any).mapPalletCall(5, 0, map)).toMatchObject({ txType: 'unknown' });
            expect((processor as any).mapPalletCall(1, 0, map)).toMatchObject({ isSystem: true });
            // The processor's default map is untouched: the metadata map belongs to its runtime version only.
            expect((processor as any).mapPalletCall(5, 0)).toMatchObject({ txType: 'contract_call' });
            expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/moved from the default indices: Midnight@7/));
            expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/BrandNewPallet@5/));
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('validSpecVersion: 0 is a version, null / empty / false are not (they would alias runtime 0)', () => {
        expect((processor as any).validSpecVersion({ specVersion: 0 }, 'h')).toBe(0);
        expect((processor as any).validSpecVersion({ specVersion: '12' }, 'h')).toBe(12);
        for (const bad of [null, '', false, undefined, -1, 1.5, 'abc']) {
            expect(() => (processor as any).validSpecVersion({ specVersion: bad }, 'height 9'), String(bad)).toThrow(/No runtime version/);
        }
        expect(() => (processor as any).validSpecVersion(null, 'height 9')).toThrow(/No runtime version/);
    });

    it('refuses a metadata without a readable pallet list instead of guessing the default indices', () => {
        expect(() => (processor as any).palletMapFromMetadata({ metadata: { pallets: [] } }, 4243)).toThrow(/lists no pallets/);
        expect(() => (processor as any).palletMapFromMetadata({ metadata: {} }, 4244)).toThrow(/lists no pallets/);
        const throwing = { get metadata() { throw new Error('unsupported v16 layout'); } };
        expect(() => (processor as any).palletMapFromMetadata(throwing, 4245)).toThrow(/unsupported metadata representation/);
    });
});

// ============================================================================
// protocolVersion from RuntimeVersion
// ============================================================================

describe('getProtocolVersion: RuntimeVersion per-block query', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('asks the node at each block hash, so a block after an upgrade reports the new version', async () => {
        const provider = {
            getRuntimeVersion: vi.fn()
                .mockResolvedValueOnce({ specVersion: 5 })
                .mockResolvedValueOnce({ specVersion: 6 })
        } as any;
        const processor = new BlockProcessor(provider);

        await expect((processor as any).getProtocolVersion('0xpre-upgrade')).resolves.toBe(5);
        await expect((processor as any).getProtocolVersion('0xpost-upgrade')).resolves.toBe(6);
        expect(provider.getRuntimeVersion.mock.calls).toEqual([['0xpre-upgrade'], ['0xpost-upgrade']]);
    });

    it('never falls back to a previously fetched version: a failed or empty answer refuses the block (transient)', async () => {
        const provider = {
            getRuntimeVersion: vi.fn()
        } as any;
        const processor = new BlockProcessor(provider);
        provider.getRuntimeVersion
            .mockResolvedValueOnce({ specVersion: 42 })
            .mockRejectedValueOnce(new Error('runtime unavailable'))
            .mockResolvedValueOnce(null);
        await expect((processor as any).getProtocolVersion('0xabc')).resolves.toBe(42);
        const failed = await (processor as any).getProtocolVersion('0xdef').then(() => null, (e: Error) => e);
        expect(failed?.message).toMatch(/No runtime version for block 0xdef: runtime unavailable/);
        expect(isTransientError(failed!)).toBe(true);
        await expect((processor as any).getProtocolVersion('0xnull')).rejects.toThrow(/No runtime version for block 0xnull/);
    });
});

describe('BlockProcessor public helpers', () => {
    it('resolves the hash and processes the block with parent enforcement (height path)', async () => {
        const provider = {
            getBlockHash: vi.fn().mockResolvedValue('0xblockhash')
        } as any;
        const processor = new BlockProcessor(provider);
        const processFromNodeSpy = vi.spyOn(processor as any, 'processFromNode').mockResolvedValue({
            blockHeight: 7,
            blockHash: '0xblockhash',
            transactionCount: 0,
            processingTimeMs: 1
        });

        await expect(processor.processBlockByHeight(7)).resolves.toEqual(expect.objectContaining({
            blockHeight: 7,
            blockHash: '0xblockhash'
        }));
        expect(provider.getBlockHash).toHaveBeenCalledWith(7);
        // Height-sequenced path: a missing parent is an index gap → strict.
        expect(processFromNodeSpy).toHaveBeenCalledWith('0xblockhash', expect.any(Number), { requireParent: true });
    });

    it('processes hash-addressed blocks without parent enforcement (on-demand path)', async () => {
        const processor = new BlockProcessor({} as any);
        const processFromNodeSpy = vi.spyOn(processor as any, 'processFromNode').mockResolvedValue({
            blockHeight: 7,
            blockHash: '0xblockhash',
            transactionCount: 0,
            processingTimeMs: 1
        });

        await processor.processBlockByHash('0xblockhash');
        expect(processFromNodeSpy).toHaveBeenCalledWith('0xblockhash', expect.any(Number), { requireParent: false });
    });

    it('throws when no block exists at the requested height', async () => {
        const provider = {
            getBlockHash: vi.fn().mockResolvedValue(null)
        } as any;
        const processor = new BlockProcessor(provider);

        await expect(processor.processBlockByHeight(9)).rejects.toThrow('No block at height 9');
    });

    it('checks block existence from the local DB, by the hash without 0x', async () => {
        const processor = new BlockProcessor({} as any);
        (processor as any).db = {
            run: vi.fn()
                .mockResolvedValueOnce({ ID: 'block-1' })
                .mockResolvedValueOnce(null)
        };

        await expect(processor.blockExists('0xpresent')).resolves.toBe(true);
        await expect(processor.blockExists('0xmissing')).resolves.toBe(false);
        expect(selectColumnsWhereSpy).toHaveBeenCalledWith({ hash: 'present' });
        expect(selectColumnsWhereSpy).toHaveBeenCalledWith({ hash: 'missing' });
    });
});
