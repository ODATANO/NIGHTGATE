/** How the worker loads a contract artifact pinned to a generation: a file rewritten in place, the snapshot that must hash to the
 *  pinned digest, and the bounded cache of generations. Real files in a temporary directory. */

import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importArtifactGeneration } from '../../srv/submission/artifact-import';
import { BoundedCache } from '../../srv/midnight/worker/bounded-cache';
import {
    __evictGenerationForTests, __resetArtifactSnapshotsForTests, __resetScaffoldCacheForTests, artifactAssetPath, artifactSnapshotRoot,
    getContractScaffold, materializeArtifactSnapshot, retainGeneration
} from '../../srv/midnight/worker/artifacts';

// An artifact rewritten in place under the same path loads as its new revision, for ESM and CommonJS.
describe('importArtifactGeneration: generation-pinned loading for ESM and CommonJS artifacts', () => {
    let dir: string;
    beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-artifact-gen-')); });

    it('an ESM artifact rewritten in place loads as the NEW class under a new generation', async () => {
        const file = path.join(dir, 'esm.mjs');
        fs.writeFileSync(file, 'export class Contract { static gen = 1 }\n');
        const a = (await importArtifactGeneration(file, 'g1') as { Contract: { gen: number } }).Contract;
        fs.writeFileSync(file, 'export class Contract { static gen = 2 }\n');
        const b = (await importArtifactGeneration(file, 'g2') as { Contract: { gen: number } }).Contract;
        expect(a.gen).toBe(1);
        expect(b.gen).toBe(2);
        expect(a).not.toBe(b);
    });

    it('a CommonJS artifact rewritten in place loads as the NEW class under a new generation', async () => {
        const file = path.join(dir, 'cjs.cjs');
        fs.writeFileSync(file, 'exports.Contract = class Contract { static gen = 1 };\n');
        const a = (await importArtifactGeneration(file, 'g1') as { Contract: { gen: number } }).Contract;
        fs.writeFileSync(file, 'exports.Contract = class Contract { static gen = 2 };\n');
        const b = (await importArtifactGeneration(file, 'g2') as { Contract: { gen: number } }).Contract;
        expect(a.gen).toBe(1);
        expect(b.gen).toBe(2);
        expect(a).not.toBe(b);
    });
});

// The worker loads a pinned generation only from a snapshot that hashes to the pinned digest.
describe('artifact snapshots: the worker verifies the pinned generation against the files', () => {
    // Above every pid the kernel hands out, so no process has it.
    const DEAD_PID = 2 ** 31 - 2;
    let dir: string;
    beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-artifact-verify-')); });
    const layout = (name: string) => {
        const base = path.join(dir, name);
        fs.mkdirSync(path.join(base, 'keys'), { recursive: true });
        fs.mkdirSync(path.join(base, 'zkir'), { recursive: true });
        fs.mkdirSync(path.join(base, 'contract'), { recursive: true });
        fs.writeFileSync(path.join(base, 'keys', 'attest.verifier'), 'vk-1');
        fs.writeFileSync(path.join(base, 'keys', 'attest.prover'), 'pk-1');
        fs.writeFileSync(path.join(base, 'zkir', 'attest.zkir'), 'ir-1');
        fs.mkdirSync(path.join(base, 'compiler'), { recursive: true });
        fs.writeFileSync(path.join(base, 'compiler', 'contract-manifest.json'), '{"manifest-version":"1"}');
        fs.writeFileSync(path.join(base, 'contract', 'index.mjs'), 'export class Contract {}\n');
        return { artifactPath: path.join(base, 'contract', 'index.mjs'), zkConfigPath: base, privateStateId: 'ps' };
    };

    it('the snapshot carries compiler/contract-manifest.json, and a snapshot made without one gets it on the next use', async () => {
        // midnight-js reads the manifest next to the keys it verifies. The digest does not cover it, so it is completed in place.
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-snap-manifest-'));
        vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', snapRoot);
        try {
            const reg = layout('m');
            const digest = computeArtifactGenerationDigest(reg);
            // Without a digest nothing is read: neither the module nor a key comes from the registered folder.
            const undigested = { ...reg, artifactDigest: '' };
            expect(() => materializeArtifactSnapshot('m', undigested)).toThrow("contract 'm': the registration carries no artifact digest");
            expect(() => artifactAssetPath('m', undigested)).toThrow(/carries no artifact digest/);
            await expect(getContractScaffold('m', undigested)).rejects.toThrow(/carries no artifact digest/);
            const snap = materializeArtifactSnapshot('m', { ...reg, artifactDigest: digest });
            const inSnapshot = path.join(snap.zkConfigPath, 'compiler', 'contract-manifest.json');
            expect(fs.readFileSync(inSnapshot, 'utf8')).toBe('{"manifest-version":"1"}');
            fs.rmSync(path.join(snap.zkConfigPath, 'compiler'), { recursive: true, force: true });
            __resetArtifactSnapshotsForTests();
            expect(materializeArtifactSnapshot('m', { ...reg, artifactDigest: digest }).zkConfigPath).toBe(snap.zkConfigPath);
            expect(fs.existsSync(inSnapshot)).toBe(true);
        } finally {
            __resetArtifactSnapshotsForTests();
            fs.rmSync(snapRoot, { recursive: true, force: true });
        }
    });

    it('the class is imported from the SNAPSHOT: a rewrite of the original between two loads of the same pinned generation cannot reach the job', async () => {
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-snap-'));
        vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', snapRoot);
        try {
            const reg = layout('c');
            const pinned = computeArtifactGenerationDigest(reg);
            const first = await getContractScaffold('c', { ...reg, artifactDigest: pinned });
            expect(Reflect.get(first.contractClass, 'gen')).toBeUndefined();
            // the snapshot: canonical module name, keys/zkir, bare-specifier resolution link
            const assets = artifactAssetPath('c', { ...reg, artifactDigest: pinned });
            expect(assets).toBe(path.join(artifactSnapshotRoot(), pinned));
            expect(fs.existsSync(path.join(assets, 'module', 'artifact.mjs'))).toBe(true);
            expect(fs.readFileSync(path.join(assets, 'zkir', 'attest.zkir'), 'utf8')).toBe('ir-1');
            expect(fs.lstatSync(path.join(artifactSnapshotRoot(), 'node_modules')).isSymbolicLink()).toBe(true);
            expect(fs.existsSync(path.join(artifactSnapshotRoot(), 'node_modules', '@midnight-ntwrk', 'compact-runtime', 'package.json'))).toBe(true);
            // originals rewritten in place (module and asset) while the old snapshot exists and the
            // scaffold is evicted: the job pinned to the old generation still gets the old class from the snapshot
            fs.writeFileSync(reg.artifactPath, 'export class Contract { static gen = 2 }\n');
            fs.writeFileSync(path.join(reg.zkConfigPath, 'zkir', 'attest.zkir'), 'ir-2');
            __resetScaffoldCacheForTests();
            const again = await getContractScaffold('c', { ...reg, artifactDigest: pinned });
            expect(Reflect.get(again.contractClass, 'gen')).toBeUndefined();
            expect(fs.readFileSync(path.join(assets, 'zkir', 'attest.zkir'), 'utf8')).toBe('ir-1');
            // a job pinned to the new generation gets the new class and assets from its own snapshot
            const next = computeArtifactGenerationDigest(reg);
            expect(next).not.toBe(pinned);
            const fresh = await getContractScaffold('c', { ...reg, artifactDigest: next });
            expect(Reflect.get(fresh.contractClass, 'gen')).toBe(2);
            expect(fs.readFileSync(path.join(artifactAssetPath('c', { ...reg, artifactDigest: next }), 'zkir', 'attest.zkir'), 'utf8')).toBe('ir-2');
            // a job pinned to the old generation whose snapshot is gone is not served from changed originals
            fs.rmSync(assets, { recursive: true, force: true });
            __resetArtifactSnapshotsForTests();
            __resetScaffoldCacheForTests();
            await expect(getContractScaffold('c', { ...reg, artifactDigest: pinned })).rejects.toThrow(/pinned to/);
        } finally {
            __resetArtifactSnapshotsForTests();
            fs.rmSync(snapRoot, { recursive: true, force: true });
        }
    });

    it('byte-identical artifacts under different file names share ONE snapshot (canonical module name), neither rebuilds the other', async () => {
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-snap3-'));
        vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', snapRoot);
        try {
            const a = layout('same-a');
            const b = { ...layout('same-b'), artifactPath: path.join(path.dirname(layout('same-b').artifactPath), 'contract.mjs') };
            fs.renameSync(path.join(path.dirname(b.artifactPath), 'index.mjs'), b.artifactPath);
            const da = computeArtifactGenerationDigest(a);
            expect(computeArtifactGenerationDigest(b)).toBe(da);
            const sa = materializeArtifactSnapshot('same-a', { ...a, artifactDigest: da });
            const mtime = fs.statSync(path.join(sa.zkConfigPath, 'keys', 'attest.prover')).mtimeMs;
            __resetArtifactSnapshotsForTests();
            const sb = materializeArtifactSnapshot('same-b', { ...b, artifactDigest: da });
            expect(sb.zkConfigPath).toBe(sa.zkConfigPath);
            expect(sb.modulePath).toBe(sa.modulePath);
            expect(fs.statSync(path.join(sa.zkConfigPath, 'keys', 'attest.prover')).mtimeMs).toBe(mtime); // verified, not rebuilt
        } finally {
            __resetArtifactSnapshotsForTests();
            fs.rmSync(snapRoot, { recursive: true, force: true });
        }
    });

    it('retention: an evicted generation is swept only when no job holds it; stale snapshots and leftover builds go at start-up', async () => {
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-snap4-'));
        vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', snapRoot);
        try {
            // leftovers in the install's root, a snapshot unused for 30 days that
            // no live process holds, and one that another live process (the parent) holds
            const myRoot = artifactSnapshotRoot();
            fs.mkdirSync(path.join(myRoot, `deadbeef.tmp-${DEAD_PID}-abcd`, 'module'), { recursive: true });
            fs.mkdirSync(path.join(myRoot, 'f'.repeat(64), 'keys'), { recursive: true });
            const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
            fs.utimesSync(path.join(myRoot, 'f'.repeat(64)), old, old);
            fs.mkdirSync(path.join(myRoot, 'd'.repeat(64), '.holders'), { recursive: true });
            fs.writeFileSync(path.join(myRoot, 'd'.repeat(64), '.holders', `${process.ppid}-abcd-0`), 'x');
            fs.utimesSync(path.join(myRoot, 'd'.repeat(64)), old, old);
            // and one a killed server with this pid held, as after a container restart
            fs.mkdirSync(path.join(myRoot, 'c'.repeat(64), '.holders'), { recursive: true });
            fs.writeFileSync(path.join(myRoot, 'c'.repeat(64), '.holders', `${process.pid}-abcd-7`), 'x');
            fs.utimesSync(path.join(myRoot, 'c'.repeat(64)), old, old);
            // one level per install, none per process: a restart reuses the snapshots
            expect(myRoot).toBe(path.join(snapRoot, path.basename(myRoot)));
            expect(path.basename(myRoot)).toMatch(/^[0-9a-f]{16}$/);
            const reg = layout('e');
            const digest = computeArtifactGenerationDigest(reg);
            const release = retainGeneration(digest);
            const snap = materializeArtifactSnapshot('e', { ...reg, artifactDigest: digest });
            expect(fs.existsSync(path.join(myRoot, `deadbeef.tmp-${DEAD_PID}-abcd`))).toBe(false);
            expect(fs.existsSync(path.join(myRoot, 'f'.repeat(64)))).toBe(false);
            expect(fs.existsSync(path.join(myRoot, 'd'.repeat(64)))).toBe(true);
            expect(fs.existsSync(path.join(myRoot, 'c'.repeat(64)))).toBe(false);
            // the materialised snapshot records this thread as a holder
            expect(fs.readdirSync(path.join(snap.zkConfigPath, '.holders'))).toEqual([expect.stringMatching(new RegExp(`^${process.pid}-[0-9a-f]{16}-\\d+$`))]);
            await getContractScaffold('e', { ...reg, artifactDigest: digest });
            // evicted while a job holds the generation: the snapshot stays
            __evictGenerationForTests(digest);
            expect(fs.existsSync(snap.zkConfigPath)).toBe(true);
            // the job ends: nothing caches or holds the generation any more -> swept
            release();
            expect(fs.existsSync(snap.zkConfigPath)).toBe(false);
            // and it comes back on demand for the next job of that generation
            expect(fs.existsSync(materializeArtifactSnapshot('e', { ...reg, artifactDigest: digest }).zkConfigPath)).toBe(true);
        } finally {
            __resetArtifactSnapshotsForTests();
            __resetScaffoldCacheForTests();
            fs.rmSync(snapRoot, { recursive: true, force: true });
        }
    });

    it('another thread of this process keeps its snapshot through an eviction here, and its running build through the start-up sweep', async () => {
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-snap7-'));
        vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', snapRoot);
        try {
            const myRoot = artifactSnapshotRoot();
            // three temp builds: one this process may be copying right now, one too old to be running, one of a dead process
            const running = path.join(myRoot, `aaaa.tmp-${process.pid}-0001`);
            const aged = path.join(myRoot, `bbbb.tmp-${process.pid}-0002`);
            const orphan = path.join(myRoot, `cccc.tmp-${DEAD_PID}-0003`);
            for (const build of [running, aged, orphan]) fs.mkdirSync(path.join(build, 'module'), { recursive: true });
            const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
            fs.utimesSync(aged, twoHoursAgo, twoHoursAgo);
            const reg = { ...layout('t'), artifactDigest: '' };
            reg.artifactDigest = computeArtifactGenerationDigest(reg);
            const snap = materializeArtifactSnapshot('t', reg);
            expect(fs.existsSync(running)).toBe(true);
            expect(fs.existsSync(aged)).toBe(false);
            expect(fs.existsSync(orphan)).toBe(false);

            const holders = path.join(snap.zkConfigPath, '.holders');
            const [own] = fs.readdirSync(holders);
            const sibling = own.replace(/\d+$/, thread => String(Number(thread) + 1000));
            fs.writeFileSync(path.join(holders, sibling), 'x');
            __evictGenerationForTests(reg.artifactDigest);
            expect(fs.existsSync(snap.zkConfigPath)).toBe(true);
            expect(fs.readdirSync(holders)).toEqual([sibling]);
            // the other thread let go: the next eviction here removes the snapshot
            fs.rmSync(path.join(holders, sibling));
            materializeArtifactSnapshot('t', reg);
            __evictGenerationForTests(reg.artifactDigest);
            expect(fs.existsSync(snap.zkConfigPath)).toBe(false);
        } finally {
            __resetArtifactSnapshotsForTests();
            fs.rmSync(snapRoot, { recursive: true, force: true });
        }
    });

    it('a SHIPPED .js ESM artifact (ESM through its package.json scope) snapshots as artifact.mjs and its class loads from the snapshot', async () => {
        const { computeArtifactGenerationDigest, effectiveModuleFormat } = await import('../../srv/submission/artifact-digest.js');
        const { resolveContractPackage } = await import('@odatano/contract-kit/node');
        const counterPkg = resolveContractPackage('@odatano/contract-counter', path.resolve(__dirname, '../..'));
        const reg = {
            artifactPath: counterPkg.artifactPath,
            zkConfigPath: counterPkg.zkConfigPath,
            privateStateId: 'counter'
        };
        expect(effectiveModuleFormat(reg.artifactPath)).toBe('module');
        const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-snap5-'));
        vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', snapRoot);
        try {
            const digest = computeArtifactGenerationDigest(reg);
            const snap = materializeArtifactSnapshot('counter', { ...reg, artifactDigest: digest });
            expect(path.basename(snap.modulePath)).toBe('artifact.mjs');
            // the module's `//# sourceMappingURL=index.js.map` keeps resolving inside the snapshot,
            // and the map's sources resolve too (sourceRoot rebased onto the original directory)
            const mapFile = path.join(path.dirname(snap.modulePath), 'index.js.map');
            expect(fs.existsSync(mapFile)).toBe(true);
            const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
            expect(path.isAbsolute(map.sourceRoot)).toBe(true);
            for (const src of map.sources) expect(fs.existsSync(path.join(map.sourceRoot, src))).toBe(true);
            // the snapshot re-verifies from its own extension to the same generation
            expect(computeArtifactGenerationDigest({ ...reg, artifactPath: snap.modulePath, zkConfigPath: snap.zkConfigPath })).toBe(digest);
            // and the real Compact module (bare @midnight-ntwrk/compact-runtime import) loads through the snapshot's node_modules link
            const scaffold = await getContractScaffold('counter', { ...reg, artifactDigest: digest });
            expect(typeof scaffold.contractClass).toBe('function');
            expect(scaffold.contractClass.name).toBe('Contract');
        } finally {
            __resetArtifactSnapshotsForTests();
            __resetScaffoldCacheForTests();
            fs.rmSync(snapRoot, { recursive: true, force: true });
        }
    });

    it('a CommonJS artifact is a different generation from the same bytes as ESM, and snapshots as artifact.cjs', async () => {
        const { computeArtifactGenerationDigest, effectiveModuleFormat } = await import('../../srv/submission/artifact-digest.js');
        const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-fmt-'));
        fs.mkdirSync(path.join(base, 'esm'), { recursive: true });
        fs.mkdirSync(path.join(base, 'cjs'), { recursive: true });
        fs.writeFileSync(path.join(base, 'esm', 'package.json'), '{"type":"module"}');
        fs.writeFileSync(path.join(base, 'esm', 'index.js'), 'export class Contract {}\n');
        fs.writeFileSync(path.join(base, 'cjs', 'package.json'), '{"type":"commonjs"}');
        fs.writeFileSync(path.join(base, 'cjs', 'index.js'), 'export class Contract {}\n');
        expect(effectiveModuleFormat(path.join(base, 'esm', 'index.js'))).toBe('module');
        expect(effectiveModuleFormat(path.join(base, 'cjs', 'index.js'))).toBe('commonjs');
        const esm = computeArtifactGenerationDigest({ artifactPath: path.join(base, 'esm', 'index.js'), zkConfigPath: base, privateStateId: 'p' });
        const cjs = computeArtifactGenerationDigest({ artifactPath: path.join(base, 'cjs', 'index.js'), zkConfigPath: base, privateStateId: 'p' });
        expect(esm).not.toBe(cjs);
        // ESM adds no section: the digest equals the one of an .mjs twin (recorded digests of shipped ESM contracts stay stable)
        fs.writeFileSync(path.join(base, 'twin.mjs'), 'export class Contract {}\n');
        expect(computeArtifactGenerationDigest({ artifactPath: path.join(base, 'twin.mjs'), zkConfigPath: base, privateStateId: 'p' })).toBe(esm);
        const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-snap6-'));
        vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', snapRoot);
        try {
            fs.writeFileSync(path.join(base, 'cjs', 'index.js'), 'exports.Contract = class Contract { static fmt = "cjs" };\n');
            const reg = { artifactPath: path.join(base, 'cjs', 'index.js'), zkConfigPath: base, privateStateId: 'p' };
            const digest = computeArtifactGenerationDigest(reg);
            const snap = materializeArtifactSnapshot('cjs', { ...reg, artifactDigest: digest });
            expect(path.basename(snap.modulePath)).toBe('artifact.cjs');
            const scaffold = await getContractScaffold('cjs', { ...reg, artifactDigest: digest });
            expect(Reflect.get(scaffold.contractClass, 'fmt')).toBe('cjs');
        } finally {
            __resetArtifactSnapshotsForTests();
            __resetScaffoldCacheForTests();
            fs.rmSync(snapRoot, { recursive: true, force: true });
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    it('a snapshot root with a REAL node_modules directory or a foreign link fails closed instead of being deleted', async () => {
        const { computeArtifactGenerationDigest } = await import('../../srv/submission/artifact-digest.js');
        const reg = layout('root-safety');
        const digest = computeArtifactGenerationDigest(reg);
        const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-root-real-'));
        const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-root-foreign-'));
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-elsewhere-'));
        try {
            // a real directory where this process's link would go
            vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', realDir);
            __resetArtifactSnapshotsForTests();
            const myRealRoot = artifactSnapshotRoot();
            fs.mkdirSync(path.join(myRealRoot, 'node_modules', 'somebody-elses-package'), { recursive: true });
            fs.writeFileSync(path.join(myRealRoot, 'node_modules', 'somebody-elses-package', 'index.js'), 'x');
            expect(() => materializeArtifactSnapshot('root-safety', { ...reg, artifactDigest: digest })).toThrow(/real node_modules directory/);
            expect(fs.existsSync(path.join(myRealRoot, 'node_modules', 'somebody-elses-package', 'index.js'))).toBe(true);
            // a link NIGHTGATE did not create
            vi.stubEnv('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR', foreign);
            __resetArtifactSnapshotsForTests();
            const myForeignRoot = artifactSnapshotRoot();
            fs.mkdirSync(myForeignRoot, { recursive: true });
            fs.symlinkSync(elsewhere, path.join(myForeignRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
            expect(() => materializeArtifactSnapshot('root-safety', { ...reg, artifactDigest: digest })).toThrow(/did not create/);
            expect(fs.existsSync(elsewhere)).toBe(true);
            // the base itself is never touched: a sibling install/process of the same user keeps its own tree
            expect(fs.existsSync(path.join(realDir, 'node_modules'))).toBe(false);
        } finally {
            __resetArtifactSnapshotsForTests();
            fs.rmSync(realDir, { recursive: true, force: true });
            fs.rmSync(foreign, { recursive: true, force: true });
            fs.rmSync(elsewhere, { recursive: true, force: true });
        }
    });
});

describe('BoundedCache', () => {
    it('keeps at most `max` entries and refreshes an entry on get', () => {
        const c = new BoundedCache(2);
        c.set('a', 1); c.set('b', 2);
        expect(c.get('a')).toBe(1);       // refreshed: 'b' is now the oldest
        c.set('c', 3);
        expect(c.keys()).toEqual(['a', 'c']);
        expect(c.get('b')).toBeUndefined();
        expect(c.size).toBe(2);
        const evicted: string[] = [];
        const h = new BoundedCache(1, (k: string) => evicted.push(k));
        h.set('x', 1); h.set('y', 2);
        expect(evicted).toEqual(['x']);
        expect(h.has('y')).toBe(true);
    });
});
