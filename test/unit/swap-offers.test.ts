/** The offer board over HTTP, booted with the image's transport auth on the in-memory database. Operator and token post maker halves,
 *  takers list them by terms and tag, only the poster retires one, time and a landed nullifier close them. Terms always come from the half. */
import cds from '@sap/cds';
import { basicLogin, useBasicAuth } from '../fixtures/basic-auth';
import { hashAgentToken } from '../../srv/sessions/agent-grants';
import { encodeOfferFile } from '../../srv/utils/offer-file';
import { watchHolds } from '../fixtures/long-poll-holds';
import { AgentGrants, SwapOffers } from '#cds-models/midnight';
useBasicAuth({
    'operator-a': { password: 'a-secret', roles: [] },
    'operator-b': { password: 'b-secret', roles: [] }
});
const cap = cds.test(__dirname + '/../..');
// The booted service runs the compiled module: spy on the one Node loaded, never on a vi.mock.
const workerClient: typeof import('../../srv/midnight/wallet-worker-client') = require('../../srv/midnight/wallet-worker-client');
const offersModule: typeof import('../../srv/submission/swap-offers') = require('../../srv/submission/swap-offers');
const boardActions: typeof import('../../srv/submission/actions/swap-offers') = require('../../srv/submission/actions/swap-offers');
const boardStatusModule: typeof import('../../srv/submission/board-status') = require('../../srv/submission/board-status');

const API = '/odata/v4/midnight';
const TOKEN = 'ngat_' + 'd'.repeat(64);
const SESSION = 'b2b2b2b2-0000-4000-8000-000000000001';
const T_CERT = 'ab'.repeat(32);
const T_CREDIT = 'cd'.repeat(32);
const asA = basicLogin('operator-a', 'a-secret');
const asB = basicLogin('operator-b', 'b-secret');
const asToken = { 'x-agent-token': TOKEN };

/** A distinct "half": the spy reads its terms from the fixture, the server only needs valid base64. */
function halfText(seed: number): string { return Buffer.from(new Uint8Array(400).fill(seed)).toString('base64'); }
function nullifier(seed: number): string { return seed.toString(16).padStart(64, '0'); }

const describeSpy = vi.spyOn(workerClient, 'walletDescribeSwapHalf');
function describeAs(terms: { gives: [string, string]; wants: [string, string]; bound?: boolean; nullifiers?: string[] }) {
    describeSpy.mockImplementationOnce(async () => ({
        gives: { tokenType: terms.gives[0], amount: terms.gives[1] },
        wants: { tokenType: terms.wants[0], amount: terms.wants[1] },
        bound: terms.bound ?? true, inputs: 1, nullifiers: terms.nullifiers ?? [nullifier(1)]
    }));
}

async function post(action: string, body: Record<string, unknown>, headers: Record<string, string>) {
    return cap.axios.post(`${API}/${action}`, body, { headers, validateStatus: () => true });
}
async function list(params: Record<string, string | number | boolean | null>, headers: Record<string, string>) {
    const args = Object.entries({ givesType: null, wantsType: null, tag: null, limit: null, status: null, since: null, mine: null, waitMs: null, ...params })
        .map(([k, v]) => `${k}=${v === null ? 'null' : typeof v === 'number' || typeof v === 'boolean' ? v : `'${v}'`}`).join(',');
    return cap.axios.get(`${API}/listSwapOffers(${args})`, { headers, validateStatus: () => true });
}
async function getOffer(offerId: string, headers: Record<string, string>) {
    return cap.axios.get(`${API}/getSwapOffer(offerId=${offerId})`, { headers, validateStatus: () => true });
}

const inAnHour = (): string => new Date(Date.now() + 3_600_000).toISOString();
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
/** Moves an offer's post, and its expiry when given, into the past. The server refuses a past expiry, so the test writes it into the row. */
async function backdate(offerId: string, at: { postedAt: string; expiresAt?: string }): Promise<void> {
    const db = await cds.connect.to('db');
    await db.run('UPDATE midnight_SwapOffers SET createdAt = ?, modifiedAt = ?, expiresAt = coalesce(?, expiresAt) WHERE ID = ?',
        [at.postedAt, at.postedAt, at.expiresAt ?? null, offerId]);
}

describe('offer board over HTTP', () => {
    beforeAll(async () => {
        const db = await cds.connect.to('db');
        const now = new Date().toISOString();
        await db.run(cds.ql.INSERT.into(AgentGrants).entries({
            ID: cds.utils.uuid(), userId: 'operator-b', sessionId: SESSION, tokenHash: hashAgentToken(TOKEN),
            allowedActions: JSON.stringify(['postSwapOffer', 'retireSwapOffer']), isActive: true, createdAt: now, modifiedAt: now
        }));
    });
    afterEach(() => { describeSpy.mockReset(); });

    it('a posted half is recorded with the terms the worker read, never the caller\'s', async () => {
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '250'], nullifiers: [nullifier(11)] });
        const res = await post('postSwapOffer', { offer: halfText(1), tags: ['cert', 'copper'] }, asA);
        expect(res.status).toBe(200);
        expect(res.data).toMatchObject({ status: 'open', bound: true, givesType: T_CERT, givesAmount: '1', wantsType: T_CREDIT, wantsAmount: '250', expiresAt: null });
        expect(describeSpy).toHaveBeenCalledWith({ halfB64: halfText(1) });

        const listed = await list({ wantsType: T_CREDIT }, asB);
        expect(listed.status).toBe(200);
        const mine = listed.data.value.find((o: any) => o.offerId === res.data.offerId);
        expect(mine).toMatchObject({ givesType: T_CERT, wantsAmount: '250', tags: ['cert', 'copper'] });
        // The list carries the terms only. The half itself is read by id.
        expect(mine).not.toHaveProperty('offer');
        expect((await getOffer(res.data.offerId, asB)).data.offer).toBe(halfText(1));
        expect(mine).not.toHaveProperty('posterUserId');
        expect(mine).not.toHaveProperty('nullifiers');
        const own = (await list({ wantsType: T_CREDIT, mine: true }, asA)).data.value.find((o: any) => o.offerId === res.data.offerId);
        expect(own.tags).toEqual(['cert', 'copper']);
    });

    it('refuses text that is neither an offer file nor base64, a damaged offer file, too many tags and a past expiry before the worker is asked', async () => {
        const notBase64 = await post('postSwapOffer', { offer: 'hello world!' }, asA);
        expect(notBase64.status).toBe(400);
        expect(JSON.stringify(notBase64.data)).toMatch(/neither an offer file nor base64/);
        const file = await encodeOfferFile(new Uint8Array(400).fill(2));
        const damaged = await post('postSwapOffer', { offer: file.slice(0, -1) + (file.endsWith('q') ? 'p' : 'q') }, asA);
        expect(damaged.status).toBe(400);
        expect(JSON.stringify(damaged.data)).toMatch(/not a valid offer file/);
        const tooMany = await post('postSwapOffer', { offer: halfText(2), tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }, asA);
        expect(tooMany.status).toBe(400);
        expect(JSON.stringify(tooMany.data)).toMatch(/tags: at most 8/);
        expect((await post('postSwapOffer', { offer: halfText(2), expiresAt: '2001-01-01T00:00:00Z' }, asA)).status).toBe(400);
        expect(describeSpy).not.toHaveBeenCalled();
    });

    it('answers 400 SWAP_OFFER_INVALID when the worker reads no swap half', async () => {
        const { SponsorRefusalError }: typeof import('../../srv/midnight/submit-error-classification') = require('../../srv/midnight/submit-error-classification');
        describeSpy.mockImplementationOnce(async () => { throw new SponsorRefusalError('not a swap half: the half carries an intent (a contract call, unshielded value or dust actions)'); });
        const refused = await post('postSwapOffer', { offer: halfText(2) }, asA);
        expect(refused.status).toBe(400);
        expect(refused.data.error).toMatchObject({ code: 'SWAP_OFFER_INVALID', message: expect.stringMatching(/carries an intent/) });
    });

    it('lists by gives/wants type and by tag, newest first, within the limit', async () => {
        describeAs({ gives: [T_CREDIT, '250'], wants: [T_CERT, '1'], nullifiers: [nullifier(21)] });
        const first = await post('postSwapOffer', { offer: halfText(3), tags: ['buyback'] }, asA);
        describeAs({ gives: [T_CREDIT, '300'], wants: [T_CERT, '1'], nullifiers: [nullifier(22)] });
        const second = await post('postSwapOffer', { offer: halfText(4), tags: ['buyback'] }, asA);
        expect(first.status).toBe(200); expect(second.status).toBe(200);

        const byGives = await list({ givesType: T_CREDIT, tag: 'buyback' }, asA);
        expect(byGives.data.value.map((o: any) => o.offerId)).toEqual([second.data.offerId, first.data.offerId]);
        const limited = await list({ givesType: T_CREDIT, tag: 'buyback', limit: 1 }, asA);
        expect(limited.data.value.map((o: any) => o.offerId)).toEqual([second.data.offerId]);
        expect((await list({ givesType: 'zz' }, asA)).status).toBe(400);
        expect((await list({ limit: 0 }, asA)).status).toBe(400);
    });

    it('a tag matches whole tags only, also with characters a pattern would read as wildcards', async () => {
        const T_ODD = 'e1'.repeat(32);
        describeAs({ gives: [T_ODD, '1'], wants: [T_CERT, '1'], nullifiers: [nullifier(23)] });
        const fish = await post('postSwapOffer', { offer: halfText(31), tags: ['goldfish', '50%_off'] }, asA);
        describeAs({ gives: [T_ODD, '2'], wants: [T_CERT, '1'], nullifiers: [nullifier(24)] });
        const gold = await post('postSwapOffer', { offer: halfText(32), tags: ['gold', '50x_off'] }, asA);
        expect(fish.status).toBe(200); expect(gold.status).toBe(200);
        const ids = async (tag: string) => (await list({ givesType: T_ODD, tag: encodeURIComponent(tag) }, asA)).data.value.map((o: any) => o.offerId);

        expect(await ids('gold')).toEqual([gold.data.offerId]);
        expect(await ids('goldfish')).toEqual([fish.data.offerId]);
        expect(await ids('50%_off')).toEqual([fish.data.offerId]);
        expect(await ids('fish')).toEqual([]);
        expect(await ids('GOLD')).toEqual([]);
    });

    it('only the poster retires; a token retires its own grant\'s offers and reads the board without an allow-list entry', async () => {
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '10'], nullifiers: [nullifier(31)] });
        const byToken = await post('postSwapOffer', { offer: halfText(5) }, asToken);
        expect(byToken.status).toBe(200);
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '11'], nullifiers: [nullifier(32)] });
        const byA = await post('postSwapOffer', { offer: halfText(6) }, asA);

        expect((await list({ wantsType: T_CREDIT }, asToken)).status).toBe(200);
        // operator-b owns the token's grant but did not post under its own name: not the poster
        expect((await post('retireSwapOffer', { offerId: byToken.data.offerId }, asB)).status).toBe(403);
        expect((await post('retireSwapOffer', { offerId: byA.data.offerId }, asToken)).status).toBe(403);
        const retired = await post('retireSwapOffer', { offerId: byToken.data.offerId }, asToken);
        expect(retired.status).toBe(200);
        expect(String(retired.headers['ratelimit-policy'])).toContain('"compute"');
        expect((await post('retireSwapOffer', { offerId: byA.data.offerId }, asA)).data).toMatchObject({ status: 'retired' });
        // retired twice: nothing left to retire, the answer says what closed it
        const again = await post('retireSwapOffer', { offerId: byA.data.offerId }, asA);
        expect(again.status).toBe(200);
        expect(again.data).toMatchObject({ offerId: byA.data.offerId, status: 'retired' });
        expect((await post('retireSwapOffer', { offerId: '00000000-0000-4000-8000-000000000000' }, asA)).status).toBe(404);
        const open = await list({ wantsType: T_CREDIT }, asA);
        expect(open.data.value.map((o: any) => o.offerId)).not.toContain(byA.data.offerId);
    });

    it('an expired offer leaves the board; retiring it answers expired', async () => {
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '12'], nullifiers: [nullifier(41)] });
        const res = await post('postSwapOffer', { offer: halfText(7), expiresAt: inAnHour() }, asA);
        expect(res.status).toBe(200);
        expect((await list({ wantsType: T_CREDIT }, asA)).data.value.map((o: any) => o.offerId)).toContain(res.data.offerId);
        await backdate(res.data.offerId, { postedAt: ago(2000), expiresAt: ago(1000) });
        expect((await list({ wantsType: T_CREDIT }, asA)).data.value.map((o: any) => o.offerId)).not.toContain(res.data.offerId);
        const retire = await post('retireSwapOffer', { offerId: res.data.offerId }, asA);
        expect(retire.status).toBe(200);
        expect(retire.data).toMatchObject({ offerId: res.data.offerId, status: 'expired' });
        const db = await cds.connect.to('db');
        const row = await db.run(cds.ql.SELECT.one.from(SwapOffers).where({ ID: res.data.offerId }));
        expect(row?.status).toBe('expired');
    });

    it('newer expired offers never push an open one out of the limit', async () => {
        const type = 'f1'.repeat(32);
        describeAs({ gives: [type, '1'], wants: [T_CREDIT, '21'], nullifiers: [nullifier(61)] });
        const open = await post('postSwapOffer', { offer: halfText(21), tags: ['scarce'] }, asA);
        await backdate(open.data.offerId, { postedAt: ago(3000) });
        for (const seed of [62, 63]) {
            describeAs({ gives: [type, '1'], wants: [T_CREDIT, '22'], nullifiers: [nullifier(seed)] });
            const expiring = await post('postSwapOffer', { offer: halfText(seed), expiresAt: inAnHour(), tags: ['scarce'] }, asA);
            expect(expiring.status).toBe(200);
            await backdate(expiring.data.offerId, { postedAt: ago(2000), expiresAt: ago(1000) });
        }
        expect((await list({ givesType: type, limit: 1 }, asA)).data.value.map((o: any) => o.offerId)).toEqual([open.data.offerId]);
        expect((await list({ givesType: type, tag: 'scarce', limit: 1 }, asA)).data.value.map((o: any) => o.offerId)).toEqual([open.data.offerId]);
    });

    it('a landed take says filled with its hash, also when the offer was retired or expired in between', async () => {
        const db = await cds.connect.to('db');
        const status = async (id: string) => db.run(cds.ql.SELECT.one.from(SwapOffers).columns('status', 'filledTxHash').where({ ID: id }));

        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '31'], nullifiers: [nullifier(61)] });
        const retired = await post('postSwapOffer', { offer: halfText(21) }, asA);
        expect((await post('retireSwapOffer', { offerId: retired.data.offerId }, asA)).data.status).toBe('retired');
        expect(await offersModule.fillSwapOffer(db, retired.data.offerId, 'a1'.repeat(32))).toBe(true);
        expect(await status(retired.data.offerId)).toMatchObject({ status: 'filled', filledTxHash: 'a1'.repeat(32) });

        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '32'], nullifiers: [nullifier(62)] });
        const expired = await post('postSwapOffer', { offer: halfText(22), expiresAt: inAnHour() }, asA);
        await backdate(expired.data.offerId, { postedAt: ago(2000), expiresAt: ago(1000) });
        expect((await post('retireSwapOffer', { offerId: expired.data.offerId }, asA)).data.status).toBe('expired');
        expect(await offersModule.fillSwapOffer(db, expired.data.offerId, 'a2'.repeat(32))).toBe(true);
        expect(await status(expired.data.offerId)).toMatchObject({ status: 'filled', filledTxHash: 'a2'.repeat(32) });

        // A second landing report changes nothing, and retiring still only closes an open offer.
        expect(await offersModule.fillSwapOffer(db, expired.data.offerId, 'a3'.repeat(32))).toBe(false);
        expect(await offersModule.closeSwapOffer(db, retired.data.offerId, 'retired')).toBe(false);
        expect(await status(expired.data.offerId)).toMatchObject({ status: 'filled', filledTxHash: 'a2'.repeat(32) });
    });

    it('a take is carried out only while its offer is open: retired, expired and unknown offers refuse it', async () => {
        const db = await cds.connect.to('db');
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '41'], nullifiers: [nullifier(63)] });
        const open = await post('postSwapOffer', { offer: halfText(23) }, asA);
        await expect(offersModule.requireOpenSwapOffer(db, open.data.offerId)).resolves.toBeUndefined();

        await post('retireSwapOffer', { offerId: open.data.offerId }, asA);
        await expect(offersModule.requireOpenSwapOffer(db, open.data.offerId))
            .rejects.toMatchObject({ code: 'GONE', message: `swap offer ${open.data.offerId} is retired, so the swap was not sent` });

        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '42'], nullifiers: [nullifier(64)] });
        const brief = await post('postSwapOffer', { offer: halfText(24), expiresAt: inAnHour() }, asA);
        await backdate(brief.data.offerId, { postedAt: ago(2000), expiresAt: ago(1000) });
        await expect(offersModule.requireOpenSwapOffer(db, brief.data.offerId)).rejects.toThrow(/is expired, so the swap was not sent/);
        await expect(offersModule.requireOpenSwapOffer(db, '00000000-0000-4000-8000-00000000dead')).rejects.toThrow(/is unknown, so the swap was not sent/);
    });

    it('a landed nullifier closes every open half that spent it', async () => {
        const shared = nullifier(51);
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '13'], nullifiers: [shared, nullifier(52)] });
        const a = await post('postSwapOffer', { offer: halfText(8) }, asA);
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '14'], nullifiers: [shared] });
        const b = await post('postSwapOffer', { offer: halfText(9) }, asA);
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '15'], nullifiers: [nullifier(53)] });
        const c = await post('postSwapOffer', { offer: halfText(10) }, asA);
        const db = await cds.connect.to('db');
        const closed = await offersModule.closeSwapOffersByNullifiers(db, [shared.toUpperCase(), 'junk'], 'ee'.repeat(32));
        expect(closed.sort()).toEqual([a.data.offerId, b.data.offerId].sort());
        const rows = await db.run(cds.ql.SELECT.from(SwapOffers).columns('ID', 'status', 'filledTxHash').where({ ID: [a.data.offerId, b.data.offerId, c.data.offerId] }));
        const byId = Object.fromEntries(rows.map(r => [r.ID, r]));
        expect(byId[a.data.offerId]).toMatchObject({ status: 'filled', filledTxHash: 'ee'.repeat(32) });
        expect(byId[b.data.offerId].status).toBe('filled');
        expect(byId[c.data.offerId].status).toBe('open');
        // closing again is a no-op
        expect(await offersModule.closeSwapOffersByNullifiers(db, [shared], 'ff'.repeat(32))).toEqual([]);
    });

    it('the board takes no taker secret: the parameters are refused and no row says directed', async () => {
        const withHash = await post('postSwapOffer', { offer: halfText(61), takerSecretHash: 'ab'.repeat(32) }, asA);
        expect(withHash.status).toBe(400);
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '61'], nullifiers: [nullifier(61)] });
        const posted = await post('postSwapOffer', { offer: halfText(61) }, asA);
        expect(posted.status).toBe(200);
        expect(posted.data).not.toHaveProperty('directed');
        expect((await getOffer(posted.data.offerId, asB)).data).not.toHaveProperty('directed');
        const take = await post('sponsorSwap', { offerId: posted.data.offerId, takerHalfB64: halfText(62), takerSecret: 'x' }, asA);
        expect(take.status).toBe(400);
    });

    it('at start an open offer that was posted for one taker is retired; other offers keep their status', async () => {
        const db = await cds.connect.to('db');
        const posts: string[] = [];
        for (const seed of [63, 64, 65]) {
            describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, String(seed)], nullifiers: [nullifier(seed)] });
            posts.push((await post('postSwapOffer', { offer: halfText(seed) }, asA)).data.offerId);
        }
        const [forOne, forAll, filledForOne] = posts;
        await db.run(cds.ql.UPDATE.entity(SwapOffers).set({ takerSecretHash: 'cd'.repeat(32) }).where({ ID: [forOne, filledForOne] }));
        await offersModule.closeSwapOffersByNullifiers(db, [nullifier(65)], 'ef'.repeat(32));

        expect(await offersModule.retireOffersForOneTaker(db)).toBe(1);
        expect((await getOffer(forOne, asB)).data).toMatchObject({ status: 'retired' });
        expect((await getOffer(forOne, asB)).data.closedAt).toBeTruthy();
        expect((await getOffer(forAll, asB)).data.status).toBe('open');
        expect((await getOffer(filledForOne, asB)).data.status).toBe('filled');
        expect(await offersModule.retireOffersForOneTaker(db)).toBe(0);
    });

    it("getSwapOffer reads one offer by id in the board's shape, open or closed, for every token", async () => {
        describeAs({ gives: [T_CERT, '1'], wants: [T_CREDIT, '70'], nullifiers: [nullifier(71)] });
        const posted = await post('postSwapOffer', { offer: halfText(31), tags: ['single'] }, asA);
        expect(posted.status).toBe(200);
        const open = await getOffer(posted.data.offerId, asToken);
        expect(open.status).toBe(200);
        expect(open.data).toMatchObject({ offerId: posted.data.offerId, offer: halfText(31), status: 'open', wantsAmount: '70', tags: ['single'], filledTxHash: null, closedAt: null });
        expect(open.data).not.toHaveProperty('posterUserId');
        expect(open.data.changedAt).toBeTruthy();

        const db = await cds.connect.to('db');
        await offersModule.closeSwapOffersByNullifiers(db, [nullifier(71)], 'ab'.repeat(32));
        const filled = await getOffer(posted.data.offerId, asB);
        expect(filled.data).toMatchObject({ status: 'filled', filledTxHash: 'ab'.repeat(32) });
        expect(filled.data.closedAt).toBeTruthy();
        expect((await getOffer('00000000-0000-4000-8000-000000000000', asA)).status).toBe(404);
    });

    it("lists closed offers by status, every change since an instant, and the caller's own posts", async () => {
        const type = 'e2'.repeat(32);
        const before = ago(5000);
        describeAs({ gives: [type, '1'], wants: [T_CREDIT, '81'], nullifiers: [nullifier(81)] });
        const toFill = await post('postSwapOffer', { offer: halfText(41) }, asA);
        describeAs({ gives: [type, '1'], wants: [T_CREDIT, '82'], nullifiers: [nullifier(82)] });
        const toRetire = await post('postSwapOffer', { offer: halfText(42) }, asToken);
        describeAs({ gives: [type, '1'], wants: [T_CREDIT, '83'], nullifiers: [nullifier(83)] });
        const stays = await post('postSwapOffer', { offer: halfText(43) }, asA);
        describeAs({ gives: [type, '1'], wants: [T_CREDIT, '84'], nullifiers: [nullifier(84)] });
        const expiring = await post('postSwapOffer', { offer: halfText(44), expiresAt: inAnHour() }, asA);
        const expiredAt = ago(1000);
        await backdate(expiring.data.offerId, { postedAt: ago(2000), expiresAt: expiredAt });
        const db = await cds.connect.to('db');
        await offersModule.closeSwapOffersByNullifiers(db, [nullifier(81)], 'cd'.repeat(32));
        expect((await post('retireSwapOffer', { offerId: toRetire.data.offerId }, asToken)).status).toBe(200);

        const ids = (res: any) => res.data.value.map((o: any) => o.offerId);
        expect(ids(await list({ givesType: type }, asB))).toEqual([stays.data.offerId]);
        expect(ids(await list({ givesType: type, status: 'filled' }, asB))).toEqual([toFill.data.offerId]);
        expect(ids(await list({ givesType: type, status: 'retired' }, asB))).toEqual([toRetire.data.offerId]);
        // not yet stamped by a write path: the clock alone makes it expired
        const expired = await list({ givesType: type, status: 'expired' }, asB);
        expect(ids(expired)).toEqual([expiring.data.offerId]);
        expect(expired.data.value[0].status).toBe('expired');
        expect(ids(await list({ givesType: type, status: 'all' }, asB)).sort()).toEqual(
            [toFill, toRetire, stays, expiring].map(r => r.data.offerId).sort());
        expect(ids(await list({ givesType: type, status: 'all', since: before }, asB))).toHaveLength(4);
        expect(ids(await list({ givesType: type, status: 'all', since: new Date(Date.now() + 60_000).toISOString() }, asB))).toEqual([]);
        // the clock-expired offer changed at expiresAt, never stamped: a feed started after its post still sees it
        const afterPosts = new Date(Date.parse(expiredAt) - 500).toISOString();
        const late = await list({ givesType: type, status: 'all', since: afterPosts }, asB);
        expect(ids(late)).toContain(expiring.data.offerId);
        expect(late.data.value.find((o: any) => o.offerId === expiring.data.offerId)).toMatchObject({ status: 'expired', changedAt: expiredAt });
        // the change log: a fill moves the offer up front
        const changes = await list({ givesType: type, status: 'all' }, asB);
        expect(changes.data.value[0].status).not.toBe('open');
        expect((await list({ givesType: type, status: 'bogus' }, asB)).status).toBe(400);
        expect((await list({ givesType: type, since: 'yesterday' }, asB)).status).toBe(400);

        // mine: the token sees its grant's posts, operator-a its own, operator-b (the grant's owner) nothing
        expect(ids(await list({ givesType: type, status: 'all', mine: true }, asToken))).toEqual([toRetire.data.offerId]);
        expect(ids(await list({ givesType: type, status: 'all', mine: true }, asA)).sort()).toEqual(
            [toFill, stays, expiring].map(r => r.data.offerId).sort());
        expect(ids(await list({ givesType: type, status: 'all', mine: true }, asB))).toEqual([]);
    });

    it('a change feed reads the oldest changes first and never splits an instant, so no change beyond the limit is lost', async () => {
        const type = 'e5'.repeat(32);
        const posted: string[] = [];
        for (let i = 0; i < 5; i++) {
            describeAs({ gives: [type, '1'], wants: [T_CREDIT, String(60 + i)], nullifiers: [nullifier(160 + i)] });
            posted.push((await post('postSwapOffer', { offer: halfText(60 + i) }, asA)).data.offerId);
        }
        // One change at t1, three at the same instant t2, one at t3.
        const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
        const db = await cds.connect.to('db');
        const stamps = [at(1), at(2), at(2), at(2), at(3)];
        for (const [i, id] of posted.entries()) await db.run('UPDATE midnight_SwapOffers SET modifiedAt = ? WHERE ID = ?', [stamps[i], id]);
        const page = async (since: string) => (await list({ givesType: type, status: 'all', since, limit: 2 }, asB)).data.value as Array<{ offerId: string; changedAt: string }>;

        const first = await page(at(0));
        expect(first.map(o => o.offerId)).toEqual([posted[0], ...posted.slice(1, 4).sort()]);
        const second = await page(first.at(-1)!.changedAt);
        expect(second.map(o => o.offerId)).toEqual([posted[4]]);
        expect(await page(second.at(-1)!.changedAt)).toEqual([]);
        // Without `since` the board stays newest first.
        expect((await list({ givesType: type, status: 'all', limit: 1 }, asB)).data.value[0].offerId).toBe(posted[4]);
    });

    it('a full change feed page adds only the offers of its last instant, with or without another filter', async () => {
        const type = 'e6'.repeat(32);
        const posted: string[] = [];
        for (let i = 0; i < 5; i++) {
            describeAs({ gives: [type, '1'], wants: [T_CREDIT, String(70 + i)], nullifiers: [nullifier(170 + i)] });
            posted.push((await post('postSwapOffer', { offer: halfText(70 + i) }, asA)).data.offerId);
        }
        // Stamps later than every other offer of this file, so a feed without a filter reads these five only.
        const at = (s: number) => new Date(Date.UTC(2099, 0, 1, 0, 0, s)).toISOString();
        const db = await cds.connect.to('db');
        const stamps = [at(1), at(2), at(2), at(2), at(3)];
        for (const [i, id] of posted.entries()) await db.run('UPDATE midnight_SwapOffers SET modifiedAt = ? WHERE ID = ?', [stamps[i], id]);

        const runSpy = vi.spyOn(db, 'run');
        try {
            const filters: Array<Record<string, string>> = [{}, { givesType: type }];
            for (const filter of filters) {
                runSpy.mockClear();
                const first = (await list({ ...filter, status: 'all', since: at(0), limit: 2 }, asB)).data.value as Array<{ offerId: string }>;
                expect(first.map(o => o.offerId)).toEqual([posted[0], ...posted.slice(1, 4).sort()]);
                // The read of the last instant holds every earlier condition in one group.
                const tie = runSpy.mock.calls.map(([q]) => (q as any)?.SELECT?.where).find(w => Array.isArray(w) && w.at(-1)?.val === at(2));
                expect(tie).toEqual([{ xpr: expect.any(Array) }, 'and', { xpr: expect.arrayContaining(['case']) }, '=', { val: at(2) }]);
                expect(JSON.stringify(tie[0])).toContain('"or"');
            }
        } finally {
            runSpy.mockRestore();
        }
    });

    it('an expired offer closed at its expiry, whoever saves the expiry later, and a feed reports it once', async () => {
        const type = 'e7'.repeat(32);
        const postedAt = ago(2000);
        const expiresAt = ago(1000);
        const posted: string[] = [];
        for (const seed of [175, 176]) {
            describeAs({ gives: [type, '1'], wants: [T_CREDIT, String(seed)], nullifiers: [nullifier(seed)] });
            const offerId: string = (await post('postSwapOffer', { offer: halfText(seed - 100), expiresAt: inAnHour() }, asA)).data.offerId;
            await backdate(offerId, { postedAt, expiresAt });
            posted.push(offerId);
        }
        const [byClock, byPoster] = posted;
        const closedAtExpiry = { status: 'expired', closedAt: expiresAt, changedAt: expiresAt };
        // Not saved yet: the clock alone closes it.
        expect((await getOffer(byClock, asB)).data).toMatchObject(closedAtExpiry);

        const db = await cds.connect.to('db');
        expect((await post('retireSwapOffer', { offerId: byPoster }, asA)).data.status).toBe('expired');
        expect(await offersModule.expireSwapOffers(db)).toBeGreaterThanOrEqual(1);
        expect((await getOffer(byClock, asB)).data).toMatchObject(closedAtExpiry);
        expect((await getOffer(byPoster, asB)).data).toMatchObject(closedAtExpiry);
        // A reader that already saw the expiry does not get it again.
        expect((await list({ givesType: type, status: 'all', since: expiresAt }, asB)).data.value).toEqual([]);
    });

    it('waitMs holds an empty answer until an offer matches or the time is up; a full one returns at once', async () => {
        const type = 'e3'.repeat(32);
        expect((await list({ givesType: type, waitMs: 25001 }, asB)).status).toBe(400);
        expect((await list({ givesType: type, waitMs: -1 }, asB)).status).toBe(400);

        // Nothing matches and nothing arrives: the call reads again and returns empty when the time is up.
        let watch = watchHolds();
        try {
            const empty = await list({ givesType: type, status: 'all', since: new Date(Date.now() + 60_000).toISOString(), waitMs: 600 }, asB);
            expect(empty.status).toBe(200);
            expect(empty.data.value).toEqual([]);
            expect(watch.holds).toEqual([{ first: expect.objectContaining({ rows: [] }), waitMs: 600, reads: expect.any(Number) }]);
            expect(watch.holds[0].reads).toBeGreaterThan(0);
        } finally {
            watch.stop();
        }

        // An offer posted during the wait ends it before the time is up.
        watch = watchHolds();
        try {
            const started = Date.now();
            const waiting = list({ givesType: type, waitMs: 10_000 }, asB);
            await watch.held;
            describeAs({ gives: [type, '1'], wants: [T_CREDIT, '95'], nullifiers: [nullifier(95)] });
            const posted = await post('postSwapOffer', { offer: halfText(61) }, asA);
            expect(posted.status).toBe(200);
            const found = await waiting;
            expect(found.status).toBe(200);
            expect(found.data.value.map((o: any) => o.offerId)).toEqual([posted.data.offerId]);
            expect(Date.now() - started).toBeLessThan(10_000);
        } finally {
            watch.stop();
        }

        // A list that is not empty never waits, with or without waitMs.
        watch = watchHolds();
        try {
            expect((await list({ givesType: type, waitMs: 10_000 }, asB)).data.value).toHaveLength(1);
            expect(watch.holds).toEqual([{ first: expect.objectContaining({ rows: [expect.anything()] }), waitMs: 10_000, reads: 0 }]);
        } finally {
            watch.stop();
        }
        expect((await list({ givesType: type, waitMs: 0 }, asB)).data.value).toHaveLength(1);
    });

    it('a waiting call whose client disconnects frees its slot at once', async () => {
        const type = 'e4'.repeat(32);
        const abort = new AbortController();
        const watch = watchHolds();
        try {
            const gone = cap.axios.get(`${API}/listSwapOffers(givesType='${type}',wantsType=null,tag=null,limit=null,status=null,since=null,mine=null,waitMs=20000)`,
                { headers: asB, signal: abort.signal, validateStatus: () => true }).then(() => 'answered', () => 'aborted');
            await watch.held;
            expect(boardActions.boardWaiters.count).toBe(1);
            abort.abort();
            expect(await gone).toBe('aborted');
            // The hold sees the closed connection at its next step, long before its 20 s are up.
            await vi.waitFor(() => expect(boardActions.boardWaiters.count).toBe(0), { timeout: 2000 });
        } finally {
            watch.stop();
        }
    });

    it('getBoardStatus counts open and filled offers for an anonymous reader, nothing else', async () => {
        const type = 'd4'.repeat(32);
        boardStatusModule.__resetBoardStatusForTests();
        const before = await cap.axios.get('/odata/v4/midnight-indexer/getBoardStatus()', { validateStatus: () => true });
        expect(before.status).toBe(200);
        describeAs({ gives: [type, '1'], wants: [T_CREDIT, '91'], nullifiers: [nullifier(91)] });
        const a = await post('postSwapOffer', { offer: halfText(51) }, asA);
        describeAs({ gives: [type, '1'], wants: [T_CREDIT, '92'], nullifiers: [nullifier(92)] });
        await post('postSwapOffer', { offer: halfText(52) }, asA);
        const db = await cds.connect.to('db');
        await offersModule.closeSwapOffersByNullifiers(db, [nullifier(91)], 'ba'.repeat(32));
        // the figures are memoized for a few seconds: a repeat read within them is the same answer
        const memo = await cap.axios.get('/odata/v4/midnight-indexer/getBoardStatus()', { validateStatus: () => true });
        expect(memo.data).toEqual(before.data);
        boardStatusModule.__resetBoardStatusForTests();
        const after = await cap.axios.get('/odata/v4/midnight-indexer/getBoardStatus()', { validateStatus: () => true });
        expect(after.status).toBe(200);
        expect(after.data.openOffers - before.data.openOffers).toBe(1);
        expect(after.data.offersFilledToday - before.data.offersFilledToday).toBe(1);
        expect(after.data).toMatchObject({ swapsToday: 0, sponsorsConfigured: 0, sponsorsReady: 0 });
        expect(Object.keys(after.data).sort()).toEqual(['@odata.context', 'asOf', 'factoryContract', 'offersFilledToday', 'openOffers', 'sponsorsConfigured', 'sponsorsReady', 'swapsToday', 'version']);
        expect(a.status).toBe(200);
    });

    it('getBoardStatus names the configured factory as bare lowercase hex, whatever the setting spells', async () => {
        vi.stubEnv('NIGHTGATE_TOKEN_FACTORY_CONTRACT', ` 0x${'AB'.repeat(32)} `);
        try {
            boardStatusModule.__resetBoardStatusForTests();
            const res = await cap.axios.get('/odata/v4/midnight-indexer/getBoardStatus()', { validateStatus: () => true });
            expect(res.data.factoryContract).toBe('ab'.repeat(32));
        } finally {
            boardStatusModule.__resetBoardStatusForTests();
        }
    });
});
