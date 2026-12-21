/** `mnemonicToBip39SeedHex` and `wipeRoleSeeds` of srv/utils/wallet-hd.ts. wallet-derivation-real-sdk.test.ts checks `deriveRoleSeeds`. */

import { mnemonicToBip39SeedHex, wipeRoleSeeds } from '../../srv/utils/wallet-hd';
import { mnemonicToSeedSync } from 'bip39';
import { TEST_MNEMONIC } from '../fixtures/mnemonic';

describe('mnemonicToBip39SeedHex', () => {
    test('returns the 128-hex (64-byte) BIP39 seed for a valid mnemonic', () => {
        const hex = mnemonicToBip39SeedHex(TEST_MNEMONIC);
        expect(hex).toMatch(/^[0-9a-f]{128}$/);
        expect(hex).toBe(mnemonicToSeedSync(TEST_MNEMONIC).toString('hex'));
    });

    test('trims surrounding whitespace before deriving', () => {
        expect(mnemonicToBip39SeedHex(`  ${TEST_MNEMONIC}  \n`)).toBe(mnemonicToBip39SeedHex(TEST_MNEMONIC));
    });

    test('throws on an invalid (bad-checksum) mnemonic', () => {
        expect(() => mnemonicToBip39SeedHex('not a real mnemonic phrase at all here'))
            .toThrow(/Invalid BIP39 mnemonic/);
    });
});

describe('wipeRoleSeeds', () => {
    test('overwrites every role seed with zeros, and does nothing for seeds that were never derived', () => {
        const seeds = { zswap: new Uint8Array(32).fill(1), dust: new Uint8Array(32).fill(2), night: new Uint8Array(32).fill(3) };
        wipeRoleSeeds(seeds);
        expect([...seeds.zswap, ...seeds.dust, ...seeds.night].every(b => b === 0)).toBe(true);
        expect(() => wipeRoleSeeds(undefined)).not.toThrow();
    });
});
