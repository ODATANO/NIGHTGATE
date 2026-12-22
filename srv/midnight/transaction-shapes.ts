// The transaction shapes a sponsor pays for, read from the transaction alone.
// The sponsor adds its own limits on top. The client checks what it built with the same rules.
import type * as LedgerV9 from '@midnightntwrk/ledger-v9';
import { HEX64_RE, bareHex } from '../utils/hex-patterns';
import { errorMessage } from '../../src/shared/error-message.mjs';
import type { FinalizedLedgerTx, UnboundLedgerTx } from '../../src/shared/wallet-tx.mjs';

/** Throws with the reason a transaction does not have the shape. The reason reads as a verb phrase. */
export type Refuse = (why: string) => never;

type ProvenIntent = LedgerV9.Intent<LedgerV9.SignatureEnabled, LedgerV9.Proof, LedgerV9.Bindingish>;
/** The parts of a proven transaction the sponsor rules read. Bound and unbound transactions both have them. */
export type InspectedTx = Pick<UnboundLedgerTx, 'guaranteedOffer' | 'fallibleOffer' | 'imbalances'> & { readonly intents: ReadonlyMap<number, ProvenIntent> | undefined };

/** A signed, proven transaction, bound or not yet bound. */
export type ProvenCallerTx = { tx: FinalizedLedgerTx; bound: true } | { tx: UnboundLedgerTx; bound: false };

/** Reads a property of a caller-built structure whose shape is checked, not trusted. */
export function field(value: unknown, key: string): unknown {
    return value == null ? undefined : (value as Record<string, unknown>)[key];
}

export function sizeOf(v: unknown): number | null {
    if (Array.isArray(v)) return v.length;
    const size = field(v, 'size');
    if (typeof size === 'number') return size;
    const length = field(v, 'length');
    return typeof length === 'number' ? length : null;
}

/** True when an offer or action list is not empty. */
export function offerNonEmpty(offer: unknown): boolean {
    if (!offer) return false;
    let sawKnownKey = false;
    for (const key of ['inputs', 'outputs', 'transients', 'spends', 'registrations', 'deltas']) {
        const v = field(offer, key);
        if (v === undefined) continue;
        sawKnownKey = true;
        if (v === null) continue;
        const n = sizeOf(v);
        if (n === null || n > 0) return true;
    }
    // Treat an unreadable shape as not empty, so it gets refused.
    return !sawKnownKey;
}

/** A coin value or a balance as a bigint. Null when it is not a whole number. */
export function amountOf(v: unknown): bigint | null {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
    if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
    return null;
}

/** The hex of a verifying key. Ledger 9 names a key as `{ tag, value }`. */
export function verifyingKeyHex(key: LedgerV9.SignatureVerifyingKey | undefined): string {
    return bareHex(key?.value);
}

/** Reads a signed, proven transaction, bound or not yet bound. Otherwise the error of each binding tried, in order. */
export function deserializeProven(ledger: Pick<typeof LedgerV9, 'Transaction'>, bytes: Uint8Array): ProvenCallerTx | { failures: Array<[binding: string, error: string]> } {
    const failures: Array<[string, string]> = [];
    try {
        const tx = ledger.Transaction.deserialize<LedgerV9.SignatureEnabled, LedgerV9.Proof, LedgerV9.Binding>('signature', 'proof', 'binding', bytes);
        if (tx) return { tx, bound: true };
    } catch (e) {
        failures.push(['binding', errorMessage(e)]);
    }
    try {
        const tx = ledger.Transaction.deserialize<LedgerV9.SignatureEnabled, LedgerV9.Proof, LedgerV9.PreBinding>('signature', 'proof', 'pre-binding', bytes);
        if (tx) return { tx, bound: false };
    } catch (e) {
        failures.push(['pre-binding', errorMessage(e)]);
    }
    return { failures };
}

/** The balance the ledger computes for one segment, per token type. */
export function segmentBalance(tx: Pick<InspectedTx, 'imbalances'>, segment: number, refuse: Refuse): ReadonlyMap<LedgerV9.TokenType, bigint> {
    if (typeof tx?.imbalances !== 'function') return refuse('is not inspectable (no imbalances)');
    try { return tx.imbalances(segment); }
    catch (e) { return refuse(`has a balance of segment ${segment} that is not readable (${errorMessage(e).slice(0, 80)})`); }
}

/** The ledger's imbalance of one unshielded token type; undefined when the segment never touched it. */
export function unshieldedImbalance(balance: ReadonlyMap<LedgerV9.TokenType, bigint>, type: string, refuse: Refuse): bigint | undefined {
    for (const [t, value] of balance.entries()) {
        if (t?.tag === 'unshielded' && bareHex(t.raw) === type) {
            return amountOf(value) ?? refuse(`has a ledger balance of ${type.slice(0, 16)}… with a value that is not readable`);
        }
    }
    return undefined;
}

/** The guaranteed offer of a transaction that moves shielded coins between wallets and does nothing else. */
export function plainShieldedOffer(tx: InspectedTx, refuse: Refuse, outputsWhy: string): LedgerV9.ZswapOffer<LedgerV9.Proof> {
    if (tx?.intents !== undefined && tx?.intents !== null && sizeOf(tx.intents) !== 0) refuse('carries an intent (a contract call, unshielded value or dust actions)');
    const fallible = tx?.fallibleOffer;
    if (fallible !== undefined && fallible !== null && sizeOf(fallible) !== 0) refuse('carries a fallible offer');
    const offer = tx?.guaranteedOffer;
    if (!offer || !Array.isArray(offer.inputs) || !Array.isArray(offer.outputs)) return refuse('carries no readable guaranteed offer');
    if (sizeOf(offer.transients ?? []) !== 0) refuse('carries a transient coin');
    if ([...offer.inputs, ...offer.outputs].some((coin) => coin?.contractAddress !== undefined && coin?.contractAddress !== null)) {
        refuse('carries a contract-owned coin');
    }
    if (offer.inputs.length < 1) refuse('spends no coin');
    if (offer.outputs.length < 1 || offer.outputs.length > 2) refuse(`carries ${offer.outputs.length} outputs; ${outputsWhy}`);
    return offer;
}

/** What a swap half gives and wants. The terms come from its two deltas, because coins do not show their type. */
export function swapHalfShape(tx: InspectedTx, refuse: Refuse): { give: [string, bigint]; want: [string, bigint]; inputs: number; outputs: number } {
    const offer = plainShieldedOffer(tx, refuse, 'a half has the coin it wants and at most its change');
    const deltas = offer.deltas;
    const entries = typeof deltas?.entries === 'function' ? Array.from<[unknown, unknown]>(deltas.entries()) : null;
    if (!entries) return refuse('exposes no deltas (terms not readable)');
    const gives: Array<[string, bigint]> = [];
    const wants: Array<[string, bigint]> = [];
    for (const [rawType, delta] of entries) {
        if (typeof delta !== 'bigint' || delta === 0n) return refuse('exposes a delta that is not a non-zero amount');
        const type = bareHex(rawType);
        if (!HEX64_RE.test(type)) return refuse('exposes a delta without a readable token type');
        if (delta > 0n) gives.push([type, delta]);
        else wants.push([type, -delta]);
    }
    if (gives.length !== 1 || wants.length !== 1) refuse(`gives ${gives.length} token type(s) and wants ${wants.length}; a half gives one and wants one`);
    if (gives[0][0] === wants[0][0]) refuse('gives and wants the same token type');
    return { give: gives[0], want: wants[0], inputs: offer.inputs.length, outputs: offer.outputs.length };
}

/** A shielded transfer: one offer and nothing else that nets to zero. Recipient and amount are commitments, so only the shape is read. */
export function shieldedTransferShape(tx: InspectedTx, refuse: Refuse): { inputs: number; outputs: number } {
    const offer = plainShieldedOffer(tx, refuse, "a transfer has the recipient's coin and at most its change");
    // The ledger drops zero entries from the deltas, so a transfer shows none at all.
    if (sizeOf(offer.deltas) !== 0) refuse('does not net to zero (a net change in a type makes it a swap half, not a transfer)');
    if (Array.from(segmentBalance(tx, 0, refuse).values()).some((v) => v !== 0n)) refuse('does not balance');
    return { inputs: offer.inputs.length, outputs: offer.outputs.length };
}

/** What a plain unshielded transfer moves. `to` is the recipient's raw address, `ownerKeys` the verifying keys of its inputs. */
export interface UnshieldedTransferShape { tokenType: string; amount: bigint; to: string; inputs: number; outputs: number; ownerKeys: string[] }

/** One intent with one signed unshielded offer of one spender and nothing else. Every output pays the one recipient or goes back to the spender. */
export function unshieldedTransferShape(
    tx: InspectedTx, addressFromKey: (key: LedgerV9.SignatureVerifyingKey) => string, refuse: Refuse
): UnshieldedTransferShape {
    if (tx?.guaranteedOffer != null || (tx?.fallibleOffer != null && sizeOf(tx.fallibleOffer) !== 0)) refuse('carries a shielded offer next to its intent');
    const intents = tx?.intents;
    if (!intents || typeof intents.entries !== 'function') return refuse('is not inspectable (no intents)');
    const entries = Array.from(intents.entries());
    if (entries.length !== 1) refuse(`carries ${entries.length} intents; a transfer has one`);
    const [segmentId, intent] = entries[0];
    if (sizeOf(intent?.actions ?? []) !== 0) refuse('carries a contract action');
    if (offerNonEmpty(intent?.dustActions)) refuse('carries dust actions');
    const keys = (['guaranteedUnshieldedOffer', 'fallibleUnshieldedOffer'] as const).filter(key => offerNonEmpty(intent?.[key]));
    if (keys.length !== 1) refuse(keys.length === 0 ? 'carries no unshielded offer' : 'carries a guaranteed and a fallible unshielded offer; a transfer has one');
    const offer = intent[keys[0]];
    const inputs = Array.isArray(offer?.inputs) ? offer.inputs : undefined;
    const outputs = Array.isArray(offer?.outputs) ? offer.outputs : undefined;
    if (!inputs || !outputs) return refuse('is not inspectable (no inputs/outputs)');
    if (inputs.length < 1) refuse('spends nothing');
    if (outputs.length < 1 || outputs.length > 2) refuse(`carries ${outputs.length} outputs; a transfer has the recipient's coin and at most its change`);
    if (sizeOf(offer?.signatures) !== inputs.length) refuse(`is not signed: ${sizeOf(offer?.signatures) ?? 0} signature(s) for ${inputs.length} input(s)`);
    const tokenType = bareHex(inputs[0]?.type);
    if (!HEX64_RE.test(tokenType)) refuse('has an input without a readable token type');
    const spenders = new Set<string>();
    const ownerKeys: string[] = [];
    let spent = 0n;
    for (const input of inputs) {
        if (bareHex(input?.type) !== tokenType) refuse('spends more than one token type');
        const owner = verifyingKeyHex(input?.owner);
        if (!HEX64_RE.test(owner)) refuse('has an input without a readable owner key');
        ownerKeys.push(owner);
        spenders.add(bareHex(addressFromKey(input.owner)));
        spent += amountOf(input?.value) ?? refuse('has an input with a value that is not readable');
    }
    // With a second owner, a payment between the two would pass as change and stay out of the amount.
    if (spenders.size !== 1) refuse(`spends coins of ${spenders.size} owners; a transfer has one spender`);
    let to: string | undefined;
    let paid = 0n;
    let created = 0n;
    for (const output of outputs) {
        if (bareHex(output?.type) !== tokenType) refuse('creates a token type it does not spend');
        const owner = bareHex(output?.owner);
        if (!HEX64_RE.test(owner)) refuse('has an output without a readable owner');
        const value = amountOf(output?.value) ?? refuse('has an output with a value that is not readable');
        created += value;
        if (spenders.has(owner)) continue; // change back to the spender
        if (to !== undefined && to !== owner) refuse('pays two addresses; a transfer pays one');
        to = owner;
        paid += value;
    }
    if (to === undefined || paid <= 0n) return refuse('pays nobody but its own spender');
    if (spent !== created) refuse(`does not balance: it spends ${spent} and creates ${created}`);
    const balance = segmentBalance(tx, keys[0] === 'guaranteedUnshieldedOffer' ? 0 : Number(segmentId), refuse);
    if (unshieldedImbalance(balance, tokenType, refuse) !== 0n || Array.from(balance.values()).some(v => v !== 0n)) refuse('does not balance on the ledger');
    return { tokenType, amount: paid, to, inputs: inputs.length, outputs: outputs.length, ownerKeys };
}
