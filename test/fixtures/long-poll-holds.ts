import { vi } from 'vitest';

/** One hold of a long-polling handler: the value it started from, the time it was given and how often it read again. */
export interface Hold { first: unknown; waitMs: number; reads: number }

/** Records every hold of the booted server until `stop`. `held` settles when the first hold begins. */
export function watchHolds(): { holds: Hold[]; held: Promise<void>; stop: () => void } {
    // The booted service runs the compiled module, so the spy goes on the copy Node's require loaded.
    const longPoll: typeof import('../../srv/utils/long-poll') = require('../../srv/utils/long-poll');
    const original = longPoll.holdUntil;
    const holds: Hold[] = [];
    let holding!: () => void;
    const held = new Promise<void>((resolve) => { holding = resolve; });
    const spy = vi.spyOn(longPoll, 'holdUntil').mockImplementation((req, waitMs, pool, first, read, done) => {
        const hold: Hold = { first, waitMs, reads: 0 };
        holds.push(hold);
        holding();
        return original(req, waitMs, pool, first, () => { hold.reads++; return read(); }, done);
    });
    return { holds, held, stop: () => spy.mockRestore() };
}
