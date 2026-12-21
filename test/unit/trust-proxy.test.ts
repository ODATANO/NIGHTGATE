/** NIGHTGATE_TRUST_PROXY on a booted server: express gets the number of proxies and reads the caller address from X-Forwarded-For. */
import cds from '@sap/cds';
import { useBasicAuth } from '../fixtures/basic-auth';
import { describe, it, expect } from 'vitest';
process.env.NIGHTGATE_TRUST_PROXY = '2';
useBasicAuth({ 'operator-a': { password: 'a-secret', roles: [] } });
const cap = cds.test(__dirname + '/../..');

describe('the caller address behind reverse proxies', () => {
    it('tells express the number of proxies to trust', async () => {
        // A request makes sure the server is up before its app is read.
        await cap.axios.get('/odata/v4/midnight-indexer/getLiveness()', { validateStatus: () => true });
        expect(cds.app.get('trust proxy')).toBe(2);
    });
});
