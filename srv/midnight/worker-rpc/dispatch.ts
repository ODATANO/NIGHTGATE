// Runs calls from the owning thread. One reply per call: `{ ok: true, result }` or `{ ok: false, error }`.
// Does not import `@sap/cds`, because the worker threads load it.

import type { MessagePort } from 'node:worker_threads';
import { inspect } from 'node:util';
import { errorName, formatErrWithCauses } from '../../utils/format-error';
import { findNightgateError, type NightgateErrorPayload } from '../../utils/errors';
import { causeMessages } from '../submit-error-classification';

export type WorkerRpcHandlers = Record<string, (args: unknown) => Promise<unknown>>;

export interface WorkerRpcRequest {
    kind: 'rpc';
    method: string;
    args: unknown;
    port: MessagePort;
}

/** The worker's error reply. `nightgate` carries our own coded error, so it reaches the caller intact. */
export interface WorkerRpcErrorPayload {
    name: string;
    message: string;
    causes: string[];
    nightgate?: NightgateErrorPayload;
}

export type WorkerRpcReply = { ok: true; result: unknown } | { ok: false; error: WorkerRpcErrorPayload };

/** Sent on the call's port before the method runs, so the caller can tell queue time from run time. */
export interface WorkerRpcStarted { kind: 'started' }

export function isWorkerRpcRequest(msg: unknown): msg is WorkerRpcRequest {
    const m = msg as Partial<WorkerRpcRequest> | null;
    return !!m && m.kind === 'rpc' && typeof m.method === 'string' && !!m.port;
}

/** The error reply for a thrown value. */
export function errorReplyOf(err: unknown): WorkerRpcErrorPayload {
    const error: WorkerRpcErrorPayload = { name: errorName(err), message: formatErrWithCauses(err), causes: causeMessages(err) };
    const coded = findNightgateError(err);
    if (coded) error.nightgate = coded.toPayload();
    return error;
}

export interface DispatcherOptions {
    /** Runs the calls one after another in arrival order. `started` then says that the worker works on this call and on no other. */
    oneAtATime?: boolean;
}

export function createDispatcher(handlers: WorkerRpcHandlers, log: (level: 'warn', message: string) => void, options: DispatcherOptions = {}): (msg: unknown) => Promise<void> {
    const run = async ({ method, args, port }: WorkerRpcRequest): Promise<void> => {
        let reply: WorkerRpcReply;
        try {
            port.postMessage({ kind: 'started' } satisfies WorkerRpcStarted);
            const fn = handlers[method];
            if (!fn) throw new Error(`Unknown method: ${method}`);
            reply = { ok: true, result: await fn(args) };
        } catch (err: unknown) {
            reply = { ok: false, error: errorReplyOf(err) };
        }
        try {
            port.postMessage(reply);
        } catch (err) {
            // A result that cannot be copied to the other thread. The caller gets that as its error, and the worker goes on.
            const error: WorkerRpcErrorPayload = { name: errorName(err), message: `the result of '${method}' could not be sent: ${formatErrWithCauses(err)}`, causes: [] };
            port.postMessage({ ok: false, error } satisfies WorkerRpcReply);
        } finally {
            port.close();
        }
    };
    let last: Promise<void> = Promise.resolve();
    return (msg: unknown): Promise<void> => {
        if (!isWorkerRpcRequest(msg)) {
            log('warn', `unexpected message: ${inspect(msg, { depth: 1, breakLength: Infinity }).slice(0, 80)}`);
            return Promise.resolve();
        }
        if (!options.oneAtATime) return run(msg);
        const mine = last.then(() => run(msg));
        // A call that failed to reply must not stop the calls behind it.
        last = mine.catch(() => undefined);
        return mine;
    };
}
