// npm puts a published version on `latest` unless the manifest names another tag.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('packages/nightgate-tx npm tag', () => {
    it('keeps a prerelease off latest and a full release on it', () => {
        const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../packages/nightgate-tx/package.json'), 'utf8'));
        expect(pkg.publishConfig.tag).toBe(pkg.version.includes('-') ? 'rc' : undefined);
    });
});
