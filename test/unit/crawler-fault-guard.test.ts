/** srv/crawler/crawler-fault-guard.ts. Each test installs the guard against a stand-in for CAP's shutdown and removes it again.
 *  A fault that is not the crawler's transport still reaches the shutdown. */

import cds from '@sap/cds';
import {
    installCrawlerFaultGuard, __uninstallCrawlerFaultGuardForTests,
    isCrawlerTransportFault, absorbedCrawlerFaults
} from '../../srv/crawler/crawler-fault-guard';
import { stubShutdown, transportFault } from '../fixtures/crawler-faults';

/** Stands in for the listener CAP registers. */
let shutdownCalls: unknown[];
let capShutdown: (reason: unknown) => void;
let outerRejections: NodeJS.UnhandledRejectionListener[];
let outerExceptions: NodeJS.UncaughtExceptionListener[];

function listenWithCapShutdown(): void {
    process.on('unhandledRejection', capShutdown);
    process.on('uncaughtException', capShutdown);
}

beforeEach(() => {
    // The stand-in must be the ONLY delegate: the guard hands a foreign fault
    // to whatever it replaced, and the runner's own listener would report it.
    outerRejections = process.listeners('unhandledRejection');
    outerExceptions = process.listeners('uncaughtException');
    for (const listener of outerRejections) process.removeListener('unhandledRejection', listener);
    for (const listener of outerExceptions) process.removeListener('uncaughtException', listener);
    shutdownCalls = [];
    capShutdown = (reason: unknown) => shutdownCalls.push(reason);
    listenWithCapShutdown();
});

afterEach(() => {
    vi.restoreAllMocks();
    __uninstallCrawlerFaultGuardForTests();
    process.removeListener('unhandledRejection', capShutdown);
    process.removeListener('uncaughtException', capShutdown);
    for (const listener of outerRejections) process.on('unhandledRejection', listener);
    for (const listener of outerExceptions) process.on('uncaughtException', listener);
});

const TIMEOUT = 'RPC timeout: chain_getBlockHash (30000ms)';

describe('isCrawlerTransportFault', () => {
    it('recognises the provider vocabulary', () => {
        for (const message of [
            'RPC timeout: chain_getBlock (30000ms)',
            'Not connected to Midnight Node',
            'Connection closed',
            'WebSocket closed before connection established to ws://node',
            'socket hang up',
            'ECONNRESET'
        ]) {
            expect(isCrawlerTransportFault(transportFault(message)), message).toBe(true);
            // The same wording without the crawler's frame is somebody else's.
            expect(isCrawlerTransportFault(new Error(message)), message).toBe(false);
        }
    });

    it('needs the frame as well as the message', () => {
        // Transport wording, but from the submission side.
        const foreign = new Error('ECONNRESET');
        foreign.stack = 'Error: ECONNRESET\n    at post (/app/srv/submission/handlers.js:40:3)';
        expect(isCrawlerTransportFault(foreign)).toBe(false);

        // Crawler frame, but a defect rather than a transport fault.
        const defect = new TypeError('prep.height is not a function');
        defect.stack = 'TypeError: prep.height is not a function\n    at run (/app/srv/crawler/Crawler.js:412:9)';
        expect(isCrawlerTransportFault(defect)).toBe(false);

        // The provider's timeout fires from a timer, so its frame is the timer callback.
        const timeout = new Error(TIMEOUT);
        timeout.stack = `Error: ${TIMEOUT}\n`
            + '    at Timeout._onTimeout (/app/srv/providers/MidnightNodeProvider.js:185:28)\n'
            + '    at listOnTimeout (node:internal/timers:585:17)';
        expect(isCrawlerTransportFault(timeout)).toBe(true);
    });

    it('does not claim faults from elsewhere', () => {
        expect(isCrawlerTransportFault(new Error('Cannot read properties of undefined'))).toBe(false);
        expect(isCrawlerTransportFault(new TypeError('x is not a function'))).toBe(false);
        const dbErr = new Error('insert failed');
        dbErr.stack = 'Error: insert failed\n    at Object.run (/app/srv/submission/handlers.js:88:5)';
        expect(isCrawlerTransportFault(dbErr)).toBe(false);
        expect(isCrawlerTransportFault(null)).toBe(false);
        expect(isCrawlerTransportFault('RPC timeout: a bare string')).toBe(false);
    });
});

describe('installCrawlerFaultGuard', () => {
    it('absorbs a transport fault instead of shutting down, and counts it', () => {
        installCrawlerFaultGuard();
        process.emit('unhandledRejection', transportFault(TIMEOUT), Promise.resolve());

        expect(shutdownCalls).toEqual([]);
        expect(absorbedCrawlerFaults()).toBe(1);
    });

    /** The point of scoping it: a real bug must still be fatal. */
    it('hands every other fault to the listener it replaced, and shuts down', () => {
        installCrawlerFaultGuard();
        const shutdown = stubShutdown();
        const bug = new TypeError('handler is not a function');
        process.emit('unhandledRejection', bug, Promise.resolve());

        expect(shutdownCalls).toEqual([bug]);
        expect(shutdown.mock.calls).toEqual([[bug]]);
        expect(absorbedCrawlerFaults()).toBe(0);
    });

    it('covers uncaughtException on the same terms', () => {
        installCrawlerFaultGuard();
        const shutdown = stubShutdown();
        process.emit('uncaughtException', transportFault(TIMEOUT));
        expect(shutdownCalls).toEqual([]);
        expect(shutdown).not.toHaveBeenCalled();

        const bug = new RangeError('out of range');
        process.emit('uncaughtException', bug);
        expect(shutdownCalls).toEqual([bug]);
        expect(shutdown.mock.calls).toEqual([[bug]]);
    });

    it('installs once, however often it is called', () => {
        installCrawlerFaultGuard();
        installCrawlerFaultGuard();
        process.emit('unhandledRejection', transportFault(TIMEOUT), Promise.resolve());
        // Twice would mean the guard wrapped itself.
        expect(absorbedCrawlerFaults()).toBe(1);
    });

    // cds serve registers its shutdown listeners after the guard is installed, so they cannot be captured.
    // Its switch has to be off by then, or both handlers run and the process ends.
    it('turns off the switch cds serve reads before it reads it', () => {
        const server: { shutdown_on_uncaught_errors?: unknown } = cds.env.server ?? (cds.env.server = {});
        server.shutdown_on_uncaught_errors = true;
        installCrawlerFaultGuard();
        expect(server.shutdown_on_uncaught_errors).toBe(false);
        __uninstallCrawlerFaultGuardForTests();
        expect(server.shutdown_on_uncaught_errors).toBe(true);
    });

    it('ends the process through cds.shutdown when nothing was captured', () => {
        // Nothing registered before: the case on a real boot.
        process.removeListener('unhandledRejection', capShutdown);
        process.removeListener('uncaughtException', capShutdown);
        installCrawlerFaultGuard();
        const shutdown = stubShutdown();
        try {
            const bug = new TypeError('handler is not a function');
            process.emit('unhandledRejection', bug, Promise.resolve());
            expect(shutdown.mock.calls).toEqual([[bug]]);

            // A transport fault still does not reach it.
            process.emit('unhandledRejection', transportFault(TIMEOUT), Promise.resolve());
            expect(shutdown).toHaveBeenCalledTimes(1);
        } finally {
            listenWithCapShutdown();
        }
    });

    // Error reporters listen on these events too and end nothing. CAP's handler is off, so a reporter
    // taken for a shutdown would leave the server running in an unknown state.
    it('still shuts down when the captured listener only reports', () => {
        const reported: unknown[] = [];
        const reporter = (reason: unknown) => { reported.push(reason); };
        process.on('unhandledRejection', reporter);
        installCrawlerFaultGuard();
        const shutdown = stubShutdown();
        try {
            const bug = new TypeError('handler is not a function');
            process.emit('unhandledRejection', bug, Promise.resolve());
            expect(reported).toEqual([bug]);
            expect(shutdown.mock.calls).toEqual([[bug]]);
        } finally {
            process.removeListener('unhandledRejection', reporter);
        }
    });

    it('does not shut down twice when the captured listener IS cds.shutdown', () => {
        const shutdown = stubShutdown();
        // A late install, where cds serve had already registered its handler.
        process.on('unhandledRejection', shutdown);
        installCrawlerFaultGuard();
        try {
            const bug = new TypeError('handler is not a function');
            process.emit('unhandledRejection', bug, Promise.resolve());
            // Called once, as a listener, so with the promise as its second argument.
            expect(shutdown.mock.calls.map(([reason]) => reason)).toEqual([bug]);
        } finally {
            process.removeListener('unhandledRejection', shutdown);
        }
    });

    it('shuts down even when a reporter throws', () => {
        const angry = () => { throw new Error('reporter exploded'); };
        process.on('unhandledRejection', angry);
        installCrawlerFaultGuard();
        const shutdown = stubShutdown();
        try {
            const bug = new TypeError('handler is not a function');
            process.emit('unhandledRejection', bug, Promise.resolve());
            expect(shutdown.mock.calls).toEqual([[bug]]);
        } finally {
            process.removeListener('unhandledRejection', angry);
        }
    });

    it('puts the original listeners back when removed', () => {
        installCrawlerFaultGuard();
        __uninstallCrawlerFaultGuardForTests();
        const fault = transportFault(TIMEOUT);
        process.emit('unhandledRejection', fault, Promise.resolve());
        // Guard gone: the listener sees even a transport fault again.
        expect(shutdownCalls).toEqual([fault]);
    });
});
