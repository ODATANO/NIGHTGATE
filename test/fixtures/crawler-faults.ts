import cds from '@sap/cds';
import { vi } from 'vitest';

/** A fault as the crawler's node provider raises it: the message and the provider's own stack frame. */
export function transportFault(message: string): Error {
    const err = new Error(message);
    err.stack = `Error: ${message}\n    at rpc (/app/srv/providers/MidnightNodeProvider.js:231:20)`;
    return err;
}

/** CAP has `cds.shutdown` at runtime, its types leave it out. */
type CdsWithShutdown = typeof cds & { shutdown(reason?: unknown): void };

/** Replaces cds.shutdown with a spy that ends nothing. `vi.restoreAllMocks()` puts it back. */
export const stubShutdown = () => vi.spyOn(cds as CdsWithShutdown, 'shutdown').mockImplementation(() => undefined);
