/** srv/midnight/worker-rpc/dispatch.ts: one reply per call on the call's port, errors carried with their causes. */

import { describe, it, expect, vi } from 'vitest';
import { createDispatcher, type WorkerRpcReply } from '../../srv/midnight/worker-rpc/dispatch';
import { NightgateError } from '../../srv/utils/errors';
import { callWorker } from '../fixtures/worker-call';

const call = (dispatch: (msg: unknown) => Promise<void>, method: string, args: unknown) => callWorker<WorkerRpcReply>(dispatch, method, args).reply;

describe('createDispatcher', () => {
    const warn = vi.fn();
    const dispatch = createDispatcher({
        echo: async (args) => ({ got: args }),
        fail: async () => { throw new Error('outer', { cause: new Error('inner') }); },
        uncloneable: async () => ({ callback: () => 1 }),
        coded: async () => { throw new NightgateError('NOT_FOUND', 'no such contract'); }
    }, warn);

    it('answers a known method with its result', async () => {
        await expect(call(dispatch, 'echo', { a: 1n })).resolves.toEqual({ ok: true, result: { got: { a: 1n } } });
    });

    it('answers an unknown method with an error reply, never with silence', async () => {
        const reply = await call(dispatch, 'nope', {});
        expect(reply.ok).toBe(false);
        if (!reply.ok) expect(reply.error.message).toContain('Unknown method: nope');
    });

    it('flattens the cause chain into the error reply', async () => {
        const reply = await call(dispatch, 'fail', {});
        expect(reply.ok).toBe(false);
        if (!reply.ok) {
            expect(reply.error.name).toBe('Error');
            expect(reply.error.message).toContain('inner');
            expect(reply.error.causes).toEqual(['inner']);
        }
    });

    it('answers with an error when the result cannot be sent to the other thread, and keeps serving', async () => {
        const reply = await call(dispatch, 'uncloneable', {});
        expect(reply.ok).toBe(false);
        if (!reply.ok) expect(reply.error.message).toMatch(/the result of 'uncloneable' could not be sent: .*could not be cloned/);
        await expect(call(dispatch, 'echo', 1)).resolves.toEqual({ ok: true, result: { got: 1 } });
    });

    it('carries a coded error so the main thread rebuilds it', async () => {
        const reply = await call(dispatch, 'coded', {});
        expect(reply.ok).toBe(false);
        if (!reply.ok) expect(reply.error.nightgate).toMatchObject({ code: 'NOT_FOUND', message: 'no such contract' });
    });

    it('announces the start of a call on its port before the reply', async () => {
        const echo = callWorker(dispatch, 'echo', 1);
        await echo.reply;
        expect(echo.seen).toEqual([{ kind: 'started' }, { ok: true, result: { got: 1 } }]);
    });

    it('logs and ignores a message that is not a call', async () => {
        await dispatch({ kind: 'something' });
        expect(warn).toHaveBeenCalledWith('warn', expect.stringContaining('unexpected message'));
    });

    it('logs a message that JSON cannot print instead of throwing', async () => {
        warn.mockClear();
        await expect(dispatch(undefined)).resolves.toBeUndefined();
        await expect(dispatch({ kind: 'something', amount: 5n })).resolves.toBeUndefined();
        expect(warn.mock.calls.map(c => c[1])).toEqual(['unexpected message: undefined', "unexpected message: { kind: 'something', amount: 5n }"]);
    });
});

describe('createDispatcher, one call at a time', () => {
    const watched = (dispatch: (msg: unknown) => Promise<void>, method: string) => callWorker<WorkerRpcReply>(dispatch, method, null);
    function gated() {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const handlers = { slow: async () => { await gate; return 'slow'; }, fast: vi.fn(async () => 'fast'), broken: async () => { throw new Error('broken'); } };
        return { handlers, release };
    }

    it('a queued call is announced as started only when the call before it has replied', async () => {
        const { handlers, release } = gated();
        const dispatch = createDispatcher(handlers, vi.fn(), { oneAtATime: true });
        const first = watched(dispatch, 'slow');
        const second = watched(dispatch, 'fast');
        // The start notice crosses a port, so a call that was not queued has run by the time it arrives.
        await vi.waitUntil(() => first.seen.length > 0);
        expect(first.seen).toEqual([{ kind: 'started' }]);
        expect(handlers.fast).not.toHaveBeenCalled();
        expect(second.seen).toEqual([]);
        release();
        await Promise.all([first.reply, second.reply]);
        expect(first.seen).toEqual([{ kind: 'started' }, { ok: true, result: 'slow' }]);
        expect(second.seen).toEqual([{ kind: 'started' }, { ok: true, result: 'fast' }]);
    });

    it('a failed call does not hold the calls behind it', async () => {
        const dispatch = createDispatcher(gated().handlers, vi.fn(), { oneAtATime: true });
        const first = watched(dispatch, 'broken');
        const second = watched(dispatch, 'fast');
        await Promise.all([first.reply, second.reply]);
        expect(first.seen[1]).toMatchObject({ ok: false, error: { message: 'broken' } });
        expect(second.seen).toEqual([{ kind: 'started' }, { ok: true, result: 'fast' }]);
    });

    it('without the option every call starts at once', async () => {
        const { handlers, release } = gated();
        const dispatch = createDispatcher(handlers, vi.fn());
        const first = watched(dispatch, 'slow');
        const second = watched(dispatch, 'fast');
        await second.reply;
        expect(first.seen).toEqual([{ kind: 'started' }]);
        release();
        await first.reply;
    });
});
