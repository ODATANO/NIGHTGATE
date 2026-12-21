/**
 * Deploys contracts and calls their circuits from the worker.
 */

import type { NightgateNetwork } from '../../utils/nightgate-config';
import { configMs } from '../../utils/config';
import { isPreForkKeyMismatch } from '../../utils/runtime-version';
import { throwIfRpcCancelled } from './cancellation';
import { runBatchInScope, landedHeight } from '../../../src/shared/batch-call-scope.mjs';
import type { BatchReport } from '../../../src/shared/batch-segment-order.mjs';
import { buildWasmProofProvider } from '../wasm-proof-provider';
import { getContractWitnessFactory, isVaultLineage, type MerkleProofBundle } from '../../submission/contract-witnesses';
import { BoundedCache } from './bounded-cache';
import { ContractsSdkBundle, FacadeEntry, loadContractsSdk, loadLedger, loadSdk, log, requireFacade, resolveProvingMode } from './context';
import { ArtifactContract, ContractRegistration, artifactAssetPath, generationCacheSize, getContractScaffold, onGenerationEvicted } from './artifacts';
import { createPrivateStateProxy } from './private-state';
import { BoundSubmitIntent, type SubmitArgs, WorkerWalletProvider, buildSponsoredWalletProvider, buildWorkerWalletProvider } from './submit';
import { computeAttesterId, hexToBytes32 } from '@odatano/contract-kit';
import type { CompiledContract, Witnesses } from '@midnightntwrk/compact-js';
import type { Ledger9ContractProviders, Ledger9FoundContract } from '@midnightntwrk/midnight-js-contracts';
import type { PrivateStateProvider, ProofProvider, PublicDataProvider, ZKConfigProvider } from '@midnightntwrk/midnight-js-types';
import { DEPLOY_ENTRY_POINT, resolveSponsorEntry } from './sponsor';

/** Vault constructors take attester and recovery id as plain arguments, because witness reads exceed the node's cost limit. All-zero recovery id means none. */
export async function deployConstructorArgs(lineage: string | undefined, entry: FacadeEntry, recoveryId?: string): Promise<unknown[]> {
    if (!isVaultLineage(lineage)) return [];
    const attesterId = hexToBytes32(await computeAttesterId(entry.attestationSecret));
    const recovery = recoveryId ? Uint8Array.from(Buffer.from(recoveryId, 'hex')) : new Uint8Array(32);
    return [attesterId, recovery];
}

/** Witnesses for a contract we hold no witness code for. A proxy answers every name, so the constructor check passes, but each call throws. */
export function unregisteredWitnessStub(contractName: string): Witnesses<unknown> {
    return new Proxy<Witnesses<unknown>>({}, {
        has: () => true,
        get: (_target, prop: string | symbol) => {
            if (typeof prop === 'symbol') return undefined;
            return () => {
                throw new Error(
                    `contract '${contractName}' asked for the witness '${String(prop)}', which NIGHTGATE holds no material for. `
                    + 'The server supplies witnesses only to a build that is one of its installed contract packages, whatever name it is registered under. '
                    + 'Any other contract can be deployed (a constructor takes no witnesses); calls into it have to be '
                    + 'built by the caller, e.g. with @odatano/nightgate-tx/txbuilder, and sponsored.'
                );
            };
        }
    });
}

type ArtifactCompiledContract = CompiledContract.CompiledContract<ArtifactContract, unknown>;
/** What midnight-js needs for a call on an artifact contract. */
type ArtifactContractProviders = Ledger9ContractProviders<ArtifactContract>;
type ArtifactPrivateStateProvider = PrivateStateProvider<string, unknown>;

/** Built for each call, because the witnesses carry the session's secret. */
export async function getOrCompileContract(
    name: string,
    registration: ContractRegistration,
    entry: FacadeEntry,
    merkleProof?: MerkleProofBundle,
    merkleProofHolder?: { current?: MerkleProofBundle }
): Promise<ArtifactCompiledContract> {
    const { contractClass } = await getContractScaffold(name, registration);

    const { compactJs } = await loadContractsSdk();
    const CompiledContract = compactJs.CompiledContract;
    if (!CompiledContract?.make) {
        throw new Error(
            `CompiledContract.make not found in @midnightntwrk/compact-js exports; got keys: ${Object.keys(compactJs).join(',')}`
        );
    }

    const witnessFactory = getContractWitnessFactory(registration.witnessLineage);
    const witnesses = witnessFactory
        ? witnessFactory({
            attestationSecret: entry.attestationSecret, issuerSecret: entry.tokenFactoryIssuerSecret, merkleProof, merkleProofHolder,
            ...(registration.slotWidth !== undefined ? { slotWidth: registration.slotWidth } : {})
        })
        : unregisteredWitnessStub(name);

    return CompiledContract.make<ArtifactContract>(name, contractClass).pipe(
        CompiledContract.withWitnesses(witnesses),
        // Read keys from the snapshot, never from the registered folder that may change.
        CompiledContract.withCompiledFileAssets(artifactAssetPath(name, registration))
    );
}

// One indexer connection per endpoint. Proving providers are cached per proof server and contract version.
const publicDataProviders = new Map<string, Promise<PublicDataProvider>>();
export const zkProviderBundles = new BoundedCache<string, Promise<{ zkConfigProvider: ZKConfigProvider<string>; proofProvider: ProofProvider }>>(generationCacheSize(), (key) => onGenerationEvicted(key.split('|').pop() ?? ''));

function getPublicDataProvider(indexerHttpUrl: string, indexerWsUrl: string): Promise<PublicDataProvider> {
    const key = `${indexerHttpUrl}|${indexerWsUrl}`;
    let p = publicDataProviders.get(key);
    if (!p) {
        p = (async () => {
            const WebSocket = require('ws');
            const { indexer } = await loadContractsSdk();
            return indexer.indexerPublicDataProvider(indexerHttpUrl, indexerWsUrl, WebSocket);
        })();
        p.catch(() => { publicDataProviders.delete(key); });
        publicDataProviders.set(key, p);
    }
    return p;
}

function buildWorkerContractProviders(args: {
    indexerHttpUrl: string;
    indexerWsUrl: string;
    proofServerUrl: string;
    zkConfigPath: string;
    generation?: string;
}): Promise<{ publicDataProvider: PublicDataProvider; zkConfigProvider: ZKConfigProvider<string>; proofProvider: ProofProvider }> {
    const key = `${args.proofServerUrl}|${args.zkConfigPath}|${args.generation ?? ''}`;
    let bundleP = zkProviderBundles.get(key);
    if (!bundleP) {
        bundleP = (async () => {
            const { proof, zk } = await loadContractsSdk();
            const zkConfigProvider = new zk.NodeZkConfigProvider<string>(args.zkConfigPath);
            let proofProvider: ProofProvider;
            if (resolveProvingMode() === 'wasm') {
                proofProvider = await buildWasmProofProvider(zkConfigProvider);
                log('info', 'contract proving: in-process (wasm), proof server not used');
            } else {
                proofProvider = proof.httpClientProofProvider(args.proofServerUrl, zkConfigProvider, { timeout: configMs('NIGHTGATE_PROOF_TIMEOUT_MS') });
            }
            return { zkConfigProvider, proofProvider };
        })();
        // Forget a failed build so the next call tries again.
        bundleP.catch(() => { zkProviderBundles.delete(key); });
        zkProviderBundles.set(key, bundleP);
    }
    return Promise.all([getPublicDataProvider(args.indexerHttpUrl, args.indexerWsUrl), bundleP])
        .then(([publicDataProvider, bundle]) => ({ publicDataProvider, ...bundle }));
}

// Only queries whose answer never changes for an address are cached.
// The current contract state is never cached, because its verifier keys can change
// and every call must be built on fresh state.
const FIND_CONTRACT_CACHED_METHODS = new Set(['watchForDeployTxData', 'queryDeployContractState']);
// Limited in size, because the worker may run for months.
export const findContractQueryCache = new BoundedCache<string, Promise<unknown>>(256);

export function withFindContractQueryCache(publicDataProvider: PublicDataProvider, indexerHttpUrl: string): PublicDataProvider {
    return new Proxy(publicDataProvider, {
        get(target, prop) {
            const v: unknown = Reflect.get(target, prop);
            if (typeof v !== 'function') return v;
            if (typeof prop !== 'string' || !FIND_CONTRACT_CACHED_METHODS.has(prop)) return v.bind(target);
            return (contractAddress: string, ...rest: unknown[]) => {
                // Extra arguments ask for older data, which is not cached.
                if (rest.length > 0) return v.call(target, contractAddress, ...rest);
                const cacheKey = `${prop}|${indexerHttpUrl}|${contractAddress}`;
                let p = findContractQueryCache.get(cacheKey);
                if (!p) {
                    const fresh: Promise<unknown> = v.call(target, contractAddress);
                    fresh.catch(() => { findContractQueryCache.delete(cacheKey); });
                    findContractQueryCache.set(cacheKey, fresh);
                    p = fresh;
                }
                return p;
            };
        }
    });
}

/** Measures how long each step of a submission takes, for logging. */
export class PhaseTimer {
    private readonly t0 = Date.now();
    private tPhase = this.t0;
    private readonly phases: Array<[string, number]> = [];

    mark(name: string): void {
        const now = Date.now();
        this.phases.push([name, now - this.tPhase]);
        this.tPhase = now;
    }

    /** Records a duration measured elsewhere. Does not start a new step. */
    add(name: string, ms: number): void {
        this.phases.push([name, ms]);
    }

    summary(): string {
        return this.phases.map(([n, ms]) => `${n}=${ms}ms`).join(' ') +
            ` total=${Date.now() - this.t0}ms`;
    }
}

/** Measures proving, balancing and sending, and stops before proving or balancing when the caller cancelled. */
export function wrapProvidersForTiming(providers: ArtifactContractProviders, timer: PhaseTimer, callRegion: { start: number }): ArtifactContractProviders {
    const timed = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
        const t = Date.now();
        try { return await run(); } finally { timer.add(label, Date.now() - t); }
    };

    // Object.create keeps each provider's other members, such as supportedEras.
    let proveCalls = 0;
    const pp = providers.proofProvider;
    const proofProvider: typeof pp = typeof pp?.proveTx === 'function' ? Object.create(pp) : pp;
    if (proofProvider !== pp) {
        proofProvider.proveTx = (...pArgs) => {
            // A running wasm proof cannot be stopped, so only the next one is skipped.
            throwIfRpcCancelled('before proving');
            const n = ++proveCalls;
            if (n === 1 && callRegion.start > 0) {
                timer.add('circuitToProve', Date.now() - callRegion.start);
            }
            return timed(n === 1 ? 'prove' : `prove#${n}`, () => pp.proveTx(...pArgs));
        };
    }

    const wp = providers.walletProvider;
    const walletProvider: typeof wp = typeof wp?.balanceTx === 'function' ? Object.create(wp) : wp;
    if (walletProvider !== wp) {
        walletProvider.balanceTx = (...a) => { throwIfRpcCancelled('before balancing'); return timed('balance', () => wp.balanceTx(...a)); };
    }
    const mp = providers.midnightProvider;
    const midnightProvider: typeof mp = typeof mp?.submitTx === 'function' ? Object.create(mp) : mp;
    if (midnightProvider !== mp) midnightProvider.submitTx = (...a) => timed('submit', () => mp.submitTx(...a));

    return { ...providers, proofProvider, walletProvider, midnightProvider };
}

/** How long a contract transaction built here stays valid. */
const CONTRACT_TX_TTL_SECONDS = 3600;

/** The providers one contract call needs: indexer and proof server for the artifact, a private-state proxy to the main thread under `proxyId`, and the paying wallet. */
async function contractCallProviders(a: {
    contractName: string; registration: ContractRegistration; proxyId: string;
    indexerHttpUrl: string; indexerWsUrl: string; proofServerUrl: string; networkId: string;
    walletProvider: WorkerWalletProvider;
    /** Caches findDeployedContract's indexer reads; a deploy has nothing to find. */
    cacheFindQueries: boolean;
}): Promise<{ providers: ArtifactContractProviders; privateStateProvider: ArtifactPrivateStateProvider }> {
    const contractProviders = await buildWorkerContractProviders({
        indexerHttpUrl: a.indexerHttpUrl, indexerWsUrl: a.indexerWsUrl, proofServerUrl: a.proofServerUrl,
        zkConfigPath: artifactAssetPath(a.contractName, a.registration), generation: a.registration.artifactDigest
    });
    const privateStateProvider: ArtifactPrivateStateProvider = createPrivateStateProxy(a.proxyId);
    const { types } = await loadContractsSdk();
    const ledger = await loadLedger();
    // midnight-js hands over its own transaction handles, while the worker wallet works on ledger transactions.
    const decoders = { v9: ledger.Transaction };
    const wallet = a.walletProvider;
    const providers: ArtifactContractProviders = {
        ...contractProviders,
        ...(a.cacheFindQueries ? { publicDataProvider: withFindContractQueryCache(contractProviders.publicDataProvider, a.indexerHttpUrl) } : {}),
        privateStateProvider,
        walletProvider: types.createLedger9WalletProvider({
            getCoinPublicKey: () => wallet.getCoinPublicKey(),
            getEncryptionPublicKey: () => wallet.getEncryptionPublicKey(),
            balanceTx: (tx, ttl) => wallet.balanceTx(tx.deserialize(decoders), ttl)
        }),
        midnightProvider: types.createLedger9MidnightProvider((tx) => wallet.submitTx(tx.deserialize(decoders))),
        config: { networkId: a.networkId, ttlSeconds: CONTRACT_TX_TTL_SECONDS }
    };
    return { providers, privateStateProvider };
}

/** Finds a deployed contract for this wallet. Seeds initial private state only when none exists, because seeding overwrites. */
async function findContractForWallet(contracts: ContractsSdkBundle['contracts'], providers: ArtifactContractProviders, privateStateProvider: ArtifactPrivateStateProvider, a: {
    contractAddress: string; compiledContract: ArtifactCompiledContract; privateStateId: string; initialPrivateState?: unknown;
    /** Names the caller in the seeding log line; none logs nothing. */
    site?: string;
    /** Runs between the private-state read and the lookup, for phase timing. */
    onProbed?: () => void;
}): Promise<Ledger9FoundContract<ArtifactContract>> {
    const existing = await privateStateProvider.forContract(a.contractAddress).get(a.privateStateId);
    const seed = existing === undefined || existing === null;
    if (seed && a.site) log('info', `${a.site}: no private state at '${a.privateStateId}' for this wallet, seeding the contract's initial private state`);
    a.onProbed?.();
    const target = { contractAddress: a.contractAddress, compiledContract: a.compiledContract, privateStateId: a.privateStateId };
    try {
        return await (seed
            ? contracts.findDeployedContract(providers, { ...target, initialPrivateState: a.initialPrivateState ?? {} })
            : contracts.findDeployedContract(providers, target));
    } catch (err) {
        if (!await isPreForkKeyMismatch(err, contracts.ContractTypeError, providers.publicDataProvider, a.contractAddress)) throw err;
        throw new Error(
            `contract ${a.contractAddress} was deployed before ledger 9 and keeps its ledger 8 verifier keys, so this server cannot build calls on it. ` +
            'Build the call with @odatano/nightgate-tx and the ledger8 tag of its contract package, then hand it to sponsorUnbound.',
            { cause: err }
        );
    }
}

/** The start every call path shares: the providers for the paying wallet and the deployed contract found with them. */
export async function prepareContractCall(a: {
    contractName: string; registration: ContractRegistration; proxyId: string;
    indexerHttpUrl: string; indexerWsUrl: string; proofServerUrl: string; networkId: string;
    walletProvider: WorkerWalletProvider;
    contractAddress: string; compiledContract: ArtifactCompiledContract; initialPrivateState?: unknown;
    /** Names the caller in the seeding log line; none logs nothing. */
    site?: string;
    /** Records the phases of the preparation and of the calls made through the providers. */
    timing?: { timer: PhaseTimer; callRegion: { start: number } };
}) {
    const built = await contractCallProviders({
        contractName: a.contractName, registration: a.registration, proxyId: a.proxyId, indexerHttpUrl: a.indexerHttpUrl,
        indexerWsUrl: a.indexerWsUrl, proofServerUrl: a.proofServerUrl, networkId: a.networkId, walletProvider: a.walletProvider, cacheFindQueries: true
    });
    a.timing?.timer.mark('providers');
    const providers = a.timing ? wrapProvidersForTiming(built.providers, a.timing.timer, a.timing.callRegion) : built.providers;
    const { contracts } = await loadContractsSdk();
    const found = await findContractForWallet(contracts, providers, built.privateStateProvider, {
        contractAddress: a.contractAddress, compiledContract: a.compiledContract, privateStateId: a.registration.privateStateId,
        initialPrivateState: a.initialPrivateState, site: a.site, onProbed: () => a.timing?.timer.mark('stateProbe')
    });
    a.timing?.timer.mark('findContract');
    return { contracts, providers, found };
}

export async function deployContract({
    sessionId, proxyId, contractName, registration,
    indexerHttpUrl, indexerWsUrl, proofServerUrl,
    networkId, initialPrivateState, sponsorSessionId, recoveryId, __replyPort
}: {
    sessionId: string;
    proxyId: string;
    contractName: string;
    registration: ContractRegistration;
    indexerHttpUrl: string;
    indexerWsUrl: string;
    proofServerUrl: string;
    networkId: NightgateNetwork;
    /** Initial private state for the new contract. Must be plain JSON. */
    initialPrivateState: unknown;
    /** Optional fee sponsor. This wallet pays the dust fee and sends the tx. */
    sponsorSessionId?: string;
    /** For attestation vault contracts: the recovery identity (64 hex) passed to the constructor. */
    recoveryId?: string;
} & SubmitArgs) {
    const entry = requireFacade(sessionId);
    const sponsorEntry = resolveSponsorEntry(sponsorSessionId);
    await loadSdk();

    const compiledContract = await getOrCompileContract(contractName, registration, entry);
    const intent: BoundSubmitIntent = { replyPort: __replyPort, note: 'deploy', circuits: [DEPLOY_ENTRY_POINT] };
    const { providers } = await contractCallProviders({
        contractName, registration, proxyId, indexerHttpUrl, indexerWsUrl, proofServerUrl, networkId, cacheFindQueries: false,
        walletProvider: sponsorEntry ? buildSponsoredWalletProvider(entry, sponsorEntry, intent) : buildWorkerWalletProvider(entry, intent)
    });

    const { contracts } = await loadContractsSdk();
    log('info', `deployContract: starting ${contractName} sess=${sessionId.slice(0, 16)}` +
        (sponsorEntry ? ` (fee sponsored by ${String(sponsorSessionId).slice(0, 16)})` : ''));
    const constructorArgs = await deployConstructorArgs(registration.witnessLineage, entry, recoveryId);
    // midnight-js reads missing constructor arguments as an empty list.
    const result = await contracts.deployContract(providers, {
        compiledContract,
        privateStateId: registration.privateStateId,
        initialPrivateState,
        args: constructorArgs
    });
    const pub = result?.deployTxData?.public;
    const out = {
        txId: String(pub?.txId ?? ''),
        txHash: String(pub?.txHash ?? ''),
        contractAddress: String(pub?.contractAddress ?? ''),
        onChainStatus: String(pub?.status ?? '')
    };
    log('info', `deployContract: done addr=${out.contractAddress.slice(0, 16)} status=${out.onChainStatus}`);
    return out;
}

export async function submitContractCall({
    sessionId, proxyId, contractName, registration,
    contractAddress, circuit, args: callArgs,
    indexerHttpUrl, indexerWsUrl, proofServerUrl,
    networkId, merkleProof, initialPrivateState,
    sponsorSessionId, __replyPort
}: {
    sessionId: string;
    proxyId: string;
    contractName: string;
    registration: ContractRegistration;
    contractAddress: string;
    circuit: string;
    args: unknown[];
    indexerHttpUrl: string;
    indexerWsUrl: string;
    proofServerUrl: string;
    networkId: NightgateNetwork;
    merkleProof?: MerkleProofBundle;
    /** Used on this wallet's first call to the contract. Defaults to `{}`. */
    initialPrivateState?: unknown;
    /** Optional fee sponsor. This wallet pays the dust fee and sends the tx. */
    sponsorSessionId?: string;
} & SubmitArgs) {
    const entry = requireFacade(sessionId);
    const sponsorEntry = resolveSponsorEntry(sponsorSessionId);
    const timer = new PhaseTimer();
    const callRegion = { start: 0 };
    try {
        await loadSdk();
        timer.mark('init');

        const compiledContract = await getOrCompileContract(contractName, registration, entry, merkleProof);
        timer.mark('compile');
        const intent: BoundSubmitIntent = { replyPort: __replyPort, contractAddress, circuits: [circuit] };
        log('info', `submitContractCall: ${contractName}.${circuit}@${contractAddress.slice(0, 12)}` +
            (sponsorEntry ? ` (fee sponsored by ${String(sponsorSessionId).slice(0, 16)})` : ''));
        const { found } = await prepareContractCall({
            contractName, registration, proxyId, indexerHttpUrl, indexerWsUrl, proofServerUrl, networkId,
            walletProvider: sponsorEntry ? buildSponsoredWalletProvider(entry, sponsorEntry, intent) : buildWorkerWalletProvider(entry, intent),
            contractAddress, compiledContract, initialPrivateState, site: 'submitContractCall', timing: { timer, callRegion }
        });
        const fn = found?.callTx?.[circuit];
        if (typeof fn !== 'function') {
            throw new Error(`Circuit '${circuit}' not found on contract at ${contractAddress}`);
        }
        callRegion.start = Date.now();
        const result = await fn(...(callArgs ?? []));
        timer.add('callTotal', Date.now() - callRegion.start);
        const pub = result?.public;
        const out = {
            txId: String(pub?.txId ?? ''),
            txHash: String(pub?.txHash ?? ''),
            onChainStatus: String(pub?.status ?? ''),
            blockHeight: landedHeight(pub)
        };
        log('info', `submitContractCall: done txHash=${out.txHash.slice(0, 16)} status=${out.onChainStatus}`);
        return out;
    } finally {
        log('debug', `submitContractCall timing: ${contractName}.${circuit} ${timer.summary()}`);
    }
}

/** Several calls on one contract in one tx. The tx can land with only some calls applied, so callers must check the contract state. */
async function submitContractCallBatch({
    sessionId, proxyId, contractName, registration,
    contractAddress, calls,
    indexerHttpUrl, indexerWsUrl, proofServerUrl,
    networkId, merkleProof, initialPrivateState,
    sponsorSessionId, independentCalls, orderedPrefix, __replyPort
}: {
    sessionId: string;
    proxyId: string;
    contractName: string;
    registration: ContractRegistration;
    contractAddress: string;
    /** If any call has its own `merkleProof`, the batch-level one must be unset. */
    calls: Array<{ circuit: string; args: unknown[]; merkleProof?: MerkleProofBundle }>;
    indexerHttpUrl: string;
    indexerWsUrl: string;
    proofServerUrl: string;
    networkId: NightgateNetwork;
    /** Shared by every call. */
    merkleProof?: MerkleProofBundle;
    initialPrivateState?: unknown;
    /** Optional fee sponsor. This wallet pays the dust fee and sends the tx. */
    sponsorSessionId?: string;
    /** The calls after `orderedPrefix` do not depend on each other, so they may be reordered. */
    independentCalls?: boolean;
    orderedPrefix?: number;
} & SubmitArgs) {
    if (!Array.isArray(calls) || calls.length === 0) {
        throw new Error('submitContractCallBatch: calls must be a non-empty array');
    }
    const entry = requireFacade(sessionId);
    const sponsorEntry = resolveSponsorEntry(sponsorSessionId);
    const timer = new PhaseTimer();
    const callRegion = { start: 0 };
    const circuits = calls.map(c => c.circuit);
    try {
        await loadSdk();
        timer.mark('init');

        // With per-call proofs, each call sets the shared proof slot before it runs.
        // A call without a proof clears it, so it never sees the previous call's proof.
        const holderMode = calls.some(c => c.merkleProof);
        if (holderMode && merkleProof) {
            throw new Error('submitContractCallBatch: per-call merkleProof and batch-level merkleProof are mutually exclusive');
        }
        const holder: { current?: MerkleProofBundle } = {};
        const scopeCalls = holderMode
            ? calls.map(c => ({ circuit: c.circuit, args: c.args, before: () => { holder.current = c.merkleProof; } }))
            : calls;

        const compiledContract = await getOrCompileContract(
            contractName, registration, entry,
            holderMode ? undefined : merkleProof,
            holderMode ? holder : undefined
        );
        timer.mark('compile');
        const intent: BoundSubmitIntent = { replyPort: __replyPort, contractAddress, circuits };
        log('info', `submitContractCallBatch: ${contractName}.[${circuits.join('+')}]@${contractAddress.slice(0, 12)}` +
            (sponsorEntry ? ` (fee sponsored by ${String(sponsorSessionId).slice(0, 16)})` : ''));
        const { contracts, providers, found } = await prepareContractCall({
            contractName, registration, proxyId, indexerHttpUrl, indexerWsUrl, proofServerUrl, networkId,
            walletProvider: sponsorEntry ? buildSponsoredWalletProvider(entry, sponsorEntry, intent) : buildWorkerWalletProvider(entry, intent),
            contractAddress, compiledContract, initialPrivateState, site: 'submitContractCallBatch', timing: { timer, callRegion }
        });
        callRegion.start = Date.now();
        const report = (event: BatchReport): void => {
            if (event.step === 'ordered') log('info', `submitContractCallBatch: segments${event.stageGrouped ? ' (stage-grouped)' : ''} ${event.before} -> ${event.after}`);
            else log('warn', `submitContractCallBatch: gas check ${event.outcome === 'skipped' ? 'skipped' : 'saw another failure and went on'} for [${circuits.join('+')}]: ${event.detail}`);
        };
        const out = await runBatchInScope(contracts, providers, found, scopeCalls, contractAddress, { independentCalls, orderedPrefix, report });
        timer.add('callTotal', Date.now() - callRegion.start);
        log('info', `submitContractCallBatch: done txHash=${out.txHash.slice(0, 16)} status=${out.onChainStatus} calls=${out.circuits.length}`);
        return out;
    } finally {
        log('debug', `submitContractCallBatch timing: ${contractName}.[${circuits.join('+')}] ${timer.summary()}`);
    }
}

export const contractHandlers = { deployContract, submitContractCall, submitContractCallBatch };
