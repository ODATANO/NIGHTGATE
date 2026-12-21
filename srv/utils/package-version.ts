import fs from 'node:fs';
import path from 'node:path';

/** The running NIGHTGATE version from package.json. */
export function packageVersion(): string {
    return (require('../../package.json') as { version: string }).version;
}

let walletSdkVersion: string | undefined;

/** The installed wallet SDK facade as `wallet-sdk-facade@<version>`. A saved wallet state carries it and restores only under the same. */
export function getWalletSdkVersion(): string {
    if (walletSdkVersion) return walletSdkVersion;
    try {
        // The package's `exports` map blocks require.resolve() of its package.json, so search the module paths by hand.
        const found = (require.resolve.paths('@midnightntwrk/wallet-sdk-facade') ?? [])
            .map(dir => path.join(dir, '@midnightntwrk', 'wallet-sdk-facade', 'package.json'))
            .find(candidate => fs.existsSync(candidate));
        if (!found) throw new Error('package.json not located');
        const pkg: { version: string } = JSON.parse(fs.readFileSync(found, 'utf-8'));
        walletSdkVersion = `wallet-sdk-facade@${pkg.version}`;
    } catch {
        walletSdkVersion = 'wallet-sdk-facade@unknown';
    }
    return walletSdkVersion;
}
