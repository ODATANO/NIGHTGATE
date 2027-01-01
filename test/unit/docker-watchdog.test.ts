// docker/watchdog.sh decides from the readiness answer whether to wait, cycle the crawler or restart.
// The script runs for real. A fake `docker` runs the script's `docker exec` calls on this machine against a local server.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SCRIPT = path.resolve(__dirname, '../../docker/watchdog.sh').replace(/\\/g, '/');
const hasShell = spawnSync('sh', ['-c', 'exit 0']).status === 0;
const LOCK_PROBE = path.join(os.tmpdir(), `nightgate-watchdog-flock-${process.pid}`).replace(/\\/g, '/');
const hasFlock = spawnSync('sh', ['-c', `exec 9>"${LOCK_PROBE}"; flock -n 9; rc=$?; rm -f "${LOCK_PROBE}"; exit $rc`]).status === 0;

const FAKE_DOCKER = `#!/bin/sh
case "$1" in
    inspect)
        case "$3" in
            *Health*) [ -n "$FAKE_HEALTH" ] || exit 1; echo "$FAKE_HEALTH" ;;
            *StartedAt*) echo "$FAKE_STARTED" ;;
        esac ;;
    exec) shift 2; exec "$@" ;;
    restart) echo "$*" >> "$FAKE_CALLS"; [ -z "$FAKE_RESTART_SECONDS" ] || sleep "$FAKE_RESTART_SECONDS" ;;
esac
`;

const PASSING = { database: true, crawler: true, node: true, runtime: true, initialization: true };

interface Scenario {
    checks: Record<string, boolean> | null;  // null = the server answers without checks
    warnings: string[];
    resumeStatus: number;
    livenessStatus: number;
}

describe.skipIf(!hasShell)('docker/watchdog.sh', () => {
    let server: http.Server;
    let port = 0;
    let requests: string[] = [];
    let scenario: Scenario;
    let dir = '';
    let env: Record<string, string> = {};

    const file = (name: string) => path.join(dir, name).replace(/\\/g, '/');
    const read = (name: string) => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '';
    const logLines = () => read('watchdog.log').split('\n').filter(Boolean);
    const restarts = () => read('calls').split('\n').filter(Boolean);
    const startedAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

    /** One cron minute. `checks` is how many unhealthy checks were counted before it. */
    async function minute(checks?: number): Promise<void> {
        if (checks !== undefined) fs.writeFileSync(file('nightgate-watchdog.count'), `${checks}\n`);
        await run('sh', [SCRIPT], { env });
    }

    beforeAll(async () => {
        vi.setConfig({ testTimeout: 120_000 });
        server = http.createServer((req, res) => {
            const url = decodeURIComponent(req.url ?? '');
            requests.push(`${req.method} ${url}`);
            // Closing the connection lets the calling node process end at once instead of after the keep-alive time.
            const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); res.end(JSON.stringify(body)); };
            if (url.endsWith('getReadiness()')) {
                const failing = scenario.checks ? Object.values(scenario.checks).includes(false) : true;
                return answer(failing ? 503 : 200, { ready: !failing, phase: failing ? 'degraded' : 'ready', ...(scenario.checks ? { checks: scenario.checks } : {}), runtimeWarnings: scenario.warnings });
            }
            if (url.endsWith('getLiveness()')) return answer(scenario.livenessStatus, { status: 'alive' });
            if (url.endsWith('pauseCrawler')) return answer(200, { status: 'ok', running: false });
            if (url.endsWith('resumeCrawler')) return answer(scenario.resumeStatus, { status: 'ok', running: true });
            return answer(404, {});
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        port = (server.address() as AddressInfo).port;
    });

    afterAll(async () => {
        await new Promise(resolve => server.close(resolve));
    });

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightgate-watchdog-'));
        fs.mkdirSync(file('bin'));
        fs.writeFileSync(file('bin/docker'), FAKE_DOCKER, { mode: 0o755 });
        fs.writeFileSync(file('bin/logger'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        requests = [];
        scenario = { checks: { ...PASSING }, warnings: [], resumeStatus: 200, livenessStatus: 200 };
        env = {
            PATH: [file('bin'), path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
            // Git Bash would rewrite the URL paths handed to node into Windows paths.
            MSYS_NO_PATHCONV: '1',
            MSYS2_ARG_CONV_EXCL: '*',
            PORT: String(port),
            NIGHTGATE_WATCHDOG_STATE_DIR: dir.replace(/\\/g, '/'),
            NIGHTGATE_WATCHDOG_LOG: file('watchdog.log'),
            NIGHTGATE_HOST_GUARD: file('host-guard.sh'),
            FAKE_HEALTH: 'unhealthy',
            FAKE_STARTED: startedAgo(3600),
            FAKE_CALLS: file('calls')
        };
    });

    it('does nothing for a healthy container and forgets the count', async () => {
        env.FAKE_HEALTH = 'healthy';
        await minute(7);
        expect(read('nightgate-watchdog.count').trim()).toBe('0');
        expect(requests).toEqual([]);
        expect(logLines()).toEqual([]);
    });

    it('asks the server on the third unhealthy check, and for a failing node check restarts nothing', async () => {
        scenario.checks = { ...PASSING, node: false };
        scenario.warnings = ['node: finalized head 3669089 has not moved for 420 s'];
        await minute();
        await minute();
        expect(requests).toEqual([]);

        await minute();
        expect(requests).toEqual(['GET /odata/v4/midnight-indexer/getReadiness()']);
        expect(logLines()).toHaveLength(1);
        expect(logLines()[0]).toContain('unhealthy for 3 checks, no restart: the node check fails');
        expect(logLines()[0]).toContain('finalized head 3669089 has not moved for 420 s');

        // The same decision is logged again on every 15th check only.
        await minute();
        expect(logLines()).toHaveLength(1);
        await minute(14);
        expect(logLines()).toHaveLength(2);
        expect(logLines()[1]).toContain('unhealthy for 15 checks, no restart');
        expect(restarts()).toEqual([]);
    });

    it('leaves the crawler alone while the node check fails too', async () => {
        scenario.checks = { ...PASSING, node: false, crawler: false };
        await minute(2);
        expect(requests.filter(r => r.startsWith('POST'))).toEqual([]);
        expect(restarts()).toEqual([]);
    });

    it('cycles the crawler when only its check fails, and restarts when that did not help', async () => {
        scenario.checks = { ...PASSING, crawler: false };
        scenario.warnings = ['crawler: the node is 60 block(s) ahead and no block was indexed for 360 s'];
        await minute(2);
        expect(requests.filter(r => r.startsWith('POST'))).toEqual([
            'POST /odata/v4/midnight-indexer/pauseCrawler',
            'POST /odata/v4/midnight-indexer/resumeCrawler'
        ]);
        expect(logLines()[0]).toContain('only the crawler is down: cycling it in place');
        expect(logLines()[0]).toContain('no block was indexed for 360 s');
        expect(read('nightgate-watchdog.count').trim()).toBe('0');
        expect(restarts()).toEqual([]);

        await minute(2);
        expect(restarts()).toEqual(['restart -t 90 odatano-nightgate']);
        expect(logLines().at(-1)).toContain('the crawler check fails: docker restart -t 90 odatano-nightgate');
    });

    it('restarts when the crawler cycle is refused, and says which role is missing', async () => {
        scenario.checks = { ...PASSING, crawler: false };
        scenario.resumeStatus = 403;
        await minute(2);
        expect(logLines().join('\n')).toContain('set NIGHTGATE_HTTP_ROLES=admin');
        expect(restarts()).toEqual(['restart -t 90 odatano-nightgate']);
    });

    it('wants a restart for a failing database, runtime or initialization check, whatever the node check says', async () => {
        env.FAKE_STARTED = startedAgo(60);
        for (const check of ['database', 'runtime', 'initialization']) {
            scenario.checks = { ...PASSING, [check]: false, node: false };
            fs.rmSync(file('nightgate-watchdog.noted'), { force: true });
            await minute(2);
        }
        expect(logLines()).toHaveLength(3);
        expect(logLines().every(line => line.includes('the server check fails, restart skipped'))).toBe(true);
    });

    it('restarts a server that gives no readiness answer, without waiting for a stop it cannot handle', async () => {
        env.PORT = '1';
        await minute(2);
        expect(restarts()).toEqual(['restart -t 5 odatano-nightgate']);
        expect(logLines()[0]).toContain('the server gave no readiness answer: docker restart -t 5');
    });

    it('treats an answer without checks as no answer', async () => {
        scenario.checks = null;
        env.FAKE_STARTED = startedAgo(60);
        await minute(2);
        expect(logLines()[0]).toContain('the server gave no readiness answer, restart skipped');
    });

    it('waits two checks for the health status when every check passes, then restarts', async () => {
        await minute(2);
        expect(restarts()).toEqual([]);
        expect(logLines()).toEqual([expect.stringContaining('no restart yet: every check passes')]);
        expect(read('nightgate-watchdog.passing').trim()).toBe('1');

        fs.writeFileSync(file('nightgate-watchdog.passing'), '2\n');
        await minute();
        expect(restarts()).toEqual(['restart -t 90 odatano-nightgate']);
        expect(logLines().at(-1)).toContain('every check passes, but the health probe still fails: docker restart');
        expect(read('nightgate-watchdog.passing')).toBe('');
    });

    it('keeps counting the passing checks through the start grace and restarts when it ends', async () => {
        env.FAKE_STARTED = startedAgo(60);
        fs.writeFileSync(file('nightgate-watchdog.passing'), '2\n');
        await minute(2);
        await minute();
        expect(restarts()).toEqual([]);
        // the skipped restart is written once, not again one minute later
        expect(logLines()).toEqual([expect.stringMatching(/every check passes, but the health probe still fails, restart skipped: container started \d+s ago/)]);

        env.FAKE_STARTED = startedAgo(3600);
        await minute();
        expect(restarts()).toEqual(['restart -t 90 odatano-nightgate']);
    });

    it('starts the count of passing checks again after another check failed', async () => {
        fs.writeFileSync(file('nightgate-watchdog.passing'), '2\n');
        scenario.checks = { ...PASSING, node: false };
        await minute(2);
        expect(read('nightgate-watchdog.passing')).toBe('');
        scenario.checks = { ...PASSING };
        await minute();
        expect(restarts()).toEqual([]);
        expect(read('nightgate-watchdog.passing').trim()).toBe('1');
    });

    it('skips the restart within the start grace and when the host guard objects', async () => {
        scenario.checks = { ...PASSING, database: false };
        env.FAKE_STARTED = startedAgo(60);
        await minute(2);
        expect(restarts()).toEqual([]);
        expect(logLines()[0]).toMatch(/the server check fails, restart skipped: container started \d+s ago, start grace is 900s/);

        env.FAKE_STARTED = startedAgo(3600);
        fs.writeFileSync(file('host-guard.sh'), '#!/bin/sh\necho "load 41 on 8 cores"\nexit 1\n', { mode: 0o755 });
        await minute();
        expect(restarts()).toEqual([]);
        expect(logLines().at(-1)).toContain('the server check fails, restart skipped: load 41 on 8 cores');
    });

    it('logs next to the script when no log file is named, and asks no guard that is not named', async () => {
        const copy = file('watchdog.sh');
        fs.copyFileSync(SCRIPT, copy);
        delete env.NIGHTGATE_WATCHDOG_LOG;
        delete env.NIGHTGATE_HOST_GUARD;
        fs.writeFileSync(file('host-guard.sh'), '#!/bin/sh\necho "never asked"\nexit 1\n', { mode: 0o755 });
        scenario.checks = { ...PASSING, database: false };
        fs.writeFileSync(file('nightgate-watchdog.count'), '2\n');

        await run('sh', [copy], { env });
        expect(restarts()).toEqual(['restart -t 90 odatano-nightgate']);
        expect(logLines().at(-1)).toContain('docker restart -t 90 odatano-nightgate');
    });

    it.skipIf(!hasFlock)('does nothing in a run that starts while another run restarts the container', async () => {
        scenario.checks = { ...PASSING, database: false };
        env.FAKE_RESTART_SECONDS = '5';
        fs.writeFileSync(file('nightgate-watchdog.count'), '2\n');
        const restarting = run('sh', [SCRIPT], { env });
        await vi.waitFor(() => expect(restarts()).toHaveLength(1), { timeout: 60_000, interval: 100 });

        await minute();
        await restarting;
        expect(restarts()).toEqual(['restart -t 90 odatano-nightgate']);
        expect(read('nightgate-watchdog.count').trim()).toBe('0');
    });

    it('says so when the container is not there', async () => {
        env.FAKE_HEALTH = '';
        await minute();
        expect(logLines()[0]).toContain('container odatano-nightgate not found; set NIGHTGATE_CONTAINER');
    });
});
