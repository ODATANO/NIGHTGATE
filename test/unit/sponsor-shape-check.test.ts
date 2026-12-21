/** The sponsor checks of the wallet worker: transaction shape, swap halves, contract mints, circuit rules and the cost limit.
 *  `checkSponsorableShape` refuses everything it does not know, so one allowed call cannot carry a deploy, a token transfer
 *  or own dust actions past the allow-list. */

import { describe, it, expect, beforeAll, vi } from 'vitest';
import type { ContractCircuitRules } from '../../srv/submission/sponsor-policy';

// The worker module refuses to load outside a worker thread.
vi.mock('node:worker_threads', async () => {
    const { workerThreadsWithFakeParentPort } = await vi.importActual<typeof import('../fixtures/fake-parent-port')>('../fixtures/fake-parent-port');
    return workerThreadsWithFakeParentPort(await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads'));
});

type WorkerModule = typeof import('../../srv/midnight/wallet-worker');
/** A transaction as the sponsor checks read it. The stand-ins here carry only the fields the checks touch. */
type CheckedTx = Parameters<WorkerModule['checkSponsorableShape']>[0];
let workerExports: WorkerModule;
beforeAll(async () => {
    workerExports = await import('../../srv/midnight/wallet-worker.js');
});

const CALL = (address = 'aa'.repeat(32), entryPoint = 'attest') => ({ address, entryPoint });
const DEPLOY = () => { class ContractDeploy { address = 'bb'.repeat(32); } return new ContractDeploy(); };
const EMPTY_OFFER = { inputs: [], outputs: [] };

function tx(intents: Array<Record<string, unknown>>, top: Record<string, unknown> = {}): CheckedTx {
    return { intents: new Map(intents.map((i, n) => [n, i])), ...top } as unknown as CheckedTx;
}

function check(t: CheckedTx, bytes = 5000, contracts?: string[], circuits?: string[]) {
    return workerExports.checkSponsorableShape(t, bytes, contracts, circuits);
}

describe('swapHalfNullifiers', () => {
    it('reads the input nullifiers of the guaranteed offer, normalized and de-duplicated', () => {
        const n1 = 'ab'.repeat(32);
        const half = { guaranteedOffer: { inputs: [{ nullifier: '0x' + n1.toUpperCase() }, { nullifier: n1 }, { nullifier: 'short' }, {}], outputs: [] } } as unknown as CheckedTx;
        expect(workerExports.swapHalfNullifiers(half)).toEqual([n1]);
        expect(workerExports.swapHalfNullifiers({} as CheckedTx)).toEqual([]);
    });
});

describe('checkSponsorableShape', () => {
    it('accepts the canonical shape: allow-listed calls, nothing else', () => {
        const calls = check(
            tx([{ actions: [CALL()], guaranteedUnshieldedOffer: null, dustActions: null }]),
            5000, ['aa'.repeat(32)], ['attest']
        );
        expect(calls).toEqual([{ address: 'aa'.repeat(32), entryPoint: 'attest' }]);
    });

    it('still enforces the contract and circuit allow-lists', () => {
        expect(() => check(tx([{ actions: [CALL('cc'.repeat(32))] }]), 5000, ['aa'.repeat(32)]))
            .toThrow(/not in the allow-list/);
        expect(() => check(tx([{ actions: [CALL(undefined, 'sendAllMyMoney')] }]), 5000, undefined, ['attest']))
            .toThrow(/not sponsorable/);
    });

    it('rejects a NON-CALL action even when an allowed call rides in front', () => {
        expect(() => check(
            tx([{ actions: [CALL(), DEPLOY()] }]),
            5000, ['aa'.repeat(32)], ['attest']
        )).toThrow(/non-call action \(ContractDeploy\)/);
    });

    // A deploy passes only with allowDeploy and under its own byte ceiling; a maintenance update never passes.
    it('accepts a ContractDeploy only with allowDeploy, reports it under the deploy marker', () => {
        expect(() => check(tx([{ actions: [DEPLOY()] }]), 5000, ['aa'.repeat(32)], ['attest']))
            .toThrow(/non-call action \(ContractDeploy\); a token needs allowDeploy on its grant/);
        const calls = workerExports.checkSponsorableShape(tx([{ actions: [DEPLOY()] }]), 5000, ['aa'.repeat(32)], ['attest'], { allowDeploy: true });
        // The new address is not on the allow-list; the deploy still passes.
        expect(calls).toEqual([{ address: 'bb'.repeat(32), entryPoint: workerExports.DEPLOY_ENTRY_POINT }]);
        expect(workerExports.DEPLOY_ENTRY_POINT).toBe('<deploy>');
    });

    // The grant's deploy budget is reserved per deploy, so a transaction carries one.
    it('takes one ContractDeploy action per transaction', () => {
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [DEPLOY(), DEPLOY()] }]), 5000, undefined, undefined, { allowDeploy: true }))
            .toThrow(/carries 2\+ contract deploys; at most 1 per sponsored transaction/);
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [DEPLOY()] }, { actions: [DEPLOY()] }]), 5000, undefined, undefined, { allowDeploy: true }))
            .toThrow(/at most 1 per sponsored transaction/);
    });

    const MAINT = (address = 'bb'.repeat(32)) => { class MaintenanceUpdate { updates = []; constructor(public address: string) { } } return new MaintenanceUpdate(address); };

    it('sponsors a maintenance update only with allowMaintenance, allowDeploy or not', () => {
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [MAINT()] }]), 5000, undefined, undefined, { allowDeploy: true }))
            .toThrow(/maintenance update; a token needs allowMaintenance on its grant/);
        const calls = workerExports.checkSponsorableShape(tx([{ actions: [MAINT()] }]), 5000, ['aa'.repeat(32)], ['attest'], { allowMaintenance: true, maintainableContracts: ['bb'.repeat(32)] });
        expect(calls).toEqual([{ address: 'bb'.repeat(32), entryPoint: workerExports.MAINTENANCE_ENTRY_POINT }]);
    });

    it('a token updates only a contract deployed under its grant; a caller without a token any', () => {
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [MAINT('cc'.repeat(32))] }]), 5000, undefined, undefined, { allowMaintenance: true, maintainableContracts: ['bb'.repeat(32)] }))
            .toThrow(/which was not deployed under this grant/);
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [MAINT()] }]), 5000, undefined, undefined, { allowMaintenance: true, maintainableContracts: [] }))
            .toThrow(/not deployed under this grant/);
        expect(workerExports.checkSponsorableShape(tx([{ actions: [MAINT('cc'.repeat(32))] }]), 5000, undefined, undefined, { allowMaintenance: true })).toHaveLength(1);
    });

    it('one maintenance update per transaction, under its own byte ceiling', () => {
        const opts = { allowMaintenance: true };
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [MAINT(), MAINT()] }]), 5000, undefined, undefined, opts))
            .toThrow(/more than one maintenance update/);
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [MAINT()] }]), 50_000, undefined, undefined, opts))
            .toThrow(/over the 40960B budget \(NIGHTGATE_SPONSOR_MAX_MAINTENANCE_BYTES\)/);
        vi.stubEnv('NIGHTGATE_SPONSOR_MAX_MAINTENANCE_BYTES', '60000');
        expect(workerExports.checkSponsorableShape(tx([{ actions: [MAINT()] }]), 50_000, undefined, undefined, opts)).toHaveLength(1);
    });

    it('a real signed update of ledger-v9, in the transaction the builder makes, is read as one maintenance update', async () => {
        const ledger = await import('@midnightntwrk/ledger-v9');
        const key = ledger.sampleSigningKey();
        const address = ledger.sampleContractAddress();
        const authority = new ledger.ContractMaintenanceAuthority([ledger.signatureVerifyingKey(key)], 1, 1n);
        let update = new ledger.MaintenanceUpdate(address, [new ledger.ReplaceAuthority(authority)], 0n);
        update = update.addSignature(0n, ledger.signData(key, update.dataToSign));
        const intent = ledger.Intent.new(new Date(Date.now() + 600_000)).addMaintenanceUpdate(update);
        const tx = ledger.Transaction.fromParts('preview', undefined, undefined, intent).mockProve();
        const bytes = tx.serialize().length;
        expect(() => workerExports.checkSponsorableShape(tx, bytes, undefined, undefined, {})).toThrow(/needs allowMaintenance/);
        expect(workerExports.checkSponsorableShape(tx, bytes, undefined, undefined, { allowMaintenance: true, maintainableContracts: [String(address)] }))
            .toEqual([{ address: String(address), entryPoint: workerExports.MAINTENANCE_ENTRY_POINT }]);
    });

    it('an update found by its shape alone is treated the same', () => {
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [{ address: 'bb'.repeat(32), updates: [] }] }]), 5000, undefined, undefined, {}))
            .toThrow(/needs allowMaintenance/);
    });

    it('a deploy has its own byte ceiling (NIGHTGATE_SPONSOR_MAX_DEPLOY_BYTES, default 40960)', () => {
        expect(() => workerExports.checkSponsorableShape(tx([{ actions: [DEPLOY()] }]), 50_000, undefined, undefined, { allowDeploy: true }))
            .toThrow(/over the 40960B deploy budget/);
        vi.stubEnv('NIGHTGATE_SPONSOR_MAX_DEPLOY_BYTES', '60000');
        expect(workerExports.checkSponsorableShape(tx([{ actions: [DEPLOY()] }]), 50_000, undefined, undefined, { allowDeploy: true })).toHaveLength(1);
    });

    it('rejects unshielded transfers and caller dust riding alongside', () => {
        expect(() => check(tx([{ actions: [CALL()], guaranteedUnshieldedOffer: { inputs: [{}], outputs: [] } }])))
            .toThrow(/guaranteedUnshieldedOffer/);
        expect(() => check(tx([{ actions: [CALL()], fallibleUnshieldedOffer: { inputs: [], outputs: [{}] } }])))
            .toThrow(/fallibleUnshieldedOffer/);
        expect(() => check(tx([{ actions: [CALL()], dustActions: { spends: [{}], registrations: [] } }])))
            .toThrow(/dustActions/);
    });

    it('rejects zswap offers at the transaction level (plain and per-segment)', () => {
        expect(() => check(tx([{ actions: [CALL()] }], { guaranteedOffer: { inputs: [{}], outputs: [] } })))
            .toThrow(/guaranteedOffer/);
        expect(() => check(tx([{ actions: [CALL()] }], { fallibleOffer: new Map([[0, { inputs: [], outputs: [{}] }]]) })))
            .toThrow(/fallibleOffer/);
    });

    // allowedTokenTypes: a contract's own token may ride in the offer
    const T = 'ab'.repeat(32);
    const NIGHT = 'ff'.repeat(32);
    const offer = (deltas: Array<[string, bigint]>, extra: Record<string, unknown> = {}) =>
        ({ inputs: [], outputs: [{}], transients: [], deltas: new Map(deltas), ...extra });
    const withTokens = (t: CheckedTx, opts: Record<string, unknown> = {}) =>
        workerExports.checkSponsorableShape(t, 5000, ['aa'.repeat(32)], ['mint'], { allowedTokenTypes: [T], nightTokenType: NIGHT, ...opts });

    it('accepts an offer whose net change is on an allow-listed token type (a mint to the caller)', () => {
        const calls = withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { guaranteedOffer: offer([[T, -420n]]) }));
        expect(calls).toEqual([{ address: 'aa'.repeat(32), entryPoint: 'mint' }]);
        // per-segment map form, 0x-prefixed and upper-case types normalize
        expect(withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { fallibleOffer: new Map([[1, offer([['0x' + T.toUpperCase(), -1n]])]]) }))).toHaveLength(1);
    });

    it('without allowedTokenTypes every non-empty offer still refuses', () => {
        expect(() => check(tx([{ actions: [CALL()] }], { guaranteedOffer: offer([[T, -1n]]) })))
            .toThrow(/guaranteedOffer \(shielded value transfer\)/);
        expect(() => withTokens(tx([{ actions: [CALL()] }], { guaranteedOffer: offer([[T, -1n]]) }), { allowedTokenTypes: [] }))
            .toThrow(/shielded value transfer/);
    });

    it('refuses an offer on a type outside the list, on NIGHT, and one that nets to zero', () => {
        expect(() => withTokens(tx([{ actions: [CALL()] }], { guaranteedOffer: offer([['cd'.repeat(32), -1n]]) })))
            .toThrow(/moves token type cdcdcdcdcdcdcdcd…, not in allowedTokenTypes/);
        expect(() => withTokens(tx([{ actions: [CALL()] }], { guaranteedOffer: offer([[T, -1n], ['cd'.repeat(32), 5n]]) })))
            .toThrow(/not in allowedTokenTypes/);
        expect(() => withTokens(tx([{ actions: [CALL()] }], { guaranteedOffer: offer([[NIGHT, -1n]]) }), { allowedTokenTypes: [T, NIGHT] }))
            .toThrow(/moves NIGHT/);
        expect(() => withTokens(tx([{ actions: [CALL()] }], { guaranteedOffer: offer([]) })))
            .toThrow(/nets to zero and carries no contract-owned coin/);
        expect(() => withTokens(tx([{ actions: [CALL()] }], { guaranteedOffer: { inputs: [{}], outputs: [] } })))
            .toThrow(/exposes no deltas/);
    });

    it('accepts a zero-net offer when a sponsorable contract owns a coin in it (a burn: receive + send to the burn address)', () => {
        // Shape of a burn: 1 user input, 2 commitment outputs (change + burn
        // address), 1 transient owned by the contract, deltas empty.
        const burn = offer([], { inputs: [{}], outputs: [{}, {}], transients: [{ contractAddress: 'aa'.repeat(32) }] });
        expect(withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { guaranteedOffer: burn }))).toHaveLength(1);
        // the contract-owned coin must still be sponsorable
        const foreignBurn = offer([], { inputs: [{}], outputs: [{}], transients: [{ contractAddress: 'ee'.repeat(32) }] });
        expect(() => withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { guaranteedOffer: foreignBurn })))
            .toThrow(/coin owned by contract eeeeeeeeeeeeeeee…/);
        // a zero-net offer with only user coins is still a transfer riding along
        expect(() => withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { guaranteedOffer: offer([], { inputs: [{}], outputs: [{}] }) })))
            .toThrow(/nets to zero and carries no contract-owned coin/);
    });

    it('contract-owned coins in the offer must belong to a sponsorable contract', () => {
        const burn = offer([[T, 100n]], { inputs: [{}], outputs: [{ contractAddress: 'aa'.repeat(32) }, {}] });
        expect(withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { guaranteedOffer: burn }))).toHaveLength(1);
        const foreign = offer([[T, 100n]], { inputs: [{ contractAddress: 'ee'.repeat(32) }], outputs: [] });
        expect(() => withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { guaranteedOffer: foreign })))
            .toThrow(/coin owned by contract eeeeeeeeeeeeeeee…/);
        // a grant-deployed contract counts, and an unrestricted contract floor accepts any owner
        expect(withTokens(tx([{ actions: [CALL(undefined, 'mint')] }], { guaranteedOffer: foreign }), { ownContracts: ['ee'.repeat(32)] })).toHaveLength(1);
        expect(workerExports.checkSponsorableShape(tx([{ actions: [CALL()] }], { guaranteedOffer: foreign }), 5000, undefined, undefined, { allowedTokenTypes: [T] })).toHaveLength(1);
    });

    it('an offer never stands in for the contract call', () => {
        expect(() => withTokens(tx([{ actions: [] }], { guaranteedOffer: offer([[T, -1n]]) }))).toThrow(/carries no contract call/);
    });

    it('tolerates EMPTY offer containers (the SDK materializes them as empty)', () => {
        const calls = check(tx(
            [{ actions: [CALL()], guaranteedUnshieldedOffer: EMPTY_OFFER, dustActions: { spends: [], registrations: [] } }],
            { guaranteedOffer: EMPTY_OFFER }
        ));
        expect(calls).toHaveLength(1);
    });

    it('fails closed on uninspectable structure', () => {
        expect(() => check({} as CheckedTx)).toThrow(/not inspectable/);
        expect(() => check({ intents: 'nope' } as unknown as CheckedTx)).toThrow(/not inspectable/);
        // an offer whose shape exposes none of the known content keys
        expect(() => check(tx([{ actions: [CALL()], guaranteedUnshieldedOffer: { mystery: true } }])))
            .toThrow(/guaranteedUnshieldedOffer/);
    });

    it('rejects a transaction with no contract call at all', () => {
        expect(() => check(tx([{ actions: [] }]))).toThrow(/no contract call/);
    });

    it('enforces the byte budget (NIGHTGATE_SPONSOR_MAX_TX_BYTES, default 65536)', () => {
        expect(() => check(tx([{ actions: [CALL()] }]), 70_000)).toThrow(/over the 65536B budget/);
        vi.stubEnv('NIGHTGATE_SPONSOR_MAX_TX_BYTES', '4000');
        expect(() => check(tx([{ actions: [CALL()] }]), 5000)).toThrow(/over the 4000B budget/);
    });

    it('a misconfigured budget falls back to the default instead of DISABLING the cap', () => {
        // 'abc' and 'Infinity' must not skip the check: a config typo would
        // turn into an unbounded sponsor.
        for (const bad of ['abc', 'Infinity', 'NaN', '0', '-1', '1.5', '']) {
            vi.stubEnv('NIGHTGATE_SPONSOR_MAX_TX_BYTES', bad);
            expect(() => check(tx([{ actions: [CALL()] }]), 70_000), `value '${bad}'`)
                .toThrow(/over the 65536B budget/);
            // and a small tx still passes under the default
            expect(check(tx([{ actions: [CALL()] }]), 5000), `value '${bad}'`).toHaveLength(1);
        }
    });
});

describe('contract mints: the offer of a token a call of the transaction mints', () => {
    const FACTORY = 'aa'.repeat(32);
    const SEP = 'f4'.repeat(32);
    // Stand-in for the ledger's derivation: deterministic in both inputs.
    const derive = (domainSeparator: string, contract: string) => `${domainSeparator.slice(0, 32)}${contract.slice(0, 32)}`;
    const MINTED = derive(SEP, FACTORY);
    const NIGHT = '00'.repeat(32);
    const mintCall = (mints: Array<[string, bigint]>, over: Record<string, unknown> = {}) => ({
        address: FACTORY, entryPoint: 'mint',
        guaranteedTranscript: { effects: { shieldedMints: new Map(mints) } },
        fallibleTranscript: undefined,
        ...over
    });
    const offer = (deltas: Array<[string, bigint]>) => ({ inputs: [], outputs: [{}], transients: [], deltas: new Map(deltas) });
    const check = (t: CheckedTx, opts: Record<string, unknown> = {}, contracts: string[] | undefined = [FACTORY]) =>
        workerExports.checkSponsorableShape(t, 5000, contracts, ['mint'], { nightTokenType: NIGHT, allowContractMints: true, deriveTokenType: derive, ...opts });

    it('sponsors the mint without the type in any list', () => {
        const t = tx([{ actions: [mintCall([[SEP, 1000n]])] }], { guaranteedOffer: offer([[MINTED, -1000n]]) });
        expect(check(t)).toEqual([{ address: FACTORY, entryPoint: 'mint' }]);
        // less than declared (part of the mint stays with the contract) passes too
        expect(check(tx([{ actions: [mintCall([[SEP, 1000n]])] }], { guaranteedOffer: offer([[MINTED, -400n]]) }))).toHaveLength(1);
    });

    it('stays closed without the platform switch or without a derivation', () => {
        const t = () => tx([{ actions: [mintCall([[SEP, 1000n]])] }], { guaranteedOffer: offer([[MINTED, -1000n]]) });
        expect(() => check(t(), { allowContractMints: false })).toThrow(/shielded value transfer/);
        expect(() => check(t(), { deriveTokenType: undefined })).toThrow(/shielded value transfer/);
        expect(() => check(t(), { allowContractMints: false, allowedTokenTypes: ['cd'.repeat(32)] })).toThrow(/not in allowedTokenTypes/);
    });

    it('refuses more than the calls mint, and a payment in the minted type', () => {
        expect(() => check(tx([{ actions: [mintCall([[SEP, 1000n]])] }], { guaranteedOffer: offer([[MINTED, -1001n]]) })))
            .toThrow(/creates 1001 of token type f4f4f4f4f4f4f4f4…, the transaction's calls mint 1000/);
        expect(() => check(tx([{ actions: [mintCall([[SEP, 1000n]])] }], { guaranteedOffer: offer([[MINTED, 5n]]) })))
            .toThrow(/pays in token type f4f4f4f4f4f4f4f4…, not in allowedTokenTypes/);
    });

    it('a type nobody mints in the transaction is refused as before', () => {
        const other = 'cd'.repeat(32);
        expect(() => check(tx([{ actions: [mintCall([[SEP, 1000n]])] }], { guaranteedOffer: offer([[MINTED, -1000n], [other, -1n]]) })))
            .toThrow(/moves token type cdcdcdcdcdcdcdcd…, not in allowedTokenTypes/);
    });

    it('counts only mints of sponsorable contracts; a contract deployed under the grant is one', () => {
        const foreign = 'ee'.repeat(32);
        const foreignMint = () => tx(
            [{ actions: [CALL(FACTORY, 'mint'), mintCall([[SEP, 1000n]], { address: foreign })] }],
            { guaranteedOffer: offer([[derive(SEP, foreign), -1000n]]) });
        expect(() => check(foreignMint())).toThrow(/shielded value transfer/);
        // The effective contract list carries the grant's deployed addresses.
        expect(check(foreignMint(), { ownContracts: [foreign] }, [FACTORY, foreign])).toHaveLength(2);
        expect(workerExports.declaredMints(foreignMint(), (a: string) => a === foreign, derive)).toEqual(new Map([[derive(SEP, foreign), 1000n]]));
    });

    it('sums the mints of several calls and both transcripts, and spends them once across the offers', () => {
        const calls = [
            mintCall([[SEP, 600n]]),
            mintCall([], { guaranteedTranscript: undefined, fallibleTranscript: { effects: { shieldedMints: new Map([[SEP, 400n]]) } } })
        ];
        const split = (second: bigint) => tx([{ actions: calls }], {
            guaranteedOffer: offer([[MINTED, -600n]]),
            fallibleOffer: new Map([[1, offer([[MINTED, second]])]])
        });
        expect(check(split(-400n))).toHaveLength(2);
        expect(() => check(split(-401n))).toThrow(/creates 401 of token type .* mint 400/);
    });

    it('a listed type is not charged to the mints, and NIGHT is never sponsored', () => {
        const t = tx([{ actions: [mintCall([[SEP, 10n]])] }], { guaranteedOffer: offer([[MINTED, -5000n]]) });
        expect(check(t, { allowedTokenTypes: [MINTED] })).toHaveLength(1);
        const night = tx([{ actions: [mintCall([[SEP, 10n]])] }], { guaranteedOffer: offer([[NIGHT, -10n]]) });
        expect(() => check(night, { deriveTokenType: () => NIGHT })).toThrow(/moves NIGHT/);
    });

    it('ignores a declared mint that is not a positive amount or derives no raw type', () => {
        const zero = tx([{ actions: [mintCall([[SEP, 0n]])] }], { guaranteedOffer: offer([[MINTED, -1n]]) });
        expect(() => check(zero)).toThrow(/shielded value transfer/);
        const odd = tx([{ actions: [mintCall([[SEP, 10n]])] }], { guaranteedOffer: offer([[MINTED, -1n]]) });
        expect(() => check(odd, { deriveTokenType: () => 'not-a-type' })).toThrow(/shielded value transfer/);
    });

    it('tokenTypeDeriver hands the ledger the domain separator as bytes', () => {
        const rawTokenType = vi.fn(() => MINTED);
        expect(workerExports.tokenTypeDeriver({ rawTokenType })('0a0b', FACTORY)).toBe(MINTED);
        expect(rawTokenType).toHaveBeenCalledWith(new Uint8Array([0x0a, 0x0b]), FACTORY);
    });
});

describe('the two halves of a shielded swap: their terms, the merge and the balance', () => {
    const A = 'a1'.repeat(32);
    const B = 'b2'.repeat(32);
    const NIGHT = '00'.repeat(32);
    const half = (deltas: Array<[string, bigint]>, over: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
        intents: new Map(),
        fallibleOffer: undefined,
        guaranteedOffer: { inputs: [{}], outputs: [{}, {}], transients: [], deltas: new Map(deltas), ...over },
        ...top
    }) as unknown as CheckedTx;
    const maker = (over?: Record<string, unknown>, top?: Record<string, unknown>) => half([[A, 10n], [B, -3n]], over, top);
    const taker = (over?: Record<string, unknown>, top?: Record<string, unknown>) => half([[B, 3n], [A, -10n]], over, top);
    const check = (m: CheckedTx, t: CheckedTx, opts: Record<string, unknown> = {}) =>
        workerExports.checkSwapHalves(m, t, { allowedTokenTypes: [A, B], nightTokenType: NIGHT, maxInputs: 4, ...opts });

    it('returns the terms from the maker\'s side', () => {
        expect(check(maker(), taker())).toEqual({
            gives: { tokenType: A, amount: '10' },
            wants: { tokenType: B, amount: '3' }
        });
        // 0x-prefixed and upper-case types normalize
        expect(check(half([['0x' + A.toUpperCase(), 10n], [B, -3n]]), taker()).gives.tokenType).toBe(A);
    });

    it('refuses without listed token types, a type outside the list, and NIGHT', () => {
        expect(() => check(maker(), taker(), { allowedTokenTypes: [] })).toThrow(/none is listed/);
        expect(() => check(maker(), taker(), { allowedTokenTypes: [A] })).toThrow(/maker half moves token type b2b2b2b2b2b2b2b2…, not in allowedTokenTypes/);
        expect(() => check(half([[A, 10n], [NIGHT, -3n]]), half([[NIGHT, 3n], [A, -10n]]), { allowedTokenTypes: [A, NIGHT] }))
            .toThrow(/maker half moves NIGHT/);
    });

    it('refuses a gift cut in two, one half alone, and a half on one type', () => {
        expect(() => check(half([[A, 10n]]), half([[A, -10n]]))).toThrow(/maker half gives 1 token type\(s\) and wants 0/);
        expect(() => check(maker(), half([]))).toThrow(/taker half gives 0 token type\(s\) and wants 0/);
        expect(() => check(half([[A, 10n], [B, -3n], ['c3'.repeat(32), -1n]]), taker())).toThrow(/wants 2/);
    });

    it('refuses halves that do not mirror each other', () => {
        expect(() => check(maker(), half([[B, 3n], [A, -9n]]))).toThrow(/do not mirror each other/);
        expect(() => check(maker(), maker())).toThrow(/do not mirror each other/);
    });

    it('refuses anything but an offer: an intent, a fallible offer, a transient, a contract-owned coin', () => {
        expect(() => check(maker({}, { intents: new Map([[1, { actions: [CALL()] }]]) }), taker())).toThrow(/maker half carries an intent/);
        expect(() => check(maker(), taker({}, { fallibleOffer: new Map([[1, {}]]) }))).toThrow(/taker half carries a fallible offer/);
        expect(() => check(maker({ transients: [{}] }), taker())).toThrow(/carries a transient coin/);
        expect(() => check(maker({ outputs: [{ contractAddress: 'aa'.repeat(32) }] }), taker())).toThrow(/carries a contract-owned coin/);
        expect(() => check({ intents: new Map() } as unknown as CheckedTx, taker())).toThrow(/maker half carries no readable guaranteed offer/);
        expect(() => check(maker({ deltas: undefined }), taker())).toThrow(/exposes no deltas/);
    });

    it('bounds the coins of a half: inputs by the configured cap, outputs by two', () => {
        expect(() => check(maker({ inputs: [{}, {}, {}, {}, {}] }), taker())).toThrow(/carries 5 inputs; 1 to 4 are sponsored/);
        expect(check(maker({ inputs: [{}, {}, {}, {}, {}] }), taker(), { maxInputs: 5 })).toBeTruthy();
        expect(() => check(maker({ inputs: [] }), taker())).toThrow(/maker half spends no coin/);
        expect(() => check(maker({ outputs: [{}, {}, {}] }), taker())).toThrow(/carries 3 outputs/);
        expect(check(maker({ outputs: [{}] }), taker())).toBeTruthy();
    });

    it('mergeSwapHalves: two unbound halves stay unbound, a bound half binds the other', () => {
        const tx = (name: string, boundForm = false): any => ({
            name, boundForm,
            bind() { return tx(name, true); },
            merge(other: any) {
                if (other.boundForm !== this.boundForm) throw new Error('Both transactions need to be of the same type.');
                return { merged: [this.name, other.name], boundForm: this.boundForm };
            }
        });
        expect(workerExports.mergeSwapHalves({ tx: tx('m'), bound: false }, { tx: tx('t'), bound: false }))
            .toEqual({ tx: { merged: ['m', 't'], boundForm: false }, bound: false });
        expect(workerExports.mergeSwapHalves({ tx: tx('m', true), bound: true }, { tx: tx('t', true), bound: true }))
            .toEqual({ tx: { merged: ['m', 't'], boundForm: true }, bound: true });
        expect(workerExports.mergeSwapHalves({ tx: tx('m', true), bound: true }, { tx: tx('t'), bound: false }))
            .toEqual({ tx: { merged: ['m', 't'], boundForm: true }, bound: true });
        expect(workerExports.mergeSwapHalves({ tx: tx('m'), bound: false }, { tx: tx('t', true), bound: true }))
            .toEqual({ tx: { merged: ['m', 't'], boundForm: true }, bound: true });
    });

    it('mergeSwapHalves: halves that share a coin are refused, not thrown through', () => {
        const half = { tx: { merge() { throw new Error('attempted to merge non-disjoint coin sets'); } }, bound: false } as unknown as Parameters<WorkerModule['mergeSwapHalves']>[0];
        expect(() => workerExports.mergeSwapHalves(half, half)).toThrow(/refusing to sponsor: the halves do not merge: .*non-disjoint/);
    });

    it('assertSwapBalanced: the merge carries no intent, no delta and no imbalance, within the byte budget', () => {
        const merged = (over: Record<string, unknown> = {}) => ({
            intents: new Map(), guaranteedOffer: { deltas: new Map() },
            imbalances: () => new Map([[{ tag: 'shielded', raw: A }, 0n]]), ...over
        }) as unknown as CheckedTx;
        expect(() => workerExports.assertSwapBalanced(merged(), 30000)).not.toThrow();
        expect(() => workerExports.assertSwapBalanced(merged(), 70000)).toThrow(/merged swap is 70000B, over the 65536B budget/);
        expect(() => workerExports.assertSwapBalanced(merged({ intents: new Map([[1, {}]]) }), 30000)).toThrow(/carries an intent/);
        expect(() => workerExports.assertSwapBalanced(merged({ guaranteedOffer: { deltas: new Map([[A, 1n]]) } }), 30000)).toThrow(/does not net to zero/);
        expect(() => workerExports.assertSwapBalanced(merged({ imbalances: () => new Map([[{ raw: A }, 1n]]) }), 30000)).toThrow(/does not balance/);
        expect(() => workerExports.assertSwapBalanced(merged({ imbalances: () => { throw new Error('x'); } }), 30000)).toThrow(/merged swap has a balance of segment 0 that is not readable \(x\)/);
    });
});

describe('ownContracts: circuits of a grant-deployed contract are sponsorable under a circuit floor', () => {
    const OWN = 'cc'.repeat(32);
    it('a call on an own contract passes the circuit list; the same circuit on another allowed contract still refuses', () => {
        const t = tx([{ actions: [CALL(OWN, 'increment')], guaranteedUnshieldedOffer: null, dustActions: null }]);
        expect(workerExports.checkSponsorableShape(t, 5000, ['aa'.repeat(32), OWN], ['attest'], { ownContracts: [OWN] }))
            .toEqual([{ address: OWN, entryPoint: 'increment' }]);
        const other = tx([{ actions: [CALL('aa'.repeat(32), 'increment')], guaranteedUnshieldedOffer: null, dustActions: null }]);
        expect(() => workerExports.checkSponsorableShape(other, 5000, ['aa'.repeat(32), OWN], ['attest'], { ownContracts: [OWN] }))
            .toThrow(/circuit 'increment' is not sponsorable/);
    });
    it('the exemption never widens the contract list or the byte ceiling', () => {
        const t = tx([{ actions: [CALL(OWN, 'increment')], guaranteedUnshieldedOffer: null, dustActions: null }]);
        expect(() => workerExports.checkSponsorableShape(t, 5000, ['aa'.repeat(32)], ['attest'], { ownContracts: [OWN] }))
            .toThrow(/not in the allow-list/);
        vi.stubEnv('NIGHTGATE_SPONSOR_MAX_TX_BYTES', '1000');
        expect(() => workerExports.checkSponsorableShape(t, 5000, [], [], { ownContracts: [OWN] })).toThrow(/over the 1000B budget/);
    });
});

describe('contractCircuits: a circuit rule per contract replaces the global list', () => {
    const X = 'dd'.repeat(32);
    const Y = 'aa'.repeat(32);
    const call = (address: string, circuit: string) => tx([{ actions: [CALL(address, circuit)], guaranteedUnshieldedOffer: null, dustActions: null }]);
    it('"*" sponsors a circuit off the global list on that contract only', () => {
        const rules: ContractCircuitRules = { [X]: '*' };
        expect(workerExports.checkSponsorableShape(call(X, 'placeOrder'), 5000, [X, Y], ['attest'], { contractCircuits: rules }))
            .toEqual([{ address: X, entryPoint: 'placeOrder' }]);
        expect(() => workerExports.checkSponsorableShape(call(Y, 'placeOrder'), 5000, [X, Y], ['attest'], { contractCircuits: rules }))
            .toThrow(/circuit 'placeOrder' is not sponsorable on contract aaaaaaaaaaaaaaaa/);
    });
    it('a list is exact: a global circuit outside it is refused on that contract, an empty list refuses every call', () => {
        const onlyA: ContractCircuitRules = { [X]: ['a'] };
        expect(workerExports.checkSponsorableShape(call(X, 'a'), 5000, [X], ['attest'], { contractCircuits: onlyA }))
            .toEqual([{ address: X, entryPoint: 'a' }]);
        expect(() => workerExports.checkSponsorableShape(call(X, 'attest'), 5000, [X], ['attest'], { contractCircuits: onlyA }))
            .toThrow(/not sponsorable/);
        expect(() => workerExports.checkSponsorableShape(call(X, 'attest'), 5000, [X], [], { contractCircuits: { [X]: [] } }))
            .toThrow(/not sponsorable/);
    });
    it('the rule never widens the contract list', () => {
        expect(() => workerExports.checkSponsorableShape(call(X, 'a'), 5000, [Y], [], { contractCircuits: { [X]: '*' } }))
            .toThrow(/not in the allow-list/);
    });
});

describe('refuseOverCost', () => {
    const PARAMS = { ofTipBlock: true } as unknown as Parameters<WorkerModule['refuseOverCost']>[1];
    const DISMISS = 'exceeded the maximum time to dismiss for transaction size; this transaction would take 17.504ms to dismiss, but given its size of 6382 bytes, it may take at most 15.000ms';

    it('asks the ledger for the fee with the time to dismiss enforced', () => {
        const fees = vi.fn(() => 5n);
        workerExports.refuseOverCost(() => ({ fees }), PARAMS);
        expect(fees).toHaveBeenCalledWith(PARAMS, true);
    });

    it('refuses with the ledger\'s own words when the transaction is over the time to dismiss or a block limit', () => {
        expect(() => workerExports.refuseOverCost(() => ({ fees: () => { throw new Error(DISMISS); } }), PARAMS))
            .toThrow(/^refusing to sponsor: the node would refuse this transaction for its cost: exceeded the maximum time to dismiss.*17\.504ms.*6382 bytes.*15\.000ms$/);
        expect(() => workerExports.refuseOverCost(() => ({ fees: () => { throw new Error('exceeded block limit in transaction fee computation'); } }), PARAMS))
            .toThrow(/node would refuse this transaction for its cost: exceeded block limit/);
    });

    it('lets any other failure pass, of the fee or of assembling the transaction', () => {
        expect(() => workerExports.refuseOverCost(() => ({ fees: () => { throw new Error('unreachable'); } }), PARAMS)).not.toThrow();
        expect(() => workerExports.refuseOverCost(() => { throw new TypeError('mockProve is not a function'); }, PARAMS)).not.toThrow();
    });
});
