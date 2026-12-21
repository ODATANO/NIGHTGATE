/** Reduces a URL to scheme, host and port before it is stored, logged or returned: the user part, the path and the query can each carry a token.
 *  Strings that are not valid URLs come back unchanged. */
export function redactUrlCredentials(url: string | undefined | null): string {
    if (!url) return '';
    try {
        const u = new URL(url);
        return `${u.protocol}//${u.host}`;
    } catch {
        return url;
    }
}
