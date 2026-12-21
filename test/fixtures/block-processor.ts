import { vi } from 'vitest';
import { BlockProcessor } from '../../srv/crawler/BlockProcessor';
import type { MidnightNodeProvider } from '../../srv/providers/MidnightNodeProvider';

interface ProcessorOptions {
    /** The event registry the processor gets. The fake providers carry no runtime metadata to build one from. */
    eventRegistry?: object;
    /** Builds the registry from the provider's metadata, as in production. */
    realRegistry?: boolean;
}

/** A BlockProcessor that writes to `db` and asks the fake node `provider`. */
export function processorOn(db: unknown, provider: object, { eventRegistry, realRegistry = false }: ProcessorOptions = {}): BlockProcessor {
    const processor = new BlockProcessor(provider as MidnightNodeProvider);
    (processor as unknown as { db: unknown }).db = db;
    if (!realRegistry) {
        vi.spyOn(processor as unknown as { getEventRegistry(): Promise<object | undefined> }, 'getEventRegistry').mockResolvedValue(eventRegistry);
    }
    return processor;
}
