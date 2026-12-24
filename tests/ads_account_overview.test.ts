/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Ads Phase 1: read-only ad account summary, Check Connection results, and the read-only safety status.
 * Facebook is simulated everywhere: the mock adapter, spies, or a fetch that is replaced. No live Meta call is possible
 * (fetch is stubbed to throw unless a test replaces it), nothing is created, and no money moves.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { Organization, User, Membership, MetaAdsConnection, Campaign, AdSpendLimit, AdsKillSwitch } from '../src/models/index.js';
import { Budget } from '../src/models/Budget.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { realMetaAdapter, minorUnitDivisor } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { MetaAdsError } from '../src/modules/meta/adapters/metaAdsError.js';
import { adSpendLimitService } from '../src/modules/publishing/adSpendLimits.js';
import { adStopService } from '../src/modules/publishing/adStopService.js';
import { encryptToken } from '../src/utils/crypto.js';

const TOKEN = 'EAAB_FAKE_ADS_TOKEN_MUST_NEVER_LEAK_0123456789';
const DAY = 86400000;
const ACT = 'act_1234567890';

describe('Ads Phase 1: account overview and safety status', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let org: Types.ObjectId;
  const tokens: Record<string, string> = {};
  const userIds: Record<string, string> = {};
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['META_ADS_ENABLED', 'META_ADS_WRITES_ENABLED', 'META_ADS_ACTIVATION_ENABLED', 'META_ADS_SCHEDULER_ENABLED', 'META_ADS_ALLOWED_ACCOUNT_IDS', 'META_ADS_MAX_DAILY_BUDGET', 'META_APP_ID', 'META_APP_SECRET'];
  const before = { adapter: env.META_ADAPTER, enc: env.ENCRYPTION_KEY };
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    org = (await Organization.create({ name: 'Ads Co', slug: 'ads-co' }))._id as Types.ObjectId;
    for (const [name, role, platform] of [['owner', 'org_owner', false], ['viewer', 'viewer', false], ['admin', 'org_owner', true]] as const) {
      const user = await User.create({ email: `${name}@adsov.test`, passwordHash, fullName: `Person ${name}`, isPlatformAdmin: platform });
      userIds[name] = String(user._id);
      await Membership.create({ organizationId: org, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      tokens[name] = (await request(app).post('/api/v1/auth/login').send({ email: `${name}@adsov.test`, password: 'Password123!' })).body.data.accessToken;
    }
    for (const k of KEYS) saved[k] = process.env[k];
  });
  afterAll(async () => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    mockMetaAdapter.resetCallCounts();
    await Promise.all([MetaAdsConnection.deleteMany({}), Budget.deleteMany({}), AdsKillSwitch.deleteMany({}), AdSpendLimit.deleteMany({}), Campaign.deleteMany({})]);
    for (const k of KEYS) delete process.env[k];
    env.META_ADAPTER = 'mock';
    env.ENCRYPTION_KEY = 'test-only-encryption-key-0123456789abcdef';
    fetchSpy = vi.fn(async () => {
      throw new Error('LIVE NETWORK CALL ATTEMPTED IN A TEST');
    });
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    env.META_ADAPTER = before.adapter;
    env.ENCRYPTION_KEY = before.enc;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mockMetaAdapter.resetAds();
  });

  const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}`, 'X-Organization-Id': String(org) });
  const get = (who: string, path: string) => request(app).get(`/api/v1/meta/ads${path}`).set(as(who));
  const post = (who: string, path: string) => request(app).post(`/api/v1/meta/ads${path}`).set(as(who)).send({});
  const connectMock = async () => {
    const url = (await get('owner', '/connect-url')).body.data;
    return request(app).post('/api/v1/meta/ads/callback').set(as('owner')).send({ code: 'mock-code', state: url.state });
  };
  /** a saved real-mode connection whose token is a known fake */
  const saveReal = (over: Record<string, unknown> = {}) =>
    MetaAdsConnection.create({
      organizationId: org, accessToken: encryptToken(TOKEN), accountId: ACT, accountName: 'Real Acct', currency: 'INR',
      grantedScopes: ['ads_management', 'ads_read'], missingScopes: [], checkedAt: new Date(), tokenExpiresAt: new Date(Date.now() + 40 * DAY), ...over,
    });
  const goLive = () => {
    env.META_ADAPTER = 'meta';
    process.env.META_ADS_ENABLED = 'true';
    process.env.META_ADS_ALLOWED_ACCOUNT_IDS = ACT;
  };

  // ---------------------------------------------------------------------------------------------
  describe('1. account summary: what the real adapter asks and how it reads the answer (fetch replaced)', () => {
    const answer = (...bodies: Array<{ ok?: boolean; body: unknown }>) => {
      const m = vi.fn();
      for (const b of bodies) m.mockResolvedValueOnce({ ok: b.ok ?? true, status: b.ok === false ? 400 : 200, json: async () => b.body } as Response);
      vi.stubGlobal('fetch', m);
      return m;
    };
    beforeEach(() => {
      process.env.META_APP_ID = 'APP_ID_1';
      process.env.META_APP_SECRET = 'APP_SECRET_SHOULD_NEVER_BE_IN_AN_ADDRESS';
    });

    it('reads every field and converts the money from the smallest currency unit', async () => {
      const m = answer({ body: { name: 'Real Acct', account_id: '1234567890', currency: 'INR', timezone_name: 'Asia/Kolkata', timezone_offset_hours_utc: 5.5, account_status: 1, spend_cap: '500000', amount_spent: '123456' } });
      const s = await realMetaAdapter.getAdAccountSummary(TOKEN, ACT);
      expect(s).toMatchObject({ id: ACT, name: 'Real Acct', currency: 'INR', timezoneName: 'Asia/Kolkata', timezoneOffsetHoursUtc: 5.5, accountStatus: 1, accountStatusLabel: 'Active', spendCap: 5000, amountSpent: 1234.56, unavailable: [] });
      expect(s.partial).toBeUndefined();
      // one plain GET; the token is in a header and never in the address
      const [url, init] = m.mock.calls[0] as [string, any];
      expect(url).toContain(`/${ACT}?`);
      expect(decodeURIComponent(url)).toContain('fields=name,account_id,currency,timezone_name,timezone_offset_hours_utc,account_status,disable_reason,spend_cap,amount_spent');
      expect(url).not.toContain(TOKEN);
      expect(url).not.toContain('APP_SECRET_SHOULD_NEVER_BE_IN_AN_ADDRESS');
      expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(init.method).toBeUndefined();
      expect(m).toHaveBeenCalledTimes(1);
    });

    it('spend_cap 0 means "no cap", not zero rupees', async () => {
      answer({ body: { name: 'A', currency: 'INR', account_status: 1, spend_cap: '0', amount_spent: '0' } });
      const s = await realMetaAdapter.getAdAccountSummary(TOKEN, ACT);
      expect(s.spendCap).toBeNull();
      expect(s.amountSpent).toBe(0);
    });

    it('optional fields Meta leaves out come back as unavailable, never guessed', async () => {
      answer({ body: { name: 'Only name', currency: 'INR' } });
      const s = await realMetaAdapter.getAdAccountSummary(TOKEN, ACT);
      expect(s.timezoneName).toBeUndefined();
      expect(s.accountStatus).toBeUndefined();
      expect(s.accountStatusLabel).toBe('Status not reported');
      expect(s.spendCap).toBeUndefined();
      expect(s.amountSpent).toBeUndefined();
      expect(s.unavailable).toEqual(['timezoneName', 'accountStatus', 'spendCap', 'amountSpent']);
    });

    it('a non-numeric money value is "not reported", not NaN', async () => {
      answer({ body: { name: 'A', currency: 'INR', account_status: 1, spend_cap: 'abc', amount_spent: null } });
      const s = await realMetaAdapter.getAdAccountSummary(TOKEN, ACT);
      expect(s.spendCap).toBeUndefined();
      expect(s.amountSpent).toBeUndefined();
    });

    it('when Meta refuses the full field list, it reads the basic fields and keeps Meta\'s own reason and code', async () => {
      const m = answer(
        { ok: false, body: { error: { message: `(#200) Requires ads_management. Token ${TOKEN} sent`, code: 200 } } },
        { body: { name: 'Basic', currency: 'INR', account_status: 1 } }
      );
      const s = await realMetaAdapter.getAdAccountSummary(TOKEN, ACT);
      expect(s).toMatchObject({ name: 'Basic', accountStatusLabel: 'Active', partial: { code: 200 } });
      expect(s.partial!.message).toContain('Requires ads_management');
      expect(s.partial!.message).not.toContain(TOKEN);
      expect(s.unavailable).toEqual(expect.arrayContaining(['timezoneName', 'spendCap', 'amountSpent']));
      expect(m).toHaveBeenCalledTimes(2);
      expect(decodeURIComponent((m.mock.calls[1] as [string])[0])).toContain('fields=name,account_id,currency,account_status');
    });

    it('when even the basic read fails, Meta\'s error is thrown with its code', async () => {
      answer({ ok: false, body: { error: { message: 'Invalid OAuth access token', code: 190 } } }, { ok: false, body: { error: { message: 'Invalid OAuth access token', code: 190 } } });
      await expect(realMetaAdapter.getAdAccountSummary(TOKEN, ACT)).rejects.toMatchObject({ name: 'MetaAdsError', metaCode: 190 });
    });

    it('currencies with no decimals are not divided', async () => {
      expect(minorUnitDivisor('JPY')).toBe(1);
      expect(minorUnitDivisor('INR')).toBe(100);
      expect(minorUnitDivisor(undefined)).toBe(100);
      answer({ body: { name: 'JP', currency: 'JPY', account_status: 1, spend_cap: '50000', amount_spent: '1200' } });
      expect(await realMetaAdapter.getAdAccountSummary(TOKEN, ACT)).toMatchObject({ spendCap: 50000, amountSpent: 1200 });
    });

    it('a disabled account is reported with its Meta status and reason code', async () => {
      answer({ body: { name: 'Off', currency: 'INR', account_status: 2, disable_reason: 3 } });
      expect(await realMetaAdapter.getAdAccountSummary(TOKEN, ACT)).toMatchObject({ accountStatus: 2, accountStatusLabel: 'Disabled', disableReason: 3 });
    });

    it('refuses an id that is not an ad account id, before any call is made', async () => {
      const m = answer();
      await expect(realMetaAdapter.getAdAccountSummary(TOKEN, '../me?x=1')).rejects.toBeInstanceOf(MetaAdsError);
      expect(m).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('2. GET /meta/ads/account-summary', () => {
    it('simulated mode returns the made-up summary and asks nobody', async () => {
      await connectMock();
      const res = await get('owner', '/account-summary');
      expect(res.status).toBe(200);
      expect(res.body.data.summary).toMatchObject({ currency: 'INR', timezoneName: 'Asia/Kolkata', accountStatusLabel: 'Active', spendCap: null });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('real mode: returns what Meta says through the saved login, without any token, and saves nothing', async () => {
      goLive();
      await saveReal();
      const spy = vi.spyOn(realMetaAdapter, 'getAdAccountSummary').mockResolvedValue({ id: ACT, name: 'Real Acct', currency: 'INR', accountStatus: 1, accountStatusLabel: 'Active', spendCap: 5000, amountSpent: 10, unavailable: ['timezoneName'] });
      const before = JSON.stringify((await MetaAdsConnection.findOne({ organizationId: org }))?.toObject());
      const res = await get('owner', '/account-summary');
      expect(res.status).toBe(200);
      expect(res.body.data.summary).toMatchObject({ id: ACT, spendCap: 5000, unavailable: ['timezoneName'] });
      expect(spy).toHaveBeenCalledWith(TOKEN, ACT);
      expect(JSON.stringify(res.body)).not.toContain(TOKEN);
      expect(JSON.stringify((await MetaAdsConnection.findOne({ organizationId: org }))?.toObject())).toBe(before);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('a viewer who can see campaigns may read it', async () => {
      await connectMock();
      expect((await get('viewer', '/account-summary')).status).toBe(200);
    });

    it('is refused without a login', async () => {
      expect((await request(app).get('/api/v1/meta/ads/account-summary')).status).toBe(401);
    });

    it('a Meta error is shown with Meta\'s own code and no token', async () => {
      goLive();
      await saveReal();
      vi.spyOn(realMetaAdapter, 'getAdAccountSummary').mockRejectedValue(new MetaAdsError(`(#17) User request limit reached. ${TOKEN}`, 17));
      const res = await get('owner', '/account-summary');
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('META_ADS_ACCOUNT_FAILED');
      expect(res.body.error.message).toContain('Meta error code 17');
      expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    });

    it('a login that must be reconnected, or that expired, is refused before Meta is asked', async () => {
      goLive();
      const spy = vi.spyOn(realMetaAdapter, 'getAdAccountSummary');
      await saveReal({ reconnectRequired: true });
      expect((await get('owner', '/account-summary')).body.error.code).toBe('ADS_RECONNECT_REQUIRED');
      await MetaAdsConnection.deleteMany({});
      await saveReal({ tokenExpiresAt: new Date(Date.now() - DAY) });
      expect((await get('owner', '/account-summary')).body.error.code).toBe('AD_ACCOUNT_NOT_CONNECTED');
      expect(spy).not.toHaveBeenCalled();
    });

    it('real ads switched off on the server: refused', async () => {
      env.META_ADAPTER = 'meta';
      await saveReal();
      expect((await get('owner', '/account-summary')).body.error.code).toBe('META_ADS_DISABLED');
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('3. Check Connection (POST /meta/ads/check) shows each state', () => {
    it('healthy, with a check time', async () => {
      await connectMock();
      const res = await post('owner', '/check');
      expect(res.status).toBe(200);
      expect(res.body.data.health).toMatchObject({ state: 'healthy', needsReconnect: false, missing: [] });
      expect(res.body.data.health.checkedAt).toBeTruthy();
      expect(JSON.stringify(res.body)).not.toContain('MOCK_ADS_TOKEN');
    });

    it('missing permissions: names them and asks for a reconnect', async () => {
      await connectMock();
      vi.spyOn(mockMetaAdapter, 'inspectAdsToken').mockResolvedValue({ isValid: true, scopes: ['ads_read'], expiresAt: new Date(Date.now() + 40 * DAY) } as never);
      const res = await post('owner', '/check');
      expect(res.body.data.health).toMatchObject({ state: 'missing_permissions', needsReconnect: true, missing: ['ads_management'] });
      expect(res.body.data.health.message).toContain('ads_management');
    });

    it('an expired token: shown as expired', async () => {
      await connectMock();
      vi.spyOn(mockMetaAdapter, 'inspectAdsToken').mockResolvedValue({ isValid: true, scopes: ['ads_management', 'ads_read'], expiresAt: new Date(Date.now() - DAY) } as never);
      const res = await post('owner', '/check');
      expect(res.body.data.health).toMatchObject({ state: 'expired', needsReconnect: true });
    });

    it('expiring within 7 days: shown as expiring, no forced reconnect', async () => {
      await connectMock();
      vi.spyOn(mockMetaAdapter, 'inspectAdsToken').mockResolvedValue({ isValid: true, scopes: ['ads_management', 'ads_read'], expiresAt: new Date(Date.now() + 3 * DAY) } as never);
      const res = await post('owner', '/check');
      expect(res.body.data.health.state).toBe('expiring');
      expect(res.body.data.health.needsReconnect).toBe(false);
    });

    it('a token Meta rejects: reconnect required', async () => {
      await connectMock();
      vi.spyOn(mockMetaAdapter, 'inspectAdsToken').mockResolvedValue({ isValid: false, scopes: [] } as never);
      const res = await post('owner', '/check');
      expect(res.body.data.health).toMatchObject({ state: 'reconnect_required', needsReconnect: true });
    });

    it('a Meta API error: 502 with Meta\'s message and code, nothing changed, and no token', async () => {
      await connectMock();
      const snapshot = JSON.stringify((await MetaAdsConnection.findOne({ organizationId: org }))?.toObject());
      vi.spyOn(mockMetaAdapter, 'inspectAdsToken').mockRejectedValue(new MetaAdsError('(#4) Application request limit reached', 4));
      const res = await post('owner', '/check');
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('ADS_TOKEN_CHECK_FAILED');
      expect(res.body.error.message).toContain('Nothing was changed');
      expect(res.body.error.message).toContain('Meta error code 4');
      expect(JSON.stringify(res.body)).not.toContain('MOCK_ADS_TOKEN');
      const after = (await MetaAdsConnection.findOne({ organizationId: org }))?.toObject() as any;
      expect(after.reconnectRequired).toBe(false);
      expect(after.lastError).toMatchObject({ code: 4 });
      expect(after.checkedAt?.toISOString()).toBe(JSON.parse(snapshot).checkedAt);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('4. GET /meta/ads/safety-status (read-only)', () => {
    it('defaults: nothing engaged, every spending gate off, default limits, no monthly budget', async () => {
      const res = await get('owner', '/safety-status');
      expect(res.status).toBe(200);
      const d = res.body.data;
      expect(d.gates).toMatchObject({ adapterMode: 'mock', adsEnabled: false, writesEnabled: false, activationEnabled: false, schedulerEnabled: false, allowedAccountCount: 0 });
      expect(d.dailyBudgetCap).toEqual({ amount: 5000, currency: 'INR' });
      expect(d.killSwitch.state).toBe('ok');
      expect(d.killSwitch.value.platform.engaged).toBe(false);
      expect(d.killSwitch.value.organization.engaged).toBe(false);
      expect(d.clientLimits.value).toMatchObject({ currency: 'INR', isDefault: true, dailyLimit: 500, monthlyLimit: 10000 });
      expect(d.clientLimits.value.remaining).toEqual({ today: 500, thisMonth: 10000 });
      expect(d.monthlyBudget.value).toMatchObject({ configured: false, totalMetaAds: 0, projects: [] });
      expect(d.platformLimits).toEqual({ state: 'ok', value: null });
    });

    it('Stop All Ads for this organization is shown with its reason', async () => {
      await adStopService.stopOrganization(String(org), { userId: userIds.owner }, 'Budget review');
      const d = (await get('owner', '/safety-status')).body.data;
      expect(d.killSwitch.value.organization).toMatchObject({ engaged: true, reason: 'Budget review' });
      expect(d.killSwitch.value.platform.engaged).toBe(false);
      expect(JSON.stringify(d)).not.toContain('history');
    });

    it('a platform-wide stop is shown to every client', async () => {
      await AdsKillSwitch.create({ key: 'PLATFORM', scope: 'PLATFORM', engaged: true, reason: 'Platform pause', engagedAt: new Date(), history: [] });
      const d = (await get('owner', '/safety-status')).body.data;
      expect(d.killSwitch.value.platform).toMatchObject({ engaged: true, reason: 'Platform pause' });
    });

    it('a changed client limit and the committed amount are shown', async () => {
      await adSpendLimitService.setOrganization(String(org), { userId: userIds.admin }, { dailyLimit: 800, monthlyLimit: 12000, reason: 'test' });
      const d = (await get('owner', '/safety-status')).body.data;
      expect(d.clientLimits.value).toMatchObject({ dailyLimit: 800, monthlyLimit: 12000, isDefault: false, committed: { today: 0, thisMonth: 0 } });
    });

    it('platform limits are shown to the platform admin only', async () => {
      const owner = (await get('owner', '/safety-status')).body.data;
      const admin = (await get('admin', '/safety-status')).body.data;
      expect(owner.platformLimits.value).toBeNull();
      expect(admin.platformLimits.value).toMatchObject({ currency: 'INR', dailyLimit: 2000, monthlyLimit: 30000 });
    });

    it('the monthly project budget shows what is set this month', async () => {
      const now = new Date(Date.now() + 5.5 * 3600000);
      await Budget.create({ organizationId: org, month: now.getUTCMonth() + 1, year: now.getUTCFullYear(), overallCap: 100000, currency: 'INR', projectAllocations: [
        { projectId: new Types.ObjectId(), projectName: 'Tower A', amount: 50000, metaAds: 20000 },
        { projectId: new Types.ObjectId(), projectName: 'Tower B', amount: 10000, metaAds: 0 },
      ] });
      const b = (await get('owner', '/safety-status')).body.data.monthlyBudget.value;
      expect(b).toMatchObject({ configured: true, totalMetaAds: 20000 });
      expect(b.projects).toHaveLength(1);
      expect(b.projects[0].projectName).toBe('Tower A');
    });

    it('each gate reflects its own switch, and only on/off plus a count is shown (never an account id or a secret)', async () => {
      process.env.META_ADS_ENABLED = 'true';
      process.env.META_ADS_ACTIVATION_ENABLED = '1';
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = `${ACT},act_999999999`;
      process.env.META_APP_SECRET = 'APP_SECRET_SHOULD_NEVER_BE_SHOWN';
      const res = await get('owner', '/safety-status');
      expect(res.body.data.gates).toMatchObject({ adsEnabled: true, writesEnabled: false, activationEnabled: true, schedulerEnabled: false, allowedAccountCount: 2 });
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(ACT);
      expect(text).not.toContain('APP_SECRET_SHOULD_NEVER_BE_SHOWN');
    });

    it('one part that cannot be read says so; the others still show', async () => {
      vi.spyOn(adSpendLimitService, 'status').mockRejectedValue(new Error('db down'));
      const d = (await get('owner', '/safety-status')).body.data;
      expect(d.clientLimits).toMatchObject({ state: 'unknown' });
      expect(d.clientLimits.message).toContain('spend limits');
      expect(d.killSwitch.state).toBe('ok');
      expect(d.monthlyBudget.state).toBe('ok');
    });

    it('is strictly read-only: it changes no record and calls no Meta write', async () => {
      const count = async () => [await Campaign.countDocuments(), await AdSpendLimit.countDocuments(), await AdsKillSwitch.countDocuments(), await Budget.countDocuments(), await MetaAdsConnection.countDocuments()];
      const before = await count();
      await get('owner', '/safety-status');
      await get('admin', '/safety-status');
      expect(await count()).toEqual(before);
      expect(mockMetaAdapter.calls).toEqual({ campaign: 0, adSet: 0, creative: 0, ad: 0, organic: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('is refused without a login', async () => {
      expect((await request(app).get('/api/v1/meta/ads/safety-status')).status).toBe(401);
    });
  });
});
