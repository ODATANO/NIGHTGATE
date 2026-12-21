import cds from '@sap/cds';
import {
    assertSupportedRuntimeTopology,
    getRuntimeTopology,
    openAuthRefusal,
    openAuthKind,
    runtimeInstanceId,
    UnsupportedRuntimeTopologyError
} from '../../srv/utils/runtime-topology';
import { setRequires, type TestRequires } from '../fixtures/cds-env';

const ENV_KEYS = [
    'CDS_MULTITENANCY', 'CF_INSTANCE_COUNT', 'CF_INSTANCE_INDEX', 'KUBERNETES_REPLICA_COUNT',
    'NIGHTGATE_REPLICA_COUNT', 'NIGHTGATE_ALLOW_UNAUTHENTICATED', 'NODE_ENV', 'WEB_CONCURRENCY'
] as const;
const originalRequires = cds.env.requires;
let requires: TestRequires = {};

describe('runtime topology guard', () => {
    beforeEach(() => {
        for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
        requires = setRequires({ db: { kind: 'sqlite' }, nightgate: {} });
    });

    afterAll(() => {
        cds.env.requires = originalRequires;
    });

    it('the instance lease and the job leases name this process with one id', () => {
        expect(runtimeInstanceId()).toBe(getRuntimeTopology().instanceId);
        expect(runtimeInstanceId()).toBe(runtimeInstanceId());
        expect(runtimeInstanceId()).not.toBe('');
    });

    it('accepts the explicit single-instance, single-tenant topology', () => {
        const topology = assertSupportedRuntimeTopology({
            runtimeMode: 'single-instance', replicaCount: 1
        });
        expect(topology).toMatchObject({
            runtimeMode: 'single-instance', replicaCount: 1,
            multitenancy: false, valid: true, errors: []
        });
        expect(topology.instanceId).toBeTruthy();
    });

    it('fails closed when more than one replica is declared', () => {
        vi.stubEnv('NIGHTGATE_REPLICA_COUNT', '2');
        expect(() => assertSupportedRuntimeTopology({})).toThrow(UnsupportedRuntimeTopologyError);
        expect(getRuntimeTopology({})).toMatchObject({ replicaCount: 2, valid: false });
    });

    it('fails closed on a secondary Cloud Foundry instance (CF_INSTANCE_INDEX > 0)', () => {
        vi.stubEnv('CF_INSTANCE_INDEX', '1');
        const topology = getRuntimeTopology({});
        expect(topology.valid).toBe(false);
        expect(topology.errors.join(' ')).toMatch(/CF_INSTANCE_INDEX/);
        expect(() => assertSupportedRuntimeTopology({})).toThrow(UnsupportedRuntimeTopologyError);
    });

    it('accepts the primary Cloud Foundry instance (CF_INSTANCE_INDEX = 0)', () => {
        vi.stubEnv('CF_INSTANCE_INDEX', '0');
        expect(getRuntimeTopology({ replicaCount: 1 })).toMatchObject({ valid: true });
    });

    it('ignores WEB_CONCURRENCY (HTTP worker count, not a replica count)', () => {
        vi.stubEnv('WEB_CONCURRENCY', '4');
        expect(getRuntimeTopology({ replicaCount: 1 })).toMatchObject({ replicaCount: 1, valid: true });
    });

    it('fails closed when CAP multitenancy is enabled', () => {
        requires.multitenancy = true;
        const topology = getRuntimeTopology({});
        expect(topology.multitenancy).toBe(true);
        expect(topology.valid).toBe(false);
        expect(topology.errors.join(' ')).toMatch(/tenant context/i);
    });

    it('SQLite with one instance is a supported way to run, in production too', () => {
        vi.stubEnv('NODE_ENV', 'production');
        requires.auth = { kind: 'basic' };
        const topology = getRuntimeTopology({ replicaCount: 1 });
        expect(topology).toMatchObject({ valid: true, databaseKind: 'sqlite' });
        expect(topology.errors).toEqual([]);
        expect(topology.warnings.join(' ')).not.toMatch(/SQLite/);
    });

    it('SQLite does not lift the rule of one instance', () => {
        vi.stubEnv('NODE_ENV', 'production');
        requires.auth = { kind: 'basic' };
        const topology = getRuntimeTopology({ replicaCount: 2 });
        expect(topology).toMatchObject({ valid: false, databaseKind: 'sqlite' });
        expect(topology.errors.join(' ')).toMatch(/exactly one replica/);
    });

    it('refuses dummy auth in production', () => {
        vi.stubEnv('NODE_ENV', 'production');
        requires.db = { kind: 'postgres' };
        requires.auth = { kind: 'dummy' };
        const topology = getRuntimeTopology({ replicaCount: 1 });
        expect(topology.valid).toBe(false);
        expect(topology.errors.join(' ')).toMatch(/'dummy'.*refused in production/);
    });

    it('allows dummy auth in production only through NIGHTGATE_ALLOW_UNAUTHENTICATED, with a warning', () => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('NIGHTGATE_ALLOW_UNAUTHENTICATED', 'true');
        requires.db = { kind: 'postgres' };
        requires.auth = { kind: 'dummy' };
        const topology = getRuntimeTopology({ replicaCount: 1 });
        expect(topology.valid).toBe(true);
        expect(topology.warnings.join(' ')).toMatch(/NIGHTGATE_ALLOW_UNAUTHENTICATED=true is active/);
    });

    it('treats mocked auth like dummy: refused in production, allowed only through the override', () => {
        vi.stubEnv('NODE_ENV', 'production');
        requires.db = { kind: 'postgres' };
        requires.auth = { kind: 'mocked' };
        const refused = getRuntimeTopology({ replicaCount: 1 });
        expect(refused.valid).toBe(false);
        expect(refused.errors.join(' ')).toMatch(/'mocked'.*refused in production/);

        vi.stubEnv('NIGHTGATE_ALLOW_UNAUTHENTICATED', 'true');
        const allowed = getRuntimeTopology({ replicaCount: 1 });
        expect(allowed.valid).toBe(true);
        expect(allowed.warnings.join(' ')).toMatch(/'mocked'.*NIGHTGATE_ALLOW_UNAUTHENTICATED=true is active/);
    });

    it('names the reason a server must not listen only for an open auth kind in production without the override', () => {
        requires.auth = { kind: 'dummy' };
        expect(openAuthRefusal()).toBeNull();

        vi.stubEnv('NODE_ENV', 'production');
        expect(openAuthRefusal()).toMatch(/'dummy' serves every request unauthenticated and privileged.*refused in production/);
        requires.auth = { kind: 'mocked' };
        expect(openAuthRefusal()).toMatch(/'mocked'/);
        requires.auth = { kind: 'basic' };
        expect(openAuthRefusal()).toBeNull();

        requires.auth = { kind: 'dummy' };
        vi.stubEnv('NIGHTGATE_ALLOW_UNAUTHENTICATED', 'true');
        expect(openAuthRefusal()).toBeNull();
    });

    it('names the open auth kind in every profile, also with the override', () => {
        requires.auth = { kind: 'dummy' };
        expect(openAuthKind()).toBe('dummy');
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('NIGHTGATE_ALLOW_UNAUTHENTICATED', 'true');
        expect(openAuthKind()).toBe('dummy');
        requires.auth = { kind: 'mocked' };
        expect(openAuthKind()).toBe('mocked');
        for (const kind of ['basic', 'jwt', 'xsuaa']) {
            requires.auth = { kind };
            expect(openAuthKind(), kind).toBeUndefined();
        }
    });

    it('leaves dummy auth alone outside production', () => {
        requires.auth = { kind: 'dummy' };
        expect(getRuntimeTopology({ replicaCount: 1 })).toMatchObject({ valid: true, warnings: [] });
    });

    it('accepts PostgreSQL in production', () => {
        vi.stubEnv('NODE_ENV', 'production');
        requires.db = { kind: 'postgres', impl: '@cap-js/postgres' };
        expect(getRuntimeTopology({ replicaCount: 1 })).toMatchObject({
            valid: true, databaseKind: 'postgres', errors: []
        });
    });
});
