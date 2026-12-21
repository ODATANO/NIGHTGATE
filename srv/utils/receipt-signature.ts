// The receipt format: an Ed25519 signature over the UTF-8 bytes of the payload. The client package loads this file too.
import crypto from 'node:crypto';
import { HEX64_RE } from './hex-patterns';

export const RECEIPT_ALGORITHM = 'ed25519';
// SubjectPublicKeyInfo header of a raw Ed25519 public key.
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** A receipt as a caller hands it in, nothing checked yet. */
export interface UncheckedReceipt { payload?: unknown; signature?: unknown; publicKey?: unknown; algorithm?: unknown }

/** True when the signature covers the payload under `publicKeyHex`; pass the key from getReceiptKey(), the receipt's own key only proves consistency. */
export function verifyReceipt(receipt: UncheckedReceipt | null | undefined, publicKeyHex: unknown = receipt?.publicKey): boolean {
    if (!receipt || receipt.algorithm !== RECEIPT_ALGORITHM) return false;
    if (typeof publicKeyHex !== 'string' || !HEX64_RE.test(publicKeyHex)) return false;
    if (typeof receipt.payload !== 'string' || typeof receipt.signature !== 'string' || !/^[0-9a-f]{128}$/.test(receipt.signature)) return false;
    try {
        const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKeyHex, 'hex')]), format: 'der', type: 'spki' });
        return crypto.verify(null, Buffer.from(receipt.payload, 'utf8'), key, Buffer.from(receipt.signature, 'hex'));
    } catch {
        return false;
    }
}
