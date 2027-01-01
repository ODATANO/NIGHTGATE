/** The OData handlers of srv/submission/handlers.ts, registered on a stub service and called with synthetic requests: validation,
 *  rate limits and error mapping without a CAP runtime. The submitter is a fake from the `submitterFactory` seam. */

import { PLATFORM_POOL_SENTINEL } from '../../srv/submission/sponsor-pool';
import { resolveContractPackage } from '@odatano/contract-kit/node';
import type { Mock } from 'vitest';
/** The command as the real startJob stores it: with the artifact digest, which the executor requires. */
const withArtifactDigest = vi.hoisted(() => (command: any) =>
    command && typeof command === 'object' && typeof command.contractName === 'string' && command.artifactDigest === undefined
        ? { ...command, artifactDigest: getArtifactGenerationDigest(command.contractName) }
        : command);
// startJob runs the work at once, so the tests see the arguments the submitter gets.
const mockStartJob = vi.hoisted(() => (vi.fn(async (args: any) => {
    try {
        if (args.command) {
            const command = withArtifactDigest(args.command);
            await processorOf(args.kind, args.commandVersion)(command, jobRow('job-test', {
                kind: args.kind, sessionId: args.sessionId, requestedBy: args.requestedBy,
                commandVersion: args.commandVersion, command: JSON.stringify(command)
            }));
        } else {
            await args.work();
        }
    } catch (e) {
        jobFailures.push(e instanceof Error ? e.message : String(e));
    }
    return { jobId: `job-${args.kind}-test`, status: 'pending' as const };
})));
// The real startJob records a failed job on its row. Here each test must take the failures it expects.
const jobFailures = vi.hoisted((): string[] => []);
const recordLearnedSpy = vi.hoisted(() => vi.fn(async () => []));
const recordMintedSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../srv/submission/learned-token-types', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    recordLearnedTokenTypes: (...args: unknown[]) => (recordLearnedSpy as any)(...args)
}));
vi.mock('../../srv/sessions/agent-grants', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    recordMintedTokenTypes: (...args: unknown[]) => (recordMintedSpy as any)(...args)
}));
const childCommandLog = vi.hoisted(() => [] as Array<{ kind: string; step: string; command: any }>);
vi.mock('../../srv/submission/background-jobs', async (importOriginal) => ({
    // The real error classes: runSubmission narrows on `instanceof`.
    JobAdmissionBusyError: (await importOriginal<typeof import('../../srv/submission/background-jobs')>()).JobAdmissionBusyError,
    IdempotencyConflictError: (await importOriginal<typeof import('../../srv/submission/background-jobs')>()).IdempotencyConflictError,
    IdempotencyKeyInvalidError: (await importOriginal<typeof import('../../srv/submission/background-jobs')>()).IdempotencyKeyInvalidError,
    WorkflowReconciliationRequiredError: (await importOriginal<typeof import('../../srv/submission/background-jobs')>()).WorkflowReconciliationRequiredError,
    startJob: (...args: unknown[]) => (mockStartJob as any)(...args),
    runWithoutAmbientTx: (fn: () => Promise<unknown>) => fn(),
    runChildCommand: async (args: any) => {
        const processor = processorOf(args.kind, args.commandVersion);
        // The command as the handler passed it, so a test sees whether a child carries the digest of its parent.
        childCommandLog.push({ kind: args.kind, step: args.step, command: args.command });
        const command = withArtifactDigest(args.command);
        return processor(command, jobRow(`child-${args.step}`, {
            kind: args.kind, sessionId: args.parent.sessionId, requestedBy: args.parent.requestedBy, commandVersion: args.commandVersion,
            command: JSON.stringify(command), parentJobId: args.parent.ID, workflowStep: args.step
        }));
    },
    ...(await vi.importActual<typeof import('../fixtures/job-registrations')>('../fixtures/job-registrations')).jobRegistrations
}));

import { registerSubmissionHandlers, type SubmissionHandlersOptions } from '../../srv/submission/handlers';
import type { DbRunner } from '../../srv/utils/db-types';
import { __resetRateLimitersForTests } from '../../srv/utils/rate-classes';
import { computeRecordKey } from '../../srv/submission/predicate-state';
import { JobAdmissionBusyError } from '../../srv/submission/background-jobs';
import {
    SubmissionError,
    classifySubmissionError,
    type TransactionSubmitter
} from '../../srv/submission/TransactionSubmitter';
import { ContractNotRegisteredError, registerContract, unregisterContract, getArtifactGenerationDigest } from '../../srv/submission/contract-registry';

// startJob stamps the digest through the registry, so the fixture aliases are registered here.
// Any real file serves as the artifact, since the digest only reads bytes.
beforeAll(() => {
    const fixtureArtifact = path.resolve(__dirname, '../fixtures/fake-vault-artifact.mjs');
    for (const name of ['attestation-vault', 'a', 'x', 'token-factory']) {
        registerContract(name, {
            artifactPath: fixtureArtifact,
            privateStateId: 'test',
            zkConfigPath: path.resolve(__dirname, '../fixtures')
        });
    }
});
afterAll(() => {
    unregisterContract('attestation-vault');
    unregisterContract('a');
    unregisterContract('x');
    unregisterContract('token-factory');
});
import { SessionNotFoundError } from '../../srv/submission/wallet-material-factory';
import { NightgateError, signingKeyMissing } from '../../srv/utils/errors';
import {
    loadCircuitArgTypes,
    __clearArgTypeCacheForTests,
    type CircuitArgType
} from '../../srv/submission/arg-coercion';
import path from 'path';
import { HEX64_RE } from '../../srv/utils/hex-patterns';
import { evidenceFromAttempt, evidenceOf, runFinalizer } from '../fixtures/run-finalizer';
import { jobRow } from '../fixtures/job-rows';
import { finalizerOf, processorOf } from '../fixtures/job-registrations';
import { fakeRequest, fakeService, requestGrant } from '../fixtures/fake-request';
import { dbAnswering } from '../fixtures/fake-db';

const VALID_DEPLOY_ARGS = {
    contractName: 'attestation-vault',
    sessionId: 'session-abc',
    initialPrivateState: { counter: 0 }
};

const VALID_CALL_ARGS = {
    contractAddress: '0xCONTRACT',
    circuit: 'increment',
    contractName: 'attestation-vault',
    sessionId: 'session-abc',
    args: '[]'
};

const RESOLVED_CONTRACT_FIXTURE = {
    compiledContract: {},
    privateStateId: 'demo',
    zkConfigPath: '/tmp/managed',
    artifactPath: '/tmp/managed/contract/index.js',
    artifactDigest: 'a'.repeat(64)
};

// The attester id every test session signs as (the resolver is injected).
const ATTESTER_ID = '9e'.repeat(32);

function makeSuccessfulSubmitter() {
    return {
        deploy: vi.fn(async () => ({
            submissionId: 'sub-1', txHash: '0xdeadbeef',
            contractAddress: '0xCONTRACT', status: 'included' as const
        })),
        call: vi.fn(async () => ({
            submissionId: 'sub-2', txHash: '0xcafe',
            contractAddress: '0xCONTRACT', status: 'included' as const
        })),
        callBatch: vi.fn(async (args: any) => ({
            submissionId: 'sub-3', txHash: '0xbatch',
            contractAddress: '0xCONTRACT', status: 'included' as const,
            circuits: (args?.calls ?? []).map((c: any) => c.circuit)
        }))
    } as unknown as TransactionSubmitter;
}

/** Wallet material for the fake submitter. Nothing here reaches a wallet. */
function walletMaterial(extra: Record<string, unknown> = {}) {
    return {
        accountId: 'acc',
        privateStoragePasswordProvider: () => '0123456789ABCDEFG',
        ensureFacade: async () => {},
        ...extra
    };
}

/** The handlers on a stub service: the contract resolves, the wallet loads, every submit succeeds and no reindex reaches an indexer. */
function setupHandlersWithDb(doubles: { [K in keyof SubmissionHandlersOptions]?: unknown } = {}, db: DbRunner & { run: Mock } = dbAnswering()) {
    const srv = fakeService();
    registerSubmissionHandlers(srv, db, {
        attesterIdResolver: vi.fn(async () => ATTESTER_ID),
        resolveContractImpl: vi.fn(async () => ({ ...RESOLVED_CONTRACT_FIXTURE })),
        walletMaterialFactory: vi.fn(async () => walletMaterial()),
        submitterFactory: vi.fn(() => makeSuccessfulSubmitter()),
        disclosureReindexer: vi.fn(async () => ({ indexed: 0, deactivated: 0, snapshotHeight: null })),
        ...(doubles as SubmissionHandlersOptions)
    });
    return { srv, db };
}

/** Mainnet with the submission switch at its default, whatever the environment of the run sets. */
function onMainnetByDefault(): void {
    vi.stubEnv('NIGHTGATE_NETWORK', 'mainnet');
    vi.stubEnv('NIGHTGATE_ALLOW_MAINNET_SUBMISSION', undefined);
}

/** Nothing resolves and no wallet is built, so a verdict can only come from the rows. */
function setupWithoutContract(db: DbRunner & { run: Mock }, doubles: { [K in keyof SubmissionHandlersOptions]?: unknown } = {}) {
    return setupHandlersWithDb({ resolveContractImpl: vi.fn(), walletMaterialFactory: vi.fn(), submitterFactory: vi.fn(), ...doubles }, db).srv;
}

beforeEach(() => {
    mockStartJob.mockClear();
    jobFailures.length = 0;
    // One prove limiter for every prove action: the sessions of earlier tests must not fill a principal's key table.
    __resetRateLimitersForTests();
});
afterEach(() => {
    expect(jobFailures, 'job work failed').toEqual([]);
});

/** The failures of the job work in this test, which the test thereby expects. */
function takeJobFailures(): string[] {
    return jobFailures.splice(0);
}

describe('deployContract: argument validation', () => {
    function setupAndCallDeploy(data: Record<string, unknown>) {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(data);
        return srv.handlers['deployContract'](req).then(() => req);
    }

    test('rejects missing contractName', async () => {
        const req = await setupAndCallDeploy({ sessionId: 's', initialPrivateState: {} });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractName/));
    });

    test('rejects missing sessionId', async () => {
        const req = await setupAndCallDeploy({ contractName: 'a', initialPrivateState: {} });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/sessionId/));
    });

    test('rejects an initialPrivateState that is not an object', async () => {
        const req = await setupAndCallDeploy({ ...VALID_DEPLOY_ARGS, initialPrivateState: [1] });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/JSON object/));
    });

});

describe('submitContractCall: argument validation', () => {
    function setupAndCallSubmit(data: Record<string, unknown>) {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(data);
        return srv.handlers['submitContractCall'](req).then(() => req);
    }

    test('rejects missing contractAddress', async () => {
        const req = await setupAndCallSubmit({ ...VALID_CALL_ARGS, contractAddress: undefined });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress/));
    });

    test('rejects missing circuit', async () => {
        const req = await setupAndCallSubmit({ ...VALID_CALL_ARGS, circuit: undefined });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/circuit/));
    });

    test('rejects non-array args', async () => {
        const req = await setupAndCallSubmit({ ...VALID_CALL_ARGS, args: '{"notArray":true}' });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/array/));
    });

    test('rejects non-JSON args', async () => {
        const req = await setupAndCallSubmit({ ...VALID_CALL_ARGS, args: 'not-json' });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/JSON/));
    });

    test('rejects an initialPrivateState that is not an object (multi-caller seeding)', async () => {
        const req = await setupAndCallSubmit({ ...VALID_CALL_ARGS, initialPrivateState: [1] });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/initialPrivateState must be a JSON object/));
    });
});

describe('submitContractCallBatch: argument validation', () => {
    const VALID_BATCH_ARGS = {
        contractAddress: '0xCONTRACT',
        calls: JSON.stringify([{ circuit: 'attest', args: [] }, { circuit: 'bindDocument', args: [] }]),
        contractName: 'attestation-vault',
        sessionId: 'session-batch-validation'
    };

    function setupAndCallBatch(data: Record<string, unknown>) {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(data);
        return srv.handlers['submitContractCallBatch'](req).then(() => req);
    }

    test('rejects missing contractAddress', async () => {
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, contractAddress: undefined });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress/));
    });

    test('rejects missing calls', async () => {
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, calls: undefined });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/calls/));
    });

    test('rejects non-array calls', async () => {
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, calls: '{"notArray":true}' });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/non-empty JSON array/));
    });

    test('rejects empty calls array', async () => {
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, calls: '[]' });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/non-empty/));
    });

    test('rejects more than 8 calls', async () => {
        const nine = JSON.stringify(Array.from({ length: 9 }, () => ({ circuit: 'attest', args: [] })));
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, calls: nine });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/at most 8/));
    });

    test('rejects an entry without circuit', async () => {
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, calls: '[{"args":[]}]' });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/calls\[0\]\.circuit/));
    });

    test('rejects an entry with non-array args', async () => {
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, calls: '[{"circuit":"attest","args":{"x":1}}]' });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/calls\[0\]\.args must be an array/));
    });

    test('rejects an initialPrivateState that is not an object', async () => {
        const req = await setupAndCallBatch({ ...VALID_BATCH_ARGS, initialPrivateState: [1] });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/initialPrivateState must be a JSON object/));
    });

    const SIBS4 = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
    test.each([
        [{ merkleProof: 'nope' }, /calls\[0\]\.merkleProof must be an object/],
        [{ merkleProof: { fieldValue: '4.2', siblings: SIBS4, dirs: [true, false, true, false] } }, /merkleProof\.fieldValue must be an integer/],
        [{ merkleProof: { fieldValue: '-1', siblings: SIBS4, dirs: [true, false, true, false] } }, /merkleProof\.fieldValue must be a non-negative integer/],
        [{ merkleProof: { fieldValue: (2n ** 64n).toString(), siblings: SIBS4, dirs: [true, false, true, false] } }, /merkleProof\.fieldValue exceeds Uint<64>/],
        [{ merkleProof: { fieldValue: '1', siblings: SIBS4.slice(0, 2), dirs: [true, false, true, false] } }, /merkleProof\.siblings must be an array of 4 hashes/],
        [{ merkleProof: { fieldValue: '1', siblings: [...SIBS4.slice(0, 3), 'short'], dirs: [true, false, true, false] } }, /merkleProof\.siblings entries must be 64 hex/],
        [{ merkleProof: { fieldValue: '1', siblings: SIBS4, dirs: [true] } }, /merkleProof\.dirs must be an array of 4 booleans/],
        [{ merkleProof: { fieldValue: '1', siblings: SIBS4, dirs: [true, false, 'false', true] } }, /merkleProof\.dirs entries must be booleans/],
        [{ merkleProof: { fieldValue: '1', fieldSalt: 'abc', siblings: SIBS4, dirs: [true, false, true, false] } }, /merkleProof\.fieldSalt must be 64 hex/],
        [{ merkleProof: { fieldDigest: 'abc', siblings: SIBS4, dirs: [true, false, true, false] } }, /merkleProof\.fieldDigest must be 64 hex/],
        [{ merkleProof: { fieldDigest: 'd'.repeat(64), siblings: SIBS4, dirs: [true, false, true, false], setProof: 'nope' } }, /merkleProof\.setProof must be an object/],
        [{ merkleProof: { fieldDigest: 'd'.repeat(64), siblings: SIBS4, dirs: [true, false, true, false], setProof: { siblings: SIBS4, dirs: [true, false, true, false] } } }, /merkleProof\.setProof\.siblings must be an array of 6 hashes/]
    ])('rejects a malformed per-call merkleProof %o', async (patch, msg) => {
        const req = await setupAndCallBatch({
            ...VALID_BATCH_ARGS,
            calls: JSON.stringify([{ circuit: 'proveFieldPredicate', args: [], ...patch }])
        });
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });
});

describe('buildSponsorable', () => {
    const BUILD_ARGS = { ...VALID_CALL_ARGS, sessionId: 'session-build' };
    const builder = () => Object.assign(makeSuccessfulSubmitter(), { buildSponsorable: vi.fn(async () => ({ finalizedTxB64: 'AAEC', serializedBytes: 3 })) });

    test.each([
        ['contractAddress', /contractAddress is required/],
        ['circuit', /circuit is required/],
        ['contractName', /contractName is required/],
        ['sessionId', /sessionId is required/]
    ])('refuses a call without %s', async (field, message) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...BUILD_ARGS, [field]: undefined });
        await srv.handlers['buildSponsorable'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(message));
        expect(mockStartJob).not.toHaveBeenCalled();
    });

    test('refuses args that are no JSON array before any job starts', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...BUILD_ARGS, args: '{"notArray":true}' });
        await srv.handlers['buildSponsorable'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/array/));
        expect(mockStartJob).not.toHaveBeenCalled();
    });

    test('is refused on mainnet while submission is off', async () => {
        onMainnetByDefault();
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(BUILD_ARGS);
        await srv.handlers['buildSponsorable'](req);
        expect(req.reject).toHaveBeenCalledWith(403, expect.stringMatching(/mainnet/i));
        expect(mockStartJob).not.toHaveBeenCalled();
    });

    test('starts a job that builds with the caller\'s wallet, names no sponsor and takes no idempotency key', async () => {
        const submitter = builder();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...BUILD_ARGS, idempotencyKey: 'ignored' });
        const result = await srv.handlers['buildSponsorable'](req);
        expect(req.reject).not.toHaveBeenCalled();
        // The action declares two answer fields. It has no key, so it has no `deduplicated`.
        expect(result).toStrictEqual({ jobId: 'job-buildSponsorable-test', status: 'pending' });
        const started = mockStartJob.mock.calls.at(-1)![0];
        expect(started).toMatchObject({
            kind: 'buildSponsorable', sessionId: 'session-build', requestedBy: 'test-user', commandVersion: 1, encryptCommand: true,
            request: { contractAddress: BUILD_ARGS.contractAddress, circuit: 'increment', contractName: 'attestation-vault', sessionId: 'session-build' },
            command: { op: 'buildSponsorable', contractAddress: BUILD_ARGS.contractAddress, circuit: 'increment', args: [] }
        });
        expect(started).not.toHaveProperty('idempotencyKey');
        expect(submitter.buildSponsorable).toHaveBeenCalledWith(expect.objectContaining({
            contractAddress: BUILD_ARGS.contractAddress, circuit: 'increment', args: [], sessionId: 'session-build'
        }));
        expect(submitter.call).not.toHaveBeenCalled();
    });

    test('a session of another user starts no job', async () => {
        const { srv } = setupHandlersWithDb({ walletMaterialFactory: vi.fn(async () => { throw new SessionNotFoundError('session-build'); }) });
        const req = fakeRequest(BUILD_ARGS);
        await srv.handlers['buildSponsorable'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'SESSION_NOT_FOUND', status: 404 }));
        expect(mockStartJob).not.toHaveBeenCalled();
    });
});

describe('mintFactoryToken', () => {
    const FACTORY = 'd96fcca18b3ca748af0c0934d88a47113bb52e586afe334f3d9f5e66e5aea02c';
    const RECIPIENT = '1b'.repeat(32);
    const ISSUER = '2c'.repeat(32);
    const TOKEN = { issuerKey: ISSUER, domain: '3d'.repeat(32), tokenType: '4e'.repeat(32) };
    const FACTORY_ZK = resolveContractPackage('@odatano/contract-token-factory', path.resolve(__dirname, '..', '..')).zkConfigPath;

    // The executor re-reads the grant when a job runs: this row is what every db read answers.
    const GRANT_ROW = { ID: 'grant-9', userId: 'test-user', sessionId: 'mint-f1', isActive: true, allowedActions: JSON.stringify(['mintFactoryToken']), allowedCircuits: JSON.stringify(['mint']) };
    function setup(doubles: Record<string, unknown> = {}) {
        const tokenFactory = {
            issuerKeyForSession: vi.fn(async () => ISSUER),
            describeToken: vi.fn(async () => ({ ...TOKEN }))
        };
        const db = { run: vi.fn(async () => ({ ...GRANT_ROW })) } as unknown as DbRunner & { run: Mock };
        const { srv } = setupHandlersWithDb({
            // The fixture has no contract-info.json, so the circuit signatures come from the installed package.
            circuitArgTypesLoader: (_: string, circuit: string) => loadCircuitArgTypes(FACTORY_ZK, circuit),
            walletMaterialFactory: vi.fn(async () => walletMaterial({ ensureFacade: vi.fn(async () => undefined) })),
            tokenFactory,
            ...doubles
        }, db);
        return { srv, tokenFactory };
    }
    const valid = { contractAddress: FACTORY, name: 'CREDIT', amount: '1000', receiverCoinPublicKey: RECIPIENT, sessionId: 'mint-f1' };

    beforeEach(() => { recordLearnedSpy.mockClear(); recordMintedSpy.mockClear(); });

    test('validates address, name, amount, recipient and session before any wallet or registry work', async () => {
        const { srv, tokenFactory } = setup();
        const cases: Array<[Record<string, unknown>, RegExp]> = [
            [{ ...valid, contractAddress: undefined }, /contractAddress/],
            [{ ...valid, contractAddress: 'zz' }, /64 hex/],
            [{ ...valid, name: '' }, /name/],
            [{ ...valid, name: 'x'.repeat(33) }, /32 bytes/],
            [{ ...valid, amount: '0' }, /positive/],
            [{ ...valid, amount: '1.5' }, /integer/],
            [{ ...valid, amount: '18446744073709551616' }, /Uint<64>/],
            [{ ...valid, receiverCoinPublicKey: 'abc' }, /receiverCoinPublicKey/],
            [{ ...valid, sessionId: undefined }, /sessionId/]
        ];
        for (const [data, re] of cases) {
            const req = fakeRequest(data);
            await srv.handlers['mintFactoryToken'](req);
            expect(req.reject, JSON.stringify(data)).toHaveBeenCalledWith(400, expect.stringMatching(re));
        }
        expect(tokenFactory.issuerKeyForSession).not.toHaveBeenCalled();
        expect(mockStartJob).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'mintFactoryToken' }));
    });

    test('enqueues mint(name, amount, recipient) on the token-factory lineage with the type known up front', async () => {
        const { srv, tokenFactory } = setup();
        const req = fakeRequest({ ...valid, contractAddress: FACTORY.toUpperCase(), amount: 1000 });
        const out = await srv.handlers['mintFactoryToken'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(out).toEqual({
            jobId: 'job-mintFactoryToken-test', status: 'pending', deduplicated: false,
            name: 'CREDIT', amount: '1000', issuerKey: ISSUER, domain: TOKEN.domain, tokenType: TOKEN.tokenType
        });
        expect(tokenFactory.issuerKeyForSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'mint-f1', expectedUserId: 'test-user' }));
        expect(tokenFactory.describeToken).toHaveBeenCalledWith({ issuerKey: ISSUER, name: 'CREDIT', contractAddress: FACTORY });
        const call = mockStartJob.mock.calls.at(-1)?.[0];
        expect(call).toMatchObject({
            kind: 'mintFactoryToken', sessionId: 'mint-f1', requestedBy: 'test-user', encryptCommand: true,
            request: { contractAddress: FACTORY, name: 'CREDIT', amount: '1000', receiverCoinPublicKey: RECIPIENT, tokenType: TOKEN.tokenType },
            command: {
                op: 'call', circuit: 'mint', contractName: 'token-factory', contractAddress: FACTORY, mintedTokenType: TOKEN.tokenType,
                args: [{ $bytes: Buffer.from('CREDIT').toString('hex').padEnd(64, '0') }, { $uint: '1000' }, { bytes: { $bytes: RECIPIENT } }]
            }
        });
        expect(JSON.stringify(call.request)).not.toMatch(/issuerSecret/);
    });

    test('the pool never issues a token: a pool grant is refused, and no session is taken from the pool', async () => {
        const { srv, tokenFactory } = setup();
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1');
        // As the grant hook leaves it: the grant's session filled in, the pool placeholder as the sponsor.
        const poolGrant = fakeRequest({ ...valid, sponsorSessionId: PLATFORM_POOL_SENTINEL });
        poolGrant.agentGrant = requestGrant({ sponsorSessionId: PLATFORM_POOL_SENTINEL });
        await srv.handlers['mintFactoryToken'](poolGrant);
        expect(poolGrant.reject).toHaveBeenCalledWith(403, expect.stringMatching(/the pool pays fees and never issues a token\. Build the mint with @odatano\/nightgate-tx/));

        // Without a session there is none to sign with. The pool is not asked.
        const sessionless = fakeRequest({ ...valid, sessionId: undefined });
        sessionless.agentGrant = requestGrant();
        await srv.handlers['mintFactoryToken'](sessionless);
        expect(sessionless.reject).toHaveBeenCalledWith(400, 'sessionId is required');
        expect(tokenFactory.issuerKeyForSession).not.toHaveBeenCalled();
    });

    test('a fee sponsor wallet is never the wallet an action acts as, for its owner too and for a job that is already queued', async () => {
        const walletMaterialFactory = vi.fn(async () => walletMaterial({ ensureFacade: vi.fn(async () => undefined) }));
        const { srv, tokenFactory } = setup({ walletMaterialFactory });
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'pool-1,pool-2');
        const asSponsor = fakeRequest({ ...valid, sessionId: 'pool-2' });
        await srv.handlers['mintFactoryToken'](asSponsor);
        expect(asSponsor.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 403, message: expect.stringMatching(/is a fee sponsor: it pays fees and does nothing else/) }));
        expect(walletMaterialFactory).not.toHaveBeenCalled();
        expect(tokenFactory.issuerKeyForSession).not.toHaveBeenCalled();

        // A job that was queued while the wallet was no sponsor yet is refused when it runs.
        const queued = processorOf('mintFactoryToken');
        const command = {
            op: 'call', contractAddress: FACTORY, circuit: 'mint', contractName: 'token-factory',
            args: [{ $bytes: '00'.repeat(32) }, { $uint: '1' }, { bytes: { $bytes: RECIPIENT } }],
            mintedTokenType: TOKEN.tokenType, artifactDigest: getArtifactGenerationDigest('token-factory')
        };
        await expect(queued(command, jobRow('job-s', { kind: 'mintFactoryToken', sessionId: 'pool-1', requestedBy: 'test-user', command: JSON.stringify(command) })))
            .rejects.toThrow(/is a fee sponsor: it pays fees and does nothing else/);
        expect(walletMaterialFactory).not.toHaveBeenCalled();
    });

    test('a grant on a wallet of its own mints as that wallet, whoever pays the fee', async () => {
        const { srv, tokenFactory } = setup();
        const own = fakeRequest({ ...valid });
        own.agentGrant = requestGrant();
        await srv.handlers['mintFactoryToken'](own);
        expect(own.reject).not.toHaveBeenCalled();
        expect(tokenFactory.issuerKeyForSession).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'mint-f1', expectedUserId: 'test-user' }));
    });

    test('a grant with a contract list is checked against the instance default when the call names no factory', async () => {
        const { srv, tokenFactory } = setup();
        vi.stubEnv('NIGHTGATE_TOKEN_FACTORY_CONTRACT', FACTORY);
        const other = '5f'.repeat(32);
        for (const action of ['mintFactoryToken', 'burnFactoryToken']) {
            const outside = fakeRequest({ ...valid, contractAddress: undefined });
            outside.agentGrant = requestGrant({ allowedContracts: [other] });
            await srv.handlers[action](outside);
            expect(outside.reject, action).toHaveBeenCalledWith(403, `contract '${FACTORY.slice(0, 16)}' is not in this agent grant's allowedContracts`);
        }
        expect(tokenFactory.issuerKeyForSession).not.toHaveBeenCalled();
        expect(mockStartJob).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'mintFactoryToken' }));

        const listed = fakeRequest({ ...valid, contractAddress: undefined });
        listed.agentGrant = requestGrant({ allowedContracts: [other, FACTORY.toUpperCase()] });
        await srv.handlers['mintFactoryToken'](listed);
        expect(listed.reject).not.toHaveBeenCalled();
    });

    test('the executor records the landed type as learned and on the grant, and returns it with the call result', async () => {
        const submitter = makeSuccessfulSubmitter();
        setup({ submitterFactory: vi.fn(() => submitter) });
        const processor = processorOf('mintFactoryToken');
        const command = {
            op: 'call', contractAddress: FACTORY, circuit: 'mint', contractName: 'token-factory',
            args: [{ $bytes: '00'.repeat(32) }, { $uint: '1' }, { bytes: { $bytes: RECIPIENT } }],
            mintedTokenType: TOKEN.tokenType, artifactDigest: getArtifactGenerationDigest('token-factory')
        };
        const result: any = await processor(command, jobRow('job-x', { kind: 'mintFactoryToken', sessionId: 'mint-f1', requestedBy: 'test-user', grantId: 'grant-9', command: JSON.stringify(command) }));
        expect(result).toMatchObject({ txHash: '0xcafe', tokenType: TOKEN.tokenType });
        const [callArgs] = (submitter.call as any).mock.calls.at(-1);
        expect(callArgs.circuit).toBe('mint');
        expect(callArgs.args[1]).toBe(1n);
        expect(Buffer.from(callArgs.args[2].bytes).toString('hex')).toBe(RECIPIENT);
        expect(recordLearnedSpy).toHaveBeenCalledWith(expect.anything(), [TOKEN.tokenType], expect.objectContaining({ grantId: 'grant-9', txHash: '0xcafe' }));
        expect(recordMintedSpy).toHaveBeenCalledWith(expect.anything(), 'grant-9', [TOKEN.tokenType]);

        // the finalizer does the same bookkeeping when the indexer proves the mint after a lost broadcast
        recordLearnedSpy.mockClear(); recordMintedSpy.mockClear();
        const finalizer = finalizerOf('mintFactoryToken');
        const finalized = await runFinalizer(finalizer, command, jobRow('job-z', { kind: 'mintFactoryToken', sessionId: 'mint-f1', grantId: 'grant-9' }),
            evidenceOf({ txHash: 'ab'.repeat(32), contractAddress: FACTORY, blockHeight: 7 }), dbAnswering());
        expect(finalized).toMatchObject({ txHash: 'ab'.repeat(32), tokenType: TOKEN.tokenType, contractAddress: FACTORY });
        expect(recordLearnedSpy).toHaveBeenCalledWith(expect.anything(), [TOKEN.tokenType], expect.objectContaining({ grantId: 'grant-9', txHash: 'ab'.repeat(32) }));
        expect(recordMintedSpy).toHaveBeenCalledWith(expect.anything(), 'grant-9', [TOKEN.tokenType]);

        // a grant whose circuit list lacks `mint` stops the queued job
        setup();
        GRANT_ROW.allowedCircuits = JSON.stringify(['attest']);
        try {
            await expect(processorOf('mintFactoryToken')(command, jobRow('job-y', { kind: 'mintFactoryToken', sessionId: 'mint-f1', requestedBy: 'test-user', grantId: 'grant-9', command: JSON.stringify(command) })))
                .rejects.toMatchObject({ code: 'AGENT_GRANT_SCOPE' });
        } finally {
            GRANT_ROW.allowedCircuits = JSON.stringify(['mint']);
        }
    });

    const burn = { contractAddress: FACTORY, name: 'CREDIT', amount: '250', sessionId: 'mint-f1' };

    test('burn validates address, name, amount, issuer key and session before any wallet work', async () => {
        const { srv, tokenFactory } = setup();
        const cases: Array<[Record<string, unknown>, RegExp]> = [
            [{ ...burn, contractAddress: 'zz' }, /64 hex/],
            [{ ...burn, name: '' }, /name/],
            [{ ...burn, amount: '0' }, /positive/],
            [{ ...burn, issuerKey: 'abc' }, /issuerKey must be 64 hex/],
            [{ ...burn, sessionId: undefined }, /sessionId is required/]
        ];
        for (const [data, re] of cases) {
            const req = fakeRequest(data);
            await srv.handlers['burnFactoryToken'](req);
            expect(req.reject, JSON.stringify(data)).toHaveBeenCalledWith(400, expect.stringMatching(re));
        }
        expect(tokenFactory.describeToken).not.toHaveBeenCalled();
        expect(mockStartJob).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'burnFactoryToken' }));
    });

    test('burn sends a fresh coin of the token to the contract, under the issuer key the caller names', async () => {
        const { srv, tokenFactory } = setup();
        const req = fakeRequest({ ...burn, issuerKey: ISSUER.toUpperCase() });
        const out = await srv.handlers['burnFactoryToken'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(tokenFactory.issuerKeyForSession).not.toHaveBeenCalled();
        expect(tokenFactory.describeToken).toHaveBeenCalledWith({ issuerKey: ISSUER, name: 'CREDIT', contractAddress: FACTORY });
        expect(out).toMatchObject({ name: 'CREDIT', amount: '250', issuerKey: ISSUER, domain: TOKEN.domain, tokenType: TOKEN.tokenType });
        const call = mockStartJob.mock.calls.at(-1)?.[0];
        expect(call).toMatchObject({
            kind: 'burnFactoryToken', sessionId: 'mint-f1', encryptCommand: true,
            request: { contractAddress: FACTORY, amount: '250', issuerKey: ISSUER, tokenType: TOKEN.tokenType },
            command: { op: 'call', circuit: 'burn', contractName: 'token-factory', contractAddress: FACTORY }
        });
        const [domain, coin] = call.command.args;
        expect(domain).toEqual({ $bytes: TOKEN.domain });
        expect(coin.color).toEqual({ $bytes: TOKEN.tokenType });
        expect(coin.value).toEqual({ $uint: '250' });
        expect(coin.nonce.$bytes).toMatch(HEX64_RE);
        // The nonce is new for every burn and never part of what an idempotency key compares.
        expect(JSON.stringify(call.idempotencyPayload)).not.toContain(coin.nonce.$bytes);
    });

    test('burn without an issuer key burns a token the session itself issued', async () => {
        const { srv, tokenFactory } = setup();
        await srv.handlers['burnFactoryToken'](fakeRequest(burn));
        expect(tokenFactory.issuerKeyForSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'mint-f1', expectedUserId: 'test-user' }));
        expect(mockStartJob.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'burnFactoryToken', request: { issuerKey: ISSUER } });
    });
});

describe('deriveTokenType', () => {
    const ADDRESS = 'c8f426c52a5418f3b0acda284ee04d530a38f68ab3c701116fa42fae0e90cfd6';

    test('deriveTokenType returns the token type without touching a wallet', async () => {
        const walletMaterialFactory = vi.fn();
        const { srv } = setupHandlersWithDb({ walletMaterialFactory });
        const req = fakeRequest({ contractAddress: ADDRESS, domainSeparator: 'example:token' });
        const out = await srv.handlers['deriveTokenType'](req) as any;
        expect(req.reject).not.toHaveBeenCalled();
        expect(out.tokenType).toMatch(HEX64_RE);
        expect(out.contractAddress).toBe(ADDRESS);
        expect(walletMaterialFactory).not.toHaveBeenCalled();
    });

    test('deriveTokenType rejects a missing or unusable input with 400', async () => {
        const { srv } = setupHandlersWithDb();
        const r1 = fakeRequest({});
        await srv.handlers['deriveTokenType'](r1);
        expect(r1.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress/));

        const r2 = fakeRequest({ contractAddress: 'not-an-address', domainSeparator: 'example:token' });
        await srv.handlers['deriveTokenType'](r2);
        expect(r2.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'TOKEN_TYPE_INVALID', status: 400, message: expect.stringMatching(/rawTokenType failed/) }));

        const r4 = fakeRequest({ contractAddress: ADDRESS });
        await srv.handlers['deriveTokenType'](r4);
        expect(r4.reject).toHaveBeenCalledWith(400, 'domainSeparator is required');

        const r3 = fakeRequest({ contractAddress: ADDRESS, domainSeparator: 'x'.repeat(40) });
        await srv.handlers['deriveTokenType'](r3);
        expect(r3.reject).toHaveBeenCalledWith(expect.objectContaining({ code: 'TOKEN_TYPE_INVALID', status: 400, message: expect.stringMatching(/at most 32/) }));
    });

    test('deriveTokenType counts in the read class: the 61st call in a minute gets 429', async () => {
        const { srv } = setupHandlersWithDb();
        for (let i = 0; i < 60; i++) {
            const req = fakeRequest({ contractAddress: ADDRESS, domainSeparator: 'example:token' });
            await srv.handlers['deriveTokenType'](req);
            expect(req.reject).not.toHaveBeenCalled();
        }
        const overflow = fakeRequest({ contractAddress: ADDRESS, domainSeparator: 'example:token' });
        await srv.handlers['deriveTokenType'](overflow);
        expect(overflow.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
    });
});

describe('deployContract, submitContractCall and submitContractCallBatch: the job', () => {
    test('happy path: deployContract returns { jobId, status: "pending" } and submitter.deploy is invoked via the job', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-happy-1' });
        const result = await srv.handlers['deployContract'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-deployContract-test',
            status: 'pending',
            deduplicated: false
        });
        // The mock startJob invokes work() immediately, so submitter.deploy
        // has been called by the time we get here; keeps the existing
        // "deploy forwards registration meta" assertions valid.
        expect(submitter.deploy).toHaveBeenCalledTimes(1);
        expect(mockStartJob.mock.calls.at(-1)?.[0]).toMatchObject({
            requestedBy: 'test-user', commandVersion: 1, encryptCommand: true,
            command: { op: 'deploy', initialPrivateState: { counter: 0 } }
        });
        expect(mockStartJob.mock.calls.at(-1)?.[0].command).not.toHaveProperty('recoveryId');
    });

    test('deployContract carries recoveryId (lower-cased) into the command and to submitter.deploy', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const recoveryId = 'AB'.repeat(32);
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-happy-1r', recoveryId });
        await srv.handlers['deployContract'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(mockStartJob.mock.calls.at(-1)?.[0]).toMatchObject({ command: { op: 'deploy', recoveryId: 'ab'.repeat(32) } });
        expect(submitter.deploy).toHaveBeenCalledWith(expect.objectContaining({ recoveryId: 'ab'.repeat(32) }));
    });

    test('deploy forwards registration meta (artifactPath/privateStateId/zkConfigPath) to submitter', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-meta' });
        await srv.handlers['deployContract'](req);
        expect(submitter.deploy).toHaveBeenCalledTimes(1);
        expect((submitter.deploy as Mock).mock.calls[0][0]).toMatchObject({
            contractName: 'attestation-vault',
            registration: {
                artifactPath: RESOLVED_CONTRACT_FIXTURE.artifactPath,
                privateStateId: RESOLVED_CONTRACT_FIXTURE.privateStateId,
                zkConfigPath: RESOLVED_CONTRACT_FIXTURE.zkConfigPath
            },
            initialPrivateState: { counter: 0 },
            sessionId: 'session-meta'
        });
    });

    test('happy path: submitContractCall returns { jobId, status } and submitter.call is invoked', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...VALID_CALL_ARGS, sessionId: 'session-happy-2' });
        const result = await srv.handlers['submitContractCall'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-submitContractCall-test',
            status: 'pending',
            deduplicated: false
        });
        expect(submitter.call).toHaveBeenCalledTimes(1);
        expect(mockStartJob.mock.calls.at(-1)?.[0]).toMatchObject({
            requestedBy: 'test-user', commandVersion: 1, encryptCommand: true,
            command: { op: 'call', contractAddress: VALID_CALL_ARGS.contractAddress }
        });
    });

    test('happy path: submitContractCallBatch enqueues op callBatch and submitter.callBatch gets the ordered calls', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const calls = [
            { circuit: 'attest', args: [] },
            { circuit: 'bindDocument', args: [] },
            { circuit: 'anchorContentRoot', args: [] }
        ];
        const req = fakeRequest({
            contractAddress: '0xCONTRACT',
            calls: JSON.stringify(calls),
            contractName: 'attestation-vault',
            sessionId: 'session-happy-batch'
        });
        const result = await srv.handlers['submitContractCallBatch'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-submitContractCallBatch-test',
            status: 'pending',
            deduplicated: false
        });
        expect((submitter as any).callBatch).toHaveBeenCalledTimes(1);
        expect((submitter as any).call).not.toHaveBeenCalled();
        const batchArgs = ((submitter as any).callBatch as Mock).mock.calls[0][0];
        expect(batchArgs).toMatchObject({
            contractAddress: '0xCONTRACT',
            contractName: 'attestation-vault',
            sessionId: 'session-happy-batch'
        });
        expect(batchArgs.calls.map((c: any) => c.circuit)).toEqual(['attest', 'bindDocument', 'anchorContentRoot']);
        expect(mockStartJob.mock.calls.at(-1)?.[0]).toMatchObject({
            kind: 'submitContractCallBatch',
            requestedBy: 'test-user', commandVersion: 1, encryptCommand: true,
            command: { op: 'callBatch', contractAddress: '0xCONTRACT' }
        });
    });

    test('submitContractCallBatch puts the call order into the idempotency payload, so a retry that changes it is a conflict', async () => {
        const { srv } = setupHandlersWithDb({ submitterFactory: () => makeSuccessfulSubmitter() });
        const payloadOf = async (independentCalls: boolean | undefined) => {
            const req = fakeRequest({ contractAddress: '0xCONTRACT', calls: JSON.stringify([{ circuit: 'attest', args: [] }, { circuit: 'bindDocument', args: [] }]),
                contractName: 'attestation-vault', sessionId: 'session-order', ...(independentCalls === undefined ? {} : { independentCalls }) });
            await srv.handlers['submitContractCallBatch'](req);
            return mockStartJob.mock.calls.at(-1)?.[0].idempotencyPayload;
        };
        const ordered = await payloadOf(undefined);
        expect(ordered.independentCalls).toBe(false);
        expect(await payloadOf(false)).toEqual(ordered);
        expect((await payloadOf(true)).independentCalls).toBe(true);
    });

    test('submitContractCallBatch forwards a per-call merkleProof to the submitter and the persisted command', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const SIBS4 = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
        // A complete single-field proof: the salt is what the field_salt witness needs.
        const proof = { fieldValue: '3600', fieldSalt: 'a'.repeat(64), siblings: SIBS4, dirs: [true, false, true, false] };
        const req = fakeRequest({
            contractAddress: '0xCONTRACT',
            calls: JSON.stringify([
                { circuit: 'anchorContentRoot', args: [] },
                { circuit: 'proveFieldPredicate', args: [], merkleProof: { ...proof, fieldSalt: proof.fieldSalt.toUpperCase() } }
            ]),
            contractName: 'attestation-vault',
            sessionId: 'session-happy-batch-proof'
        });
        await srv.handlers['submitContractCallBatch'](req);
        expect(req.reject).not.toHaveBeenCalled();

        const batchArgs = ((submitter as any).callBatch as Mock).mock.calls[0][0];
        expect(batchArgs.calls[0].merkleProof).toBeUndefined();
        expect(batchArgs.calls[1].merkleProof).toEqual(proof);

        const command = mockStartJob.mock.calls.at(-1)?.[0]?.command;
        expect(command.calls[0].merkleProof).toBeUndefined();
        expect(command.calls[1].merkleProof).toEqual(proof);
    });

    test('submitContractCallBatch forwards the digest and the set path of a membership proof', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const SIBS4 = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
        const setProof = { siblings: [...SIBS4, '5'.repeat(64), '6'.repeat(64)], dirs: [true, false, true, false, true, false] };
        const proof = { fieldDigest: 'd'.repeat(64), fieldSalt: 'a'.repeat(64), siblings: SIBS4, dirs: [true, false, true, false], setProof };
        const req = fakeRequest({
            contractAddress: '0xCONTRACT',
            calls: JSON.stringify([{ circuit: 'proveFieldMembership', args: [], merkleProof: { ...proof, fieldDigest: proof.fieldDigest.toUpperCase() } }]),
            contractName: 'attestation-vault',
            sessionId: 'session-happy-batch-set'
        });
        await srv.handlers['submitContractCallBatch'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(((submitter as any).callBatch as Mock).mock.calls[0][0].calls[0].merkleProof).toEqual(proof);
        expect(mockStartJob.mock.calls.at(-1)?.[0]?.command.calls[0].merkleProof).toEqual(proof);
    });

    test('submitContractCallBatch accepts a docPair bundle without an inclusion path and forwards it', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const slot = (i: number) => ({ fieldKey: String(i).padStart(2, '0').repeat(32), kind: 0, scale: '0' });
        const opening = (fill: string) => ({ saltSeed: fill.repeat(64), slots: Array.from({ length: 16 }, () => ({ present: true, value: '1' })) });
        const docPair = { schema: Array.from({ length: 16 }, (_, i) => slot(i)), openingA: opening('a'), openingB: opening('b') };
        const req = fakeRequest({
            contractAddress: '0xCONTRACT',
            calls: JSON.stringify([{ circuit: 'proveDocumentComparison', args: [], merkleProof: { docPair } }]),
            contractName: 'attestation-vault',
            sessionId: 'session-happy-batch-docpair'
        });
        await srv.handlers['submitContractCallBatch'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const forwarded = ((submitter as any).callBatch as Mock).mock.calls[0][0].calls[0].merkleProof;
        expect(forwarded.docPair.schema).toHaveLength(16);
        expect(forwarded.docPair.openingA.slots).toHaveLength(16);
        expect(forwarded.docPair.openingB.saltSeed).toBe('b'.repeat(64));
        expect(forwarded.siblings).toBeUndefined();
    });

    test('reconciliation finalizer rebuilds the batch result incl. circuits from command + evidence', async () => {
        setupHandlersWithDb();
        const result: any = await runFinalizer(finalizerOf('submitContractCallBatch'),
            {
                op: 'callBatch', contractAddress: '0xCONTRACT', contractName: 'attestation-vault',
                calls: [{ circuit: 'attest', args: [] }, { circuit: 'bindDocument', args: [] }],
                sponsorSessionId: 'sponsor-1', artifactDigest: getArtifactGenerationDigest('attestation-vault')
            },
            jobRow('job-r', { kind: 'submitContractCallBatch', sessionId: 's', requestedBy: 'u' }),
            evidenceOf({ submissionId: 'sub-9', txHash: '0xrecovered', contractAddress: '0xCONTRACT', finalizedAt: '2026-07-23T00:00:00Z' }),
            dbAnswering()
        );
        expect(result).toEqual({
            submissionId: 'sub-9',
            txId: null,
            txHash: '0xrecovered',
            contractAddress: '0xCONTRACT',
            circuits: ['attest', 'bindDocument'],
            status: 'finalized',
            feeSponsor: 'sponsor-1'
        });
    });
});

describe('executor guards: a stored command is checked again when the job runs', () => {
    test('executor guard: a submitContractCallBatch job rejects a persisted op=call command', async () => {
        setupHandlersWithDb();
        const processor = processorOf('submitContractCallBatch');
        await expect(processor(
            { op: 'call', contractAddress: '0xC', circuit: 'attest', contractName: 'attestation-vault', args: [] },
            jobRow('job-x', { kind: 'submitContractCallBatch', sessionId: 's', requestedBy: 'u' })
        )).rejects.toThrow(/incompatible with submitContractCallBatch/);
    });

    test('executor guard: a job admitted under a grant is refused at execution once the grant is revoked', async () => {
        const submitter = makeSuccessfulSubmitter();
        const db = { run: vi.fn(async (): Promise<any> => ({ ID: 'grant-1', isActive: false, revokedAt: '2026-09-15T00:00:00Z' })) };
        setupHandlersWithDb({ submitterFactory: () => submitter }, db);
        const processor = processorOf('submitContractCall');
        await expect(processor(
            { op: 'call', contractAddress: '0xC', circuit: 'attest', contractName: 'attestation-vault', args: [], artifactDigest: getArtifactGenerationDigest('attestation-vault') },
            jobRow('job-g', { kind: 'submitContractCall', sessionId: 's', requestedBy: 'u', grantId: 'grant-1' })
        )).rejects.toMatchObject({ code: 'AGENT_GRANT_REVOKED' });
        expect(submitter.call).not.toHaveBeenCalled();
    });

    test('executor guard: a job admitted under a grant is refused once the grant no longer covers its contract', async () => {
        const submitter = makeSuccessfulSubmitter();
        const db = { run: vi.fn(async (): Promise<any> => ({ ID: 'grant-1', isActive: true, allowedActions: JSON.stringify(['submitContractCall']), allowedContracts: JSON.stringify(['0xother']) })) };
        setupHandlersWithDb({ submitterFactory: () => submitter }, db);
        const processor = processorOf('submitContractCall');
        await expect(processor(
            { op: 'call', contractAddress: '0xC', circuit: 'attest', contractName: 'attestation-vault', args: [], artifactDigest: getArtifactGenerationDigest('attestation-vault') },
            jobRow('job-g2', { kind: 'submitContractCall', sessionId: 's', requestedBy: 'u', grantId: 'grant-1' })
        )).rejects.toMatchObject({ code: 'AGENT_GRANT_SCOPE' });
        expect(submitter.call).not.toHaveBeenCalled();
    });

    test('a stored command with an unknown operation is refused before anything runs', async () => {
        const submitter = makeSuccessfulSubmitter();
        setupHandlersWithDb({ submitterFactory: vi.fn(() => submitter) });
        const processor = processorOf('proveFieldPredicate');
        await expect(processor({ op: 'mintEverything', contractName: 'attestation-vault' }, {
            ID: 'job-unknown-op', kind: 'proveFieldPredicate', sessionId: 'sess-x', requestedBy: 'test-user', commandVersion: 1
        } as any)).rejects.toThrow(/Invalid persisted contract command for job job-unknown-op/);
        expect(submitter.call).not.toHaveBeenCalled();
    });
});

describe('error translation to OData status codes', () => {
    test('ContractNotRegisteredError → 404', async () => {
        const { srv } = setupHandlersWithDb({
            resolveContractImpl: vi.fn(async () => { throw new ContractNotRegisteredError('unknown', []); })
        });
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-404' });
        await srv.handlers['deployContract'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'CONTRACT_NOT_REGISTERED', message: expect.stringMatching(/not registered/) }));
    });

    test('SessionNotFoundError → 404', async () => {
        const { srv } = setupHandlersWithDb({
            walletMaterialFactory: vi.fn(async () => { throw new SessionNotFoundError('s'); })
        });
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-404' });
        await srv.handlers['deployContract'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 404, code: 'SESSION_NOT_FOUND', message: expect.stringMatching(/not found/) }));
    });

    test('a session connected by its viewing key only → 412 PRECONDITION_FAILED, and no job starts', async () => {
        const { srv } = setupHandlersWithDb({
            walletMaterialFactory: vi.fn(async () => { throw signingKeyMissing(); })
        });
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-view-only' });
        await srv.handlers['deployContract'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 412, code: 'PRECONDITION_FAILED', message: expect.stringMatching(/connectWalletForSigning/) }));
        expect(mockStartJob).not.toHaveBeenCalled();
    });

    test('a busy admission rejects 503 with a stable code, Retry-After, and $sanitize:false', async () => {
        mockStartJob.mockRejectedValueOnce(new JobAdmissionBusyError('deployContract'));
        const { srv } = setupHandlersWithDb();
        const setHeader = vi.fn();
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-busy' }, { res: { set: setHeader } });
        await srv.handlers['deployContract'](req);
        // Rejected as an object: a (status, message) pair loses the code and is sanitised to `Service Unavailable` in production.
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({
            status: 503, code: 'JOB_ADMISSION_BUSY', $sanitize: false,
            message: expect.stringMatching(/nothing was submitted, retry/)
        }));
        expect(setHeader).toHaveBeenCalledWith('Retry-After', '2');
    });

    // An error inside the work is stored on the job for getJobStatus, and the action still answers
    // `{ jobId, status: 'pending' }`. background-jobs.test.ts covers how the error is classified.
    test('SubmissionError inside work() does NOT propagate to OData (handler still returns { jobId, status })', async () => {
        const subErr = new SubmissionError('sub-x', { code: '1016', message: 'pool full' });
        const { srv } = setupHandlersWithDb({
            submitterFactory: () => ({
                deploy: vi.fn(async () => { throw subErr; }),
                call: vi.fn(async () => { throw subErr; })
            }) as unknown as TransactionSubmitter
        });
        const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId: 'session-async-err' });
        const result = await srv.handlers['deployContract'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({ jobId: 'job-deployContract-test', status: 'pending', deduplicated: false });
        expect(takeJobFailures()).toEqual([expect.stringContaining('pool full')]);
    });
});

describe('rate limiting', () => {
    test('deployContract: 5 deploys/hour/session, 6th gets 429', async () => {
        const { srv } = setupHandlersWithDb();

        const sessionId = `rate-test-deploy-${Date.now()}`;
        for (let i = 0; i < 5; i++) {
            const req = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId });
            await srv.handlers['deployContract'](req);
            expect(req.reject).not.toHaveBeenCalled();
        }
        const sixth = fakeRequest({ ...VALID_DEPLOY_ARGS, sessionId });
        await srv.handlers['deployContract'](sixth);
        expect(sixth.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
    });

    test('submitContractCall: 60 prove calls/hour/session, 61st gets 429', async () => {
        const { srv } = setupHandlersWithDb();

        const sessionId = `rate-test-call-${Date.now()}`;
        for (let i = 0; i < 60; i++) {
            const req = fakeRequest({ ...VALID_CALL_ARGS, sessionId });
            await srv.handlers['submitContractCall'](req);
            expect(req.reject).not.toHaveBeenCalled();
        }
        const overflow = fakeRequest({ ...VALID_CALL_ARGS, sessionId });
        await srv.handlers['submitContractCall'](overflow);
        expect(overflow.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
    });
});

describe('anchorDocument', () => {
    const VALID_SHA256 = 'a'.repeat(64);
    const VALID_ANCHOR_ARGS = () => ({
        payloadHash: VALID_SHA256,
        contentType: 'application/pdf',
        size: 1024,
        storageRef: 'file:///tmp/doc.pdf',
        metadata: '{"type":"demo"}',
        sessionId: `anchor-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test('rejects missing payloadHash', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ANCHOR_ARGS(), payloadHash: undefined });
        await srv.handlers['anchorDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/payloadHash/));
    });

    test('rejects missing storageRef', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ANCHOR_ARGS(), storageRef: undefined });
        await srv.handlers['anchorDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/storageRef/));
    });

    test('rejects missing sessionId', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ANCHOR_ARGS(), sessionId: undefined });
        await srv.handlers['anchorDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/sessionId/));
    });

    test('rejects missing contractAddress', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ANCHOR_ARGS(), contractAddress: undefined });
        await srv.handlers['anchorDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress/));
    });

    test('an agent-output envelope records its producedAt in the job request', async () => {
        const { srv } = setupHandlersWithDb({ submitterFactory: () => makeSuccessfulSubmitter() });
        await srv.handlers['anchorDocument'](fakeRequest({
            ...VALID_ANCHOR_ARGS(),
            contentType: 'application/vnd.nightgate.agent-output.v1+json',
            metadata: JSON.stringify({ v: 1, producedAt: '2026-09-26T08:00:00.000Z' })
        }));
        expect(mockStartJob.mock.calls.at(-1)![0].request).toMatchObject({ producedAt: '2026-09-26T08:00:00.000Z' });
    });

    test('one plain attest with Uint8Array args; the session attester id is recorded and returned', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ANCHOR_ARGS());

        const result: any = await srv.handlers['anchorDocument'](req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({ jobId: 'job-anchorDocument-test', status: 'pending', deduplicated: false, anchorId: expect.any(String), attesterId: ATTESTER_ID });
        const started = mockStartJob.mock.calls.at(-1)![0];
        expect(started.kind).toBe('anchorDocument');
        expect(started.command).toMatchObject({ op: 'anchorDocument', attesterId: ATTESTER_ID, payloadHash: VALID_SHA256 });
        expect(started.request).toMatchObject({ attesterId: ATTESTER_ID });
        expect(started.request).not.toHaveProperty('producedAt');
        // What the row stores belongs to the request, so a retry that changes it is a conflict, not the first job.
        const args = VALID_ANCHOR_ARGS();
        expect(started.idempotencyPayload).toMatchObject({ storageRef: args.storageRef, contentType: args.contentType ?? null, size: args.size ?? null });

        // INSERT with the attester id (sync) + anchoredTxHash UPDATE (executor) = 2 db.run calls.
        expect(db.run).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(db.run.mock.calls[0][0])).toContain(ATTESTER_ID);

        // ONE transaction: attest(payload_hash, metadata_hash). The record key
        // is derived in-circuit from the caller, so nothing else travels.
        expect(submitter.call).toHaveBeenCalledTimes(1);
        const callArgs = (submitter.call as Mock).mock.calls[0][0];
        expect(callArgs.circuit).toBe('attest');
        expect(callArgs.contractAddress).toBe('0xVAULT');
        expect(callArgs.contractName).toBe('attestation-vault');
        expect(callArgs.args).toHaveLength(2);
        expect(callArgs.args[0]).toBeInstanceOf(Uint8Array);
        expect(Buffer.from(callArgs.args[0]).toString('hex')).toBe(VALID_SHA256);
        expect(callArgs.args[1]).toBeInstanceOf(Uint8Array);
        expect(callArgs.args[1]).toHaveLength(32);
        expect(childCommandLog.filter(c => c.kind === 'anchorCommit' || c.kind === 'anchorReveal')).toHaveLength(0);
    });

    test('reconciliation finalizer restores the document projection and typed result without submitting', async () => {
        const { db } = setupHandlersWithDb();
        db.run.mockClear();
        const finalizer = finalizerOf('anchorDocument');
        const result = await runFinalizer(finalizer, {
            op: 'anchorDocument', anchorId: 'doc-reconciled', payloadHash: VALID_SHA256,
            metadataHash: 'b'.repeat(64), contractAddress: '0xVAULT', contractName: 'attestation-vault',
            artifactDigest: getArtifactGenerationDigest('attestation-vault')
        }, jobRow('job-anchor', { kind: 'anchorDocument' }), evidenceOf({ txHash: '0xanchor', finalizedAt: '2026-07-22T10:00:00Z' }), db);

        expect(JSON.stringify(db.run.mock.calls[0][0])).toContain('doc-reconciled');
        expect(JSON.stringify(db.run.mock.calls[0][0])).toContain('0xanchor');
        expect(result).toMatchObject({ anchorId: 'doc-reconciled', txHash: '0xanchor' });
    });

    test('defaults contractName to attestation-vault when omitted', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...VALID_ANCHOR_ARGS(), contractName: undefined });
        await srv.handlers['anchorDocument'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const callArgs = (submitter.call as Mock).mock.calls[0][0];
        expect(callArgs.contractName).toBe('attestation-vault');
    });

    test('metadata_hash differs for different metadata strings (commitment correctness)', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });

        const a = VALID_ANCHOR_ARGS(); a.metadata = '{"v":"a"}';
        const b = VALID_ANCHOR_ARGS(); b.metadata = '{"v":"b"}';

        await srv.handlers['anchorDocument'](fakeRequest(a));
        await srv.handlers['anchorDocument'](fakeRequest(b));

        const hashA = (submitter.call as Mock).mock.calls[0][0].args[1];
        const hashB = (submitter.call as Mock).mock.calls[1][0].args[1];
        expect(Buffer.from(hashA).toString('hex')).not.toBe(Buffer.from(hashB).toString('hex'));
    });

    test('UPDATE is skipped when submitter throws inside the work fn (Documents row left without anchoredTxHash)', async () => {
        const subErr = new SubmissionError('sub-z', { code: '1014', message: 'invalid' });
        const { srv, db } = setupHandlersWithDb({
            submitterFactory: () => ({
                deploy: vi.fn(async () => { throw subErr; }),
                call: vi.fn(async () => { throw subErr; })
            }) as unknown as TransactionSubmitter
        });
        const req = fakeRequest(VALID_ANCHOR_ARGS());
        const result: any = await srv.handlers['anchorDocument'](req);
        // Only the INSERT ran; the anchoredTxHash UPDATE did not, because the work threw first.
        expect(db.run).toHaveBeenCalledTimes(1);
        // The handler still returns successfully; failure is in the job row.
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toMatchObject({ jobId: expect.any(String), status: 'pending' });
        expect(takeJobFailures()).toEqual([expect.stringContaining('invalid')]);
    });

    test('rate-limited at 60 prove calls/hour/session', async () => {
        const { srv } = setupHandlersWithDb();
        const sessionId = `anchor-rate-${Date.now()}`;
        for (let i = 0; i < 60; i++) {
            const req = fakeRequest({ ...VALID_ANCHOR_ARGS(), sessionId });
            await srv.handlers['anchorDocument'](req);
            expect(req.reject).not.toHaveBeenCalled();
        }
        const overflow = fakeRequest({ ...VALID_ANCHOR_ARGS(), sessionId });
        await srv.handlers['anchorDocument'](overflow);
        expect(overflow.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
    });
});

describe('verifyDocument', () => {
    // Preview has a built-in indexer, so the live state check runs without local config.
    beforeEach(() => { vi.stubEnv('NIGHTGATE_NETWORK', 'preview'); });
    const VALID_SHA = 'a'.repeat(64);
    const DOC_ID = '00000000-0000-4000-8000-000000000001';
    const TX_ID = '00000000-0000-4000-8000-000000000002';
    const TX_HASH = '0xanchor';

    test('rejects missing anchorId', async () => {
        const srv = setupWithoutContract(dbAnswering());
        const req = fakeRequest({ payloadHash: VALID_SHA });
        await srv.handlers['verifyDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/anchorId/));
    });

    test('rejects missing payloadHash', async () => {
        const srv = setupWithoutContract(dbAnswering());
        const req = fakeRequest({ anchorId: DOC_ID });
        await srv.handlers['verifyDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/payloadHash/));
    });

    test('404 when document not found', async () => {
        const srv = setupWithoutContract(dbAnswering([undefined]));
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA });
        await srv.handlers['verifyDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(404, expect.stringMatching(/not found/));
    });

    test('hash matches + anchored + tx status SUCCESS without a live read: included, not verified', async () => {
        const srv = setupWithoutContract(dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA, anchoredTxHash: TX_HASH, anchoredAt: '2026-05-19T12:00:00Z' },
            { ID: TX_ID, hash: TX_HASH },
            { status: 'SUCCESS', outcomeSource: 'substrate-system-events' }
        ]));
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA });
        const result: any = await srv.handlers['verifyDocument'](req);
        expect(req.reject).not.toHaveBeenCalled();
        // No recorded vault, no caller vault: nothing to read live state for.
        // The inclusion is reported; a verdict needs the live record.
        expect(result).toEqual({
            verified: false,
            included: true,
            stateChecked: false,
            anchoredTxHash: TX_HASH,
            anchoredAt: '2026-05-19T12:00:00Z',
            payloadHash: VALID_SHA
        });
    });

    test('verified: false when the given hash differs, without the inclusion lookup and without the recorded transaction', async () => {
        const db = dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA, anchoredTxHash: TX_HASH, anchoredAt: '2026-05-19T12:00:00Z' }
        ]);
        const srv = setupWithoutContract(db);
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: 'b'.repeat(64) });
        const result: any = await srv.handlers['verifyDocument'](req);
        expect(result).toEqual({ verified: false, included: false, stateChecked: false, anchoredTxHash: null, anchoredAt: null, payloadHash: null });
        expect(db.run).toHaveBeenCalledTimes(1);
    });

    test('verified: false when not yet anchored (no txHash)', async () => {
        const srv = setupWithoutContract(dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA, anchoredTxHash: null, anchoredAt: null }
        ]));
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA });
        const result: any = await srv.handlers['verifyDocument'](req);
        expect(result).toEqual({
            verified: false,
            included: false,
            stateChecked: false,
            anchoredTxHash: null,
            anchoredAt: null,
            payloadHash: VALID_SHA
        });
    });

    test('verified: false when tx exists but status is not SUCCESS', async () => {
        const srv = setupWithoutContract(dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA, anchoredTxHash: TX_HASH, anchoredAt: '2026-05-19T12:00:00Z' },
            { ID: TX_ID, hash: TX_HASH },
            { status: 'FAILURE' }
        ]));
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA });
        const result: any = await srv.handlers['verifyDocument'](req);
        expect(result).toMatchObject({ verified: false, included: false });
    });

    test('verified: false when tx is not yet indexed (crawler lag)', async () => {
        const srv = setupWithoutContract(dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA, anchoredTxHash: TX_HASH, anchoredAt: '2026-05-19T12:00:00Z' },
            undefined // no Transactions row yet
        ]));
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA });
        const result: any = await srv.handlers['verifyDocument'](req);
        expect(result).toMatchObject({ verified: false, included: false });
    });

    test('hash comparison is case-insensitive', async () => {
        const srv = setupWithoutContract(dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA.toLowerCase(), anchoredTxHash: TX_HASH, anchoredAt: '2026-05-19T12:00:00Z' },
            { ID: TX_ID, hash: TX_HASH },
            { status: 'SUCCESS', outcomeSource: 'substrate-system-events' }
        ]));
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA.toUpperCase() });
        const result: any = await srv.handlers['verifyDocument'](req);
        // The upper-cased hash still matches: the tx lookup ran and reported inclusion.
        expect(result).toMatchObject({ included: true, payloadHash: VALID_SHA.toLowerCase() });
    });

    // Evidence binding: the recorded anchoring vault is
    // authoritative; a caller pointing at a DIFFERENT vault that attests the
    // same public hash must not turn the document verified.
    test('rejects a caller contractAddress that differs from the recorded anchoring vault', async () => {
        const srv = setupWithoutContract(dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA, anchoredTxHash: TX_HASH, anchoredAt: '2026-05-19T12:00:00Z', contractAddress: 'aa'.repeat(32) }
        ]));
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA, contractAddress: 'bb'.repeat(32) });
        await srv.handlers['verifyDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/does not match the vault/));
    });

    test('accepts a caller contractAddress that CONFIRMS the recorded vault (case-insensitive)', async () => {
        const reader = vi.fn(async () => ({ attested: true, contentRootOk: false, schemaOk: false, attesterId: 'x' }));
        const srv = setupWithoutContract(dbAnswering([
            { ID: DOC_ID, payloadHash: VALID_SHA, attesterId: 'ab'.repeat(32), anchoredTxHash: TX_HASH, anchoredAt: '2026-05-19T12:00:00Z', contractAddress: 'aa'.repeat(32) },
            { ID: TX_ID, hash: TX_HASH },
            { status: 'SUCCESS', outcomeSource: 'substrate-system-events' }
        ]), { attestationStateReader: reader, resolveContractImpl: vi.fn(async () => ({ ...RESOLVED_CONTRACT_FIXTURE })) });
        const req = fakeRequest({ anchorId: DOC_ID, payloadHash: VALID_SHA, contractAddress: 'AA'.repeat(32) });
        const result: any = await srv.handlers['verifyDocument'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toMatchObject({ verified: true, included: true, stateChecked: true });
        expect(reader).toHaveBeenCalledTimes(1);
    });
});

describe('verifyPredicateAttestation', () => {
    // preprod has no built-in indexer, so without one configured the contract state is not read.
    beforeEach(() => {
        vi.stubEnv('NIGHTGATE_NETWORK', 'preprod');
        vi.stubEnv('NIGHTGATE_INDEXER_HTTP_URL', undefined);
        vi.stubEnv('NIGHTGATE_INDEXER_WS_URL', undefined);
    });
    const PA_ID = '00000000-0000-4000-8000-0000000000a1';
    const TX_ID = '00000000-0000-4000-8000-0000000000a2';
    const TX_HASH = 'd'.repeat(64);

    const provenRow = () => ({
        ID: PA_ID, payloadHash: 'a'.repeat(64), attesterId: ATTESTER_ID, contractAddress: 'ab'.repeat(32), fieldKey: 'e'.repeat(64),
        predicate: 'lessOrEqual', op: 0, threshold: '50000', unit: 'kgCO2e/kWh', provenTxHash: TX_HASH, provenAt: '2026-05-29T10:00:00Z'
    });

    test('rejects missing predicateAttestationId', async () => {
        const srv = setupWithoutContract(dbAnswering());
        const req = fakeRequest({});
        await srv.handlers['verifyPredicateAttestation'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/predicateAttestationId/));
    });

    test('404 when row not found', async () => {
        const srv = setupWithoutContract(dbAnswering([undefined]));
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        await srv.handlers['verifyPredicateAttestation'](req);
        expect(req.reject).toHaveBeenCalledWith(404, expect.stringMatching(/not found/));
    });

    test('proven + tx SUCCESS on a network without an indexer: included, not verified', async () => {
        const srv = setupWithoutContract(dbAnswering([
            provenRow(),
            { ID: TX_ID, hash: TX_HASH },
            { status: 'SUCCESS', outcomeSource: 'substrate-system-events' }
        ]));
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const result: any = await srv.handlers['verifyPredicateAttestation'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            verified: false, included: true, stateChecked: false, predicate: 'lessOrEqual', threshold: '50000',
            unit: 'kgCO2e/kWh', provenTxHash: TX_HASH
        });
    });

    test('verified: false when not yet proven (no provenTxHash)', async () => {
        const srv = setupWithoutContract(dbAnswering([
            { ...provenRow(), provenTxHash: null, provenAt: null }
        ]));
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const result: any = await srv.handlers['verifyPredicateAttestation'](req);
        expect(result).toMatchObject({ verified: false, included: false });
    });

    test('verified: false when proof tx is not SUCCESS', async () => {
        const srv = setupWithoutContract(dbAnswering([
            provenRow(),
            { ID: TX_ID, hash: TX_HASH },
            { status: 'FAILURE' }
        ]));
        const req = fakeRequest({ predicateAttestationId: PA_ID });
        const result: any = await srv.handlers['verifyPredicateAttestation'](req);
        expect(result).toMatchObject({ verified: false, included: false });
    });
});

describe('grantDisclosure', () => {
    const VALID_PAYLOAD = 'a'.repeat(64);
    const VALID_GRANTEE = 'b'.repeat(64);
    const VALID_ARGS = () => ({
        payloadHash: VALID_PAYLOAD,
        grantee: VALID_GRANTEE,
        level: 1,
        sessionId: `disc-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    let reindexer: Mock;
    function setupGrant(doubles: Record<string, unknown> = {}, db = dbAnswering()) {
        reindexer = vi.fn().mockResolvedValue({ indexed: 1, deactivated: 0 });
        return setupHandlersWithDb({ disclosureReindexer: reindexer, ...doubles }, db);
    }

    test('rejects missing payloadHash', async () => {
        const { srv } = setupGrant();
        const req = fakeRequest({ ...VALID_ARGS(), payloadHash: undefined });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/payloadHash/));
    });

    test('rejects missing grantee', async () => {
        const { srv } = setupGrant();
        const req = fakeRequest({ ...VALID_ARGS(), grantee: undefined });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/grantee is required/));
    });

    test('rejects missing level', async () => {
        const { srv } = setupGrant();
        const req = fakeRequest({ ...VALID_ARGS(), level: undefined });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/level is required/));
    });

    test('rejects out-of-range level (3)', async () => {
        const { srv } = setupGrant();
        const req = fakeRequest({ ...VALID_ARGS(), level: 3 });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/level must be 0/));
    });

    test('rejects negative level', async () => {
        const { srv } = setupGrant();
        const req = fakeRequest({ ...VALID_ARGS(), level: -1 });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/level must be 0/));
    });

    test('rejects missing contractAddress', async () => {
        const { srv } = setupGrant();
        const req = fakeRequest({ ...VALID_ARGS(), contractAddress: undefined });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/contractAddress is required/));
    });

    test('happy path: SELECT + INSERT after the session check + single grantDisclosure call + UPDATE grantedTxHash', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupGrant({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['grantDisclosure'](req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-grantDisclosure-test',
            status: 'pending',
            deduplicated: false,
            disclosureGrantId: expect.any(String)
        });

        // SELECT.one existing + INSERT (both after the session check) + UPDATE (executor) = 3 db.run.
        expect(db.run).toHaveBeenCalledTimes(3);

        // Exactly one circuit call: grantDisclosure(payload, grantee, level).
        expect(submitter.call).toHaveBeenCalledTimes(1);
        const c0 = (submitter.call as Mock).mock.calls[0][0];
        expect(c0.circuit).toBe('grantDisclosure');
        expect(c0.args).toHaveLength(3);
        expect(c0.args[0]).toBeInstanceOf(Uint8Array);
        expect(c0.args[0]).toHaveLength(32);
        expect(c0.args[1]).toBeInstanceOf(Uint8Array);
        expect(c0.args[1]).toHaveLength(32);
        expect(c0.args[2]).toBe(1n);          // level as bigint
        expect(c0.witnessValues).toBeUndefined(); // no private witnesses
    });

    test('the confirmation UPDATE only writes rows unstamped or stamped strictly below the landed height', async () => {
        const submitter = makeSuccessfulSubmitter();
        (submitter.call as Mock).mockResolvedValueOnce({ submissionId: 'sub-h', txHash: '0xcafe', contractAddress: '0xCONTRACT', status: 'included', blockHeight: 600 });
        const { srv, db } = setupGrant({ submitterFactory: () => submitter });
        await srv.handlers['grantDisclosure'](fakeRequest(VALID_ARGS()));
        const update = db.run.mock.calls.map((c: any[]) => c[0]).find((q: any) => q?.UPDATE);
        const where = JSON.stringify(update.UPDATE.where);
        expect(where).toContain('"changedAtHeight"');
        expect(where).toContain('"<"');
        expect(where).not.toContain('"<="');
        expect(where).toContain('600');
    });

    test('a confirmation of unknown height writes only an unstamped row', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupGrant({ submitterFactory: () => submitter });
        await srv.handlers['grantDisclosure'](fakeRequest(VALID_ARGS()));
        const update = db.run.mock.calls.map((c: any[]) => c[0]).find((q: any) => q?.UPDATE);
        const where = JSON.stringify(update.UPDATE.where);
        expect(where).toContain('"changedAtHeight"');
        expect(where).toContain('"null"');
        expect(where).not.toContain('"<"');
    });

    test('defaults contractName to attestation-vault', async () => {
        const resolveContractImpl = vi.fn(async () => ({ ...RESOLVED_CONTRACT_FIXTURE }));
        const { srv } = setupGrant({ resolveContractImpl });
        await srv.handlers['grantDisclosure'](fakeRequest({ ...VALID_ARGS(), contractName: undefined }));
        expect(resolveContractImpl).toHaveBeenCalledWith('attestation-vault');
    });

    test('reindexes on-chain state after a successful grant', async () => {
        const { srv } = setupGrant();
        await srv.handlers['grantDisclosure'](fakeRequest(VALID_ARGS()));
        expect(reindexer).toHaveBeenCalledTimes(1);
        expect(reindexer).toHaveBeenCalledWith(expect.objectContaining({
            contractAddress: '0xvault',
            artifactPath: RESOLVED_CONTRACT_FIXTURE.artifactPath
        }));
    });

    test('reconciliation finalizer restores grantedTxHash, reindexes and returns normal grant fields', async () => {
        const { db } = setupGrant();
        db.run.mockClear();
        reindexer.mockClear();
        const result = await runFinalizer(finalizerOf('grantDisclosure'), {
            op: 'grantDisclosure', disclosureGrantId: 'grant-reconciled', payloadHash: VALID_PAYLOAD,
            grantee: VALID_GRANTEE, level: 2, contractAddress: '0xVAULT', contractName: 'attestation-vault',
            artifactDigest: getArtifactGenerationDigest('attestation-vault')
        }, jobRow('job-grant', { kind: 'grantDisclosure' }), evidenceOf({ txHash: '0xgrant' }), db);

        expect(JSON.stringify(db.run.mock.calls[0][0])).toContain('0xgrant');
        expect(reindexer).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ disclosureGrantId: 'grant-reconciled', level: 2, txHash: '0xgrant' });
    });

    test('reuses an existing grant row instead of inserting a duplicate', async () => {
        // The first read finds the existing grant row.
        const { srv, db: { run } } = setupGrant({}, dbAnswering([{ ID: 'existing-grant-row' }]));

        const req = fakeRequest(VALID_ARGS());
        const result: any = await srv.handlers['grantDisclosure'](req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result.disclosureGrantId).toBe('existing-grant-row');

        const queries = run.mock.calls.map(c => c[0]);
        expect(queries.some(q => q.INSERT)).toBe(false);
        // The re-grant records the request as pendingLevel; the confirmed
        // level and any revoke marker stay until the chain took the change.
        const updates = queries.filter(q => q.UPDATE);
        expect(updates.length).toBeGreaterThanOrEqual(2);
        const request = JSON.stringify(updates[0].UPDATE.data ?? updates[0].UPDATE.with);
        expect(request).toContain('"pendingLevel":1');
        expect(request).not.toContain('"level":1');
        expect(request).not.toContain('"revokedTxHash"');
        // The in-process inclusion confirms it: level moves, marker and revoke clear.
        const confirmed = JSON.stringify(updates[1].UPDATE.data ?? updates[1].UPDATE.with);
        expect(confirmed).toContain('"level":1');
        expect(confirmed).toContain('"pendingLevel":null');
        expect(confirmed).toContain('"revokedTxHash":null');
        expect(confirmed).toContain('"grantedTxHash":"0xcafe"');
    });

    test('an idempotent replay of a finished grant restores the pendingLevel it found', async () => {
        const { srv, db: { run } } = setupGrant({}, dbAnswering([{ ID: 'existing-grant-row', pendingLevel: null }]));
        mockStartJob.mockImplementationOnce((async () => ({ jobId: 'job-original', status: 'succeeded', deduplicated: true })) as any);

        const req = fakeRequest({ ...VALID_ARGS(), idempotencyKey: 'idem-replay' });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).not.toHaveBeenCalled();

        const updates = run.mock.calls.map(c => c[0]).filter((q: any) => q.UPDATE);
        expect(JSON.stringify(updates[0].UPDATE.data ?? updates[0].UPDATE.with)).toContain('"pendingLevel":1');
        const restore = updates.at(-1);
        expect(JSON.stringify(restore.UPDATE.data ?? restore.UPDATE.with)).toContain('"pendingLevel":null');
    });

    test('an idempotency key longer than the column is a 400, not a 500', async () => {
        const { srv } = setupGrant();
        const { IdempotencyKeyInvalidError } = await vi.importActual<typeof import('../../srv/submission/background-jobs')>('../../srv/submission/background-jobs');
        mockStartJob.mockImplementationOnce(async () => { throw new IdempotencyKeyInvalidError(); });
        const req = fakeRequest({ ...VALID_ARGS(), idempotencyKey: 'k'.repeat(129) });
        await srv.handlers['grantDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 400, code: 'IDEMPOTENCY_KEY_INVALID' }));
    });

    test('a reindex failure does not fail the grant and queues a durable reindexDisclosures retry job', async () => {
        vi.stubEnv('NIGHTGATE_DISCLOSURE_REINDEX_RETRY_MS', '0');
        const { srv } = setupGrant({
            disclosureReindexer: vi.fn().mockRejectedValue(new Error('indexer down'))
        });
        const req = fakeRequest(VALID_ARGS());
        const result: any = await srv.handlers['grantDisclosure'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toMatchObject({ jobId: expect.any(String), status: 'pending' });
        const retry = mockStartJob.mock.calls.map(c => c[0]).find(a => a.kind === 'reindexDisclosures');
        expect(retry).toMatchObject({
            sessionId: expect.any(String),
            idempotencyKey: expect.stringMatching(/^reindex:0xvault:tip:job-test$/),
            encryptCommand: false,
            command: { op: 'reindexDisclosures', contractAddress: expect.stringMatching(/^0xvault$/i), contractName: 'attestation-vault', atHeight: null }
        });
        expect(takeJobFailures()).toEqual([expect.stringContaining('indexer down')]);
    });

    test('the reindexDisclosures job waits 15 s after a failure and tries again until the reindex lands', async () => {
        vi.stubEnv('NIGHTGATE_DISCLOSURE_REINDEX_RETRY_MS', '1800000');
        const reindexer = vi.fn()
            .mockRejectedValueOnce(new Error('indexer down'))
            .mockResolvedValueOnce({ indexed: 3, deactivated: 1, snapshotHeight: 700 });
        setupGrant({ disclosureReindexer: reindexer });
        const processor = processorOf('reindexDisclosures');
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], fakeNodeBuiltins: true });
        try {
            let result: unknown;
            void processor(
                { op: 'reindexDisclosures', contractAddress: '0xVAULT', contractName: 'attestation-vault', atHeight: 700, artifactDigest: getArtifactGenerationDigest('attestation-vault') },
                jobRow('job-r', { kind: 'reindexDisclosures', sessionId: 's', requestedBy: 'u' })
            ).then(value => { result = value; }, (err: unknown) => { result = err; });
            await vi.advanceTimersByTimeAsync(14_999);
            expect(reindexer).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(reindexer).toHaveBeenCalledTimes(2);
            expect(result).toEqual({ reindexed: true, attempts: 2, indexed: 3, deactivated: 1, snapshotHeight: 700 });
            expect(reindexer.mock.calls[0][0]).toMatchObject({ contractAddress: '0xVAULT', atHeight: 700 });
        } finally {
            vi.useRealTimers();
        }
    });

    test('the reindexDisclosures job fails DISCLOSURE_REINDEX_FAILED once the retry window is spent', async () => {
        vi.stubEnv('NIGHTGATE_DISCLOSURE_REINDEX_RETRY_MS', '0');
        const reindexer = vi.fn().mockRejectedValue(new Error('indexer down'));
        setupGrant({ disclosureReindexer: reindexer });
        const processor = processorOf('reindexDisclosures');
        await expect(processor(
            { op: 'reindexDisclosures', contractAddress: '0xVAULT', contractName: 'attestation-vault', atHeight: null, artifactDigest: getArtifactGenerationDigest('attestation-vault') },
            jobRow('job-r2', { kind: 'reindexDisclosures', sessionId: 's', requestedBy: 'u' })
        )).rejects.toMatchObject({ code: 'DISCLOSURE_REINDEX_FAILED' });
        expect(reindexer).toHaveBeenCalledTimes(1);
    });

    test('forwards idempotencyKey to startJob', async () => {
        const { srv } = setupGrant();
        await srv.handlers['grantDisclosure'](fakeRequest({ ...VALID_ARGS(), idempotencyKey: 'idem-1' }));
        expect(mockStartJob).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'grantDisclosure', idempotencyKey: 'idem-1'
        }));
    });

    test('rate-limited at 60 prove calls/hour/session', async () => {
        const { srv } = setupGrant();
        const sessionId = `disc-rate-${Date.now()}`;
        for (let i = 0; i < 60; i++) {
            const req = fakeRequest({ ...VALID_ARGS(), sessionId });
            await srv.handlers['grantDisclosure'](req);
            expect(req.reject).not.toHaveBeenCalled();
        }
        const overflow = fakeRequest({ ...VALID_ARGS(), sessionId });
        await srv.handlers['grantDisclosure'](overflow);
        expect(overflow.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));
    });
});

describe('revokeDisclosure', () => {
    const VALID_PAYLOAD = 'a'.repeat(64);
    const VALID_GRANTEE = 'b'.repeat(64);
    const VALID_ARGS = () => ({
        payloadHash: VALID_PAYLOAD,
        grantee: VALID_GRANTEE,
        sessionId: `revk-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test('reconciliation finalizer fail-closes the local grant and reindexes', async () => {
        const reindexer = vi.fn().mockResolvedValue({ indexed: 0, deactivated: 1 });
        const { db } = setupHandlersWithDb({ disclosureReindexer: reindexer });
        db.run.mockClear();
        const result = await runFinalizer(finalizerOf('revokeDisclosure'), {
            op: 'revokeDisclosure', payloadHash: VALID_PAYLOAD, grantee: VALID_GRANTEE,
            contractAddress: '0xVAULT', contractName: 'attestation-vault',
            artifactDigest: getArtifactGenerationDigest('attestation-vault')
        }, jobRow('job-revoke', { kind: 'revokeDisclosure' }), evidenceOf({ txHash: '0xrevoke' }), db);

        const update = JSON.stringify(db.run.mock.calls[0][0]);
        expect(update).toContain('0xrevoke');
        expect(update).toContain('false');
        expect(reindexer).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ payloadHash: VALID_PAYLOAD, grantee: VALID_GRANTEE, txHash: '0xrevoke' });
    });

    test('rejects missing sessionId', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), sessionId: undefined });
        await srv.handlers['revokeDisclosure'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/sessionId is required/));
    });

    test('happy path: single revokeDisclosure call + UPDATE active=false; returns { jobId, status }', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['revokeDisclosure'](req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({ jobId: 'job-revokeDisclosure-test', status: 'pending', deduplicated: false });

        // No up-front INSERT; only the UPDATE inside work = 1 db.run.
        expect(db.run).toHaveBeenCalledTimes(1);

        expect(submitter.call).toHaveBeenCalledTimes(1);
        const c0 = (submitter.call as Mock).mock.calls[0][0];
        expect(c0.circuit).toBe('revokeDisclosure');
        expect(c0.args).toHaveLength(2);
        expect(c0.args[0]).toBeInstanceOf(Uint8Array);
        expect(c0.args[1]).toBeInstanceOf(Uint8Array);
    });
});

describe('registerDocument: the registrar assigns a document id to an owner', () => {
    const VALID_PASSPORT = 'c'.repeat(64);
    const VALID_OWNER = 'd'.repeat(64);
    const VALID_ARGS = () => ({
        documentId: VALID_PASSPORT,
        ownerId: VALID_OWNER,
        sessionId: `regp-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test('rejects missing ownerId', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), ownerId: undefined });
        await srv.handlers['registerDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/ownerId is required/));
    });

    test('rejects missing sessionId', async () => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), sessionId: undefined });
        await srv.handlers['registerDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/sessionId is required/));
    });

    test('happy path: single registerDocument call, no projection writes; returns { jobId, status }', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['registerDocument'](req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({ jobId: 'job-registerDocument-test', status: 'pending', deduplicated: false });

        // No DB projection for passport ownership; the chain is the source of truth.
        expect(db.run).not.toHaveBeenCalled();

        expect(submitter.call).toHaveBeenCalledTimes(1);
        const c0 = (submitter.call as Mock).mock.calls[0][0];
        expect(c0.circuit).toBe('registerDocument');
        expect(c0.args).toHaveLength(3);
        expect(c0.args[0]).toBe(0n);
        expect(c0.args[1]).toBeInstanceOf(Uint8Array);
        expect(c0.args[2]).toBeInstanceOf(Uint8Array);
    });

    test('reconciliation finalizer rebuilds the documented result from evidence', async () => {
        const { db } = setupHandlersWithDb();
        const result = await runFinalizer(finalizerOf('registerDocument'), {
            op: 'registerDocument', documentId: VALID_PASSPORT, ownerId: VALID_OWNER,
            contractAddress: '0xVAULT', contractName: 'attestation-vault',
            artifactDigest: getArtifactGenerationDigest('attestation-vault')
        }, jobRow('job-register', { kind: 'registerDocument' }), evidenceOf({ txHash: '0xregister' }), db);

        expect(result).toEqual({
            documentId: VALID_PASSPORT, ownerId: VALID_OWNER, mode: 0,
            contractAddress: '0xVAULT', txId: null, txHash: '0xregister'
        });
    });

    test('a mode outside 0 to 4 is refused before any wallet work', async () => {
        const walletMaterialFactory = vi.fn();
        const { srv } = setupHandlersWithDb({ walletMaterialFactory });
        const req = fakeRequest({ ...VALID_ARGS(), mode: 5 });
        await srv.handlers['registerDocument'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/^mode must be 0 \(register\)/));
        expect(walletMaterialFactory).not.toHaveBeenCalled();
    });

    test('an unregister sends no owner and a registrar change sends no document id, both as zeros', async () => {
        const { srv } = setupHandlersWithDb();
        await srv.handlers['registerDocument'](fakeRequest({ ...VALID_ARGS(), mode: 1, ownerId: undefined }));
        expect(mockStartJob.mock.calls.at(-1)?.[0].command).toMatchObject({ mode: 1, documentId: VALID_PASSPORT, ownerId: '00'.repeat(32) });
        await srv.handlers['registerDocument'](fakeRequest({ ...VALID_ARGS(), mode: 2, documentId: undefined, ownerId: 'AB'.repeat(32) }));
        expect(mockStartJob.mock.calls.at(-1)?.[0]).toMatchObject({
            kind: 'registerDocument',
            request: { mode: 2, documentId: '00'.repeat(32), ownerId: 'ab'.repeat(32), contractAddress: '0xvault' }
        });
    });
});

describe('retractAttestation and purgeExpired', () => {
    test('retractAttestation needs the payload hash, removes the session\'s own record and deactivates its grants', async () => {
        const submitter = makeSuccessfulSubmitter();
        const reindexer = vi.fn(async () => ({ indexed: 0, deactivated: 0, snapshotHeight: null }));
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter, disclosureReindexer: reindexer });
        const missing = fakeRequest({ sessionId: 's1', contractAddress: '0xVAULT' });
        await srv.handlers['retractAttestation'](missing);
        expect(missing.reject).toHaveBeenCalledWith(400, 'payloadHash is required');

        const noVault = fakeRequest({ sessionId: 's1', payloadHash: 'EE'.repeat(32) });
        await srv.handlers['retractAttestation'](noVault);
        expect(noVault.reject).toHaveBeenCalledWith(400, 'contractAddress is required');

        await srv.handlers['retractAttestation'](fakeRequest({ sessionId: 's1', payloadHash: 'EE'.repeat(32), contractAddress: '0xVAULT' }));
        expect(mockStartJob.mock.calls.at(-1)?.[0]).toMatchObject({
            kind: 'retractAttestation',
            request: { mode: 0, key: 'ee'.repeat(32), contractAddress: '0xvault' },
            command: { op: 'retract', mode: 0, key: 'ee'.repeat(32), attesterId: ATTESTER_ID }
        });
        expect(submitter.call).toHaveBeenCalledWith(expect.objectContaining({ circuit: 'retract', args: [0n, new Uint8Array(32).fill(0xee)] }));
        const grantWrite = JSON.stringify(db.run.mock.calls.map(c => c[0]).find(q => q.UPDATE));
        expect(grantWrite).toContain('DisclosureGrants');
        expect(grantWrite).toContain('"isActive":false');
        expect(grantWrite).toContain(ATTESTER_ID);
        expect(reindexer).toHaveBeenCalledWith(expect.objectContaining({ contractAddress: '0xvault' }));
    });

    test('retract finalizer (recovery after a crash) deactivates the payload grants like the executor and reindexes', async () => {
        const reindexer = vi.fn().mockResolvedValue({ indexed: 0, deactivated: 0 });
        const { db } = setupHandlersWithDb({ disclosureReindexer: reindexer });
        const payload = 'e'.repeat(64);
        const result = await runFinalizer(finalizerOf('retractAttestation'), {
            op: 'retract', mode: 0, key: payload,
            contractAddress: '0xVAULT', contractName: 'attestation-vault',
            artifactDigest: getArtifactGenerationDigest('attestation-vault')
        }, jobRow('job-retract', { kind: 'retractAttestation' }), evidenceOf({ txHash: '0xretract', blockHeight: 700 }), db);
        expect(result).toEqual({ mode: 0, key: payload, contractAddress: '0xVAULT', txId: null, txHash: '0xretract' });
        expect(db.run).toHaveBeenCalledTimes(1);
        const q: any = (db.run as Mock).mock.calls[0][0];
        expect(q.UPDATE).toBeDefined();
        const json = JSON.stringify(q.UPDATE);
        expect(json).toContain('"isActive":false');
        expect(json).toContain('0xretract');
        expect(json).toContain(payload);
        // The projection follows the ledger, whatever the guarded write could touch.
        expect(reindexer).toHaveBeenCalledWith(expect.objectContaining({ contractAddress: '0xVAULT', atHeight: 700 }));
    });

    test('purgeExpired takes only claims, needs a key, names no attester and touches no grant', async () => {
        const submitter = makeSuccessfulSubmitter();
        const reindexer = vi.fn(async () => ({ indexed: 0, deactivated: 0, snapshotHeight: null }));
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter, disclosureReindexer: reindexer });
        const wrongKind = fakeRequest({ kind: 'attestation', key: 'f'.repeat(64), sessionId: 's1', contractAddress: '0xVAULT' });
        await srv.handlers['purgeExpired'](wrongKind);
        expect(wrongKind.reject).toHaveBeenCalledWith(400, "kind must be 'claim'");

        const noKey = fakeRequest({ kind: 'claim', sessionId: 's1', contractAddress: '0xVAULT' });
        await srv.handlers['purgeExpired'](noKey);
        expect(noKey.reject).toHaveBeenCalledWith(400, 'key is required');

        const noSession = fakeRequest({ kind: 'claim', key: 'f'.repeat(64), contractAddress: '0xVAULT' });
        await srv.handlers['purgeExpired'](noSession);
        expect(noSession.reject).toHaveBeenCalledWith(400, 'sessionId is required');

        await srv.handlers['purgeExpired'](fakeRequest({ kind: 'claim', key: 'F'.repeat(64), sessionId: 's1', contractAddress: '0xVAULT' }));
        const call = mockStartJob.mock.calls.at(-1)?.[0];
        expect(call).toMatchObject({ kind: 'purgeExpired', request: { mode: 1, key: 'f'.repeat(64) }, command: { op: 'retract', mode: 1 } });
        expect(call.command.attesterId).toBeUndefined();
        expect(submitter.call).toHaveBeenCalledWith(expect.objectContaining({ circuit: 'retract', args: [1n, new Uint8Array(32).fill(0xff)] }));
        expect(db.run.mock.calls.map(c => c[0]).filter(q => q.UPDATE)).toEqual([]);
        expect(reindexer).not.toHaveBeenCalled();
    });

    test('retract finalizer for an expired-claim purge (mode 1) writes nothing', async () => {
        const { db } = setupHandlersWithDb();
        const result = await runFinalizer(finalizerOf('purgeExpired'), {
            op: 'retract', mode: 1, key: 'f'.repeat(64),
            contractAddress: '0xVAULT', contractName: 'attestation-vault',
            artifactDigest: getArtifactGenerationDigest('attestation-vault')
        }, jobRow('job-purge', { kind: 'purgeExpired' }), evidenceOf({ txHash: '0xpurge' }), db);
        expect(result).toMatchObject({ mode: 1 });
        expect(db.run).not.toHaveBeenCalled();
    });
});

describe('registerGranteeIdentity', () => {
    // No nightgate config in tests → binding defaults to 'wallet' (input = hex).
    const PUBKEY = '11'.repeat(32);

    // Self-service registration defaults OFF (secure default). Opt in for the
    // cases that exercise the registration path; the "403 disabled" case sets
    // 'false' explicitly.
    beforeEach(() => { vi.stubEnv('NIGHTGATE_ALLOW_SELF_SERVICE_GRANTEE_REGISTRATION', 'true'); });

    function setup(dbRun?: Mock) {
        const db = dbRun ? ({ run: dbRun } as unknown as DbRunner & { run: Mock }) : dbAnswering();
        return { srv: setupWithoutContract(db), db };
    }
    const reqWithUser = (userId: string | undefined, data: Record<string, unknown>) => fakeRequest(data, { user: userId ? { id: userId } : undefined });

    test('401 when unauthenticated', async () => {
        const { srv } = setup();
        const req = reqWithUser(undefined, { bindingInput: PUBKEY });
        await srv.handlers['registerGranteeIdentity'](req);
        expect(req.reject).toHaveBeenCalledWith(401, expect.stringMatching(/authentication/));
    });

    test('403 when self-service registration is disabled', async () => {
        vi.stubEnv('NIGHTGATE_ALLOW_SELF_SERVICE_GRANTEE_REGISTRATION', 'false');
        const { srv } = setup();
        const req = reqWithUser('u1', { bindingInput: PUBKEY });
        await srv.handlers['registerGranteeIdentity'](req);
        expect(req.reject).toHaveBeenCalledWith(403, expect.stringMatching(/disabled/));
    });

    test('400 when bindingInput missing', async () => {
        const { srv } = setup();
        const req = reqWithUser('u1', {});
        await srv.handlers['registerGranteeIdentity'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/bindingInput/));
    });

    test('400 when bindingInput invalid for the binding kind', async () => {
        const { srv } = setup();
        const req = reqWithUser('u1', { bindingInput: 'not-hex' });
        await srv.handlers['registerGranteeIdentity'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(/hex/));
    });

    test('inserts a new identity and returns the derived granteeId', async () => {
        // SELECT.one existing → undefined, then INSERT.
        const run = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(undefined);
        const { srv } = setup(run);
        const req = reqWithUser('u1', { bindingInput: PUBKEY });
        const result: any = await srv.handlers['registerGranteeIdentity'](req);

        expect(req.reject).not.toHaveBeenCalled();
        expect(result.bindingKind).toBe('wallet');
        expect(result.granteeId).toMatch(HEX64_RE);
        expect(result.granteeIdentityId).toEqual(expect.any(String));
        expect(result).not.toHaveProperty('ID');

        const insert = run.mock.calls.map(c => c[0]).find(q => q.INSERT);
        expect(insert.INSERT.entries[0]).toMatchObject({
            ID: result.granteeIdentityId, userId: 'u1', granteeId: result.granteeId, bindingKind: 'wallet', scope: null
        });
    });

    test('idempotent: updates the existing (userId, scope) row instead of inserting', async () => {
        // SELECT.one existing → a row, then UPDATE.
        const run = vi.fn().mockResolvedValueOnce({ ID: 'existing-1' }).mockResolvedValue(undefined);
        const { srv } = setup(run);
        const req = reqWithUser('u1', { bindingInput: PUBKEY });
        const result: any = await srv.handlers['registerGranteeIdentity'](req);

        expect(result.granteeIdentityId).toBe('existing-1');
        const queries = run.mock.calls.map(c => c[0]);
        expect(queries.some(q => q.UPDATE)).toBe(true);
        expect(queries.some(q => q.INSERT)).toBe(false);
    });
});

describe('submitContractCall: Bytes/Uint arg coercion reaches the submitter', () => {
    // The vault's bindDocument(document_id: Bytes<32>, payload_hash: Bytes<32>).
    const bindDocumentTypes: CircuitArgType[] = [
        { name: 'document_id', kind: 'Bytes', length: 32 },
        { name: 'payload_hash', kind: 'Bytes', length: 32 }
    ];

    function setup(doubles: Record<string, unknown> = {}) {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter, circuitArgTypesLoader: () => bindDocumentTypes, ...doubles });
        return { srv, submitter };
    }

    function callArgsOf(submitter: any) {
        return (submitter.call as Mock).mock.calls[0][0].args as unknown[];
    }

    test('Bytes<32> hex args reach the circuit as Uint8Array(32) (bindDocument)', async () => {
        const { srv, submitter } = setup();
        const documentId = '11'.repeat(32);
        const payloadHash = '22'.repeat(32);
        const req = fakeRequest({
            contractAddress: '0xC', circuit: 'bindDocument', contractName: 'x',
            sessionId: `bind-${Date.now()}`, args: JSON.stringify([documentId, payloadHash])
        });
        await srv.handlers['submitContractCall'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const args = callArgsOf(submitter);
        expect(args[0]).toBeInstanceOf(Uint8Array);
        expect((args[0] as Uint8Array).length).toBe(32);
        expect((args[0] as Uint8Array)[0]).toBe(0x11);
        expect((args[1] as Uint8Array)[0]).toBe(0x22);
    });

    test('attest becomes callable generically (real artifact introspection)', async () => {
        const VAULT_ZK = resolveContractPackage('@odatano/contract-attestation-vault', path.resolve(__dirname, '..', '..')).zkConfigPath;
        __clearArgTypeCacheForTests();
        // Use the REAL loader against the REAL attestation-vault artifact path.
        const { srv, submitter } = setup({
            circuitArgTypesLoader: undefined,
            resolveContractImpl: vi.fn(async () => ({ ...RESOLVED_CONTRACT_FIXTURE, zkConfigPath: VAULT_ZK }))
        });
        const req = fakeRequest({
            contractAddress: '0xVAULT', circuit: 'attest', contractName: 'attestation-vault',
            sessionId: `attest-${Date.now()}`, args: JSON.stringify(['aa'.repeat(32), 'bb'.repeat(32)])
        });
        await srv.handlers['submitContractCall'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const args = callArgsOf(submitter);
        expect(args[0]).toBeInstanceOf(Uint8Array);
        expect(args[1]).toBeInstanceOf(Uint8Array);
        expect((args[0] as Uint8Array).length).toBe(32);
    });

    test('Uint arg reaches the circuit as BigInt', async () => {
        const { srv, submitter } = setup({
            circuitArgTypesLoader: () => [{ name: 'level', kind: 'Uint', maxval: 255 }] as CircuitArgType[]
        });
        const req = fakeRequest({
            contractAddress: '0xC', circuit: 'setLevel', contractName: 'x',
            sessionId: `uint-${Date.now()}`, args: JSON.stringify([2])
        });
        await srv.handlers['submitContractCall'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(callArgsOf(submitter)[0]).toBe(2n);
    });

    test('invalid hex → 400, not a deep circuit error', async () => {
        const { srv } = setup();
        const req = fakeRequest({
            contractAddress: '0xC', circuit: 'bindDocument', contractName: 'x',
            sessionId: `badhex-${Date.now()}`, args: JSON.stringify(['zz'.repeat(32), '22'.repeat(32)])
        });
        await srv.handlers['submitContractCall'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 400, code: 'ARG_COERCION_FAILED', message: expect.stringMatching(/args\[0\].*hex/) }));
    });

    test('wrong byte length → 400', async () => {
        const { srv } = setup();
        const req = fakeRequest({
            contractAddress: '0xC', circuit: 'bindDocument', contractName: 'x',
            sessionId: `badlen-${Date.now()}`, args: JSON.stringify(['11'.repeat(16), '22'.repeat(32)])
        });
        await srv.handlers['submitContractCall'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 400, code: 'ARG_COERCION_FAILED', message: expect.stringMatching(/expected 32 bytes/) }));
    });

    test('strict: untagged arg with no circuit metadata → 400 (no silent passthrough)', async () => {
        // Loader returns undefined → no contract-info.json found for the circuit.
        const { srv } = setup({ circuitArgTypesLoader: () => undefined });
        const req = fakeRequest({
            contractAddress: '0xC', circuit: 'mystery', contractName: 'x',
            sessionId: `nometa-${Date.now()}`, args: JSON.stringify(['aa'.repeat(32)])
        });
        await srv.handlers['submitContractCall'](req);
        expect(req.reject).toHaveBeenCalledWith(expect.objectContaining({ status: 400, code: 'ARG_COERCION_FAILED', message: expect.stringMatching(/could not determine the circuit parameter type/) }));
    });

    test('strict: tagged values still work with no circuit metadata', async () => {
        const { srv, submitter } = setup({ circuitArgTypesLoader: () => undefined });
        const req = fakeRequest({
            contractAddress: '0xC', circuit: 'mystery', contractName: 'x',
            sessionId: `tagged-${Date.now()}`,
            args: JSON.stringify([{ $bytes: 'aa'.repeat(32) }, { $uint: '5' }])
        });
        await srv.handlers['submitContractCall'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const args = callArgsOf(submitter);
        expect(args[0]).toBeInstanceOf(Uint8Array);
        expect(args[1]).toBe(5n);
    });
});

describe('proveFieldPredicate', () => {
    const VALID_PAYLOAD = 'a'.repeat(64);
    const VALID_FIELD_KEY = 'f'.repeat(64);
    const VALID_ROOT = 'd'.repeat(64);
    const SIBLINGS = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
    const VALID_ARGS = () => ({
        payloadHash: VALID_PAYLOAD,
        fieldKey: VALID_FIELD_KEY,
        value: '47300',
        fieldSalt: 'f5'.repeat(32),
        contentRoot: VALID_ROOT,
        schemaId: 'ab'.repeat(32),
        siblings: SIBLINGS,
        dirs: [true, false, true, false],
        predicate: 'lessOrEqual',
        threshold: '50000',
        unit: 'kgCO2e/kWh',
        sessionId: `fieldpred-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test.each([
        [{ payloadHash: undefined }, /payloadHash is required/],
        [{ fieldKey: undefined }, /fieldKey is required/],
        [{ value: undefined }, /value is required/],
        [{ value: '' }, /value is required/],
        [{ value: '47.3' }, /value must be an integer/],
        [{ value: '-5' }, /value must be a non-negative integer/],
        [{ fieldSalt: undefined }, /^fieldSalt is required \(prepareDocumentProof returns it per field\)$/],
        [{ threshold: undefined }, /threshold is required/],
        [{ threshold: 'abc' }, /threshold must be an integer/],
        [{ threshold: '18446744073709551616' }, /threshold exceeds Uint<64>/],
        [{ threshold: 2 ** 53 }, /threshold is above 2\^53 as a JSON number/],
        [{ value: 2 ** 53 + 2 }, /value is above 2\^53 as a JSON number/],
        [{ value: '0x10' }, /value must be an integer \(decimal string\)/],
        [{ predicate: 'between' }, /lessOrEqual.*greaterOrEqual/],
        [{ siblings: SIBLINGS.slice(0, 2) }, /array of 4 hashes/],
        [{ dirs: [true] }, /array of 4 booleans/],
        [{ siblings: [...SIBLINGS.slice(0, 3), 'short'] }, /siblings entries must be 64 hex/],
        [{ dirs: [true, false, 'false', true] }, /dirs entries must be booleans/],
        [{ sessionId: undefined }, /sessionId is required/],
        [{ contractAddress: undefined }, /contractAddress is required/]
    ])('rejects %o', async (patch, msg) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), ...patch });
        await srv.handlers['proveFieldPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('is blocked on mainnet by default (403)', async () => {
        onMainnetByDefault();
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS());
        await srv.handlers['proveFieldPredicate'](req);
        expect(req.reject).toHaveBeenCalledWith(403, expect.stringMatching(/mainnet/i));
    });

    // A parent that runs a second time must find its step by the same command. A default expiry computed per run would differ.
    test('without validUntil the command carries a fixed expiry, so a second run builds the same steps', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
            const { srv } = setupHandlersWithDb({ submitterFactory: () => makeSuccessfulSubmitter() });
            await srv.handlers['proveFieldPredicate'](fakeRequest(VALID_ARGS()));
            const started = mockStartJob.mock.calls.at(-1)?.[0];
            const expected = Math.floor(Date.parse('2026-11-20T12:00:00Z') / 1000) + 365 * 24 * 60 * 60;
            expect(started.command.validUntil).toBe(expected);
            // The fingerprint holds the caller's expiry, not the default, so a retry later still matches the first job.
            expect(started.idempotencyPayload).toMatchObject({ validUntil: null, unit: VALID_ARGS().unit });
            await srv.handlers['proveFieldPredicate'](fakeRequest({ ...VALID_ARGS(), validUntil: '2027-01-01T00:00:00Z', unit: 'kWh' }));
            expect(mockStartJob.mock.calls.at(-1)?.[0].idempotencyPayload).toMatchObject({ validUntil: Date.parse('2027-01-01T00:00:00Z') / 1000, unit: 'kWh' });

            const stepsOfRun = async () => {
                childCommandLog.length = 0;
                const processor = processorOf('proveFieldPredicate', started.commandVersion);
                await processor({ ...started.command, artifactDigest: getArtifactGenerationDigest('attestation-vault') },
                    jobRow('job-rerun', { kind: 'proveFieldPredicate', sessionId: started.sessionId, requestedBy: 'test-user' }));
                return childCommandLog.map(c => c.command);
            };
            const first = await stepsOfRun();
            vi.setSystemTime(new Date('2026-11-20T13:00:00Z'));
            const second = await stepsOfRun();
            expect(first).toHaveLength(2);
            expect(second).toEqual(first);
            expect(first.at(-1).args.at(-1)).toBe(String(expected));
        } finally {
            vi.useRealTimers();
        }
    });

    test('happy path with contentRoot: INSERT + anchorContentRoot + proveFieldPredicate + UPDATE; value travels only as witness', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['proveFieldPredicate'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-proveFieldPredicate-test',
            status: 'pending',
            deduplicated: false,
            predicateAttestationId: expect.any(String)
        });

        // INSERT (row up-front) + UPDATE (inside work) = 2 db.run.
        expect(db.run).toHaveBeenCalledTimes(2);

        expect(submitter.call).toHaveBeenCalledTimes(2);
        const anchor = (submitter.call as Mock).mock.calls[0][0];
        const prove = (submitter.call as Mock).mock.calls[1][0];

        expect(anchor.circuit).toBe('anchorContentRoot');
        expect(anchor.args).toHaveLength(3); // payloadHash + contentRoot + schemaId bytes
        expect(anchor.merkleProof).toBeUndefined();

        expect(prove.circuit).toBe('proveFieldPredicate');
        // args: record key, fieldKey, threshold, op, valid until. Never the field value.
        expect(prove.args).toHaveLength(5);
        expect(prove.args[2]).toBe(50000n);
        expect(prove.args[3]).toBe(0n);
        // The value + inclusion path travel as witnesses only.
        expect(prove.merkleProof).toEqual({
            fieldValue: '47300',
            fieldSalt: 'f5'.repeat(32),
            siblings: SIBLINGS,
            dirs: [true, false, true, false]
        });
        // Exact per argument: the time-derived argument may contain the digits.
        const flatArgs = prove.args.map((a: unknown) => typeof a === 'bigint' ? a.toString() : a);
        expect(flatArgs).not.toContain('47300');
    });

    test('without contentRoot only proveFieldPredicate is submitted', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...VALID_ARGS(), contentRoot: undefined });

        await srv.handlers['proveFieldPredicate'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(submitter.call).toHaveBeenCalledTimes(1);
        expect((submitter.call as Mock).mock.calls[0][0].circuit).toBe('proveFieldPredicate');
    });

    test('persists the fieldKey lowercased, so the state check can compute the claim key again', async () => {
        const { srv, db } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), fieldKey: VALID_FIELD_KEY.toUpperCase() });
        await srv.handlers['proveFieldPredicate'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const inserted = (db.run as Mock).mock.calls[0][0];
        expect(JSON.stringify(inserted)).toContain(VALID_FIELD_KEY);
    });

    test('a proof step that finishes without a transaction hash fails the workflow', async () => {
        const submitter = makeSuccessfulSubmitter();
        (submitter.call as any).mockImplementation(async () => ({ submissionId: 'sub-2', contractAddress: '0xCONTRACT', status: 'included' }));
        const db = dbAnswering();
        setupHandlersWithDb({ submitterFactory: vi.fn(() => submitter) }, db);
        const processor = processorOf('proveFieldPredicate');
        await expect(processor({
            op: 'fieldPredicateWorkflow', predicateAttestationId: 'pa-nohash-1',
            payloadHash: 'aa'.repeat(32), attesterId: ATTESTER_ID, fieldKey: 'bb'.repeat(32),
            contractAddress: '0xV', contractName: 'attestation-vault',
            predicate: 'lessOrEqual', threshold: '42', opCode: 0, value: '41', salt: 'cc'.repeat(32),
            siblings: ['dd'.repeat(32), 'dd'.repeat(32), 'dd'.repeat(32), 'dd'.repeat(32)], dirs: [true, false, true, false],
            artifactDigest: getArtifactGenerationDigest('attestation-vault')
        }, {
            ID: 'job-nohash-parent', kind: 'proveFieldPredicate', sessionId: 'sess-nohash', requestedBy: 'test-user', commandVersion: 1
        } as any)).rejects.toThrow(/step 'proveFieldPredicate' of job job-nohash-parent finished without a transaction hash/);
        const provenWrites = db.run.mock.calls.filter(([q]) => JSON.stringify(q ?? null).includes('provenTxHash'));
        expect(provenWrites).toEqual([]);
    });
});

describe('proveClaims', () => {
    const VALID_PAYLOAD = 'a'.repeat(64);
    const VALID_ROOT = 'd'.repeat(64);
    const SIBLINGS = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
    const makeClaim = (n: number, patch: any = {}) => ({
        fieldKey: String(n).repeat(64).slice(0, 64),
        value: `${1000 + n}`,
        salt: 'f5'.repeat(32),
        siblings: SIBLINGS,
        dirs: [true, false, true, false],
        predicate: 'lessOrEqual',
        threshold: `${50000 + n}`,
        unit: 'kgCO2e/kWh',
        ...patch
    });
    const VALID_ARGS = (patch: any = {}) => ({
        payloadHash: VALID_PAYLOAD,
        contentRoot: VALID_ROOT,
        schemaId: 'ab'.repeat(32),
        claims: [makeClaim(1), makeClaim(2)],
        sessionId: `fieldpredbatch-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault',
        ...patch
    });

    test.each([
        [{ payloadHash: undefined }, /payloadHash is required/],
        [{ sessionId: undefined }, /sessionId is required/],
        [{ contractAddress: undefined }, /contractAddress is required/],
        [{ claims: undefined }, /claims is required/],
        [{ claims: [] }, /claims is required/],
        [{ claims: [makeClaim(1, { fieldKey: 'zz' })] }, /claims\[0\].fieldKey must be 64 hex/],
        [{ claims: [makeClaim(1, { fieldKey: undefined })] }, /^claims\[0\]\.fieldKey is required$/],
        [{ claims: [makeClaim(1, { salt: undefined })] }, /^claims\[0\]\.salt is required \(prepareDocumentProof returns it per field\)$/],
        [{ claims: [makeClaim(1, { salt: 'zz' })] }, /^claims\[0\]\.salt must be 64 hex chars \(32 bytes\)$/],
        [{ claims: [makeClaim(1), makeClaim(2, { value: '' })] }, /claims\[1\].value is required/],
        [{ claims: [makeClaim(1, { value: '47.3' })] }, /claims\[0\].value must be an integer/],
        [{ claims: [makeClaim(1, { value: '-5' })] }, /claims\[0\].value must be a non-negative integer/],
        [{ claims: [makeClaim(1, { threshold: 'abc' })] }, /claims\[0\].threshold must be an integer/],
        [{ claims: [makeClaim(1, { predicate: 'between' })] }, /claims\[0\].predicate must be 'lessOrEqual', 'greaterOrEqual', 'bytesEquality', 'setMembership', 'documentIntegrity' or 'documentDiff'/],
        [{ claims: [makeClaim(1, { siblings: SIBLINGS.slice(0, 2) })] }, /claims\[0\].siblings must be an array of 4 hashes/],
        [{ claims: [makeClaim(1, { siblings: [...SIBLINGS.slice(0, 3), 'short'] })] }, /claims\[0\].siblings entries must be 64 hex/],
        [{ claims: [makeClaim(1, { dirs: [true] })] }, /claims\[0\].dirs must be an array of 4 booleans/],
        [{ claims: [makeClaim(1, { dirs: [true, false, 'false', true] })] }, /claims\[0\].dirs entries must be booleans/]
    ])('rejects %o', async (patch, msg) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS(patch));
        await srv.handlers['proveClaims'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('caps at 8 claims without anchor and 7 with an in-batch contentRoot anchor', async () => {
        const { srv } = setupHandlersWithDb();
        const nine = Array.from({ length: 9 }, (_, i) => makeClaim(i + 1));
        const eight = Array.from({ length: 8 }, (_, i) => makeClaim(i + 1));

        const reqNine = fakeRequest(VALID_ARGS({ contentRoot: undefined, claims: nine }));
        await srv.handlers['proveClaims'](reqNine);
        expect(reqNine.reject).toHaveBeenCalledWith(400, expect.stringMatching(/at most 8 entries/));

        const reqEightWithAnchor = fakeRequest(VALID_ARGS({ claims: eight }));
        await srv.handlers['proveClaims'](reqEightWithAnchor);
        expect(reqEightWithAnchor.reject).toHaveBeenCalledWith(400, expect.stringMatching(/at most 7 entries.*anchor/));
    });

    test('is blocked on mainnet by default (403)', async () => {
        onMainnetByDefault();
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS());
        await srv.handlers['proveClaims'](req);
        expect(req.reject).toHaveBeenCalledWith(403, expect.stringMatching(/mainnet/i));
    });

    test('happy path: ONE callBatch with in-batch anchor first, per-call merkleProof on every proof, N row updates', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-proveClaims-test',
            status: 'pending',
            deduplicated: false,
            claims: expect.any(Array),
            droppedDuplicates: 0
        });
        const claims = result.claims;
        expect(claims).toHaveLength(2);
        for (const c of claims) {
            expect(c).toEqual({
                predicateAttestationId: expect.any(String),
                fieldKey: expect.stringMatching(HEX64_RE),
                predicate: 'lessOrEqual',
                threshold: expect.any(String),
                unit: 'kgCO2e/kWh',
                expectedDigest: null, setRoot: null, payloadHashB: null, allowedMask: null, k: null
            });
        }

        // Exactly ONE batch submission, never N single calls.
        expect(submitter.callBatch).toHaveBeenCalledTimes(1);
        expect((submitter as any).call).not.toHaveBeenCalled();
        const batchArgs = (submitter.callBatch as Mock).mock.calls[0][0];
        expect(batchArgs.calls).toHaveLength(3);

        // Anchor first (distinct entryPoint; segment ordering pins it ahead),
        // no witness proof on it.
        expect(batchArgs.calls[0].circuit).toBe('anchorContentRoot');
        expect(batchArgs.calls[0].args).toHaveLength(3);
        expect(batchArgs.calls[0].merkleProof).toBeUndefined();

        // Every proof call carries ITS OWN merkleProof; the value travels as
        // witness only, never as a circuit arg.
        for (const [i, call] of [batchArgs.calls[1], batchArgs.calls[2]].entries()) {
            expect(call.circuit).toBe('proveFieldPredicate');
            expect(call.args).toHaveLength(5);
            expect(call.args[2]).toBe(BigInt(50000 + i + 1));
            expect(call.args[3]).toBe(0n);
            expect(call.merkleProof).toEqual({
                fieldValue: `${1000 + i + 1}`,
                fieldSalt: 'f5'.repeat(32),
                siblings: SIBLINGS,
                dirs: [true, false, true, false]
            });
            const flatArgs = call.args.map((a: unknown) => typeof a === 'bigint' ? a.toString() : a);
            expect(flatArgs).not.toContain(`${1000 + i + 1}`);
        }

        // 1 up-front INSERT (both rows) + ONE bulk provenTxHash UPDATE (atomic
        // projection: partial proven-marking must be impossible).
        expect(db.run).toHaveBeenCalledTimes(2);
        const inserted = (db.run as Mock).mock.calls[0][0];
        expect(JSON.stringify(inserted)).toContain(VALID_PAYLOAD);
        const update = JSON.stringify((db.run as Mock).mock.calls[1][0]);
        for (const c of claims) expect(update).toContain(c.predicateAttestationId);
    });

    test('without contentRoot the batch contains only the proof calls', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS({ contentRoot: undefined }));

        await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const batchArgs = (submitter.callBatch as Mock).mock.calls[0][0];
        expect(batchArgs.calls.map((c: any) => c.circuit)).toEqual(['proveFieldPredicate', 'proveFieldPredicate']);
    });

    test('drops exact duplicate claim tuples and reports the count (idempotent on-chain inserts)', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const dupe = makeClaim(1);
        const req = fakeRequest(VALID_ARGS({ claims: [dupe, makeClaim(2), { ...dupe }] }));

        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.droppedDuplicates).toBe(1);
        expect(result.claims).toHaveLength(2);
        const batchArgs = (submitter.callBatch as Mock).mock.calls[0][0];
        // anchor + 2 unique proofs; the duplicate proved nothing extra.
        expect(batchArgs.calls).toHaveLength(3);
        const insertedEntries = JSON.stringify((db.run as Mock).mock.calls[0][0]);
        expect(insertedEntries.match(new RegExp(dupe.fieldKey, 'g'))).toHaveLength(1);
    });

    test('counts N claims against the prove class, not one action call; the env count applies at once', async () => {
        vi.stubEnv('NIGHTGATE_PROVE_RATE_LIMIT', '10');
        const { srv } = setupHandlersWithDb();
        const sessionId = `fieldpredbatch-rate-${Math.random().toString(36).slice(2)}`;
        const eight = Array.from({ length: 8 }, (_, i) => makeClaim(i + 1));

        const first = fakeRequest(VALID_ARGS({ contentRoot: undefined, claims: eight, sessionId }));
        await srv.handlers['proveClaims'](first);
        expect(first.reject).not.toHaveBeenCalled();

        // 8 of the 10 per hour consumed; a 3-claim follow-up must trip 429.
        const second = fakeRequest(VALID_ARGS({ contentRoot: undefined, claims: [makeClaim(11), makeClaim(12), makeClaim(13)], sessionId }));
        await srv.handlers['proveClaims'](second);
        expect(second.reject).toHaveBeenCalledWith(429, expect.stringMatching(/Rate limited/));

        // All-or-nothing: the rejected batch consumed NOTHING, so the 2
        // remaining slots are still available.
        const third = fakeRequest(VALID_ARGS({ contentRoot: undefined, claims: [makeClaim(14), makeClaim(15)], sessionId }));
        await srv.handlers['proveClaims'](third);
        expect(third.reject).not.toHaveBeenCalled();
    });
});

describe('proveFieldEquality', () => {
    const VALID_PAYLOAD = 'a'.repeat(64);
    const VALID_FIELD_KEY = 'f'.repeat(64);
    const VALID_ROOT = 'd'.repeat(64);
    const SIBLINGS = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
    const EXPECTED = 'c'.repeat(64);
    const VALID_ARGS = () => ({
        payloadHash: VALID_PAYLOAD,
        fieldKey: VALID_FIELD_KEY,
        expectedDigest: EXPECTED,
        fieldSalt: 'f5'.repeat(32),
        contentRoot: VALID_ROOT,
        schemaId: 'ab'.repeat(32),
        siblings: SIBLINGS,
        dirs: [true, false, true, false],
        sessionId: `fieldeq-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test.each([
        [{ payloadHash: undefined }, /payloadHash is required/],
        [{ expectedDigest: undefined }, /exactly one of expectedValue \/ expectedDigest/],
        [{ expectedValue: 'NMC811' }, /exactly one of expectedValue \/ expectedDigest/],
        [{ siblings: SIBLINGS.slice(0, 2) }, /array of 4 hashes/],
        [{ dirs: [true, false, 'false', true] }, /entries must be booleans/],
        [{ sessionId: undefined }, /sessionId is required/],
        [{ contractAddress: undefined }, /contractAddress is required/]
    ])('rejects %o', async (patch, msg) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), ...patch });
        await srv.handlers['proveFieldEquality'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('is blocked on mainnet by default (403)', async () => {
        onMainnetByDefault();
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS());
        await srv.handlers['proveFieldEquality'](req);
        expect(req.reject).toHaveBeenCalledWith(403, expect.stringMatching(/mainnet/i));
    });

    test('happy path: anchor + proveFieldEquality with the digest as a PUBLIC arg and a path-only bundle', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['proveFieldEquality'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-proveFieldEquality-test',
            status: 'pending',
            deduplicated: false,
            predicateAttestationId: expect.any(String)
        });

        expect(db.run).toHaveBeenCalledTimes(2); // INSERT + UPDATE
        const inserted = JSON.stringify((db.run as Mock).mock.calls[0][0]);
        expect(inserted).toContain('bytesEquality');
        expect(inserted).toContain(EXPECTED);

        expect(submitter.call).toHaveBeenCalledTimes(2);
        const prove = (submitter.call as Mock).mock.calls[1][0];
        expect(prove.circuit).toBe('proveFieldEquality');
        // args: record key, fieldKey, expectedDigest, valid until.
        expect(prove.args).toHaveLength(4);
        expect(Buffer.from(prove.args[2]).toString('hex')).toBe(EXPECTED);
        // Salted path bundle: no fieldValue, no fieldDigest, no setProof.
        expect(prove.merkleProof).toEqual({ fieldSalt: 'f5'.repeat(32), siblings: SIBLINGS, dirs: [true, false, true, false] });
    });

    test('digests a raw expectedValue server-side (exact string, no trimming)', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...VALID_ARGS(), expectedDigest: undefined, expectedValue: ' NMC811 ' });

        await srv.handlers['proveFieldEquality'](req);
        expect(req.reject).not.toHaveBeenCalled();
        const { blake2b256Hex } = await import('../../srv/submission/hashing.js');
        const digest = blake2b256Hex(' NMC811 ');
        const prove = (submitter.call as Mock).mock.calls[1][0];
        expect(Buffer.from(prove.args[2]).toString('hex')).toBe(digest);
        expect(JSON.stringify((db.run as Mock).mock.calls[0][0])).toContain(digest);
    });
});

/** Fake pure circuits for the allowedValues lane (set-root builder). */
const fakeSetPure = {
    leafHash: vi.fn(), nodeHash: (l: Uint8Array, r: Uint8Array) => {
        const out = new Uint8Array(32);
        for (let i = 0; i < 32; i++) out[i] = (l[i] ^ r[i]) ^ 0x5a;
        return out;
    },
    bytesLeafHash: vi.fn(),
    setLeafHash: (d: Uint8Array) => {
        const out = new Uint8Array(32);
        for (let i = 0; i < 32; i++) out[i] = d[i] ^ 0xa5;
        return out;
    }
} as any;

describe('proveFieldMembership', () => {
    const VALID_PAYLOAD = 'a'.repeat(64);
    const VALID_FIELD_KEY = 'f'.repeat(64);
    const SIBLINGS = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
    const SET_SIBLINGS = ['5'.repeat(64), '6'.repeat(64), '7'.repeat(64), '8'.repeat(64), '9'.repeat(64), 'a'.repeat(64)];
    const SET_ROOT = 'e'.repeat(64);
    const DIGEST = 'c'.repeat(64);
    const VALID_ARGS = () => ({
        payloadHash: VALID_PAYLOAD,
        fieldKey: VALID_FIELD_KEY,
        valueDigest: DIGEST,
        fieldSalt: 'f5'.repeat(32),
        setRoot: SET_ROOT,
        setSiblings: SET_SIBLINGS,
        setDirs: [true, false, true, false, true, false],
        siblings: SIBLINGS,
        dirs: [true, false, true, false],
        sessionId: `fieldmem-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    function setupMembership(doubles: Record<string, unknown> = {}) {
        return setupHandlersWithDb({ pureCircuitsLoader: vi.fn(async () => fakeSetPure), ...doubles });
    }

    test.each([
        [{ fieldKey: undefined }, /fieldKey is required/],
        [{ valueDigest: undefined }, /exactly one of value \/ valueDigest/],
        [{ value: 'EEA' }, /exactly one of value \/ valueDigest/],
        [{ allowedValues: ['EEA'] }, /not both/],
        // An empty list is a list, so it is refused next to a set and on its own.
        [{ allowedValues: [] }, /not both/],
        [{ allowedValues: [], setRoot: undefined, setSiblings: undefined, setDirs: undefined }, /^allowedValues must be a non-empty list of non-empty strings$/],
        [{ setRoot: undefined, setSiblings: undefined, setDirs: undefined }, /allowedValues or setRoot \+ setSiblings \+ setDirs is required/],
        [{ setSiblings: SET_SIBLINGS.slice(0, 3) }, /setSiblings must be an array of 6 hashes/],
        [{ setDirs: [true, false, 'false', true, false, true] }, /setDirs entries must be booleans/],
        [{ siblings: SIBLINGS.slice(0, 2) }, /array of 4 hashes/],
        [{ sessionId: undefined }, /sessionId is required/],
        [{ contractAddress: undefined }, /contractAddress is required/]
    ])('rejects %o', async (patch, msg) => {
        const { srv } = setupMembership();
        const req = fakeRequest({ ...VALID_ARGS(), ...patch });
        await srv.handlers['proveFieldMembership'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('happy path (precomputed set lane): proveFieldMembership with digest + both paths as witnesses only', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupMembership({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['proveFieldMembership'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-proveFieldMembership-test',
            status: 'pending',
            deduplicated: false,
            predicateAttestationId: expect.any(String)
        });

        const inserted = JSON.stringify((db.run as Mock).mock.calls[0][0]);
        expect(inserted).toContain('setMembership');
        expect(inserted).toContain(SET_ROOT);
        // The hidden digest is never persisted in the row.
        expect(inserted).not.toContain(DIGEST);

        expect(submitter.call).toHaveBeenCalledTimes(1); // no contentRoot -> proof only
        const prove = (submitter.call as Mock).mock.calls[0][0];
        expect(prove.circuit).toBe('proveFieldMembership');
        // args: record key, fieldKey, setRoot, valid until. Never the value digest.
        expect(prove.args).toHaveLength(4);
        expect(Buffer.from(prove.args[2]).toString('hex')).toBe(SET_ROOT);
        const flatArgs = JSON.stringify(prove.args, (_k, v) => typeof v === 'bigint' ? v.toString() : v);
        expect(flatArgs).not.toContain(DIGEST);
        expect(prove.merkleProof).toEqual({
            fieldDigest: DIGEST,
            fieldSalt: 'f5'.repeat(32),
            siblings: SIBLINGS,
            dirs: [true, false, true, false],
            setProof: { siblings: SET_SIBLINGS, dirs: [true, false, true, false, true, false] }
        });
    });

    test('allowedValues lane: builds the canonical set, rejects non-members BEFORE any job', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupMembership({ submitterFactory: () => submitter });
        const { blake2b256Hex } = await import('../../srv/submission/hashing.js');
        const { buildMembershipSet, membershipPathFor } = await import('../../srv/submission/set-root.js');

        const list = ['EEA', 'CH', 'NO'];
        const expected = membershipPathFor(list, blake2b256Hex('CH'), fakeSetPure)!;

        const ok = fakeRequest({
            ...VALID_ARGS(), valueDigest: undefined, value: 'CH',
            setRoot: undefined, setSiblings: undefined, setDirs: undefined,
            allowedValues: list
        });
        await srv.handlers['proveFieldMembership'](ok);
        expect(ok.reject).not.toHaveBeenCalled();
        const prove = (submitter.call as Mock).mock.calls[0][0];
        expect(Buffer.from(prove.args[2]).toString('hex')).toBe(buildMembershipSet(list, fakeSetPure).setRoot);
        expect(prove.merkleProof.setProof).toEqual({ siblings: expected.setSiblings, dirs: expected.setDirs });

        (db.run as Mock).mockClear();
        const notInList = fakeRequest({
            ...VALID_ARGS(), valueDigest: undefined, value: 'DE',
            setRoot: undefined, setSiblings: undefined, setDirs: undefined,
            allowedValues: list
        });
        await srv.handlers['proveFieldMembership'](notInList);
        expect(notInList.reject).toHaveBeenCalledWith(400, expect.stringMatching(/not in the allowed list/));
        expect(db.run).not.toHaveBeenCalled(); // no row, no job, no budget spent
    });
});

describe('proveClaims: mixed claim kinds', () => {
    const VALID_PAYLOAD = 'a'.repeat(64);
    const VALID_ROOT = 'd'.repeat(64);
    const SIBLINGS = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
    const SET_SIBLINGS = ['5'.repeat(64), '6'.repeat(64), '7'.repeat(64), '8'.repeat(64), '9'.repeat(64), 'a'.repeat(64)];
    const SET_ROOT = 'e'.repeat(64);
    const DIGEST = 'c'.repeat(64);
    const EXPECTED = 'b'.repeat(64);

    const numericClaim = {
        fieldKey: '1'.repeat(64), value: '1001', salt: 'f5'.repeat(32), siblings: SIBLINGS, dirs: [true, false, true, false],
        predicate: 'lessOrEqual', threshold: '50001', unit: 'kg'
    };
    const equalityClaim = {
        fieldKey: '2'.repeat(64), expectedDigest: EXPECTED, salt: 'f5'.repeat(32), siblings: SIBLINGS, dirs: [true, false, true, false],
        predicate: 'bytesEquality'
    };
    const membershipClaim = {
        fieldKey: '3'.repeat(64), valueDigest: DIGEST, salt: 'f5'.repeat(32),
        setRoot: SET_ROOT, setSiblings: SET_SIBLINGS, setDirs: [true, false, true, false, true, false],
        siblings: SIBLINGS, dirs: [true, false, true, false],
        predicate: 'setMembership'
    };

    const VALID_ARGS = (patch: any = {}) => ({
        payloadHash: VALID_PAYLOAD,
        contentRoot: VALID_ROOT,
        schemaId: 'ab'.repeat(32),
        claims: [numericClaim, equalityClaim, membershipClaim],
        sessionId: `mixedbatch-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault',
        ...patch
    });

    test.each([
        [{ claims: [{ ...equalityClaim, expectedDigest: undefined }] }, /claims\[0\]: pass exactly one of expectedValue \/ expectedDigest/],
        [{ claims: [{ ...membershipClaim, valueDigest: undefined }] }, /claims\[0\]: pass exactly one of value \/ valueDigest/],
        [{ claims: [{ ...membershipClaim, setRoot: undefined }] }, /claims\[0\]: allowedValues or setRoot \+ setSiblings \+ setDirs is required/],
        [{ claims: [{ ...membershipClaim, allowedValues: ['x'] }] }, /claims\[0\]: pass either allowedValues or setRoot/],
        [{ claims: [{ ...membershipClaim, setRoot: undefined, setSiblings: undefined, setDirs: undefined, allowedValues: [] }] }, /^claims\[0\]\.allowedValues must be a non-empty list of non-empty strings$/],
        [{ claims: [{ ...equalityClaim, expectedDigest: 'zz' }] }, /^claims\[0\]\.expectedDigest must be 64 hex chars \(32 bytes\)$/],
        [{ claims: [{ ...membershipClaim, setSiblings: SET_SIBLINGS.slice(0, 3) }] }, /claims\[0\].setSiblings must be an array of 6 hashes/],
        [{ claims: [{ ...numericClaim, predicate: 'between' }] }, /claims\[0\].predicate must be 'lessOrEqual', 'greaterOrEqual', 'bytesEquality', 'setMembership', 'documentIntegrity' or 'documentDiff'/]
    ])('rejects %o', async (patch, msg) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS(patch));
        await srv.handlers['proveClaims'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('one callBatch carries anchor + all three claim kinds with per-kind args and bundles', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.droppedDuplicates).toBe(0);
        const claims = result.claims;
        expect(claims.map((c: any) => c.predicate)).toEqual(['lessOrEqual', 'bytesEquality', 'setMembership']);
        expect(claims[1].expectedDigest).toBe(EXPECTED);
        expect(claims[2].setRoot).toBe(SET_ROOT);

        expect(submitter.callBatch).toHaveBeenCalledTimes(1);
        const batchArgs = (submitter.callBatch as Mock).mock.calls[0][0];
        expect(batchArgs.calls.map((c: any) => c.circuit)).toEqual([
            'anchorContentRoot', 'proveFieldPredicate', 'proveFieldEquality', 'proveFieldMembership'
        ]);

        const [, numeric, equality, membership] = batchArgs.calls;
        expect(numeric.args).toHaveLength(5);
        expect(numeric.merkleProof.fieldValue).toBe('1001');
        expect(equality.args).toHaveLength(4);
        expect(Buffer.from(equality.args[2]).toString('hex')).toBe(EXPECTED);
        expect(equality.merkleProof).toEqual({ fieldSalt: 'f5'.repeat(32), siblings: SIBLINGS, dirs: [true, false, true, false] });
        expect(membership.args).toHaveLength(4);
        expect(Buffer.from(membership.args[2]).toString('hex')).toBe(SET_ROOT);
        expect(membership.merkleProof).toEqual({
            fieldDigest: DIGEST, fieldSalt: 'f5'.repeat(32), siblings: SIBLINGS, dirs: [true, false, true, false],
            setProof: { siblings: SET_SIBLINGS, dirs: [true, false, true, false, true, false] }
        });
        // The membership digest never appears as a circuit arg anywhere.
        const allArgs = JSON.stringify(batchArgs.calls.map((c: any) => c.args), (_k, v) => typeof v === 'bigint' ? v.toString() : v);
        expect(allArgs).not.toContain(DIGEST);

        // 1 bulk INSERT + 1 bulk UPDATE, rows carry per-kind statement columns.
        expect(db.run).toHaveBeenCalledTimes(2);
        const inserted = JSON.stringify((db.run as Mock).mock.calls[0][0]);
        expect(inserted).toContain('bytesEquality');
        expect(inserted).toContain('setMembership');
        expect(inserted).toContain(EXPECTED);
        expect(inserted).toContain(SET_ROOT);
        expect(inserted).not.toContain(DIGEST);
    });

    test('only a numeric claim stores and answers its unit', async () => {
        const { srv, db } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS({ claims: [numericClaim, { ...equalityClaim, unit: 'kg' }, { ...membershipClaim, unit: 'kg' }] }));
        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.claims.map((c: any) => c.unit)).toEqual(['kg', null, null]);
        const rows = (db.run as Mock).mock.calls[0][0].INSERT.entries;
        expect(rows.map((r: any) => [r.predicate, r.unit])).toEqual([['lessOrEqual', 'kg'], ['bytesEquality', null], ['setMembership', null]]);
        expect(mockStartJob.mock.calls.at(-1)?.[0].command.claims.map((c: any) => c.unit)).toEqual(['kg', undefined, undefined]);
    });

    test('a claim with allowedValues carries the built set in its row, its answer and the stored command', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter, pureCircuitsLoader: vi.fn(async () => fakeSetPure) });
        const { blake2b256Hex } = await import('../../srv/submission/hashing.js');
        const { membershipPathFor } = await import('../../srv/submission/set-root.js');
        const list = ['EEA', 'CH', 'NO'];
        const expected = membershipPathFor(list, blake2b256Hex('CH'), fakeSetPure)!;
        const listClaim = {
            fieldKey: '3'.repeat(64), value: 'CH', allowedValues: list, salt: 'f5'.repeat(32),
            siblings: SIBLINGS, dirs: [true, false, true, false], predicate: 'setMembership'
        };

        const req = fakeRequest(VALID_ARGS({ claims: [numericClaim, listClaim] }));
        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.claims[1].setRoot).toBe(expected.setRoot);
        expect(JSON.stringify((db.run as Mock).mock.calls[0][0])).toContain(expected.setRoot);

        const stored = mockStartJob.mock.calls.at(-1)?.[0].command.claims;
        expect(stored[0]).toMatchObject({ predicate: 'lessOrEqual', unit: 'kg', opCode: 0 });
        expect(stored[1]).toEqual({
            predicateAttestationId: result.claims[1].predicateAttestationId, predicate: 'setMembership',
            fieldKey: '3'.repeat(64), salt: 'f5'.repeat(32), siblings: SIBLINGS, dirs: [true, false, true, false],
            valueDigest: blake2b256Hex('CH'), setRoot: expected.setRoot, setSiblings: expected.setSiblings, setDirs: expected.setDirs
        });
        const membership = (submitter.callBatch as Mock).mock.calls[0][0].calls[2];
        expect(membership.merkleProof.setProof).toEqual({ siblings: expected.setSiblings, dirs: expected.setDirs });

        (db.run as Mock).mockClear();
        const outside = fakeRequest(VALID_ARGS({ claims: [numericClaim, { ...listClaim, value: 'DE' }] }));
        await srv.handlers['proveClaims'](outside);
        expect(outside.reject).toHaveBeenCalledWith(400, 'claims[1]: value is not in the allowed list');
        expect(db.run).not.toHaveBeenCalled();
    });

    test('per-kind dedup tuples: equality dupes by expectedDigest, membership dupes by setRoot', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS({
            claims: [
                equalityClaim, { ...equalityClaim }, // exact dupe -> dropped
                membershipClaim, { ...membershipClaim, valueDigest: 'd'.repeat(64) } // same (fieldKey, setRoot) -> dropped
            ]
        }));

        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.droppedDuplicates).toBe(2);
        const batchArgs = (submitter.callBatch as Mock).mock.calls[0][0];
        expect(batchArgs.calls.map((c: any) => c.circuit)).toEqual([
            'anchorContentRoot', 'proveFieldEquality', 'proveFieldMembership'
        ]);
    });
});

// Shared cross-root fixtures: one schema, two openings.
const DOC_SCHEMA = [
    { fieldKey: 'c1'.repeat(32), kind: 0, scale: '1000' },
    { fieldKey: 'c2'.repeat(32), kind: 1, scale: '0' },
    ...Array.from({ length: 14 }, () => ({ fieldKey: 'ee'.repeat(32), kind: 2, scale: '0' }))
];
const DOC_OPENING_A = {
    saltSeed: '11'.repeat(32),
    slots: [
        { present: true, value: '47300' },
        { present: true, valueDigest: 'cd'.repeat(32) },
        ...Array.from({ length: 14 }, () => ({ present: false }))
    ]
};
const DOC_OPENING_B = {
    saltSeed: '22'.repeat(32),
    slots: [
        { present: true, value: '99000' },
        { present: false },
        ...Array.from({ length: 14 }, () => ({ present: false }))
    ]
};

describe('proveDocumentIntegrity', () => {
    const PAYLOAD_A = 'a'.repeat(64);
    const PAYLOAD_B = 'b'.repeat(64);
    const ROOT_A = 'd'.repeat(64);
    const ROOT_B = 'e'.repeat(64);
    const SCHEMA_ID = 'ab'.repeat(32);
    const VALID_ARGS = () => ({
        payloadHashA: PAYLOAD_A,
        payloadHashB: PAYLOAD_B,
        allowedMask: 5,
        schema: DOC_SCHEMA,
        openingA: DOC_OPENING_A,
        openingB: DOC_OPENING_B,
        contentRootA: ROOT_A,
        contentRootB: ROOT_B,
        schemaId: SCHEMA_ID,
        sessionId: `docinteg-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test.each([
        [{ payloadHashA: undefined }, /payloadHashA is required/],
        [{ payloadHashB: undefined }, /payloadHashB is required/],
        [{ payloadHashB: PAYLOAD_A.toUpperCase() }, /^payloadHashB must differ from payloadHashA$/],
        [{ allowedMask: undefined }, /allowedMask is required/],
        [{ allowedMask: -1 }, /0\.\.65535/],
        [{ allowedMask: 65536 }, /0\.\.65535/],
        [{ allowedMask: 1.5 }, /0\.\.65535/],
        [{ allowedMask: 0xffff }, /vacuous/],
        // DOC_SCHEMA has exactly 2 real slots (0, 1); mask 3 frees both.
        [{ allowedMask: 3 }, /frees every real \(non-padding\) schema slot/],
        [{ schema: DOC_SCHEMA.slice(0, 15) }, /exactly 16 slot descriptors/],
        [{ schema: [{ ...DOC_SCHEMA[0], kind: 9 }, ...DOC_SCHEMA.slice(1)] }, /kind must be 0/],
        [{ openingA: { ...DOC_OPENING_A, saltSeed: 'zz' } }, /saltSeed must be 64 hex/],
        [{ openingB: { ...DOC_OPENING_B, slots: [{ present: true }, ...DOC_OPENING_B.slots.slice(1)] } }, /present slot needs value or valueDigest/],
        [{ schemaId: undefined }, /schemaId is required when anchoring/],
        [{ sessionId: undefined }, /sessionId is required/],
        [{ contractAddress: undefined }, /contractAddress is required/]
    ])('rejects %o', async (patch, msg) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), ...patch });
        await srv.handlers['proveDocumentIntegrity'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('is blocked on mainnet by default (403)', async () => {
        onMainnetByDefault();
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS());
        await srv.handlers['proveDocumentIntegrity'](req);
        expect(req.reject).toHaveBeenCalledWith(403, expect.stringMatching(/mainnet/i));
    });

    test('happy path: both anchors then proveDocumentComparison (integrity mode) with mask vector + docPair openings', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['proveDocumentIntegrity'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-proveDocumentIntegrity-test',
            status: 'pending',
            deduplicated: false,
            predicateAttestationId: expect.any(String)
        });

        const inserted = JSON.stringify((db.run as Mock).mock.calls[0][0]);
        expect(inserted).toContain('documentIntegrity');
        expect(inserted).toContain(PAYLOAD_B);

        // anchor A, anchor B, then the proof.
        expect(submitter.call).toHaveBeenCalledTimes(3);
        const anchorA = (submitter.call as Mock).mock.calls[0][0];
        expect(anchorA.circuit).toBe('anchorContentRoot');
        expect(Buffer.from(anchorA.args[0]).toString('hex')).toBe(PAYLOAD_A);
        expect(Buffer.from(anchorA.args[1]).toString('hex')).toBe(ROOT_A);
        expect(Buffer.from(anchorA.args[2]).toString('hex')).toBe(SCHEMA_ID);
        const anchorB = (submitter.call as Mock).mock.calls[1][0];
        expect(Buffer.from(anchorB.args[0]).toString('hex')).toBe(PAYLOAD_B);
        expect(Buffer.from(anchorB.args[1]).toString('hex')).toBe(ROOT_B);
        expect(Buffer.from(anchorB.args[2]).toString('hex')).toBe(SCHEMA_ID);

        const prove = (submitter.call as Mock).mock.calls[2][0];
        expect(prove.circuit).toBe('proveDocumentComparison');
        // args: record key A, record key B, mode 0, allowed mask, unused k, valid until.
        expect(prove.args).toHaveLength(6);
        expect(Buffer.from(prove.args[0]).toString('hex')).toBe(await computeRecordKey(ATTESTER_ID, PAYLOAD_A));
        expect(Buffer.from(prove.args[1]).toString('hex')).toBe(await computeRecordKey(ATTESTER_ID, PAYLOAD_B));
        expect(prove.args[2]).toBe(0n);
        // Mask 5 = slots 0 and 2 allowed, expanded to the Vector<16, Boolean> arg.
        const mask = prove.args[3] as boolean[];
        expect(mask).toHaveLength(16);
        expect(mask[0]).toBe(true);
        expect(mask[1]).toBe(false);
        expect(mask[2]).toBe(true);
        expect(mask.filter(Boolean)).toHaveLength(2);
        expect(prove.args[4]).toBe(1n);
        // docPair bundle: shared schema + both openings; no inclusion path.
        expect(prove.merkleProof).toEqual({ docPair: { schema: DOC_SCHEMA, openingA: DOC_OPENING_A, openingB: DOC_OPENING_B } });
    });

    test('without content roots the proof is the only call', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest({ ...VALID_ARGS(), contentRootA: undefined, contentRootB: undefined });
        await srv.handlers['proveDocumentIntegrity'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(submitter.call).toHaveBeenCalledTimes(1);
        expect((submitter.call as Mock).mock.calls[0][0].circuit).toBe('proveDocumentComparison');
    });
});

describe('proveDocumentDiff', () => {
    const PAYLOAD_A = 'a'.repeat(64);
    const PAYLOAD_B = 'b'.repeat(64);
    const VALID_ARGS = () => ({
        payloadHashA: PAYLOAD_A,
        payloadHashB: PAYLOAD_B,
        k: 2,
        schema: DOC_SCHEMA,
        openingA: DOC_OPENING_A,
        openingB: DOC_OPENING_B,
        sessionId: `docdiff-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test.each([
        [{ payloadHashA: undefined }, /payloadHashA is required/],
        [{ payloadHashB: PAYLOAD_A }, /must differ/],
        [{ k: undefined }, /k is required/],
        [{ k: 0 }, /1\.\.16/],
        [{ k: 17 }, /1\.\.16/],
        [{ k: 1.5 }, /1\.\.16/],
        [{ schema: DOC_SCHEMA.slice(0, 15) }, /schema must be an array of exactly 16 slot descriptors/],
        [{ schema: [{ fieldKey: 'zz', kind: 0, scale: '1' }, ...DOC_SCHEMA.slice(1)] }, /fieldKey must be 64 hex/],
        [{ openingA: { ...DOC_OPENING_A, slots: DOC_OPENING_A.slots.slice(0, 15) } }, /openingA.slots must be an array of exactly 16/],
        [{ sessionId: undefined }, /sessionId is required/],
        [{ contractAddress: undefined }, /contractAddress is required/]
    ])('rejects %o', async (patch, msg) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest({ ...VALID_ARGS(), ...patch });
        await srv.handlers['proveDocumentDiff'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('happy path: proveDocumentComparison (diff mode) with k as BigInt and docPair openings; k lands in its own column', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS());

        const result: any = await srv.handlers['proveDocumentDiff'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result).toEqual({
            jobId: 'job-proveDocumentDiff-test',
            status: 'pending',
            deduplicated: false,
            predicateAttestationId: expect.any(String)
        });

        const inserted = JSON.stringify((db.run as Mock).mock.calls[0][0]);
        expect(inserted).toContain('documentDiff');
        expect(inserted).toContain(PAYLOAD_B);
        expect((db.run as Mock).mock.calls[0][0].INSERT.entries[0]).toMatchObject({ k: 2, threshold: null });

        expect(submitter.call).toHaveBeenCalledTimes(1);
        const prove = (submitter.call as Mock).mock.calls[0][0];
        expect(prove.circuit).toBe('proveDocumentComparison');
        // args: record key A, record key B, mode 1, unused mask, k, valid until.
        expect(prove.args).toHaveLength(6);
        expect(Buffer.from(prove.args[0]).toString('hex')).toBe(await computeRecordKey(ATTESTER_ID, PAYLOAD_A));
        expect(Buffer.from(prove.args[1]).toString('hex')).toBe(await computeRecordKey(ATTESTER_ID, PAYLOAD_B));
        expect(prove.args[2]).toBe(1n);
        expect((prove.args[3] as boolean[]).filter(Boolean)).toHaveLength(0);
        expect(prove.args[4]).toBe(2n);
        expect(prove.merkleProof).toEqual({ docPair: { schema: DOC_SCHEMA, openingA: DOC_OPENING_A, openingB: DOC_OPENING_B } });
    });
});

describe('proveClaims: cross-root document claims', () => {
    const PAYLOAD_A = 'a'.repeat(64);
    const PAYLOAD_B = 'b'.repeat(64);
    const FIELD_KEY = 'f'.repeat(64);
    const SIBLINGS = ['1'.repeat(64), '2'.repeat(64), '3'.repeat(64), '4'.repeat(64)];
    const integrityClaim = { predicate: 'documentIntegrity', payloadHashB: PAYLOAD_B, allowedMask: 1, schema: DOC_SCHEMA, openingA: DOC_OPENING_A, openingB: DOC_OPENING_B };
    const diffClaim = { predicate: 'documentDiff', payloadHashB: PAYLOAD_B, k: 1, schema: DOC_SCHEMA, openingA: DOC_OPENING_A, openingB: DOC_OPENING_B };
    const numericClaim = {
        fieldKey: FIELD_KEY, value: '1001', salt: 'f5'.repeat(32), siblings: SIBLINGS,
        dirs: [true, false, true, false], predicate: 'greaterOrEqual', threshold: '1000'
    };
    const VALID_ARGS = (claims: unknown[]) => ({
        payloadHash: PAYLOAD_A,
        claims: claims,
        sessionId: `docbatch-${Math.random().toString(36).slice(2)}`,
        contractAddress: '0xVAULT',
        contractName: 'attestation-vault'
    });

    test.each([
        [[{ ...integrityClaim, payloadHashB: undefined }], /^claims\[0\]\.payloadHashB is required$/],
        [[{ ...integrityClaim, payloadHashB: 'zz' }], /^claims\[0\]\.payloadHashB must be 64 hex chars \(32 bytes\)$/],
        [[{ ...integrityClaim, payloadHashB: PAYLOAD_A }], /^claims\[0\]\.payloadHashB must differ from payloadHash$/],
        [[{ ...integrityClaim, attesterIdB: 'zz' }], /^claims\[0\]\.attesterIdB must be 64 hex chars \(32 bytes\)$/],
        [[{ ...integrityClaim, allowedMask: null }], /^claims\[0\]\.allowedMask is required$/],
        [[{ ...integrityClaim, allowedMask: 65536 }], /^claims\[0\]\.allowedMask must be an integer in 0\.\.65535 \(packed 16-bit slot mask\)$/],
        [[{ ...integrityClaim, allowedMask: 0xffff }], /^claims\[0\]\.allowedMask frees every real \(non-padding\) schema slot; the claim would be vacuous$/],
        [[{ ...diffClaim, k: null }], /^claims\[0\]\.k is required$/],
        [[{ ...integrityClaim, schema: DOC_SCHEMA.slice(0, 15) }], /schema must be an array of exactly 16 slot descriptors/],
        [[{ ...diffClaim, k: 0 }], /k must be an integer in 1\.\.16/],
        [[{ ...diffClaim, openingB: { ...DOC_OPENING_B, slots: DOC_OPENING_B.slots.slice(0, 15) } }], /openingB.slots must be an array of exactly 16/],
        [[{ ...diffClaim, openingA: { ...DOC_OPENING_A, saltSeed: 'zz' } }], /saltSeed must be 64 hex/]
    ])('rejects %o', async (claims, msg) => {
        const { srv } = setupHandlersWithDb();
        const req = fakeRequest(VALID_ARGS(claims as unknown[]));
        await srv.handlers['proveClaims'](req);
        expect(req.reject).toHaveBeenCalledWith(400, expect.stringMatching(msg));
    });

    test('mixed batch: numeric + integrity + diff assemble one callBatch in claim order', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS([numericClaim, integrityClaim, diffClaim]));

        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.droppedDuplicates).toBe(0);
        const claims = result.claims;
        expect(claims).toHaveLength(3);
        expect(claims[1]).toMatchObject({ predicate: 'documentIntegrity', payloadHashB: PAYLOAD_B, allowedMask: 1 });
        expect(claims[2]).toMatchObject({ predicate: 'documentDiff', payloadHashB: PAYLOAD_B, k: 1 });

        expect(submitter.callBatch).toHaveBeenCalledTimes(1);
        const batch = (submitter.callBatch as Mock).mock.calls[0][0];
        expect(batch.calls.map((c: any) => c.circuit)).toEqual([
            'proveFieldPredicate', 'proveDocumentComparison', 'proveDocumentComparison'
        ]);
        const integ = batch.calls[1];
        expect(Buffer.from(integ.args[0]).toString('hex')).toBe(await computeRecordKey(ATTESTER_ID, PAYLOAD_A));
        expect(Buffer.from(integ.args[1]).toString('hex')).toBe(await computeRecordKey(ATTESTER_ID, PAYLOAD_B));
        expect(integ.args[2]).toBe(0n);
        const mask = integ.args[3] as boolean[];
        // mask 1 = slot 0 only (mask 3 would free BOTH real slots of the
        // 2-real-field DOC_SCHEMA and is rejected as vacuous).
        expect(mask.filter(Boolean)).toHaveLength(1);
        expect(mask[0]).toBe(true);
        expect(integ.merkleProof).toEqual({ docPair: { schema: DOC_SCHEMA, openingA: DOC_OPENING_A, openingB: DOC_OPENING_B } });
        const diff = batch.calls[2];
        expect(diff.args[2]).toBe(1n);
        expect(diff.args[4]).toBe(1n);
        expect(diff.merkleProof).toEqual({ docPair: { schema: DOC_SCHEMA, openingA: DOC_OPENING_A, openingB: DOC_OPENING_B } });

        // Rows: only the numeric claim has a threshold, only the diff a k; both document kinds carry payloadHashB.
        const rows: Array<Record<string, unknown>> = (db.run as Mock).mock.calls[0][0].INSERT.entries;
        expect(rows.map(r => [r.predicate, r.threshold, r.k])).toEqual([
            ['greaterOrEqual', '1000', null], ['documentIntegrity', null, null], ['documentDiff', null, 1]
        ]);
        const inserted = JSON.stringify((db.run as Mock).mock.calls[0][0]);
        expect(inserted).toContain('documentIntegrity');
        expect(inserted).toContain('documentDiff');
        expect(inserted).toContain(PAYLOAD_B);
    });

    test('dedup: duplicate integrity tuples (payloadHashB + mask) collapse; different k survives', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS([
            integrityClaim, { ...integrityClaim }, diffClaim, { ...diffClaim, k: 2 }
        ]));
        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.droppedDuplicates).toBe(1);
        const batch = (submitter.callBatch as Mock).mock.calls[0][0];
        expect(batch.calls.map((c: any) => c.circuit)).toEqual([
            'proveDocumentComparison', 'proveDocumentComparison', 'proveDocumentComparison'
        ]);
        expect(batch.calls.map((c: any) => c.args[2])).toEqual([0n, 1n, 1n]);
    });

    test('a comparison that names the batch attester as attesterIdB equals one that leaves it out', async () => {
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS([integrityClaim, { ...integrityClaim, attesterIdB: ATTESTER_ID.toUpperCase() }]));
        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.droppedDuplicates).toBe(1);
        expect((submitter.callBatch as Mock).mock.calls[0][0].calls).toHaveLength(1);
        // The row names the attester of document B, like the single actions do.
        const row = (db.run as Mock).mock.calls[0][0].INSERT.entries[0];
        expect(row).toMatchObject({ predicate: 'documentIntegrity', attesterIdB: ATTESTER_ID });
    });

    test('a comparison against another attester keeps that attester and stays a claim of its own', async () => {
        const OTHER = 'c7'.repeat(32);
        const submitter = makeSuccessfulSubmitter();
        const { srv, db } = setupHandlersWithDb({ submitterFactory: () => submitter });
        const req = fakeRequest(VALID_ARGS([integrityClaim, { ...integrityClaim, attesterIdB: OTHER }]));
        const result: any = await srv.handlers['proveClaims'](req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(result.droppedDuplicates).toBe(0);
        const rows = (db.run as Mock).mock.calls[0][0].INSERT.entries;
        expect(rows.map((r: any) => r.attesterIdB)).toEqual([ATTESTER_ID, OTHER]);
    });
});

describe('artifact-generation provenance', () => {

    it('workflow children INHERIT the parent artifactDigest (no re-stamp at child time)', async () => {
        childCommandLog.length = 0;
        const submitter = makeSuccessfulSubmitter();
        const db = dbAnswering();
        setupHandlersWithDb({ submitterFactory: vi.fn(() => submitter) }, db);
        const parentDigest = getArtifactGenerationDigest('attestation-vault');
        const processor = processorOf('proveFieldPredicate');
        await processor({
            op: 'fieldPredicateWorkflow', predicateAttestationId: 'pa-prov-1',
            payloadHash: 'aa'.repeat(32), attesterId: ATTESTER_ID, fieldKey: 'bb'.repeat(32),
            contractAddress: '0xV', contractName: 'attestation-vault',
            predicate: 'lessOrEqual', threshold: '42', opCode: 0,
            value: '41', salt: 'cc'.repeat(32),
            siblings: ['dd'.repeat(32), 'dd'.repeat(32), 'dd'.repeat(32), 'dd'.repeat(32)],
            dirs: [true, false, true, false],
            contentRoot: 'ee'.repeat(32), schemaId: 'ff'.repeat(32),
            artifactDigest: parentDigest
        }, {
            ID: 'job-prov-parent', kind: 'proveFieldPredicate',
            sessionId: 'sess-prov', requestedBy: 'test-user', commandVersion: 1
        } as any);
        // anchorContentRoot child + proveFieldPredicate child, both carrying
        // the PARENT's digest as passed by the handler (not re-stamped).
        expect(childCommandLog.length).toBe(2);
        for (const entry of childCommandLog) {
            expect(entry.command.artifactDigest).toBe(parentDigest);
        }
    });

    it('a landed transaction is recorded although its contract name points to another build or to none', async () => {
        const { db } = setupHandlersWithDb();
        const evidence = evidenceOf({ txHash: '0xtx', contractAddress: '0xNEW', finalizedAt: '2026-08-16T00:00:00Z' });
        const otherBuild = { contractName: 'attestation-vault', artifactDigest: 'ff'.repeat(32) };
        await expect(runFinalizer(finalizerOf('anchorDocument'), {
            op: 'anchorDocument', anchorId: 'doc-prov-1', payloadHash: 'aa'.repeat(32), metadataHash: 'bb'.repeat(32), contractAddress: '0xV', ...otherBuild
        }, jobRow('job-prov-r1', { kind: 'anchorDocument' }), evidence, db)).resolves.toMatchObject({ anchorId: 'doc-prov-1', txHash: '0xtx' });
        expect(JSON.stringify(db.run.mock.calls)).toContain('doc-prov-1');
        await expect(runFinalizer(finalizerOf('deployContract'), { op: 'deploy', contractName: 'no-longer-registered', artifactDigest: 'ff'.repeat(32) },
            jobRow('job-prov-r2', { kind: 'deployContract' }), evidence, db)).resolves.toMatchObject({ contractAddress: '0xNEW', txHash: '0xtx' });
    });

    it('a landed revoke is recorded, and only its reindex is refused for another build', async () => {
        const disclosureReindexer = vi.fn();
        const { db } = setupHandlersWithDb({
            disclosureReindexer,
            resolveContractImpl: vi.fn(async () => { throw new NightgateError('ARTIFACT_GENERATION_MISMATCH', 'another build'); })
        });
        await expect(runFinalizer(finalizerOf('revokeDisclosure'), {
            op: 'revokeDisclosure', payloadHash: 'aa'.repeat(32), attesterId: 'cc'.repeat(32), grantee: 'dd'.repeat(32), contractAddress: '0xV',
            contractName: 'attestation-vault', artifactDigest: 'ff'.repeat(32)
        }, jobRow('job-prov-r3', { kind: 'revokeDisclosure' }), evidenceOf({ txHash: '0xrevoke' }), db)).rejects.toThrow(/run reindexDisclosures: another build/);
        expect(JSON.stringify(db.run.mock.calls)).toContain('0xrevoke');
        expect(disclosureReindexer).not.toHaveBeenCalled();
    });

    it('a queued contract job whose build changed ends with ARTIFACT_GENERATION_MISMATCH and sends nothing', async () => {
        const submitter = makeSuccessfulSubmitter();
        setupHandlersWithDb({ submitterFactory: vi.fn(() => submitter) }, dbAnswering());
        const command = {
            op: 'anchorDocument', anchorId: 'doc-prov-2', payloadHash: 'aa'.repeat(32), metadataHash: 'bb'.repeat(32),
            contractAddress: '0xV', contractName: 'attestation-vault', artifactDigest: 'ff'.repeat(32)
        };
        const failure = await processorOf('anchorDocument')(command, jobRow('job-prov-e1', { kind: 'anchorDocument' })).catch((e: unknown) => e);
        expect(failure).toMatchObject({ code: 'ARTIFACT_GENERATION_MISMATCH', message: expect.stringMatching(/Persisted 'anchorDocument' command of job job-prov-e1/) });
        expect(classifySubmissionError(failure, 'preprod')).toMatchObject({ code: 'ARTIFACT_GENERATION_MISMATCH' });
        for (const send of [submitter.deploy, submitter.call, submitter.callBatch]) expect(send).not.toHaveBeenCalled();
    });
});

describe('a contract job settled from the chain gets the result of a normal run', () => {
    const VAULT = '0xVAULT';
    // The digest is read when the test runs, after the contracts are registered.
    const vault = { contractAddress: VAULT, contractName: 'attestation-vault' };
    const cases: Array<{ kind: string; command: Record<string, unknown>; circuits: string[] }> = [
        { kind: 'deployContract', command: { op: 'deploy', contractName: 'attestation-vault' }, circuits: ['<deploy>'] },
        { kind: 'submitContractCall', command: { op: 'call', circuit: 'attest', args: [], ...vault }, circuits: ['attest'] },
        { kind: 'submitContractCallBatch', command: { op: 'callBatch', calls: [{ circuit: 'attest', args: [] }, { circuit: 'bindDocument', args: [] }], ...vault }, circuits: ['attest', 'bindDocument'] },
        { kind: 'anchorDocument', command: { op: 'anchorDocument', anchorId: 'doc-p', payloadHash: 'a'.repeat(64), metadataHash: 'b'.repeat(64), ...vault }, circuits: ['attest'] },
        { kind: 'grantDisclosure', command: { op: 'grantDisclosure', disclosureGrantId: 'grant-p', payloadHash: 'a'.repeat(64), grantee: 'b'.repeat(64), level: 2, ...vault }, circuits: ['grantDisclosure'] },
        { kind: 'revokeDisclosure', command: { op: 'revokeDisclosure', payloadHash: 'a'.repeat(64), grantee: 'b'.repeat(64), ...vault }, circuits: ['revokeDisclosure'] },
        { kind: 'registerDocument', command: { op: 'registerDocument', documentId: 'c'.repeat(64), ownerId: 'd'.repeat(64), ...vault }, circuits: ['registerDocument'] },
        { kind: 'retractAttestation', command: { op: 'retract', mode: 0, key: 'e'.repeat(64), ...vault }, circuits: ['retract'] },
        { kind: 'purgeExpired', command: { op: 'retract', mode: 1, key: 'f'.repeat(64), ...vault }, circuits: ['retract'] }
    ];
    afterEach(() => { vi.useRealTimers(); });

    test.each(cases)('$kind', async ({ kind, command: partial, circuits }) => {
        const command = { ...partial, artifactDigest: getArtifactGenerationDigest('attestation-vault') };
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
        const landed = { submissionId: 'sub-p', txId: '00p'.padEnd(64, '0'), txHash: 'ab'.repeat(32), contractAddress: VAULT, status: 'included' as const, blockHeight: 7 };
        const submitter = {
            deploy: vi.fn(async () => landed),
            call: vi.fn(async () => landed),
            callBatch: vi.fn(async (args: any) => ({ ...landed, circuits: args.calls.map((c: any) => c.circuit) }))
        } as unknown as TransactionSubmitter;
        const { db } = setupHandlersWithDb({ submitterFactory: () => submitter, circuitArgTypesLoader: () => undefined });
        const job = jobRow('job-p', { kind, sessionId: 's', requestedBy: 'u', submissionId: 'sub-p', txId: landed.txId });
        const executed = await processorOf(kind)(command, job) as Record<string, unknown>;

        const attempt = { ID: 'sub-p', contractAddress: VAULT, submitIntentData: JSON.stringify({ channel: 'bound', circuits, contractAddress: VAULT }) };
        const finalized = await runFinalizer(finalizerOf(kind), command, job, evidenceFromAttempt(job, attempt, { blockHeight: 7, txHash: landed.txHash }), db);
        // The attempt row is final by then. Every other field is the same.
        expect(finalized).toEqual('status' in executed ? { ...executed, status: 'finalized' } : executed);
    });
});
