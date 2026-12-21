/** srv/submission/contract-registry: registration, resolution and loading from config. Each test starts with an empty registry. */

import { resolveContractPackage } from '@odatano/contract-kit/node';
import path from 'path';
import fs from 'fs';
import cds from '@sap/cds';
import os from 'os';
import {
    registerContract,
    unregisterContract,
    clearRegistry,
    listRegisteredContracts,
    resolveContract,
    loadRegistryFromConfig,
    getContractRegistration,
    getArtifactGenerationDigest,
    assertArtifactGeneration,
    workerRegistration,
    ContractNotRegisteredError
} from '../../srv/submission/contract-registry';
import { HEX64_RE } from '../../srv/utils/hex-patterns';

beforeEach(() => clearRegistry());

describe('contract registry', () => {
    test('register + list', () => {
        registerContract('foo', {
            artifactPath: '/abs/path/contract.js',
            privateStateId: 'fooPriv',
            zkConfigPath: '/abs/managed/foo'
        });
        expect(listRegisteredContracts()).toEqual(['foo']);
    });

    test('register rejects missing fields', () => {
        expect(() => registerContract('', {
            artifactPath: 'x', privateStateId: 'y', zkConfigPath: 'z'
        })).toThrow();
        expect(() => registerContract('foo', {
            artifactPath: '', privateStateId: 'y', zkConfigPath: 'z'
        })).toThrow();
        expect(() => registerContract('foo', {
            artifactPath: 'x', privateStateId: '', zkConfigPath: 'z'
        })).toThrow();
        expect(() => registerContract('foo', {
            artifactPath: 'x', privateStateId: 'y', zkConfigPath: ''
        })).toThrow();
    });

    test('unregister removes only the named entry', () => {
        registerContract('a', { artifactPath: '/x.js', privateStateId: 'p', zkConfigPath: '/z' });
        registerContract('b', { artifactPath: '/x.js', privateStateId: 'p', zkConfigPath: '/z' });
        expect(unregisterContract('a')).toBe(true);
        expect(listRegisteredContracts()).toEqual(['b']);
        expect(unregisterContract('a')).toBe(false);
    });

    test('resolveContract throws ContractNotRegisteredError with available list', async () => {
        registerContract('a', { artifactPath: '/x.js', privateStateId: 'p', zkConfigPath: '/z' });
        const err = await resolveContract('missing').then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(ContractNotRegisteredError);
        expect(err).toMatchObject({ available: ['a'], message: expect.stringMatching(/Available: a/) });
    });

    test('resolveContract error message differs when registry is empty', async () => {
        await expect(resolveContract('whatever')).rejects.toThrow(/No contracts are registered/);
    });
});

// Artifact-generation provenance: a registry NAME is a mutable
// alias; the digest pins the generation it currently resolves to, and
// persisted commands / evidence rows are verified against it fail-closed.
describe('artifact generation digest', () => {
    const REPO = path.resolve(__dirname, '../..');
    const VAULT = VAULT_FIXTURE();
    // A second, DIFFERENT "generation" for the same alias: any other real
    // file works, the digest only reads bytes (no keys dir -> module-only).
    const OTHER = {
        artifactPath: path.join(REPO, 'package.json'),
        privateStateId: 'vault',
        zkConfigPath: REPO
    };

    // The worker's recomputed generation is byte-identical to the registry's; jobs and evidence are pinned to it.
    test('computeArtifactGenerationDigest (shared module, used by the worker) equals the registry digest', async () => {
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        registerContract('parity-vault', VAULT);
        registerContract('parity-other', OTHER);
        for (const name of ['parity-vault', 'parity-other']) {
            expect(computeArtifactGenerationDigest(getContractRegistration(name)!)).toBe(getArtifactGenerationDigest(name));
        }
    });

    test('the digest is 64 hex characters and the same when computed again from the files', () => {
        registerContract('gen', VAULT);
        const d1 = getArtifactGenerationDigest('gen');
        expect(d1).toMatch(HEX64_RE);
        // A new registration drops the cached digest, so this one is computed again.
        registerContract('gen', VAULT);
        expect(getArtifactGenerationDigest('gen')).toBe(d1);
    });

    test('re-pointing the alias changes the digest (mutable-alias hazard made visible)', () => {
        registerContract('gen', VAULT);
        const before = getArtifactGenerationDigest('gen');
        registerContract('gen', OTHER);
        expect(getArtifactGenerationDigest('gen')).not.toBe(before);
    });

    test('assertArtifactGeneration passes on match, fails closed otherwise', () => {
        const thrown = (fn: () => void): unknown => { try { fn(); } catch (e) { return e; } return undefined; };
        registerContract('gen', VAULT);
        const digest = getArtifactGenerationDigest('gen');
        expect(() => assertArtifactGeneration('gen', digest, 'Persisted command')).not.toThrow();
        expect(thrown(() => assertArtifactGeneration('gen', undefined, 'Persisted command'))).toMatchObject({
            code: 'ARTIFACT_GENERATION_MISMATCH', status: 409, message: expect.stringMatching(/no artifact-generation digest.*re-issue/s)
        });
        registerContract('gen', OTHER);
        expect(thrown(() => assertArtifactGeneration('gen', digest, 'Persisted command'))).toMatchObject({
            code: 'ARTIFACT_GENERATION_MISMATCH', status: 409, message: expect.stringMatching(/different generation/)
        });
    });

    test('unknown alias throws ContractNotRegisteredError', () => {
        expect(() => getArtifactGenerationDigest('nope')).toThrow(ContractNotRegisteredError);
    });

    test('privateStateId is part of the generation (same paths, different id -> different digest)', () => {
        registerContract('gen', VAULT);
        const asVault = getArtifactGenerationDigest('gen');
        registerContract('gen', { ...VAULT, privateStateId: 'attester-B' });
        expect(getArtifactGenerationDigest('gen')).not.toBe(asVault);
    });

    test('slotWidth is part of the generation (same files, different width -> different digest)', () => {
        // The width changes path depth and integrity claim-key semantics, so
        // an alias re-pointed to a different width must trip the guard.
        registerContract('gen', VAULT);
        const as16 = getArtifactGenerationDigest('gen');
        registerContract('gen', { ...VAULT, slotWidth: 32 });
        expect(getArtifactGenerationDigest('gen')).not.toBe(as16);
    });

    test('explicit slotWidth 16 digests identically to the implicit default (recorded digests stay valid)', () => {
        registerContract('gen', VAULT);
        const implicit = getArtifactGenerationDigest('gen');
        registerContract('gen', { ...VAULT, slotWidth: 16 });
        expect(getArtifactGenerationDigest('gen')).toBe(implicit);
    });

    test('proving assets are part of the generation (same module/id, different zkConfigPath -> different digest)', () => {
        registerContract('gen', VAULT);
        const withAssets = getArtifactGenerationDigest('gen');
        registerContract('gen', { ...VAULT, zkConfigPath: REPO });
        expect(getArtifactGenerationDigest('gen')).not.toBe(withAssets);
    });

    test('registration is a FROZEN CLONE: post-register mutation of the input cannot change the alias', () => {
        const input = { ...VAULT };
        registerContract('gen', input);
        const digest = getArtifactGenerationDigest('gen');
        // Mutating the caller's object must not reach the registry...
        input.privateStateId = 'attester-B';
        expect(getContractRegistration('gen')!.privateStateId).toBe(VAULT.privateStateId);
        expect(getArtifactGenerationDigest('gen')).toBe(digest);
        // ...and the returned snapshot is readonly by construction.
        const snapshot = getContractRegistration('gen')!;
        expect(Object.isFrozen(snapshot)).toBe(true);
        expect(() => Object.assign(snapshot, { privateStateId: 'attester-B' })).toThrow(TypeError);
        expect(getContractRegistration('gen')!.privateStateId).toBe(VAULT.privateStateId);
    });

    test('resolveContract(name, expectedDigest) fails closed when the alias was re-pointed after the check (TOCTOU)', async () => {
        registerContract('gen', VAULT);
        const digestA = getArtifactGenerationDigest('gen');
        // The alias points elsewhere between the digest check and the resolve, so the checked digest is refused.
        registerContract('gen', { ...VAULT, privateStateId: 'attester-B' });
        await expect(resolveContract('gen', digestA)).rejects.toMatchObject({
            code: 'ARTIFACT_GENERATION_MISMATCH', status: 409, message: expect.stringMatching(/different generation/)
        });
    });

    test('resolveContract(name, expectedDigest) fails closed when an asset is overwritten IN PLACE', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-gen-'));
        const artifact = path.join(dir, 'artifact.mjs');
        try {
            fs.writeFileSync(artifact, 'export const marker = 1;\n');
            registerContract('gen', { artifactPath: artifact, privateStateId: 'p', zkConfigPath: dir });
            const digest = getArtifactGenerationDigest('gen');
            // Same path, different bytes: the per-alias cache must NOT satisfy
            // the resolve-time check (it recomputes from current contents).
            fs.writeFileSync(artifact, 'export const marker = 2;\n');
            await expect(resolveContract('gen', digest)).rejects.toThrow(/different generation/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('unregisterContract and clearRegistry drop the digest cache', () => {
        registerContract('gen', VAULT);
        const digest = getArtifactGenerationDigest('gen');
        unregisterContract('gen');
        expect(() => getArtifactGenerationDigest('gen')).toThrow(ContractNotRegisteredError);
        registerContract('gen', { ...VAULT, privateStateId: 'attester-B' });
        expect(getArtifactGenerationDigest('gen')).not.toBe(digest);
        clearRegistry();
        expect(() => getArtifactGenerationDigest('gen')).toThrow(ContractNotRegisteredError);
    });
});

// A real artifact resolves end to end in `npm run integration:contract-registry`.
// Unit tests never load the real compact-js.

describe('loadRegistryFromConfig', () => {
    test('loads entries with absolute paths verbatim', () => {
        loadRegistryFromConfig({
            contracts: {
                'attestation-vault': {
                    artifactPath: '/abs/contract.js',
                    privateStateId: 'av',
                    zkConfigPath: '/abs/managed/av'
                }
            }
        });
        expect(listRegisteredContracts()).toEqual(['attestation-vault']);
        expect(getContractRegistration('attestation-vault')).toMatchObject({
            artifactPath: '/abs/contract.js', privateStateId: 'av', zkConfigPath: '/abs/managed/av'
        });
    });
});

describe('getContractRegistration + loadRegistryFromConfig guards', () => {
    it('getContractRegistration returns the stored registration or undefined', () => {
        registerContract('reg-probe', { artifactPath: '/a.js', privateStateId: 'p', zkConfigPath: '/z' });
        expect(getContractRegistration('reg-probe')).toMatchObject({ privateStateId: 'p' });
        expect(getContractRegistration('nope')).toBeUndefined();
    });

    it('loadRegistryFromConfig ignores missing/non-object contracts config', () => {
        loadRegistryFromConfig(undefined);
        loadRegistryFromConfig({});
        loadRegistryFromConfig(JSON.parse('{"contracts":"not-an-object"}'));
        expect(listRegisteredContracts()).toEqual([]);
    });

    it('loadRegistryFromConfig skips incomplete entries and resolves relative paths', () => {
        const logged = vi.spyOn(cds.log('nightgate'), 'error').mockImplementation(() => {});
        onTestFinished(() => logged.mockRestore());
        loadRegistryFromConfig({
            contracts: {
                incomplete: { artifactPath: 'only/this.js' },
                complete: { artifactPath: 'rel/artifact.js', privateStateId: 'ps', zkConfigPath: 'rel/zk' }
            }
        }, '/base');
        expect(listRegisteredContracts()).toEqual(['complete']);
        expect(logged).toHaveBeenCalledWith("contract 'incomplete' not registered: the entry names no package and lacks privateStateId, zkConfigPath");
        const reg = getContractRegistration('complete')!;
        // Relative paths are resolved against baseDir.
        expect(reg.artifactPath.split(path.sep).join('/')).toContain('/base/rel/artifact.js');
    });
});

// ---- resolveContract: artifact import + CompiledContract wrapping -----------
// The absolute Windows path below MUST round-trip through pathToFileURL, the
// exact ESM trip-hazard the implementation comments call out.

vi.mock('@midnightntwrk/compact-js', () => ({
    CompiledContract: {
        make: vi.fn((name: string, cls: unknown) => ({
            pipe: vi.fn((...steps: unknown[]) => ({ compiled: true, name, cls, steps: steps.length }))
        })),
        withVacantWitnesses: vi.fn(),
        withCompiledFileAssets: vi.fn((zkPath: string) => ({ assetsFor: zkPath }))
    }
}));

describe('resolveContract', () => {
    const FIXTURE = path.resolve(process.cwd(), 'test/fixtures/fake-contract-artifact.mjs');

    it('imports an ABSOLUTE artifact path via file:// URL and wraps it in CompiledContract', async () => {
        registerContract('fixture', {
            artifactPath: FIXTURE,
            privateStateId: 'fixturePS',
            zkConfigPath: '/zk/fixture'
        });
        const resolved = await resolveContract('fixture', undefined, { compile: true }); // compile is opt-in: production jobs compile in the worker

        expect(resolved.privateStateId).toBe('fixturePS');
        expect(resolved.zkConfigPath).toBe('/zk/fixture');
        expect(resolved.compiledContract).toMatchObject({ compiled: true, name: 'fixture', steps: 2 });
        // The Contract export of the artifact must be what gets wrapped.
        expect(resolved.compiledContract).toHaveProperty('cls.name', 'Contract');

        const { CompiledContract } = await import('@midnightntwrk/compact-js');
        expect(CompiledContract.withCompiledFileAssets).toHaveBeenCalledWith('/zk/fixture');
    });
});

describe('artifact digest: only the current form of a CommonJS digest is accepted', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-cjs-digest-'));
    const cjsDir = path.join(tmp, 'cjs');
    fs.mkdirSync(path.join(cjsDir, 'contract'), { recursive: true });
    fs.writeFileSync(path.join(cjsDir, 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(cjsDir, 'contract', 'index.js'), 'exports.Contract = class Contract {};\n');
    const CJS = { artifactPath: path.join(cjsDir, 'contract', 'index.js'), privateStateId: 'cjs', zkConfigPath: cjsDir };
    afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

    it('assertArtifactGeneration and resolveContract refuse the form without the module-format section', async () => {
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        registerContract('cjs-digest', CJS);
        const current = getArtifactGenerationDigest('cjs-digest');
        const older = computeArtifactGenerationDigest(CJS, { legacyModuleFormat: true });
        expect(older).not.toBe(current);
        expect(() => assertArtifactGeneration('cjs-digest', current, 'a job')).not.toThrow();
        expect(() => assertArtifactGeneration('cjs-digest', older, 'an older job')).toThrow(/different generation/);
        expect((await resolveContract('cjs-digest', current)).artifactDigest).toBe(current);
        await expect(resolveContract('cjs-digest', older)).rejects.toThrow(/Refusing to load a different generation/);
    });
});

/** The installed vault lineage package, registered under a test alias. */
function VAULT_FIXTURE() {
    const pkg = resolveContractPackage('@odatano/contract-attestation-vault', path.resolve(__dirname, '../..'));
    return { artifactPath: pkg.artifactPath, privateStateId: 'vault', zkConfigPath: pkg.zkConfigPath };
}

describe('a build is the contract package its digest names, whatever it is called', () => {
    const NAMES = ['passports', 'vault-by-path', 'vault-32-by-path', 'vault-32-undeclared', 'attestation-vault', 'attestation-vault-demo', 'token-factory', 'pkg-counter'];
    afterEach(() => { for (const n of NAMES) unregisterContract(n); });
    const files = (name: string) => {
        const pkg = resolveContractPackage(name, process.cwd());
        return { artifactPath: pkg.artifactPath, privateStateId: pkg.manifest.privateStateId, zkConfigPath: pkg.zkConfigPath };
    };
    const FOREIGN = {
        artifactPath: path.resolve(process.cwd(), 'test/fixtures/fake-contract-artifact.mjs'),
        privateStateId: 'fakePrivateState',
        zkConfigPath: path.resolve(process.cwd(), 'test/fixtures')
    };

    test('a package registered under another name is still that package', async () => {
        loadRegistryFromConfig({ contracts: { passports: { package: '@odatano/contract-attestation-vault' }, 'pkg-counter': { package: '@odatano/contract-counter' } } });
        expect(getContractRegistration('passports')!.package).toMatchObject({ lineage: 'attestation-vault', digest: getArtifactGenerationDigest('passports') });
        expect((await resolveContract('passports')).witnessLineage).toBe('attestation-vault');
        expect((await resolveContract('pkg-counter')).witnessLineage).toBe('counter');
    });

    test('the same files registered by path are recognised too, when the registration states the vault width they were built with', async () => {
        registerContract('vault-by-path', files('@odatano/contract-attestation-vault'));
        registerContract('vault-32-by-path', { ...files('@odatano/contract-attestation-vault-32'), slotWidth: 32 });
        registerContract('vault-32-undeclared', files('@odatano/contract-attestation-vault-32'));
        expect((await resolveContract('vault-by-path')).witnessLineage).toBe('attestation-vault');
        expect((await resolveContract('vault-32-by-path')).witnessLineage).toBe('attestation-vault-32');
        // The width is part of the digest, so this registration is not the package.
        expect((await resolveContract('vault-32-undeclared')).witnessLineage).toBeUndefined();
    });

    test('another build gets no lineage under a name of a package, or one that starts like it', async () => {
        for (const name of ['attestation-vault', 'attestation-vault-demo', 'token-factory']) {
            registerContract(name, FOREIGN);
            const resolved = await resolveContract(name);
            expect(resolved.witnessLineage, name).toBeUndefined();
            expect(workerRegistration(resolved), name).not.toHaveProperty('witnessLineage');
        }
    });

    test('the worker gets the lineage with the registration', async () => {
        registerContract('vault-by-path', files('@odatano/contract-attestation-vault'));
        const resolved = await resolveContract('vault-by-path');
        expect(workerRegistration(resolved)).toEqual({
            artifactPath: resolved.artifactPath, artifactDigest: resolved.artifactDigest, privateStateId: resolved.privateStateId,
            zkConfigPath: resolved.zkConfigPath, witnessLineage: 'attestation-vault'
        });
    });
});

describe('package-form config entries', () => {
    afterEach(() => { for (const n of ['pkg-counter', 'pkg-vault-32', 'pkg-missing']) unregisterContract(n); });

    test('registers an installed lineage package with its contract.json values and package meta', () => {
        loadRegistryFromConfig({ contracts: {
            'pkg-counter': { package: '@odatano/contract-counter' },
            'pkg-vault-32': { package: '@odatano/contract-attestation-vault-32' }
        } });
        const counter = getContractRegistration('pkg-counter')!;
        expect(counter.privateStateId).toBe('counterPrivateState');
        expect(counter.package).toMatchObject({ name: '@odatano/contract-counter', zkAssetLayout: 'flat' });
        expect(counter.package!.zkAssetUrl).toMatch(/releases\/download\/counter-v/);
        expect(getContractRegistration('pkg-vault-32')!.slotWidth).toBe(32);
        expect(getArtifactGenerationDigest('pkg-counter')).toMatch(HEX64_RE);
    });

    test('a package that is not installed leaves that alias unregistered and the others registered', () => {
        loadRegistryFromConfig({ contracts: {
            'pkg-missing': { package: '@odatano/contract-does-not-exist' },
            'pkg-counter': { package: '@odatano/contract-counter' }
        } });
        expect(getContractRegistration('pkg-missing')).toBeUndefined();
        expect(getContractRegistration('pkg-counter')).toBeDefined();
    });
});
