// In-memory map from a contract name to its compiled module, `privateStateId` and `zkConfigPath`.
// Filled from `cds.requires.nightgate.contracts` and from the runtime registrations. A generation digest identifies the exact build behind a name: module, keys and settings.

import type { NightgateConfig } from '../utils/nightgate-config';
import cds from '@sap/cds';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { computeArtifactGenerationDigest } from './artifact-digest';
import { resolveContractPackage, contractPackageDigestProblem, type ZkAssetLayout } from '@odatano/contract-kit/node';
import { versionString as compactRuntimeVersion } from '@midnight-ntwrk/compact-runtime';
import { runtimeVersionProblem } from '../utils/runtime-version';
import { ensureProverKeys, missingProverKeys, ZK_ASSET_URL_ENV } from './prover-keys';
import { zkArtifactManifestProblem } from './zk-artifact-manifest';
import { configMs } from '../utils/config';
import { importArtifactGeneration } from './artifact-import';
import type { Contract } from '@midnightntwrk/compact-js';
import type { Types } from 'effect';
import { NightgateError, errorMessage } from '../utils/errors';
import type { WorkerContractRegistration } from '../midnight/wallet-worker-client';

function resolveContractPath(p: string, baseDir: string): string {
    return path.isAbsolute(p) ? p : path.join(baseDir, p);
}

export interface ContractRegistration {
    /** Path to the Compact-emitted JS contract module. */
    artifactPath: string;
    privateStateId: string;
    /** Directory containing `keys/` and `zkir/`. */
    zkConfigPath: string;
    /** Provable fields per document in a vault contract, default 16. Must match the compiled contract; a non-default value is part of the digest. */
    slotWidth?: number;
    package?: ContractPackageRef;
}

export interface ContractPackageRef {
    name: string;
    version: string;
    /** The contract's name in the package's contract.json, such as `attestation-vault`. */
    lineage: string;
    /** The digest the package's contract.json states for its build. */
    digest: string;
    zkAssetUrl?: string;
    zkAssetLayout?: ZkAssetLayout;
}

/** 64 is not allowed: field masks use 32-bit bit operations and a signed Integer64 column. */
export function isSlotWidth(width: number): boolean {
    return width === 16 || width === 32;
}

export function slotWidthOf(reg: Pick<ContractRegistration, 'slotWidth'> | undefined): number {
    return reg?.slotWidth ?? 16;
}

export interface ResolvedContract {
    /** CompiledContract for the main thread, only set with `{ compile: true }`. Jobs compile in the worker. */
    compiledContract?: unknown;
    privateStateId: string;
    zkConfigPath: string;
    slotWidth?: number;
    /** The worker imports the module again from this path, because compiledContract cannot be sent to another thread. */
    artifactPath: string;
    artifactDigest: string;
    /** The contract package this build is, by digest; absent for any other build. Only such a build gets the witnesses that carry a caller's secret. */
    witnessLineage?: string;
}

/** What the worker gets of a resolved contract. */
export function workerRegistration(resolved: ResolvedContract): WorkerContractRegistration {
    return {
        artifactPath: resolved.artifactPath, artifactDigest: resolved.artifactDigest, privateStateId: resolved.privateStateId, zkConfigPath: resolved.zkConfigPath,
        ...(resolved.slotWidth !== undefined ? { slotWidth: resolved.slotWidth } : {}),
        ...(resolved.witnessLineage !== undefined ? { witnessLineage: resolved.witnessLineage } : {})
    };
}

const registry = new Map<string, ContractRegistration>();
const generationDigests = new Map<string, string>();

export function registerContract(name: string, reg: ContractRegistration): void {
    if (!name || !reg.artifactPath || !reg.privateStateId || !reg.zkConfigPath) {
        throw new Error('registerContract: all fields are required');
    }
    if (reg.slotWidth !== undefined && !isSlotWidth(reg.slotWidth)) {
        throw new Error(`registerContract: slotWidth must be 16 or 32 (got ${String(reg.slotWidth)})`);
    }
    // Store a frozen copy, so a later change to the caller's object cannot
    // change the registration without updating its digest.
    registry.set(name, Object.freeze({ ...reg }));
    generationDigests.delete(name);
    currentDigestCache.delete(name);
}

/** Cached digest of the build a name points to. Stored jobs and proofs record it, and loading refuses to run when it no longer matches. */
export function getArtifactGenerationDigest(name: string): string {
    const cached = generationDigests.get(name);
    if (cached) return cached;
    const reg = registry.get(name);
    if (!reg) throw new ContractNotRegisteredError(name, listRegisteredContracts());
    const digest = computeArtifactGenerationDigest(reg);
    generationDigests.set(name, digest);
    return digest;
}

/** Re-hash after this age even when the stat fingerprint is unchanged. */
const CURRENT_DIGEST_MAX_AGE_MS = configMs('NIGHTGATE_ARTIFACT_DIGEST_MAX_AGE_MS');

/** Cheap change check from file stats. Includes inode and ctime, because replacing or restoring a file can keep its mtime and size. */
function statFingerprint(reg: ContractRegistration): string {
    const parts: string[] = [];
    const add = (file: string) => {
        try {
            const st = fs.statSync(file);
            parts.push(`${file}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.mode}`);
        } catch {
            parts.push(`${file}:missing`);
        }
    };
    add(reg.artifactPath);
    parts.push(`privateStateId:${reg.privateStateId}`);
    parts.push(`slotWidth:${slotWidthOf(reg)}`);
    for (const sub of ['keys', 'zkir']) {
        const dir = path.join(reg.zkConfigPath, sub);
        let files: string[] = [];
        try {
            files = fs.readdirSync(dir).sort();
        } catch { /* contracts without zk assets */ }
        for (const f of files) add(path.join(dir, f));
    }
    return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
}

const currentDigestCache = new Map<string, { fingerprint: string; digest: string; computedAt: number }>();

/** Digest of the files on disk now, not of what was loaded. Reused while the file stats are unchanged and the value is not too old. */
export function getCurrentArtifactDigest(name: string): string {
    const reg = registry.get(name);
    if (!reg) throw new ContractNotRegisteredError(name, listRegisteredContracts());

    const fingerprint = statFingerprint(reg);
    const cached = currentDigestCache.get(name);
    const fresh = cached && Date.now() - cached.computedAt < CURRENT_DIGEST_MAX_AGE_MS;
    if (cached && fresh && cached.fingerprint === fingerprint) return cached.digest;

    const digest = computeArtifactGenerationDigest(reg);
    currentDigestCache.set(name, { fingerprint, digest, computedAt: Date.now() });
    return digest;
}

/** Throws unless a stored job or result was created for the build the name points to today. */
export function assertArtifactGeneration(name: string, recorded: string | undefined, what: string): void {
    const current = getArtifactGenerationDigest(name);
    if (!recorded) {
        throw new NightgateError('ARTIFACT_GENERATION_MISMATCH',
            `${what} carries no artifact-generation digest. ` +
            `Refusing to run it against whatever '${name}' resolves to today; re-issue the action.`);
    }
    if (recorded !== current) {
        throw new NightgateError('ARTIFACT_GENERATION_MISMATCH',
            `${what} was created against artifact generation ${recorded.slice(0, 16)}… but '${name}' now ` +
            `resolves to ${current.slice(0, 16)}…. Refusing to execute against a different generation; ` +
            `re-register the original artifact under this name (or a versioned alias) to proceed.`);
    }
}

export function unregisterContract(name: string): boolean {
    generationDigests.delete(name);
    currentDigestCache.delete(name);
    return registry.delete(name);
}

export function clearRegistry(): void {
    registry.clear();
    generationDigests.clear();
    currentDigestCache.clear();
    configNames.clear();
}

/** Names from `cds.requires.nightgate.contracts`. Runtime registrations may add names but never change or remove these. */
const configNames = new Set<string>();

export function isConfigRegisteredContract(name: string): boolean {
    return configNames.has(name);
}

export function listRegisteredContracts(): string[] {
    return Array.from(registry.keys());
}

export function getContractRegistration(name: string): Readonly<ContractRegistration> | undefined {
    return registry.get(name);
}

// This file lives at <root>/srv/submission/. The contract packages are dependencies of this package.
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

export function registrationFromPackage(packageName: string, baseDir = process.cwd()): ContractRegistration {
    let pkg;
    try {
        pkg = resolveContractPackage(packageName, PACKAGE_ROOT);
    } catch {
        pkg = resolveContractPackage(packageName, baseDir);
    }
    const problem = contractPackageDigestProblem(pkg);
    if (problem) throw new Error(`contract package ${packageName} is not the generation its contract.json describes: ${problem}`);
    const runtimeProblem = runtimeVersionProblem(pkg.manifest, compactRuntimeVersion);
    if (runtimeProblem) throw new Error(`contract package ${packageName} ${runtimeProblem}`);
    return {
        artifactPath: pkg.artifactPath,
        privateStateId: pkg.manifest.privateStateId,
        zkConfigPath: pkg.zkConfigPath,
        ...(pkg.manifest.slotWidth !== undefined ? { slotWidth: pkg.manifest.slotWidth } : {}),
        package: {
            name: pkg.name,
            version: pkg.version,
            lineage: pkg.manifest.name,
            digest: pkg.manifest.digest,
            zkAssetUrl: pkg.manifest.zkAssetUrl,
            zkAssetLayout: pkg.manifest.zkAssetLayout
        }
    };
}

const witnessLineageField = (lineage: string | undefined): { witnessLineage?: string } => (lineage ? { witnessLineage: lineage } : {});

let installedLineages: Map<string, string> | undefined;

/** Digest to contract name, for the contract packages this server depends on. */
function installedPackageLineages(): Map<string, string> {
    if (installedLineages) return installedLineages;
    const found = new Map<string, string>();
    const dependencies: Record<string, string> = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).dependencies ?? {};
    for (const name of Object.keys(dependencies).filter(n => n.startsWith('@odatano/contract-') && n !== '@odatano/contract-kit')) {
        try {
            const pkg = resolveContractPackage(name, PACKAGE_ROOT);
            if (!contractPackageDigestProblem(pkg)) found.set(pkg.manifest.digest, pkg.manifest.name);
        } catch { /* not installed, so no build can be this package */ }
    }
    installedLineages = found;
    return found;
}

/** The contract package a build is: the one whose contract.json states the build's digest. The name it is registered under does not count. */
export function lineageOfBuild(reg: Pick<ContractRegistration, 'package'>, digest: string): string | undefined {
    if (reg.package && reg.package.digest === digest) return reg.package.lineage;
    return installedPackageLineages().get(digest);
}

/** An entry is either `{ package }` or `{ artifactPath, privateStateId, zkConfigPath, slotWidth? }`. */
export function loadRegistryFromConfig(config?: NightgateConfig, baseDir = process.cwd()): void {
    const contracts = config?.contracts;
    if (!contracts || typeof contracts !== 'object') return;
    for (const [name, reg] of Object.entries(contracts)) {
        const r = reg as Partial<ContractRegistration> & { package?: string };
        let resolved: ContractRegistration;
        if (typeof r?.package === 'string' && r.package) {
            try {
                resolved = registrationFromPackage(r.package, baseDir);
            } catch (err) {
                cds.log('nightgate').error(`contract '${name}' not registered: ${errorMessage(err)}`);
                continue;
            }
        } else {
            if (!r?.artifactPath || !r?.privateStateId || !r?.zkConfigPath) {
                const missing = (['artifactPath', 'privateStateId', 'zkConfigPath'] as const).filter(key => !r?.[key]);
                cds.log('nightgate').error(`contract '${name}' not registered: the entry names no package and lacks ${missing.join(', ')}`);
                continue;
            }
            resolved = {
                artifactPath: resolveContractPath(r.artifactPath, baseDir),
                privateStateId: r.privateStateId,
                zkConfigPath: resolveContractPath(r.zkConfigPath, baseDir),
                ...(r.slotWidth !== undefined ? { slotWidth: Number(r.slotWidth) } : {})
            };
        }
        registerContract(name, resolved);
        configNames.add(name);
        const manifestProblem = zkArtifactManifestProblem(resolved.zkConfigPath);
        if (manifestProblem) cds.log('nightgate').warn(`contract '${name}' cannot prove: ${manifestProblem}`);
        if (resolved.package) {
            cds.log('nightgate').info(`contract '${name}': ${resolved.package.name}@${resolved.package.version}, generation ${getArtifactGenerationDigest(name).slice(0, 16)}…`);
        }
        warnOnMissingProverKeys(name, resolved.zkConfigPath);
    }
}

function warnOnMissingProverKeys(name: string, zkConfigPath: string): void {
    const missing = missingProverKeys(zkConfigPath);
    if (missing.length === 0) return;
    cds.log('nightgate').info(
        `contract '${name}' has no prover keys for ${missing.length} circuit(s) ` +
        `(${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', …' : ''}); they are fetched on first need ` +
        `(${ZK_ASSET_URL_ENV}, verified against keys/manifest.json). Offline: "node scripts/fetch-contract-keys.mjs ${name}" ` +
        `puts them under ${path.join(zkConfigPath, 'keys')}; no restart needed, the digest does not change.`);
}

/** Resolves a contract, optionally only if it matches `expectedDigest`. The registration is read once and checked before any import,
 *  so a parallel re-registration cannot swap it. With `stateRead` no prover key is fetched. */
export async function resolveContract(name: string, expectedDigest?: string, opts: { compile?: boolean; stateRead?: boolean } = {}): Promise<ResolvedContract> {
    const reg = registry.get(name);
    if (!reg) {
        const available = listRegisteredContracts();
        throw new ContractNotRegisteredError(name, available);
    }
    let digest: string | undefined;
    if (expectedDigest !== undefined) {
        // For a job nothing is imported here and the worker hashes its own copy, so the cheap
        // cached digest is enough. A main-thread import hashes the files fresh.
        const current = opts.compile ? computeArtifactGenerationDigest(reg) : getCurrentArtifactDigest(name);
        digest = current;
        if (current !== expectedDigest) {
            throw new NightgateError('ARTIFACT_GENERATION_MISMATCH',
                `Contract '${name}' currently resolves to artifact generation ${current.slice(0, 16)}… but ` +
                `${expectedDigest.slice(0, 16)}… was recorded. Refusing to load a different generation; ` +
                `re-register the original artifact under this name (or a versioned alias) to proceed.`);
        }
    }
    digest ??= getArtifactGenerationDigest(name);
    if (expectedDigest !== undefined && !opts.compile && !opts.stateRead) {
        // The worker copies these files, so prover keys must be on disk first.
        // This runs after the digest check, so an outdated job never starts a download.
        const { fetched } = await ensureProverKeys(name, reg, { log: (m) => cds.log('nightgate').info(m) });
        if (fetched.length) cds.log('nightgate').info(`contract '${name}': ${fetched.length} prover key(s) fetched on first need`);
    }
    // Jobs never import on the main thread, because the module would stay in Node's cache.
    let compiledContract: unknown;
    if (opts.compile) {
        const ContractClass = artifactContractClass(await importArtifactGeneration(reg.artifactPath, digest) as ArtifactExports);
        const compactJs = await import('@midnightntwrk/compact-js');
        const CompiledContract = compactJs.CompiledContract;
        if (!CompiledContract?.make) {
            throw new Error(`CompiledContract.make not found in @midnightntwrk/compact-js exports; got keys: ${Object.keys(compactJs).join(',')}`);
        }
        compiledContract = CompiledContract.make(name, ContractClass).pipe(
            CompiledContract.withVacantWitnesses,
            CompiledContract.withCompiledFileAssets(reg.zkConfigPath)
        );
    }

    return {
        ...(compiledContract !== undefined ? { compiledContract } : {}),
        privateStateId: reg.privateStateId,
        zkConfigPath: reg.zkConfigPath,
        artifactPath: reg.artifactPath,
        artifactDigest: digest,
        ...(reg.slotWidth !== undefined ? { slotWidth: reg.slotWidth } : {}),
        ...witnessLineageField(lineageOfBuild(reg, digest))
    };
}

/** Exports of a compiled Compact module. The module is generated code without declarations, so each export is unknown. */
export interface ArtifactExports {
    Contract?: unknown;
    pureCircuits?: unknown;
    default?: ArtifactExports;
}

// The contract class is `Contract` or the default export. It is taken as a contract of unknown private state.
function artifactContractClass(mod: ArtifactExports): Types.Ctor<Contract<unknown>> {
    return (mod.Contract ?? mod.default ?? mod) as Types.Ctor<Contract<unknown>>;
}

export async function importRegisteredArtifact(name: string): Promise<ArtifactExports> {
    const reg = registry.get(name);
    if (!reg) throw new ContractNotRegisteredError(name, listRegisteredContracts());
    return importArtifactGeneration(reg.artifactPath, getArtifactGenerationDigest(name)) as Promise<ArtifactExports>;
}

export class ContractNotRegisteredError extends NightgateError {
    constructor(public readonly contractName: string, public readonly available: string[]) {
        super('CONTRACT_NOT_REGISTERED',
            available.length === 0
                ? `Contract '${contractName}' is not registered. No contracts are registered yet (register via cds.requires.nightgate.contracts or call registerContract()).`
                : `Contract '${contractName}' is not registered. Available: ${available.join(', ')}`
        );
    }
}
