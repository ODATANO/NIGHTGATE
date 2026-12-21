import { bareHex } from './hex-patterns';

export interface ExtrinsicCall {
    buf: Buffer;
    palletIndex: number;
    callIndex: number;
    /** Where the call's arguments start in `buf`. */
    argsOffset: number;
}

/** Decodes a SCALE compact integer. Returns [value, bytesRead], or null if the buffer is too short. */
export function decodeCompactBigInt(buf: Buffer, offset: number): [bigint, number] | null {
    if (offset >= buf.length) return null;

    const mode = (buf[offset] & 0x03) as 0 | 1 | 2 | 3;

    switch (mode) {
        case 0b00:
            return [BigInt(buf[offset] >> 2), 1];

        case 0b01:
            if (offset + 1 >= buf.length) return null;
            return [BigInt(buf.readUInt16LE(offset) >> 2), 2];

        case 0b10:
            if (offset + 3 >= buf.length) return null;
            return [BigInt(buf.readUInt32LE(offset) >>> 2), 4];

        case 0b11: {
            // Big-integer mode: the next (first_byte >> 2) + 4 bytes, little-endian.
            const byteLength = (buf[offset] >> 2) + 4;
            if (offset + 1 + byteLength > buf.length) return null;

            let value = 0n;
            for (let i = 0; i < byteLength; i++) {
                value += BigInt(buf[offset + 1 + i]) << (8n * BigInt(i));
            }

            return [value, 1 + byteLength];
        }
    }
}

/** Like `decodeCompactBigInt`, but as a number. Values too large for a number become 0. */
export function decodeCompact(buf: Buffer, offset: number): [number, number] | null {
    const decoded = decodeCompactBigInt(buf, offset);
    if (!decoded) return null;

    const [value, consumed] = decoded;
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        return [0, consumed];
    }

    return [Number(value), consumed];
}

/** The offset after a signer's MultiAddress, or null if the bytes hold no known variant. */
function skipAddress(buf: Buffer, offset: number): number | null {
    if (offset >= buf.length) return null;
    const type = buf[offset];
    const cursor = offset + 1;

    // 32-byte address variants: MultiAddress::Id, Address32 and a runtime-specific 0xff variant.
    if (type === 0x00 || type === 0xff || type === 0x03) return cursor + 32 > buf.length ? null : cursor + 32;
    // MultiAddress::Address20
    if (type === 0x04) return cursor + 20 > buf.length ? null : cursor + 20;
    // MultiAddress::Index
    if (type === 0x01) {
        const index = decodeCompactBigInt(buf, cursor);
        return index ? cursor + index[1] : null;
    }
    // MultiAddress::Raw(Vec<u8>)
    if (type === 0x02) {
        const len = decodeCompactBigInt(buf, cursor);
        if (!len) return null;
        const end = BigInt(cursor + len[1]) + len[0];
        return end > BigInt(buf.length) ? null : Number(end);
    }
    return null;
}

/** Pallet and call index of an extrinsic, given as bytes or as hex with or without `0x`. */
export function parseExtrinsicCall(extrinsic: string | Buffer): ExtrinsicCall | null {
    const buf = typeof extrinsic === 'string' ? Buffer.from(bareHex(extrinsic), 'hex') : extrinsic;
    if (buf.length < 4) return null;

    const lenResult = decodeCompact(buf, 0);
    if (!lenResult) return null;

    let offset = lenResult[1];

    if (offset >= buf.length) return null;
    const version = buf[offset];
    offset++;

    if ((version & 0x80) !== 0) {
        const afterSigner = skipAddress(buf, offset);
        if (afterSigner === null) return null;
        offset = afterSigner;

        if (offset >= buf.length) return null;
        const sigType = buf[offset];
        offset++;
        if (sigType !== 0x00 && sigType !== 0x01 && sigType !== 0x02) return null;

        // Ed25519 and Sr25519 signatures are 64 bytes, ECDSA signatures 65.
        const sigLength = sigType === 0x02 ? 65 : 64;
        if (offset + sigLength > buf.length) return null;
        offset += sigLength;

        if (offset >= buf.length) return null;
        if (buf[offset] === 0x00) {
            offset += 1;
        } else {
            if (offset + 1 >= buf.length) return null;
            offset += 2;
        }

        const nonce = decodeCompact(buf, offset);
        if (!nonce) return null;
        offset += nonce[1];

        const tip = decodeCompact(buf, offset);
        if (!tip) return null;
        offset += tip[1];
    }

    if (offset + 1 >= buf.length) return null;
    return { buf, palletIndex: buf[offset], callIndex: buf[offset + 1], argsOffset: offset + 2 };
}
