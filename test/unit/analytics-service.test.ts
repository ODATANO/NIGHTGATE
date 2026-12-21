/** The handlers of NightgateAnalyticsService against a mocked database. */

const mockDbRun = vi.hoisted(() => (vi.fn()));
const mockDbConnect = vi.hoisted(() => (vi.fn().mockResolvedValue({ run: mockDbRun })));

const registeredHandlers: Record<string, Function> = vi.hoisted(() => ({}));

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog, mockedApplicationService } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: any = {
        log: mockedCdsLog(),
        connect: { to: mockDbConnect },
        ql: {
            SELECT: {
                one: {
                    from: vi.fn().mockReturnValue({
                        columns: vi.fn()
                    })
                }
            }
        },
        ApplicationService: mockedApplicationService(registeredHandlers)
    };
    cds.default = cds;
    return cds;
});

// The index check needs the model; its own tests boot the services.
vi.mock('../../srv/utils/indexed-reads', () => ({ attachIndexedReads: vi.fn() }));

import NightgateAnalyticsService from '../../srv/analytics-service';

describe('NightgateAnalyticsService', () => {
    let service: NightgateAnalyticsService;

    beforeEach(async () => {
        vi.clearAllMocks();
        Object.keys(registeredHandlers).forEach(k => delete registeredHandlers[k]);
        service = new NightgateAnalyticsService();
        await service.init();
    });

    describe('getBlockCount', () => {

        it('should return 0 when no blocks exist', async () => {
            const handler = registeredHandlers['getBlockCount'];
            mockDbRun.mockResolvedValueOnce(null);
            const result = await handler();
            expect(result).toBe(0);
        });
    });

    describe('getTransactionCount', () => {

        it('should return 0 when no transactions exist', async () => {
            const handler = registeredHandlers['getTransactionCount'];
            mockDbRun.mockResolvedValueOnce(null);
            const result = await handler();
            expect(result).toBe(0);
        });
    });

    describe('getContractCount', () => {

        it('should return 0 when no contract rows exist', async () => {
            const handler = registeredHandlers['getContractCount'];

            mockDbRun.mockResolvedValueOnce(null);
            const result = await handler();
            expect(result).toBe(0);
        });
    });

    describe('getAverageTransactionsPerBlock', () => {
        it('should return the average transactions per block', async () => {
            const handler = registeredHandlers['getAverageTransactionsPerBlock'];
            expect(handler).toBeDefined();

            // First call: block count
            mockDbRun.mockResolvedValueOnce({ count: 10 });
            // Second call: transaction count
            mockDbRun.mockResolvedValueOnce({ count: 35 });

            const result = await handler();
            expect(result).toBe(3.5);
        });

        it('should return 0 when no blocks exist', async () => {
            const handler = registeredHandlers['getAverageTransactionsPerBlock'];

            mockDbRun.mockResolvedValueOnce({ count: 0 });
            mockDbRun.mockResolvedValueOnce({ count: 0 });

            const result = await handler();
            expect(result).toBe(0);
        });

        it('should return 0 when the block count query returns null', async () => {
            const handler = registeredHandlers['getAverageTransactionsPerBlock'];

            mockDbRun.mockResolvedValueOnce(null);
            mockDbRun.mockResolvedValueOnce({ count: 12 });

            const result = await handler();
            expect(result).toBe(0);
        });

        it('should round to 2 decimal places', async () => {
            const handler = registeredHandlers['getAverageTransactionsPerBlock'];

            mockDbRun.mockResolvedValueOnce({ count: 3 });
            mockDbRun.mockResolvedValueOnce({ count: 10 });

            const result = await handler();
            expect(result).toBe(3.33);
        });

        it('should treat a null transaction count as zero', async () => {
            const handler = registeredHandlers['getAverageTransactionsPerBlock'];

            mockDbRun.mockResolvedValueOnce({ count: 4 });
            mockDbRun.mockResolvedValueOnce(null);

            const result = await handler();
            expect(result).toBe(0);
        });
    });
});
