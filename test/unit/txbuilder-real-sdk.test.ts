/** The txbuilder's providers on the real midnight-js and ledger with the published counter contract. Only the server client and the proof
 *  step are stubs: a build ends where the unproven transaction reaches the prover. */

import { describe, it, expect, beforeAll } from 'vitest';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { MidnightProvider, PrivateStateProvider, ProofProvider, PublicDataProvider, UnprovenTx, WalletProvider } from '@midnightntwrk/midnight-js-types';

const counterDir = join(process.cwd(), 'node_modules/@odatano/contract-counter/managed/counter');
const NETWORK = 'preview';
const LEDGER_9_SPEC = 2_001_000;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

let ledger: typeof import('@midnightntwrk/ledger-v9');
let contracts: typeof import('@midnightntwrk/midnight-js-contracts');
let mjTypes: typeof import('@midnightntwrk/midnight-js-types');
let mjUtils: typeof import('@midnightntwrk/midnight-js-utils');
let mjProtocol: typeof import('@midnightntwrk/midnight-js-protocol');
let InMemoryPrivateStateProvider: typeof import('@odatano/contract-kit').InMemoryPrivateStateProvider;
let compiled: ReturnType<typeof compileCounter>;
type CounterCircuit = keyof import('@odatano/contract-counter').ProvableCircuits<unknown> & string;
let zkConfigProvider: import('@midnightntwrk/midnight-js-node-zk-config-provider').NodeZkConfigProvider<CounterCircuit>;
// The txbuilder's provider sources are JavaScript without declarations.
let apiPublicDataProvider: any, applyGasHeadroom: any;
let contractAddress: string, stateBytes: Uint8Array, deployTxBytes: Uint8Array;

class Reached extends Error {}

function compileCounter(CompiledContract: typeof import('@midnightntwrk/compact-js').CompiledContract, counter: typeof import('@odatano/contract-counter')) {
    return CompiledContract.make('counter', counter.Contract).pipe(
        CompiledContract.withVacantWitnesses,
        CompiledContract.withCompiledFileAssets(counterDir)
    );
}

const walletProvider: WalletProvider = {
    supportedEras: ['v9'],
    balanceTx: async () => { throw new Error('no balancing in this test'); },
    getCoinPublicKey: () => '00'.repeat(32),
    getEncryptionPublicKey: () => '00'.repeat(32)
};
const midnightProvider: MidnightProvider = { supportedEras: ['v9'], submitTx: async () => { throw new Error('no submission in this test'); } };
const config = { networkId: NETWORK, ttlSeconds: 600 };

function wrappedProviders(publicDataProvider: PublicDataProvider) {
    const seen: UnprovenTx[] = [];
    const proofProvider: ProofProvider = { supportedEras: ['v9'], proveTx: async (tx) => { seen.push(tx); throw new Reached('reached the prover'); } };
    // The kit declares its provider without the SDK's types, so it is named as the SDK's interface here.
    const privateStateProvider = new InMemoryPrivateStateProvider() as unknown as PrivateStateProvider;
    return { seen, providers: { publicDataProvider, zkConfigProvider, privateStateProvider, proofProvider, walletProvider, midnightProvider, config } };
}

/** The first action of the transaction's only intent. */
function firstAction(sealed: UnprovenTx) {
    const [intent] = sealed.deserialize({ v9: ledger.Transaction }).intents?.values() ?? [];
    const action = intent?.actions[0];
    assert(action);
    return action;
}

function apiProvider() {
    const client = {
        contractStateAt: async () => ({
            height: 5,
            state: b64(stateBytes),
            zswapState: b64(new ledger.ZswapChainState().serialize()),
            ledgerParameters: b64(ledger.LedgerParameters.initialParameters().serialize())
        }),
        contractDeploy: async () => ({ txHash: '0xdeploy', blockHeight: 5, blockHash: 'b5', blockTimestamp: 1, protocolVersion: LEDGER_9_SPEC, status: 'SUCCESS' }),
        ledgerTransaction: async () => b64(deployTxBytes),
        transactionByTxId: async () => null,
        blockAt: async () => ({ hash: `0x${'ab'.repeat(32)}`, height: 5, protocolVersion: LEDGER_9_SPEC })
    };
    return apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: 2_000_000 });
}

beforeAll(async () => {
    ledger = await import('@midnightntwrk/ledger-v9');
    contracts = await import('@midnightntwrk/midnight-js-contracts');
    mjTypes = await import('@midnightntwrk/midnight-js-types');
    mjUtils = await import('@midnightntwrk/midnight-js-utils');
    mjProtocol = await import('@midnightntwrk/midnight-js-protocol');
    const { CompiledContract } = await import('@midnightntwrk/compact-js');
    const { NodeZkConfigProvider } = await import('@midnightntwrk/midnight-js-node-zk-config-provider');
    ({ InMemoryPrivateStateProvider } = await import('@odatano/contract-kit'));
    ({ apiPublicDataProvider } = await import('../../src/txbuilder/api-provider.mjs' as string));
    ({ applyGasHeadroom } = await import('../../src/txbuilder/internals.mjs' as string));
    compiled = compileCounter(CompiledContract, await import('@odatano/contract-counter'));
    zkConfigProvider = new NodeZkConfigProvider<CounterCircuit>(counterDir);

    const deploy = await contracts.createUnprovenDeployTx({ zkConfigProvider, walletProvider, config }, { compiledContract: compiled, signingKey: ledger.sampleSigningKey() });
    contractAddress = deploy.public.contractAddress;
    stateBytes = deploy.public.initialContractState.serialize();
    deployTxBytes = deploy.private.unprovenTx.deserialize({ v9: ledger.Transaction }).mockProve().serialize();
}, 120_000);

describe('txbuilder providers on the real SDK', () => {
    it('a deploy through the API provider reaches the prover', async () => {
        const { providers, seen } = wrappedProviders(apiProvider());
        await expect(contracts.deployContract(providers, { compiledContract: compiled, privateStateId: 'ps', initialPrivateState: {} })).rejects.toThrow();
        expect(seen).toHaveLength(1);
        expect(seen[0].stage).toBe('Unproven');
    }, 60_000);

    it('attaching and calling through the API provider and the kit provider reaches the prover', async () => {
        const { providers, seen } = wrappedProviders(apiProvider());
        const found = await contracts.findDeployedContract(providers, { contractAddress, compiledContract: compiled, privateStateId: 'ps', initialPrivateState: {} });
        await expect(found.callTx.increment()).rejects.toThrow();
        expect(seen).toHaveLength(1);
        expect(await providers.privateStateProvider.forContract(contractAddress).get('ps')).toEqual({});
    }, 60_000);

    it('the protocol version read leaves the pinned block alone', async () => {
        const provider = apiProvider();
        const pinned = await provider.queryBlock();
        expect(pinned).toEqual({ hash: 'ab'.repeat(32), height: 5, protocolVersion: LEDGER_9_SPEC });
        expect(await provider.queryLatestProtocolVersion()).toBe(LEDGER_9_SPEC);
        const read = await provider.queryZSwapAndContractState(contractAddress, { type: 'blockHash', blockHash: pinned.hash });
        expect(read.protocolVersion).toBe(LEDGER_9_SPEC);
        expect(read.contractState.era).toBe('v9');
    });

    it('gasHeadroom opens the sealed call, scales its gas and seals it for the prover', async () => {
        const publicDataProvider = apiProvider();
        const { providers, seen } = wrappedProviders(publicDataProvider);
        const options = contracts.createCallTxOptions(compiled, 'increment', contractAddress, 'ps', undefined, []);
        await providers.privateStateProvider.forContract(contractAddress).set('ps', {});
        const data = await contracts.createUnprovenCallTx(providers, options);
        const gasOf = (sealed: UnprovenTx) => {
            const call = firstAction(sealed);
            assert(call instanceof ledger.ContractCall && call.guaranteedTranscript);
            return call.guaranteedTranscript.gas;
        };
        const before = gasOf(data.private.unprovenTx);

        const contractState = await publicDataProvider.queryContractState(contractAddress);
        const { unprovenTx, declared } = applyGasHeadroom({ ledger, mjTypes }, data, 2, { contractAddress, circuitId: 'increment', contractState });
        expect(declared.guaranteed.computeTime).toBe(String(before.computeTime));

        await expect(contracts.submitTx(providers, { unprovenTx, circuitId: 'increment' })).rejects.toThrow();
        expect(seen).toHaveLength(1);
        const after = gasOf(seen[0]);
        expect(after.computeTime).toBe(before.computeTime * 2n);
        expect(after.bytesDeleted).toBe(before.bytesDeleted);
    }, 60_000);

    it('gasHeadroom is lowered to what the ledger\'s time to dismiss leaves, with the limits read from the real parameters', async () => {
        const { timeToDismissLimits } = await import('../../src/txbuilder/internals.mjs' as string);
        expect(timeToDismissLimits(ledger.LedgerParameters.initialParameters())).toEqual({ perByte: 2e6, min: 15e9 });

        const publicDataProvider = apiProvider();
        const { providers } = wrappedProviders(publicDataProvider);
        const options = contracts.createCallTxOptions(compiled, 'increment', contractAddress, 'ps', undefined, []);
        await providers.privateStateProvider.forContract(contractAddress).set('ps', {});
        // One read gives the builder the verifier key and the chain's limits.
        const read = await publicDataProvider.queryZSwapAndContractState(contractAddress);
        const ledgerParameters = read.ledgerParameters.deserialize({ v9: ledger.LedgerParameters });
        const at = { contractAddress, circuitId: 'increment', contractState: read };
        const costOf = (sealed: UnprovenTx) => () => sealed.deserialize({ v9: ledger.Transaction }).cost(ledgerParameters, true);

        const capped = applyGasHeadroom({ ledger, mjTypes }, await contracts.createUnprovenCallTx(providers, options), 10, { ...at, ledgerParameters });
        expect(capped.factor).toBeGreaterThan(1.5);
        expect(capped.factor).toBeLessThan(10);
        expect(costOf(capped.unprovenTx)).not.toThrow();

        // Without the parameters the factor stays as asked, and the ledger refuses that transaction.
        const asAsked = applyGasHeadroom({ ledger, mjTypes }, await contracts.createUnprovenCallTx(providers, options), 10, at);
        expect(asAsked.factor).toBe(10);
        expect(costOf(asAsked.unprovenTx)).toThrow(/time to dismiss/);
    }, 60_000);

    it('a deploy build carries the given signing key into the contract and stores nothing', async () => {
        const { buildDeploy } = await import('../../src/txbuilder/internals.mjs' as string);
        const { providers, seen } = wrappedProviders(apiProvider());
        const signingKey = ledger.sampleSigningKey();
        const built: { nextPrivateState?: unknown } = {};
        await expect(buildDeploy(contracts, providers, { compiledContract: compiled, signingKey, privateStateId: 'ps', initialPrivateState: { note: 'start' } }, built)).rejects.toThrow();
        expect(seen).toHaveLength(1);
        expect(built.nextPrivateState).toEqual({ note: 'start' });
        // The deployed contract names the verifying key of the given key as its maintenance authority.
        const deploy = firstAction(seen[0]);
        assert(deploy instanceof ledger.ContractDeploy);
        const authority = deploy.initialState.maintenanceAuthority;
        expect(authority.committee).toEqual([ledger.signatureVerifyingKey(signingKey)]);
        expect(await providers.privateStateProvider.getSigningKey(deploy.address)).toBeNull();
    }, 60_000);

    it('a single call build hands out the private state after the call and stores nothing', async () => {
        const { buildSingleCall } = await import('../../src/txbuilder/internals.mjs' as string);
        const { providers, seen } = wrappedProviders(apiProvider());
        const states = providers.privateStateProvider.forContract(contractAddress);
        await states.set('ps', { note: 'before' });
        const options = contracts.createCallTxOptions(compiled, 'increment', contractAddress, 'ps', undefined, []);
        const built: { nextPrivateState?: unknown } = {};
        await expect(buildSingleCall(contracts, providers, options, 'increment', built)).rejects.toThrow();
        expect(seen).toHaveLength(1);
        // The counter has no witness, so its call leaves the private state as it was.
        expect(built.nextPrivateState).toEqual({ note: 'before' });
        expect(await states.get('ps')).toEqual({ note: 'before' });
    }, 60_000);

    it('a state decoded for the readers works in the compiled contract\'s ledger function', async () => {
        const { contractStateOf } = await import('../../srv/midnight/public-data-provider.js');
        const counter = await import('@odatano/contract-counter');
        const read = await apiProvider().queryContractState(contractAddress);
        const state = await contractStateOf(read);
        expect(counter.ledger(state.data).round).toBe(0n);
    });

    it('reads the bytes of a contract from before the fork under ledger 8', async () => {
        const ledger8 = await import('@midnightntwrk/ledger-v8');
        const deploy8 = new ledger8.ContractDeploy(new ledger8.ContractState());
        const intent8 = ledger8.Intent.new(new Date(Date.now() + 600_000)).addDeploy(deploy8);
        const client = {
            contractStateAt: async () => ({ height: 5, state: b64(new ledger8.ContractState().serialize()), ledgerParameters: b64(ledger8.LedgerParameters.initialParameters().serialize()) }),
            contractDeploy: async () => ({ txHash: '0xdeploy', blockHeight: 5, blockHash: 'b5', protocolVersion: 1_000_300, status: 'SUCCESS' }),
            ledgerTransaction: async () => b64(ledger8.Transaction.fromParts(NETWORK, undefined, undefined, intent8).mockProve().serialize()),
            transactionByTxId: async () => null
        };
        const provider = apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: 2_000_000 });
        const deploy = await provider.watchForDeployTxData(deploy8.address);
        expect(deploy.era).toBe('v8');
        expect(deploy.tx.era).toBe('v8');
        expect(deploy.identifiers.length).toBeGreaterThan(0);
        expect(deploy.identifiers).toContain(deploy.txId);
        const state = await provider.queryDeployContractState(contractAddress);
        expect(state.contractState.era).toBe('v8');
        expect(state.ledgerParameters.era).toBe('v8');
        expect(state.protocolVersion).toBe(1_000_300);
    });

    it('a state of another kind is refused, not passed on', async () => {
        const client = { contractStateAt: async () => ({ height: 5, state: b64(new TextEncoder().encode('not a state')) }), blockAt: async () => null, contractDeploy: async () => null, transactionByTxId: async () => null };
        const provider = apiPublicDataProvider({ client, mjTypes, mjUtils, mjProtocol, protocolVersion: 2_000_000 });
        await expect(provider.queryContractState(contractAddress)).rejects.toThrow();
    });
});
