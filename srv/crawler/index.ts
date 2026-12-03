import { MidnightNodeProvider } from '../providers/MidnightNodeProvider';
import { installCrawlerFaultGuard } from './crawler-fault-guard';
import { configBool } from '../utils/config';
import { MidnightCrawler, CrawlerConfig } from './Crawler';
import { startNodeHeadWatch, stopNodeHeadWatch } from './node-head-watch';
import cds from '@sap/cds';
import { withTimeout } from '../utils/timeout';
import { errorMessage } from '../utils/errors';
const log = cds.log('nightgate:crawler');

const NODE_DISCONNECT_MS = 5_000;

export { BlockProcessor } from './BlockProcessor';
export type { ProcessResult } from './BlockProcessor';
export { MidnightCrawler } from './Crawler';
export type { CrawlerConfig } from './Crawler';

let activeCrawler: MidnightCrawler | null = null;
let activeNodeProvider: MidnightNodeProvider | null = null;

/**
 * Starts the crawler. Calling it while the crawler runs does nothing.
 */
export async function startCrawler(config: CrawlerConfig & { nodeUrl: string; requestTimeout?: number }): Promise<void> {
    if (activeCrawler) {
        if (activeCrawler.isActive()) {
            log.warn('Already running');
            return;
        }
        // The old crawler stopped after a permanent failure. Release it before starting a new one.
        await stopCrawler();
    }

    // Installed together with the crawler, because only the crawler depends on a node
    // that may answer slowly or not at all.
    if (configBool('NIGHTGATE_CRAWLER_FAULT_GUARD') !== false) installCrawlerFaultGuard();

    const nodeProvider = new MidnightNodeProvider({ nodeUrl: config.nodeUrl, requestTimeout: config.requestTimeout });

    const crawler = new MidnightCrawler(nodeProvider, config);
    try {
        await crawler.start();
    } catch (err) {
        try {
            await nodeProvider.disconnect();
        } catch {
            // Ignore disconnect errors while handling startup failure.
        }
        throw err;
    }

    activeCrawler = crawler;
    activeNodeProvider = nodeProvider;
    startNodeHeadWatch(nodeProvider);
    log.info('Started');
}

export async function stopCrawler(): Promise<void> {
    stopNodeHeadWatch();
    if (activeCrawler) {
        await activeCrawler.stop();
        activeCrawler = null;
    }
    if (activeNodeProvider) {
        const provider = activeNodeProvider;
        activeNodeProvider = null;
        try {
            await withTimeout(provider.disconnect(), NODE_DISCONNECT_MS);
        } catch (err) {
            log.warn(`Node disconnect: ${errorMessage(err)}`);
        }
    }
    log.info('Stopped');
}

/** The crawler's node connection, null while no crawler runs. */
export function getActiveNodeProvider(): MidnightNodeProvider | null {
    return activeNodeProvider;
}

/** True while the crawler is indexing. False after a stop or a permanent failure. */
export function isCrawlerRunning(): boolean {
    return activeCrawler !== null && activeCrawler.isActive();
}
