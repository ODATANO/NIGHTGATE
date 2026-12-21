/** ensureSyncStateSingleton: a database indexed for one network refuses to start under another,
 *  a stored node URL holds no credentials, and a row another process inserted first is taken. */

const mockDbRun = vi.hoisted(() => (vi.fn()));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog, taggedQl } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        env: {
            requires: {
                nightgate: { network: 'undeployed', nodeUrl: 'ws://localhost:9944' }
            }
        },
        ql: taggedQl(),
        log: mockedCdsLog()
    };
    cds.default = cds;
    return cds;
});

import { ensureSyncStateSingleton, SyncStateNetworkMismatchError } from '../../srv/utils/sync-state';
import type { TaggedQuery } from '../fixtures/cds-mock';

function fakeDb(existingRow: any): any {
    mockDbRun.mockReset();
    mockDbRun.mockImplementationOnce(async () => existingRow);
    mockDbRun.mockImplementation(async () => undefined);
    return { run: mockDbRun };
}

describe('ensureSyncStateSingleton', () => {
    // The setup file names a network, these tests expect none.
    beforeEach(() => { vi.stubEnv('NIGHTGATE_NETWORK', ''); });

    it('throws fail-closed when the stored network differs from the configured network', async () => {
        const db = fakeDb({ ID: 'SINGLETON', network: 'preview', nodeUrl: 'ws://x' });
        await expect(ensureSyncStateSingleton(db)).rejects.toThrow(SyncStateNetworkMismatchError);
        await expect(ensureSyncStateSingleton(fakeDb({ network: 'preview' })))
            .rejects.toThrow(/bound to network 'preview'.*configured network is 'undeployed'/s);
    });

    it('passes when the stored network matches, without touching the row', async () => {
        const db = fakeDb({ ID: 'SINGLETON', network: 'undeployed', nodeUrl: 'ws://localhost:9944' });
        await expect(ensureSyncStateSingleton(db)).resolves.toBeUndefined();
        expect(mockDbRun).toHaveBeenCalledTimes(1);
    });

    it('refuses a row without a network', async () => {
        await expect(ensureSyncStateSingleton(fakeDb({ ID: 'SINGLETON', network: null, nodeUrl: 'ws://x' }))).rejects.toThrow(/records no network/);
        expect(mockDbRun).toHaveBeenCalledTimes(1);
    });

    it('stores only scheme and host of the node URL', async () => {
        const db = fakeDb(undefined);
        await ensureSyncStateSingleton(db, 'wss://u:p@host/x?apikey=zzz');
        const insert: TaggedQuery = mockDbRun.mock.calls[1][0];
        expect(insert).toMatchObject({ kind: 'insert', entry: { nodeUrl: 'wss://host', network: 'undeployed' } });
    });

    it('takes a row another process inserted first', async () => {
        const db = fakeDb(undefined);
        mockDbRun.mockRejectedValueOnce(new Error('UNIQUE constraint failed'));
        await expect(ensureSyncStateSingleton(db)).resolves.toBeUndefined();
    });

    it('rethrows any other failure of the insert', async () => {
        const db = fakeDb(undefined);
        mockDbRun.mockRejectedValueOnce(new Error('database unavailable'));
        await expect(ensureSyncStateSingleton(db)).rejects.toThrow('database unavailable');
    });
});
