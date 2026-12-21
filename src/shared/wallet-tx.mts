// The wallet SDK takes and returns transactions as handles, sealed with the protocol version they were built at.
// midnight-js and the submit paths work on the bare ledger transaction. These helpers convert between the two.
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import type { ProtocolVersion, TransactionStage, WalletTransaction } from '@midnightntwrk/wallet-sdk-abstractions';
import type { DustKeysByEpoch } from '@midnightntwrk/wallet-sdk-dust-wallet';
import type { ShieldedKeysByEpoch } from '@midnightntwrk/wallet-sdk-shielded';

export type UnprovenLedgerTx = LedgerV9.Transaction<LedgerV9.SignatureEnabled, LedgerV9.PreProof, LedgerV9.PreBinding>;
export type UnboundLedgerTx = LedgerV9.Transaction<LedgerV9.SignatureEnabled, LedgerV9.Proof, LedgerV9.PreBinding>;
export type FinalizedLedgerTx = LedgerV9.Transaction<LedgerV9.SignatureEnabled, LedgerV9.Proof, LedgerV9.Binding>;

/** The ledger transaction a stage carries. */
export interface LedgerTxByStage {
    Unproven: UnprovenLedgerTx;
    Unbound: UnboundLedgerTx;
    Finalized: FinalizedLedgerTx;
}

const loadAbstractions = () => import('@midnightntwrk/wallet-sdk-abstractions');
const loadLedger = () => import('@midnightntwrk/ledger-v9');
const loadLedger8 = () => import('@midnightntwrk/ledger-v8');

/** The protocol version at which ledger 9 starts on the chain. Without `forks` it is the one of a chain born on ledger 9. */
export async function ledger9Version(forks?: ProtocolVersion.ForkSchedule): Promise<ProtocolVersion.ProtocolVersion> {
    return forks?.v9 ?? (await loadAbstractions()).ProtocolVersion.V9NativeForkVersion;
}

/** Seals a ledger 9 transaction for the wallet. `forks` comes from the wallet's resolved configuration. */
export async function sealTx<S extends TransactionStage>(stage: S, tx: LedgerTxByStage[S], forks?: ProtocolVersion.ForkSchedule): Promise<WalletTransaction<S>> {
    const { WalletTransaction } = await loadAbstractions();
    return WalletTransaction.adopt(stage, tx, await ledger9Version(forks));
}

/** Reads the ledger transaction out of a handle, in the form its stage names. */
export async function openTx<S extends TransactionStage>(handle: WalletTransaction<S>): Promise<LedgerTxByStage[S]> {
    const ledger = await loadLedger();
    const proof = handle.stage === 'Unproven' ? 'pre-proof' : 'proof';
    const binding = handle.stage === 'Finalized' ? 'binding' : 'pre-binding';
    return ledger.Transaction.deserialize('signature', proof, binding, handle.serialize()) as LedgerTxByStage[S];
}

/** The shielded keys of one seed for both ledger generations, as a shielded wallet's `start` takes them. */
export async function shieldedKeysByEpoch(seed: Uint8Array): Promise<ShieldedKeysByEpoch> {
    const [ledger8, ledger] = await Promise.all([loadLedger8(), loadLedger()]);
    return { v8: ledger8.ZswapSecretKeys.fromSeed(seed), v9: ledger.ZswapSecretKeys.fromSeed(seed) };
}

/** The dust keys of one seed for both ledger generations, as a dust wallet's `start` takes them. */
export async function dustKeysByEpoch(seed: Uint8Array): Promise<DustKeysByEpoch> {
    const [ledger8, ledger] = await Promise.all([loadLedger8(), loadLedger()]);
    return { v8: ledger8.DustSecretKey.fromSeed(seed), v9: ledger.DustSecretKey.fromSeed(seed) };
}
