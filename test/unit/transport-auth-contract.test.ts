/** The image's transport auth end to end: the package's contract table against the booted services with `kind: basic`.
 *  On the Nightgate service the grant hook refuses an unknown agent token without a basic challenge. */

import assert from 'node:assert/strict';
import cds from '@sap/cds';
import { basicLogin, useBasicAuth } from '../fixtures/basic-auth';
import { runTransportAuthContract } from '@odatano/cap-auth/contract';

// vitest.setup makes every credential-free request privileged; this suite is
// about exactly those requests, so anonymous means anonymous here.
cds.User.default = cds.User.anonymous;

useBasicAuth({ nightgate: { password: 'op-secret', roles: ['admin'] }, viewer: { password: 'viewer-secret', roles: [] } }, { realm: 'nightgate', basicThrottle: { maxFailures: 4 } });

const cap = cds.test(__dirname + '/../..');
let serverUrl = '';
beforeAll(async () => { serverUrl = (await cap).url; });

// Before the contract table, whose failed logins trip the throttle of this address.
describe('the metrics are for the operator', () => {
    const metrics = (headers: Record<string, string> = {}) => fetch(`${serverUrl}/odata/v4/midnight-indexer/getMetrics()`, { headers });

    it('a caller without credentials is asked to sign in', async () => {
        expect((await metrics()).status).toBe(401);
    });

    it('a signed-in user without the admin role is refused', async () => {
        expect((await metrics(basicLogin('viewer', 'viewer-secret'))).status).toBe(403);
    });

    it('the operator reads them', async () => {
        const res = await metrics(basicLogin('nightgate', 'op-secret'));
        expect(res.status).toBe(200);
        expect((await res.json()).value).toContain('odatano_nightgate_');
    });
});

describe('the address the server listens on', () => {
    it('a server that checks credentials listens on every address', async () => {
        const listening = (await cap).server.address();
        assert(listening && typeof listening === 'object');
        expect(['::', '0.0.0.0']).toContain(listening.address);
    });
});

describe('the caller address without the proxy setting', () => {
    it('is the address of the connection, which the login throttle counts: express trusts no proxy', () => {
        expect(cds.app.get('trust proxy')).toBe(false);
    });
});

runTransportAuthContract({
    url: () => serverUrl,
    kind: 'basic',
    anonymousPath: '/odata/v4/midnight-indexer/getLiveness()',
    authenticatedPath: '/odata/v4/midnight-indexer/SyncState',
    operatorPath: '/odata/v4/midnight-admin/BackgroundJobs',
    operator: { user: 'nightgate', password: 'op-secret' },
    realm: 'nightgate',
    maxFailures: 4,
    lane: {
        header: 'x-agent-token',
        value: 'ngat_' + 'a'.repeat(64),
        insidePath: '/odata/v4/midnight/WalletSessions',
        outsidePath: '/odata/v4/midnight-admin/BackgroundJobs',
        insideStatus: 401
    }
});
