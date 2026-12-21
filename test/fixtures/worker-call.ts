import { MessageChannel, type MessagePort } from 'node:worker_threads';

/** A message a worker sends on the port of a call before the reply, such as `started` or `submit-intent`. */
export type CallNotice = { kind: string; [field: string]: any };

/** One call to a worker as the main thread sends it. `seen` holds every message on its port in order, and `port` is the main thread's end. */
export interface WorkerCall<Reply> {
    seen: unknown[];
    reply: Promise<Reply>;
    port: MessagePort;
}

/** Hands `deliver` a call over a new MessageChannel. A message with a `kind` is a notice for `onNotice`, the first without one is the reply. */
export function callWorker<Reply>(
    deliver: (message: unknown) => unknown, method: string, args: unknown,
    onNotice: (notice: CallNotice, port: MessagePort) => void = () => undefined
): WorkerCall<Reply> {
    const { port1, port2 } = new MessageChannel();
    const seen: unknown[] = [];
    const reply = new Promise<Reply>((resolve) => {
        port2.on('message', (message: CallNotice | Reply) => {
            seen.push(message);
            if (typeof message === 'object' && message !== null && 'kind' in message) {
                onNotice(message, port2);
                return;
            }
            port2.close();
            resolve(message as Reply);
        });
    });
    void deliver({ kind: 'rpc', method, args, port: port1 });
    return { seen, reply, port: port2 };
}
