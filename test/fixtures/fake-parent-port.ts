import { EventEmitter } from 'node:events';
import type { MessagePort } from 'node:worker_threads';

/** A message a worker sends to the main thread. */
export type PostedMessage = { kind: string; [field: string]: any };
/** A private state call of the worker: its proxy, the method, the arguments and the port the answer goes to. */
export type PrivateStateCall = { kind: 'private-state-rpc'; proxyId: string; method: string; args: any[]; port: MessagePort };

/** The parentPort of a worker thread. A message to the worker arrives with `emit('message', ...)`, and what the worker sends is in `posted`.
 *  Vitest clears the calls of every mock before each test, so `posted` is a list of its own and keeps what a module sent at load. */
export class FakeParentPort extends EventEmitter {
    readonly posted: PostedMessage[] = [];
    /** False makes `parentPort` null, as outside a worker thread. */
    inWorkerThread = true;
    /** The answer to a private state call. Undefined, from the function or in its place, leaves the call unanswered. */
    answerPrivateState: ((call: PrivateStateCall) => unknown) | undefined;
    /** The saves acknowledged since the last `ackStateSaves`. */
    readonly acks: Array<{ sessionId: string; seq: number }> = [];
    #ackSave: ((save: PostedMessage) => void) | undefined;

    postMessage(message: PostedMessage): void {
        this.posted.push(message);
        if (message.kind === 'state-save') this.#ackSave?.(message);
        if (message.kind !== 'private-state-rpc' || !this.answerPrivateState) return;
        const call = message as PrivateStateCall;
        const answer = this.answerPrivateState(call);
        if (answer !== undefined) call.port.postMessage(answer);
    }

    /** Acknowledges each save that `only` selects, as the main thread does once it stored one. Returns the undo. */
    ackStateSaves(options: { only?: (save: PostedMessage) => boolean; delayMs?: number } = {}): () => void {
        this.acks.length = 0;
        const ack = (save: PostedMessage) => {
            this.acks.push({ sessionId: save.sessionId, seq: save.seq });
            this.emit('message', { kind: 'state-save-ack', sessionId: save.sessionId, seq: save.seq });
        };
        const ackSave = (save: PostedMessage) => {
            if (options.only && !options.only(save)) return;
            if (options.delayMs === undefined) ack(save);
            else setTimeout(() => ack(save), options.delayMs);
        };
        this.#ackSave = ackSave;
        return () => { if (this.#ackSave === ackSave) this.#ackSave = undefined; };
    }

    /** Forgets what the worker sent, stops acknowledging and answering, and runs in a worker thread again. */
    reset(): void {
        this.posted.length = 0;
        this.acks.length = 0;
        this.#ackSave = undefined;
        this.answerPrivateState = undefined;
        this.inWorkerThread = true;
    }
}

/** Answers private state calls from `store`, keyed by the private state id. A contract call carries the address, the id and the state. */
export function answerFromStore(store: Record<string, unknown>): (call: PrivateStateCall) => unknown {
    return (call) => {
        if (call.method === 'get') return { ok: true, result: store[String(call.args[1])] };
        if (call.method === 'set') store[String(call.args[1])] = call.args[2];
        return { ok: true, result: undefined };
    };
}

export const fakeParentPort = new FakeParentPort();

/** `node:worker_threads` with `parentPort` replaced by the fake. Use it as the result of `vi.mock('node:worker_threads', ...)`. */
export function workerThreadsWithFakeParentPort<T extends object>(actual: T): T {
    return { ...actual, get parentPort() { return fakeParentPort.inWorkerThread ? fakeParentPort : null; } };
}
