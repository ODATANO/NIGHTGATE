// Derives a wallet's viewing key, addresses and attester id from a mnemonic or seed, without a session.
// The derivation must match signing. The seed is never logged or returned, and secrets are wiped after use.
import { computeAttesterId } from '@odatano/contract-kit';
import { mnemonicToBip39SeedHex, deriveRoleSeeds, wipeRoleSeeds, type RoleSeeds } from './wallet-hd';
import { deriveAttestationSecret } from '../submission/contract-witnesses';
import { loadAddressFormat, loadLedger, loadUnshieldedWalletSdk } from '../midnight/sdk-loader';
import { shieldedIdentity } from '../../src/shared/shielded-address.mjs';
import { assertSeedHex } from './hex-patterns';
import type { NightgateNetwork } from './nightgate-config';

export interface WalletInfo {
    viewingKey: string;      // shielded encryption public key, 64 hex chars, the input of connectWallet
    shieldedAddress: string; // mn_shield-addr_..., receives shielded tokens
    nightAddress: string;    // mn_addr_..., the unshielded NIGHT address
    dustAddress: string;     // mn_dust_..., receives generated dust
    attesterId: string;      // the wallet's identity in the attestation vault contract, 64 hex chars
    accountIndex: number;
    network: NightgateNetwork;
}

export interface DeriveWalletInfoOptions {
    mnemonic?: string | null;
    seedHex?: string | null; // 64-byte BIP39 seed as 128 hex chars
    accountIndex?: number;   // default 0
    network: NightgateNetwork; // the network the addresses are encoded for
}

/** The wallet's attester id. It is the same value the vault contract computes with `caller_id()`. */
export async function deriveAttesterId(zswapSeed: Uint8Array): Promise<string> {
    const secret = deriveAttestationSecret(zswapSeed);
    try {
        return await computeAttesterId(secret);
    } finally {
        secret.fill(0);
    }
}

/** Viewing key of one account of a seed. Used to refuse a seed that does not belong to the session. */
export async function deriveViewingKeyForAccount(bip39SeedHex: string, accountIndex: number): Promise<string> {
    // The seed is wiped in `finally`, even when derivation throws.
    const bip39Seed = new Uint8Array(Buffer.from(bip39SeedHex, 'hex'));
    let roleSeeds: RoleSeeds | undefined;
    try {
        roleSeeds = await deriveRoleSeeds(bip39Seed, accountIndex);
        const ledger = await loadLedger();
        const zswapKeys = ledger.ZswapSecretKeys.fromSeed(roleSeeds.zswap);
        try {
            return zswapKeys.encryptionPublicKey;
        } finally {
            zswapKeys.clear?.();
        }
    } finally {
        bip39Seed.fill(0);
        wipeRoleSeeds(roleSeeds);
    }
}

export function resolveBip39SeedHex(opts: Pick<DeriveWalletInfoOptions, 'mnemonic' | 'seedHex'>): string {
    if (opts.mnemonic) {
        return mnemonicToBip39SeedHex(opts.mnemonic);
    }
    if (opts.seedHex) {
        assertSeedHex(opts.seedHex);
        return opts.seedHex.toLowerCase();
    }
    throw new Error('either mnemonic or seedHex (64-byte BIP39 seed, 128 hex chars) is required');
}

export async function deriveWalletInfo(opts: DeriveWalletInfoOptions): Promise<WalletInfo> {
    const accountIndex = opts.accountIndex ?? 0;
    if (!Number.isInteger(accountIndex) || accountIndex < 0) {
        throw new Error('accountIndex must be a non-negative integer');
    }
    if (!opts.network) throw new Error('network is required');

    const bip39SeedHex = resolveBip39SeedHex(opts);
    // The seed is wiped in `finally`, even when derivation throws.
    const bip39Seed = new Uint8Array(Buffer.from(bip39SeedHex, 'hex'));
    let roleSeeds: RoleSeeds | undefined;
    try {
        roleSeeds = await deriveRoleSeeds(bip39Seed, accountIndex);
        const ledger = await loadLedger();
        const af = await loadAddressFormat();
        const unshielded = await loadUnshieldedWalletSdk();

        const shielded = await shieldedIdentity(roleSeeds.zswap, opts.network);

        const keystore = unshielded.createKeystore({ kind: 'schnorr', secret: roleSeeds.night }, opts.network);
        const nightAddress: string = unshielded.PublicKey.fromKeyStore(keystore).address;

        // Another wallet that generates dust for this one sends it to this address.
        const dustKey = ledger.DustSecretKey.fromSeed(roleSeeds.dust);
        let dustAddress: string;
        try {
            dustAddress = af.DustAddress.encodePublicKey(opts.network, dustKey.publicKey);
        } finally {
            dustKey.clear?.();
        }

        // The same on every network, and known before the wallet's first transaction.
        const attesterId = await deriveAttesterId(roleSeeds.zswap);

        return { viewingKey: shielded.encryptionPublicKey, shieldedAddress: shielded.address, nightAddress, dustAddress, attesterId, accountIndex, network: opts.network };
    } finally {
        bip39Seed.fill(0);
        wipeRoleSeeds(roleSeeds);
    }
}
