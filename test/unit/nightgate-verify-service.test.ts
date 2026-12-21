/** The public verify service of srv/nightgate-verify-service.ts: its gate with the feature flag and the rate limit per address,
 *  the rate key taken from the marker, and both services running the same handlers of srv/submission/verify-state.ts. */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../srv/submission/contract-registry', () => ({
    resolveContract: vi.fn(async () => ({ artifactPath: '/a', zkConfigPath: '/z' })),
    getContractRegistration: () => ({ slotWidth: 16 }),
    slotWidthOf: () => 16
}));
vi.mock('../../srv/midnight/public-data-provider', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/midnight/public-data-provider')>()),
    indexerTipHeight: vi.fn(async () => 900)
}));
vi.mock('../../srv/utils/nightgate-config', async () => {
    const actual: any = await vi.importActual('../../srv/utils/nightgate-config');
    return {
        ...actual,
        getNightgateConfig: () => ({ network: 'preprod' })
    };
});

import { publicVerifyGate } from '../../srv/nightgate-verify-service';
import { __resetRateLimitersForTests } from '../../srv/utils/rate-classes';
import { registerVerifyStateHandlers } from '../../srv/submission/verify-state';
import { principalRateKey } from '../../srv/utils/rate-limiter';
import { __resetConfigForTests } from '../../srv/utils/config';
import { NightgateError } from '../../srv/utils/errors';
import { WorkerRpcUnansweredError } from '../../srv/midnight/worker-rpc/client';
import { CoercionError } from '../../srv/submission/arg-coercion';
import { PUBLIC_VERIFY_TRANSPORT_USER, AGENT_TOKEN_TRANSPORT_USER } from '../../srv/utils/agent-token-transport';
import { fakeRequest, fakeService } from '../fixtures/fake-request';

/** The public lane runs as a marker user, so its rate limit counts per IP address. */
const makeReq = (data: Record<string, unknown> = {}, ip = '203.0.113.7', user: object = { id: PUBLIC_VERIFY_TRANSPORT_USER }) =>
    fakeRequest(data, { event: 'verifyAttestation', user, ip });

beforeEach(() => {
    vi.stubEnv('NIGHTGATE_PUBLIC_VERIFY', undefined);
    vi.stubEnv('NIGHTGATE_PUBLIC_VERIFY_RATE_LIMIT', undefined);
    __resetConfigForTests();
    __resetRateLimitersForTests();
});
afterEach(() => {
    __resetConfigForTests();
});

describe('publicVerifyGate', () => {
    test('answers 404 PUBLIC_VERIFY_DISABLED while the lane is off', async () => {
        const req = makeReq();
        expect(await publicVerifyGate(req)).toBe(false);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'PUBLIC_VERIFY_DISABLED' }));
    });

    test('passes while enabled and rate-limits per client address with Retry-After', async () => {
        vi.stubEnv('NIGHTGATE_PUBLIC_VERIFY', 'true');
        vi.stubEnv('NIGHTGATE_PUBLIC_VERIFY_RATE_LIMIT', '3');
        __resetConfigForTests();
        for (let i = 0; i < 3; i++) expect(await publicVerifyGate(makeReq({}, '198.51.100.1'))).toBe(true);
        const over = makeReq({}, '198.51.100.1');
        expect(await publicVerifyGate(over)).toBe(false);
        expect(over.reject).toHaveBeenCalledWith(429, expect.stringContaining('Rate limited'));
        expect(over.http.res.set).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/));
        // another address has its own budget
        expect(await publicVerifyGate(makeReq({}, '198.51.100.2'))).toBe(true);
    });
});

describe('principalRateKey: marker principals fall through to the address', () => {
    test.each([PUBLIC_VERIFY_TRANSPORT_USER, AGENT_TOKEN_TRANSPORT_USER, 'anonymous'])('%s keys by address', id => {
        expect(principalRateKey({ user: { id }, http: { req: { ip: '10.1.1.1' } } }, 'scope')).toBe('ip=10.1.1.1:scope');
    });
    test('a real user still keys by id, a grant by its id', () => {
        expect(principalRateKey({ user: { id: 'nightgate' }, http: { req: { ip: '10.1.1.1' } } }, 'scope')).toBe('user=nightgate:scope');
        expect(principalRateKey({ agentGrant: { ID: 'g1' }, user: { id: 'nightgate' } }, 'scope')).toBe('grant=g1:scope');
    });
});

describe('registerVerifyStateHandlers: one implementation behind both services', () => {
    const attestationStateReader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'att' }));
    const contractResolver = vi.fn(async () => ({ artifactPath: '/a', zkConfigPath: '/z' })) as any;
    const args = { contractAddress: 'c'.repeat(64), attesterId: 'b'.repeat(64), payloadHash: 'a'.repeat(64) };

    beforeEach(() => { attestationStateReader.mockClear(); });

    test('a gate that refuses stops every handler before any state read', async () => {
        const readers = { attestationStateReader: vi.fn(), predicateStateReader: vi.fn(), disclosureLevelReader: vi.fn() };
        const srv = fakeService();
        const { handlers } = srv;
        registerVerifyStateHandlers(srv, { ...(readers as any), contractResolver, gate: async (req: any) => { req.reject(404, 'off'); return false; } });
        expect(Object.keys(handlers).sort()).toEqual(['verifyAttestation', 'verifyDisclosure', 'verifyPredicate']);
        for (const name of Object.keys(handlers)) {
            const req = makeReq({ ...args, grantee: 'd'.repeat(64), predicate: 'gte', fieldKey: 'f', threshold: 1 });
            expect(await handlers[name](req)).toBeUndefined();
            expect(req.reject).toHaveBeenCalledWith(404, 'off');
        }
        for (const reader of Object.values(readers)) expect(reader).not.toHaveBeenCalled();
    });

    test('with the gate open the public service returns exactly what the authenticated service returns', async () => {
        vi.stubEnv('NIGHTGATE_INDEXER_HTTP_URL', 'http://indexer.local/api/v1/graphql');
        __resetConfigForTests();
        try {
            const gated = fakeService();
            const plain = fakeService();
            registerVerifyStateHandlers(gated, { attestationStateReader: attestationStateReader as any, contractResolver, gate: async () => true });
            registerVerifyStateHandlers(plain, { attestationStateReader: attestationStateReader as any, contractResolver });
            const a = await gated.handlers.verifyAttestation(makeReq(args));
            const b = await plain.handlers.verifyAttestation(makeReq(args, '10.0.0.1', { id: 'nightgate' }));
            expect(a).toEqual(b);
            expect(a).toEqual({ verified: true, attested: true, contentRootOk: false, schemaOk: false, attesterId: 'att', blockHeight: 900 });
            expect(attestationStateReader).toHaveBeenCalledTimes(2);
        } finally {
            __resetConfigForTests();
        }
    });

    test('a coded failure keeps its status and code, a retryable one adds Retry-After, anything else answers 500', async () => {
        vi.stubEnv('NIGHTGATE_INDEXER_HTTP_URL', 'http://indexer.local/api/v1/graphql');
        __resetConfigForTests();
        try {
            const failing = vi.fn();
            const srv = fakeService();
            const { handlers } = srv;
            registerVerifyStateHandlers(srv, { attestationStateReader: failing as any, contractResolver, gate: async () => true });

            failing.mockRejectedValueOnce(new NightgateError('BAD_GATEWAY', 'indexer could not serve the state of contract aa: fetch failed'));
            const down = makeReq(args);
            await handlers.verifyAttestation(down);
            expect(down.reject).toHaveBeenCalledWith({ status: 502, code: 'BAD_GATEWAY', message: expect.stringContaining('indexer could not serve'), $sanitize: false });
            expect(down.http.res.set).toHaveBeenCalledWith('Retry-After', '10');

            failing.mockRejectedValueOnce(new NightgateError('CONFLICT', 'contract state written by ledger v8: this server reads ledger 9 states only'));
            const old = makeReq(args);
            await handlers.verifyAttestation(old);
            expect(old.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 409, code: 'CONFLICT', message: expect.stringContaining('ledger v8') }));
            expect(old.http.res.set).not.toHaveBeenCalledWith('Retry-After', expect.anything());

            failing.mockRejectedValueOnce(new WorkerRpcUnansweredError("decode worker rpc 'readAttestationState' timed out after 30000ms"));
            const silent = makeReq(args);
            await handlers.verifyAttestation(silent);
            expect(silent.reject).toHaveBeenCalledWith({ status: 503, code: 'UNAVAILABLE', message: expect.stringContaining('timed out'), $sanitize: false });
            expect(silent.http.res.set).toHaveBeenCalledWith('Retry-After', '10');

            failing.mockRejectedValueOnce(new CoercionError(2, 'expected a boolean'));
            const badArg = makeReq(args);
            await handlers.verifyAttestation(badArg);
            expect(badArg.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 400, code: 'ARG_COERCION_FAILED', message: 'args[2]: expected a boolean' }));

            failing.mockRejectedValueOnce(new Error('boom'));
            const other = makeReq(args);
            await handlers.verifyAttestation(other);
            expect(other.reject).toHaveBeenCalledWith(500, 'boom');
        } finally {
            __resetConfigForTests();
        }
    });

    test('a gate of its own replaces the rate class verify', async () => {
        vi.stubEnv('NIGHTGATE_VERIFY_RATE_LIMIT', '1');
        vi.stubEnv('NIGHTGATE_INDEXER_HTTP_URL', 'http://indexer.local/api/v1/graphql');
        __resetConfigForTests();
        try {
            const srv = fakeService();
            const { handlers } = srv;
            registerVerifyStateHandlers(srv, { attestationStateReader: attestationStateReader as any, contractResolver, gate: async () => true });
            for (let i = 0; i < 3; i++) {
                const req = makeReq(args);
                await handlers.verifyAttestation(req);
                expect(req.reject).not.toHaveBeenCalled();
            }
        } finally {
            __resetConfigForTests();
        }
    });

    test.each([
        ['the main service', {}],
        ['the public service', { gate: publicVerifyGate }]
    ])('input validation is shared: a missing record selector is 400 on %s', async (_service, gate) => {
        vi.stubEnv('NIGHTGATE_PUBLIC_VERIFY', 'true');
        __resetConfigForTests();
        const srv = fakeService();
        const { handlers } = srv;
        registerVerifyStateHandlers(srv, { attestationStateReader: attestationStateReader as any, contractResolver, ...gate });
        const req = makeReq({ contractAddress: 'c', attesterId: 'b'.repeat(64) });
        await handlers.verifyAttestation(req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringContaining('payloadHash'));
        expect(attestationStateReader).not.toHaveBeenCalled();
    });
});
