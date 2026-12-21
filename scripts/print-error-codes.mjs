#!/usr/bin/env node
// Prints the markdown rows of docs/reference.md's error-code table from the
// registry (build output: run `npm run build` first). `npm run errors:table`
// refreshes the block between the error-codes markers and the retry lists of the client.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeReferenceTable } from './lib/reference-table.mjs';

const require = createRequire(import.meta.url);
const { errorCodeMarkdownRows, retryableErrorCodes, retryableJobErrorCodes } = require('../srv/utils/errors.js');
const rows = errorCodeMarkdownRows();

if (process.argv.includes('--write')) {
    writeReferenceTable('error-codes', '| Code | HTTP | Job | Retryable | Meaning |', rows);
    console.log(`docs/reference.md: ${rows.length} error codes written`);

    const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/sdk/client.mjs');
    let source = readFileSync(client, 'utf8');
    const nl = source.includes('\r\n') ? '\r\n' : '\n';
    const writeList = (marker, codes) => {
        const from = source.indexOf(`// ${marker}:start`);
        const to = source.indexOf(`// ${marker}:end`);
        if (from < 0 || to < 0) throw new Error(`src/sdk/client.mjs: ${marker} markers not found`);
        const lines = [];
        for (let i = 0; i < codes.length; i += 4) lines.push('    ' + codes.slice(i, i + 4).map(c => `'${c}'`).join(', ') + (i + 4 < codes.length ? ',' : ''));
        source = source.slice(0, from) + `// ${marker}:start` + nl + lines.join(nl) + nl + '    ' + source.slice(to);
        console.log(`src/sdk/client.mjs: ${codes.length} ${marker} written`);
    };
    writeList('retryable-codes', retryableErrorCodes());
    writeList('retryable-job-codes', retryableJobErrorCodes());
    writeFileSync(client, source);
} else {
    process.stdout.write(rows.join('\n') + '\n');
}
