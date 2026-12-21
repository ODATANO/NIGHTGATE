/** The holder registry reads: the claim key rule, the entry from the artifact's pure circuit, and a membership read against a fake
 *  public data provider that holds real ledger state of the contract. */
const providerState = vi.hoisted(() => ({ state: null as StateRead, queried: [] as string[] }));
vi.mock('../../srv/midnight/public-data-provider', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../srv/midnight/public-data-provider')>()),
    buildPublicDataProvider: vi.fn(async () => ({
        queryContractState: async (addr: string) => { providerState.queried.push(addr); return providerState.state; }
    }))
}));

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { OFFLINE_PROVIDERS_CONFIG as CONFIG, stateReads, type StateRead } from '../fixtures/contract-state-reads';
import { resolveContractPackage } from '@odatano/contract-kit/node';
import { holderClaimKey, holderEntry, readHolderRegistration } from '../../srv/submission/holder-registry';
import { holderClaimKey as shippedClaimKey } from '../../src/txbuilder/holder.mjs';
import { HEX64_RE } from '../../srv/utils/hex-patterns';

const ARTIFACT = resolveContractPackage('@odatano/contract-holder-registry', path.resolve(__dirname, '../..')).artifactPath;
const T = 'ab'.repeat(32);
const SECRET = '11'.repeat(32);
let rt: typeof import('@midnight-ntwrk/compact-runtime');
let reads: Awaited<ReturnType<typeof stateReads>>;
beforeAll(async () => {
    rt = await import('@midnight-ntwrk/compact-runtime');
    reads = await stateReads();
});

describe('holderClaimKey', () => {
    it('is the shipped rule: deterministic, 64 hex, different per secret', () => {
        const k = holderClaimKey(SECRET);
        expect(k).toMatch(HEX64_RE);
        expect(k).toBe(shippedClaimKey(SECRET));
        expect(holderClaimKey('22'.repeat(32))).not.toBe(k);
        expect(() => holderClaimKey('zz')).toThrow();
    });
});

describe('readHolderRegistration', () => {
    let artifact: typeof import('@odatano/contract-holder-registry');
    beforeAll(async () => { artifact = await import(pathToFileURL(ARTIFACT).href); });
    beforeEach(() => { providerState.state = null; providerState.queried.length = 0; });

    it('computes the entry with the artifact and finds it in the contract state once the holder registered', async () => {
        const claimKey = holderClaimKey(SECRET);
        const entry = holderEntry(artifact, T, claimKey);
        expect(entry).toMatch(HEX64_RE);
        // Real ledger state, before and after registerHolder ran on the runtime.
        const contract = new artifact.Contract({});
        const ctor = rt.createConstructorContext<object>({}, '00'.repeat(32));
        const initial = await contract.initialState(ctor);
        const template = initial.currentContractState;
        const serve = () => { providerState.state = reads.ledger9(template.serialize()); };
        const read = () => readHolderRegistration({ contractAddress: 'cc'.repeat(32), tokenType: T, claimKey, artifactPath: ARTIFACT, contractProvidersConfig: CONFIG });

        serve();
        expect(await read()).toEqual({ registered: false, entry });

        const ctx = rt.createCircuitContext({
            circuitId: 'registerHolder', contractAddress: rt.dummyContractAddress(), coinPublicKeyOrZswapState: ctor.initialZswapLocalState.coinPublicKey,
            contractState: initial.currentContractState.data, privateState: initial.currentPrivateState
        });
        const coin = { nonce: new Uint8Array(32).fill(7), color: Buffer.from(T, 'hex'), value: 5n };
        const after = (await contract.impureCircuits.registerHolder(ctx, coin, Buffer.from(claimKey, 'hex'))).context;
        template.data = after.callContext.currentQueryContext.state;
        serve();
        expect(await read()).toEqual({ registered: true, entry });
        expect(providerState.queried).toEqual(['cc'.repeat(32), 'cc'.repeat(32)]);
    });

    it('answers null for an address that holds another contract', async () => {
        const counterPath = resolveContractPackage('@odatano/contract-counter', path.resolve(__dirname, '../..')).artifactPath;
        const counter: typeof import('@odatano/contract-counter') = await import(pathToFileURL(counterPath).href);
        const initial = await new counter.Contract({}).initialState(rt.createConstructorContext<object>({}, '00'.repeat(32)));
        providerState.state = reads.ledger9(initial.currentContractState.serialize());
        expect(await readHolderRegistration({ contractAddress: 'dd'.repeat(32), tokenType: T, claimKey: holderClaimKey(SECRET), artifactPath: ARTIFACT, contractProvidersConfig: CONFIG })).toBeNull();
    });

    it('refuses a state written by ledger 8', async () => {
        providerState.state = reads.ledger8();
        await expect(readHolderRegistration({ contractAddress: 'cc'.repeat(32), tokenType: T, claimKey: holderClaimKey(SECRET), artifactPath: ARTIFACT, contractProvidersConfig: CONFIG }))
            .rejects.toThrow(/written by ledger v8/);
    });

    it('answers null for a contract without state', async () => {
        providerState.state = null;
        expect(await readHolderRegistration({ contractAddress: 'cc'.repeat(32), tokenType: T, claimKey: holderClaimKey(SECRET), artifactPath: ARTIFACT, contractProvidersConfig: CONFIG })).toBeNull();
    });
});
