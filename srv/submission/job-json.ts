// Writes and reads the JSON of a job's request, result and command columns.
// SPDX-License-Identifier: Apache-2.0

export function safeStringify(value: unknown): string {
    return JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v);
}

/** Reads a `request` or `result` column that `safeStringify` wrote, as the type its writer stored. Undefined when empty. */
export function parseJobJson<T = unknown>(stored: string | null | undefined): T | undefined {
    return stored ? JSON.parse(stored) as T : undefined;
}

/** Whether a value read from a job column is a JSON object. */
export function isJobObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A job's stored result as an object, null when it has none. A stored value that is no object comes back as `{ raw }` with its text. */
export function jobResultObject(stored: string | null | undefined): Record<string, unknown> | null {
    if (!stored) return null;
    try {
        const parsed = parseJobJson(stored);
        if (isJobObject(parsed)) return parsed;
    } catch { /* returned as text below */ }
    return { raw: stored };
}
