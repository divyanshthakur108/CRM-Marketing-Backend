/**
 * Meta Ads connection: long-lived token, real token validation, ads_management and ads_read checks,
 * Meta's own error messages and codes, token health, and reconnecting.
 * Part A uses the simulated Meta adapter through the real routes. Part B checks what the real Meta code sends, with
 * fetch replaced, so nothing leaves this computer. No ad is created and no money moves.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaAdsConnection, MetaConnection } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { realMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { adAccountStatusLabel } from '../src/modules/meta/adAccountStatus.js';

describe('Meta Ads account discovery', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'Client A', slug: 'client-a' }))._id as Types.ObjectId;
    for (const [name, role] of [['owner', 'org_owner'], ['manager', 'marketing_manager'], ['viewer', 'viewer']] as const) {
      const user = await User.create({ email: `${name}@example.test`, passwordHash, fullName: `Person ${name}` });
      await Membership.create({ organizationId: orgA, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      tokens[name] = (await request(app).post('/api/v1/auth/login').send({ email: `${name}@example.test`, password: 'Password123!' })).body.data.accessToken;
    }
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    mockMetaAdapter.resetCallCounts();
    await Promise.all([MetaAdsConnection.deleteMany({}), MetaConnection.deleteMany({})]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mockMetaAdapter.resetAds();
  });

  // ---------- helpers ----------
  const as = (name: string) => ({ Authorization: `Bearer ${tokens[name]}`, 'X-Organization-Id': String(orgA) });
  const post = (who: string, path: string, body: object = {}) => request(app).post(`/api/v1/meta/ads${path}`).set(as(who)).send(body);
  const status = async () => (await request(app).get('/api/v1/meta/ads/status').set(as('owner'))).body.data;
  const connect = async (who = 'owner') => {
    const url = (await request(app).get('/api/v1/meta/ads/connect-url').set(as(who))).body.data;
    return post(who, '/callback', { code: 'mock-code', state: url.state });
  };
  const stored = () => MetaAdsConnection.findOne({ organizationId: orgA }).select('+accessToken');

  // ---------- helpers continue ----------
  const get = (who: string) => request(app).get('/api/v1/meta/ads/accounts').set(as(who));
  const acct = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `Name ${id}`, currency: 'INR', accountStatus: 1, accountStatusLabel: 'Active', ...over });

  afterEach(() => {
    delete process.env.META_ADS_ALLOWED_ACCOUNT_IDS;
  });

  describe('listing the ad accounts Meta knows for this person', () => {
    it('lists name, id, currency and status, marks allowed accounts, and calls the rest "not authorized"', async () => {
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_mock_9001';
      mockMetaAdapter.ads.discovered = [acct('act_mock_9001', { name: 'My account' }), acct('act_other', { name: 'Someone else', currency: 'USD', accountStatus: 2, accountStatusLabel: 'Disabled' })];
      await connect();
      const res = await get('owner');
      expect(res.status).toBe(200);
      const [mine, other] = res.body.data.accounts;
      expect(mine).toMatchObject({ id: 'act_mock_9001', name: 'My account', currency: 'INR', status: 1, statusLabel: 'Active', authorized: true, selected: true, selectable: false });
      expect(other).toMatchObject({ id: 'act_other', name: 'Someone else', currency: 'USD', status: 2, statusLabel: 'Disabled', authorized: false, selected: false, selectable: false });
      expect(res.body.data.allowlistSize).toBe(1);
    });

    it('never adds a listed account to the allowlist, and saves nothing', async () => {
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_mock_9001';
      mockMetaAdapter.ads.discovered = [acct('act_mock_9001'), acct('act_new')];
      await connect();
      const before = JSON.stringify((await stored())!.toObject());
      await get('owner');
      expect(process.env.META_ADS_ALLOWED_ACCOUNT_IDS).toBe('act_mock_9001');
      expect(JSON.stringify((await stored())!.toObject())).toBe(before);
    });

    it('with several allowed accounts and none chosen, only the allowed ones can be selected', async () => {
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_one,act_two';
      mockMetaAdapter.ads.accounts = [{ id: 'act_one', name: 'One', currency: 'INR' }, { id: 'act_two', name: 'Two', currency: 'INR' }];
      mockMetaAdapter.ads.discovered = [acct('act_one'), acct('act_two'), acct('act_stranger')];
      await connect();
      const list = (await get('owner')).body.data.accounts as Array<{ id: string; selectable: boolean; authorized: boolean }>;
      expect(list.map((a) => [a.id, a.authorized, a.selectable])).toEqual([['act_one', true, true], ['act_two', true, true], ['act_stranger', false, false]]);
    });

    it('an account that is among the choices but not on the allowlist is shown "not authorized" and cannot be selected', async () => {
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_one';
      mockMetaAdapter.ads.accounts = [{ id: 'act_one', name: 'One', currency: 'INR' }, { id: 'act_two', name: 'Two', currency: 'INR' }];
      mockMetaAdapter.ads.discovered = [acct('act_one'), acct('act_two')];
      await connect();
      const list = (await get('owner')).body.data.accounts as Array<{ id: string; selectable: boolean; authorized: boolean }>;
      expect(list.find((a) => a.id === 'act_two')).toMatchObject({ authorized: false, selectable: false });
      expect(list.find((a) => a.id === 'act_one')).toMatchObject({ authorized: true, selectable: true });
      expect((await post('owner', '/select-account', { accountId: 'act_two' })).body.error.code).toBe('AD_ACCOUNT_NOT_AUTHORIZED');
    });

    it('selecting an account that is not authorized is refused, even if Meta lists it', async () => {
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_one,act_two';
      mockMetaAdapter.ads.accounts = [{ id: 'act_one', name: 'One', currency: 'INR' }, { id: 'act_two', name: 'Two', currency: 'INR' }];
      await connect();
      const res = await post('owner', '/select-account', { accountId: 'act_stranger' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('AD_ACCOUNT_NOT_AUTHORIZED');
      expect((await status()).connected).toBe(false);
      expect((await post('owner', '/select-account', {})).status).toBe(403);
      expect((await post('owner', '/select-account', { accountId: 'act_two' })).body.data.account.id).toBe('act_two');
    });

    it('an allowed account Meta does not list is not selectable', async () => {
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_one,act_two';
      mockMetaAdapter.ads.accounts = [{ id: 'act_one', name: 'One', currency: 'INR' }, { id: 'act_two', name: 'Two', currency: 'INR' }];
      mockMetaAdapter.ads.discovered = [acct('act_one')];
      await connect();
      const list = (await get('owner')).body.data.accounts;
      expect(list).toHaveLength(1);
      expect(list[0].selectable).toBe(true);
    });

    it('an empty list is a valid answer', async () => {
      await connect();
      mockMetaAdapter.ads.discovered = [];
      const res = await get('owner');
      expect(res.status).toBe(200);
      expect(res.body.data.accounts).toEqual([]);
    });

    it('needs a connected ads login', async () => {
      const res = await get('owner');
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('AD_ACCOUNT_NOT_CONNECTED');
    });

    it('is refused while the login needs reconnecting, without asking Meta', async () => {
      await connect();
      await MetaAdsConnection.updateOne({ organizationId: orgA }, { $set: { reconnectRequired: true } });
      const spy = vi.spyOn(mockMetaAdapter, 'discoverAdAccounts');
      const res = await get('owner');
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ADS_RECONNECT_REQUIRED');
      expect(spy).not.toHaveBeenCalled();
    });

    it("shows Meta's own message and code when Meta refuses the list, and changes nothing", async () => {
      await connect();
      Object.assign(mockMetaAdapter.ads, { failAt: 'discover', failCode: 200, failMessage: '(#200) Requires ads_read permission' });
      const before = JSON.stringify((await stored())!.toObject());
      const res = await get('owner');
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('META_ADS_ACCOUNTS_FAILED');
      expect(res.body.error.message).toContain('Requires ads_read');
      expect(res.body.error.message).toContain('Meta error code 200');
      mockMetaAdapter.resetAds();
      expect(JSON.stringify((await stored())!.toObject())).toBe(before);
    });

    it('a network failure says Meta could not be reached, with no invented code', async () => {
      await connect();
      Object.assign(mockMetaAdapter.ads, { failAt: 'discover', failNetwork: true });
      const res = await get('owner');
      expect(res.status).toBe(502);
      expect(res.body.error.message).toContain('could not be reached');
      expect(res.body.error.message).not.toContain('Meta error code');
    });

    it('never returns or logs the token', async () => {
      await connect();
      const raw = await stored();
      const res = await get('owner');
      expect(JSON.stringify(res.body)).not.toContain(raw!.accessToken);
      expect(JSON.stringify(res.body)).not.toContain('MOCK_ADS_TOKEN');
      expect((await stored())!.accessToken).toBe(raw!.accessToken); // still the same encrypted value
    });

    it('only the owner can list accounts', async () => {
      await connect();
      for (const who of ['manager', 'viewer']) expect((await get(who)).status).toBe(403);
    });

    it('does not touch the Facebook Page connection', async () => {
      await MetaConnection.create({
        organizationId: orgA,
        facebookPage: { pageId: '111', pageName: 'Real Page', accessToken: 'x', connected: true },
      });
      const snap = async () => JSON.stringify((await MetaConnection.findOne({ organizationId: orgA }))!.toObject());
      const before = await snap();
      await connect();
      await get('owner');
      expect(await snap()).toBe(before);
    });
  });

  describe('status words', () => {
    it('Meta status codes become readable words, and unknown codes are shown as they are', () => {
      expect(adAccountStatusLabel(1)).toBe('Active');
      expect(adAccountStatusLabel(2)).toBe('Disabled');
      expect(adAccountStatusLabel(3)).toBe('Payment unsettled');
      expect(adAccountStatusLabel(101)).toBe('Closed');
      expect(adAccountStatusLabel(555)).toBe('Status 555');
      expect(adAccountStatusLabel(undefined)).toBe('Status not reported');
    });
  });
});

describe('real Meta /me/adaccounts request (fetch replaced)', () => {
  const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body }) as Response;
  const sequence = (...answers: unknown[]) => {
    const f = vi.fn();
    for (const a of answers) f.mockResolvedValueOnce(a);
    vi.stubGlobal('fetch', f);
    return f;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('is a read: GET /me/adaccounts with the token in a header, never in the address, and reads the fields', async () => {
    const f = sequence(reply({ data: [{ id: 'act_1', account_id: '1', name: 'A', currency: 'INR', account_status: 1 }, { account_id: '2', name: 'B', currency: 'USD', account_status: 101 }] }));
    const out = await realMetaAdapter.discoverAdAccounts('USER_TOKEN');
    expect(out).toEqual([
      { id: 'act_1', name: 'A', currency: 'INR', accountStatus: 1, accountStatusLabel: 'Active' },
      { id: 'act_2', name: 'B', currency: 'USD', accountStatus: 101, accountStatusLabel: 'Closed' },
    ]);
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toContain('/me/adaccounts?');
    expect(String(url)).toContain('fields=name%2Ccurrency%2Caccount_status%2Caccount_id');
    expect(String(url)).not.toContain('USER_TOKEN');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer USER_TOKEN');
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();
  });

  it('follows Meta paging until there is no next page', async () => {
    const f = sequence(
      reply({ data: [{ id: 'act_1', name: 'A', currency: 'INR', account_status: 1 }], paging: { cursors: { after: 'CUR1' }, next: 'https://x' } }),
      reply({ data: [{ id: 'act_2', name: 'B', currency: 'INR', account_status: 1 }], paging: { cursors: { after: 'CUR2' } } })
    );
    const out = await realMetaAdapter.discoverAdAccounts('T');
    expect(out.map((a) => a.id)).toEqual(['act_1', 'act_2']);
    expect(f).toHaveBeenCalledTimes(2);
    expect(String(f.mock.calls[1][0])).toContain('after=CUR1');
  });

  it("throws Meta's own message and code", async () => {
    sequence(reply({ error: { message: '(#200) Requires ads_read', code: 200 } }, false));
    expect(await realMetaAdapter.discoverAdAccounts('T').catch((e) => e)).toMatchObject({ metaCode: 200, message: '(#200) Requires ads_read' });
  });
});
