import { EventEmitter } from 'node:events';
import type { MessagePort } from 'node:worker_threads';

/** A message the main thread posts to a worker. */
export type PostedMessage = { kind: string; [field: string]: any };
/** A call: its method, its arguments and the port the reply goes to. */
export type RpcCall = { kind: 'rpc'; method: string; args: any; port: MessagePort };
/** The reply to a call, sent as it is, so a test can send a malformed one. Undefined leaves the call open. */
export type Responder = (call: RpcCall, worker: FakeWorker) => unknown;

/** A Worker that reports `ready` on the next turn and answers each call with `respond`, also on the next turn. */
export class FakeWorker extends EventEmitter {
    readonly sent: PostedMessage[] = [];
    /** The reply ports of the calls, in order, for a test that answers by hand. */
    readonly ports: MessagePort[] = [];
    terminated = false;
    unrefed = false;
    respond: Responder = fakeWorkers.respond;

    constructor(readonly entry: string, readonly opts: { workerData?: any } = {}) {
        super();
        setImmediate(() => this.emit('message', { kind: 'ready' }));
    }

    postMessage(message: PostedMessage): void {
        this.sent.push(message);
        if (message.kind !== 'rpc' || !message.port) return;
        const call = message as RpcCall;
        this.ports.push(call.port);
        const reply = this.respond(call, this);
        if (reply !== undefined) setImmediate(() => call.port.postMessage(reply));
    }

    unref(): void { this.unrefed = true; }

    async terminate(): Promise<void> {
        this.terminated = true;
        this.emit('exit', 0);
    }
}

/** The workers built since the last reset, oldest first, and the responder a new worker starts with. */
export const fakeWorkers = {
    all: [] as FakeWorker[],
    respond: (() => undefined) as Responder,
    latest(): FakeWorker | undefined { return this.all.at(-1); },
    reset(): void { this.all.length = 0; this.respond = () => undefined; }
};

/** `node:worker_threads` with its Worker replaced by FakeWorker. Use it as the result of `vi.mock('node:worker_threads', ...)`. */
export function workerThreadsWithFakeWorker<T extends object>(actual: T): T {
    return {
        ...actual,
        Worker: class {
            constructor(entry: string, opts?: { workerData?: unknown }) {
                const worker = new FakeWorker(entry, opts);
                fakeWorkers.all.push(worker);
                return worker;
            }
        }
    };
}
