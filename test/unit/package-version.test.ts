/** srv/utils/package-version.ts: the versions a status answer and a saved wallet state carry. */
import fs from 'node:fs';
import path from 'node:path';
import { getWalletSdkVersion, packageVersion } from '../../srv/utils/package-version';

const readVersion = (file: string): string => (JSON.parse(fs.readFileSync(file, 'utf-8')) as { version: string }).version;

describe('package versions', () => {
    it('names the version of this package', () => {
        expect(packageVersion()).toBe(readVersion(path.resolve(__dirname, '../../package.json')));
    });

    it('names the installed wallet SDK facade, the same on every call', () => {
        const installed = readVersion(path.resolve(__dirname, '../../node_modules/@midnightntwrk/wallet-sdk-facade/package.json'));
        expect(getWalletSdkVersion()).toBe(`wallet-sdk-facade@${installed}`);
        expect(getWalletSdkVersion()).toBe(getWalletSdkVersion());
    });
});
