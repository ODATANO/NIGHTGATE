// Receipts: the instance signs what a landed sponsored swap or transfer did, for third parties that read neither the board nor this server.
import crypto from 'node:crypto';
import { getEncryptionKey } from '../utils/crypto';
import { configString } from '../utils/config';
import type { BackgroundJob } from '#cds-models/midnight';
import type { Receipt } from '#cds-models/NightgateService';
import { HEX64_RE } from '../utils/hex-patterns';
import { RECEIPT_ALGORITHM } from '../utils/receipt-signature';
import { jobResultObject } from './job-json';

const RECEIPT_VERSION = 2;
const DERIVE_INFO = 'nightgate/receipt-signing/v1';
const RECEIPT_KINDS: ReadonlySet<string> = new Set(['sponsorSwap', 'sponsorTransfer']);
// PKCS#8 header of a raw Ed25519 seed, so Node's key API takes it.
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

interface ReceiptKey { privateKey: crypto.KeyObject; publicKeyHex: string }

let cached: { seedHex: string; key: ReceiptKey } | undefined;

function configuredSeed(): string | undefined {
    const raw = String(configString('NIGHTGATE_RECEIPT_SIGNING_KEY') ?? '').trim().toLowerCase();
    if (!raw) return undefined;
    if (!HEX64_RE.test(raw)) throw new Error('NIGHTGATE_RECEIPT_SIGNING_KEY must be 64 hex characters (a 32-byte Ed25519 seed)');
    return raw;
}

/** Throws when NIGHTGATE_RECEIPT_SIGNING_KEY is set but is not a seed. The start calls it. */
export function checkReceiptSigningKey(): void {
    configuredSeed();
}

/** The seed from the environment, else one derived from the active encryption key. */
function seedHex(): string {
    const configured = configuredSeed();
    if (configured) return configured;
    const ring = getEncryptionKey();
    return Buffer.from(crypto.hkdfSync('sha256', ring.kek(ring.activeId), 'receipt', DERIVE_INFO, 32)).toString('hex');
}

function receiptKey(): ReceiptKey {
    const seed = seedHex();
    if (cached?.seedHex === seed) return cached.key;
    const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' });
    const spki = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }) as Buffer;
    const key = { privateKey, publicKeyHex: spki.subarray(spki.length - 32).toString('hex') };
    cached = { seedHex: seed, key };
    return key;
}

/** The public half of the receipt key, as `getReceiptKey` shows it. */
export function receiptPublicKey(): { publicKey: string; algorithm: string } {
    return { publicKey: receiptKey().publicKeyHex, algorithm: RECEIPT_ALGORITHM };
}

/** JSON with every object's keys sorted, so the same facts always give the same bytes. */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/** Signs `payload` with the receipt key. */
export function signReceipt(payload: Record<string, unknown>): Receipt {
    const key = receiptKey();
    const canonical = canonicalJson(payload);
    const signature = crypto.sign(null, Buffer.from(canonical, 'utf8'), key.privateKey).toString('hex');
    return { payload: canonical, signature, publicKey: key.publicKeyHex, algorithm: RECEIPT_ALGORITHM };
}

/** The receipt of a job, or null: only a sponsored swap or transfer that succeeded on chain gets one. */
export function receiptForJob(job: BackgroundJob, txHash: string | null, network: string): Receipt | null {
    if (!RECEIPT_KINDS.has(String(job.kind)) || job.chainStatus !== 'success' || !(job.txId || txHash)) return null;
    const result = jobResultObject(job.result);
    const terms = job.kind === 'sponsorSwap' ? result?.swap : result?.transfer;
    if (!terms || typeof terms !== 'object') return null;
    return signReceipt({
        v: RECEIPT_VERSION,
        kind: job.kind === 'sponsorSwap' ? 'swap' : 'transfer',
        jobId: job.ID,
        network,
        txId: job.txId ?? null,
        txHash: txHash ?? null,
        // A number, as in every receipt signed so far. The database gives the height as text.
        blockHeight: job.blockHeight === null || job.blockHeight === undefined ? null : Number(job.blockHeight),
        blockHash: job.blockHash ?? null,
        finalizedAt: job.chainFinalizedAt ?? null,
        // An unshielded transfer names its recipient, and its terms were read from the transaction.
        ...(job.kind === 'sponsorSwap' ? { swap: terms } : { transfer: terms, declared: !('to' in terms) })
    });
}
