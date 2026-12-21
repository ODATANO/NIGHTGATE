/** On PostgreSQL the image runs scripts/apply-schema-delta.mjs before `cds deploy`. After its steps the deploy must accept the current model. */
import cds from '@sap/cds';
import path from 'path';
import {
    SHORTER_COLUMNS, addToStoredModel, moveKeyInStoredModel, pendingColumnRenames, pendingDerivedColumns, pendingKeyChanges, pendingShorterColumns,
    pendingTextColumns, renameInStoredModel, shortenInStoredModel, toTextInStoredModel, type StoredModel
} from '../../srv/utils/db-indexes';

/** The call `cds deploy` makes on PostgreSQL. CAP's types leave it out. */
type DeltaCompiler = (csn: unknown, options: object, prior: string | undefined) => { afterImage: StoredModel; createsAndAlters: string[] };
const delta = (cds.compile.to.sql as unknown as { delta: DeltaCompiler }).delta;

const POSTGRES = { dialect: 'postgres', kind: 'postgres' };
const ROOT = path.resolve(__dirname, '../..');
const RELEASED = path.join(ROOT, 'test/fixtures/model-0.46.3');

const load = (root: string) => cds.load([path.join(root, 'db'), path.join(root, 'srv')]);

/** The data type and the length PostgreSQL reports for the columns a stored model describes. */
function tablesOf(csn: StoredModel) {
    const elementOf = (table: string, column: string) => {
        const def = csn.definitions?.[table.replace('_', '.')];
        const name = Object.keys(def?.elements ?? {}).find(e => e.toLowerCase() === column.toLowerCase());
        return name ? def?.elements?.[name] : undefined;
    };
    return {
        columnsOf: (table: string) => {
            const def = csn.definitions?.[table.replace('_', '.')];
            return def && !def.query && !def.projection ? Object.keys(def.elements ?? {}) : undefined;
        },
        typeOf: (table: string, column: string) => {
            const type = elementOf(table, column)?.type;
            return type === 'cds.String' ? 'character varying' : type === 'cds.LargeString' ? 'text' : typeof type === 'string' ? type : undefined;
        },
        lengthOf: (table: string, column: string) => {
            const element = elementOf(table, column);
            return element?.type === 'cds.String' && typeof element.length === 'number' ? element.length : undefined;
        }
    };
}

describe('the deploy after the steps for an older PostgreSQL database', () => {
    it('accepts the current model once the steps changed the model the last deploy stored', async () => {
        const stored = delta(await load(RELEASED), POSTGRES, undefined).afterImage;
        const { columnsOf, typeOf, lengthOf } = tablesOf(stored);
        const renames = pendingColumnRenames(columnsOf);
        const keyChanges = pendingKeyChanges(columnsOf);
        const toText = pendingTextColumns(typeOf);
        const shorter = pendingShorterColumns(lengthOf);
        const derived = pendingDerivedColumns(columnsOf);
        expect(shorter).toEqual(SHORTER_COLUMNS);

        renameInStoredModel(stored, renames);
        moveKeyInStoredModel(stored, keyChanges);
        toTextInStoredModel(stored, toText);
        shortenInStoredModel(stored, shorter);
        addToStoredModel(stored, derived);
        const current = await load(ROOT);
        expect(() => delta(current, POSTGRES, JSON.stringify(stored))).not.toThrow();
    });

    it('a column still held longer needs the change, a column at its length or without one needs nothing', () => {
        const pending = (length: number | null | undefined) => pendingShorterColumns(() => length).map(c => `${c.table}.${c.column}`);
        expect(pending(64)).toEqual(SHORTER_COLUMNS.map(c => `${c.table}.${c.column}`));
        expect(pending(36)).toEqual([]);
        expect(pending(null)).toEqual([]);
        expect(pending(undefined)).toEqual([]);
    });

    it('a stored model gets the shorter length and keeps the rest of the element; a second pass changes nothing', () => {
        const csn: StoredModel = { definitions: {
            'midnight.BackgroundJobs': { elements: { sessionId: { type: 'cds.String', length: 64, '@cds.persistence.name': 'SESSIONID' } } },
            'midnight.LearnedTokenTypes': { elements: { sponsorSessionId: { type: 'cds.String', length: 64 } } }
        } };
        expect(shortenInStoredModel(csn, SHORTER_COLUMNS)).toBe(2);
        expect(csn.definitions?.['midnight.BackgroundJobs']?.elements).toEqual({
            sessionId: { type: 'cds.String', length: 36, '@cds.persistence.name': 'SESSIONID' }
        });
        expect(shortenInStoredModel(csn, SHORTER_COLUMNS)).toBe(0);
    });

    it('the current model holds every listed column at the listed length', async () => {
        const stored = delta(await load(ROOT), POSTGRES, undefined).afterImage;
        for (const change of SHORTER_COLUMNS) {
            const element = stored.definitions?.[change.entity]?.elements?.[change.column];
            expect([change.column, element?.type, element?.length]).toEqual([change.column, 'cds.String', change.length]);
        }
    });
});
