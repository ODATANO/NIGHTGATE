/** The start check of srv/utils/old-stored-formats.ts for rows in formats this version does not read, on the in-memory database. */

import cds from '@sap/cds';
import { describeOldStoredFormats, findOldStoredFormats } from '../../srv/utils/old-stored-formats';
import { capBinaryInput } from '../../srv/crawler/cap-binary';
import { ContractActions, PrivateStates, WalletSessions } from '#cds-models/midnight';

cds.test(__dirname + '/../..');

const TABLES = ['midnight.WalletSessions', 'midnight.PrivateStates', 'midnight.ContractActions'];

describe('old stored formats', () => {
    let db: cds.DatabaseService;
    const { INSERT, DELETE } = cds.ql;

    beforeAll(async () => { await cds.connect.to('db'); db = cds.db; });
    beforeEach(async () => {
        for (const table of TABLES) await db.run(DELETE.from(table));
    });

    it('a database in the current formats has none', async () => {
        await db.run(INSERT.into(WalletSessions).entries({ sessionId: 's1', connectedAt: new Date().toISOString(), encryptedViewingKey: 'v3:1:aa:bb:cc' }));
        await db.run(INSERT.into(PrivateStates).entries({ accountId: 'a1', contractAddress: 'c1', privateStateId: 'p', ciphertext: 'x', keyScheme: 'dek1' }));
        expect(await findOldStoredFormats(db, 'sqlite')).toEqual([]);
    });

    it('counts every old format with its fix', async () => {
        const now = new Date().toISOString();
        await db.run(INSERT.into(WalletSessions).entries([
            { sessionId: 's1', connectedAt: now, encryptedViewingKey: 'v3:1:aa:bb:cc', encryptedSeedKey: 'v2:1:aa:bb:cc' },
            { sessionId: 's2', connectedAt: now, encryptedViewingKey: 'aa:bb:cc' }
        ]));
        await db.run(INSERT.into(PrivateStates).entries([
            { accountId: 'a1', contractAddress: 'c1', privateStateId: 'p', ciphertext: 'x', keyScheme: null },
            { accountId: 'a1', contractAddress: '0xC2', privateStateId: 'p', ciphertext: 'x', keyScheme: 'dek1' }
        ]));
        await db.run(INSERT.into(ContractActions).entries([
            { ID: cds.utils.uuid(), blockHeight: 5, indexInBlock: 0, actionIndex: 0, actionType: 'CALL', transaction_ID: cds.utils.uuid(), state: capBinaryInput(Buffer.from('aa', 'hex').toString('base64')) },
            { ID: cds.utils.uuid(), blockHeight: 6, indexInBlock: 0, actionIndex: 0, actionType: 'CALL', transaction_ID: cds.utils.uuid(), state: capBinaryInput(Buffer.from('bb', 'hex').toString('base64')), stateHash: 'ab' }
        ]));

        const found = await findOldStoredFormats(db, 'sqlite');
        expect(found.map(f => [f.name, f.rows])).toEqual([
            ['account-key-scheme', 1], ['unbound-envelope', 2], ['contract-address-spelling', 1], ['per-action-contract-state', 1]
        ]);
        expect(found.every(f => f.fix.length > 0)).toBe(true);
    });

    it('counts jobs stored without a command, which only an upgraded SQLite file can still hold', async () => {
        // The deployed model refuses such a row, so a stub answers the counts.
        const stub = { run: async (sql: string) => [{ count: /FROM midnight_BackgroundJobs WHERE commandVersion IS NULL/.test(sql) ? 3 : 0 }] };
        const found = await findOldStoredFormats(stub, 'sqlite');
        expect(found.map(f => [f.name, f.rows])).toEqual([['job-without-command', 3]]);
        expect(found[0].fix).toMatch(/^Delete the finished jobs .*DELETE FROM midnight_BackgroundJobs WHERE commandVersion IS NULL OR .* sessionId IS NULL\.$/);
        expect(describeOldStoredFormats(found)).toBe(`The database holds rows in a format this version does not read: job-without-command (3 rows). ${found[0].fix}`);
    });
});
