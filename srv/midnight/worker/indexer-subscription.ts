// One-shot reads over the indexer's GraphQL subscriptions. It holds no server state, so the presync tool loads it too.

const importWs = () => import('ws');
let wsModule: ReturnType<typeof importWs> | undefined;
function loadWs(): ReturnType<typeof importWs> {
    wsModule ??= importWs().catch((e) => { wsModule = undefined; throw e; });
    return wsModule;
}

/** The `data` of a subscription message, as it comes off the wire. */
export type SubscriptionData = Record<string, { height?: unknown; timestamp?: unknown; ledgerParameters?: unknown; maxId?: string | number | null } | null | undefined>;

/** Opens a GraphQL subscription on the indexer and returns its first answer. Null on any error or after 10 s. */
export async function oneShotSubscription<T>(wsUrl: string, query: string, pick: (data: SubscriptionData | undefined) => T | null): Promise<T | null> {
    try {
        const { default: WebSocket } = await loadWs();
        return await new Promise<T | null>((resolve) => {
            const sock = new WebSocket(wsUrl, 'graphql-transport-ws');
            let settled = false;
            const done = (v: T | null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { sock.close(); } catch { /* already closed */ }
                resolve(v);
            };
            const timer = setTimeout(() => done(null), 10_000);
            sock.on('open', () => sock.send(JSON.stringify({ type: 'connection_init' })));
            sock.on('message', (buf: Buffer) => {
                try {
                    const m: { type?: string; payload?: { data?: SubscriptionData } } = JSON.parse(buf.toString());
                    if (m.type === 'connection_ack') {
                        sock.send(JSON.stringify({ id: '1', type: 'subscribe', payload: { query } }));
                    } else if (m.type === 'next') {
                        done(pick(m.payload?.data));
                    } else if (m.type === 'error' || m.type === 'complete') {
                        done(null);
                    }
                } catch { done(null); }
            });
            sock.on('error', () => done(null));
            sock.on('close', () => done(null));
        });
    } catch { return null; }
}

export type LedgerEventStream = 'dust' | 'zswap';
const STREAM_FIELD: Record<LedgerEventStream, string> = { dust: 'dustLedgerEvents', zswap: 'zswapLedgerEvents' };

/** The newest event id of a ledger event stream, the target of a wallet's `appliedIndex`. Null when the indexer does not answer. */
export async function readLedgerEventStreamTip(wsUrl: string, stream: LedgerEventStream): Promise<bigint | null> {
    const field = STREAM_FIELD[stream];
    const maxId = await oneShotSubscription(wsUrl, `subscription { ${field}(id: 0) { id maxId } }`, (data) => data?.[field]?.maxId ?? null);
    return maxId == null ? null : BigInt(String(maxId));
}
