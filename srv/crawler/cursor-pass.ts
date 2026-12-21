// Cursor shared by the decode pass and the indexer supplement.
// Each pass walks indexed blocks behind the tip and stores its progress in its own SyncState column.
import cds from '@sap/cds';
import { Blocks, SyncState, type Block } from '#cds-models/midnight';
import { lockReorgGeneration } from '../submission/reorg-generation';
import type { DbRunner, Row } from '../utils/db-types';

const { SELECT, UPDATE } = cds.ql;
const log = cds.log('nightgate:crawler');

export type PassCursorColumn = 'lastDecodedHeight' | 'lastSupplementedHeight';

/** The cursor and rollback counter at the start of a pass. Both must be unchanged when the pass saves its cursor. */
export interface PassPosition {
    cursor: number | null;
    generation: number;
}

/** The range a pass may work on: from the cursor up to the lag distance below the tip. Null without a SyncState row. */
export async function readPassWindow(db: cds.DatabaseService, column: PassCursorColumn, lagBlocks: number): Promise<{ start: PassPosition; from: number; ceiling: number } | null> {
    // Cursor and rollback counter are read together. With two reads, a rollback in between
    // could pair an old cursor with a new counter, and the final check would not notice.
    const sync: Pick<SyncState, PassCursorColumn | 'lastIndexedHeight' | 'reorgGeneration'> | null | undefined = await db.run(
        SELECT.one.from(SyncState).columns(column, 'lastIndexedHeight', 'reorgGeneration').where({ ID: 'SINGLETON' })
    );
    if (!sync) return null;
    const ceiling = Number(sync.lastIndexedHeight ?? 0) - lagBlocks;
    const cursor = sync[column] == null ? null : Number(sync[column]);
    const generation = Number(sync.reorgGeneration ?? 0);
    const start: PassPosition = { cursor, generation: Number.isFinite(generation) ? generation : 0 };
    const from = cursor == null ? 0 : cursor + 1;
    return { start, from, ceiling };
}

/** True when the window holds no block to work on yet. */
export function windowIsEmpty(w: { from: number; ceiling: number }): boolean {
    return !Number.isFinite(w.ceiling) || w.from > w.ceiling;
}

/** Indexed blocks from `from` up to `ceiling`, at most `limit`, oldest first. */
export async function blocksInRange(db: cds.DatabaseService, from: number, ceiling: number, limit: number): Promise<Row<Block, 'ID' | 'height' | 'hash'>[]> {
    return await db.run(
        SELECT.from(Blocks).columns('ID', 'height', 'hash')
            .where({ height: { '>=': from } }).and({ height: { '<=': ceiling } })
            .orderBy('height asc').limit(limit)
    ) || [];
}

/** Runs a pass's write in one transaction, unless a rollback ran since the pass read `expected`. Then the rows it read are gone and nothing is written.
 *  The lock makes the write wait for a rollback that is running. */
export async function writeInGeneration(db: cds.DatabaseService, expected: PassPosition, pass: string, write: (tx: DbRunner) => Promise<void>): Promise<boolean> {
    let written = false;
    await db.tx(async (tx) => {
        const generation = await lockReorgGeneration(tx);
        if (generation !== expected.generation) {
            log.info(`${pass} pass dropped a write: started at generation ${expected.generation}, found ${generation}`);
            return;
        }
        await write(tx);
        written = true;
    });
    return written;
}

// Saves the cursor only if cursor and rollback counter are unchanged since the pass started.
// Otherwise a reorg during the pass would be overwritten and re-indexed blocks skipped.
// The counter is needed because a rollback to exactly the cursor height leaves the cursor unchanged.
export async function advancePassCursor(db: cds.DatabaseService, column: PassCursorColumn, expected: PassPosition, height: number, pass: string): Promise<boolean> {
    let advanced = false;
    await db.tx(async (tx) => {
        const generation = await lockReorgGeneration(tx);
        const current: Pick<SyncState, PassCursorColumn> | null | undefined = await tx.run(
            SELECT.one.from(SyncState).columns(column).where({ ID: 'SINGLETON' })
        );
        const now = current?.[column] == null ? null : Number(current[column]);
        if (generation !== expected.generation || now !== expected.cursor) {
            log.info(`${pass} pass dropped: started at cursor ${expected.cursor} generation ${expected.generation}, found ${now} / ${generation}`);
            return;
        }
        await tx.run(UPDATE.entity(SyncState).set({ [column]: height }).where({ ID: 'SINGLETON' }));
        advanced = true;
    });
    return advanced;
}

/** A pause that `wake()` ends early. A wake while nobody sleeps is lost, so a loop checks its flag before it sleeps. */
export class PassPause {
    private wakeUp: (() => void) | null = null;

    sleep(ms: number): Promise<void> {
        return new Promise(resolve => {
            const done = () => {
                clearTimeout(timer);
                this.wakeUp = null;
                resolve();
            };
            const timer = setTimeout(done, ms);
            timer.unref();
            this.wakeUp = done;
        });
    }

    wake(): void {
        this.wakeUp?.();
    }
}

/** Runs `once` until `running()` is false. `once` answers the pause before the next run, and a stop never waits it out. */
export async function runPassLoop(pause: PassPause, running: () => boolean, once: () => Promise<number>): Promise<void> {
    while (running()) {
        const delay = await once();
        if (running()) await pause.sleep(delay);
    }
}

/** Pairs the items of two lists that share a key, in list order. A key with different counts on the two sides gets no pair and is reported. */
export function pairInOrder<A, B>(
    mine: readonly A[],
    theirs: readonly B[],
    keyOfMine: (item: A) => string | null,
    keyOfTheirs: (item: B) => string | null,
    mismatch: (key: string, mine: number, theirs: number) => void
): Array<{ mine: A; theirs: B }> {
    const theirGroups = groupByKey(theirs, keyOfTheirs);
    const pairs: Array<{ mine: A; theirs: B }> = [];
    for (const [key, own] of groupByKey(mine, keyOfMine)) {
        const matched = theirGroups.get(key);
        if (!matched) continue;
        if (matched.length !== own.length) {
            mismatch(key, own.length, matched.length);
            continue;
        }
        own.forEach((item, i) => pairs.push({ mine: item, theirs: matched[i] }));
    }
    return pairs;
}

function groupByKey<T>(items: readonly T[], keyOf: (item: T) => string | null): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const item of items) {
        const key = keyOf(item);
        if (key === null) continue;
        const list = groups.get(key) ?? [];
        list.push(item);
        groups.set(key, list);
    }
    return groups;
}
