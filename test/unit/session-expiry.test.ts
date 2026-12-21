/** srv/utils/session-expiry.ts makes the one expiry decision: a configured platform sponsor never expires.
 *  A plain `expiresAt < now` elsewhere would let the cleanup wipe the pool's keys and reads answer 410 for a sponsor in use. */

vi.mock('@sap/cds', () => {
    const cds: any = { env: { requires: { nightgate: {} } } };
    cds.default = cds;
    return cds;
});

import { describe, it, expect, beforeEach } from 'vitest';
import {
    getConfiguredFeeSponsorSessions,
    isConfiguredPlatformSponsor,
    isSessionExpired
} from '../../srv/utils/session-expiry';

const SPONSOR = 'sponsor-session-1';
const PLAIN = 'plain-session-1';
const past = new Date(Date.now() - 60_000).toISOString();
const future = new Date(Date.now() + 60_000).toISOString();

beforeEach(() => { vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', SPONSOR); });

describe('getConfiguredFeeSponsorSessions', () => {
    it('reads a comma separated env list and trims it', () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', ' a , b ,, c ');
        expect(getConfiguredFeeSponsorSessions()).toEqual(['a', 'b', 'c']);
    });

    it('falls back to the cds config, array or string', () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
        expect(getConfiguredFeeSponsorSessions({ feeSponsorSessions: ['x', 'y'] })).toEqual(['x', 'y']);
        expect(getConfiguredFeeSponsorSessions({ feeSponsorSessions: 'x,y' })).toEqual(['x', 'y']);
    });

    it('is empty when nothing is configured', () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
        expect(getConfiguredFeeSponsorSessions({})).toEqual([]);
    });

    it('lets the env win over the config', () => {
        expect(getConfiguredFeeSponsorSessions({ feeSponsorSessions: 'from-config' })).toEqual([SPONSOR]);
    });
});

describe('isConfiguredPlatformSponsor', () => {
    it('recognises a configured session', () => {
        expect(isConfiguredPlatformSponsor(SPONSOR)).toBe(true);
        expect(isConfiguredPlatformSponsor(PLAIN)).toBe(false);
    });

    it('says no for a missing id instead of throwing', () => {
        expect(isConfiguredPlatformSponsor(undefined)).toBe(false);
        expect(isConfiguredPlatformSponsor(null)).toBe(false);
        expect(isConfiguredPlatformSponsor('')).toBe(false);
    });
});

describe('isSessionExpired', () => {
    it('expires an ordinary session whose timestamp has passed', () => {
        expect(isSessionExpired(PLAIN, past)).toBe(true);
    });

    it('does NOT expire an ordinary session with time left', () => {
        expect(isSessionExpired(PLAIN, future)).toBe(false);
    });

    it('never expires a CONFIGURED platform sponsor', () => {
        // The whole point: this session's timestamp has long passed, and it is
        // the pool that pays for everyone's transactions.
        expect(isSessionExpired(SPONSOR, past)).toBe(false);
    });

    it('expires a sponsor again once it is removed from the configuration', () => {
        // The exemption follows the CONFIG, not the row: an unconfigured
        // session is an ordinary one and ages out normally.
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', 'someone-else');
        expect(isSessionExpired(SPONSOR, past)).toBe(true);
    });

    it('treats a session without a timestamp as not expiring', () => {
        expect(isSessionExpired(PLAIN, null)).toBe(false);
        expect(isSessionExpired(PLAIN, undefined)).toBe(false);
        expect(isSessionExpired(PLAIN, '')).toBe(false);
    });

    it('does not expire on an unparseable timestamp', () => {
        // Fail OPEN here on purpose: refusing every request because a column
        // holds junk would take the deployment down over a data defect, and
        // the session is still owner-scoped and active-checked.
        expect(isSessionExpired(PLAIN, 'not-a-date')).toBe(false);
    });

    it('honours an explicitly passed config instead of the ambient one', () => {
        vi.stubEnv('NIGHTGATE_FEE_SPONSOR_SESSIONS', undefined);
        expect(isSessionExpired(PLAIN, past, { feeSponsorSessions: [PLAIN] })).toBe(false);
    });
});
