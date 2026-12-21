#!/usr/bin/env node
// Prints the markdown rows of docs/reference.md's environment table from the
// config table (build output: run `npm run build` first). `npm run config:table`
// refreshes the block between the config-table markers.
import { createRequire } from 'node:module';
import { writeReferenceTable } from './lib/reference-table.mjs';

const require = createRequire(import.meta.url);
const { configTableMarkdownRows } = require('../srv/utils/config-table.js');
const rows = configTableMarkdownRows();

if (process.argv.includes('--write')) {
    writeReferenceTable('config-table', '| Variable | CDS key | Kind | Default | Purpose |', rows);
    console.log(`docs/reference.md: ${rows.length} rows written`);
} else {
    process.stdout.write(rows.join('\n') + '\n');
}
