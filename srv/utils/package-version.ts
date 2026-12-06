/** The running NIGHTGATE version from package.json; 'unknown' in a package layout without it. No imports. */
export function packageVersion(): string {
    try {
        return String((require('../../package.json') as { version?: string }).version ?? 'unknown');
    } catch {
        return 'unknown';
    }
}
