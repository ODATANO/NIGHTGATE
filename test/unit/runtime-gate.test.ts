/** Write actions answer a retryable 503 until the start succeeded. Reads and compute-only actions stay reachable.
 *  The booted server runs with SKIP_AUTO_INIT, so the tests publish the offline state. */
import cds, { type Request } from '@sap/cds';
import { useBasicAuth } from '../fixtures/basic-auth';
import { fakeRequest, fakeService } from '../fixtures/fake-request';
import { __resetRuntimeStateForTests, publishRuntimeState, readRuntimeState, noteCrawlerRunning } from '../../srv/utils/runtime-state';
import { attachReadLimits, isRuntimeWriteEvent, runtimeUnavailableReason, RUNTIME_FREE_ACTIONS, __resetRunningReadsForTests } from '../../srv/utils/runtime-gate';
import { __resetRateLimitersForTests, rateLimitedTotals } from '../../srv/utils/rate-classes';
import { normalizeHttpError } from '../../srv/utils/http-errors';
import { WalletSessions } from '#cds-models/midnight';

useBasicAuth({ operator: { password: 'op-secret', roles: [] } });
const cap = cds.test(__dirname + '/../..');
const API = '/odata/v4/midnight';
const AUTH = { auth: { username: 'operator', password: 'op-secret' }, validateStatus: () => true };

// The booted server runs the compiled twin of runtime-state.js; the state is
// published through it so the gate inside the server sees it.
const serverRuntimeState: typeof import('../../srv/utils/runtime-state.js') = require('../../srv/utils/runtime-state.js');

afterEach(() => {
    serverRuntimeState.__resetRuntimeStateForTests();
    __resetRuntimeStateForTests();
});

describe('runtimeUnavailableReason', () => {
    test('is null when the runtime is active', () => {
        expect(runtimeUnavailableReason({ initialized: true, mode: 'active' })).toBeNull();
    });

    test('is null after a successful crawler-less start, which stays idle', () => {
        expect(runtimeUnavailableReason({ initialized: true, mode: 'idle' })).toBeNull();
    });

    test('says the runtime is offline without repeating the startup error', () => {
        const raw = 'SQLITE_CANTOPEN: unable to open C:/private/example.db (select * from midnight_SyncState)';
        const reason = runtimeUnavailableReason({ initialized: false, mode: 'offline', lastError: raw });
        expect(reason).toMatch(/offline/);
        expect(reason).not.toMatch(/SQLITE|private|example\.db|SyncState/);
    });

    test('treats idle as an outage only when the process was expected to initialise', () => {
        vi.stubEnv('SKIP_AUTO_INIT', 'true');
        expect(runtimeUnavailableReason({ initialized: false, mode: 'idle' })).toBeNull();
        vi.stubEnv('SKIP_AUTO_INIT', undefined);
        expect(runtimeUnavailableReason({ initialized: false, mode: 'idle' })).toMatch(/not completed startup/);
    });
});

describe('isRuntimeWriteEvent', () => {
    const srv = { name: 'NightgateService', model: cds.linked(cds.parse.cdl(`service NightgateService {
        action connectWallet();
        action sendToken();
        function getWalletBalance() returns String;
        action prepareDocumentProof();
    }`)) };

    test('gates unbound actions and entity writes', () => {
        expect(isRuntimeWriteEvent(srv, 'connectWallet')).toBe(true);
        expect(isRuntimeWriteEvent(srv, 'sendToken')).toBe(true);
        expect(isRuntimeWriteEvent(srv, 'CREATE')).toBe(true);
        expect(isRuntimeWriteEvent(srv, 'UPDATE')).toBe(true);
    });

    test('leaves reads, functions and compute-only actions alone', () => {
        expect(isRuntimeWriteEvent(srv, 'READ')).toBe(false);
        expect(isRuntimeWriteEvent(srv, 'getWalletBalance')).toBe(false);
        expect(isRuntimeWriteEvent(srv, 'prepareDocumentProof')).toBe(false);
        for (const action of RUNTIME_FREE_ACTIONS) expect(isRuntimeWriteEvent(srv, action)).toBe(false);
        // The whole grant administration only uses the database, so it works while the runtime starts.
        for (const action of ['createAgentGrant', 'createAgentGrants', 'updateAgentGrant', 'rotateAgentGrantToken', 'revokeAgentGrant']) {
            expect(RUNTIME_FREE_ACTIONS.has(action)).toBe(true);
        }
    });
});

describe('an offline state caused by the crawler alone', () => {
    test('ends once the crawler runs, so write actions are served again', () => {
        publishRuntimeState({ initialized: true, mode: 'offline', lastError: 'node unreachable', crawlerOnly: true });
        expect(runtimeUnavailableReason()).toMatch(/offline.*until resumeCrawler succeeds/);
        noteCrawlerRunning();
        expect(readRuntimeState()).toEqual({ initialized: true, mode: 'active' });
        expect(runtimeUnavailableReason()).toBeNull();
    });

    test('a failed submission start stays offline when the crawler starts', () => {
        publishRuntimeState({ initialized: true, mode: 'offline', lastError: 'submission pipeline did not start' });
        noteCrawlerRunning();
        expect(readRuntimeState().mode).toBe('offline');
        expect(runtimeUnavailableReason()).toMatch(/offline.*until it restarts/);
    });
});

describe('offline runtime on the served API', () => {
    test('connectWallet is refused with 503 and Retry-After, the message survives', async () => {
        serverRuntimeState.publishRuntimeState({ initialized: false, mode: 'offline', lastError: 'synthetic topology rejection' });
        const response = await cap.axios.post(`${API}/connectWallet`, { viewingKey: 'c'.repeat(64) }, AUTH);
        expect(response.status).toBe(503);
        expect(response.headers['retry-after']).toBe('15');
        expect(JSON.stringify(response.data)).toMatch(/offline/);
        expect(JSON.stringify(response.data)).not.toMatch(/synthetic topology rejection/);
        const sessions = await (await cds.connect.to('db')).run(cds.ql.SELECT.from(WalletSessions));
        expect(sessions).toHaveLength(0);
    });

    test('a compute-only action and the readiness probe stay reachable', async () => {
        serverRuntimeState.publishRuntimeState({ initialized: false, mode: 'offline', lastError: 'synthetic topology rejection' });
        // The compute action reaches its handler (whatever it answers about
        // the input); the gate never turns it into a 503.
        const compute = await cap.axios.post(`${API}/prepareMembershipSet`, { allowedValues: ['a', 'b'] }, AUTH);
        expect(compute.status).not.toBe(503);
        // The probe answers for itself: 503 carrying the readiness payload,
        // not the runtime gate's generic refusal.
        const readiness = await cap.axios.get('/odata/v4/midnight-indexer/getReadiness()', AUTH);
        expect(readiness.status).toBe(503);
        expect(readiness.data.ready).toBe(false);
        expect(readiness.data.checks.initialization).toBe(false);
    });

    test('idle under SKIP_AUTO_INIT is not an outage: the action reaches its handler', async () => {
        const response = await cap.axios.post(`${API}/connectWallet`, { viewingKey: 'not-hex' }, AUTH);
        expect(response.status).not.toBe(503);
    });
});

describe('the time limit of an entity read', () => {
    type Hook = (req: Request) => Promise<void>;
    const hookOf = (functions: string[] = [], untimed: string[] = []): Hook => {
        const srv = fakeService();
        attachReadLimits(srv, functions, untimed);
        return srv.before.mock.calls[0].at(-1);
    };
    /** A request of one reader. `end` runs what the hook registered for the end of the request. */
    const request = (event: string, user = 'reader') => {
        const req = fakeRequest({}, { event, user: { id: user } });
        return Object.assign(req, { end: () => req.on.mock.calls.forEach(([, listener]) => listener()) });
    };
    const database = cds.env.requires.db;
    const savedKind = database.kind;
    let run: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        __resetRateLimitersForTests();
        __resetRunningReadsForTests();
        run = vi.spyOn(cds.db, 'run').mockResolvedValue(undefined as never);
    });
    afterEach(() => {
        run.mockRestore();
        database.kind = savedKind;
        cds.context = undefined;
    });

    const stopped = (): Record<string, unknown> => (
        { code: '57014', message: 'canceling statement due to statement timeout', status: 500, severity: 'ERROR', query: 'SELECT secret FROM t' });
    /** Runs the hook for one read in a request context of its own. Returns that context, which is what an error handler gets. */
    const contextOfRead = async (): Promise<object> => {
        const context = new cds.EventContext({ event: 'READ' });
        cds.context = context;
        await hookOf()(request('READ'));
        return context;
    };

    test('a statement stopped in a read under the limit answers 504 QUERY_TIMEOUT without the statement text', async () => {
        database.kind = 'postgres';
        const err = stopped();
        normalizeHttpError(err, await contextOfRead());
        expect(err).toEqual({
            status: 504, code: 'QUERY_TIMEOUT', $sanitize: false,
            message: 'The read ran longer than 15 s and was stopped. Narrow the filter or sort by an indexed column.'
        });
    });

    test('the answer names a limit under a second in milliseconds and keeps its message in production', async () => {
        database.kind = 'postgres';
        vi.stubEnv('NIGHTGATE_QUERY_TIMEOUT_MS', '300');
        vi.stubEnv('NODE_ENV', 'production');
        const err = stopped();
        normalizeHttpError(err, await contextOfRead());
        expect(err.message).toMatch(/longer than 300 ms and was stopped/);
    });

    test('a stopped statement is no read timeout where the request ran under no limit', async () => {
        const onSqlite = stopped();
        normalizeHttpError(onSqlite, await contextOfRead());
        database.kind = 'postgres';
        vi.stubEnv('NIGHTGATE_QUERY_TIMEOUT_MS', '0');
        const switchedOff = stopped();
        normalizeHttpError(switchedOff, await contextOfRead());
        const otherRequest = stopped();
        vi.stubEnv('NIGHTGATE_QUERY_TIMEOUT_MS', undefined);
        await contextOfRead();
        normalizeHttpError(otherRequest, {});
        const noContext = stopped();
        normalizeHttpError(noContext);
        for (const err of [onSqlite, switchedOff, otherRequest, noContext]) {
            expect([err.status, err.code, err.message]).toEqual([500, '57014', 'canceling statement due to statement timeout']);
        }
    });

    test('is set in the transaction of the read on PostgreSQL', async () => {
        database.kind = 'postgres';
        await hookOf()(request('READ'));
        expect(run).toHaveBeenCalledWith('SET LOCAL statement_timeout = 15000');
    });

    test('is set for a read function', async () => {
        database.kind = 'postgres';
        await hookOf(['getBlockCount'])(request('getBlockCount'));
        expect(run).toHaveBeenCalledWith('SET LOCAL statement_timeout = 15000');
    });

    test('is left out on SQLite, for an untimed function and when switched off', async () => {
        await hookOf()(request('READ'));
        database.kind = 'postgres';
        await hookOf([], ['getJobStatus'])(request('getJobStatus'));
        vi.stubEnv('NIGHTGATE_QUERY_TIMEOUT_MS', '0');
        await hookOf()(request('READ'));
        expect(run).not.toHaveBeenCalled();
    });

    test('an event that is no read is neither counted nor bounded', async () => {
        database.kind = 'postgres';
        const req = request('anchorDocument');
        vi.stubEnv('NIGHTGATE_QUERY_RATE_LIMIT', '1');
        const hook = hookOf();
        for (let i = 0; i < 3; i++) await hook(req);
        expect(req.reject).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
    });

    test('a read over the limit is refused before the database is asked', async () => {
        database.kind = 'postgres';
        vi.stubEnv('NIGHTGATE_QUERY_RATE_LIMIT', '1');
        const hook = hookOf();
        await hook(request('READ'));
        const refused = request('READ');
        await hook(refused);
        expect(refused.reject).toHaveBeenCalledWith(429, expect.stringMatching(/query: 1 per minute/));
        expect(run).toHaveBeenCalledTimes(1);
    });

    test('a caller runs at most the configured number of reads at once', async () => {
        vi.stubEnv('NIGHTGATE_QUERY_CONCURRENCY', '2');
        const hook = hookOf(['getBlockCount'], ['getJobStatus']);
        const first = request('READ');
        await hook(first);
        await hook(request('getBlockCount'));
        const third = request('READ');
        await hook(third);
        expect(third.reject).toHaveBeenCalledWith(429, 'Rate limited (query-concurrency: 2 reads at the same time). Retry after 1s');
        expect(rateLimitedTotals().get('query-concurrency')).toBe(1);
        expect(rateLimitedTotals().get('query')).toBe(0);
        const poll = request('getJobStatus');
        await hook(poll);
        expect(poll.reject).not.toHaveBeenCalled();
        first.end();
        const fourth = request('READ');
        await hook(fourth);
        expect(fourth.reject).not.toHaveBeenCalled();
        const other = request('READ', 'someone-else');
        await hook(other);
        expect(other.reject).not.toHaveBeenCalled();
    });
});
