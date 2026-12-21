// CAP's JSON log format copies every request header into the log line and
// masks only what `cds.env.log.mask_headers` names. NIGHTGATE adds the agent
// token header; this pins both the helper and the formatter's behaviour.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import cds from '@sap/cds';
import { applyLogHeaderMask, masksAgentToken, AGENT_TOKEN_HEADER_MASK } from '../../src/cap-log-mask';

describe('agent token never reaches the JSON request log', () => {
    afterEach(() => { cds.context = undefined; });

    it('applyLogHeaderMask appends the mask once and keeps the configured list', () => {
        const env: { log?: Record<string, unknown> } = { log: { mask_headers: ['/authorization/i'] } };
        expect(applyLogHeaderMask(env)).toBe(true);
        expect(env.log!.mask_headers).toEqual(['/authorization/i', AGENT_TOKEN_HEADER_MASK]);
        expect(applyLogHeaderMask(env)).toBe(false);
        expect(applyLogHeaderMask({})).toBe(true);
    });

    it('a look-alike mask that does not match the header name does not count as protection', () => {
        expect(masksAgentToken(['/x-agent-token-signature/i'])).toBe(false);
        expect(masksAgentToken(['/agent-token/i'])).toBe(true);
        expect(masksAgentToken(['x-agent-token'])).toBe(true);
        expect(masksAgentToken(['/(/'])).toBe(false);   // an invalid pattern never hides anything
        const env: { log?: Record<string, unknown> } = { log: { mask_headers: ['/x-agent-token-signature/i'] } };
        expect(applyLogHeaderMask(env)).toBe(true);
        expect(env.log!.mask_headers).toEqual(['/x-agent-token-signature/i', AGENT_TOKEN_HEADER_MASK]);
    });

    it('the server entry loads the mask bootstrap before any other Nightgate module (imports evaluate in order)', () => {
        const read = (p: string) => fs.readFileSync(path.resolve(__dirname, '../..', p), 'utf8');
        const firstImport = (src: string) => { const m = src.match(/^import .*$/m); return m ? m[0] : ''; };
        expect(firstImport(read('srv/server.ts'))).toBe("import '../src/cap-log-mask-boot';");
        // the bootstrap itself imports nothing from Nightgate but the mask helper
        const boot = read('src/cap-log-mask-boot.ts');
        expect(boot.match(/^import .* from '\.\/(?!cap-log-mask')/m)).toBeNull();
    });

    it("CAP's json formatter prints *** for x-agent-token once the mask is configured", () => {
        const format = require('@sap/cds/lib/log/format/json');
        // CAP reads mask_headers, which its types leave out of `cds.env.log`.
        const log: Record<string, unknown> = cds.env.log;
        const before = log.mask_headers;
        // A configured list with a look-alike entry: the real mask is still added.
        log.mask_headers = ['/authorization/i', '/cookie/i', '/x-agent-token-signature/i'];
        applyLogHeaderMask(cds.env);
        const ctx = new cds.EventContext({ event: 'GET' });
        ctx.id = 'corr-1';
        const headers = { 'x-agent-token': 'ngat_' + 'a'.repeat(64), 'x-forwarded-for': '10.0.0.9', authorization: 'Basic abc' };
        ctx.http = { req: { headers }, res: {} } as unknown as typeof ctx.http;
        cds.context = ctx;
        try {
            // The formatter returns the console arguments: one JSON string.
            const out: unknown = format.call({}, 'odata', 3, 'GET /odata/v4/midnight/getJobStatus');
            const line = JSON.parse(String(Array.isArray(out) ? out[0] : out));
            expect(line.x_agent_token).toBe('***');
            expect(line.authorization).toBe('***');
            expect(line.x_forwarded_for).toBe('10.0.0.9');
        } finally {
            log.mask_headers = before;
        }
    });
});
