// Checks that a WalletFacade builds against the real SDK the way the server builds it. It skips start(), so no running services are needed.
// Run: npm run build, then node scripts/integration-test-wallet-facade.mjs

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { finish, ok } from './lib/checks.mjs';

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { deriveRoleSeeds } = require(path.join(packageRoot, 'srv/utils/wallet-hd.js'));
const { initWalletFacade, walletConfiguration } = require(path.join(packageRoot, 'srv/midnight/worker/wallet-configuration.js'));

const [ledger, facadeSdk, shieldedSdk, unshieldedSdk, dustSdk, abstractions] = await Promise.all([
    import('@midnightntwrk/ledger-v9'),
    import('@midnightntwrk/wallet-sdk-facade'),
    import('@midnightntwrk/wallet-sdk-shielded'),
    import('@midnightntwrk/wallet-sdk-unshielded-wallet'),
    import('@midnightntwrk/wallet-sdk-dust-wallet'),
    import('@midnightntwrk/wallet-sdk-abstractions')
]);
const sdk = { ledger, facade: facadeSdk, shielded: shieldedSdk, unshielded: unshieldedSdk, dust: dustSdk, abstractions };

const network = process.env.NIGHTGATE_NETWORK || 'preview';
const roleSeeds = await deriveRoleSeeds(new Uint8Array(randomBytes(64)), 0);
const walletSeeds = { shielded: roleSeeds.zswap, unshielded: roleSeeds.night, dust: roleSeeds.dust };
const keystore = unshieldedSdk.createKeystore({ kind: 'schnorr', secret: roleSeeds.night }, network);

// Nothing connects before start(), so local default URLs do.
const configuration = walletConfiguration(sdk, {
    networkId: network,
    relayUrl: process.env.NIGHTGATE_NODE_URL || 'ws://127.0.0.1:9944',
    indexerHttpUrl: process.env.NIGHTGATE_INDEXER_HTTP_URL || 'http://127.0.0.1:8088/api/v4/graphql',
    indexerWsUrl: process.env.NIGHTGATE_INDEXER_WS_URL || 'ws://127.0.0.1:8088/api/v4/graphql/ws',
    proofServerUrl: 'http://localhost:6300'
});
ok('the configuration resolves', configuration?.networkId === network, network);

try {
    const facade = await initWalletFacade(sdk, configuration, walletSeeds, keystore);
    ok('WalletFacade.init() builds the three wallets from seeds',
        Boolean(facade.shielded && facade.unshielded && facade.dust));
    const saved = await Promise.all([facade.shielded.serializeState(), facade.unshielded.serializeState(), facade.dust.serializeState()]);
    const restored = await initWalletFacade(sdk, configuration, walletSeeds, keystore,
        { shielded: saved[0], unshielded: saved[1], dust: saved[2] });
    ok('WalletFacade.init() builds the three wallets from saved states',
        Boolean(restored.shielded && restored.unshielded && restored.dust));
} catch (err) {
    ok('WalletFacade.init()', false, err?.stack ?? err);
}

finish('The facade builds the way the server builds it. start() needs a running indexer, proof server and funded keys.');
