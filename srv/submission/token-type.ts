// A minted token's type is rawTokenType(domainSeparator, address of the minting contract). `sendToken` needs it to send a minted token.
import { NightgateError, errorMessage } from '../utils/errors';
import { HEX64_ANY_CASE_RE } from '../utils/hex-patterns';
import { hexToBytes32 } from '../utils/hex';
import { loadCompactRuntime } from '../midnight/sdk-loader';

export class TokenTypeError extends NightgateError {
    constructor(message: string) { super('TOKEN_TYPE_INVALID', message); }
}

/**
 * 64 hex characters are read as hex, because they would not fit 32 bytes as text. Anything else is UTF-8, padded with zeros to 32 bytes.
 */
export function padDomainSeparator(value: string): Uint8Array {
    if (typeof value !== 'string' || value.length === 0) {
        throw new TokenTypeError('domainSeparator must be a non-empty string');
    }
    if (HEX64_ANY_CASE_RE.test(value)) return hexToBytes32(value);
    const utf8 = Buffer.from(value, 'utf8');
    if (utf8.length > 32) {
        throw new TokenTypeError(`domainSeparator '${value}' is ${utf8.length} bytes; pad(32, ...) holds at most 32`);
    }
    const bytes = new Uint8Array(32);
    bytes.set(utf8);
    return bytes;
}

export function domainSeparatorHex(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('hex');
}

export async function deriveRawTokenType(contractAddress: string, domainSeparator: string): Promise<{
    tokenType: string;
    contractAddress: string;
    domainSeparator: string;
}> {
    if (!contractAddress) throw new TokenTypeError('contractAddress is required');
    const sep = padDomainSeparator(domainSeparator);
    const { rawTokenType } = await loadCompactRuntime();
    let tokenType: string;
    try {
        tokenType = rawTokenType(sep, contractAddress).toLowerCase();
    } catch (e) {
        throw new TokenTypeError(`rawTokenType failed for '${contractAddress}': ${errorMessage(e)}`);
    }
    return { tokenType, contractAddress, domainSeparator: domainSeparatorHex(sep) };
}
