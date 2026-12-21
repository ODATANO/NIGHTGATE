/** The fault guard on a real CAP boot, since the order of CAP's own handlers is the subject. The hook is registered before
 *  cds.test() as in production: served, then the guard installs, then listening, then cds serve reads its switch. */

import cds from '@sap/cds';
import {
    installCrawlerFaultGuard, __uninstallCrawlerFaultGuardForTests, absorbedCrawlerFaults
} from '../../srv/crawler/crawler-fault-guard';
import { stubShutdown, transportFault } from '../fixtures/crawler-faults';

// The runner's own fault reporter would be captured by the guard and fail the run for the defect this test causes.
// A real boot has no such reporter, so it is taken off before the boot and put back afterwards.
const runnerRejections = process.listeners('unhandledRejection');
const runnerExceptions = process.listeners('uncaughtException');
for (const listener of runnerRejections) process.removeListener('unhandledRejection', listener);
for (const listener of runnerExceptions) process.removeListener('uncaughtException', listener);

cds.once('served', () => installCrawlerFaultGuard());
const cap = cds.test(__dirname + '/../..');

afterEach(() => {
    vi.restoreAllMocks();
});

afterAll(() => {
    __uninstallCrawlerFaultGuardForTests();
    for (const listener of process.listeners('unhandledRejection')) process.removeListener('unhandledRejection', listener);
    for (const listener of process.listeners('uncaughtException')) process.removeListener('uncaughtException', listener);
    for (const listener of runnerRejections) process.on('unhandledRejection', listener);
    for (const listener of runnerExceptions) process.on('uncaughtException', listener);
});

describe('crawler fault guard on a booted server', () => {
    it('keeps cds serve from registering its blanket shutdown', async () => {
        // The guard turned the switch off during `served`; cds serve read it
        // when the server started listening and registered nothing.
        expect(cds.env.server.shutdown_on_uncaught_errors).toBe(false);

        const names = process.listeners('unhandledRejection').map(l => l.name);
        expect(names).not.toContain('_shutdown');
        expect((await cap).server.listening).toBe(true);
    });

    it('absorbs a node transport fault without ending the process', () => {
        const before = absorbedCrawlerFaults();
        const shutdown = stubShutdown();
        process.emit('unhandledRejection', transportFault('RPC timeout: chain_getBlock (30000ms)'), Promise.resolve());

        expect(shutdown).not.toHaveBeenCalled();
        expect(absorbedCrawlerFaults()).toBe(before + 1);
    });

    it('still ends the process on a fault that is not the transport', () => {
        const shutdown = stubShutdown();
        const bug = new TypeError('prep.height is not a function');
        bug.stack = 'TypeError: prep.height is not a function\n'
            + '    at run (/app/srv/crawler/Crawler.js:412:9)';
        process.emit('unhandledRejection', bug, Promise.resolve());

        // Crawler frame, but a defect: it must reach the shutdown.
        expect(shutdown.mock.calls).toEqual([[bug]]);
    });

    it('serves requests throughout, which is the point of absorbing at all', async () => {
        const { GET } = cap;
        const before = await GET('/odata/v4/midnight-indexer/getLiveness()');
        expect(before.status).toBe(200);

        process.emit('unhandledRejection', transportFault('Not connected to Midnight Node'), Promise.resolve());

        const after = await GET('/odata/v4/midnight-indexer/getLiveness()');
        expect(after.status).toBe(200);
    });
});
