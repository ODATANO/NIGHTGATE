// SPDX-License-Identifier: Apache-2.0
/** Asks the crawler's node for its finalized head on a timer of its own, so a node that stalls and a crawler that stalls can be told apart. */
import { MidnightNodeProvider } from '../providers/MidnightNodeProvider';
import { withTimeout } from '../utils/timeout';

export interface NodeHeadReading {
    startedAt: number;       // epoch ms; when the watch started
    askedAt: number | null;  // epoch ms; null = no answer yet; when the last answered call was sent
    height: number | null;   // null = no answer yet; finalized height of the last answer
    movedAt: number | null;  // epoch ms; null = no answer yet; when the finalized head last changed
}

type HeadSource = Pick<MidnightNodeProvider, 'isConnected' | 'getFinalizedHead' | 'getHeader'>;

const POLL_MS = 15_000;
const CALL_TIMEOUT_MS = 10_000;

interface Watch {
    reading: NodeHeadReading;
    hash: string | null;
    busy: boolean;
    timer: NodeJS.Timeout;
}

let active: Watch | null = null;

export function startNodeHeadWatch(node: HeadSource): void {
    stopNodeHeadWatch();
    const watch: Watch = {
        reading: { startedAt: Date.now(), askedAt: null, height: null, movedAt: null },
        hash: null,
        busy: false,
        timer: setInterval(() => void poll(watch, node), POLL_MS)
    };
    watch.timer.unref();
    active = watch;
    void poll(watch, node);
}

export function stopNodeHeadWatch(): void {
    if (active) clearInterval(active.timer);
    active = null;
}

/** The last reading, or null while no crawler runs. */
export function readNodeHead(): NodeHeadReading | null {
    return active?.reading ?? null;
}

// A call without an answer leaves the reading as it was. The reader judges the node by the reading's age.
async function poll(watch: Watch, node: HeadSource): Promise<void> {
    if (watch.busy) return;
    watch.busy = true;
    try {
        if (!node.isConnected()) return;
        const askedAt = Date.now();
        const hash = await withTimeout(node.getFinalizedHead(), CALL_TIMEOUT_MS);
        if (hash === watch.hash) {
            watch.reading = { ...watch.reading, askedAt };
            return;
        }
        const header = await withTimeout(node.getHeader(hash), CALL_TIMEOUT_MS);
        const height = MidnightNodeProvider.parseBlockNumber(header.number);
        watch.reading = { ...watch.reading, askedAt, height, movedAt: Date.now() };
        watch.hash = hash;
    } catch {
        // Kept as it was, see above.
    } finally {
        watch.busy = false;
    }
}
