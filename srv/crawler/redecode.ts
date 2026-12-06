// Resets the cursor of the ledger payload decode pass, so blocks above it are decoded again.
// SPDX-License-Identifier: Apache-2.0

import cds from '@sap/cds';
import { lockReorgGeneration } from '../submission/reorg-generation';
import { Blocks, SyncState } from '#cds-models/midnight';
import { countOf } from '../utils/db-types';

const { SELECT, UPDATE } = cds.ql;
const log = cds.log('nightgate:crawler');

export interface RedecodeResult {
    fromHeight: number;
    /** Previous cursor position. Null means nothing was decoded yet. */
    previousDecodedHeight: number | null;
    blocks: number;
    /** False when the cursor was already below `height` and was left alone. */
    changed: boolean;
}

export class RedecodeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RedecodeError';
    }
}

// Moves the decode cursor down to `height - 1`. It is never raised, because that would skip blocks.
// Runs under the reorg lock, so a pass running at the same time discards its own cursor update.
export async function redecodeFromHeight(db: cds.DatabaseService, height: unknown): Promise<RedecodeResult> {
    // An Integer64 arrives as a number or a decimal string. Anything else is rejected.
    const from = typeof height === 'number' || (typeof height === 'string' && /^\d+$/.test(height)) ? Number(height) : NaN;
    if (!Number.isInteger(from) || from < 0) throw new RedecodeError('height must be a non-negative integer');

    const r = await db.tx(async (tx): Promise<RedecodeResult> => {
        await lockReorgGeneration(tx);
        const sync: Pick<SyncState, 'lastDecodedHeight' | 'lastIndexedHeight'> | null | undefined = await tx.run(
            SELECT.one.from(SyncState).columns('lastDecodedHeight', 'lastIndexedHeight').where({ ID: 'SINGLETON' })
        );
        if (!sync) throw new RedecodeError('the index has no sync state yet');
        const cursor = sync.lastDecodedHeight == null ? null : Number(sync.lastDecodedHeight);
        const indexed = Number(sync.lastIndexedHeight ?? 0);
        const blocks = await countOf(tx, SELECT.one.from(Blocks).columns('count(*) as count')
            .where({ height: { '>=': from } }).and({ height: { '<=': indexed } }));
        if (cursor == null || cursor < from) return { fromHeight: from, previousDecodedHeight: cursor, blocks, changed: false };
        await tx.run(UPDATE.entity(SyncState).set({ lastDecodedHeight: from === 0 ? null : from - 1 }).where({ ID: 'SINGLETON' }));
        return { fromHeight: from, previousDecodedHeight: cursor, blocks, changed: true };
    });
    if (r.changed) log.info(`ledger payload decode cursor moved from ${r.previousDecodedHeight} to below ${from}: ${r.blocks} block(s) to decode again`);
    return r;
}
