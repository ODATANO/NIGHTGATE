/** srv/midnight/decode-worker.ts: the thread entry reports ready, routes each method to its reader and sends its warnings to the main thread. */

const readers = vi.hoisted(() => {
    const reader = (name: string) => vi.fn(async (args: unknown): Promise<unknown> => ({ reader: name, args }));
    return {
        predicate: reader('predicate'), attestation: reader('attestation'), grants: reader('grants'),
        level: reader('level'), holder: reader('holder'),
        payload: vi.fn((bytes: Uint8Array, specVersion?: number | null): unknown => ({ reader: 'payload', first: bytes[0], specVersion }))
    };
});

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeParentPort } = await vi.importActual<typeof import('../fixtures/fake-parent-port')>('../fixtures/fake-parent-port');
    return workerThreadsWithFakeParentPort(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});
vi.mock('../../srv/submission/predicate-state', () => ({ readPredicateStateForContract: readers.predicate }));
vi.mock('../../srv/submission/attestation-state', () => ({ readAttestationStateForContract: readers.attestation }));
vi.mock('../../srv/submission/disclosure-grants', () => ({ readDisclosureGrants: readers.grants, readDisclosureLevelForContract: readers.level }));
vi.mock('../../srv/submission/holder-registry', () => ({ readHolderRegistration: readers.holder }));
vi.mock('../../srv/crawler/ledger-payload', () => ({ decodeLedgerPayload: readers.payload }));

import { handlers } from '../../srv/midnight/decode-worker';
import { configInt } from '../../srv/utils/config';
import { fakeParentPort } from '../fixtures/fake-parent-port';
import { callWorker } from '../fixtures/worker-call';

type Reply = { ok: true; result: unknown } | { ok: false; error: { name: string; message: string } };

/** Sends one call to the worker and waits for its reply. */
const call = (method: string, args: unknown) =>
    callWorker<Reply>((message) => fakeParentPort.emit('message', message), method, args).reply;

describe('decode worker', () => {
    it('reports ready and logs through the port of the main thread', () => {
        expect(fakeParentPort.posted.slice(0, 2)).toEqual([{ kind: 'ready' }, { kind: 'log', level: 'info', message: 'ready' }]);
    });

    it('hands each state read to its reader and replies with the reader\'s answer', async () => {
        const reads: Array<[string, keyof typeof readers]> = [
            ['readPredicateState', 'predicate'], ['readAttestationState', 'attestation'], ['readDisclosureGrants', 'grants'],
            ['readDisclosureLevel', 'level'], ['readHolderRegistration', 'holder']
        ];
        expect(Object.keys(handlers).sort()).toEqual([...reads.map(([method]) => method), 'decodeLedgerPayload'].sort());
        for (const [method, reader] of reads) {
            const args = { contractAddress: 'ab'.repeat(32), method };
            expect(await call(method, args)).toEqual({ ok: true, result: { reader, args } });
            expect(readers[reader]).toHaveBeenCalledWith(args);
        }
    });

    it('decodes a ledger payload from its bytes and the runtime version of its block', async () => {
        expect(await call('decodeLedgerPayload', { bytes: new Uint8Array([7, 1]), specVersion: 2001100 }))
            .toEqual({ ok: true, result: { reader: 'payload', first: 7, specVersion: 2001100 } });
        expect(await call('decodeLedgerPayload', { bytes: new Uint8Array([9]) }))
            .toEqual({ ok: true, result: { reader: 'payload', first: 9, specVersion: undefined } });
    });

    it('replies with the error of a failed read and of an unknown method, and serves the next call', async () => {
        readers.level.mockRejectedValueOnce(new TypeError('the state has no disclosures map'));
        expect(await call('readDisclosureLevel', {})).toMatchObject({ ok: false, error: { name: 'TypeError', message: expect.stringContaining('no disclosures map') } });
        expect(await call('dropTables', {})).toMatchObject({ ok: false, error: { message: expect.stringContaining('Unknown method: dropTables') } });
        expect(await call('readDisclosureLevel', { again: true })).toEqual({ ok: true, result: { reader: 'level', args: { again: true } } });
    });

    it('a message that is no call is logged and answered by nothing', async () => {
        const before = fakeParentPort.posted.length;
        fakeParentPort.emit('message', { kind: 'hello' });
        expect(fakeParentPort.posted.slice(before)).toEqual([{ kind: 'log', level: 'warn', message: expect.stringContaining('unexpected message') }]);
    });

    it('sends a warning about an invalid setting to the main thread', () => {
        vi.stubEnv('NIGHTGATE_PROOF_TIMEOUT_MS', 'soon');
        configInt('NIGHTGATE_PROOF_TIMEOUT_MS');
        expect(fakeParentPort.posted.at(-1)).toEqual({ kind: 'log', level: 'warn', message: expect.stringContaining('NIGHTGATE_PROOF_TIMEOUT_MS') });
    });
});
