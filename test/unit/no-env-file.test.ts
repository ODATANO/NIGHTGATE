// The project's .env never reaches a test: the setup file switches off the loading in CAP.
import { afterAll, describe, expect, it } from 'vitest';
import cds from '@sap/cds';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('.env', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightgate-env-'));
    afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('is not loaded when CAP reads its configuration', () => {
        fs.writeFileSync(path.join(dir, '.env'), 'NIGHTGATE_ENV_FILE_PROBE=loaded\n');
        cds.env.for('cds', dir);
        expect(process.env.NIGHTGATE_ENV_FILE_PROBE).toBeUndefined();
    });
});
