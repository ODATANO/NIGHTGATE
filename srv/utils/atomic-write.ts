import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

/** Writes to a temporary file next to `dest` and renames it, so a reader never sees a half-written file. */
export async function writeFileAtomically(dest: string, body: Uint8Array | string): Promise<void> {
    const tmp = `${dest}.${process.pid}.${randomUUID()}.part`;
    try {
        await writeFile(tmp, body);
        await rename(tmp, dest);
    } catch (e) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw e;
    }
}
