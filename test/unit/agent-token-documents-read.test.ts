/** Reads under an agent token over HTTP, booted with the image's transport auth. A token sees only the Documents rows of its
 *  session, the bound read functions of the chain entities and the jobs of its grant. Other entities answer 403.
 *  The operator's own reads are unchanged. */

import cds from '@sap/cds';
import { basicLogin, useBasicAuth } from '../fixtures/basic-auth';
import { hashAgentToken } from '../../srv/sessions/agent-grants';
import crypto from 'node:crypto';
import { jobRows } from '../fixtures/job-rows';
import { AgentGrants, Documents, PredicateAttestations, DisclosureGrants, BackgroundJobs, type BackgroundJob, type PredicateAttestation } from '#cds-models/midnight';
import { PLATFORM_POOL_SENTINEL } from '../../srv/submission/sponsor-pool';
import { seedBlock } from '../fixtures/chain-rows';

useBasicAuth({ 'operator-docs': { password: 'op-secret', roles: [] } });

const cap = cds.test(__dirname + '/../..');

const API = '/odata/v4/midnight';
const TOKEN = 'ngat_' + 'c'.repeat(64);
const OPERATOR = 'operator-docs';
const SESSION = 'a1a1a1a1-0000-4000-8000-000000000001';
const OTHER_SESSION = 'a1a1a1a1-0000-4000-8000-000000000002';
const GRANT = 'a1a1a1a1-0000-4000-8000-00000000000a';

async function get(url: string, headers: Record<string, string>) {
    return cap.axios.get(`${API}/${url}`, { headers, validateStatus: () => true });
}

const asToken = { 'x-agent-token': TOKEN };
const asOperator = basicLogin('operator-docs', 'op-secret');

describe('agent token reads over HTTP', () => {
    beforeAll(async () => {
        const db = await cds.connect.to('db');
        const now = new Date().toISOString();
        await db.run(cds.ql.INSERT.into(AgentGrants).entries({
            ID: GRANT, userId: OPERATOR, sessionId: SESSION, tokenHash: hashAgentToken(TOKEN),
            allowedActions: JSON.stringify(['anchorDocument']), isActive: true, createdAt: now, modifiedAt: now
        }));
        const doc = (id: string, sessionId: string | null, storageRef: string) => ({
            ID: id, userId: OPERATOR, payloadHash: crypto.createHash('sha256').update(id).digest('hex'), storageRef, sessionId,
            contractAddress: 'b'.repeat(64), createdAt: now, modifiedAt: now
        });
        await db.run(cds.ql.INSERT.into(Documents).entries([
            doc('11111111-1111-4111-8111-111111111111', SESSION, 's3://private/own-session'),
            doc('22222222-2222-4222-8222-222222222222', OTHER_SESSION, 's3://private/other-session'),
            doc('33333333-3333-4333-8333-333333333333', null, 's3://private/legacy-row')
        ]));
    });

    it('a token sees only the Documents of its own session', async () => {
        const res = await get('Documents', asToken);
        expect(res.status).toBe(200);
        const refs = res.data.value.map((r: any) => r.storageRef).sort();
        expect(refs).toEqual(['s3://private/own-session']);
    });

    it('a token sees only the proofs and disclosure grants of its own session', async () => {
        const db = await cds.connect.to('db');
        const now = new Date().toISOString();
        const owned = (n: number, sessionId: string | null) => ({
            ID: `44444444-4444-4444-8444-44444444444${n}`, userId: OPERATOR, sessionId,
            payloadHash: 'ab'.repeat(32), contractAddress: 'b'.repeat(64), createdAt: now, modifiedAt: now
        });
        await db.run(cds.ql.INSERT.into(PredicateAttestations).entries(
            [owned(1, SESSION), owned(2, OTHER_SESSION), owned(3, null)].map((r): Partial<PredicateAttestation> => ({ ...r, predicate: 'greaterOrEqual', op: 1, threshold: '7' }))));
        await db.run(cds.ql.INSERT.into(DisclosureGrants).entries(
            [owned(1, SESSION), owned(2, OTHER_SESSION), owned(3, null)].map((r, i) => ({ ...r, grantee: String(i).repeat(64), level: 1 }))));
        for (const entity of ['PredicateAttestations', 'DisclosureGrants']) {
            const res = await get(entity, asToken);
            expect(res.status).toBe(200);
            expect(res.data.value.map((r: any) => r.ID)).toEqual(['44444444-4444-4444-8444-444444444441']);
            const own = await get(entity, asOperator);
            expect(own.data.value).toHaveLength(3);
        }
    });

    it('a token reads the chain entities and calls their bound read functions', async () => {
        const db = await cds.connect.to('db');
        await seedBlock(db, 7, { hash: 'a'.repeat(64) });
        const newest = await get('Blocks?$orderby=height%20desc&$top=1', asToken);
        expect(newest.status).toBe(200);
        expect(String(newest.data.value[0].height)).toBe('7');
        const holders = await get('NightBalances?$orderby=balance%20desc&$top=5', asToken);
        expect(holders.status).toBe(200);
        const byHash = await get(`Transactions/byHash(hash='${'b'.repeat(64)}')`, asToken);
        expect(byHash.status).toBe(200);
    });

    it('the grant lets a token call every bound read function, which then answers for itself', async () => {
        vi.stubEnv('NIGHTGATE_INDEXER_HTTP_URL', 'http://indexer.local/api/v4/graphql');
        // The booted service calls the module's export, so a spy keeps these reads off the network.
        const supplement: typeof import('../../srv/crawler/indexer-supplement') = require('../../srv/crawler/indexer-supplement');
        const noParameters = vi.spyOn(supplement, 'fetchLedgerParameters').mockResolvedValue(null);
        const noState = vi.spyOn(supplement, 'fetchContractState').mockResolvedValue(null);
        try {
            const unknown = 'd'.repeat(64);
            const answers = await Promise.all([
                `Transactions/byTxId(txId='${unknown}')`,
                `Transactions/ledgerTransaction(hash='${unknown}')`,
                `ContractStates/stateAt(contractAddress='${unknown}',height=null)`,
                'Blocks/ledgerParametersAt(height=7)'
            ].map(async url => { const res = await get(url, asToken); return [res.status, res.data?.error?.message]; }));
            // Each handler answers that it knows nothing of this transaction, contract or height.
            expect(answers).toEqual([
                [404, `no indexed transaction carries identifier ${unknown}`],
                [404, `no indexed ledger transaction for ${unknown}`],
                [404, `no state known for contract ${unknown}`],
                [404, 'no ledger parameters known at height 7']
            ]);
        } finally {
            noParameters.mockRestore();
            noState.mockRestore();
        }
    });

    it('a token cannot read GranteeIdentities', async () => {
        const res = await get('GranteeIdentities', asToken);
        expect(res.status).toBe(403);
    });

    it('a token reads a job of its own grant by its id alone, and no job of another grant', async () => {
        const db = await cds.connect.to('db');
        const now = new Date().toISOString();
        const job = (ID: string, grantId: string | null): Partial<BackgroundJob> => ({
            ID, kind: 'sponsorTransfer', sessionId: PLATFORM_POOL_SENTINEL, status: 'succeeded', requestedBy: OPERATOR, grantId, createdAt: now, modifiedAt: now
        });
        const own = 'b2b2b2b2-0000-4000-8000-000000000001';
        const otherGrant = 'b2b2b2b2-0000-4000-8000-000000000002';
        const noGrant = 'b2b2b2b2-0000-4000-8000-000000000003';
        await db.run(cds.ql.INSERT.into(BackgroundJobs).entries(jobRows([
            job(own, GRANT), job(otherGrant, 'a1a1a1a1-0000-4000-8000-00000000000b'), job(noGrant, null)
        ])));
        const status = (ids: Record<string, string>, headers: Record<string, string>) => cap.axios.get(
            `${API}/getJobStatus(${Object.entries(ids).map(([name, id]) => `${name}='${id}'`).join(',')})`, { headers, validateStatus: () => true }
        );

        const mine = await status({ jobId: own }, asToken);
        expect([mine.status, mine.data.jobId, mine.data.status]).toEqual([200, own, 'succeeded']);
        expect((await status({ jobId: otherGrant }, asToken)).status).toBe(404);
        expect((await status({ jobId: noGrant }, asToken)).status).toBe(404);
        // naming the session the job runs under works as before
        expect((await status({ jobId: own, sessionId: PLATFORM_POOL_SENTINEL }, asToken)).status).toBe(200);
        // naming the pool opens no job another grant of the same user started there
        expect((await status({ jobId: otherGrant, sessionId: PLATFORM_POOL_SENTINEL }, asToken)).status).toBe(404);
        expect((await status({ jobId: noGrant, sessionId: PLATFORM_POOL_SENTINEL }, asToken)).status).toBe(404);
        // the operator started all three
        for (const jobId of [own, otherGrant, noGrant]) expect((await status({ jobId }, asOperator)).status).toBe(200);
    });

    it('the operator still reads every own row, sessions and legacy rows included', async () => {
        const res = await get('Documents', asOperator);
        expect(res.status).toBe(200);
        const refs = res.data.value.map((r: any) => r.storageRef).sort();
        expect(refs).toEqual(['s3://private/legacy-row', 's3://private/other-session', 's3://private/own-session']);
    });
});
