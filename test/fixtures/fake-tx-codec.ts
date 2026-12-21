import { __unprovenTxCodecForTests, type UnprovenTxCodec } from '../../src/shared/batch-segment-order.mjs';

/** A codec for fake handles that carry the transaction itself, so no ledger is loaded. */
export const fakeTxCodec = {
    open: (handle: { tx: unknown }) => handle.tx,
    seal: (tx: unknown) => ({ era: 'v9', tx })
} as unknown as UnprovenTxCodec;

/** Installs the fake codec for the tests of one file. */
export function useFakeTxCodec(): void {
    beforeAll(() => __unprovenTxCodecForTests.set(fakeTxCodec));
    afterAll(() => __unprovenTxCodecForTests.set(undefined));
}
