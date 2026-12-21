/** Disclosure to token holders over HTTP on the in-memory database: the issuer binds a text to a token type and the text must hash to
 *  the payload. A claim proves a registered holding, revocation and expiry close it, and the stored text is never in the clear. */
import assert from 'node:assert/strict';
import cds from '@sap/cds';
import { basicLogin, useBasicAuth } from '../fixtures/basic-auth';
import crypto from 'node:crypto';
import { blake2b } from '@noble/hashes/blake2b';
import { bytesToHex } from '@noble/hashes/utils';
import { AgentGrants, HolderDisclosureGrants } from '#cds-models/midnight';
useBasicAuth({
    'issuer-lab': { password: 'lab-secret', roles: [] },
    'reader-x': { password: 'x-secret', roles: [] }
});
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-for-holder-disclosure';
const cap = cds.test(__dirname + '/../..');
// The booted service runs the compiled modules: spy on what Node loaded.
const registryModule: typeof import('../../srv/submission/holder-registry') = require('../../srv/submission/holder-registry');
const decodeWorker: typeof import('../../srv/midnight/decode-worker-client') = require('../../srv/midnight/decode-worker-client');
const verifyState: typeof import('../../srv/submission/verify-state') = require('../../srv/submission/verify-state');
const contractRegistry: typeof import('../../srv/submission/contract-registry') = require('../../srv/submission/contract-registry');
const production: typeof import('../../srv/utils/production') = require('../../srv/utils/production');
const { getNightgateConfig }: typeof import('../../srv/utils/nightgate-config') = require('../../srv/utils/nightgate-config');

const API = '/odata/v4/midnight';
const TOKEN = 'ngat_' + 'e'.repeat(64);
const SESSION = 'c3c3c3c3-0000-4000-8000-000000000001';
const T = 'ab'.repeat(32);
const REGISTRY = 'dd'.repeat(32);
const SECRET = '11'.repeat(32);
const TEXT = '{"certificate":"copper-A","cu":99.97}';
const PAYLOAD = bytesToHex(blake2b(new TextEncoder().encode(TEXT), { dkLen: 32 }));
const asLab = basicLogin('issuer-lab', 'lab-secret');
const asX = basicLogin('reader-x', 'x-secret');
const asToken = { 'x-agent-token': TOKEN };

// The registry is read in the decode worker; the handler reaches it through this client function.
const readSpy = vi.spyOn(decodeWorker, 'readHolderRegistrationInWorker');
const liveSpy = vi.spyOn(verifyState, 'liveProviderConfigured');

async function post(action: string, body: Record<string, unknown>, headers: Record<string, string>) {
    return cap.axios.post(`${API}/${action}`, body, { headers, validateStatus: () => true });
}

describe('holder disclosure over HTTP', () => {
    beforeAll(async () => {
        contractRegistry.loadRegistryFromConfig(getNightgateConfig());
        const db = await cds.connect.to('db');
        const now = new Date().toISOString();
        await db.run(cds.ql.INSERT.into(AgentGrants).entries({
            ID: cds.utils.uuid(), userId: 'reader-x', sessionId: SESSION, tokenHash: crypto.createHash('sha256').update(TOKEN).digest('hex'),
            allowedActions: JSON.stringify(['grantDisclosureToHolders']), isActive: true, createdAt: now, modifiedAt: now
        }));
    });
    beforeEach(() => {
        readSpy.mockReset();
        liveSpy.mockReset();
        liveSpy.mockReturnValue(true);
    });

    it('a grant needs a payload hash the content hashes to, and stores the text encrypted', async () => {
        const wrong = await post('grantDisclosureToHolders', { payloadHash: 'ff'.repeat(32), tokenType: T, registryAddress: REGISTRY, content: TEXT }, asLab);
        expect(wrong.status).toBe(400);
        const res = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: T, registryAddress: REGISTRY, content: TEXT, contentType: 'application/json' }, asLab);
        expect(res.status).toBe(200);
        expect(res.data).toMatchObject({ payloadHash: PAYLOAD, tokenType: T, registryAddress: REGISTRY, hasContent: true, status: 'granted' });
        const db = await cds.connect.to('db');
        const row = await db.run(cds.ql.SELECT.one.from(HolderDisclosureGrants).where({ ID: res.data.holderGrantId }));
        assert(row);
        expect(row.content).not.toContain('copper-A');
        expect(row.contentHashKind).toBe('blake2b-256');
        // the same grantor again: an update, not a second row
        const again = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: T, registryAddress: REGISTRY, content: TEXT }, asLab);
        expect(again.data).toMatchObject({ holderGrantId: res.data.holderGrantId, status: 'updated' });
    });

    it('a claim proves the holding on the registry and reads the text; a stranger reads nothing', async () => {
        readSpy.mockImplementation(async (q) => ({ registered: q.claimKey === registryModule.holderClaimKey(SECRET), entry: '00'.repeat(32) }));
        const ok = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: SECRET }, asX);
        expect(ok.status).toBe(200);
        expect(ok.data).toMatchObject({ entitled: true, registryAddress: REGISTRY, contentType: 'application/json', contentHashKind: 'blake2b-256', content: TEXT });
        expect(readSpy).toHaveBeenCalledWith(expect.objectContaining({ contractAddress: REGISTRY, tokenType: T, claimKey: registryModule.holderClaimKey(SECRET), artifactPath: expect.stringMatching(/holder-registry/) }));

        const stranger = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: '22'.repeat(32) }, asX);
        expect(stranger.status).toBe(200);
        expect(stranger.data).toMatchObject({ entitled: false, reason: expect.stringMatching(/not registered as a holder/) });
        expect(stranger.data.content).toBeFalsy();

        // a token may claim without an allow-list entry
        const viaToken = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: SECRET }, asToken);
        expect(viaToken.status).toBe(200);
        expect(viaToken.data.entitled).toBe(true);

        const unknown = await post('claimDisclosure', { payloadHash: 'ee'.repeat(32), tokenType: T, claimSecret: SECRET }, asX);
        expect(unknown.data).toMatchObject({ entitled: false, reason: expect.stringMatching(/no holder disclosure/) });
        expect((await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: 'short' }, asX)).status).toBe(400);
    });

    it('a registry that cannot be read does not hide a holding on another, and never turns into "not a holder"', async () => {
        const FOREIGN = 'f0'.repeat(32);
        const granted = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: T, registryAddress: FOREIGN }, asX);
        expect(granted.status).toBe(200);
        readSpy.mockImplementation(async (q) => {
            if (q.contractAddress === FOREIGN) throw new Error('indexer unreachable');
            return { registered: q.claimKey === registryModule.holderClaimKey(SECRET), entry: '00'.repeat(32) };
        });
        const holder = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: SECRET }, asX);
        expect(holder.status).toBe(200);
        expect(holder.data).toMatchObject({ entitled: true, registryAddress: REGISTRY });

        const stranger = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: '22'.repeat(32) }, asX);
        expect(stranger.status).toBe(500);
        expect((await post('revokeHolderDisclosure', { holderGrantId: granted.data.holderGrantId }, asX)).status).toBe(200);
    });

    it('without a live indexer a claim is 501, not a false negative', async () => {
        liveSpy.mockReturnValue(false);
        const res = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: SECRET }, asX);
        expect(res.status).toBe(501);
        expect(res.headers['retry-after']).toBeUndefined();
        expect(readSpy).not.toHaveBeenCalled();
    });

    it('the 501 without a live indexer says why in production too', async () => {
        liveSpy.mockReturnValue(false);
        const inProduction = vi.spyOn(production, 'isProduction').mockReturnValue(true);
        try {
            const res = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: T, claimSecret: SECRET }, asX);
            expect(res.status).toBe(501);
            expect(res.data.error).toMatchObject({ code: 'NOT_IMPLEMENTED', message: expect.stringMatching(/no live indexer configured/) });
        } finally {
            inProduction.mockRestore();
        }
    });

    it('an agent grant of the same user gets its own row and never takes over the user\'s grant', async () => {
        readSpy.mockResolvedValue({ registered: true, entry: '00'.repeat(32) });
        const db = await cds.connect.to('db');
        const labToken = 'ngat_' + 'f'.repeat(64);
        const now = new Date().toISOString();
        await db.run(cds.ql.INSERT.into(AgentGrants).entries({
            ID: cds.utils.uuid(), userId: 'issuer-lab', sessionId: SESSION, tokenHash: crypto.createHash('sha256').update(labToken).digest('hex'),
            allowedActions: JSON.stringify(['grantDisclosureToHolders', 'revokeHolderDisclosure']), isActive: true, createdAt: now, modifiedAt: now
        }));
        const type = 'ba'.repeat(32);
        const user = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, content: TEXT }, asLab);
        expect(user.status).toBe(200);
        const agent = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, expiresAt: new Date(Date.now() + 60_000).toISOString() }, { 'x-agent-token': labToken });
        expect(agent.status).toBe(200);
        expect(agent.data.holderGrantId).not.toBe(user.data.holderGrantId);
        expect(agent.data.status).toBe('granted');
        const userRow = await db.run(cds.ql.SELECT.one.from(HolderDisclosureGrants).where({ ID: user.data.holderGrantId }));
        assert(userRow);
        expect(userRow.content).toBeTruthy();
        expect(userRow.grantorGrantId).toBeNull();
        expect((await post('revokeHolderDisclosure', { holderGrantId: user.data.holderGrantId }, { 'x-agent-token': labToken })).status).toBe(403);
        expect((await post('revokeHolderDisclosure', { holderGrantId: user.data.holderGrantId }, asLab)).data).toMatchObject({ status: 'revoked' });
    });

    it('among parallel grants a claim reads the one with content', async () => {
        readSpy.mockResolvedValue({ registered: true, entry: '00'.repeat(32) });
        const type = 'bc'.repeat(32);
        const agentToken = 'ngat_' + 'a'.repeat(64);
        const db = await cds.connect.to('db');
        const now = new Date().toISOString();
        await db.run(cds.ql.INSERT.into(AgentGrants).entries({
            ID: cds.utils.uuid(), userId: 'issuer-lab', sessionId: SESSION, tokenHash: crypto.createHash('sha256').update(agentToken).digest('hex'),
            allowedActions: JSON.stringify(['grantDisclosureToHolders']), isActive: true, createdAt: now, modifiedAt: now
        }));
        // The empty grant is newer and longer-lived; the content still wins.
        const full = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, content: TEXT, expiresAt: new Date(Date.now() + 60_000).toISOString() }, asLab);
        const empty = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY }, { 'x-agent-token': agentToken });
        expect(full.status).toBe(200);
        expect(empty.status).toBe(200);
        const claim = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: type, claimSecret: SECRET }, asX);
        expect(claim.data).toMatchObject({ entitled: true, holderGrantId: full.data.holderGrantId, content: TEXT });
    });

    it('an update without content keeps the stored text', async () => {
        readSpy.mockResolvedValue({ registered: true, entry: '00'.repeat(32) });
        const type = 'bb'.repeat(32);
        const first = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, content: TEXT }, asLab);
        const update = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, expiresAt: new Date(Date.now() + 60_000).toISOString() }, asLab);
        expect(update.data).toMatchObject({ holderGrantId: first.data.holderGrantId, status: 'updated', hasContent: true });
        const claim = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: type, claimSecret: SECRET }, asX);
        expect(claim.data).toMatchObject({ entitled: true, content: TEXT });
    });

    it('an update without expiresAt keeps the stored expiry', async () => {
        const type = 'b1'.repeat(32);
        const until = new Date(Date.now() + 60_000).toISOString();
        const first = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, content: TEXT, expiresAt: until }, asLab);
        const update = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, contentType: 'text/markdown' }, asLab);
        expect(update.data).toMatchObject({ holderGrantId: first.data.holderGrantId, status: 'updated', expiresAt: until });
    });

    it('an expired grant needs a new expiresAt, and a new grant after a revoke has none', async () => {
        const type = 'b2'.repeat(32);
        const grant = (more: object) => post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: type, registryAddress: REGISTRY, ...more }, asLab);
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const until = new Date(Date.now() + 60_000).toISOString();
            const first = await grant({ content: TEXT, expiresAt: until });
            const { holderGrantId } = first.data;
            vi.setSystemTime(Date.parse(until) + 1);
            const refused = await grant({});
            expect(refused.status).toBe(400);
            expect(refused.data.error).toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(new RegExp(`${holderGrantId} expired at .*expiresAt`)) });
            const later = new Date(Date.now() + 60_000).toISOString();
            expect((await grant({ expiresAt: later })).data).toMatchObject({ holderGrantId, status: 'updated', expiresAt: later, hasContent: true });
            await post('revokeHolderDisclosure', { holderGrantId }, asLab);
            expect((await grant({})).data).toMatchObject({ status: 'granted', expiresAt: null });
        } finally {
            vi.useRealTimers();
        }
    });

    it('only the grantor revokes; a revoked or expired grant answers no entitlement', async () => {
        readSpy.mockResolvedValue({ registered: true, entry: '00'.repeat(32) });
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const soon = new Date(Date.now() + 60_000).toISOString();
            const short = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: 'cd'.repeat(32), registryAddress: REGISTRY, expiresAt: soon }, asToken);
            expect(short.status).toBe(200);
            expect(short.data.hasContent).toBe(false);
            expect((await post('revokeHolderDisclosure', { holderGrantId: short.data.holderGrantId }, asLab)).status).toBe(403);
            const before = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: 'cd'.repeat(32), claimSecret: SECRET }, asX);
            expect(before.data).toMatchObject({ entitled: true, content: null });
            vi.setSystemTime(Date.parse(soon) + 1);
            const after = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: 'cd'.repeat(32), claimSecret: SECRET }, asX);
            expect(after.data).toMatchObject({ entitled: false, reason: expect.stringMatching(/expired/) });
        } finally {
            vi.useRealTimers();
        }

        const lab = await post('grantDisclosureToHolders', { payloadHash: PAYLOAD, tokenType: 'ef'.repeat(32), registryAddress: REGISTRY, content: TEXT }, asLab);
        expect((await post('revokeHolderDisclosure', { holderGrantId: lab.data.holderGrantId }, asLab)).data).toMatchObject({ status: 'revoked' });
        const claim = await post('claimDisclosure', { payloadHash: PAYLOAD, tokenType: 'ef'.repeat(32), claimSecret: SECRET }, asX);
        expect(claim.data).toMatchObject({ entitled: false, reason: expect.stringMatching(/no holder disclosure/) });
        expect((await post('revokeHolderDisclosure', { holderGrantId: '00000000-0000-4000-8000-000000000000' }, asLab)).status).toBe(404);
    });
});
