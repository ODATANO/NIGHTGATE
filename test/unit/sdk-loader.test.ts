/**
 * Tests for srv/midnight/sdk-loader.ts. The SDK packages are replaced by small stubs.
 */

vi.mock('@midnightntwrk/midnight-js-indexer-public-data-provider', () => ({ __esModule: true, marker: 'indexer' }));
vi.mock('@midnightntwrk/ledger-v9', () => ({ __esModule: true, marker: 'ledger-v9' }));
vi.mock('@midnightntwrk/ledger-v8', () => ({ __esModule: true, marker: 'ledger-v8' }));

import { loadIndexerSdk, loadLedger, loadLedger8, once } from '../../srv/midnight/sdk-loader';

describe('sdk-loader', () => {
    it('each loader answers with its own package', async () => {
        expect(await loadIndexerSdk()).toMatchObject({ marker: 'indexer' });
        expect(await loadLedger()).toMatchObject({ marker: 'ledger-v9' });
        expect(await loadLedger8()).toMatchObject({ marker: 'ledger-v8' });
    });

    it('a package is loaded once, for later and for concurrent callers', async () => {
        const load = vi.fn(async () => ({ marker: 'loaded' }));
        const loader = once(load);
        const [first, second] = await Promise.all([loader(), loader()]);
        expect(second).toBe(first);
        expect(await loader()).toBe(first);
        expect(load).toHaveBeenCalledTimes(1);
    });

    it('a failed load is forgotten, so the next call loads again', async () => {
        const load = vi.fn<() => Promise<string>>()
            .mockRejectedValueOnce(new Error('package not found'))
            .mockResolvedValue('loaded');
        const loader = once(load);
        const failed = [loader(), loader()];
        await expect(failed[0]).rejects.toThrow('package not found');
        await expect(failed[1]).rejects.toThrow('package not found');
        expect(await loader()).toBe('loaded');
        expect(await loader()).toBe('loaded');
        expect(load).toHaveBeenCalledTimes(2);
    });
});
