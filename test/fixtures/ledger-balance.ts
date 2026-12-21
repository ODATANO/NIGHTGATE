// The balance `tx.imbalances(segment)` reports, worked out from the unshielded offers of stand-in transactions.
import type { UnshieldedTokenType } from '@midnightntwrk/ledger-v9';

interface OfferCoins { inputs?: Array<{ type?: string; value?: unknown }>; outputs?: Array<{ type?: string; value?: unknown }> }
type IntentOffers = { guaranteedUnshieldedOffer?: OfferCoins; fallibleUnshieldedOffer?: OfferCoins } | undefined;

export const unshieldedKey = (raw: string): UnshieldedTokenType => ({ tag: 'unshielded', raw });

/** Inputs minus outputs per token type in one segment, as for calls that take nothing in. Segment 0 holds the guaranteed offers. */
export function offerBalance(intents: ReadonlyMap<number, IntentOffers>, segment: number): Map<UnshieldedTokenType, bigint> {
    const sums = new Map<string, bigint>();
    const add = (type: string | undefined, value: unknown, sign: 1n | -1n) => {
        if (typeof type === 'string' && typeof value === 'bigint') sums.set(type, (sums.get(type) ?? 0n) + sign * value);
    };
    for (const [id, intent] of intents) {
        for (const [seg, offer] of [[0, intent?.guaranteedUnshieldedOffer], [id, intent?.fallibleUnshieldedOffer]] as const) {
            if (seg !== segment) continue;
            for (const i of offer?.inputs ?? []) add(i.type, i.value, 1n);
            for (const o of offer?.outputs ?? []) add(o.type, o.value, -1n);
        }
    }
    return new Map([...sums].map(([type, v]) => [unshieldedKey(type), v]));
}
