// Stores contract state compactly. Each action keeps only the sha256 hash and the size of its state.
// `ContractStates` holds the latest full state per contract. Full states per action are kept for every deploy and for configured contracts.
// Older states are fetched from the indexer when needed and checked against the stored hash.

import { createHash } from 'node:crypto';
import cds from '@sap/cds';
import { readCapBinary, capBinaryInput } from './cap-binary';
import { Blocks, ContractActions, ContractStates, SyncState, type Block, type ContractAction, type ContractState } from '#cds-models/midnight';
import type { DbRunner, DbService, Row } from '../utils/db-types';
import { bareHex } from '../utils/hex-patterns';
import { errorMessage, messageWithoutUrls, NightgateError } from '../utils/errors';

const { SELECT, INSERT, UPDATE } = cds.ql;
const log = cds.log('nightgate:crawler');

const CONTRACT_STATE_HISTORY_MODES = ['none', 'watched', 'all'] as const;
export type ContractStateHistory = typeof CONTRACT_STATE_HISTORY_MODES[number];

export interface ContractStatePolicy {
    history: ContractStateHistory;
    /** Watched contract addresses as lowercase hex without `0x`. */
    watched: ReadonlySet<string>;
}

export const DEFAULT_CONTRACT_STATE_POLICY: ContractStatePolicy = { history: 'none', watched: new Set() };

function normalizeContractAddress(address: string): string {
    return bareHex(address);
}

export function contractStatePolicy(history: string | undefined, watched: readonly string[] = []): ContractStatePolicy {
    const mode = (CONTRACT_STATE_HISTORY_MODES as readonly string[]).includes(history ?? '')
        ? history as ContractStateHistory
        : 'none';
    return { history: mode, watched: new Set(watched.map(normalizeContractAddress).filter(Boolean)) };
}

// A deploy's state is kept in every mode. Each call reads it, and there is one per contract.
export function keepsStateHistory(policy: ContractStatePolicy, address: string | null | undefined, actionType: ContractAction['actionType'] | null | undefined): boolean {
    if (actionType === 'DEPLOY' || policy.history === 'all') return true;
    if (policy.history === 'watched' && address) return policy.watched.has(normalizeContractAddress(address));
    return false;
}

export interface StateDigest {
    hash: string | null;
    size: number | null;
}

function digestOf(bytes: Buffer | null): StateDigest {
    if (!bytes) return { hash: null, size: null };
    return { hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

export function digestOfBase64(value: string | null | undefined): StateDigest {
    return digestOf(value == null ? null : Buffer.from(value, 'base64'));
}

export interface CurrentStateInput {
    contractAddress: string;
    height: number;
    state: string | null;
    zswapState: string | null;
    stateHash: string | null;
    zswapStateHash: string | null;
    contractActionId: string;
}

// Stores `row` as the contract's current state, unless a state from a later block is already stored.
// A state from the same block is replaced, so the caller writes a block's states in the order of its actions.
// Running it twice changes nothing.
export async function upsertCurrentState(tx: DbRunner, row: CurrentStateInput): Promise<boolean> {
    const address = normalizeContractAddress(row.contractAddress);
    const existing: Pick<ContractState, 'height'> | null | undefined = await tx.run(
        SELECT.one.from(ContractStates).columns('height').where({ contractAddress: address })
    );
    if (existing && Number(existing.height) > row.height) return false;
    const values = {
        height: row.height,
        state: row.state === null ? null : capBinaryInput(row.state),
        zswapState: row.zswapState === null ? null : capBinaryInput(row.zswapState),
        stateHash: row.stateHash,
        zswapStateHash: row.zswapStateHash,
        contractAction_ID: row.contractActionId
    };
    if (existing) {
        await tx.run(UPDATE.entity(ContractStates).set(values).where({ contractAddress: address }));
    } else {
        await tx.run(INSERT.into(ContractStates).entries({ contractAddress: address, ...values }));
    }
    return true;
}

export interface ContractStateSnapshot {
    contractAddress: string;
    /** Block of the action the state comes from. */
    height: number | null;
    state: string | null;
    zswapState: string | null;
    stateHash: string | null;
    zswapStateHash: string | null;
    /** Where the state came from: the stored action, the `ContractStates` table, or the indexer. */
    source: 'history' | 'current' | 'indexer';
    /** For `indexer` only: true if the fetched state matches the stored hash. Null if there is no hash to compare. */
    verified: boolean | null;
    /** Hash of the block the state comes from. Null if not known. */
    blockHash: string | null;
    /** Ledger parameters in effect at the requested height or, without one, at the chain tip. Base64. Null if neither the database nor the indexer knows them. */
    ledgerParameters: string | null;
    /** The database holds every contract state up to this block. Null while the supplement never ran. */
    coveredHeight: number | null;
    /** The finalized head the crawler last saw. */
    chainHeight: number | null;
}

export interface FetchedContractState {
    /** Block of the contract action the state belongs to. */
    height: number | null;
    state: string | null;
    zswapState: string | null;
    blockHash: string | null;
    ledgerParameters: string | null;
}

export type ContractStateFetcher = (
    address: string,
    height: number | null
) => Promise<FetchedContractState | null>;

/** The ledger parameters of the block at `height`, or of the newest block without a height. */
export type LedgerParametersFetcher = (height: number | null) => Promise<string | null>;

function base64Of(bytes: Buffer | null): string | null {
    return bytes ? bytes.toString('base64') : null;
}

/** Thrown by a fetcher whose indexer read budget is used up. The caller answers 429 with this wait. */
export class IndexerBudgetExhausted extends NightgateError {
    constructor(readonly retryAfterMs: number) { super('RATE_LIMITED', 'indexer request budget exhausted'); }
}

/** The indexer has not reached the newest action the crawler stored. A build on its answer would fail on chain. */
export class IndexerBehind extends NightgateError {
    constructor(readonly address: string, readonly height: number) {
        super('UNAVAILABLE', `the indexer has not reached the contract's action at block ${height} yet; retry in a few seconds`, { exposeMessage: true });
    }
}

/** No indexer answered a read of `what`. The message names the indexer's error without URLs, which can carry keys. */
export class IndexerUnavailable extends NightgateError {
    constructor(what: string, cause: unknown) {
        super('BAD_GATEWAY', `indexer could not serve ${what}: ${messageWithoutUrls(cause, '<indexer>')}`, { cause, exposeMessage: true });
    }
}

type LocatedSnapshot =Omit<ContractStateSnapshot, 'blockHash' | 'ledgerParameters' | 'coveredHeight' | 'chainHeight'>;

/** How far the database is: the supplement writes the states, the crawler knows the chain tip. */
async function coverageOf(db: DbService): Promise<Pick<ContractStateSnapshot, 'coveredHeight' | 'chainHeight'>> {
    const sync: Pick<SyncState, 'lastSupplementedHeight' | 'chainHeight'> | null | undefined = await db.run(
        SELECT.one.from(SyncState).columns('lastSupplementedHeight', 'chainHeight').where({ ID: 'SINGLETON' })
    );
    return {
        coveredHeight: sync?.lastSupplementedHeight == null ? null : Number(sync.lastSupplementedHeight),
        chainHeight: sync?.chainHeight == null ? null : Number(sync.chainHeight)
    };
}

// The supplement stores the parameters only in the block that changed them, so the newest row at or
// below the height is the one in effect.
async function storedParameters(db: DbService, height: number | null): Promise<string | null> {
    const inEffect: Pick<Block, 'ledgerParameters'> | null | undefined = await db.run(
        SELECT.one.from(Blocks).columns('ledgerParameters')
            .where(height == null ? { ledgerParameters: { '!=': null } } : { height: { '<=': height }, ledgerParameters: { '!=': null } })
            .orderBy('height desc')
    );
    return base64Of(await readCapBinary(inEffect?.ledgerParameters));
}

// A used-up budget is reported. Any other failed ask leaves the parameters null, so the state itself is still served.
async function askedParameters(fetchParameters: LedgerParametersFetcher, height: number | null): Promise<string | null> {
    try {
        return await fetchParameters(height);
    } catch (err) {
        if (err instanceof IndexerBudgetExhausted) throw err;
        return null;
    }
}

export interface LedgerParametersSnapshot extends Pick<ContractStateSnapshot, 'coveredHeight' | 'chainHeight'> {
    /** The requested block. Null for the chain tip. */
    height: number | null;
    /** Base64. */
    ledgerParameters: string;
}

/** The ledger parameters in effect at `height`, or at the chain tip. Null if neither the database nor the indexer knows them. */
export async function ledgerParametersAt(db: DbService, height: number | null, fetchParameters: LedgerParametersFetcher): Promise<LedgerParametersSnapshot | null> {
    const ledgerParameters = await storedParameters(db, height) ?? await fetchParameters(height);
    if (!ledgerParameters) return null;
    return { height, ledgerParameters, ...await coverageOf(db) };
}

// A contract at rest keeps its old state while the chain changes its parameters, so they follow the
// requested height and not the block of the state. A call built on older ones partitions wrongly.
async function withBlockOf(db: DbService, snapshot: LocatedSnapshot, requestedHeight: number | null, fetchParameters: LedgerParametersFetcher): Promise<ContractStateSnapshot> {
    const coverage = await coverageOf(db);
    const block: Pick<Block, 'hash'> | null | undefined = snapshot.height == null ? undefined : await db.run(
        SELECT.one.from(Blocks).columns('hash').where({ height: snapshot.height })
    );
    const ledgerParameters = await storedParameters(db, requestedHeight) ?? await askedParameters(fetchParameters, requestedHeight);
    return { ...snapshot, blockHash: block?.hash ?? null, ledgerParameters, ...coverage };
}

// Stores a deploy state the database lacks, once its hash matched. A failed write only means the next read asks the indexer again.
// On PostgreSQL a failed statement ends the caller's transaction, so the write runs behind a savepoint.
async function keepDeployState(db: DbService, actionId: string, state: string, zswapState: string | null): Promise<void> {
    try {
        await db.run('SAVEPOINT deploy_state');
        await db.run(UPDATE.entity(ContractActions)
            .set({ state: capBinaryInput(state), zswapState: zswapState == null ? null : capBinaryInput(zswapState) })
            .where({ ID: actionId, state: null }));
    } catch (err) {
        log.debug(`deploy state of action ${actionId} not stored: ${errorMessage(err)}`);
        await db.run('ROLLBACK TO SAVEPOINT deploy_state').catch(() => undefined);
    }
}

// The contract's state at `height`, or its current state when `height` is null. Null if no source knows an action of it.
// Reads the database first, otherwise fetches from the indexer and checks against the stored hash.
export async function contractStateAt(
    db: DbService,
    rawAddress: string,
    height: number | null,
    fetchState: ContractStateFetcher,
    fetchParameters: LedgerParametersFetcher
): Promise<ContractStateSnapshot | null> {
    const address = normalizeContractAddress(rawAddress);
    const current: ContractState | null | undefined = await db.run(
        SELECT.one.from(ContractStates)
            .columns('contractAddress', 'height', 'state', 'zswapState', 'stateHash', 'zswapStateHash', 'contractAction_ID')
            .where({ contractAddress: address })
    );

    const fromCurrent = async (row: ContractState): Promise<ContractStateSnapshot> => withBlockOf(db, {
        contractAddress: address,
        height: Number(row.height),
        state: base64Of(await readCapBinary(row.state)),
        zswapState: base64Of(await readCapBinary(row.zswapState)),
        stateHash: row.stateHash ?? null,
        zswapStateHash: row.zswapStateHash ?? null,
        source: 'current',
        verified: null
    }, height, fetchParameters);

    let newest: (Row<ContractAction, 'ID'> & { height?: number | null }) | null | undefined = null;
    let staleHeight: number | null = null;
    if (height == null && current) {
        // The crawler stores an action before the supplement stores its state. Then the stored state is stale.
        newest = await db.run(
            SELECT.one.from(ContractActions)
                .columns('ID', 'stateHash', 'blockHeight as height')
                .where({ contractAddress: address })
                .orderBy('blockHeight desc', 'indexInBlock desc', 'actionIndex desc')
        );
        if (!newest || newest.ID === current.contractAction_ID || Number(newest.height) < Number(current.height)) return fromCurrent(current);
        staleHeight = Number(newest.height);
    }

    // The database has every action up to the indexed height.
    // Above that height a newer action may be missing, so local rows cannot be trusted there.
    const sync: Pick<SyncState, 'lastIndexedHeight'> | null | undefined = height == null ? null : await db.run(
        SELECT.one.from(SyncState).columns('lastIndexedHeight').where({ ID: 'SINGLETON' })
    );
    const covered = height != null && sync?.lastIndexedHeight != null && height <= Number(sync.lastIndexedHeight);

    if (covered) {
        newest = await db.run(
            SELECT.one.from(ContractActions)
                .columns('ID', 'state', 'zswapState', 'stateHash', 'zswapStateHash', 'actionType', 'blockHeight as height')
                .where({ contractAddress: address })
                .and({ blockHeight: { '<=': height } })
                .orderBy('blockHeight desc', 'indexInBlock desc', 'actionIndex desc')
        );
        if (newest) {
            const state = await readCapBinary(newest.state);
            if (state) {
                return withBlockOf(db, {
                    contractAddress: address,
                    height: Number(newest.height),
                    state: state.toString('base64'),
                    zswapState: base64Of(await readCapBinary(newest.zswapState)),
                    stateHash: newest.stateHash ?? null,
                    zswapStateHash: newest.zswapStateHash ?? null,
                    source: 'history',
                    verified: null
                }, height, fetchParameters);
            }
            if (current && current.contractAction_ID === newest.ID) return fromCurrent(current);
        }
    }

    // The indexer answers only for the block of an action. A known action is asked at its block, otherwise
    // the newest state serves when its action is not above the height.
    const actionHeight = staleHeight ?? (newest ? Number(newest.height) : null);
    let fetched: FetchedContractState | null = null;
    if (actionHeight == null && height != null) {
        const latest = await fetchState(address, null);
        // An unknown contract has no older state either, so the second ask is skipped.
        if (!latest) return null;
        if (latest.height != null && latest.height <= height) fetched = latest;
    }
    fetched ??= await fetchState(address, actionHeight ?? height);
    // The contract exists, so no answer at the newest action's block means the indexer is behind.
    if (!fetched) {
        if (staleHeight !== null) throw new IndexerBehind(address, staleHeight);
        return null;
    }
    if (staleHeight !== null && fetched.blockHash) {
        const block: Pick<Block, 'hash'> | null | undefined = await db.run(SELECT.one.from(Blocks).columns('hash').where({ height: staleHeight }));
        if (block?.hash && bareHex(block.hash) !== bareHex(fetched.blockHash)) throw new IndexerBehind(address, staleHeight);
    }
    const digest = digestOfBase64(fetched.state);
    const zswapDigest = digestOfBase64(fetched.zswapState);
    const expected = newest?.stateHash ?? null;
    if (newest?.actionType === 'DEPLOY' && fetched.state && fetched.height === Number(newest.height) && expected === digest.hash
        && (newest.zswapStateHash ?? null) === zswapDigest.hash) {
        await keepDeployState(db, newest.ID, fetched.state, fetched.zswapState);
    }
    const coverage = await coverageOf(db);
    // An action past the database's cursor is newer than any stored row.
    const newerThanStored = fetched.height != null && coverage.coveredHeight != null && fetched.height > coverage.coveredHeight;
    const ledgerParameters = (newerThanStored ? fetched.ledgerParameters : null)
        ?? await storedParameters(db, height)
        ?? await askedParameters(fetchParameters, height)
        ?? fetched.ledgerParameters;
    return {
        contractAddress: address,
        height: fetched.height ?? actionHeight,
        state: fetched.state,
        zswapState: fetched.zswapState,
        stateHash: digest.hash,
        zswapStateHash: zswapDigest.hash,
        source: 'indexer',
        verified: expected ? expected === digest.hash : null,
        blockHash: fetched.blockHash,
        ledgerParameters,
        // An indexer answer is as fresh as the indexer, not as the database.
        coveredHeight: null,
        chainHeight: coverage.chainHeight
    };
}

export interface CompactionReport {
    contracts: number;
    currentStatesWritten: number;
    actionsHashed: number;
    statesCleared: number;
}

// Converts full states stored per action to the compact layout. Safe to run more than once.
// Run it while the server, or at least its indexer pass, is stopped.
// Disk space is freed only after `VACUUM FULL` on PostgreSQL or `VACUUM` on SQLite.
export async function compactStoredContractState(
    db: DbService,
    opts: { policy: ContractStatePolicy; batchSize?: number; dryRun?: boolean; log?: (msg: string) => void }
): Promise<CompactionReport> {
    const batchSize = Math.max(1, opts.batchSize ?? 100);
    const log = opts.log ?? (() => undefined);
    const report: CompactionReport = { contracts: 0, currentStatesWritten: 0, actionsHashed: 0, statesCleared: 0 };

    const addresses: Pick<ContractAction, 'contractAddress'>[] = await db.run(
        SELECT.distinct.from(ContractActions).columns('contractAddress').where({ state: { '!=': null } })
    ) || [];
    report.contracts = addresses.length;
    log(`${addresses.length} contract(s) with stored per-action state`);

    for (const { contractAddress: address } of addresses) {
        if (!address) continue;
        const newest: (Row<ContractAction, 'ID'> & { height?: number | null }) | null | undefined = await db.run(
            SELECT.one.from(ContractActions)
                .columns('ID', 'state', 'zswapState', 'blockHeight as height')
                .where({ contractAddress: address, state: { '!=': null } })
                .orderBy('blockHeight desc', 'indexInBlock desc', 'actionIndex desc')
        );
        if (!newest || opts.dryRun) {
            if (newest) report.currentStatesWritten++;
            continue;
        }
        const state = await readCapBinary(newest.state);
        const zswapState = await readCapBinary(newest.zswapState);
        const written = await db.tx((tx) => upsertCurrentState(tx, {
            contractAddress: address,
            height: Number(newest.height),
            state: base64Of(state),
            zswapState: base64Of(zswapState),
            stateHash: digestOf(state).hash,
            zswapStateHash: digestOf(zswapState).hash,
            contractActionId: newest.ID
        }));
        if (written) report.currentStatesWritten++;
    }
    log(`${report.currentStatesWritten} current state(s) ${opts.dryRun ? 'to write' : 'written'}`);

    let last: string | undefined;
    for (;;) {
        // A dry run only counts rows, so it does not need to load the states.
        const columns = opts.dryRun ? ['ID', 'contractAddress', 'actionType'] : ['ID', 'contractAddress', 'actionType', 'state', 'zswapState'];
        let query = SELECT.from(ContractActions)
            .columns(...columns)
            .where({ state: { '!=': null } })
            .orderBy('ID')
            .limit(batchSize);
        if (last !== undefined) query = query.and({ ID: { '>': last } });
        const rows: Row<ContractAction, 'ID'>[] = await db.run(query) || [];
        if (rows.length === 0) break;
        last = String(rows[rows.length - 1].ID);

        const updates: Array<{ id: string; values: Partial<ContractAction> }> = [];
        for (const row of rows) {
            if (opts.dryRun) {
                report.actionsHashed++;
                if (!keepsStateHistory(opts.policy, row.contractAddress, row.actionType)) report.statesCleared++;
                continue;
            }
            const state = digestOf(await readCapBinary(row.state));
            const zswap = digestOf(await readCapBinary(row.zswapState));
            const keep = keepsStateHistory(opts.policy, row.contractAddress, row.actionType);
            updates.push({
                id: row.ID,
                values: {
                    stateHash: state.hash,
                    stateSize: state.size,
                    zswapStateHash: zswap.hash,
                    zswapStateSize: zswap.size,
                    ...(keep ? {} : { state: null, zswapState: null })
                }
            });
            report.actionsHashed++;
            if (!keep) report.statesCleared++;
        }
        if (!opts.dryRun) {
            await db.tx(async (tx) => {
                for (const u of updates) await tx.run(UPDATE.entity(ContractActions).set(u.values).where({ ID: u.id }));
            });
        }
        if (report.actionsHashed % (batchSize * 50) < batchSize) log(`${report.actionsHashed} action(s) hashed`);
    }
    log(`${report.actionsHashed} action(s) hashed, ${report.statesCleared} full state(s) ${opts.dryRun ? 'to clear' : 'cleared'}`);
    return report;
}
