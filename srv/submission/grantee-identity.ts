// Derives the 32-byte grantee id that disclosure grants use from a wallet key, a DID or a given id.
// It does not prove that the user owns the DID or wallet. The deployment must do that.
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { type GranteeBinding } from '../utils/nightgate-config';
import { hexToBytes } from '../utils/hex';
import { HEX64_RE, bareHex } from '../utils/hex-patterns';

// `custom` uses the 64-hex id as is. `wallet` hashes the coin public key with sha256. `did` hashes the UTF-8 text.
// Grant issuers must use the same rule, or the ids will not match.
export function deriveGranteeId(kind: GranteeBinding, input: string): string {
    if (input == null || input === '') {
        throw new Error('grantee-identity: input is required');
    }
    // `custom` and `wallet` name bytes, so `0x` and the letter case do not matter. A DID is hashed as the text it is.
    if (kind === 'custom') {
        const id = bareHex(input);
        if (!HEX64_RE.test(id)) {
            throw new Error('grantee-identity: custom granteeId must be 64 hex chars (32 bytes)');
        }
        return id;
    }
    if (kind === 'wallet') {
        return bytesToHex(sha256(hexToBytes(bareHex(input), 'grantee-identity: wallet coin public key')));
    }
    return bytesToHex(sha256(new TextEncoder().encode(input)));
}
