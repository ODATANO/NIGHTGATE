/** grantDisclosure on an existing grant: the confirmed `level` controls reads, so it rises only after the chain accepted the change,
 *  and nothing is written for a caller who does not hold the session. The handler, executor and finalizer run on the in-memory database. */
import cds from '@sap/cds';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { StartJobArgs } from '../../srv/submission/background-jobs';

const admitted = vi.hoisted(() => [] as StartJobArgs<unknown>[]);
const admissionFailure = vi.hoisted(() => ({ error: null as Error | null }));

vi.mock('../../srv/submission/background-jobs', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../srv/submission/background-jobs')>();
    return {
        ...original,
        // Admission only: the job is recorded, never executed, so the row can
        // be inspected in the admitted state; the executor and the finalizer
        // are driven explicitly below.
        startJob: async (args: StartJobArgs<unknown>) => {
            if (admissionFailure.error) throw admissionFailure.error;
            admitted.push(args);
            return { jobId: `job-${admitted.length}`, status: 'pending' as const };
        },
        ...(await vi.importActual<typeof import('../fixtures/job-registrations')>('../fixtures/job-registrations')).jobRegistrations
    };
});

import { registerSubmissionHandlers } from '../../srv/submission/handlers';
import { SessionNotFoundError } from '../../srv/submission/wallet-material-factory';
import { registerContract, unregisterContract, getArtifactGenerationDigest } from '../../srv/submission/contract-registry';
import { evidenceOf, runFinalizer } from '../fixtures/run-finalizer';
import { jobRow } from '../fixtures/job-rows';
import { DisclosureGrants, type DisclosureGrant } from '#cds-models/midnight';
import type { grantDisclosure } from '#cds-models/NightgateService';
import type { TransactionSubmitter } from '../../srv/submission/TransactionSubmitter';
import { finalizerOf, processorOf } from '../fixtures/job-registrations';
import { fakeService, type FakeHandler } from '../fixtures/fake-request';

cds.test(__dirname + '/../..');

const OWNER = 'grant-owner';
const SESSION = 'grant-session';
const CONTRACT = 'c'.repeat(64);
const PAYLOAD = 'a'.repeat(64);
const GRANTEE = 'b'.repeat(64);
const ATTESTER = 'e'.repeat(64);
const VAULT = 'attestation-vault';

let db: cds.DatabaseService;
let handlers: Record<string, FakeHandler>;
let submitterBehaviour: { call: () => Promise<{ txHash: string }> };
type GrantAnswer = NonNullable<Awaited<typeof grantDisclosure.__returns>>;

function walletMaterial() {
    return { accountId: 'acct', privateStoragePasswordProvider: () => '0123456789ABCDEFG', ensureFacade: async () => {} };
}

function resolvedContract() {
    return {
        compiledContract: {},
        privateStateId: 'demo',
        zkConfigPath: path.resolve(__dirname, '../fixtures'),
        artifactPath: path.resolve(__dirname, '../fixtures/fake-vault-artifact.mjs'),
        artifactDigest: getArtifactGenerationDigest(VAULT)
    };
}

function makeReq(user: string, level: number) {
    const req = new cds.Request({
        event: 'grantDisclosure',
        data: { payloadHash: PAYLOAD, grantee: GRANTEE, level, sessionId: SESSION, contractAddress: CONTRACT }
    });
    req.user = new cds.User(user);
    return req;
}

function grantCommand(disclosureGrantId: string, level: number) {
    return {
        op: 'grantDisclosure', disclosureGrantId, payloadHash: PAYLOAD, attesterId: ATTESTER, grantee: GRANTEE, level,
        contractAddress: CONTRACT, contractName: VAULT, artifactDigest: getArtifactGenerationDigest(VAULT)
    };
}

async function seedActiveGrant(level: number): Promise<string> {
    const ID = cds.utils.uuid();
    const now = new Date().toISOString();
    await db.run(cds.ql.INSERT.into(DisclosureGrants).entries({
        ID, contractAddress: CONTRACT, payloadHash: PAYLOAD, attesterId: ATTESTER, grantee: GRANTEE, level, pendingLevel: null,
        grantedTxHash: '0x01', revokedTxHash: null, isActive: true, createdAt: now, modifiedAt: now
    }));
    return ID;
}

async function grantRow(ID: string): Promise<DisclosureGrant> {
    const row = await db.run(cds.ql.SELECT.one.from(DisclosureGrants).where({ ID }));
    assert(row, `no grant ${ID}`);
    return row;
}

beforeAll(async () => {
    await cds.connect.to('db');
    db = cds.db;
    registerContract(VAULT, {
        artifactPath: path.resolve(__dirname, '../fixtures/fake-vault-artifact.mjs'),
        privateStateId: 'test',
        zkConfigPath: path.resolve(__dirname, '../fixtures')
    });
    const srv = fakeService();
    handlers = srv.handlers;
    registerSubmissionHandlers(srv, db, {
        resolveContractImpl: async () => resolvedContract(),
        attesterIdResolver: async () => ATTESTER,
        walletMaterialFactory: async ({ sessionId, expectedUserId }) => {
            if (expectedUserId !== OWNER) throw new SessionNotFoundError(sessionId);
            return walletMaterial();
        },
        submitterFactory: () => ({ call: () => submitterBehaviour.call() }) as unknown as TransactionSubmitter,
        disclosureReindexer: async () => ({ indexed: 0, deactivated: 0, snapshotHeight: null })
    });
});

afterAll(() => {
    unregisterContract(VAULT);
});

beforeEach(async () => {
    admitted.length = 0;
    admissionFailure.error = null;
    submitterBehaviour = { call: async () => ({ txHash: '0xincluded' }) };
    await db.run(cds.ql.DELETE.from(DisclosureGrants));
});

describe('level request on an existing active grant', () => {
    test('keeps the confirmed level until the finalizer sees the inclusion', async () => {
        const ID = await seedActiveGrant(1);

        const result: GrantAnswer = await handlers.grantDisclosure(makeReq(OWNER, 2));
        expect(result).toMatchObject({ status: 'pending', disclosureGrantId: ID });
        expect(admitted).toHaveLength(1);

        const pending = await grantRow(ID);
        expect(pending).toMatchObject({ level: 1, pendingLevel: 2, isActive: true });

        await runFinalizer(finalizerOf('grantDisclosure'), grantCommand(ID, 2), jobRow('job-1', { kind: 'grantDisclosure' }),
            evidenceOf({ txHash: '0xincluded', contractAddress: CONTRACT, blockHeight: 0 }), db);

        const confirmed = await grantRow(ID);
        expect(confirmed).toMatchObject({ level: 2, pendingLevel: null, grantedTxHash: '0xincluded', isActive: true });
    });

    test('a refused submission drops the request and leaves the confirmed level', async () => {
        const ID = await seedActiveGrant(1);
        await handlers.grantDisclosure(makeReq(OWNER, 2));
        expect(await grantRow(ID)).toMatchObject({ level: 1, pendingLevel: 2 });

        submitterBehaviour = { call: async () => { throw new Error('not attester'); } };
        await expect(processorOf('grantDisclosure')(grantCommand(ID, 2), jobRow('job-1', { kind: 'grantDisclosure', sessionId: SESSION, requestedBy: OWNER })))
            .rejects.toThrow(/not attester/);

        expect(await grantRow(ID)).toMatchObject({ level: 1, pendingLevel: null, isActive: true });
    });

    test('a caller who does not hold the session is refused and the row is untouched', async () => {
        const ID = await seedActiveGrant(1);
        const before = await grantRow(ID);

        await expect(handlers.grantDisclosure(makeReq('someone-else', 2))).rejects.toSatisfy((err) =>
            err.status === 404 && err.code === 'SESSION_NOT_FOUND');

        expect(admitted).toHaveLength(0);
        const after = await grantRow(ID);
        expect(after).toMatchObject({ level: 1, pendingLevel: null, isActive: true, modifiedAt: before.modifiedAt });
    });

    test('a failed admission leaves no request behind', async () => {
        const ID = await seedActiveGrant(1);
        admissionFailure.error = new Error('queue full');

        await expect(handlers.grantDisclosure(makeReq(OWNER, 2))).rejects.toThrow();

        expect(await grantRow(ID)).toMatchObject({ level: 1, pendingLevel: null });
    });

    test('a failed admission keeps the pending level of a request that is still running', async () => {
        const ID = await seedActiveGrant(0);
        await handlers.grantDisclosure(makeReq(OWNER, 1));
        expect(await grantRow(ID)).toMatchObject({ level: 0, pendingLevel: 1 });

        admissionFailure.error = new Error('queue full');
        await expect(handlers.grantDisclosure(makeReq(OWNER, 2))).rejects.toThrow();

        expect(await grantRow(ID)).toMatchObject({ level: 0, pendingLevel: 1 });
    });

    test('a new grant starts inactive and a failed admission removes it again', async () => {
        admissionFailure.error = new Error('queue full');
        await expect(handlers.grantDisclosure(makeReq(OWNER, 2))).rejects.toThrow();
        const rows = await db.run(cds.ql.SELECT.from(DisclosureGrants).where({ contractAddress: CONTRACT }));
        expect(rows).toHaveLength(0);

        admissionFailure.error = null;
        const result: GrantAnswer = await handlers.grantDisclosure(makeReq(OWNER, 2));
        assert(result.disclosureGrantId);
        expect(await grantRow(result.disclosureGrantId)).toMatchObject({ level: 2, pendingLevel: null, isActive: false, userId: OWNER, sessionId: SESSION });
    });

    test('a row read from the chain gets the caller as owner on the first request; a row with an owner keeps it', async () => {
        const fromChain = await seedActiveGrant(1);
        expect(await grantRow(fromChain)).toMatchObject({ userId: null, sessionId: null });
        await handlers.grantDisclosure(makeReq(OWNER, 2));
        expect(await grantRow(fromChain)).toMatchObject({ userId: OWNER, sessionId: SESSION, pendingLevel: 2 });

        await db.run(cds.ql.UPDATE.entity(DisclosureGrants).set({ userId: 'first-owner', sessionId: null }).where({ ID: fromChain }));
        await handlers.grantDisclosure(makeReq(OWNER, 1));
        expect(await grantRow(fromChain)).toMatchObject({ userId: 'first-owner', sessionId: null });
    });
});

describe('retracting an attestation (mode 0) ends its disclosure grants', () => {
    const retractCommand = () => ({
        op: 'retract', mode: 0, key: PAYLOAD, attesterId: ATTESTER, contractAddress: CONTRACT,
        contractName: VAULT, artifactDigest: getArtifactGenerationDigest(VAULT)
    });

    test('the executor marks the grants inactive with the retract transaction', async () => {
        const ID = await seedActiveGrant(1);
        submitterBehaviour = { call: async () => ({ txHash: 'ab'.repeat(32) }) };
        await processorOf('retractAttestation')(retractCommand(), jobRow('job-r', { kind: 'retractAttestation', sessionId: SESSION, requestedBy: OWNER }));
        expect(await grantRow(ID)).toMatchObject({ isActive: false, revokedTxHash: 'ab'.repeat(32) });
    });

    test('the reconciliation finalizer does the same for a landed retract', async () => {
        const ID = await seedActiveGrant(1);
        await runFinalizer(finalizerOf('retractAttestation'), retractCommand(), jobRow('job-r', { kind: 'retractAttestation' }),
            evidenceOf({ txHash: 'cd'.repeat(32), contractAddress: CONTRACT, blockHeight: 0 }), db);
        expect(await grantRow(ID)).toMatchObject({ isActive: false, revokedTxHash: 'cd'.repeat(32) });
    });
});
