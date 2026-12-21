/** Values in the encoding a Midnight node answers with: SCALE numbers, extrinsics and storage values. */

/** A SCALE compact number, in the one-, two-, four-byte or big-integer mode. */
export function compact(value: number | bigint): Buffer {
    const v = BigInt(value);
    if (v < 1n << 6n) return Buffer.from([Number(v << 2n)]);
    if (v < 1n << 14n) { const b = Buffer.alloc(2); b.writeUInt16LE(Number((v << 2n) | 1n)); return b; }
    if (v < 1n << 30n) { const b = Buffer.alloc(4); b.writeUInt32LE(Number((v << 2n) | 2n)); return b; }
    const bytes: number[] = [];
    for (let rest = v; rest > 0n; rest >>= 8n) bytes.push(Number(rest & 0xffn));
    return Buffer.from([((bytes.length - 4) << 2) | 3, ...bytes]);
}

/** An unsigned v4 extrinsic: its length, the version byte, pallet and call index, then `args`. */
export function unsignedExtrinsicBytes(pallet: number, call: number, args: number[] = []): Buffer {
    const body = Buffer.from([0x04, pallet, call, ...args]);
    return Buffer.concat([compact(body.length), body]);
}

/** {@link unsignedExtrinsicBytes} as the node returns it in a block, hex with `0x`. */
export function unsignedExtrinsic(pallet: number, call: number, args: number[] = []): string {
    return '0x' + unsignedExtrinsicBytes(pallet, call, args).toString('hex');
}

/** `Timestamp.Now` as the node returns it: milliseconds as a little-endian u64. */
export function timestampHex(ms: bigint): string {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(ms);
    return '0x' + buf.toString('hex');
}

/** System.LastRuntimeUpgrade as the node returns it: `{ spec_version: Compact<u32>, spec_name: Vec<u8> }`. */
export function upgradeHex(specVersion: number, specName = 'midnight'): string {
    const name = Buffer.from(specName, 'utf8');
    return '0x' + Buffer.concat([compact(specVersion), compact(name.length), name]).toString('hex');
}
