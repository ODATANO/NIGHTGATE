/** The indexer service starts when its SyncState row cannot be created: init logs the cause and still registers its handlers. */

const mockDbRun = vi.hoisted(() => (vi.fn()));
const mockDbConnect = vi.hoisted(() => (vi.fn().mockResolvedValue({ run: mockDbRun })));
const registeredHandlers: Record<string, Function> = vi.hoisted(() => ({}));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog, mockedApplicationService, taggedQl } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        log: mockedCdsLog(),
        connect: { to: mockDbConnect },
        env: { requires: { nightgate: { network: 'undeployed', nodeUrl: 'ws://localhost:9944' } } },
        ql: taggedQl(),
        ApplicationService: mockedApplicationService(registeredHandlers)
    };
    cds.default = cds;
    return cds;
});

import cds from '@sap/cds';
import NightgateIndexerService from '../../srv/nightgate-indexer-service';

beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(registeredHandlers)) delete registeredHandlers[key];
});

describe('NightgateIndexerService init', () => {
    it('logs a failed creation of the SyncState row and still registers getSyncStatus', async () => {
        mockDbRun.mockRejectedValueOnce(new Error('table not found'));

        await new NightgateIndexerService().init();

        expect(vi.mocked(cds.log('nightgate:indexer')).warn).toHaveBeenCalledWith(expect.stringMatching(/SyncState/), 'table not found');
        expect(registeredHandlers).toHaveProperty('getSyncStatus');
    });
});
