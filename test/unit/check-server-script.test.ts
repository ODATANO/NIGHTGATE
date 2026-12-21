// scripts/check-server.mjs runs for real against a local server that answers the three probes.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../scripts/check-server.mjs');
const CHECKS = { database: true, crawler: true, node: true, runtime: true, initialization: true };

describe('scripts/check-server.mjs', () => {
    let server: http.Server;
    let base: string;
    let readiness: { status: number; body: unknown };

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            const answer = req.url?.includes('getLiveness') ? { status: 200, body: { uptime: 120, instanceId: 'i-1' } }
                : req.url?.includes('getReadiness') ? readiness
                : { status: 200, body: { chainHeight: 10, indexedHeight: 10, lag: 0, syncStatus: 'synced' } };
            res.writeHead(answer.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(answer.body));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise(resolve => server.close(resolve));
    });

    beforeEach(() => {
        readiness = { status: 200, body: { ready: true, checks: CHECKS } };
    });

    function check(): Promise<{ code: number; out: string }> {
        const env: NodeJS.ProcessEnv = { ...process.env };
        delete env.NIGHTGATE_HTTP_USER;
        delete env.NIGHTGATE_SPONSOR_SESSION_ID;
        return new Promise(resolve => {
            execFile(process.execPath, [SCRIPT, base], { env }, (err, stdout) => resolve({ code: typeof err?.code === 'number' ? err.code : 0, out: stdout }));
        });
    }

    it('passes for a ready server', async () => {
        const r = await check();
        expect(r.out).toContain('OK    readiness  database=ok crawler=ok node=ok runtime=ok initialization=ok');
        expect(r.code).toBe(0);
    });

    it('names the failing check of a server that answers 503, with its warnings', async () => {
        readiness = { status: 503, body: { ready: false, checks: { ...CHECKS, crawler: false }, runtimeWarnings: ['node unreachable'] } };
        const r = await check();
        expect(r.out).toContain('FAIL  readiness  database=ok crawler=DOWN node=ok runtime=ok initialization=ok');
        expect(r.out).toContain('WARN  runtime  node unreachable');
        expect(r.code).toBe(1);
    });

    it('says so when a 503 carries no checks', async () => {
        readiness = { status: 503, body: { error: { message: 'Service Unavailable' } } };
        const r = await check();
        expect(r.out).toContain('FAIL  readiness  the answer carries no checks');
        expect(r.code).toBe(1);
    });
});
