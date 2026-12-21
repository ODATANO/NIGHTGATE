export interface ShieldedIdentity {
    coinPublicKey: string;
    encryptionPublicKey: string;
    address: string; // mn_shield-addr_...
}

/** A wallet's shielded public keys and its shielded address on `network`, from its zswap role seed. The secret keys are cleared. */
export async function shieldedIdentity(zswapSeed: Uint8Array, network: string): Promise<ShieldedIdentity> {
    const [ledger, af] = await Promise.all([import('@midnightntwrk/ledger-v9'), import('@midnightntwrk/wallet-sdk-address-format')]);
    const keys = ledger.ZswapSecretKeys.fromSeed(zswapSeed);
    try {
        const coinPublicKey = String(keys.coinPublicKey);
        const encryptionPublicKey = String(keys.encryptionPublicKey);
        const address = af.MidnightBech32m.encode(network, new af.ShieldedAddress(
            af.ShieldedCoinPublicKey.fromHexString(coinPublicKey),
            af.ShieldedEncryptionPublicKey.fromHexString(encryptionPublicKey)
        )).toString();
        return { coinPublicKey, encryptionPublicKey, address };
    } finally {
        keys.clear?.();
    }
}
