/** The state verification handlers of srv/submission/handlers.ts on a stub service, with the readers injected, so no SDK and no chain
 *  run. nightgate-config is mocked so a test can have a live provider or none, and its own endpoints per network. */

// The config the handlers see, set in beforeEach.
let runtimeConfig: RuntimeConfig;
let nightgateConfig: NightgateConfig;
vi.mock('../../srv/utils/nightgate-config', async () => {
    const actual = await vi.importActual<typeof import('../../srv/utils/nightgate-config')>('../../srv/utils/nightgate-config');
    return {
        ...actual,
        getNightgateConfig: () => nightgateConfig,
        resolveNightgateRuntimeConfig: () => runtimeConfig
    };
});

const tipHeight = vi.hoisted(() => vi.fn<(url: string) => Promise<number>>());
vi.mock('../../srv/midnight/public-data-provider', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/midnight/public-data-provider')>()),
    indexerTipHeight: tipHeight
}));

// startJob is not exercised by these read handlers, but handlers.ts imports it.
vi.mock('../../srv/submission/background-jobs', async () => ({
    startJob: vi.fn(async () => ({ jobId: 'job-test', status: 'pending' })),
    registerBackgroundJobProcessor: vi.fn(),
    registerBackgroundJobReconciliationFinalizer: vi.fn()
}));

import { registerSubmissionHandlers, type SubmissionHandlersOptions } from '../../srv/submission/handlers';
import { DEFAULT_INDEXER_URLS, type NightgateConfig, type resolveNightgateRuntimeConfig } from '../../srv/utils/nightgate-config';
import type { ResolvedContract } from '../../srv/submission/contract-registry';
import type { DbRunner } from '../../srv/utils/db-types';
import { __resetRateLimitersForTests, rateLimitedTotals } from '../../srv/utils/rate-classes';
import { __resetConfigForTests } from '../../srv/utils/config';
import { fakeRequest, fakeService, type FakeService } from '../fixtures/fake-request';
import { dbAnswering } from '../fixtures/fake-db';
import { NightgateError } from '../../srv/utils/errors';

type RuntimeConfig = ReturnType<typeof resolveNightgateRuntimeConfig>;
const WITH_PROVIDER: RuntimeConfig = {
    network: 'preprod',
    nodeUrl: 'ws://node',
    crawlerConfig: {},
    crawlerNodeUrl: 'ws://node',
    submissionEndpoints: {
        indexerHttpUrl: 'http://idx', indexerWsUrl: 'ws://idx', proofServerUrl: 'http://proof'
    }
};
const NO_PROVIDER: RuntimeConfig = {
    network: 'preprod',
    nodeUrl: '',
    crawlerConfig: {},
    crawlerNodeUrl: '',
    submissionEndpoints: { indexerHttpUrl: '', indexerWsUrl: '', proofServerUrl: '' }
};

const RESOLVED: ResolvedContract = { privateStateId: 'd', zkConfigPath: '/tmp/m', artifactPath: '/tmp/m/contract/index.js', artifactDigest: 'e'.repeat(64) };
const VAULT = 'ab'.repeat(32);
const PAYLOAD = 'a'.repeat(64);
const ATTESTER = '1'.repeat(64);
const ROOT = 'd'.repeat(64);

beforeEach(() => {
    runtimeConfig = WITH_PROVIDER;
    nightgateConfig = {};
    tipHeight.mockImplementation(async () => 900);
    __resetRateLimitersForTests();
});

/** The handlers on a stub service. The contract resolves to RESOLVED, and no wallet or submitter is ever built. */
function setup(doubles: { [K in keyof SubmissionHandlersOptions]?: unknown } = {}, db: DbRunner = dbAnswering()): FakeService {
    const srv = fakeService();
    registerSubmissionHandlers(srv, db, {
        resolveContractImpl: vi.fn(async () => RESOLVED),
        walletMaterialFactory: vi.fn(),
        submitterFactory: vi.fn(),
        ...(doubles as SubmissionHandlersOptions)
    });
    return srv;
}

describe('rate class verify', () => {
    const GRANTEE = '2'.repeat(64);
    const record = { contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD };

    const NO_STATE = { attestationStateReader: vi.fn(async () => null), predicateStateReader: vi.fn(async () => null), disclosureLevelReader: vi.fn(async () => null) };
    afterEach(() => { __resetConfigForTests(); });

    test('the three state functions share one count per caller and refuse over it', async () => {
        vi.stubEnv('NIGHTGATE_VERIFY_RATE_LIMIT', '2');
        __resetConfigForTests();
        const srv = setup(NO_STATE);
        const refusedBefore = rateLimitedTotals().get('verify') ?? 0;

        const first = fakeRequest(record);
        await srv.handlers['verifyAttestation'](first);
        const second = fakeRequest({ ...record, grantee: GRANTEE });
        await srv.handlers['verifyDisclosure'](second);
        expect(first.reject).not.toHaveBeenCalled();
        expect(second.reject).not.toHaveBeenCalled();

        const over = fakeRequest({ ...record, predicate: 'gte', fieldKey: 'co2', threshold: '1' });
        expect(await srv.handlers['verifyPredicate'](over)).toBeUndefined();
        expect(over.reject).toHaveBeenCalledWith(429, expect.stringMatching(/verify: 2 per minute/));
        expect(rateLimitedTotals().get('verify')).toBe(refusedBefore + 1);
    });

    test('the default leaves room for a page of checks', async () => {
        const srv = setup(NO_STATE);
        for (let i = 0; i < 100; i++) {
            const req = fakeRequest(record);
            await srv.handlers['verifyAttestation'](req);
            expect(req.reject).not.toHaveBeenCalled();
        }
    });
});

describe('verifyAttestation', () => {
    test('rejects missing contractAddress', async () => {
        const srv = setup();
        const req = fakeRequest({ payloadHash: PAYLOAD });
        await srv.handlers['verifyAttestation'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress/));
    });

    test('rejects a request that names no record (attesterId + payloadHash, or documentId)', async () => {
        const srv = setup();
        for (const data of [{ contractAddress: VAULT }, { contractAddress: VAULT, payloadHash: PAYLOAD }, { contractAddress: VAULT, attesterId: ATTESTER }]) {
            const req = fakeRequest(data);
            await srv.handlers['verifyAttestation'](req);
            expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/attesterId and payloadHash.*or documentId/));
        }
    });

    test('a document id alone selects the record; the reader gets it lowercased', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'abc', payloadHash: PAYLOAD, recordKey: 'rk', documentId: 'f'.repeat(64) }));
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, documentId: 'F'.repeat(64) });
        const r = await srv.handlers['verifyAttestation'](req);
        expect(r).toMatchObject({ verified: true, attesterId: 'abc', payloadHash: PAYLOAD, recordKey: 'rk', documentId: 'f'.repeat(64) });
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'f'.repeat(64), attesterId: undefined, payloadHash: undefined }));
    });

    test('attested, no contentRoot → verified true', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'abc' }));
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD });
        const r = await srv.handlers['verifyAttestation'](req);
        expect(r).toEqual({ verified: true, attested: true, contentRootOk: false, schemaOk: false, attesterId: 'abc', blockHeight: 900 });
    });

    test('not attested → verified false', async () => {
        const reader = vi.fn(async () => ({ attested: false, contentRootOk: false, schemaOk: false, attesterId: null }));
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD });
        const r = await srv.handlers['verifyAttestation'](req);
        expect(r.verified).toBe(false);
        expect(r.attested).toBe(false);
    });

    test('contentRoot supplied and matches → verified true', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: true, schemaOk: false, attesterId: 'abc' }));
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, contentRoot: ROOT });
        const r = await srv.handlers['verifyAttestation'](req);
        expect(r.verified).toBe(true);
    });

    test('contentRoot supplied but mismatch → verified false even though attested', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'abc' }));
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, contentRoot: ROOT });
        const r = await srv.handlers['verifyAttestation'](req);
        expect(r.verified).toBe(false);
        expect(r.attested).toBe(true);
    });

    test('reader returns null (unknown contract) → clean negative', async () => {
        const reader = vi.fn(async () => null);
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD });
        const r = await srv.handlers['verifyAttestation'](req);
        expect(r).toEqual({ verified: false, attested: false, contentRootOk: false, schemaOk: false, bindingRegistered: false, attesterId: null, payloadHash: null, recordKey: null, documentId: null, blockHeight: 900 });
    });

    test('no live provider → clean negative, reader not called', async () => {
        runtimeConfig = NO_PROVIDER;
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: true, schemaOk: false, attesterId: 'x' }));
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD });
        const r = await srv.handlers['verifyAttestation'](req);
        expect(r).toEqual({ verified: false, attested: false, contentRootOk: false, schemaOk: false, bindingRegistered: false, attesterId: null, payloadHash: null, recordKey: null, documentId: null, blockHeight: null });
        expect(reader).not.toHaveBeenCalled();
    });
});

describe('verifyPredicate', () => {
    const FIELD_KEY = 'e'.repeat(64);

    const VALID = {
        contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: FIELD_KEY,
        predicate: 'lessOrEqual', threshold: 1370
    };

    test('rejects missing contractAddress', async () => {
        const srv = setup();
        const req = fakeRequest({ ...VALID, contractAddress: undefined });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress/));
    });

    test('rejects a missing attesterId', async () => {
        const srv = setup();
        const req = fakeRequest({ ...VALID, attesterId: '' });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/attesterId is required/));
    });

    test('rejects missing payloadHash', async () => {
        const srv = setup();
        const req = fakeRequest({ ...VALID, payloadHash: undefined });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/payloadHash/));
    });

    test('rejects unknown predicate string', async () => {
        const srv = setup();
        const req = fakeRequest({ ...VALID, predicate: 'equals' });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/lessOrEqual/));
    });

    test('rejects missing threshold', async () => {
        const srv = setup();
        const req = fakeRequest({ ...VALID, threshold: undefined });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/threshold/));
    });

    test('rejects negative threshold', async () => {
        const srv = setup();
        const req = fakeRequest({ ...VALID, threshold: -1 });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/non-negative/));
    });

    test('numeric claims are field-bound: missing fieldKey is a 400', async () => {
        const srv = setup();
        const req = fakeRequest({ ...VALID, fieldKey: '' });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/fieldKey is required/));
    });

    test('proven on-chain → verified true; coordinates reach the reader', async () => {
        const reader = vi.fn(async () => true);
        const srv = setup({ predicateStateReader: reader });
        const req = fakeRequest({ ...VALID });
        const r = await srv.handlers['verifyPredicate'](req);
        expect(r).toEqual({ verified: true, proven: true, blockHeight: 900 });
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD,
            fieldKey: FIELD_KEY, threshold: 1370n, op: 0
        }));
    });

    test('greaterOrEqual maps to op 1', async () => {
        const reader = vi.fn(async () => true);
        const srv = setup({ predicateStateReader: reader });
        const req = fakeRequest({ ...VALID, predicate: 'greaterOrEqual' });
        await srv.handlers['verifyPredicate'](req);
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({ op: 1 }));
    });

    test('field-bound: fieldKey passed through lowercased', async () => {
        const reader = vi.fn(async () => true);
        const srv = setup({ predicateStateReader: reader });
        const req = fakeRequest({ ...VALID, fieldKey: FIELD_KEY.toUpperCase() });
        const r = await srv.handlers['verifyPredicate'](req);
        expect(r.verified).toBe(true);
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({ fieldKey: FIELD_KEY }));
    });

    test('no true result recorded → verified false, not an error', async () => {
        const reader = vi.fn(async () => false);
        const srv = setup({ predicateStateReader: reader });
        const req = fakeRequest({ ...VALID });
        const r = await srv.handlers['verifyPredicate'](req);
        expect(r).toEqual({ verified: false, proven: false, blockHeight: 900 });
    });

    test('reader returns null (unknown contract) → clean negative', async () => {
        const reader = vi.fn(async () => null);
        const srv = setup({ predicateStateReader: reader });
        const req = fakeRequest({ ...VALID });
        const r = await srv.handlers['verifyPredicate'](req);
        expect(r).toEqual({ verified: false, proven: false, blockHeight: 900 });
    });

    test('no live provider → clean negative, reader not called', async () => {
        runtimeConfig = NO_PROVIDER;
        const reader = vi.fn(async () => true);
        const srv = setup({ predicateStateReader: reader });
        const req = fakeRequest({ ...VALID });
        const r = await srv.handlers['verifyPredicate'](req);
        expect(r).toEqual({ verified: false, proven: false, blockHeight: null });
        expect(reader).not.toHaveBeenCalled();
    });

    describe('bytes claim kinds', () => {
        const EXPECTED = 'c'.repeat(64);
        const SET_ROOT = 'd'.repeat(64);

        test.each([
            [{ predicate: 'bytesEquality', fieldKey: '', expectedDigest: EXPECTED }, /fieldKey is required for predicate 'bytesEquality'/],
            [{ predicate: 'bytesEquality', fieldKey: FIELD_KEY }, /expectedDigest .*required/],
            [{ predicate: 'setMembership', fieldKey: '', setRoot: SET_ROOT }, /fieldKey is required for predicate 'setMembership'/],
            [{ predicate: 'setMembership', fieldKey: FIELD_KEY }, /setRoot .*required/],
        ])('rejects %o', async (patch, msg) => {
            const srv = setup();
            const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, ...patch });
            await srv.handlers['verifyPredicate'](req);
            expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
        });

        test('bytesEquality: no threshold needed; expectedDigest lowercased into the reader', async () => {
            const reader = vi.fn(async () => true);
            const srv = setup({ predicateStateReader: reader });
            const req = fakeRequest({
                contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: FIELD_KEY,
                predicate: 'bytesEquality', expectedDigest: EXPECTED.toUpperCase()
            });
            const r = await srv.handlers['verifyPredicate'](req);
            expect(r).toEqual({ verified: true, proven: true, blockHeight: 900 });
            expect(reader).toHaveBeenCalledWith(expect.objectContaining({
                fieldKey: FIELD_KEY, expectedDigest: EXPECTED,
                setRoot: undefined, threshold: undefined, op: undefined
            }));
        });

        test('setMembership: setRoot passed through, no numeric coordinates', async () => {
            const reader = vi.fn(async () => true);
            const srv = setup({ predicateStateReader: reader });
            const req = fakeRequest({
                contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: FIELD_KEY,
                predicate: 'setMembership', setRoot: SET_ROOT
            });
            const r = await srv.handlers['verifyPredicate'](req);
            expect(r).toEqual({ verified: true, proven: true, blockHeight: 900 });
            expect(reader).toHaveBeenCalledWith(expect.objectContaining({
                fieldKey: FIELD_KEY, setRoot: SET_ROOT,
                expectedDigest: undefined, threshold: undefined, op: undefined
            }));
        });
    });

    describe('cross-root claim kinds', () => {
        const PAYLOAD_B = 'b'.repeat(64);

        test.each([
            [{ predicate: 'documentIntegrity', allowedMask: 5 }, /payloadHashB .*required/],
            [{ predicate: 'documentIntegrity', payloadHashB: PAYLOAD_B }, /allowedMask .*required/],
            [{ predicate: 'documentIntegrity', payloadHashB: PAYLOAD_B, allowedMask: 65536 }, /allowedMask/],
            [{ predicate: 'documentDiff', k: 2 }, /payloadHashB .*required/],
            [{ predicate: 'documentDiff', payloadHashB: PAYLOAD_B }, /k .*required/],
            [{ predicate: 'documentDiff', payloadHashB: PAYLOAD_B, k: 0 }, /k /],
            [{ predicate: 'documentDiff', payloadHashB: PAYLOAD_B, k: 17 }, /k /]
        ])('rejects %o', async (patch, msg) => {
            const srv = setup();
            const req = fakeRequest({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: '', ...patch });
            await srv.handlers['verifyPredicate'](req);
            expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
        });

        test('documentIntegrity: payloadHashB + allowedMask reach the reader, no numeric coordinates', async () => {
            const reader = vi.fn(async () => true);
            const srv = setup({ predicateStateReader: reader });
            const req = fakeRequest({
                contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: '',
                predicate: 'documentIntegrity', payloadHashB: PAYLOAD_B.toUpperCase(), allowedMask: 5
            });
            const r = await srv.handlers['verifyPredicate'](req);
            expect(r).toEqual({ verified: true, proven: true, blockHeight: 900 });
            expect(reader).toHaveBeenCalledWith(expect.objectContaining({
                payloadHash: PAYLOAD, payloadHashB: PAYLOAD_B, allowedMask: 5,
                k: undefined, threshold: undefined, op: undefined, expectedDigest: undefined, setRoot: undefined
            }));
        });

        test('documentDiff: payloadHashB + k reach the reader; mask stays undefined', async () => {
            const reader = vi.fn(async () => true);
            const srv = setup({ predicateStateReader: reader });
            const req = fakeRequest({
                contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: '',
                predicate: 'documentDiff', payloadHashB: PAYLOAD_B, k: 3
            });
            const r = await srv.handlers['verifyPredicate'](req);
            expect(r).toEqual({ verified: true, proven: true, blockHeight: 900 });
            expect(reader).toHaveBeenCalledWith(expect.objectContaining({
                payloadHashB: PAYLOAD_B, k: 3, allowedMask: undefined
            }));
        });
    });
});

describe('reindexDisclosures', () => {
    test('rejects missing contractAddress', async () => {
        const srv = setup();
        const req = fakeRequest({});
        await srv.handlers['reindexDisclosures'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress/));
    });

    test('reconciles and reports active/deactivated counts, lowercased address', async () => {
        const reindexer = vi.fn(async () => ({ indexed: 3, deactivated: 1 }));
        const srv = setup({ disclosureReindexer: reindexer });
        const req = fakeRequest({ contractAddress: '0xMixedCaseVault' });
        const r = await srv.handlers['reindexDisclosures'](req);
        expect(r).toMatchObject({ contractAddress: '0xmixedcasevault', active: 3, deactivated: 1 });
        expect(typeof r.reconciledAt).toBe('string');
        expect(reindexer).toHaveBeenCalledTimes(1);
    });

    test('no live provider → clean zero, reindexer not called', async () => {
        runtimeConfig = NO_PROVIDER;
        const reindexer = vi.fn(async () => ({ indexed: 3, deactivated: 0 }));
        const srv = setup({ disclosureReindexer: reindexer });
        const req = fakeRequest({ contractAddress: '0xzz' });
        const r = await srv.handlers['reindexDisclosures'](req);
        expect(r).toMatchObject({ contractAddress: '0xzz', active: 0, deactivated: 0 });
        expect(reindexer).not.toHaveBeenCalled();
    });
});

describe('verifyDisclosure', () => {
    const GRANTEE = 'b'.repeat(64);
    const VALID = { contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, grantee: GRANTEE };

    test.each(['contractAddress', 'attesterId', 'payloadHash', 'grantee'])('rejects a missing %s', async (name) => {
        const reader = vi.fn();
        const srv = setup({ disclosureLevelReader: reader });
        const req = fakeRequest({ ...VALID, [name]: undefined });
        await srv.handlers['verifyDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringContaining(name));
        expect(reader).not.toHaveBeenCalled();
    });

    test('a grant answers its level; the reader gets the ids lowercased', async () => {
        const reader = vi.fn(async () => 1);
        const srv = setup({ disclosureLevelReader: reader });
        const r = await srv.handlers['verifyDisclosure'](fakeRequest({ ...VALID, payloadHash: 'A'.repeat(64), grantee: 'B'.repeat(64) }));
        expect(r).toEqual({ verified: true, granted: true, level: 1, blockHeight: 900 });
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, grantee: GRANTEE, artifactPath: RESOLVED.artifactPath
        }));
    });

    test('minLevel above the granted level: granted, not verified', async () => {
        const srv = setup({ disclosureLevelReader: vi.fn(async () => 1) });
        expect(await srv.handlers['verifyDisclosure'](fakeRequest({ ...VALID, minLevel: 2 }))).toEqual({ verified: false, granted: true, level: 1, blockHeight: 900 });
        expect(await srv.handlers['verifyDisclosure'](fakeRequest({ ...VALID, minLevel: 1 }))).toEqual({ verified: true, granted: true, level: 1, blockHeight: 900 });
    });

    test('a level 0 grant is a grant', async () => {
        const srv = setup({ disclosureLevelReader: vi.fn(async () => 0) });
        expect(await srv.handlers['verifyDisclosure'](fakeRequest(VALID))).toEqual({ verified: true, granted: true, level: 0, blockHeight: 900 });
    });

    test('no grant answers the clean negative', async () => {
        const srv = setup({ disclosureLevelReader: vi.fn(async () => null) });
        expect(await srv.handlers['verifyDisclosure'](fakeRequest(VALID))).toEqual({ verified: false, granted: false, level: null, blockHeight: 900 });
    });

    test('no live provider → clean negative, reader not called', async () => {
        runtimeConfig = NO_PROVIDER;
        const reader = vi.fn();
        const srv = setup({ disclosureLevelReader: reader });
        expect(await srv.handlers['verifyDisclosure'](fakeRequest(VALID))).toEqual({ verified: false, granted: false, level: null, blockHeight: null });
        expect(reader).not.toHaveBeenCalled();
    });

    test('rejects an unknown network', async () => {
        const srv = setup({ disclosureLevelReader: vi.fn() });
        const req = fakeRequest({ ...VALID, network: 'moon' });
        await srv.handlers['verifyDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/network must be one of/));
    });
});

describe('the state read of verifyAttestation, verifyPredicate and verifyDisclosure', () => {
    const CASES = [
        ['verifyAttestation', 'attestationStateReader', { contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD }],
        ['verifyPredicate', 'predicateStateReader', { contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: 'c'.repeat(64), predicate: 'lessOrEqual', threshold: '5' }],
        ['verifyDisclosure', 'disclosureLevelReader', { contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, grantee: 'b'.repeat(64) }]
    ] as const;

    test.each(CASES)('%s reads at the newest indexer block of the configured indexer', async (fn, readerName, data) => {
        const reader = vi.fn(async () => null);
        const srv = setup({ [readerName]: reader });
        const r = await srv.handlers[fn](fakeRequest(data));
        expect(r).toMatchObject({ verified: false, blockHeight: 900 });
        expect(tipHeight).toHaveBeenCalledWith('http://idx');
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            tipHeight: 900, artifactPath: RESOLVED.artifactPath, artifactDigest: RESOLVED.artifactDigest,
            contractProvidersConfig: { indexerHttpUrl: 'http://idx', indexerWsUrl: 'ws://idx', proofServerUrl: 'http://proof', zkConfigPath: RESOLVED.zkConfigPath }
        }));
    });

    test.each(CASES)('%s answers a read that may succeed later with its code, its reason and Retry-After', async (fn, readerName, data) => {
        const srv = setup({ [readerName]: vi.fn(async () => { throw new NightgateError('UNAVAILABLE', 'decode worker busy'); }) });
        const req = fakeRequest(data);
        await srv.handlers[fn](req);
        expect(req.reject).toHaveBeenCalledWith({ status: 503, code: 'UNAVAILABLE', message: 'decode worker busy', $sanitize: false });
        expect(req.http.res.set).toHaveBeenCalledWith('Retry-After', '10');
    });

    test.each(CASES)('%s answers an indexer without a tip with the error and reads no state', async (fn, readerName, data) => {
        tipHeight.mockImplementation(async () => { throw new Error('indexer refused the query'); });
        const reader = vi.fn();
        const srv = setup({ [readerName]: reader });
        const req = fakeRequest(data);
        await srv.handlers[fn](req);
        expect(req.reject).toHaveBeenCalledWith(500, 'indexer refused the query');
        expect(req.http.res.set).not.toHaveBeenCalled();
        expect(reader).not.toHaveBeenCalled();
    });
});

describe('verifyDocument: the verdict comes from the contract state', () => {
    const DOC_ID = '00000000-0000-4000-8000-000000000001';
    const SHA = 'a'.repeat(64);
    const TX_HASH = '0xanchor';

    test('a document attested in the contract state is verified before the index has its transaction', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'x' }));
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: '2026-07-06T00:00:00Z', contractAddress: VAULT },
            undefined
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: SHA, contractAddress: VAULT });
        const r = await srv.handlers['verifyDocument'](req);
        expect(r).toMatchObject({ verified: true, included: false, stateChecked: true });
        expect(reader).toHaveBeenCalledTimes(1);
    });

    test('a document the contract state does not attest is not verified', async () => {
        const reader = vi.fn(async () => ({ attested: false, contentRootOk: false, schemaOk: false, attesterId: null }));
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: null, contractAddress: VAULT },
            undefined
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: SHA, contractAddress: VAULT });
        const r = await srv.handlers['verifyDocument'](req);
        expect(r).toMatchObject({ verified: false, stateChecked: true });
    });

    test('a state read that fails reaches the caller, never a false negative', async () => {
        const reader = vi.fn(async () => { throw new Error('indexer unreachable'); });
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: null, contractAddress: VAULT },
            undefined
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: SHA, contractAddress: VAULT });
        await srv.handlers['verifyDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(500, 'indexer unreachable');
    });

    test('an indexer that cannot serve the state answers 502 with its reason and Retry-After', async () => {
        const reader = vi.fn(async () => { throw new NightgateError('BAD_GATEWAY', 'indexer could not serve the newest state'); });
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: null, contractAddress: VAULT },
            undefined
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: SHA, contractAddress: VAULT });
        await srv.handlers['verifyDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 502, code: 'BAD_GATEWAY', message: 'indexer could not serve the newest state', $sanitize: false }));
        expect(req.http.res.set).toHaveBeenCalledWith('Retry-After', '10');
    });

    test('a document anchored under another build of the contract is not verified, and its state is not read', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'x' }));
        const resolveContractImpl = vi.fn(async (_name: string, digest?: string) => {
            if (digest) throw new NightgateError('ARTIFACT_GENERATION_MISMATCH', 'another build');
            return RESOLVED;
        });
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: null, contractAddress: VAULT, artifactDigest: 'f'.repeat(64) },
            undefined
        ]);
        const srv = setup({ attestationStateReader: reader, resolveContractImpl }, db);
        const r = await srv.handlers['verifyDocument'](fakeRequest({ anchorId: DOC_ID, payloadHash: SHA, contractAddress: VAULT }));
        expect(r).toMatchObject({ verified: false, stateChecked: false });
        expect(reader).not.toHaveBeenCalled();
        // A read of the state fetches no prover key.
        expect(resolveContractImpl).toHaveBeenCalledWith('attestation-vault', 'f'.repeat(64), { stateRead: true });
    });

    test('a document without a recorded contract is not read from the state, whatever contract the caller names', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'x' }));
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: null },
            undefined
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: SHA, contractAddress: VAULT });
        const r = await srv.handlers['verifyDocument'](req);
        expect(r).toMatchObject({ verified: false, stateChecked: false });
        expect(reader).not.toHaveBeenCalled();
    });

    test('without a live provider the state is not read, also with a contract address', async () => {
        runtimeConfig = NO_PROVIDER;
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'x' }));
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: null, contractAddress: VAULT },
            undefined
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: SHA, contractAddress: VAULT });
        const r = await srv.handlers['verifyDocument'](req);
        expect(r).toMatchObject({ verified: false, stateChecked: false });
        expect(reader).not.toHaveBeenCalled();
    });
});

describe('verifyPredicateAttestation: the verdict comes from the contract state', () => {
    const PA_ID = '00000000-0000-4000-8000-0000000000aa';
    const FIELD_KEY = 'e'.repeat(64);
    const ROW = {
        ID: PA_ID, payloadHash: PAYLOAD, attesterId: ATTESTER, contractAddress: VAULT, fieldKey: FIELD_KEY,
        predicate: 'lessOrEqual', op: 0, threshold: 100, unit: 'kgCO2e/kWh',
        provenTxHash: 'd'.repeat(64), provenAt: '2026-07-06T00:00:00Z'
    };

    test('a claim the contract state holds is verified before the index has its proof transaction', async () => {
        const reader = vi.fn(async () => true);
        const db = dbAnswering([ROW, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const r = await srv.handlers['verifyPredicateAttestation'](req);
        expect(r).toMatchObject({ verified: true, included: false, stateChecked: true });
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: FIELD_KEY, threshold: 100n, op: 0
        }));
    });

    test('a claim the contract state does not hold is not verified', async () => {
        const reader = vi.fn(async () => false);
        const db = dbAnswering([ROW, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const r = await srv.handlers['verifyPredicateAttestation'](req);
        expect(r).toMatchObject({ verified: false, stateChecked: true });
    });

    test('a state read that fails reaches the caller, never a false negative', async () => {
        const reader = vi.fn(async () => { throw new Error('indexer unreachable'); });
        const db = dbAnswering([ROW, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        await srv.handlers['verifyPredicateAttestation'](req);
        expect(req.reject).toHaveBeenCalledWith(500, 'indexer unreachable');
    });

    test('a row without the attester id is not read, and stateChecked says so', async () => {
        const reader = vi.fn(async () => true);
        const db = dbAnswering([{ ...ROW, attesterId: null }, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const r = await srv.handlers['verifyPredicateAttestation'](fakeRequest({ predicateAttestationId: PA_ID }));
        expect(r).toMatchObject({ verified: false, stateChecked: false });
        expect(reader).not.toHaveBeenCalled();
    });

    test('a state that cannot be decoded in time answers 503 with Retry-After', async () => {
        const reader = vi.fn(async () => { throw new NightgateError('UNAVAILABLE', 'decode worker did not answer in time'); });
        const db = dbAnswering([ROW, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        await srv.handlers['verifyPredicateAttestation'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 503, code: 'UNAVAILABLE', $sanitize: false }));
        expect(req.http.res.set).toHaveBeenCalledWith('Retry-After', '10');
    });

    test('without a live provider the state is not read and the claim is not verified', async () => {
        runtimeConfig = NO_PROVIDER;
        const reader = vi.fn(async () => true);
        const db = dbAnswering([ROW, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const r = await srv.handlers['verifyPredicateAttestation'](req);
        expect(r).toMatchObject({ verified: false, stateChecked: false });
        expect(reader).not.toHaveBeenCalled();
    });

    test('bytesEquality row passes expectedDigest, no numeric coordinates', async () => {
        const EXPECTED = 'c'.repeat(64);
        const reader = vi.fn(async () => true);
        const row = {
            ...ROW, predicate: 'bytesEquality', op: null, threshold: null,
            fieldKey: FIELD_KEY, expectedDigest: EXPECTED, setRoot: null
        };
        const db = dbAnswering([row, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const r = await srv.handlers['verifyPredicateAttestation'](req);
        expect(r.verified).toBe(true);
        expect(r.expectedDigest).toBe(EXPECTED);
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            fieldKey: FIELD_KEY, expectedDigest: EXPECTED,
            setRoot: undefined, threshold: undefined, op: undefined
        }));
    });

    test('setMembership row passes setRoot, no numeric coordinates', async () => {
        const SET_ROOT = 'd'.repeat(64);
        const reader = vi.fn(async () => true);
        const row = {
            ...ROW, predicate: 'setMembership', op: null, threshold: null,
            fieldKey: FIELD_KEY, setRoot: SET_ROOT, expectedDigest: null
        };
        const db = dbAnswering([row, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const r = await srv.handlers['verifyPredicateAttestation'](req);
        expect(r.verified).toBe(true);
        expect(r.setRoot).toBe(SET_ROOT);
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            fieldKey: FIELD_KEY, setRoot: SET_ROOT,
            expectedDigest: undefined, threshold: undefined, op: undefined
        }));
    });

    test('documentIntegrity row passes payloadHashB + allowedMask, no numeric coordinates', async () => {
        const PAYLOAD_B = 'b'.repeat(64);
        const reader = vi.fn(async () => true);
        const row = {
            ...ROW, predicate: 'documentIntegrity', op: null, threshold: null,
            fieldKey: null, expectedDigest: null, setRoot: null,
            payloadHashB: PAYLOAD_B, allowedMask: 5
        };
        const db = dbAnswering([row, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const r = await srv.handlers['verifyPredicateAttestation'](req);
        expect(r.verified).toBe(true);
        expect(r.payloadHashB).toBe(PAYLOAD_B);
        expect(r.allowedMask).toBe(5);
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            payloadHashB: PAYLOAD_B, allowedMask: 5,
            k: undefined, threshold: undefined, op: undefined, expectedDigest: undefined, setRoot: undefined
        }));
    });

    test('documentDiff row passes payloadHashB + k', async () => {
        const PAYLOAD_B = 'b'.repeat(64);
        const reader = vi.fn(async () => true);
        const row = {
            ...ROW, predicate: 'documentDiff', op: null, threshold: null, k: 3,
            fieldKey: null, expectedDigest: null, setRoot: null,
            payloadHashB: PAYLOAD_B, allowedMask: null
        };
        const db = dbAnswering([row, undefined]);
        const srv = setup({ predicateStateReader: reader }, db);
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const r = await srv.handlers['verifyPredicateAttestation'](req);
        expect(r.verified).toBe(true);
        expect(r.payloadHashB).toBe(PAYLOAD_B);
        expect([r.k, r.threshold]).toEqual([3, null]);
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            payloadHashB: PAYLOAD_B, k: 3, allowedMask: undefined,
            threshold: undefined, op: undefined
        }));
    });

    // 0 and empty text would read as a claim: "at least 0", "the empty digest".
    test.each([
        ['greaterOrEqual', { op: 1, threshold: '50000', unit: 'EUR' },
            { threshold: '50000', unit: 'EUR', expectedDigest: null, setRoot: null, attesterIdB: null, payloadHashB: null, allowedMask: null, k: null }],
        ['bytesEquality', { op: null, threshold: null, expectedDigest: 'e'.repeat(64) },
            { threshold: null, unit: null, expectedDigest: 'e'.repeat(64), setRoot: null, attesterIdB: null, payloadHashB: null, allowedMask: null, k: null }],
        ['setMembership', { op: null, threshold: null, setRoot: 'f'.repeat(64) },
            { threshold: null, unit: null, expectedDigest: null, setRoot: 'f'.repeat(64), attesterIdB: null, payloadHashB: null, allowedMask: null, k: null }],
        ['documentIntegrity', { op: null, threshold: null, fieldKey: null, payloadHashB: 'b'.repeat(64), attesterIdB: 'c'.repeat(64), allowedMask: '5' },
            { threshold: null, unit: null, expectedDigest: null, setRoot: null, attesterIdB: 'c'.repeat(64), payloadHashB: 'b'.repeat(64), allowedMask: 5, k: null }],
        ['documentDiff', { op: null, threshold: null, k: 3, fieldKey: null, payloadHashB: 'b'.repeat(64), attesterIdB: 'c'.repeat(64) },
            { threshold: null, unit: null, expectedDigest: null, setRoot: null, attesterIdB: 'c'.repeat(64), payloadHashB: 'b'.repeat(64), allowedMask: null, k: 3 }]
    ])('a %s answer carries its own fields and null for the others', async (predicate, columns, expected) => {
        const row = { ...ROW, unit: null, expectedDigest: null, setRoot: null, payloadHashB: null, attesterIdB: null, allowedMask: null, predicate, ...columns };
        const srv = setup({ predicateStateReader: vi.fn(async () => true) }, dbAnswering([row, undefined]));
        const r = await srv.handlers['verifyPredicateAttestation'](fakeRequest({ predicateAttestationId: PA_ID }));
        expect(r).toMatchObject({ predicate, ...expected });
    });

    test('the answer names what verifyPredicate needs to check the claim on chain', async () => {
        const srv = setup({ predicateStateReader: vi.fn(async () => true) }, dbAnswering([ROW, undefined]));
        const r = await srv.handlers['verifyPredicateAttestation'](fakeRequest({ predicateAttestationId: PA_ID }));
        expect(r).toMatchObject({ contractAddress: VAULT, attesterId: ATTESTER, payloadHash: PAYLOAD, fieldKey: FIELD_KEY });
    });

    test('a proof that is not on chain yet has no transaction hash, not an empty one', async () => {
        const srv = setup({ predicateStateReader: vi.fn(async () => false) }, dbAnswering([{ ...ROW, provenTxHash: null, provenAt: null }, undefined]));
        const r = await srv.handlers['verifyPredicateAttestation'](fakeRequest({ predicateAttestationId: PA_ID }));
        expect([r.provenTxHash, r.provenAt]).toEqual([null, null]);
    });
});

describe('verified follows the CURRENT state, the indexed inclusion is reported separately', () => {
    const DOC_ID = '00000000-0000-4000-8000-000000000002';
    const PRED_ID = '00000000-0000-4000-8000-000000000003';
    const SHA = 'b'.repeat(64);
    const TX_HASH = 'd'.repeat(64);
    const indexedSuccess = [
        { ID: 'tx-row', hash: TX_HASH },
        { status: 'SUCCESS', outcomeSource: 'substrate-system-events' }
    ];

    test('verifyDocument: indexed SUCCESS but the attestation was retracted → verified false, included true', async () => {
        const reader = vi.fn(async () => ({ attested: false, contentRootOk: false, schemaOk: false, attesterId: null }));
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: '2026-07-06T00:00:00Z', contractAddress: VAULT },
            ...indexedSuccess
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const r = await srv.handlers['verifyDocument'](fakeRequest({ anchorId: DOC_ID, payloadHash: SHA }));
        expect(r).toMatchObject({ verified: false, included: true, stateChecked: true });
        expect(reader).toHaveBeenCalledTimes(1);
    });

    test('verifyDocument: indexed SUCCESS and the attestation stands → verified true', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'x' }));
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: SHA, attesterId: ATTESTER, anchoredTxHash: TX_HASH, anchoredAt: '2026-07-06T00:00:00Z', contractAddress: VAULT },
            ...indexedSuccess
        ]);
        const srv = setup({ attestationStateReader: reader }, db);
        const r = await srv.handlers['verifyDocument'](fakeRequest({ anchorId: DOC_ID, payloadHash: SHA }));
        expect(r).toMatchObject({ verified: true, included: true, stateChecked: true });
    });

    test('verifyPredicateAttestation: indexed SUCCESS but the claim expired or lost its anchor → verified false, included true', async () => {
        const reader = vi.fn(async () => false);
        const db = dbAnswering([
            { ID: PRED_ID, provenTxHash: TX_HASH, contractAddress: VAULT, attesterId: ATTESTER, payloadHash: SHA, predicate: 'greaterOrEqual', threshold: 5, op: 1, fieldKey: 'c'.repeat(64), contractName: 'attestation-vault' },
            ...indexedSuccess
        ]);
        const srv = setup({ predicateStateReader: reader }, db);
        const r = await srv.handlers['verifyPredicateAttestation'](fakeRequest({ predicateAttestationId: PRED_ID }));
        expect(r).toMatchObject({ verified: false, included: true, stateChecked: true });
        expect(reader).toHaveBeenCalledTimes(1);
    });

    test('verifyPredicateAttestation: indexed SUCCESS and the claim stands → verified true', async () => {
        const reader = vi.fn(async () => true);
        const db = dbAnswering([
            { ID: PRED_ID, provenTxHash: TX_HASH, contractAddress: VAULT, attesterId: ATTESTER, payloadHash: SHA, predicate: 'greaterOrEqual', threshold: 5, op: 1, fieldKey: 'c'.repeat(64), contractName: 'attestation-vault' },
            ...indexedSuccess
        ]);
        const srv = setup({ predicateStateReader: reader }, db);
        const r = await srv.handlers['verifyPredicateAttestation'](fakeRequest({ predicateAttestationId: PRED_ID }));
        expect(r).toMatchObject({ verified: true, included: true, stateChecked: true });
    });
});

// Another network is read through its own indexer, the configured one through the configured endpoints.
function indexerPerNetwork(): void {
    beforeEach(() => { tipHeight.mockImplementation(async (url: string) => (url === 'http://idx' ? 500 : 700)); });
}

describe('verifyAttestation: the network parameter', () => {
    indexerPerNetwork();
    const POSITIVE = { attested: true, contentRootOk: false, schemaOk: false, attesterId: 'abc' };

    test('omitted network → configured endpoints', async () => {
        const reader = vi.fn(async () => POSITIVE);
        const srv = setup({ attestationStateReader: reader });
        await srv.handlers['verifyAttestation'](fakeRequest({ contractAddress: VAULT, attesterId: 'b'.repeat(64), payloadHash: PAYLOAD }));
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractProvidersConfig: expect.objectContaining({
                indexerHttpUrl: 'http://idx',
                indexerWsUrl: 'ws://idx'
            })
        }));
    });

    test('network equal to the configured one → configured endpoints (env/config overrides keep winning)', async () => {
        const reader = vi.fn(async () => POSITIVE);
        const srv = setup({ attestationStateReader: reader });
        await srv.handlers['verifyAttestation'](fakeRequest({ contractAddress: VAULT, attesterId: 'b'.repeat(64), payloadHash: PAYLOAD, network: 'preprod' }));
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractProvidersConfig: expect.objectContaining({
                indexerHttpUrl: 'http://idx',
                indexerWsUrl: 'ws://idx'
            })
        }));
    });

    test('override to another network → that network\'s default public indexer, proof server unchanged', async () => {
        const reader = vi.fn(async () => POSITIVE);
        const srv = setup({ attestationStateReader: reader });
        const r = await srv.handlers['verifyAttestation'](fakeRequest({ contractAddress: VAULT, attesterId: 'b'.repeat(64), payloadHash: PAYLOAD, network: 'preview' }));
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractProvidersConfig: expect.objectContaining({
                indexerHttpUrl: DEFAULT_INDEXER_URLS.preview!.http,
                indexerWsUrl: DEFAULT_INDEXER_URLS.preview!.ws,
                proofServerUrl: 'http://proof',
                zkConfigPath: RESOLVED.zkConfigPath
            }),
            tipHeight: 700
        }));
        // The block height comes from the indexer of the network that was read.
        expect(tipHeight).toHaveBeenLastCalledWith(DEFAULT_INDEXER_URLS.preview!.http);
        expect(r).toMatchObject({ verified: true, blockHeight: 700 });
    });

    test('override honours the cds.requires.nightgate.networks escape hatch', async () => {
        nightgateConfig = {
            networks: { preview: { indexerHttpUrl: 'http://own-preview-idx', indexerWsUrl: 'ws://own-preview-idx' } }
        };
        const reader = vi.fn(async () => POSITIVE);
        const srv = setup({ attestationStateReader: reader });
        await srv.handlers['verifyAttestation'](fakeRequest({ contractAddress: VAULT, attesterId: 'b'.repeat(64), payloadHash: PAYLOAD, network: 'preview' }));
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractProvidersConfig: expect.objectContaining({
                indexerHttpUrl: 'http://own-preview-idx',
                indexerWsUrl: 'ws://own-preview-idx'
            })
        }));
    });

    test('invalid network → 400 listing valid networks, reader never called', async () => {
        const reader = vi.fn();
        const srv = setup({ attestationStateReader: reader });
        const req = fakeRequest({ contractAddress: VAULT, attesterId: 'b'.repeat(64), payloadHash: PAYLOAD, network: 'devnet' });
        await srv.handlers['verifyAttestation'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/network must be one of: .*preview.*preprod/));
        expect(reader).not.toHaveBeenCalled();
    });

    test('no live provider for the CONFIGURED network but a valid override → override endpoints are used', async () => {
        runtimeConfig = NO_PROVIDER;
        const reader = vi.fn(async () => POSITIVE);
        const srv = setup({ attestationStateReader: reader });
        const r = await srv.handlers['verifyAttestation'](fakeRequest({ contractAddress: VAULT, attesterId: 'b'.repeat(64), payloadHash: PAYLOAD, network: 'preview' }));
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractProvidersConfig: expect.objectContaining({
                indexerHttpUrl: DEFAULT_INDEXER_URLS.preview!.http
            })
        }));
        expect(r.verified).toBe(true);
    });

});

describe('verifyPredicate: the network parameter', () => {
    indexerPerNetwork();
    const ARGS = { contractAddress: VAULT, attesterId: 'b'.repeat(64), payloadHash: PAYLOAD, fieldKey: 'e'.repeat(64), predicate: 'greaterOrEqual', threshold: 42 };

    test('override to another network → that network\'s default public indexer', async () => {
        const reader = vi.fn(async () => true);
        const srv = setup({ predicateStateReader: reader });
        const r = await srv.handlers['verifyPredicate'](fakeRequest({ ...ARGS, network: 'preview' }));
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractProvidersConfig: expect.objectContaining({
                indexerHttpUrl: DEFAULT_INDEXER_URLS.preview!.http,
                indexerWsUrl: DEFAULT_INDEXER_URLS.preview!.ws,
                proofServerUrl: 'http://proof'
            })
        }));
        expect(r).toEqual({ verified: true, proven: true, blockHeight: 700 });
    });

    test('omitted network → configured endpoints', async () => {
        const reader = vi.fn(async () => true);
        const srv = setup({ predicateStateReader: reader });
        await srv.handlers['verifyPredicate'](fakeRequest({ ...ARGS }));
        expect(reader).toHaveBeenCalledWith(expect.objectContaining({
            contractProvidersConfig: expect.objectContaining({
                indexerHttpUrl: 'http://idx'
            })
        }));
    });

    test('invalid network → 400, reader never called', async () => {
        const reader = vi.fn();
        const srv = setup({ predicateStateReader: reader });
        const req = fakeRequest({ ...ARGS, network: 'PREVIEW' });
        await srv.handlers['verifyPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/network must be one of/));
        expect(reader).not.toHaveBeenCalled();
    });
});
