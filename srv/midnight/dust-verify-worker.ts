// Dust verify worker thread, started by the wallet worker.
// Restoring a collapsed dust state blocks for seconds, so it never runs on the wallet thread.

import { parentPort } from 'node:worker_threads';
import { createDispatcher, type WorkerRpcHandlers } from './worker-rpc/dispatch';
import { loadLedger } from './sdk-loader';
import { verifyCollapsedDust, type CollapsedDustExpectation, type CollapsedDustVerdict } from './worker/dust-collapse';

export interface VerifyCollapsedDustArgs {
    bytes: Uint8Array;
    expect: CollapsedDustExpectation;
}

export function log(level: 'info' | 'warn' | 'debug' | 'error', message: string): void {
    parentPort?.postMessage({ kind: 'log', level, message });
}

/** The callable methods. The client in `worker/dust-verify.ts` has one typed wrapper per entry. */
export const handlers: WorkerRpcHandlers = {
    verifyCollapsedDust: async (args): Promise<CollapsedDustVerdict> => {
        const { bytes, expect } = args as VerifyCollapsedDustArgs;
        const ledger = await loadLedger();
        return verifyCollapsedDust(bytes, expect, ledger.DustLocalState);
    }
};

if (!parentPort) {
    throw new Error('dust-verify-worker must be loaded as a worker_threads worker (no parentPort)');
}

// The client counts a check's budget from its start, so the checks run one at a time.
const dispatch = createDispatcher(handlers, log, { oneAtATime: true });
parentPort.on('message', (msg: unknown) => { void dispatch(msg); });

parentPort.postMessage({ kind: 'ready' });
log('info', 'ready');
