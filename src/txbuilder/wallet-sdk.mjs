// Loads the SDK packages of the swap wallet and the unshielded wallet. Unit tests replace this module.

import { createRequire } from 'node:module';
import { shieldedKeysByEpoch } from './wallet-tx.mjs';

const require = createRequire(import.meta.url);

/** Returns the proving service. In `server` mode the proof server sees the coins you spend. */
async function swapProvingService({ provingMode = 'wasm', proofServerUrl, proverMaterialDir, onProgress } = {}) {
    if (provingMode !== 'wasm' && provingMode !== 'server') throw new Error(`provingMode must be 'wasm' or 'server' (got ${String(provingMode)})`);
    const proving = await import('@midnightntwrk/wallet-sdk-capabilities/proving');
    if (provingMode === 'wasm') {
        const { createProverMaterialProvider } = await import('./prover-material.mjs');
        return proving.makeV9WasmProvingService({ keyMaterialProvider: createProverMaterialProvider({ dir: proverMaterialDir, onProgress }) });
    }
    if (!proofServerUrl) throw new Error("provingMode 'server' requires proofServerUrl (a proof server YOU run; it sees the coins you spend)");
    return proving.makeV9ServerProvingService({ provingServerUrl: new URL(proofServerUrl) });
}

/** The packages and helpers `createSwapWallet` uses. */
export async function loadSwapSdk({ provingMode, proofServerUrl, proverMaterialDir, onProgress }) {
    return {
        ledger: await import('@midnightntwrk/ledger-v9'),
        shielded: await import('@midnightntwrk/wallet-sdk-shielded'),
        shieldedV1: await import('@midnightntwrk/wallet-sdk-shielded/v1'),
        shieldedV2: await import('@midnightntwrk/wallet-sdk-shielded/v2'),
        chainVersion: await import('@midnightntwrk/wallet-sdk-capabilities/chainVersion'),
        shieldedKeysByEpoch,
        abstractions: await import('@midnightntwrk/wallet-sdk-abstractions'),
        facade: await import('@midnightntwrk/wallet-sdk-facade'),
        addressFormat: await import('@midnightntwrk/wallet-sdk-address-format'),
        provingService: await swapProvingService({ provingMode, proofServerUrl, proverMaterialDir, onProgress }),
        deriveRoleSeeds: require('../../srv/utils/wallet-hd.js').deriveRoleSeeds
    };
}

/** The packages and helpers `createUnshieldedWallet` uses. */
export async function loadUnshieldedSdk() {
    return {
        ledger: await import('@midnightntwrk/ledger-v9'),
        unshielded: await import('@midnightntwrk/wallet-sdk-unshielded-wallet'),
        abstractions: await import('@midnightntwrk/wallet-sdk-abstractions'),
        facade: await import('@midnightntwrk/wallet-sdk-facade'),
        addressFormat: await import('@midnightntwrk/wallet-sdk-address-format'),
        // An unshielded transfer has no circuit, so proving it needs no key material and takes milliseconds.
        provingService: await swapProvingService(),
        deriveRoleSeeds: require('../../srv/utils/wallet-hd.js').deriveRoleSeeds
    };
}
