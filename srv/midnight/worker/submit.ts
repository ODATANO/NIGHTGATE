// Sends transactions from the worker. Every tx is announced to the main thread before it is sent,
// and every send uses its own node connection.

import { configNumber, configMs, configEnum } from '../../utils/config';
import { markIntentAnnounced } from './cancellation';
import { callSegments } from '../../../src/shared/batch-segment-order.mjs';
import { classifySubmitFailure, isPreMempoolFailure } from '../submit-error-classification';
import { classificationHaystack, formatErrWithCauses, safeDeepInspect } from '../../utils/format-error';
import { NightgateError, errorMessage } from '../../utils/errors';
import { type MessagePort } from 'node:worker_threads';
import { FacadeEntry, facades, loadSdk, loadNodeClientSdk, log, loadLedger, replaceSubWallet } from './context';
import type { Bindingish, Proofish, Signaturish, Transaction } from '@midnightntwrk/ledger-v9';
import { asRevertible, dustKeysByEpoch, openTx, sealTx, type FinalizedLedgerTx, type Revertible, type UnboundLedgerTx } from './wallet-tx';
import type { BalancingRecipe } from '@midnightntwrk/wallet-sdk-facade';
import { createPhasedSubmitService, createSdkNodeAdapter, submitPhaseOf, type PhasedSubmitService } from './phased-submit';
import { BALANCE_SYNC_TIMEOUT_MS, getIndexerTip, pushStateSaveAcked, restoreSaveAckTimeoutMs, waitForGenuineSync, withSessionLocks } from './facades';
import { indexerQuery } from '../../utils/indexer-graphql';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTimeout } from '../../utils/timeout';

/** Refuses a balanced tx with an empty DustActions section, which the node rejects as 1010/117. `revert` frees its coins first. */
async function refuseEmptyDustActions(finalized: FinalizedLedgerTx, what: string, revert: () => Promise<void>): Promise<void> {
    const dust = describeTxDust(finalized);
    log('info', `${what} dust sections: ${dust.summary}`);
    if (!dust.emptyDustActions) return;
    await revert();
    throw new Error(`${what} carries an EMPTY DustActions section (node would reject it as 1010 Custom error: 117 NotNormalized). The dust balancer produced an empty recipe, i.e. the computed fee was 0. Dust sections: ${dust.summary}`);
}

/** Logs the dust sections of a transaction about to be sent, and warns on an empty DustActions section. */
function noteDustBeforeSubmit(tx: FinalizedLedgerTx, what: string): void {
    const dust = describeTxDust(tx);
    log('info', `pre-submit ${what} dust sections: ${dust.summary}`);
    if (dust.emptyDustActions) log('warn', `pre-submit ${what} has an EMPTY DustActions section (node rejects as 1010/117 NotNormalized): ${dust.summary}`);
}

/** Describes the dust parts of a tx for logging. Never throws. */
export function describeTxDust<S extends Signaturish, P extends Proofish, B extends Bindingish>(tx: Transaction<S, P, B>): { summary: string; emptyDustActions: boolean } {
    try {
        const parts: string[] = [];
        let empty = false;
        const intents = tx?.intents;
        if (!intents || typeof intents.entries !== 'function') {
            return { summary: 'no intents', emptyDustActions: false };
        }
        for (const [seg, intent] of intents.entries()) {
            const da = intent?.dustActions;
            if (!da) {
                parts.push(`seg=${seg} dust=none`);
                continue;
            }
            const spends = da.spends?.length ?? 0;
            const regs = da.registrations?.length ?? 0;
            const ctime = da.ctime instanceof Date ? da.ctime.toISOString() : String(da.ctime ?? '?');
            parts.push(`seg=${seg} dust{spends=${spends} regs=${regs} ctime=${ctime}}`);
            if (spends === 0 && regs === 0) empty = true;
        }
        return { summary: parts.join(' | ') || 'no intents', emptyDustActions: empty };
    } catch (e) {
        return { summary: `dump failed: ${errorMessage(e)}`, emptyDustActions: false };
    }
}

/** Frees the coins a built but unsent tx reserved. Never throws. */
export async function revertRecipeBestEffort(entry: Pick<FacadeEntry, 'facade' | 'walletConfiguration'>, txOrRecipe: Revertible | undefined, site: string): Promise<void> {
    if (!txOrRecipe) return;
    try {
        await entry.facade.revert(await asRevertible(txOrRecipe, entry.walletConfiguration));
    } catch (e) {
        log('warn', `${site}: recipe revert failed (coins may stay pending until a fresh resync): ${errorMessage(e)}`);
    }
}

export async function feeOfDiscardedRecipe(entry: Pick<FacadeEntry, 'facade' | 'walletConfiguration'>, recipe: Extract<BalancingRecipe, { type: 'UNPROVEN_TRANSACTION' }>, site: string): Promise<bigint> {
    try {
        return await entry.facade.calculateTransactionFee(recipe.transaction);
    } finally {
        await revertRecipeBestEffort(entry, recipe, site);
    }
}

// When the node rejects a tx before the mempool, the SDK still treats its dust as spent.
// A wallet with a single dust note is then stuck. So the dust state is saved before each build
// and restored after such a reject. Nothing reached the chain, so the saved state is still valid.

/** True for rejects that surely never reached the mempool. Not 1013, which means the tx is already there. */
export function isPreMempoolReject(err: unknown): boolean {
    return isPreMempoolFailure(classifySubmitFailure(err));
}

/** An earlier send may still land, so the outcome is unknown. The main thread keeps the tx id and never rebuilds, which could pay the fee twice. */
export class SubmitOutcomeUnknownError extends Error {
    readonly identifier: string;
    constructor(identifier: string, cause: unknown) {
        super(`submit outcome unknown: an earlier send of ${identifier.slice(0, 16)} may have reached the node and the indexer does not show it yet; the later attempt failed: ${errorMessage(cause).slice(0, 300)}`, { cause });
        this.name = 'SubmitOutcomeUnknownError';
        this.identifier = identifier;
    }
}

/** Marks a failure where no attempt sent anything, so the dust state may be restored. */
function markNothingSent(err: unknown): void {
    if (err && typeof err === 'object') (err as { nothingSent?: boolean }).nothingSent = true;
}
export function isNothingSent(err: unknown): boolean {
    let cur: unknown = err;
    for (let depth = 0; cur && depth < 8; depth++) {
        const e = cur as { nothingSent?: unknown; cause?: unknown };
        if (e.nothingSent === true) return true;
        cur = e.cause;
    }
    return false;
}

/** True when the failure proves the tx is in no block: nothing was sent, or the node refused the only send. */
export function provesNotIncluded(err: unknown): boolean {
    if (isNothingSent(err)) return true;
    const { code } = classifySubmitFailure(err);
    return code === 'pre-mempool-reject' || code === 'dust-race';
}

/** Saves the dust state before a build. If saving fails, only this tx goes without the protection. */
export async function captureDustSnapshot(entry: FacadeEntry, site: string): Promise<void> {
    try {
        entry.preSubmitDustSnapshot = await entry.facade.dust.serializeState();
    } catch (e) {
        entry.preSubmitDustSnapshot = undefined;
        log('warn', `${site}: dust pre-build snapshot failed (wedge protection disarmed for this tx): ${errorMessage(e)}`);
    }
}

/** Swaps in a dust wallet restored from the saved state. Safe in use, because code reaches it via `facade.dust` and submits run one at a time. */
export async function restoreDustFromSnapshot(entry: FacadeEntry, site: string): Promise<void> {
    const snapshot = entry.preSubmitDustSnapshot;
    entry.preSubmitDustSnapshot = undefined;
    if (!snapshot) return;
    try {
        const sdk = await loadSdk();
        const fresh = sdk.dust.DustWallet(entry.walletConfiguration).restore(snapshot);
        await fresh.start(await dustKeysByEpoch(entry.walletSeeds.dust));
        const old = replaceSubWallet(entry.facade, 'dust', fresh);
        try { await old.stop(); } catch { /* already dead is fine */ }
        // A periodic save may have stored the broken state meanwhile. Save the restored state now
        // and raise the epoch, so no older save can overwrite it.
        entry.dustEpoch = (entry.dustEpoch ?? 0) + 1;
        log('info', `${site}: dust sub-wallet restored from pre-build snapshot after pre-mempool reject (leaked in-flight spend discarded, snapshot re-persisted)`);
        try {
            await pushStateSaveAcked(entry.sessionId, entry, { dust: snapshot }, restoreSaveAckTimeoutMs());
            entry.dustRestoresPersisted = (entry.dustRestoresPersisted ?? 0) + 1;
            log('info', `${site}: restored dust snapshot persist CONFIRMED (state-save ack)`);
        } catch (e) {
            log('warn', `${site}: restored dust snapshot persist NOT confirmed (${errorMessage(e)}); the DB may hold the pre-restore state until the next periodic save lands`);
        }
    } catch (e) {
        log('warn', `${site}: dust snapshot restore failed; wallet may be dust-wedged until a cold re-sync: ${errorMessage(e)}`);
    }
}

/** Logs the tx size and cost, so a block limit reject shows which limit was hit. Never throws. */
export async function logTxCost(tx: FinalizedLedgerTx, site: string): Promise<void> {
    try {
        const bytes = typeof tx?.serialize === 'function' ? tx.serialize() : undefined;
        const size = bytes?.length ?? bytes?.byteLength;
        let costSummary = 'n/a';
        try {
            const ledger = await loadLedger();
            const params = ledger.LedgerParameters.initialParameters();
            if (params && typeof tx?.cost === 'function') {
                const c = tx.cost(params);
                costSummary = typeof c === 'object' ? JSON.stringify(c, (_k, v) => typeof v === 'bigint' ? v.toString() : v) : String(c);
            }
        } catch (err) {
            costSummary = `cost() failed: ${(err as Error)?.message}`;
        }
        log('info', `${site}: pre-submit tx size=${size ?? '?'}B cost=${costSummary.slice(0, 800)}`);
    } catch {
        /* diagnostics only */
    }
}

// After a connection failure the same tx is sent again, because it is still valid.
// The send may have reached the node anyway, so the indexer is asked first.
// A tx the node rejected is never sent again.
export function submitTransportRetries(): number {
    return configNumber('NIGHTGATE_SUBMIT_TRANSPORT_RETRIES');
}
export function submitTransportBackoffMs(): number {
    return configMs('NIGHTGATE_SUBMIT_TRANSPORT_BACKOFF_MS');
}
export function submitLandedProbeMs(): number {
    return configMs('NIGHTGATE_SUBMIT_LANDED_PROBE_MS');
}

export function isSubmitTransportFailure(err: unknown): boolean {
    return classifySubmitFailure(err).code === 'transport';
}

/** Longest pause between two lookups of one transaction. */
const POLL_MAX_MS = 30_000;

/** The pause after `previous`: doubled, at most `POLL_MAX_MS`. */
export function nextPollDelay(previous: number): number {
    return Math.min(previous * 2, POLL_MAX_MS);
}

export async function waitLandedOnIndexer(entry: FacadeEntry, identifier: string, windowMs: number) {
    const deadline = Date.now() + windowMs;
    for (let pause = 5_000; ; pause = nextPollDelay(pause)) {
        const found = await indexerBlockOfIdentifier(entry.indexerHttpUrl, identifier);
        if (found) return found;
        if (Date.now() >= deadline) return null;
        await sleep(Math.min(pause, Math.max(0, deadline - Date.now())));
    }
}

/** The main thread stores the tx id on the job and confirms before sending. Without it nothing is sent, so every landed tx has a known job. */
export interface BoundSubmitIntent {
    replyPort?: MessagePort;
    contractAddress?: string;
    circuits?: string[];
    note?: string;
    /** The tx expiry the wallet provider used, as ISO time. */
    ttl?: string;
}

/** The address of the contract this tx deploys, if it deploys one. A deploy action has an initial state and no entry point. */
function deployedAddress(tx: FinalizedLedgerTx): string | undefined {
    const intents = (tx as { intents?: ReadonlyMap<unknown, { actions?: unknown[] } | undefined> }).intents;
    if (!intents || typeof intents.values !== 'function') return undefined;
    for (const intent of intents.values()) {
        for (const action of intent?.actions ?? []) {
            const deploy = action as { address?: unknown; initialState?: unknown; entryPoint?: unknown } | null;
            if (deploy?.initialState !== undefined && deploy.entryPoint === undefined && deploy.address) return String(deploy.address);
        }
    }
    return undefined;
}

/** Restores the saved dust state only when the tx surely never reached the mempool, because a tx that may have reached it spent its fee. */
export async function submitWithDustGuard(entry: FacadeEntry, tx: FinalizedLedgerTx, site: string, intent?: BoundSubmitIntent): Promise<string> {
    if (intent?.replyPort) {
        try {
            // A tx that was not announced could never be traced, so refuse to send it.
            await announceSubmitIntent(intent.replyPort, {
                txId: String(tx.identifiers().at(-1)), txHash: String(tx.transactionHash()),
                // A deploy learns its address from the tx. Without it a job settled later from the chain could not name its contract.
                contractAddress: intent.contractAddress ?? deployedAddress(tx), circuits: intent.circuits, note: intent.note, ttl: intent.ttl,
                segments: callSegments(tx)
            });
        } catch (e) {
            // Not sent, so free the reserved coins and dust. The SDK does this only after a failed submit.
            await revertRecipeBestEffort(entry, tx, `${site} intent`);
            await restoreDustFromSnapshot(entry, `${site} intent`);
            throw e;
        }
    }
    try {
        const txId = await submitOnDedicatedClient(entry, tx, site, { book: true });
        entry.preSubmitDustSnapshot = undefined;
        return txId;
    } catch (e) {
        if (isPreMempoolReject(e) || isNothingSent(e)) {
            await restoreDustFromSnapshot(entry, site);
        } else {
            log('info', `${site}: submit failed, NOT classified pre-mempool (dust guard disarmed): ${safeDeepInspect(e, 512).slice(0, 600)}`);
            entry.preSubmitDustSnapshot = undefined;
        }
        throw e;
    }
}

// Each submit gets its own pooled client, because the SDK client closes its connection after every submit.
// A client is reused only after a short wait, because the SDK's disconnect returns before the socket closes.
// A send that fails on a closing socket is resent once, and a refusal of the resend is looked up on the indexer.
export let SUBMIT_CLIENT_POOL_MAX = 8;
let submitClientSettleMs = 2500;
/** Limit for closing a stuck client. The SDK's close waits for the client's start, which may be what hangs. */
export const SUBMIT_CLOSE_TIMEOUT_MS = 5000;
export type SubmitClientSlot = { svc: PhasedSubmitService | null; busy: Promise<unknown> | null; readyAt: number };
export const submitClientPools = new Map<string, SubmitClientSlot[]>();
export const submitClientWaiters = new Map<string, number>(); // callers waiting for a client, per node URL
export type SubmitServiceFactory = (relayURL: URL) => Promise<PhasedSubmitService> | PhasedSubmitService;
/** Creates the client lazily, so the connect timeout also covers its start. */
const defaultSubmitServiceFactory: SubmitServiceFactory = (relayURL) => createPhasedSubmitService({
    adapter: () => createSdkNodeAdapter(relayURL, { connectTimeoutMs: SUBMIT_CONNECT_TIMEOUT_MS, sdk: loadNodeClientSdk }),
    timeouts: { connectMs: SUBMIT_CONNECT_TIMEOUT_MS, requestMs: SUBMIT_REQUEST_TIMEOUT_MS, watchMs: SUBMIT_WATCH_TIMEOUT_MS, closeMs: SUBMIT_CLOSE_TIMEOUT_MS, lateGraceMs: SUBMIT_LATE_GRACE_MS }
});
let submitServiceFactory: SubmitServiceFactory = defaultSubmitServiceFactory;
// Test only.
export const __submitClientPoolForTests = {
    setMax: (n: number) => { SUBMIT_CLIENT_POOL_MAX = n; },
    setSettleMs: (ms: number) => { submitClientSettleMs = ms; },
    size: (relayURL: URL) => submitClientPools.get(relayURL.toString())?.length ?? 0,
    reset: () => submitClientPools.clear(),
    setServiceFactory: (factory: SubmitServiceFactory | null) => { submitServiceFactory = factory ?? defaultSubmitServiceFactory; }
};

export class SubmitWatchTimeoutError extends NightgateError {
    constructor(ms: number) { super('SUBMIT_WATCH_TIMEOUT', `submit watch timed out after ${ms}ms without a final answer from the node`); }
}

export async function withDedicatedSubmitClient<T>(relayURL: URL, fn: (svc: PhasedSubmitService) => Promise<T>, opts: { abandonAfterMs?: number; label?: string } = {}): Promise<T> {
    const key = relayURL.toString();
    let pool = submitClientPools.get(key);
    if (!pool) { pool = []; submitClientPools.set(key, pool); }
    submitClientWaiters.set(key, (submitClientWaiters.get(key) ?? 0) + 1);
    let slot: SubmitClientSlot | undefined;
    try {
        for (; ;) {
            const now = Date.now();
            const free = pool.filter((s) => s.busy === null);
            slot = free.find((s) => s.readyAt <= now);
            if (slot) break;
            // Create a client only when the free ones cannot serve all waiters. The slot is reserved
            // before any await, so concurrent callers cannot create too many.
            const waiters = submitClientWaiters.get(key) ?? 1;
            if (pool.length < SUBMIT_CLIENT_POOL_MAX && free.length < waiters) {
                const created: SubmitClientSlot = { svc: null, busy: null, readyAt: Number.POSITIVE_INFINITY };
                pool.push(created);
                try {
                    created.svc = await submitServiceFactory(relayURL);
                    created.readyAt = Date.now() + submitClientSettleMs;
                } catch (e) {
                    pool.splice(pool.indexOf(created), 1);
                    throw e;
                }
                continue; // the new client is ready after a short wait
            }
            const settling = free.filter((s) => Number.isFinite(s.readyAt));
            if (settling.length > 0) {
                const wait = Math.max(0, Math.min(...settling.map((s) => s.readyAt)) - Date.now());
                await sleep(wait);
            } else if (free.length > 0) {
                await sleep(100); // another caller is creating a client
            } else {
                await Promise.race(pool.map((s) => s.busy!.catch(() => undefined)));
            }
        }
    } finally {
        submitClientWaiters.set(key, Math.max(0, (submitClientWaiters.get(key) ?? 1) - 1));
    }
    const run = fn(slot.svc!);
    slot.busy = run.catch(() => undefined);
    const label = opts.label ?? 'submit';
    // Drop a client whose state is unknown.
    const evict = async (): Promise<void> => {
        const idx = pool!.indexOf(slot!);
        if (idx >= 0) pool!.splice(idx, 1);
        await Promise.race([
            Promise.resolve().then(() => slot!.svc?.close?.()).catch(() => undefined),
            sleep(SUBMIT_CLOSE_TIMEOUT_MS)
        ]);
        slot!.busy = null;
    };
    if (!opts.abandonAfterMs) {
        try {
            return await run;
        } catch (e) {
            // After a timeout the client keeps listening for a while, so no other submit may use it.
            if (submitPhaseOf(e) !== null) await evict();
            throw e;
        } finally {
            if (pool.includes(slot)) { slot.busy = null; slot.readyAt = Date.now() + submitClientSettleMs; }
        }
    }
    // Last resort only, since each step has its own timeout. On timeout, drop the client and let the caller ask the indexer.
    try {
        return await withTimeout(run, opts.abandonAfterMs, () => new SubmitWatchTimeoutError(opts.abandonAfterMs!));
    } catch (e) {
        if (e instanceof SubmitWatchTimeoutError) {
            void run.then(
                () => log('warn', `${label}: submit resolved after the ${opts.abandonAfterMs}ms backstop had abandoned it (the transaction reached the node; the confirmer resolves the job)`),
                (err) => log('warn', `${label}: submit failed after the ${opts.abandonAfterMs}ms backstop had abandoned it: ${formatErrWithCauses(err).slice(0, 400)}`)
            );
            await evict();
        } else if (submitPhaseOf(e) !== null) {
            await evict();
        }
        throw e;
    } finally {
        if (pool.includes(slot)) { slot.busy = null; slot.readyAt = Date.now() + submitClientSettleMs; }
    }
}

/** Finds a tx on the indexer with its ledger result. A block whose call failed is no success. Null when unknown or unreachable. */
/** The indexer's answer to TX_BLOCK_QUERY, as it comes off the wire. */
interface TxBlockAnswer {
    transactions?: Array<{
        block?: { height?: string | number | null } | null;
        transactionResult?: { status?: string | null; segments?: Array<{ id: number | string; success?: boolean }> | null } | null;
    } | null>;
}
const TX_BLOCK_QUERY = 'query($offset: TransactionOffset!) { transactions(offset: $offset) { block { height } ... on RegularTransaction { transactionResult { status segments { id success } } } } }';

export async function indexerBlockOfIdentifier(indexerHttpUrl: string, identifier: string): Promise<TxBlock | null> {
    try { return await readTxBlock(indexerHttpUrl, identifier); } catch { return null; }
}

type TxBlock = { height: string; status: string | null; failedSegments: number[] };
// An aborted lookup may still run in the indexer, so callers that ask for the same tx share one request.
const txBlockLookups = new Map<string, Promise<TxBlock | null>>();

/** Like `indexerBlockOfIdentifier`, but throws when the indexer gave no answer. Null then means the indexer does not have the tx. */
function readTxBlock(indexerHttpUrl: string, identifier: string): Promise<TxBlock | null> {
    const key = `${indexerHttpUrl}\n${identifier}`;
    const running = txBlockLookups.get(key);
    if (running) return running;
    const lookup = queryTxBlock(indexerHttpUrl, identifier).finally(() => txBlockLookups.delete(key));
    txBlockLookups.set(key, lookup);
    return lookup;
}

async function queryTxBlock(indexerHttpUrl: string, identifier: string): Promise<TxBlock | null> {
    const data = await indexerQuery<TxBlockAnswer | null>(indexerHttpUrl, TX_BLOCK_QUERY, { variables: { offset: { identifier } } });
    const t = data?.transactions?.[0];
    const h = t?.block?.height;
    if (h == null) return null;
    const res = t?.transactionResult;
    const failed = Array.isArray(res?.segments) ? res.segments.filter((s) => s?.success === false).map((s) => Number(s.id)) : [];
    return { height: String(h), status: res?.status ?? null, failedSegments: failed };
}

/** The latest expiry among the tx's intents. Past it the tx can no longer land. */
function lastTtlOf(tx: FinalizedLedgerTx): Date | undefined {
    let last: Date | undefined;
    for (const intent of tx.intents?.values() ?? []) {
        if (intent.ttl instanceof Date && (!last || intent.ttl > last)) last = intent.ttl;
    }
    return last;
}

let expiredRecheckMs = 30_000;
/** Test only. */
export const __expiredReleaseForTests = { setRecheckMs: (ms: number) => { expiredRecheckMs = ms; } };

/** Frees the coins of a send with an unknown outcome once the chain is past the tx's expiry and the indexer does not have it. */
function releaseWhenExpired(entry: FacadeEntry, tx: FinalizedLedgerTx, identifier: string, site: string): void {
    const ttl = lastTtlOf(tx);
    if (!ttl) return;
    const arm = (ms: number): void => { setTimeout(() => { check().catch(() => arm(expiredRecheckMs)); }, ms).unref(); };
    const check = async (): Promise<void> => {
        if (facades.get(entry.sessionId) !== entry) return;
        const tip = await getIndexerTip(entry.indexerHttpUrl);
        if (tip.error || tip.timestampMs == null || tip.timestampMs <= ttl.getTime()) return arm(expiredRecheckMs);
        // In a block: the sync settles its coins.
        if (await readTxBlock(entry.indexerHttpUrl, identifier)) return;
        await withSessionLocks([entry.sessionId], async () => {
            if (facades.get(entry.sessionId) === entry) await revertRecipeBestEffort(entry, tx, `${site} expired`);
        });
        log('info', `${site}: ${identifier.slice(0, 16)} expired without landing, its reserved coins are free again`);
    };
    arm(Math.max(0, ttl.getTime() - Date.now()) + expiredRecheckMs);
}

/** The tx is in a block but its call did not apply, and the fee is spent. Named like the SDK's error, so both are handled the same way. */
export class TxNotAppliedError extends NightgateError {
    readonly blockHeight: number | null;
    constructor(identifier: string, height: string, status: string, failedSegments: number[]) {
        super('TX_FAILED', `TxFailedError: transaction ${identifier.slice(0, 16)} is in block ${height} but its call did NOT apply (ledger result ${status}, failed segment${failedSegments.length === 1 ? '' : 's'} ${failedSegments.join(',') || '?'}); the fee was spent, the call must be rebuilt against the current contract state`);
        this.name = 'TxFailedError';
        const h = Number(height);
        this.blockHeight = Number.isInteger(h) && h >= 0 ? h : null;
    }
}
export function assertApplied(found: { height: string; status: string | null; failedSegments: number[] }, identifier: string): void {
    if (found.status && found.status !== 'SUCCESS') throw new TxNotAppliedError(identifier, found.height, found.status, found.failedSegments);
}
// Keep above the node client's own 60 s request timeout. Otherwise "no answer" and
// "answered but not in a block" cannot be told apart.
export const SUBMIT_WATCH_TIMEOUT_MS = configMs('NIGHTGATE_SUBMIT_WATCH_TIMEOUT_MS');
export const SUBMIT_CONNECT_TIMEOUT_MS = configMs('NIGHTGATE_SUBMIT_CONNECT_TIMEOUT_MS');
export const SUBMIT_REQUEST_TIMEOUT_MS = configMs('NIGHTGATE_SUBMIT_REQUEST_TIMEOUT_MS');
export const SUBMIT_LATE_GRACE_MS = configMs('NIGHTGATE_SUBMIT_LATE_GRACE_MS');
export const SUBMIT_WATCH_CONFIRM_MS = 90_000;
/** Overall limit of a submit: all step timeouts plus some room. */
export function submitBackstopMs(): number { return SUBMIT_CONNECT_TIMEOUT_MS + SUBMIT_REQUEST_TIMEOUT_MS + SUBMIT_WATCH_TIMEOUT_MS + Math.min(10_000, SUBMIT_WATCH_TIMEOUT_MS); }
// Waiting only for InBlock is safe, because a later indexer check still verifies the result.
// A chain reorganization then shows as a failed status, not as a lost job.
export function sponsorSubmitWaitStage(): 'InBlock' | 'Finalized' { return configEnum('NIGHTGATE_SUBMIT_WAIT') === 'finalized' ? 'Finalized' : 'InBlock'; }
// Wait until the indexer has the tx and check its ledger result there.
// The caller's next call reads contract state from the indexer, and the node's
// InBlock or Finalized status does not say whether the call applied.
export async function waitIndexerVisible(indexerHttpUrl: string, identifier: string, site: string): Promise<void> {
    const windowMs = configMs('NIGHTGATE_SUBMIT_INDEXER_VISIBLE_MS');
    if (windowMs === 0) return;
    const t0 = Date.now();
    for (let pause = 1_500; Date.now() - t0 < windowMs; pause = nextPollDelay(pause)) {
        const found = await indexerBlockOfIdentifier(indexerHttpUrl, identifier);
        if (found) {
            log('debug', `${site}: indexer has the transaction in block ${found.height} (${found.status ?? 'status n/a'}) after ${Date.now() - t0}ms`);
            assertApplied(found, identifier);
            return;
        }
        await sleep(Math.min(pause, Math.max(0, windowMs - (Date.now() - t0))));
    }
    log('warn', `${site}: transaction in block but not visible on the indexer after ${windowMs}ms; reporting landed anyway`);
}

export interface SubmitIntent {
    txId: string; // a ledger identifier of the transaction
    txHash: string; // the ledger hash, as explorers show it
    /** Read from the caller's tx itself, not from the allow list. */
    contractAddress?: string;
    circuits?: string[];
    /** For unbound sponsoring: the NIGHT UTXO whose dust pays the fee. */
    note?: string;
    /** The sponsor account that pays. */
    sponsorAccountId?: string;
    /** Contracts this tx deploys. The main thread counts them against the grant's deploy limit before it confirms. */
    deployed?: string[];
    /** Contracts a maintenance update in this tx changes. Counted against the grant's maintenance limit the same way. */
    maintained?: string[];
    /** When the tx expires, as ISO time. Once the chain is past it, the tx can no longer land. */
    ttl?: string;
    /** For batches: the calls in each segment, so the result can say which calls applied. */
    segments?: Array<{ segment: number; calls: string[] }>;
    /** Raw token types the calls mint. Recorded on the grant once the tx landed. */
    minted?: string[];
    /** Input nullifiers of a sponsored swap or transfer. A landed tx closes the offers that spent them. */
    nullifiers?: string[];
    /** Unshielded tokens the calls move into a contract, read from the offers. */
    unshielded?: Array<{ type: string; amount: string; to: string }>;
    /** The terms of a sponsored transfer. `to` is set when the bytes show the recipient. */
    transfer?: { tokenType: string; amount: string; to?: string };
}
const INTENT_ACK_WARN_MS = 10_000;
/** Waits for the main thread to confirm the tx id. Without a confirmation the tx is not sent. Does nothing without a port. */
export async function announceSubmitIntent(port: MessagePort | undefined, intent: SubmitIntent): Promise<void> {
    if (!port) return;
    markIntentAnnounced();
    const { txId } = intent;
    const ackTimeoutMs = configMs('NIGHTGATE_SUBMIT_INTENT_ACK_TIMEOUT_MS');
    const startedAt = Date.now();
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { port.off('message', onMsg); reject(new NightgateError('SUBMIT_INTENT_TIMEOUT', `submit-intent was not acknowledged by the main thread within ${ackTimeoutMs}ms; not broadcasting`)); }, ackTimeoutMs);
        const onMsg = (m: { kind?: unknown; txId?: unknown; ok?: unknown; error?: unknown } | null) => {
            if (m?.kind === 'submit-intent-ack' && m.txId === txId) {
                clearTimeout(timer); port.off('message', onMsg);
                if (m.ok === false) { reject(new NightgateError('SUBMIT_INTENT_REJECTED', `submit-intent rejected by the main thread: ${m.error ?? 'unknown'}`)); return; }
                const ms = Date.now() - startedAt;
                if (ms > INTENT_ACK_WARN_MS) log('warn', `submit-intent ${txId.slice(0, 16)}: acknowledged after ${ms}ms`);
                resolve();
            }
        };
        port.on('message', onMsg);
        port.postMessage({ kind: 'submit-intent', ...intent });
    });
}

/** The send failed on a socket the client was closing. The request may have left before the close. */
export function isClosingSocketReject(err: unknown): boolean {
    return /disconnected from \S*:\s*1000\s*::\s*Normal Closure/i.test(classificationHaystack(err));
}

/** Sends a tx on its own node connection. A connection failure resends, a timeout looks it up on the indexer, a node rejection is never resent.
 *  `book` names a tx the facade balanced. Its coins stay booked until the sync sees the spend or the tx has expired. */
export async function submitOnDedicatedClient(entry: FacadeEntry, tx: FinalizedLedgerTx, site: string, opts: { book?: boolean } = {}): Promise<string> {
    await logTxCost(tx, site);
    const relayURL: URL = entry.walletConfiguration.relayURL;
    const identifier = String(tx.identifiers().at(-1));
    const label = `${site} ${identifier.slice(0, 16)}`;
    const retries = submitTransportRetries();
    const waitFor = sponsorSubmitWaitStage();
    // Set once an attempt may have reached the node. From then on no later failure is final.
    let maybeSent = false;
    const unknownOutcome = (e: unknown): Error => new SubmitOutcomeUnknownError(identifier, e);
    const landed = async (windowMs: number, how: string): Promise<boolean> => {
        const found = await waitLandedOnIndexer(entry, identifier, windowMs);
        if (!found) return false;
        log('info', `${site}: transaction ${identifier.slice(0, 16)} is in block ${found.height} (${found.status ?? 'status n/a'}) ${how}; landed`);
        assertApplied(found, identifier);
        return true;
    };
    const resend = async (reason: string): Promise<void> => {
        log('warn', `${site}: ${identifier.slice(0, 16)}: ${reason}; resending the SAME transaction (no rebuild, no re-proving)`);
        await sleep(submitTransportBackoffMs());
    };
    try {
        for (let attempt = 0, resends = 0; ; attempt++) {
            try {
                await withDedicatedSubmitClient(relayURL, (svc) => svc.submitTransaction(tx, waitFor, { identifier, correlation: site }), { abandonAfterMs: submitBackstopMs(), label });
                await waitIndexerVisible(entry.indexerHttpUrl, identifier, site);
                return identifier;
            } catch (e) {
                const phase = submitPhaseOf(e);
                const earlierUnresolved = maybeSent;
                if (attempt === 0 && isClosingSocketReject(e)) {
                    // The request may have left before the socket closed. The node refuses a copy it
                    // already has, and a refused resend is looked up on the indexer below, never rebuilt.
                    maybeSent = true;
                    if (resends >= retries) throw unknownOutcome(e);
                    resends++;
                    log('warn', `${site}: submit request ${identifier.slice(0, 16)} died on the client's own closing socket (SDK disconnect lag); retrying once on a settled client`);
                    continue;
                }
                if (phase === 'connect') {
                    if (resends >= retries) {
                        if (earlierUnresolved) throw unknownOutcome(e);
                        // No attempt sent anything, so the dust was never spent.
                        markNothingSent(e);
                        throw e;
                    }
                    resends++;
                    await resend(`submit connect phase failed, nothing sent (send ${resends}/${retries + 1}): ${errorMessage(e).slice(0, 200)}`);
                    continue;
                }
                if (e instanceof SubmitWatchTimeoutError || phase === 'watch' || phase === 'request') {
                    if (await landed(SUBMIT_WATCH_CONFIRM_MS, `although the watch saw no ${waitFor}`)) return identifier;
                    log('warn', `${site}: ${phase === 'request' ? 'no status from the node after the send' : 'submit watch timed out'} and the indexer does not know the transaction ${identifier.slice(0, 16)} after ${SUBMIT_WATCH_CONFIRM_MS}ms; leaving it to the confirmer${phase ? '' : ' (backstop timeout, no phase information)'}`);
                    throw e;
                }
                if (isSubmitTransportFailure(e)) {
                    if (await landed(submitLandedProbeMs(), 'although the submit reply was lost')) return identifier;
                    maybeSent = true;
                    if (resends >= retries) throw unknownOutcome(e);
                    resends++;
                    await resend(`submit transport failure (send ${resends}/${retries + 1}): ${formatErrWithCauses(e).slice(0, 300)}; the indexer does not have ${identifier.slice(0, 16)}`);
                    continue;
                }
                // A resend was refused. The first send may have landed, so check the indexer.
                if (resends > 0 && await landed(submitLandedProbeMs(), 'although the resend was refused')) return identifier;
                if (earlierUnresolved) throw unknownOutcome(e);
                log('info', `${site}: submit of ${identifier.slice(0, 16)} failed (${isPreMempoolReject(e) ? 'pre-mempool reject' : 'not pre-mempool'}): ${safeDeepInspect(e, 512).slice(0, 600)}`);
                throw e;
            }
        }
    } catch (e) {
        // A tx that may still land keeps its coins, or the next build would offer them again.
        if (opts.book && provesNotIncluded(e)) await revertRecipeBestEffort(entry, tx, `${site} pending`);
        else if (opts.book && classifySubmitFailure(e).code !== 'landed-not-applied') releaseWhenExpired(entry, tx, identifier, site);
        throw e;
    }
}

/** The worker's wallet as midnight-js wants it: `createLedger9WalletProvider` and `createLedger9MidnightProvider` wrap it. */
export interface WorkerWalletProvider {
    getCoinPublicKey(): string;
    getEncryptionPublicKey(): string;
    balanceTx(tx: UnboundLedgerTx, ttl?: Date): Promise<FinalizedLedgerTx>;
    submitTx(tx: FinalizedLedgerTx): Promise<string>;
}

/** The wallet as the SDK's WalletProvider and MidnightProvider. */
export function buildWorkerWalletProvider(entry: FacadeEntry, intent?: BoundSubmitIntent): WorkerWalletProvider {
    return {
        getCoinPublicKey(): string { return entry.zswapKeys.coinPublicKey; },
        getEncryptionPublicKey(): string { return entry.zswapKeys.encryptionPublicKey; },
        async balanceTx(tx: UnboundLedgerTx, ttl?: Date): Promise<FinalizedLedgerTx> {
            await waitForGenuineSync(entry, BALANCE_SYNC_TIMEOUT_MS, 'balance');
            // Save the dust state before the build marks the dust as spent.
            await captureDustSnapshot(entry, 'balance');
            const effectiveTtl = ttl ?? new Date(Date.now() + 60 * 60 * 1000);
            if (intent) intent.ttl = effectiveTtl.toISOString();
            const recipe = await entry.facade.balanceUnboundTransaction(await sealTx('Unbound', tx, entry.walletConfiguration), { ttl: effectiveTtl });
            let finalized: FinalizedLedgerTx;
            try {
                finalized = await openTx(await entry.facade.finalizeRecipe(recipe));
            } catch (e) {
                // On a failed proof the SDK frees only part of the reserved coins, so free them here.
                await revertRecipeBestEffort(entry, recipe, 'balance');
                throw e;
            }
            await refuseEmptyDustActions(finalized, 'balanced transaction', () => revertRecipeBestEffort(entry, finalized, 'balance'));
            return finalized;
        },
        async submitTx(tx: FinalizedLedgerTx): Promise<string> {
            noteDustBeforeSubmit(tx, 'tx');
            return submitWithDustGuard(entry, tx, 'submit', intent);
        }
    };
}

/** Wallet provider for a sponsored tx. The caller pays all but the fee, signs and finalizes. The sponsor adds the dust fee and sends. */
export function buildSponsoredWalletProvider(caller: FacadeEntry, sponsor: FacadeEntry, intent?: BoundSubmitIntent): WorkerWalletProvider {
    // The caller's finalized tx from the last successful balanceTx, freed if the submit fails.
    let lastCallerFinalized: FinalizedLedgerTx | undefined;
    return {
        getCoinPublicKey(): string { return caller.zswapKeys.coinPublicKey; },
        getEncryptionPublicKey(): string { return caller.zswapKeys.encryptionPublicKey; },
        async balanceTx(tx: UnboundLedgerTx, ttl?: Date): Promise<FinalizedLedgerTx> {
            if (configEnum('NIGHTGATE_SPONSORED_CALLER_SYNC') === 'skip') {
                log('info', 'sponsored-balance: caller sync SKIPPED (NIGHTGATE_SPONSORED_CALLER_SYNC=skip)');
            } else {
                await waitForGenuineSync(caller, BALANCE_SYNC_TIMEOUT_MS, 'sponsored-balance caller');
            }
            await waitForGenuineSync(sponsor, BALANCE_SYNC_TIMEOUT_MS, 'sponsored-balance sponsor');
            const effectiveTtl = ttl ?? new Date(Date.now() + 30 * 60 * 1000);
            if (intent) intent.ttl = effectiveTtl.toISOString();

            const recipe = await caller.facade.balanceUnboundTransaction(
                await sealTx('Unbound', tx, caller.walletConfiguration),
                { ttl: effectiveTtl, tokenKindsToBalance: ['shielded', 'unshielded'] }
            );
            const callerSign = async (payload: Uint8Array) => caller.unshieldedKeystore.signData(payload);
            let callerFinalized: Awaited<ReturnType<typeof caller.facade.finalizeRecipe>>;
            try {
                const signed = await caller.facade.signRecipe(recipe, callerSign);
                callerFinalized = await caller.facade.finalizeRecipe(signed);
            } catch (e) {
                // The SDK frees nothing after a failed signature and only part after a failed proof.
                await revertRecipeBestEffort(caller, recipe, 'sponsored-balance caller');
                throw e;
            }

            try {
                // The next step spends the sponsor's dust, so save the sponsor's dust state first.
                await captureDustSnapshot(sponsor, 'sponsored-balance sponsor');
                const sponsorRecipe = await sponsor.facade.balanceFinalizedTransaction(callerFinalized, { ttl: effectiveTtl, tokenKindsToBalance: ['dust'] });
                let finalized: FinalizedLedgerTx;
                try {
                    finalized = await openTx(await sponsor.facade.finalizeRecipe(sponsorRecipe));
                } catch (e) {
                    await revertRecipeBestEffort(sponsor, sponsorRecipe, 'sponsored-balance sponsor');
                    throw e;
                }

                await refuseEmptyDustActions(finalized, 'sponsored balanced transaction', () => revertRecipeBestEffort(sponsor, finalized, 'sponsored-balance sponsor'));
                lastCallerFinalized = await openTx(callerFinalized);
                return finalized;
            } catch (e) {
                // The caller's tx will never be sent, so free its coins now.
                await revertRecipeBestEffort(caller, callerFinalized, 'sponsored-balance caller');
                throw e;
            }
        },
        async submitTx(tx: FinalizedLedgerTx): Promise<string> {
            noteDustBeforeSubmit(tx, 'sponsored tx');
            try {
                const result = await submitWithDustGuard(sponsor, tx, 'sponsored-submit sponsor', intent);
                lastCallerFinalized = undefined;
                return result;
            } catch (e) {
                // Kept when the tx may still land. The caller's wallet then frees them itself once the tx has expired.
                if (provesNotIncluded(e)) await revertRecipeBestEffort(caller, lastCallerFinalized ?? tx, 'sponsored-submit caller');
                lastCallerFinalized = undefined;
                throw e;
            }
        }
    };
}

/** Thrown to stop the SDK's callTx right before it sends. */
export class BuildOnlyStop extends Error {
    constructor() { super('build-only: captured finalized tx, stopping before submit'); this.name = 'BuildOnlyStop'; }
}

/** Builds, signs and finalizes as the caller, then keeps the tx in `holder` instead of sending it. */
export function buildBuildOnlyWalletProvider(caller: FacadeEntry, holder: { captured?: FinalizedLedgerTx }): WorkerWalletProvider {
    return {
        getCoinPublicKey(): string { return caller.zswapKeys.coinPublicKey; },
        getEncryptionPublicKey(): string { return caller.zswapKeys.encryptionPublicKey; },
        async balanceTx(tx: UnboundLedgerTx, ttl?: Date): Promise<FinalizedLedgerTx> {
            if (configEnum('NIGHTGATE_SPONSORED_CALLER_SYNC') !== 'skip') {
                await waitForGenuineSync(caller, BALANCE_SYNC_TIMEOUT_MS, 'build-only caller');
            }
            const effectiveTtl = ttl ?? new Date(Date.now() + 30 * 60 * 1000);
            log('info', 'build-only: balanceUnboundTransaction (shielded/unshielded)');
            const recipe = await caller.facade.balanceUnboundTransaction(
                await sealTx('Unbound', tx, caller.walletConfiguration),
                { ttl: effectiveTtl, tokenKindsToBalance: ['shielded', 'unshielded'] }
            );
            const callerSign = async (payload: Uint8Array) => caller.unshieldedKeystore.signData(payload);
            try {
                log('info', 'build-only: signRecipe + finalizeRecipe');
                const signed = await caller.facade.signRecipe(recipe, callerSign);
                const fin = await openTx(await caller.facade.finalizeRecipe(signed));
                log('info', 'build-only: finalized (fee-unpaid); returning to callTx');
                return fin;
            } catch (e) {
                await revertRecipeBestEffort(caller, recipe, 'build-only caller');
                throw e;
            }
        },
        async submitTx(tx: FinalizedLedgerTx): Promise<string> {
            holder.captured = tx;
            throw new BuildOnlyStop();
        }
    };
}
