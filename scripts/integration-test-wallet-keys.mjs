// Checks that ledger-v9 seed-key derivation accepts our shapes and gives stable public keys for a fixed seed.
// Run: node scripts/integration-test-wallet-keys.mjs

import { ZswapSecretKeys, DustSecretKey } from '@midnightntwrk/ledger-v9';
import { finish, ok } from './lib/checks.mjs';

const SEED_HEX = 'a'.repeat(64);          // 32-byte test seed
const seedBytes = new Uint8Array(Buffer.from(SEED_HEX, 'hex'));

const shown = (key) => typeof key === 'string' ? `${key.slice(0, 32)}...` : String(key);

const zswap1 = ZswapSecretKeys.fromSeed(seedBytes);
ok('ZswapSecretKeys.coinPublicKey', zswap1.coinPublicKey != null, shown(zswap1.coinPublicKey));
ok('ZswapSecretKeys.encryptionPublicKey', zswap1.encryptionPublicKey != null, shown(zswap1.encryptionPublicKey));

const dust1 = DustSecretKey.fromSeed(seedBytes);
ok('DustSecretKey.fromSeed returns', dust1 != null);

// Determinism check
const zswap2 = ZswapSecretKeys.fromSeed(seedBytes);
ok('coinPublicKey deterministic', zswap1.coinPublicKey === zswap2.coinPublicKey);
ok('encryptionPublicKey deterministic', zswap1.encryptionPublicKey === zswap2.encryptionPublicKey);

// Different seed → different pubkeys
const seed2 = new Uint8Array(Buffer.from('b'.repeat(64), 'hex'));
const zswap3 = ZswapSecretKeys.fromSeed(seed2);
ok('different seeds produce different coinPublicKeys', zswap1.coinPublicKey !== zswap3.coinPublicKey);

// Clean up, proves the API supports it without throwing.
zswap1.clear();
zswap2.clear();
zswap3.clear();
ok('ZswapSecretKeys.clear() callable', true);

finish('All seed-derivation checks passed.');
