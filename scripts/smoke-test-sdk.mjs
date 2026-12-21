// Native Node ESM smoke test for the Midnight SDK packages.
// Loads each package and prints its named exports. A package that does not load fails the run.
// Run with: node scripts/smoke-test-sdk.mjs

import { finish, ok } from './lib/checks.mjs';

const packages = [
    '@midnightntwrk/midnight-js-contracts',
    '@midnightntwrk/midnight-js-indexer-public-data-provider',
    '@midnightntwrk/midnight-js-http-client-proof-provider',
    '@midnightntwrk/midnight-js-node-zk-config-provider',
    '@midnight-ntwrk/compact-runtime',
    '@midnightntwrk/ledger-v9',
    '@midnightntwrk/wallet-sdk-facade'
];

for (const pkg of packages) {
    try {
        const mod = await import(pkg);
        const keys = Object.keys(mod).filter(k => k !== 'default');
        const defaultKeys = mod.default && typeof mod.default === 'object'
            ? Object.keys(mod.default).slice(0, 5)
            : [];
        ok(pkg, true, `named exports (${keys.length}): ${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', ...' : ''}`);
        if (defaultKeys.length) {
            console.log(`     default.* (sample): ${defaultKeys.join(', ')}`);
        }
    } catch (err) {
        ok(pkg, false, err.message.split('\n')[0]);
    }
}

finish(`All ${packages.length} packages loaded.`);
