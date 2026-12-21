// Loads compiled contracts in the worker. A generation is one exact build, named by a digest of module and keys.
// Each generation is copied to a read-only snapshot, so later changes to the registered files cannot affect a running job.

// Must stay the first import. The worker modules import each other in a cycle,
// and config is read at load time.
import { configNumber, configString } from '../../utils/config';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { threadId, workerData } from 'node:worker_threads';
import { computeArtifactGenerationDigest, effectiveModuleFormat, runtimeNodeModulesDir, proverKeyManifestProblems } from '../../submission/artifact-digest';
import { BoundedCache } from './bounded-cache';
import { importArtifactGeneration } from '../../submission/artifact-import';
import { log } from './context';
import { zkProviderBundles } from './contracts';
import { noteGenerationImported } from './rotation';
import { errorMessage, NightgateError } from '../../utils/errors';
import type { Contract } from '@midnightntwrk/compact-js';
import type { Types } from 'effect';
import { ZK_ARTIFACT_MANIFEST_DIR, ZK_ARTIFACT_MANIFEST_FILE, hasZkArtifactManifest, zkArtifactManifestPath } from '../../submission/zk-artifact-manifest';

export interface ContractRegistration {
    artifactPath: string;
    /** The generation digest the main thread chose. The worker reads module and keys only from the snapshot of this digest. */
    artifactDigest: string;
    privateStateId: string;
    zkConfigPath: string;
    /** Number of content slots of an attestation vault contract. 16 by default, 32 for attestation-vault-32. */
    slotWidth?: number;
    /** The contract package this build is, by digest; absent for any other build. Decides whether it gets witnesses with a caller's secret. */
    witnessLineage?: string;
}

/** A contract compiled from Compact. The artifact is imported at run time, so its private state and witnesses are not typed. */
export type ArtifactContract = Contract<unknown>;
type ArtifactContractClass = Types.Ctor<ArtifactContract>;

// Only the class is cached. Witnesses differ per session, so the contract object is built per call.
interface ContractScaffold {
    contractClass: ArtifactContractClass;
}

function isContractClass(value: unknown): value is ArtifactContractClass {
    return typeof value === 'function';
}

/** The class an artifact module exports: `Contract`, else the default export, else the module itself. */
function exportedContractClass(mod: unknown): unknown {
    if ((typeof mod !== 'object' && typeof mod !== 'function') || mod === null) return mod;
    const named = 'Contract' in mod ? mod.Contract : undefined;
    const fallback = 'default' in mod ? mod.default : undefined;
    return named ?? fallback ?? mod;
}

/** How many contract generations stay loaded. */
export function generationCacheSize(): number {
    return configNumber('NIGHTGATE_WORKER_GENERATION_CACHE');
}
const contractScaffolds = new BoundedCache<string, ContractScaffold>(generationCacheSize(), (key) => onGenerationEvicted(key.split('\0')[2] ?? ''));

/** Test only. Node keeps the imported modules anyway. */
export function __resetScaffoldCacheForTests(): void {
    for (const k of contractScaffolds.keys()) contractScaffolds.delete(k);
}

export async function getContractScaffold(name: string, registration: ContractRegistration): Promise<ContractScaffold> {
    // Keyed by name, path and digest, because a name can be re-registered and a file can change in place.
    const generation = registration.artifactDigest;
    const key = `${name}\0${registration.artifactPath}\0${generation}`;
    const cached = contractScaffolds.get(key);
    if (cached) return cached;
    const snapshot = materializeArtifactSnapshot(name, registration);
    const mod: unknown = await importArtifactGeneration(snapshot.modulePath, generation);
    noteGenerationImported(generation);
    const contractClass = exportedContractClass(mod);
    if (!isContractClass(contractClass)) throw new Error(`contract '${name}': the artifact exports no contract class`);
    const scaffold: ContractScaffold = { contractClass };
    contractScaffolds.set(key, scaffold);
    return scaffold;
}

/** Keys are read at proving time, so never from the registered folder. A snapshot is built, checked against the digest and renamed. The files the digest covers are never written again. */
interface ArtifactSnapshot {
    digest: string;
    zkConfigPath: string;
    modulePath: string;
}
const verifiedSnapshots = new Set<string>();
let snapshotRootPrepared: string | null = null;
const SNAPSHOT_ROOT_MARKER = '.nightgate-snapshot-root';

function artifactSnapshotBase(): string {
    return configString('NIGHTGATE_ARTIFACT_SNAPSHOT_DIR') || path.join(os.tmpdir(), 'nightgate-artifact-snapshots');
}

/** One folder per installation, because each links its own node_modules. */
function installKey(): string {
    return crypto.createHash('sha256').update(runtimeNodeModulesDir()).digest('hex').slice(0, 16);
}

/** Shared by all processes of this installation. A thread using a snapshot leaves a file under `.holders/`, so no other thread or process deletes it. */
export function artifactSnapshotRoot(): string {
    return path.join(artifactSnapshotBase(), installKey());
}

const SNAPSHOT_HOLDERS_DIR = '.holders';
/** The same in every worker of one server process and new with its next start. A container gives a restarted server the same pid. */
const PROCESS_TAG: string = workerData?.processTag ?? crypto.randomBytes(8).toString('hex');
/** One holder file per thread, because several worker threads of one process share the folder. */
const HOLDER_NAME = `${process.pid}-${PROCESS_TAG}-${threadId}`;
const heldSnapshots = new Set<string>();

/** Records this thread as a user of the snapshot. */
export function holdSnapshot(dir: string): void {
    try {
        const holders = path.join(dir, SNAPSHOT_HOLDERS_DIR);
        fs.mkdirSync(holders, { recursive: true });
        fs.writeFileSync(path.join(holders, HOLDER_NAME), new Date().toISOString());
        heldSnapshots.add(dir);
    } catch { /* best effort: a snapshot without a holder file is swept by the TTL only */ }
}

function releaseSnapshotHold(dir: string): void {
    heldSnapshots.delete(dir);
    try { fs.rmSync(path.join(dir, SNAPSHOT_HOLDERS_DIR, HOLDER_NAME), { force: true }); } catch { /* best effort */ }
}

/** For a thread that ends. Its holder files would otherwise keep the snapshots as long as the process runs. */
export function releaseAllSnapshotHolds(): void {
    for (const dir of [...heldSnapshots]) releaseSnapshotHold(dir);
}

/** Other threads and processes that use the snapshot. Files of dead processes are removed. */
function otherLiveHolders(dir: string): string[] {
    const holders = path.join(dir, SNAPSHOT_HOLDERS_DIR);
    let entries: string[];
    try { entries = fs.readdirSync(holders); } catch { return []; }
    const live: string[] = [];
    for (const entry of entries) {
        const name = /^(\d+)-([0-9a-f]+)-\d+$/.exec(entry);
        if (!name || entry === HOLDER_NAME) continue;
        const [, pid, tag] = name;
        const inUse = Number(pid) === process.pid ? tag === PROCESS_TAG : processAlive(Number(pid));
        if (inUse) live.push(entry);
        else fs.rmSync(path.join(holders, entry), { force: true });
    }
    return live;
}

function processAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

/** Test only. */
export function __resetArtifactSnapshotsForTests(): void {
    verifiedSnapshots.clear();
    snapshotRootPrepared = null;
    generationRefs.clear();
    heldSnapshots.clear();
}

function snapshotTtlMs(): number {
    return configNumber('NIGHTGATE_ARTIFACT_SNAPSHOT_TTL_DAYS') * 24 * 60 * 60 * 1000;
}

/** A build is one blocking copy, so a temp folder of this age belongs to no running build. */
const LEFTOVER_BUILD_MS = 60 * 60 * 1000;

/** The temp folder of a build that no longer runs. Another thread or process may be building right now. */
function isLeftoverBuild(entry: string, st: fs.Stats): boolean {
    const pid = Number(/\.tmp-(\d+)-/.exec(entry)?.[1]);
    return !processAlive(pid) || Date.now() - st.mtimeMs > LEFTOVER_BUILD_MS;
}

/** Runs once per worker thread. Creates the folder, links node_modules and removes old snapshots. */
function prepareSnapshotRoot(): string {
    const root = artifactSnapshotRoot();
    if (snapshotRootPrepared === root) return root;
    fs.mkdirSync(artifactSnapshotBase(), { recursive: true, mode: 0o700 });
    try { fs.chmodSync(artifactSnapshotBase(), 0o700); } catch { /* not supported here */ }
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    // Replace only a link this code created. Refuse a real node_modules folder or a link we did not create.
    const marker = path.join(root, SNAPSHOT_ROOT_MARKER);
    const link = path.join(root, 'node_modules');
    const target = runtimeNodeModulesDir();
    let linkOk = false;
    let current: fs.Stats | null;
    try { current = fs.lstatSync(link); } catch { current = null; }
    if (current) {
        if (!current.isSymbolicLink()) {
            throw new Error(`artifact snapshot root ${root} contains a real node_modules directory; NIGHTGATE_ARTIFACT_SNAPSHOT_DIR must be a directory of its own (it links node_modules for artifact resolution). Refusing to touch it.`);
        }
        try { linkOk = path.resolve(fs.realpathSync(link)) === path.resolve(fs.realpathSync(target)); } catch { linkOk = false; }
        if (!linkOk) {
            if (!fs.existsSync(marker)) {
                throw new Error(`artifact snapshot root ${root} contains a node_modules link NIGHTGATE did not create (no ${SNAPSHOT_ROOT_MARKER} marker); refusing to replace it. Point NIGHTGATE_ARTIFACT_SNAPSHOT_DIR at a directory of its own.`);
            }
            fs.rmSync(link, { force: true });
        }
    }
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, 'content-addressed contract artifact snapshots of @odatano/nightgate; safe to delete while no NIGHTGATE is running\n');
    if (!linkOk) {
        fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    }
    // Remove leftover temp builds, and snapshots that were not used for a while and nobody holds.
    // The folder's modified time is updated on every use.
    const cutoff = Date.now() - snapshotTtlMs();
    for (const entry of listDir(root)) {
        if (entry === 'node_modules' || entry === SNAPSHOT_ROOT_MARKER) continue;
        const full = path.join(root, entry);
        try {
            const st = fs.lstatSync(full);
            if (!st.isDirectory()) continue;
            if (entry.includes('.tmp-')) {
                if (!isLeftoverBuild(entry, st)) continue;
                fs.rmSync(full, { recursive: true, force: true });
                log('info', `artifact snapshot sweep: removed leftover build ${entry.slice(0, 24)}…`);
            } else if (st.mtimeMs < cutoff && otherLiveHolders(full).length === 0) {
                fs.rmSync(full, { recursive: true, force: true });
                log('info', `artifact snapshot sweep: removed stale snapshot ${entry.slice(0, 24)}…`);
            }
        } catch { /* best effort */ }
    }
    snapshotRootPrepared = root;
    return root;
}

function listDir(dir: string): string[] {
    try { return fs.readdirSync(dir); } catch { return []; }
}

function copyDirFiltered(from: string, to: string, filter: (f: string) => boolean): void {
    let files: string[];
    try { files = fs.readdirSync(from).filter(filter).sort(); } catch { return; }
    if (files.length === 0) return;
    fs.mkdirSync(to, { recursive: true });
    for (const f of files) fs.copyFileSync(path.join(from, f), path.join(to, f));
}

/** The snapshot sits outside the package that decides whether `.js` is ESM, so it gets an explicit `.mjs` or `.cjs`. */
function snapshotModuleName(registration: ContractRegistration): string {
    return effectiveModuleFormat(registration.artifactPath) === 'module' ? 'artifact.mjs' : 'artifact.cjs';
}

function snapshotRegistration(dir: string, registration: ContractRegistration) {
    return {
        artifactPath: path.join(dir, 'module', snapshotModuleName(registration)),
        privateStateId: registration.privateStateId,
        zkConfigPath: dir,
        ...(registration.slotWidth !== undefined ? { slotWidth: registration.slotWidth } : {})
    };
}

/**
 * Copies a source map and points it at the original folder, so its relative paths still work.
 */
function copySourceMapRebased(from: string, to: string, originalDir: string): void {
    try {
        const map = JSON.parse(fs.readFileSync(from, 'utf8'));
        if (map && typeof map === 'object') {
            // Needs a trailing separator, because tools put sourceRoot directly in front of each path.
            map.sourceRoot = path.resolve(originalDir, String(map.sourceRoot ?? '')) + path.sep;
            fs.writeFileSync(to, JSON.stringify(map));
            return;
        }
    } catch { /* fall through: verbatim copy */ }
    fs.copyFileSync(from, to);
}

/** The manifest is not part of the digest, so a snapshot made without one is completed in place. */
function ensureSnapshotManifest(dir: string, registration: ContractRegistration): void {
    if (hasZkArtifactManifest(dir) || !hasZkArtifactManifest(registration.zkConfigPath)) return;
    fs.mkdirSync(path.join(dir, ZK_ARTIFACT_MANIFEST_DIR), { recursive: true });
    fs.copyFileSync(zkArtifactManifestPath(registration.zkConfigPath), zkArtifactManifestPath(dir));
}

function touchSnapshot(dir: string): void {
    try { const now = new Date(); fs.utimesSync(dir, now, now); } catch { /* best effort */ }
}

export function materializeArtifactSnapshot(name: string, registration: ContractRegistration): ArtifactSnapshot {
    const digest = registration.artifactDigest;
    // The message crossed a thread, so the type alone does not hold it. Without a digest nothing may be read from the registered folder.
    if (!digest) throw new Error(`contract '${name}': the registration carries no artifact digest`);
    const root = prepareSnapshotRoot();
    const dir = path.join(root, digest);
    const snapReg = snapshotRegistration(dir, registration);
    const result: ArtifactSnapshot = { digest, zkConfigPath: dir, modulePath: snapReg.artifactPath };

    if (verifiedSnapshots.has(digest) && fs.existsSync(snapReg.artifactPath)) { ensureSnapshotManifest(dir, registration); touchSnapshot(dir); holdSnapshot(dir); return result; }
    if (fs.existsSync(dir)) {
        let onDisk: string | null;
        try { onDisk = computeArtifactGenerationDigest(snapReg); } catch { onDisk = null; }
        if (onDisk === digest) { verifiedSnapshots.add(digest); ensureSnapshotManifest(dir, registration); touchSnapshot(dir); holdSnapshot(dir); return result; }
        log('warn', `artifact snapshot ${digest.slice(0, 16)}… for '${name}' does not verify (${onDisk ? onDisk.slice(0, 16) + '…' : 'unreadable'}); rebuilding it from the registration`);
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const tmp = `${dir}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        fs.mkdirSync(path.join(tmp, 'module'), { recursive: true });
        fs.copyFileSync(registration.artifactPath, path.join(tmp, 'module', snapshotModuleName(registration)));
        // The source map keeps its original name so the module still finds it. It is not part of the digest.
        const mapName = `${path.basename(registration.artifactPath)}.map`;
        const mapPath = path.join(path.dirname(registration.artifactPath), mapName);
        if (fs.existsSync(mapPath)) copySourceMapRebased(mapPath, path.join(tmp, 'module', mapName), path.dirname(registration.artifactPath));
        copyDirFiltered(path.join(registration.zkConfigPath, 'keys'), path.join(tmp, 'keys'), (f) => f.endsWith('.verifier') || f.endsWith('.prover') || f === 'manifest.json');
        copyDirFiltered(path.join(registration.zkConfigPath, 'zkir'), path.join(tmp, 'zkir'), () => true);
        copyDirFiltered(path.join(registration.zkConfigPath, ZK_ARTIFACT_MANIFEST_DIR), path.join(tmp, ZK_ARTIFACT_MANIFEST_DIR), (f) => f === ZK_ARTIFACT_MANIFEST_FILE);
        // The digest covers the key manifest but not the prover keys, so check them against it here.
        const manifestProblems = proverKeyManifestProblems(path.join(tmp, 'keys'));
        if (manifestProblems.length) throw new Error(`Contract '${name}': prover keys do not match keys/manifest.json, refusing to prove from them: ${manifestProblems.join('; ')}`);
        const built = computeArtifactGenerationDigest(snapshotRegistration(tmp, registration));
        if (built !== digest) {
            throw new NightgateError('ARTIFACT_GENERATION_MISMATCH',
                `Contract '${name}' on disk is artifact generation ${built.slice(0, 16)}… but this job was pinned to ` +
                `${digest.slice(0, 16)}…; the module or its zk assets changed since the job was resolved. ` +
                `Refusing to snapshot a different generation; re-register the artifact (or re-issue the action against the current one).`);
        }
        try {
            fs.renameSync(tmp, dir);
        } catch (e) {
            // Another job may have renamed first. Use its snapshot if it checks out.
            if (!fs.existsSync(dir) || computeArtifactGenerationDigest(snapReg) !== digest) throw e;
        }
        verifiedSnapshots.add(digest);
        holdSnapshot(dir);
        log('info', `artifact snapshot ${digest.slice(0, 16)}… materialised for '${name}' under ${dir}`);
        return result;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

const generationRefs = new Map<string, number>();

/** Keeps the snapshot from being deleted while a job uses it. Call the returned function when done. */
export function retainGeneration(digest: string | undefined): () => void {
    if (!digest) return () => undefined;
    generationRefs.set(digest, (generationRefs.get(digest) ?? 0) + 1);
    const dir = path.join(artifactSnapshotRoot(), digest);
    if (fs.existsSync(dir)) holdSnapshot(dir);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const n = (generationRefs.get(digest) ?? 1) - 1;
        if (n > 0) generationRefs.set(digest, n);
        else { generationRefs.delete(digest); sweepGenerationIfUnused(digest); }
    };
}

function generationCached(digest: string): boolean {
    return contractScaffolds.keys().some(k => k.endsWith(`\0${digest}`)) || zkProviderBundles.keys().some(k => k.endsWith(`|${digest}`));
}

/** Deletes the snapshot unless a job or the other cache still uses it. */
export function onGenerationEvicted(digest: string): void {
    if (digest) sweepGenerationIfUnused(digest);
}

function sweepGenerationIfUnused(digest: string): void {
    if (!digest || generationRefs.has(digest) || generationCached(digest)) return;
    const dir = path.join(artifactSnapshotRoot(), digest);
    verifiedSnapshots.delete(digest);
    try {
        if (fs.existsSync(dir)) {
            releaseSnapshotHold(dir);
            const others = otherLiveHolders(dir);
            if (others.length > 0) {
                log('info', `artifact snapshot ${digest.slice(0, 16)}… released here; kept for ${others.length} other live holder(s)`);
                return;
            }
            fs.rmSync(dir, { recursive: true, force: true });
            log('info', `artifact snapshot ${digest.slice(0, 16)}… released (generation no longer cached or in use)`);
        }
    } catch (e) {
        log('warn', `artifact snapshot ${digest.slice(0, 16)}… could not be removed: ${errorMessage(e)}`);
    }
}

/** Test only. */
export function __evictGenerationForTests(digest: string): void {
    for (const k of contractScaffolds.keys()) if (k.endsWith(`\0${digest}`)) contractScaffolds.delete(k);
    for (const k of zkProviderBundles.keys()) if (k.endsWith(`|${digest}`)) zkProviderBundles.delete(k);
    onGenerationEvicted(digest);
}

/** The snapshot folder of the registration's digest. */
export function artifactAssetPath(name: string, registration: ContractRegistration): string {
    return materializeArtifactSnapshot(name, registration).zkConfigPath;
}

