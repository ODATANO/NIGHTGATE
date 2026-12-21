/** Actions under an agent token, through the real grant hook and handlers of a booted server.
 *  The hook fills in the grant's session and refuses what the grant does not allow. The pool never mints. */

import cds from '@sap/cds';
import { basicLogin, useBasicAuth } from '../fixtures/basic-auth';
import { hashAgentToken } from '../../srv/sessions/agent-grants';
import { PLATFORM_POOL_SENTINEL } from '../../srv/submission/sponsor-pool';
import { AgentGrants, WalletSessions } from '#cds-models/midnight';

cds.User.default = cds.User.anonymous;
useBasicAuth({ 'operator-actions': { password: 'op-secret', roles: [] } });

const cap = cds.test(__dirname + '/../..');

const API = '/odata/v4/midnight';
const OPERATOR = 'operator-actions';
const SESSION = '7a7a7a7a-0000-4000-8000-000000000001';
const OWN_TOKEN = 'ngat_' + '1'.repeat(64);
const POOL_TOKEN = 'ngat_' + '2'.repeat(64);
const FACTORY = 'd9'.repeat(32);
const asOperator = basicLogin(OPERATOR, 'op-secret');

const mintBody = (extra: Record<string, unknown> = {}) => ({ contractAddress: FACTORY, name: 'CREDIT', amount: '5', receiverCoinPublicKey: '1b'.repeat(32), ...extra });

async function post(action: string, body: unknown, headers: Record<string, string>) {
    const res = await cap.axios.post(`${API}/${action}`, body, { headers, validateStatus: () => true });
    return { status: res.status, message: String(res.data?.error?.message ?? '') };
}

describe('agent token actions through the real grant hook', () => {
    beforeAll(async () => {
        const db = await cds.connect.to('db');
        const now = new Date().toISOString();
        await db.run(cds.ql.INSERT.into(WalletSessions).entries({
            userId: OPERATOR, sessionId: SESSION, viewingKeyHash: 'vk-actions', encryptedViewingKey: 'cipher',
            connectedAt: now, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), isActive: true, createdAt: now, modifiedAt: now
        }));
        await db.run(cds.ql.INSERT.into(AgentGrants).entries([
            { ID: cds.utils.uuid(), userId: OPERATOR, sessionId: SESSION, tokenHash: hashAgentToken(OWN_TOKEN), allowedActions: JSON.stringify(['mintFactoryToken']), isActive: true, createdAt: now, modifiedAt: now },
            { ID: cds.utils.uuid(), userId: OPERATOR, sessionId: SESSION, sponsorSessionId: PLATFORM_POOL_SENTINEL, tokenHash: hashAgentToken(POOL_TOKEN), allowedActions: JSON.stringify(['mintFactoryToken']), isActive: true, createdAt: now, modifiedAt: now }
        ]));
    });

    it('an operator mint without a session is refused with 400', async () => {
        const res = await post('mintFactoryToken', mintBody(), asOperator);
        expect(res).toMatchObject({ status: 400, message: 'sessionId is required' });
    });

    it('a token mint without a session runs as the grant session and gets past every check up to the contract', async () => {
        // This boot loads no contract registry, so the first step after the checks answers 404.
        const res = await post('mintFactoryToken', mintBody(), { 'x-agent-token': OWN_TOKEN });
        expect(res.status).toBe(404);
        expect(res.message).toMatch(/Contract 'token-factory' is not registered/);
    });

    it('a token may not name another session than its grant', async () => {
        const res = await post('mintFactoryToken', mintBody({ sessionId: '7a7a7a7a-0000-4000-8000-0000000000ff' }), { 'x-agent-token': OWN_TOKEN });
        expect(res.status).toBe(403);
    });

    it('a grant the platform pool pays for never mints', async () => {
        const res = await post('mintFactoryToken', mintBody(), { 'x-agent-token': POOL_TOKEN });
        expect(res.status).toBe(403);
        expect(res.message).toMatch(/platform pool/);
    });

    it('an action the grant does not list and an action no grant may hold are refused', async () => {
        expect((await post('burnFactoryToken', { contractAddress: FACTORY, name: 'CREDIT', amount: '1' }, { 'x-agent-token': OWN_TOKEN })).status).toBe(403);
        expect((await post('sendToken', { sessionId: SESSION, receiverAddress: 'mn_addr_x', amount: '1' }, { 'x-agent-token': OWN_TOKEN })).status).toBe(403);
    });

    it('an unknown token is refused with 401', async () => {
        expect((await post('mintFactoryToken', mintBody(), { 'x-agent-token': 'ngat_' + '9'.repeat(64) })).status).toBe(401);
    });
});
