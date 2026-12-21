// JSON-RPC client for a Midnight node over WebSocket. The crawler reads blocks through it, without the Midnight Indexer.

import WebSocket from 'ws';
import cds from '@sap/cds';
import { redactUrlCredentials } from '../utils/redact-url';
import { errorMessage } from '../utils/errors';
const log = cds.log('nightgate:node');

export interface NodeProviderConfig {
    nodeUrl: string;          // ws://localhost:9944
    requestTimeout?: number;  // ms, default 30000
    reconnectInterval?: number; // ms, default 5000
    maxReconnectAttempts?: number; // default 10
    pingInterval?: number; // ms, default 30000, 0 turns it off. No answer within one interval closes the socket.
}

export interface BlockHeader {
    parentHash: string;
    number: string;      // hex-encoded block number
    stateRoot: string;
    extrinsicsRoot: string;
    digest: {
        logs: string[];
    };
}

export interface SignedBlock {
    block: {
        header: BlockHeader;
        extrinsics: string[];  // hex-encoded extrinsics
    };
    justifications: unknown;
}

/** A node answer that is text, such as a hash or a storage value. The node answers null for an unknown hash or key. */
export function nodeText(answer: unknown): string | null {
    return typeof answer === 'string' ? answer : null;
}

export interface RuntimeVersion {
    specName: string;
    implName: string;
    specVersion: number;
    implVersion: number;
    transactionVersion: number;
}

interface JsonRpcRequest {
    jsonrpc: '2.0';
    id: number;
    method: string;
    params: unknown[];
}

interface JsonRpcResponse {
    jsonrpc: '2.0';
    id?: number | null; // null on the one error a node sends for a whole batch frame
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
    method?: string;     // for subscription notifications
    params?: {           // for subscription notifications
        subscription: string;
        result: unknown;
    };
}

interface PendingRequest {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
    /** True for a call sent inside a batch frame. */
    batch?: boolean;
}

/** The node refused a batch frame as a whole, for example because its answer is over the node's size limit. A smaller frame can pass. */
export class RpcBatchRefusedError extends Error {
    constructor(readonly code: number, message: string) {
        super(message);
        this.name = 'RpcBatchRefusedError';
    }
}

type SubscriptionCallback = (result: unknown) => void | Promise<void>;

/** Caps the reconnect delay at reconnectInterval times this factor. With the defaults that is one attempt a minute. */
const MAX_RECONNECT_DELAY_FACTOR = 12;
const ORPHAN_NOTIFICATIONS_PER_ID = 16;
const ORPHAN_SUBSCRIPTIONS_MAX = 32;

export class MidnightNodeProvider {
    private ws: WebSocket | null = null;
    private requestId: number = 0;
    private pendingRequests: Map<number, PendingRequest> = new Map();
    private subscriptions: Map<string, SubscriptionCallback> = new Map();
    private connected: boolean = false;
    private reconnecting: boolean = false;
    /** Set by `disconnect()`. A reconnect that was already under way then stops instead of opening a socket nobody uses. */
    private closed: boolean = false;
    private reconnectAttempts: number = 0;
    private config: Required<NodeProviderConfig>;
    private onReconnectCallback: (() => Promise<void>) | null = null;
    private onReconnectFailedCallback: (() => void) | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private orphanNotifications: Map<string, unknown[]> = new Map();
    private heartbeat: ReturnType<typeof setInterval> | null = null;
    private alive = true;

    constructor(config: NodeProviderConfig) {
        this.config = {
            nodeUrl: config.nodeUrl,
            requestTimeout: config.requestTimeout || 30000,
            reconnectInterval: config.reconnectInterval || 5000,
            maxReconnectAttempts: config.maxReconnectAttempts || 10,
            pingInterval: config.pingInterval ?? 30000
        };
    }

    async connect(): Promise<void> {
        this.closed = false;
        return new Promise((resolve, reject) => {
            try {
                const ws = new WebSocket(this.config.nodeUrl, { handshakeTimeout: this.config.requestTimeout });
                this.ws = ws;

                this.ws.on('open', () => {
                    this.connected = true;
                    this.reconnecting = false;
                    this.reconnectAttempts = 0;
                    this.reconnectAbandonSignalled = false;
                    log.info(`Connected to ${redactUrlCredentials(this.config.nodeUrl)}`);
                    this.startHeartbeat(ws);
                    resolve();
                });

                this.ws.on('message', (data: WebSocket.Data) => {
                    this.alive = true;
                    this.handleMessage(data.toString());
                });

                this.ws.on('pong', () => { this.alive = true; });

                this.ws.on('error', (error: Error) => {
                    log.error('WebSocket error:', error.message);
                    if (!this.connected) {
                        reject(error);
                    }
                });

                this.ws.on('close', () => {
                    this.stopHeartbeat();
                    const wasConnected = this.connected;
                    this.connected = false;
                    this.rejectAllPending('Connection closed');
                    this.subscriptions.clear();
                    this.orphanNotifications.clear();

                    if (!wasConnected) {
                        reject(new Error(`WebSocket closed before connection established to ${redactUrlCredentials(this.config.nodeUrl)}`));
                        return;
                    }

                    if (!this.reconnecting) {
                        log.warn('Connection lost, attempting reconnect...');
                        this.attemptReconnect();
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    /** A connection dropped silently, for example by a proxy, never reports an error.
     *  Closing the socket after one silent interval lets the reconnect start. */
    private startHeartbeat(socket: WebSocket): void {
        this.stopHeartbeat();
        this.alive = true;
        if (this.config.pingInterval <= 0) return;
        this.heartbeat = setInterval(() => {
            if (!this.alive) {
                log.warn(`No answer from ${redactUrlCredentials(this.config.nodeUrl)} within ${this.config.pingInterval}ms; closing the socket`);
                this.stopHeartbeat();
                socket.terminate();
                return;
            }
            this.alive = false;
            try { socket.ping(); } catch { /* the close handler takes over */ }
        }, this.config.pingInterval);
    }

    private stopHeartbeat(): void {
        if (this.heartbeat) {
            clearInterval(this.heartbeat);
            this.heartbeat = null;
        }
    }

    async disconnect(): Promise<void> {
        this.closed = true;
        this.reconnecting = false;
        this.stopHeartbeat();

        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        this.rejectAllPending('Disconnecting');

        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        this.connected = false;
        this.subscriptions.clear();
        this.orphanNotifications.clear();
        log.info('Disconnected');
    }

    isConnected(): boolean {
        return this.connected;
    }

    setOnReconnect(callback: () => Promise<void>): void {
        this.onReconnectCallback = callback;
    }

    /** Called once per outage when maxReconnectAttempts is exceeded. Reconnecting goes on. */
    setOnReconnectFailed(callback: () => void): void {
        this.onReconnectFailedCallback = callback;
    }

    private reconnectAbandonSignalled = false;

    private attemptReconnect(): void {
        if (this.closed || this.reconnecting) return;
        // Never give up on the node. After maxReconnectAttempts, report the failure once
        // and keep retrying. Stopping would freeze the index while the crawler still looks running.
        if (this.reconnectAttempts >= this.config.maxReconnectAttempts && !this.reconnectAbandonSignalled) {
            log.error(`Node unreachable after ${this.config.maxReconnectAttempts} attempts; sync marked errored, reconnecting continues every ${this.config.reconnectInterval * MAX_RECONNECT_DELAY_FACTOR}ms`);
            this.reconnectAbandonSignalled = true;
            if (this.onReconnectFailedCallback) {
                try { this.onReconnectFailedCallback(); } catch { /* best-effort signal */ }
            }
        }

        this.reconnecting = true;
        this.reconnectAttempts++;

        const delay = this.config.reconnectInterval * Math.min(this.reconnectAttempts, MAX_RECONNECT_DELAY_FACTOR);
        log.info(`Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);

        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            try {
                await this.connect();
                if (this.closed) {
                    await this.disconnect();
                    return;
                }
                log.info('Reconnected successfully');
                if (this.onReconnectCallback) {
                    try {
                        await this.onReconnectCallback();
                    } catch (cbErr) {
                        log.error('Reconnect callback failed:', errorMessage(cbErr));
                    }
                }
            } catch (err) {
                if (this.closed) return;
                log.error('Reconnect failed:', errorMessage(err));
                this.reconnecting = false;
                this.attemptReconnect();
            }
        }, delay);
    }

    /** The answer is not validated. The typed methods below state the shape the node documents for each call. */
    async rpc(method: string, params: unknown[] = []): Promise<unknown> {
        const ws = this.ws;
        if (!ws || !this.connected) {
            throw new Error('Not connected to Midnight Node');
        }

        const id = ++this.requestId;

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pendingRequests.delete(id);
                reject(new Error(`RPC timeout: ${method} (${this.config.requestTimeout}ms)`));
            }, this.config.requestTimeout);

            this.pendingRequests.set(id, { resolve, reject, timeout });

            const request: JsonRpcRequest = {
                jsonrpc: '2.0',
                id,
                method,
                params
            };

            ws.send(JSON.stringify(request));
        });
    }

    /** Sends all calls in one JSON-RPC batch. Results come back in input order. Rejects if any call fails. */
    async rpcBatch(requests: Array<{ method: string; params?: unknown[] }>): Promise<unknown[]> {
        if (!this.ws || !this.connected) {
            throw new Error('Not connected to Midnight Node');
        }
        if (requests.length === 0) return [];

        const ids: number[] = [];
        const promises: Promise<unknown>[] = [];

        for (const req of requests) {
            const id = ++this.requestId;
            ids.push(id);
            promises.push(new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                    this.pendingRequests.delete(id);
                    reject(new Error(`RPC timeout: ${req.method} (${this.config.requestTimeout}ms) in a batch frame of ${requests.length} calls`));
                }, this.config.requestTimeout);
                this.pendingRequests.set(id, { resolve, reject, timeout, batch: true });
            }));
        }

        const payload: JsonRpcRequest[] = requests.map((req, i) => ({
            jsonrpc: '2.0',
            id: ids[i],
            method: req.method,
            params: req.params ?? []
        }));

        this.ws.send(JSON.stringify(payload));
        return Promise.all(promises);
    }

    private handleMessage(raw: string): void {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            log.warn('Invalid JSON message received');
            return;
        }

        if (Array.isArray(parsed)) {
            for (const msg of parsed) {
                this.handleSingleMessage(msg as JsonRpcResponse);
            }
            return;
        }
        this.handleSingleMessage(parsed as JsonRpcResponse);
    }

    private handleSingleMessage(message: JsonRpcResponse): void {
        if (message.method && message.params?.subscription) {
            const callback = this.subscriptions.get(message.params.subscription);
            if (callback) {
                this.invokeSubscriptionCallback(callback, message.params.result);
            } else {
                // The node sends the current head before the subscribe call has returned the id.
                // Buffer it so it is not lost.
                this.bufferOrphan(message.params.subscription, message.params.result);
            }
            return;
        }

        if (message.id === null) {
            this.rejectBatchFrames(message.error);
            return;
        }

        if (message.id !== undefined) {
            const pending = this.pendingRequests.get(message.id);
            if (pending) {
                clearTimeout(pending.timeout);
                this.pendingRequests.delete(message.id);

                if (message.error) {
                    pending.reject(new Error(
                        `RPC error ${message.error.code}: ${message.error.message}`
                    ));
                } else {
                    pending.resolve(message.result);
                }
            }
        }
    }

    // An error without an id answers a whole batch frame and does not say which one. Every frame in flight is rejected,
    // because waiting would end each of their calls in a timeout that looks like a slow node.
    private rejectBatchFrames(error: JsonRpcResponse['error']): void {
        const detail = typeof error?.data === 'string' ? ` (${error.data})` : '';
        const refused = new RpcBatchRefusedError(error?.code ?? 0, `RPC batch refused ${error?.code ?? '?'}: ${error?.message ?? 'no reason given'}${detail}`);
        let rejected = 0;
        for (const [id, pending] of this.pendingRequests) {
            if (!pending.batch) continue;
            clearTimeout(pending.timeout);
            this.pendingRequests.delete(id);
            pending.reject(refused);
            rejected++;
        }
        if (rejected === 0) log.warn(`${refused.message}, with no batch frame in flight`);
    }

    private rejectAllPending(reason: string): void {
        for (const [, pending] of this.pendingRequests) {
            clearTimeout(pending.timeout);
            pending.reject(new Error(reason));
        }
        this.pendingRequests.clear();
    }

    /** Null for a hash the node does not know. */
    async getHeader(hash?: string): Promise<BlockHeader | null> {
        return this.rpc('chain_getHeader', hash ? [hash] : []) as Promise<BlockHeader | null>;
    }

    /** Null for a hash the node does not know. */
    async getBlock(hash: string): Promise<SignedBlock | null> {
        return this.rpc('chain_getBlock', [hash]) as Promise<SignedBlock | null>;
    }

    /** Null for a height above the node's best block. */
    async getBlockHash(height: number): Promise<string | null> {
        return nodeText(await this.rpc('chain_getBlockHash', [height]));
    }

    async getFinalizedHead(): Promise<string> {
        return this.rpc('chain_getFinalizedHead') as Promise<string>;
    }

    async getStorage(key: string, blockHash?: string): Promise<string | null> {
        return nodeText(await this.rpc('state_getStorage', blockHash ? [key, blockHash] : [key]));
    }

    async getRuntimeVersion(blockHash?: string): Promise<RuntimeVersion> {
        return this.rpc('state_getRuntimeVersion', blockHash ? [blockHash] : []) as Promise<RuntimeVersion>;
    }

    /** SCALE-encoded runtime metadata. */
    async getMetadata(blockHash?: string): Promise<string> {
        return this.rpc('state_getMetadata', blockHash ? [blockHash] : []) as Promise<string>;
    }

    private invokeSubscriptionCallback(callback: SubscriptionCallback, result: unknown): void {
        try {
            const r = callback(result);
            if (r && typeof r.then === 'function') {
                void r.catch((err: unknown) => {
                    const errMsg = errorMessage(err);
                    log.error('Subscription callback failed:', errMsg);
                });
            }
        } catch (err) {
            const errMsg = errorMessage(err);
            log.error('Subscription callback failed:', errMsg);
        }
    }

    /** Kept small on purpose. Late notifications for an id that is already unsubscribed would otherwise pile up until the next reconnect. */
    private bufferOrphan(subscriptionId: string, result: unknown): void {
        let buf = this.orphanNotifications.get(subscriptionId);
        if (!buf) {
            if (this.orphanNotifications.size >= ORPHAN_SUBSCRIPTIONS_MAX) {
                const oldest = this.orphanNotifications.keys().next().value;
                if (oldest !== undefined) this.orphanNotifications.delete(oldest);
            }
            buf = [];
            this.orphanNotifications.set(subscriptionId, buf);
        }
        buf.push(result);
        if (buf.length > ORPHAN_NOTIFICATIONS_PER_ID) buf.shift();
    }

    private registerSubscription(subscriptionId: string, callback: SubscriptionCallback): void {
        this.subscriptions.set(subscriptionId, callback);
        const buffered = this.orphanNotifications.get(subscriptionId);
        if (buffered) {
            this.orphanNotifications.delete(subscriptionId);
            for (const result of buffered) this.invokeSubscriptionCallback(callback, result);
        }
    }

    async subscribeFinalizedHeads(callback: (header: BlockHeader) => void): Promise<string> {
        const subscriptionId = await (this.rpc('chain_subscribeFinalizedHeads', []) as Promise<string>);
        this.registerSubscription(subscriptionId, result => callback(result as BlockHeader));
        return subscriptionId;
    }

    async unsubscribeFinalizedHeads(subscriptionId: string): Promise<boolean> {
        this.subscriptions.delete(subscriptionId);
        this.orphanNotifications.delete(subscriptionId);
        return this.rpc('chain_unsubscribeFinalizedHeads', [subscriptionId]) as Promise<boolean>;
    }

    static parseBlockNumber(hex: string): number {
        const n = parseInt(hex, 16);
        if (isNaN(n)) {
            throw new Error(`Invalid block number hex: "${hex}"`);
        }
        return n;
    }
}
