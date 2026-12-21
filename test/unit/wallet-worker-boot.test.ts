/** srv/midnight/wallet-worker.ts refuses to load outside a worker thread. The check throws while the module loads,
 *  so it has its own file: wallet-worker-dispatch.test.ts needs the module loaded. */

vi.mock('node:worker_threads', async () => {
    const actual = await vi.importActual<any>('node:worker_threads');
    return { ...actual, parentPort: null };
});

describe('wallet-worker boot guard', () => {
    it('refuses to load without a parentPort', async () => {
        await expect(import('../../srv/midnight/wallet-worker.js'))
            .rejects.toThrow(/must be loaded as a worker_threads worker/);
    });
});
