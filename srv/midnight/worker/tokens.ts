/**
 * NIGHT and token transfers, balances, fee estimates and dust generation registration.
 */
import { configMs } from '../../utils/config';
import { errorMessage } from '../../utils/errors';

import type * as AddressFormat from '@midnightntwrk/wallet-sdk-address-format';
import { encodeAddressString, loadAddressFormat, loadSdk, log, parseReceiverAddress, requireFacade, type ReceiverParsed, type WalletSdk } from './context';
import type { CombinedTokenTransfer, UnprovenTransactionRecipe } from '@midnightntwrk/wallet-sdk-facade';
import { parseMidnightAddress } from '../../utils/midnight-address';
import { BALANCE_SYNC_TIMEOUT_MS, SYNC_POLL_MS, countAllNightUtxos, countRegisteredNightUtxos, peekFacadeState, waitForGenuineSync, waitForSyncedStateBounded, withSessionLocks } from './facades';
import { type SubmitArgs, captureDustSnapshot, feeOfDiscardedRecipe, provesNotIncluded, revertRecipeBestEffort, submitWithDustGuard } from './submit';
import { openTx, type FinalizedLedgerTx } from './wallet-tx';
import { resolveSponsorEntry } from './sponsor';
import { setTimeout as sleep } from 'node:timers/promises';

/** A build that spends dust needs the strict sync check. A wallet behind the tip spends against roots the node no longer knows. */
const strictSyncMs = (timeoutMs?: number): number => (timeoutMs && timeoutMs > 0 ? timeoutMs : BALANCE_SYNC_TIMEOUT_MS);

/** The SDK outputs of one payment, to a shielded or an unshielded address. The ttl defaults to ten minutes. */
async function transferOutputs(
    sdk: WalletSdk, networkId: string, a: { receiverAddress: string; amount: string; tokenType?: string; ttlIso?: string }
): Promise<{ receiver: ReceiverParsed; outputs: CombinedTokenTransfer[]; ttl: Date }> {
    const receiver = await parseReceiverAddress(a.receiverAddress, networkId);
    const type = a.tokenType || sdk.ledger.nativeToken().raw;
    const amount = BigInt(a.amount);
    const outputs: CombinedTokenTransfer[] = receiver.kind === 'shielded'
        ? [{ type: 'shielded', outputs: [{ type, receiverAddress: receiver.addr, amount }] }]
        : [{ type: 'unshielded', outputs: [{ type, receiverAddress: receiver.addr, amount }] }];
    const ttl = a.ttlIso ? new Date(a.ttlIso) : new Date(Date.now() + 10 * 60 * 1000);
    return { receiver, outputs, ttl };
}

export interface RegisterDustGenerationOutcome {
    /** Null when nothing was registered. */
    txId: string | null;
    txHash: string | null;
    changed: boolean;
    reason: 'already-registered' | 'no-night-utxos' | null;
    registeredCount: number;
    /** All NIGHT UTXOs of the wallet, registered or not, at the time of the call. */
    totalNightUtxos: number;
    /** The receiver that was applied. Null when nothing was registered. */
    dustReceiverAddress: string | null;
    /** The receiver the call asked for, applied or not. */
    requestedReceiver: string;
    registeredUtxosBefore: number;
    /** Registered NIGHT UTXOs after the tx applied locally. Null when not seen in time. */
    registeredUtxosAfter: number | null;
    /** Whether the new count was seen within NIGHTGATE_DUST_REGISTER_SETTLE_MS. */
    settled: boolean;
    /** Whether the registration merged the UTXOs into fewer ones. Null when not seen. */
    consolidated: boolean | null;
    message: string;
}

/** Registers the wallet's NIGHT UTXOs for dust generation. */
async function registerDustGeneration({ sessionId, dustReceiverAddress, syncTimeoutMs, __replyPort }: {
    sessionId: string;
    dustReceiverAddress?: string;
    syncTimeoutMs?: number;
} & SubmitArgs): Promise<RegisterDustGenerationOutcome> {
    const entry = requireFacade(sessionId);

    log('info', `dust-register: waiting for synced state...`);
    await waitForGenuineSync(entry, strictSyncMs(syncTimeoutMs), 'dust-register');
    const synced = await waitForSyncedStateBounded(entry, 'dust-register', syncTimeoutMs);
    log('info', `dust-register: synced.`);

    // `availableCoins` leaves out registered UTXOs, so those are counted from the full coin set.
    const availableCoins = synced?.unshielded?.availableCoins ?? [];
    const unregistered = availableCoins.filter(
        (c) => c?.meta?.registeredForDustGeneration !== true
    );
    const registeredUtxosBefore = countRegisteredNightUtxos(synced);
    // Used as the total when the full coin set is missing.
    const registeredInAvailable = availableCoins.filter((c) => c?.meta?.registeredForDustGeneration === true).length;
    const totalNightUtxos = countAllNightUtxos(synced, availableCoins.length + registeredUtxosBefore - registeredInAvailable);

    const myDustAddr = await entry.facade.dust.getAddress();
    const receiverRaw = dustReceiverAddress || myDustAddr;
    const dustAddrStr = await encodeAddressString(receiverRaw, entry.networkId);

    if (unregistered.length === 0) {
        // The receiver is fixed at registration, and the SDK cannot tell us the current one.
        // So a requested receiver is reported as not applied.
        const reason = registeredUtxosBefore > 0 ? 'already-registered' : 'no-night-utxos';
        const message = reason === 'no-night-utxos'
            ? 'no unshielded NIGHT UTXOs visible to this wallet (the wallet is unfunded); ' +
            'nothing was registered and no receiver was applied'
            : `all ${totalNightUtxos} NIGHT UTXO(s) are already registered to their standing receiver; ` +
            'nothing was registered and the requested receiver was NOT applied. To move generation to a ' +
            'different receiver, deregisterFromDustGeneration first, then register again naming it';
        log(dustReceiverAddress ? 'warn' : 'info', `dust-register: ${message}`);
        return {
            txId: null,
            txHash: null,
            changed: false,
            reason,
            registeredCount: 0,
            totalNightUtxos,
            // Never echo a receiver that was not applied.
            dustReceiverAddress: null,
            requestedReceiver: dustAddrStr,
            registeredUtxosBefore,
            registeredUtxosAfter: registeredUtxosBefore,
            settled: true,
            consolidated: null,
            message
        };
    }

    let receiverParsed: AddressFormat.DustAddress;
    if (typeof receiverRaw === 'string') {
        const af = await loadAddressFormat();
        receiverParsed = (await parseMidnightAddress(af, receiverRaw)).decode(af.DustAddress, entry.networkId);
    } else {
        receiverParsed = receiverRaw;
    }

    const verifyingKey = entry.unshieldedKeystore.getPublicKey();
    const signFn = async (payload: Uint8Array) => entry.unshieldedKeystore.signData(payload);

    await captureDustSnapshot(entry, 'dust-register');
    const recipe = await entry.facade.registerNightUtxosForDustGeneration(
        unregistered,
        verifyingKey,
        signFn,
        receiverParsed
    );
    let finalized: FinalizedLedgerTx;
    try {
        finalized = await openTx(await entry.facade.finalizeRecipe(recipe));
    } catch (e) {
        await revertRecipeBestEffort(entry, recipe, 'dust-register');
        throw e;
    }
    const txId = await submitWithDustGuard(entry, finalized, 'dust-register', { replyPort: __replyPort, note: 'dust-register' });

    log('info', `dust-register: submitted ${unregistered.length} UTXO(s), txId=${String(txId).slice(0, 16)}...`);

    // Registering several UTXOs at once may merge them into one, so watch the resulting count for a while.
    const settleMs = configMs('NIGHTGATE_DUST_REGISTER_SETTLE_MS');
    const settleStartedAt = Date.now();
    let registeredUtxosAfter: number | null = null;
    while (settleMs > 0 && Date.now() - settleStartedAt < settleMs) {
        const state = await peekFacadeState(entry.facade, 10_000);
        const n = state ? countRegisteredNightUtxos(state) : null;
        if (n != null && n > registeredUtxosBefore) { registeredUtxosAfter = n; break; }
        await sleep(SYNC_POLL_MS);
    }
    const settled = registeredUtxosAfter != null;
    const consolidated = settled ? (registeredUtxosAfter! - registeredUtxosBefore) < unregistered.length : null;
    if (settled) {
        log('info', `dust-register: settled, registered NIGHT UTXOs ${registeredUtxosBefore} -> ${registeredUtxosAfter} (${unregistered.length} input(s)${consolidated ? ', CONSOLIDATED' : ''})`);
    } else {
        log('info', `dust-register: not yet applied locally after ${Math.round((Date.now() - settleStartedAt) / 1000)}s; resulting UTXO count unknown`);
    }

    return {
        txId: String(txId),
        txHash: String(finalized.transactionHash()),
        changed: true,
        reason: null,
        registeredCount: unregistered.length,
        totalNightUtxos,
        dustReceiverAddress: dustAddrStr,
        requestedReceiver: dustAddrStr,
        registeredUtxosBefore,
        registeredUtxosAfter,
        settled,
        consolidated,
        message: settled
            ? `${unregistered.length} UTXO(s) registered; the wallet now holds ${registeredUtxosAfter} registered NIGHT UTXO(s)` +
            (consolidated ? ' (inputs were consolidated: register first, fund in separate payments afterwards to keep them split)' : '')
            : `${unregistered.length} UTXO(s) registered; the resulting UTXO count was not observable within ${settleMs}ms`
    };
}

async function deregisterDustGeneration({ sessionId, syncTimeoutMs, sponsorSessionId, __replyPort }: {
    sessionId: string;
    syncTimeoutMs?: number;
    /** Fee sponsor session, for a wallet that has no dust of its own. */
    sponsorSessionId?: string;
} & SubmitArgs) {
    const entry = requireFacade(sessionId);
    const sponsorEntry = resolveSponsorEntry(sponsorSessionId);

    log('info', `dust-deregister: waiting for synced state...`);
    const synced = await waitForSyncedStateBounded(entry, 'dust-deregister', syncTimeoutMs);
    log('info', `dust-deregister: synced.`);

    // `availableCoins` leaves out registered UTXOs, so use `totalCoins`.
    const allCoins = synced?.unshielded?.totalCoins ?? [];
    const registered = allCoins.filter(
        (c) => c?.meta?.registeredForDustGeneration === true
    );

    if (registered.length === 0) {
        log('info', `dust-deregister: no registered NIGHT UTXOs to deregister.`);
        return {
            txId: null,
            txHash: null,
            deregisteredCount: 0,
            totalNightUtxos: allCoins.length
        };
    }

    const payer = sponsorEntry ?? entry;
    if (sponsorEntry) log('info', `dust-deregister: fee sponsored by ${sponsorEntry === entry ? 'self' : String(sponsorSessionId).slice(0, 16)}`);
    await waitForGenuineSync(payer, strictSyncMs(sponsorEntry ? undefined : syncTimeoutMs), sponsorEntry ? 'deregister sponsor' : 'dust-deregister');

    const verifyingKey = entry.unshieldedKeystore.getPublicKey();
    const signFn = async (payload: Uint8Array) => entry.unshieldedKeystore.signData(payload);

    const recipe = await entry.facade.deregisterFromDustGeneration(
        registered,
        verifyingKey,
        signFn
    );

    await captureDustSnapshot(payer, 'dust-deregister');
    let balanced: UnprovenTransactionRecipe | undefined;
    let finalized: FinalizedLedgerTx;
    try {
        balanced = await payer.facade.balanceUnprovenTransaction(
            recipe.transaction,
            { ttl: new Date(Date.now() + 10 * 60000), tokenKindsToBalance: ['dust'] }
        );
        finalized = await openTx(await payer.facade.finalizeRecipe(balanced));
    } catch (e) {
        await revertRecipeBestEffort(entry, recipe, 'dust-deregister');
        if (balanced) await revertRecipeBestEffort(payer, balanced, 'dust-deregister payer');
        throw e;
    }
    let txId: string;
    try {
        txId = await submitWithDustGuard(payer, finalized, 'dust-deregister', { replyPort: __replyPort, note: 'dust-deregister' });
    } catch (e) {
        // The guard frees only the payer's coins. A sponsored caller's NIGHT sits in its own wallet.
        if (payer !== entry && provesNotIncluded(e)) await revertRecipeBestEffort(entry, recipe, 'dust-deregister caller');
        throw e;
    }

    log('info', `dust-deregister: submitted ${registered.length} UTXO(s), txId=${String(txId).slice(0, 16)}...`);

    return {
        txId: String(txId),
        txHash: String(finalized.transactionHash()),
        deregisteredCount: registered.length,
        totalNightUtxos: allCoins.length
    };
}

async function transferToken({ sessionId, receiverAddress, amount, ttlIso, syncTimeoutMs, tokenType, __replyPort }: {
    sessionId: string;
    receiverAddress: string;
    amount: string;          // atoms as a decimal string
    ttlIso?: string;          // defaults to 10 minutes from now
    syncTimeoutMs?: number;
    /** Raw token type (64 hex) to send instead of NIGHT. */
    tokenType?: string;
} & SubmitArgs) {
    const entry = requireFacade(sessionId);
    const sdk = await loadSdk();

    log('info', `transfer: waiting for synced state...`);
    await waitForGenuineSync(entry, strictSyncMs(syncTimeoutMs), 'transfer');
    await waitForSyncedStateBounded(entry, 'transfer', syncTimeoutMs);
    log('info', `transfer: synced.`);

    const { receiver, outputs, ttl } = await transferOutputs(sdk, entry.networkId, { receiverAddress, amount, tokenType, ttlIso });

    log('info', `transfer: ${amount} ${tokenType ? `token ${tokenType.slice(0, 12)}...` : 'NIGHT'} to ${receiver.kind} addr ${receiverAddress.slice(0, 24)}...`);

    await captureDustSnapshot(entry, 'transfer');
    const recipe = await entry.facade.transferTransaction(
        outputs,
        { ttl }
    );
    // Unshielded inputs need a signature.
    const signFn = async (payload: Uint8Array) => entry.unshieldedKeystore.signData(payload);
    let finalized: FinalizedLedgerTx;
    try {
        finalized = await openTx(await entry.facade.finalizeRecipe(await entry.facade.signRecipe(recipe, signFn)));
    } catch (e) {
        // The pending booking is saved with the wallet state, so a failed build must release it.
        await revertRecipeBestEffort(entry, recipe, 'transfer');
        throw e;
    }
    const txId = await submitWithDustGuard(entry, finalized, 'transfer', { replyPort: __replyPort, note: 'transfer' });

    log('info', `transfer: submitted, txId=${String(txId).slice(0, 16)}...`);

    return {
        txId: String(txId),
        txHash: String(finalized.transactionHash()),
        toLedger: receiver.kind,
        amount: amount,
        receiverAddress: receiverAddress
    };
}

/** Waits while the wallet is still catching up with the chain. */
/** A wallet's balances as the worker reports them. Amounts are decimal strings in atoms. */
export interface WalletBalanceSnapshot {
    shieldedNight: string;
    unshieldedNight: string;
    /** All other shielded tokens with a balance. Raw 64-hex type and amount in atoms. */
    shieldedTokens: Array<{ tokenType: string; amount: string }>;
    dustBalance: string;
    registeredNightUtxoCount: number;
    totalNightUtxoCount: number;
    dustUtxoCount: number;
    /** Dust notes free to pay a fee now. */
    dustAvailableCount: number;
    dustPendingCount: number;
    dustPendingValue: string;
    /** How often this process restored the dust wallet from a snapshot taken before a build. */
    dustRestoreCount: number;
}

async function getBalance({ sessionId, syncTimeoutMs }: {
    sessionId: string;
    syncTimeoutMs?: number;
}): Promise<WalletBalanceSnapshot> {
    const entry = requireFacade(sessionId);
    const sdk = await loadSdk();

    const synced = await waitForSyncedStateBounded(entry, 'getBalance', syncTimeoutMs);

    const nightRawType = sdk.ledger.nativeToken().raw;
    const shieldedBalances: Record<string, bigint> = synced?.shielded?.balances ?? {};
    const unshieldedBalances: Record<string, bigint> = synced?.unshielded?.balances ?? {};
    const totalNightCoins = synced?.unshielded?.totalCoins ?? [];

    const shieldedNight = shieldedBalances[nightRawType] ?? 0n;
    const unshieldedNight = unshieldedBalances[nightRawType] ?? 0n;

    const dustBalance: bigint = synced?.dust ? synced.dust.balance(new Date()) : 0n;
    try {
        const p = synced?.dust?.progress;
        log('debug', `SYNC-PROGRESS isSynced=${synced?.isSynced} isConnected=${p?.isConnected} appliedIndex=${p?.appliedIndex} highestIndex=${p?.highestIndex} highestRelevantIndex=${p?.highestRelevantIndex}`);
    } catch (e: unknown) { log('debug', `SYNC-PROGRESS read failed: ${errorMessage(e)}`); }
    const registeredCount = totalNightCoins.filter(
        (c) => c?.meta?.registeredForDustGeneration === true
    ).length;
    const dustUtxos = synced?.dust?.totalCoins ?? [];
    const dustPending = synced?.dust?.pendingCoins ?? [];
    const dustAvailable: readonly unknown[] | undefined = synced?.dust?.availableCoins;
    const dustPendingValue = dustPending.reduce(
        (sum: bigint, c) => sum + (typeof c?.generatedNow === 'bigint' ? c.generatedNow : 0n), 0n
    );

    const shieldedTokens = Object.entries(shieldedBalances)
        .filter(([tokenType, amount]) => tokenType !== nightRawType && amount > 0n)
        .map(([tokenType, amount]) => ({ tokenType, amount: amount.toString() }));

    return {
        shieldedNight: shieldedNight.toString(),
        unshieldedNight: unshieldedNight.toString(),
        shieldedTokens,
        dustBalance: dustBalance.toString(),
        registeredNightUtxoCount: registeredCount,
        totalNightUtxoCount: totalNightCoins.length,
        dustUtxoCount: dustUtxos.length,
        dustAvailableCount: Array.isArray(dustAvailable)
            ? dustAvailable.length
            : Math.max(0, dustUtxos.length - dustPending.length),
        dustPendingCount: dustPending.length,
        dustPendingValue: dustPendingValue.toString(),
        dustRestoreCount: entry.dustRestoresPersisted ?? 0
    };
}

/** Estimates a transfer's fee without sending. The built tx is discarded, so its reserved coins become spendable again. */
async function estimateTransferFee({ sessionId, receiverAddress, amount, ttlIso, syncTimeoutMs, tokenType }: {
    sessionId: string;
    receiverAddress: string;
    amount: string;
    ttlIso?: string;
    syncTimeoutMs?: number;
    tokenType?: string;
}) {
    const entry = requireFacade(sessionId);
    const sdk = await loadSdk();

    await waitForSyncedStateBounded(entry, 'estimateTransferFee', syncTimeoutMs);

    const { receiver, outputs, ttl } = await transferOutputs(sdk, entry.networkId, { receiverAddress, amount, tokenType, ttlIso });

    // Building reserves coins and dust until the recipe is discarded. Under the session lock no submit of this wallet
    // picks coins or saves its dust state in between.
    const fee = await withSessionLocks([sessionId], async () => {
        const recipe = await entry.facade.transferTransaction(outputs, { ttl });
        return feeOfDiscardedRecipe(entry, recipe, 'estimateTransferFee');
    });
    return { fee: fee.toString(), toLedger: receiver.kind };
}

export const tokenHandlers = { registerDustGeneration, deregisterDustGeneration, transferToken, getBalance, estimateTransferFee };
