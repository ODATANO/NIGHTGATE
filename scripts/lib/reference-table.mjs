// The generated tables of docs/reference.md. Each sits between `<!-- <name>:start -->` and `<!-- <name>:end -->`.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Returns `text` with the table between the markers of `name` replaced. Keeps the line ending of `text`. */
export function replaceBetweenMarkers(text, name, header, rows) {
    const startMark = `<!-- ${name}:start -->`;
    const start = text.indexOf(startMark);
    const end = text.indexOf(`<!-- ${name}:end -->`);
    if (start < 0 || end < 0) throw new Error(`docs/reference.md: ${name} markers not found`);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const table = [header, header.replace(/[^|]+/g, '---'), ...rows].join(eol);
    return text.slice(0, start) + startMark + eol + table + eol + text.slice(end);
}

/** Writes the table of `name` into docs/reference.md. */
export function writeReferenceTable(name, header, rows) {
    const doc = fileURLToPath(new URL('../../docs/reference.md', import.meta.url));
    writeFileSync(doc, replaceBetweenMarkers(readFileSync(doc, 'utf8'), name, header, rows));
}
