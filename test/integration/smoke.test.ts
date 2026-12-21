/** cds.test() boots the server on an in-memory SQLite database, deploys the schema and serves the OData services. */
import cds from '@sap/cds';
import { Blocks } from '#cds-models/midnight';

const test = cds.test(__dirname + '/../..');

describe('cds.test harness boots', () => {
    it('serves NightgateService.Blocks against the in-memory DB (empty)', async () => {
        const { status, data } = await test.get('/odata/v4/midnight/Blocks');
        expect(status).toBe(200);
        expect(Array.isArray(data.value)).toBe(true);
        expect(data.value).toHaveLength(0);
    });

    it('can INSERT + SELECT a Block row through the real db service', async () => {
        const { INSERT, SELECT } = cds.ql;
        const db = await cds.connect.to('db');
        await db.run(INSERT.into(Blocks).entries({
            ID: cds.utils.uuid(),
            hash: 'ab'.repeat(32),
            height: 42,
            protocolVersion: 1,
            timestamp: 1_700_000_000,
            stateRoot: '00'.repeat(32)
        }));
        const row = await db.run(SELECT.one.from(Blocks).where({ height: 42 }));
        expect(row?.hash).toBe('ab'.repeat(32));
    });
});
