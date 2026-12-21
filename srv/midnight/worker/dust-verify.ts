// Wallet-worker side of the dust verify worker. One helper thread per wallet worker, started on the first collapse.
// A check past its budget ends the helper. Waiting checks move to the restarted one.

import path from 'node:path';
import { configMs } from '../../utils/config';
import { WorkerRpcClient } from '../worker-rpc/client';
import { log } from './context';
import type { CollapsedDustExpectation, CollapsedDustVerdict } from './dust-collapse';

function dustCollapseBudgetMs(): number {
    return configMs('NIGHTGATE_DUST_COLLAPSE_BUDGET_MS');
}

const client = new WorkerRpcClient({
    name: 'dust-verify-worker',
    entry: path.join(__dirname, '..', 'dust-verify-worker.js'),
    log,
    timeoutMs: dustCollapseBudgetMs,
    budgetFromStart: true,
    terminateOnTimeout: true,
    unref: true
});

export function verifyCollapsedDustInHelper(bytes: Uint8Array, expect: CollapsedDustExpectation): Promise<CollapsedDustVerdict> {
    return client.rpc('verifyCollapsedDust', { bytes, expect });
}
