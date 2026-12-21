/** The agent token in a real CAP `$batch`, booted with the image's transport auth. CAP builds one request per part with only its headers.
 *  Every part under the envelope's token passes the grant hook. An unknown token is refused, and no token reaches an action outside its list. */

import cds from '@sap/cds';
import { basicLogin, useBasicAuth } from '../fixtures/basic-auth';
import { hashAgentToken } from '../../srv/sessions/agent-grants';
import { AgentGrants, WalletSessions } from '#cds-models/midnight';

// The standalone image's auth: basic for the operator, token lane for agents.
// Credential-free requests are anonymous here, not privileged (vitest.setup).
cds.User.default = cds.User.anonymous;
useBasicAuth({ nightgate: { password: 'op-secret', roles: ['admin'] } });

const cap = cds.test(__dirname + '/../..');

const API = '/odata/v4/midnight';
const TOKEN = 'ngat_' + 'b'.repeat(64);
const OPERATOR = 'operator-batch';
const SESSION = '5e55ba7c-0000-4000-8000-000000000001';
const OTHER_SESSION = '5e55ba7c-0000-4000-8000-000000000002';

async function batch(headers: Record<string, string>, requests: Array<{ id: string; method: string; url: string; body?: unknown }>) {
    return cap.axios.post(`${API}/$batch`, { requests: requests.map(r => ({ ...r, headers: { 'content-type': 'application/json' } })) }, {
        headers: { 'content-type': 'application/json', ...headers },
        validateStatus: () => true
    });
}

describe('agent token on a real $batch', () => {
    let db: cds.DatabaseService;
    beforeAll(async () => {
        await cds.connect.to('db');
        db = cds.db;
        const now = new Date().toISOString();
        await db.run(cds.ql.INSERT.into(WalletSessions).entries({
            userId: OPERATOR, sessionId: SESSION, viewingKeyHash: 'vk-batch', encryptedViewingKey: 'cipher',
            connectedAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), isActive: true, createdAt: now, modifiedAt: now
        }));
        await db.run(cds.ql.INSERT.into(WalletSessions).entries({
            userId: 'someone-else', sessionId: OTHER_SESSION, viewingKeyHash: 'vk-other', encryptedViewingKey: 'cipher',
            connectedAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), isActive: true, createdAt: now, modifiedAt: now
        }));
        await db.run(cds.ql.INSERT.into(AgentGrants).entries({
            ID: cds.utils.uuid(), userId: OPERATOR, sessionId: SESSION, tokenHash: hashAgentToken(TOKEN),
            allowedActions: JSON.stringify(['anchorDocument']), isActive: true, createdAt: now, modifiedAt: now
        }));
    });

    it('a part with an unknown token is refused (401) although the envelope passed transport auth', async () => {
        const res = await batch({ 'x-agent-token': 'ngat_' + 'f'.repeat(64) }, [{ id: 'r1', method: 'GET', url: 'WalletSessions' }]);
        expect(res.status).toBe(200);
        expect(res.data.responses[0].status).toBe(401);
    });

    it('a part with the envelope token runs as the grant operator, scoped to the grant session', async () => {
        const res = await batch({ 'x-agent-token': TOKEN }, [{ id: 'r1', method: 'GET', url: 'WalletSessions' }]);
        expect(res.status).toBe(200);
        expect(res.data.responses[0].status).toBe(200);
        const rows = res.data.responses[0].body.value;
        expect(rows.map((r: any) => r.sessionId)).toEqual([SESSION]);
    });

    it('one wallet session is read by its session id: a token reads the session of its grant and no other', async () => {
        const read = (sessionId: string, headers: Record<string, string>) => cap.axios.get(`${API}/WalletSessions(${sessionId})`, { headers, validateStatus: () => true });
        const own = await read(SESSION, { 'x-agent-token': TOKEN });
        expect(own.status).toBe(200);
        expect(own.data.sessionId).toBe(SESSION);
        expect('ID' in own.data).toBe(false);
        expect((await read(OTHER_SESSION, { 'x-agent-token': TOKEN })).status).toBe(404);

        const operator = await read(OTHER_SESSION, basicLogin('nightgate', 'op-secret'));
        expect(operator.status).toBe(200);
        expect(operator.data.sessionId).toBe(OTHER_SESSION);
    });

    it('a part naming a non-allowlisted action is refused (403); a malformed token is refused (401)', async () => {
        const forbidden = await batch({ 'x-agent-token': TOKEN }, [{ id: 'r1', method: 'POST', url: 'sendToken', body: { sessionId: SESSION, receiverAddress: 'x', amount: '1' } }]);
        expect(forbidden.data.responses[0].status).toBe(403);
        const malformed = await batch({ 'x-agent-token': 'not-a-token' }, [{ id: 'r1', method: 'GET', url: 'WalletSessions' }]);
        expect(malformed.data.responses[0].status).toBe(401);
    });

    it('basic auth on the envelope keeps working for the operator', async () => {
        const res = await batch(basicLogin('nightgate', 'op-secret'), [{ id: 'r1', method: 'GET', url: 'WalletSessions' }]);
        expect(res.status).toBe(200);
        expect(res.data.responses[0].status).toBe(200);
    });

    it('a batch without any credentials is anonymous and refused by the model (the transport opens nothing)', async () => {
        const res = await batch({}, [{ id: 'r1', method: 'GET', url: 'WalletSessions' }]);
        expect(res.status).toBe(401);
        expect(res.headers['www-authenticate']).toMatch(/^Basic/);
    });
});
