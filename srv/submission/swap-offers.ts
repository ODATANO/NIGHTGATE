// Database rows of the swap offer board. The board only lists offers and holds no funds.
// An offer closes when it is filled on chain, withdrawn by its poster, or expires.
import cds from '@sap/cds';
import { SwapOffers, type SwapOffer } from '#cds-models/midnight';
import { runWithoutAmbientTx } from './background-jobs';
import { HEX64_RE } from '../utils/hex-patterns';
import { parseJsonStringList } from '../utils/json-list';
import { NightgateError, errorMessage } from '../utils/errors';
import { affectedRows, type DbRunner } from '../utils/db-types';

const log = cds.log('nightgate:swap-offers');
const { SELECT, UPDATE } = cds.ql;

export type SwapOfferStatus = SwapOffer['status'];

/** The update that saves an expiry. The offer closed and last changed when it expired, not when the row is written. */
function expiryUpdate() {
    const atExpiry = { xpr: [{ ref: ['expiresAt'] }] };
    return UPDATE.entity(SwapOffers).set({ status: 'expired', closedAt: atExpiry, modifiedAt: atExpiry });
}

export async function expireSwapOffers(db: DbRunner, now: Date = new Date()): Promise<number> {
    return affectedRows(await runWithoutAmbientTx(() => db.run(
        expiryUpdate().where({ status: 'open', expiresAt: { '<': now.toISOString() } })
    )));
}

export async function loadSwapOffer(db: DbRunner, offerId: string): Promise<SwapOffer | null> {
    return (await runWithoutAmbientTx(() => db.run(SELECT.one.from(SwapOffers).where({ ID: offerId })))) ?? null;
}

/** The status shown to readers. An open row past its expiry shows as expired, even before it is saved. */
export function effectiveSwapOfferStatus(row: Pick<SwapOffer, 'status' | 'expiresAt'>, now: Date = new Date()): SwapOfferStatus {
    if (row.status !== 'open') return row.status;
    return row.expiresAt && Date.parse(row.expiresAt) <= now.getTime() ? 'expired' : 'open';
}

export function isSwapOfferOpen(row: SwapOffer | null, now: Date = new Date()): boolean {
    if (!row || row.status !== 'open') return false;
    return !row.expiresAt || Date.parse(row.expiresAt) > now.getTime();
}

/** Throws unless the offer is open. A take is carried out only while its offer is open, so the poster can retire it until the swap is sent. */
export async function requireOpenSwapOffer(runner: DbRunner, offerId: string): Promise<void> {
    const row: SwapOffer | null = (await runner.run(SELECT.one.from(SwapOffers).where({ ID: offerId }))) ?? null;
    if (isSwapOfferOpen(row)) return;
    throw new NightgateError('GONE', `swap offer ${offerId} is ${row ? effectiveSwapOfferStatus(row) : 'unknown'}, so the swap was not sent`);
}

/** Retires the open offers that were posted for one taker. The board lists only offers anyone can take. */
export async function retireOffersForOneTaker(db: DbRunner, now: Date = new Date()): Promise<number> {
    return affectedRows(await runWithoutAmbientTx(() => db.run(
        UPDATE.entity(SwapOffers).set({ status: 'retired', closedAt: now.toISOString() }).where({ status: 'open', takerSecretHash: { '!=': null } })
    )));
}

async function moveSwapOffer(db: DbRunner, offerId: string, from: SwapOfferStatus[], status: Exclude<SwapOfferStatus, 'open'>, txHash?: string | null): Promise<boolean> {
    const update = status === 'expired'
        ? expiryUpdate()
        : UPDATE.entity(SwapOffers).set({ status, closedAt: new Date().toISOString(), ...(txHash ? { filledTxHash: txHash } : {}) });
    return affectedRows(await runWithoutAmbientTx(() => db.run(update.where({ ID: offerId, status: { in: from } })))) > 0;
}

/** Close one offer. Does nothing if it is no longer open. */
export async function closeSwapOffer(db: DbRunner, offerId: string, status: Exclude<SwapOfferStatus, 'open'>, txHash?: string | null): Promise<boolean> {
    return moveSwapOffer(db, offerId, ['open'], status, txHash);
}

/** Records the swap that took this offer. A take accepted while the offer was open may land after it was retired or expired, and the board then says filled. */
export async function fillSwapOffer(db: DbRunner, offerId: string, txHash?: string | null): Promise<boolean> {
    return moveSwapOffer(db, offerId, ['open', 'retired', 'expired'], 'filled', txHash);
}

/** Closes every open offer that uses an input a confirmed transaction spent. The board shows it as filled by that transaction. */
export async function closeSwapOffersByNullifiers(db: DbRunner, nullifiers: unknown[], txHash?: string | null): Promise<string[]> {
    const landed = new Set(nullifiers.map(n => String(n ?? '').trim().toLowerCase()).filter(n => HEX64_RE.test(n)));
    if (landed.size === 0) return [];
    try {
        const open: SwapOffer[] = await runWithoutAmbientTx(() => db.run(
            SELECT.from(SwapOffers).columns('ID', 'nullifiers').where({ status: 'open' })
        )) ?? [];
        const hit = open.filter(row => parseJsonStringList(row.nullifiers).some(n => landed.has(n.toLowerCase())));
        const closed: string[] = [];
        for (const row of hit) {
            if (await closeSwapOffer(db, row.ID, 'filled', txHash)) closed.push(row.ID);
        }
        if (closed.length) log.info(`swap offer(s) ${closed.map(id => id.slice(0, 8)).join(', ')} filled by ${txHash ? txHash.slice(0, 16) : 'a landed transaction'}`);
        return closed;
    } catch (err) {
        // The swap is on chain anyway. The row closes later, on the next match or when a taker is refused.
        log.error(`could not close swap offers by nullifier: ${errorMessage(err)}`);
        return [];
    }
}
