/**
 * Receives calls from the main thread and runs the matching method.
 */

import { type MessagePort } from 'node:worker_threads';
import { runInRpcScope, intentAnnounced } from './cancellation';
import { SUBMIT_METHODS, isSubmittingMethod, WORKER_ROTATING, RpcErrorPayload } from '../wallet-worker-protocol';
import { classifySubmitFailure } from '../submit-error-classification';
import { errorReplyOf } from '../worker-rpc/dispatch';
import { facades, log, type RpcRequest, type RpcOk, type RpcErr } from './context';
import { facadeHandlers, withSessionLocks, submitLockKeys, resolveSaveAckWaiter, applySaveAck } from './facades';
import { tokenHandlers } from './tokens';
import { contractHandlers } from './contracts';
import { sponsorHandlers } from './sponsor';
import { rotationHandlers, rotationState, rotateIfDue } from './rotation';
import { retainGeneration } from './artifacts';

const handlerTable = { ...facadeHandlers, ...rotationHandlers, ...tokenHandlers, ...contractHandlers, ...sponsorHandlers };
/** The worker's methods by name. The main thread types its calls from this table. */
export type WalletWorkerHandlers = typeof handlerTable;
// Each handler names its own argument type. The arguments arrive untyped from the main thread.
export const handlers: Record<string, (args: never) => Promise<unknown>> = handlerTable;

export async function handleMessage(msg: unknown): Promise<void> {
    const m = msg as { kind?: unknown; seq?: number; sessionId?: unknown; port?: unknown } | null | undefined;
    if (m?.kind === 'state-save-ack') {
        resolveSaveAckWaiter(m.seq as number);
        const entry = facades.get(String(m.sessionId ?? ''));
        if (entry) applySaveAck(entry, m.seq as number);
        return;
    }
    if (m?.kind !== 'rpc' || !m.port) {
        log('warn', `unexpected message: ${JSON.stringify(msg).slice(0, 80)}`);
        return;
    }
    const { method, args, port } = msg as RpcRequest;
    await dispatch(method, args, port);
}

async function dispatch(method: string, args: unknown, port: MessagePort): Promise<void> {
    if (rotationState.draining) {
        port.postMessage({ ok: false, error: { name: WORKER_ROTATING, message: 'wallet worker takes no new calls before its planned restart or shutdown; retry', causes: [] } } satisfies RpcErr);
        port.close();
        return;
    }
    // Only a call that may send a tx delays a planned restart.
    const submitting = isSubmittingMethod(method);
    let announced = false;
    try {
        const fn = handlers[method];
        if (!fn) throw new Error(`Unknown method: ${method}`);
        // Submitting methods get the reply port to announce their tx before sending.
        const callArgs = submitting ? { ...(args as object), __replyPort: port } : args;
        // Keeps the contract's files from being cleaned up while the call runs.
        const releaseGeneration = retainGeneration((args as { registration?: { artifactDigest?: string } } | undefined)?.registration?.artifactDigest);
        if (submitting) rotationState.inflight++;
        const cancel = new AbortController();
        const onCancel = (m: { kind?: unknown } | null): void => { if (m?.kind === 'cancel') cancel.abort(); };
        port.on('message', onCancel);
        let result: unknown;
        try {
            result = await runInRpcScope(method, cancel.signal, async () => {
                try {
                    return await (SUBMIT_METHODS.has(method)
                        ? withSessionLocks(submitLockKeys(args), () => fn(callArgs as never))
                        : fn(callArgs as never));
                } catch (err) {
                    announced = intentAnnounced();
                    throw err;
                }
            });
        } finally {
            port.off('message', onCancel);
            if (submitting) rotationState.inflight--;
            releaseGeneration();
        }
        port.postMessage({ ok: true, result } satisfies RpcOk);
    } catch (err: unknown) {
        const payload: RpcErrorPayload = errorReplyOf(err);
        // Classify here, where the original SDK error objects are still available.
        if (submitting) {
            const info = classifySubmitFailure(err, { announced });
            payload.code = info.code;
            if (info.ledgerCode) payload.ledgerCode = info.ledgerCode;
            if (Number.isInteger(info.blockHeight)) payload.blockHeight = info.blockHeight;
        }
        port.postMessage({ ok: false, error: payload } satisfies RpcErr);
    } finally {
        port.close();
        rotateIfDue();
    }
}
