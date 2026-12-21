import type { AnyTx } from '@midnightntwrk/wallet-sdk-abstractions';
import type { BalancingRecipe, ResolvedConfiguration } from '@midnightntwrk/wallet-sdk-facade';
import { sealTx, type FinalizedLedgerTx } from '../../../src/shared/wallet-tx.mjs';
import { loadSdk } from './context';

export { dustKeysByEpoch, openTx, sealTx, shieldedKeysByEpoch } from '../../../src/shared/wallet-tx.mjs';
export type { FinalizedLedgerTx, UnboundLedgerTx, UnprovenLedgerTx } from '../../../src/shared/wallet-tx.mjs';

/** What a revert takes: a recipe, a handle, or a finalized ledger transaction that the facade built. */
export type Revertible = BalancingRecipe | AnyTx | FinalizedLedgerTx;

/** The facade reverts recipes and handles. A bare finalized transaction is sealed first. */
export async function asRevertible(value: Revertible, configuration: Pick<ResolvedConfiguration, 'forks'>): Promise<BalancingRecipe | AnyTx> {
    const { abstractions, facade } = await loadSdk();
    if (facade.BalancingRecipe.isRecipe(value) || abstractions.WalletTransaction.is(value)) return value;
    return sealTx('Finalized', value as FinalizedLedgerTx, configuration.forks);
}
