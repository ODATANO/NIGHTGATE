// The worker regularly reports whether each sponsor wallet is synced and ready.
// The main thread reads these reports, and pool selection prefers ready sponsors.

import { walletGetSyncProgress, type WalletSyncProgress } from '../midnight/wallet-worker-client';
import { configMs, configNumber } from '../utils/config';

/**
 * How long a report stays valid: two report intervals, or the stale threshold if that is longer.
 */
export function syncReadingMaxAgeMs(): number {
    return Math.max(configMs('NIGHTGATE_PROGRESS_WATCH_MS') * 2, configNumber('NIGHTGATE_SYNC_PROGRESS_STALE_S') * 1000);
}

export type SyncReading = Pick<WalletSyncProgress, 'caughtUp' | 'updatedAt' | 'appliedIndex' | 'streamTip' | 'behindEvents'
    | 'indexerFresh' | 'isConnected' | 'indexerTipAgeMs' | 'indexerError'> | null;

function staleIndexerDetail(p: NonNullable<SyncReading>): string {
    if (p.indexerError) return `indexer unreachable (${p.indexerError})`;
    if (p.indexerTipAgeMs != null) return `indexer's newest block is ${Math.round(p.indexerTipAgeMs / 1000)}s old`;
    return 'indexer not fresh';
}

export function syncGateReading(p: SyncReading, now: number = Date.now()): { caughtUp: boolean; reason: string | null } {
    if (!p) return { caughtUp: false, reason: 'sponsor wallet has not reported its sync state yet' };
    const updatedMs = Date.parse(p.updatedAt);
    if (!Number.isFinite(updatedMs) || now - updatedMs > syncReadingMaxAgeMs()) {
        const age = Number.isFinite(updatedMs) ? `${Math.round((now - updatedMs) / 1000)}s old` : 'undated';
        return { caughtUp: false, reason: `sponsor wallet sync reading is ${age}` };
    }
    if (p.caughtUp) return { caughtUp: true, reason: null };
    const details = [`appliedIndex ${p.appliedIndex}`, `stream tip ${p.streamTip}`];
    if (!p.isConnected) details.push('not connected');
    if (!p.indexerFresh) details.push(staleIndexerDetail(p));
    return { caughtUp: false, reason: `sponsor wallet is not at the sync gate: ${p.behindEvents ?? '?'} events behind (${details.join(', ')})` };
}

// Sponsor session id -> account id. Filled when a sponsor is resolved,
// because only that step decrypts the viewing key.
const sponsorAccounts = new Map<string, string>();

export function noteSponsorAccount(sponsorSessionId: string, accountId: string): void {
    sponsorAccounts.set(sponsorSessionId, accountId);
}

export function forgetSponsorAccounts(sponsorSessionIds: Iterable<string>): void {
    for (const sponsorSessionId of sponsorSessionIds) sponsorAccounts.delete(sponsorSessionId);
}

/** The worker key of a pool sponsor, known once it was resolved. */
export function sponsorAccountOf(sponsorSessionId: string): string | undefined {
    return sponsorAccounts.get(sponsorSessionId);
}

export function sponsorAtSyncGate(sponsorSessionId: string, now: number = Date.now()): boolean {
    const accountId = sponsorAccounts.get(sponsorSessionId);
    return !!accountId && syncGateReading(walletGetSyncProgress(accountId), now).caughtUp;
}

export function __resetSponsorAccountsForTests(): void {
    sponsorAccounts.clear();
}
