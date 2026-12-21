/** srv/midnight/decode-worker-client.ts: lazy start, one channel per call, timeouts, recovery after a crash.
 *  The Worker is a fake, and a real MessageChannel carries the replies. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@sap/cds', async () => {
    const { mockedCdsLog } = await vi.importActual<typeof import('../fixtures/cds-mock')>('../fixtures/cds-mock');
    const cds: Record<string, unknown> = { log: mockedCdsLog() };
    cds.default = cds;
    return cds;
});

vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeWorker } = await vi.importActual<typeof import('../fixtures/fake-worker')>('../fixtures/fake-worker');
    return workerThreadsWithFakeWorker(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});

import {
    readAttestationStateInWorker,
    readDisclosureLevelInWorker,
    decodeLedgerPayloadInWorker,
    getDecodeWorkerStatus,
    stopDecodeWorker,
    __resetDecodeWorkerForTests
} from '../../srv/midnight/decode-worker-client';
import { __resetConfigForTests } from '../../srv/utils/config';
import { isNightgateError } from '../../srv/utils/errors';
import { fakeWorkers } from '../fixtures/fake-worker';

const workers = fakeWorkers.all;

const ATTEST_ARGS = {
    contractAddress: '0xvault', attesterId: 'aa'.repeat(32), payloadHash: 'bb'.repeat(32),
    artifactPath: '/a/artifact.mjs', artifactDigest: 'd1',
    contractProvidersConfig: { indexerHttpUrl: 'http://i', indexerWsUrl: 'ws://i', proofServerUrl: 'http://p', zkConfigPath: '/z' }
};

beforeEach(async () => {
    fakeWorkers.reset();
    await __resetDecodeWorkerForTests();
    vi.stubEnv('NIGHTGATE_DECODE_WORKER_RPC_TIMEOUT_MS', '2000');
    __resetConfigForTests();
});
afterEach(async () => {
    await __resetDecodeWorkerForTests();
    __resetConfigForTests();
});

describe('decode worker client', () => {
    it('starts the worker on the first call, hands it the config, and returns the result', async () => {
        expect(getDecodeWorkerStatus().running).toBe(false);
        fakeWorkers.respond = () => ({ ok: true, result: { attested: true } });
        await expect(readAttestationStateInWorker(ATTEST_ARGS)).resolves.toEqual({ attested: true });
        expect(workers).toHaveLength(1);
        expect(workers[0].entry).toMatch(/decode-worker\.js$/);
        expect(workers[0].opts.workerData).toHaveProperty('config');
        expect(workers[0].sent.at(-1)).toMatchObject({ kind: 'rpc', method: 'readAttestationState', args: ATTEST_ARGS });
        expect(getDecodeWorkerStatus().running).toBe(true);
    });

    it('sends a disclosure read under its own method', async () => {
        fakeWorkers.respond = () => ({ ok: true, result: 2 });
        const args = { ...ATTEST_ARGS, grantee: 'cc'.repeat(32) };
        await expect(readDisclosureLevelInWorker(args)).resolves.toBe(2);
        expect(workers[0].sent.at(-1)).toMatchObject({ kind: 'rpc', method: 'readDisclosureLevel', args });
    });

    it('rebuilds a coded error and keeps the name of a plain one', async () => {
        fakeWorkers.respond = () => ({ ok: false, error: { name: 'DeserializeError', message: 'no marker fits', causes: [] } });
        await expect(decodeLedgerPayloadInWorker(new Uint8Array([1]))).rejects.toMatchObject({ name: 'DeserializeError', message: 'no marker fits' });
        workers[0].respond = () => ({ ok: false, error: { name: 'NightgateError', message: 'gone', causes: [], nightgate: { code: 'NOT_FOUND', status: 404, message: 'gone', name: 'NightgateError' } } });
        const err = await decodeLedgerPayloadInWorker(new Uint8Array([1])).catch(e => e);
        expect(isNightgateError(err)).toBe(true);
        expect(err.code).toBe('NOT_FOUND');
    });

    it('times out a call the worker never answers', async () => {
        vi.stubEnv('NIGHTGATE_DECODE_WORKER_RPC_TIMEOUT_MS', '1000');
        __resetConfigForTests();
        await expect(decodeLedgerPayloadInWorker(new Uint8Array([1]))).rejects.toThrow(/timed out after 1000ms/);
        expect(getDecodeWorkerStatus().inFlightRpcs).toBe(0);
    });

    it('rejects the calls in flight when the worker crashes and starts a new one on the next call', async () => {
        const pending = decodeLedgerPayloadInWorker(new Uint8Array([1]));
        await new Promise(r => setImmediate(r));
        workers[0].emit('exit', 1);
        await expect(pending).rejects.toThrow(/exited with code 1/);
        expect(getDecodeWorkerStatus()).toMatchObject({ running: false, exitCount: 1, lastExitCode: 1 });

        fakeWorkers.respond = () => ({ ok: true, result: { identifiers: [] } });
        await expect(decodeLedgerPayloadInWorker(new Uint8Array([2]))).resolves.toEqual({ identifiers: [] });
        expect(workers).toHaveLength(2);
    });

    it('a planned stop is not a crash', async () => {
        const pending = decodeLedgerPayloadInWorker(new Uint8Array([1]));
        await new Promise(r => setImmediate(r));
        await stopDecodeWorker();
        await expect(pending).rejects.toThrow(/stopped/);
        expect(getDecodeWorkerStatus()).toMatchObject({ running: false, exitCount: 0 });
        expect(workers[0].terminated).toBe(true);
    });
});
