import type { ApplicationService, Request } from '@sap/cds';
import { vi, type Mock } from 'vitest';
import type { RequestAgentGrant } from '../../srv/utils/request-types';

/** What the fake `reject` returns: the error CAP would throw, with the status it answers. */
export type Rejection = Error & { status?: number; code?: string };

/** CAP's request type, with the two methods a test reads as mocks. */
export type FakeRequest = Request & { http: NonNullable<Request['http']>; reject: Mock<(reason: unknown, message?: string) => Rejection>; on: Mock };

export interface FakeRequestOptions {
    /** Leave it out for the default user; `undefined` means a request without a user. */
    user?: object;
    event?: string;
    headers?: Record<string, string>;
    /** Counts for the rate limit only when the request has no real user. */
    ip?: string;
    res?: object;
    /** The name of the entity a READ targets. */
    target?: string;
    query?: object;
}

/** A request as a CAP handler sees it. CAP's `reject` throws, this one returns the error, so the handler's `return` ends the call. */
export function fakeRequest(data: Record<string, unknown> = {}, options: FakeRequestOptions = {}): FakeRequest {
    const headers = options.headers ?? {};
    const req = {
        data,
        event: options.event,
        user: 'user' in options ? options.user : { id: 'test-user' },
        headers,
        _: { req: { headers } },
        http: { req: { headers, ip: options.ip }, res: options.res ?? { set: vi.fn() } },
        target: options.target === undefined ? undefined : { name: options.target },
        query: options.query,
        on: vi.fn(),
        reject: vi.fn(rejection)
    };
    // A double holds only the fields the handlers read.
    return req as unknown as FakeRequest;
}

function rejection(reason: unknown, message?: string): Rejection {
    if (reason instanceof Error) return reason;
    if (typeof reason === 'object' && reason !== null) return Object.assign(new Error(), reason);
    return Object.assign(new Error(message), { status: Number(reason) });
}

/** A handler as a test calls it. The test reads its answer field by field. */
export type FakeHandler = (req: Request) => Promise<any>;

/** CAP's service type. `on` keeps each handler in `handlers`, under its event. The handler is the last argument, as in CAP.
 *  `before` and `after` only record their calls. */
export type FakeService = ApplicationService & { handlers: Record<string, FakeHandler>; on: Mock; before: Mock; after: Mock; send: Mock };

export function fakeService(): FakeService {
    const handlers: Record<string, FakeHandler> = {};
    const on = vi.fn((event: string, ...rest: unknown[]) => { handlers[event] = rest[rest.length - 1] as FakeHandler; });
    return { handlers, on, before: vi.fn(), after: vi.fn(), send: vi.fn() } as unknown as FakeService;
}

/** The grant a token request runs under, with no right unless `patch` gives it. */
export function requestGrant(patch: Partial<RequestAgentGrant> = {}): RequestAgentGrant {
    return {
        ID: 'g1', sessionId: 's', userId: 'test-user', sponsorSessionId: null,
        allowedContracts: [], allowedCircuits: [], deployedContracts: [], allowedTokenTypes: [], mintedTokenTypes: [],
        allowDeploy: false, allowMaintenance: false, allowSwaps: false, allowTransfers: false,
        allowUnshieldedOffers: false, allowedUnshieldedTokenTypes: [], ...patch
    };
}
