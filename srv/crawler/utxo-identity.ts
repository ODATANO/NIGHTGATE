// Derives the Bech32m address and DUST initial nonce of an unshielded UTXO, which the chain event lacks.
// Both match the Midnight indexer's values exactly.

import { loadAddressFormat, loadLedger } from '../midnight/sdk-loader';
import { bareHex } from '../utils/hex-patterns';

const MAX_CACHED_ADDRESSES = 20000;
const addressCache = new Map<string, string>();

/** Bech32m address of a raw 32-byte owner, as `mn_addr_<network>1...`. */
export async function encodeUnshieldedOwner(rawHex: string, network: string): Promise<string> {
    const key = `${network}:${rawHex}`;
    const hit = addressCache.get(key);
    if (hit) return hit;

    const af = await loadAddressFormat();
    const bytes = Buffer.from(rawHex, 'hex');
    const encoded = af.MidnightBech32m.encode(network, new af.UnshieldedAddress(bytes)).toString();

    if (addressCache.size >= MAX_CACHED_ADDRESSES) addressCache.clear();
    addressCache.set(key, encoded);
    return encoded;
}

/** `intentHash` must be hex without `0x`, because the ledger rejects the prefix. */
export async function computeInitialNonce(outputNo: number, intentHash: string): Promise<string> {
    const ledger = await loadLedger();
    const nonce = ledger.dustInitialNonce(BigInt(outputNo), intentHash);
    return typeof nonce === 'string'
        ? bareHex(nonce)
        : Buffer.from(nonce).toString('hex');
}

/** Test hook: clears the address cache. */
export function __resetUtxoIdentityCacheForTests(): void {
    addressCache.clear();
}
