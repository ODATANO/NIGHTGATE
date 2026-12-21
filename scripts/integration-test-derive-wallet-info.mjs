// Checks that deriveWalletInfo at account 0 on preprod yields the known Lace shielded address. Never prints the mnemonic.
// Run: node --env-file=.env scripts/integration-test-derive-wallet-info.mjs
// Env: LACE_MNEMONIC; LACE_SHIELD_ADDR overrides the expected address.

import { createRequire } from 'node:module';
import { finish, ok } from './lib/checks.mjs';
const require = createRequire(import.meta.url);
const { deriveWalletInfo } = require('../srv/utils/wallet-info.js');

const MNEMONIC = (process.env.LACE_MNEMONIC || '').trim();
const TARGET =
    process.env.LACE_SHIELD_ADDR ||
    'mn_shield-addr_preprod1a7cgj9vg6cy09x0pmg92u49lznjpnnnhlxmrjzeksfxqscmej9daafh4qyvk5chz7qlv0en4hqcaekazcmwfmz63hjxu4zprppd4xus4hywuq';

if (!MNEMONIC) {
    console.error('FAIL LACE_MNEMONIC env var is required (run with node --env-file=.env)');
    process.exit(1);
}

const preprod = await deriveWalletInfo({ mnemonic: MNEMONIC, network: 'preprod' });
ok('shieldedAddress matches the live Lace account', preprod.shieldedAddress === TARGET,
    preprod.shieldedAddress.slice(0, 40) + '...');
ok('viewingKey is 64 hex chars', /^[0-9a-fA-F]{64}$/.test(preprod.viewingKey),
    preprod.viewingKey.slice(0, 12) + '...');
ok('nightAddress carries the unshielded preprod HRP', preprod.nightAddress.startsWith('mn_addr_preprod1'),
    preprod.nightAddress.slice(0, 28) + '...');
ok('accountIndex defaults to 0', preprod.accountIndex === 0);

// seedHex path must land on the same identity as the mnemonic path.
const bip39 = require('bip39');
const seedHex = bip39.mnemonicToSeedSync(MNEMONIC).toString('hex');
const viaSeed = await deriveWalletInfo({ seedHex, network: 'preprod' });
ok('seedHex path equals mnemonic path', viaSeed.shieldedAddress === preprod.shieldedAddress
    && viaSeed.viewingKey === preprod.viewingKey && viaSeed.nightAddress === preprod.nightAddress);

// A different account index is a different, deterministic identity.
const acct1a = await deriveWalletInfo({ mnemonic: MNEMONIC, accountIndex: 1, network: 'preprod' });
const acct1b = await deriveWalletInfo({ mnemonic: MNEMONIC, accountIndex: 1, network: 'preprod' });
ok('accountIndex 1 differs from account 0', acct1a.viewingKey !== preprod.viewingKey
    && acct1a.shieldedAddress !== preprod.shieldedAddress && acct1a.nightAddress !== preprod.nightAddress);
ok('accountIndex 1 is deterministic', acct1a.viewingKey === acct1b.viewingKey
    && acct1a.shieldedAddress === acct1b.shieldedAddress);

// Network changes only the encoding, visible in the HRP.
const preview = await deriveWalletInfo({ mnemonic: MNEMONIC, network: 'preview' });
ok('preview encoding carries the preview HRP', preview.shieldedAddress.startsWith('mn_shield-addr_preview1')
    && preview.nightAddress.startsWith('mn_addr_preview1'));
ok('viewingKey is network-independent', preview.viewingKey === preprod.viewingKey);

finish('All derive-wallet-info checks passed.');
