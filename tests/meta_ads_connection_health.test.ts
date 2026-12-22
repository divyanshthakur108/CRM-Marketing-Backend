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
import { env } from '../src/config/env.js';
import { Organization, User, Membership, MetaAdsConnection, MetaConnection } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { realMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { MetaAdsError } from '../src/modules/meta/adapters/metaAdsError.js';
import { ADS_REQUIRED_PERMISSIONS, checkAdsPermissions, missingAdsPermissionsMessage } from '../src/modules/meta/adsPermissionCheck.js';
import { adAccountService, adsHealth } from '../src/modules/publishing/adAccountService.js';
import { decryptTokenWithFallback, encryptToken } from '../src/utils/crypto.js';
import type { IMetaAdsConnection } from '../src/models/MetaAdsConnection.js';

const DAY = 86400000;

describe('Meta Ads connection health', () => {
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

  // ---------- the rule itself ----------
  describe('the required ads permissions', () => {
    it('are exactly ads_management and ads_read', () => {
      expect([...ADS_REQUIRED_PERMISSIONS].sort()).toEqual(['ads_management', 'ads_read']);
    });
    it('are found whatever else is granted, and each is reported when missing', () => {
      expect(checkAdsPermissions(['ads_management', 'ads_read', 'business_management', 'public_profile']).missing).toEqual([]);
      expect(checkAdsPermissions(['ads_read']).missing).toEqual(['ads_management']);
      expect(checkAdsPermissions(['ads_management']).missing).toEqual(['ads_read']);
      expect(checkAdsPermissions(undefined).missing).toHaveLength(2);
      expect(checkAdsPermissions([' ads_read ', 'ads_management', 'ads_read']).missing).toEqual([]);
    });
    it('the message names each missing permission and what it is for', () => {
      const text = missingAdsPermissionsMessage(['ads_management']);
      expect(text).toContain('ads_management');
      expect(text).toContain('create and manage ads');
      expect(text).not.toContain('ads_read');
      expect(missingAdsPermissionsMessage(['ads_management', 'ads_read'])).toMatch(/ads_management.*ads_read/);
    });
  });

  // ---------- connecting ----------
  describe('connecting the ad account', () => {
    it('with both permissions and a long-lived token it is healthy, with real dates, and keeps the token encrypted', async () => {
      const res = await connect();
      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.connected).toBe(true);
      expect(data.account).toMatchObject({ id: 'act_mock_9001', currency: 'INR' });
      expect(data.health).toMatchObject({ state: 'healthy', needsReconnect: false, longLived: true, missing: [] });
      expect(data.health.granted).toEqual(expect.arrayContaining(['ads_management', 'ads_read']));
      expect(data.health.expiresInDays).toBeGreaterThanOrEqual(59);
      expect(data.health.dataAccessDaysLeft).toBeGreaterThanOrEqual(89);

      const raw = await stored();
      expect(raw!.accessToken).not.toContain('MOCK_ADS_TOKEN');
      expect(decryptTokenWithFallback(raw!.accessToken)).toMatch(/^MOCK_ADS_TOKEN_/);
      expect(JSON.stringify(res.body)).not.toContain('MOCK_ADS_TOKEN');
      expect(JSON.stringify(res.body)).not.toContain(raw!.accessToken);
    });

    it.each(['ads_management', 'ads_read'])('without %s it is refused, names it, and saves nothing', async (name) => {
      mockMetaAdapter.ads.scopes = mockMetaAdapter.ads.scopes.filter((s) => s !== name);
      const res = await connect();
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ADS_PERMISSIONS_MISSING');
      expect(res.body.error.message).toContain(name);
      expect(await MetaAdsConnection.countDocuments({})).toBe(0);
    });

    it('with neither it names both', async () => {
      mockMetaAdapter.ads.scopes = ['public_profile'];
      const res = await connect();
      expect(res.body.error.message).toMatch(/ads_management.*ads_read/);
      expect(await MetaAdsConnection.countDocuments({})).toBe(0);
    });

    it('a token Meta says is not valid is refused and nothing is saved', async () => {
      mockMetaAdapter.ads.isValid = false;
      const res = await connect();
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ADS_TOKEN_INVALID');
      expect(await MetaAdsConnection.countDocuments({})).toBe(0);
    });

    it("shows Meta's own message and error code when the token check fails", async () => {
      Object.assign(mockMetaAdapter.ads, { failAt: 'inspect', failCode: 190, failMessage: 'Error validating access token: Session has expired' });
      const res = await connect();
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('META_ADS_TOKEN_CHECK_FAILED');
      expect(res.body.error.message).toContain('Session has expired');
      expect(res.body.error.message).toContain('Meta error code 190');
      expect(await MetaAdsConnection.countDocuments({})).toBe(0);
    });

    it("shows Meta's own message and error code when the login code is refused", async () => {
      Object.assign(mockMetaAdapter.ads, { failAt: 'exchange', failCode: 100, failMessage: 'This authorization code has been used' });
      const res = await connect();
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('META_ADS_LOGIN_FAILED');
      expect(res.body.error.message).toContain('This authorization code has been used');
      expect(res.body.error.message).toContain('Meta error code 100');
    });

    it('a network failure says Meta could not be reached, with no invented error code', async () => {
      Object.assign(mockMetaAdapter.ads, { failAt: 'exchange', failNetwork: true });
      const res = await connect();
      expect(res.status).toBe(502);
      expect(res.body.error.message).toContain('could not be reached');
      expect(res.body.error.message).not.toContain('Meta error code');
    });

    it('never puts a token in an error message, even when Meta echoes one', async () => {
      Object.assign(mockMetaAdapter.ads, { failAt: 'inspect', failCode: 190, failMessage: 'Invalid OAuth access token EAABwzLixnjYBO1234567890abcdefGHIJKL.' });
      const res = await connect();
      expect(res.body.error.message).not.toContain('EAABwzLixnjYBO');
      expect(res.body.error.message).toContain('[token]');
    });

    it('when Meta refuses the allowed ad account it says why, with the account and Meta code', async () => {
      Object.assign(mockMetaAdapter.ads, { accounts: [], refused: [{ id: 'act_1899866407709556', code: 200, message: '(#200) Requires ads_management permission to access this account' }] });
      const res = await connect();
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('NO_AD_ACCOUNT');
      expect(res.body.error.message).toContain('act_1899866407709556');
      expect(res.body.error.message).toContain('Requires ads_management');
      expect(res.body.error.message).toContain('Meta error code 200');
      expect(await MetaAdsConnection.countDocuments({})).toBe(0);
    });

    it('a short-lived token still connects, and is shown as ending soon', async () => {
      Object.assign(mockMetaAdapter.ads, { longLived: false, expiresInDays: 0.05 });
      const res = await connect();
      expect(res.status).toBe(200);
      expect(res.body.data.health).toMatchObject({ state: 'expiring', longLived: false });
    });

    it('only the owner can connect; managers and viewers cannot', async () => {
      for (const who of ['manager', 'viewer']) expect((await post(who, '/callback', { code: 'x', state: 'y' })).status).toBe(403);
    });
  });

  // ---------- checking later ----------
  describe('checking the connection later', () => {
    it('stays healthy while Meta confirms both permissions', async () => {
      await connect();
      const res = await post('owner', '/check');
      expect(res.status).toBe(200);
      expect(res.body.data.health.state).toBe('healthy');
      expect(mockMetaAdapter.inspectAdsCalls).toBe(2); // once at connect, once now
    });

    it('notices a permission that was removed, says which, and asks to reconnect', async () => {
      await connect();
      mockMetaAdapter.ads.scopes = ['ads_read'];
      const res = await post('owner', '/check');
      expect(res.body.data.health).toMatchObject({ state: 'missing_permissions', needsReconnect: true, missing: ['ads_management'] });
      expect(res.body.data.health.message).toContain('ads_management');
      expect((await stored())!.reconnectRequired).toBe(true);
    });

    it('notices a revoked token and asks to reconnect', async () => {
      await connect();
      mockMetaAdapter.ads.isValid = false;
      const res = await post('owner', '/check');
      expect(res.body.data.health).toMatchObject({ state: 'reconnect_required', needsReconnect: true });
      expect(res.body.data.health.missing).toEqual([]);
    });

    it('heals when the permissions are back', async () => {
      await connect();
      mockMetaAdapter.ads.scopes = ['ads_read'];
      await post('owner', '/check');
      mockMetaAdapter.ads.scopes = ['ads_management', 'ads_read'];
      const res = await post('owner', '/check');
      expect(res.body.data.health).toMatchObject({ state: 'healthy', needsReconnect: false });
      expect((await stored())!.reconnectRequired).toBe(false);
    });

    it('when Meta cannot be reached it says so and changes nothing', async () => {
      await connect();
      Object.assign(mockMetaAdapter.ads, { failAt: 'inspect', failNetwork: true });
      const res = await post('owner', '/check');
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('ADS_TOKEN_CHECK_FAILED');
      mockMetaAdapter.resetAds();
      expect((await status()).health.state).toBe('healthy');
    });

    it("a Meta error is shown with its code and remembered, but does not switch a healthy connection off", async () => {
      await connect();
      Object.assign(mockMetaAdapter.ads, { failAt: 'inspect', failCode: 2, failMessage: 'Service temporarily unavailable' });
      const res = await post('owner', '/check');
      expect(res.status).toBe(502);
      expect(res.body.error.message).toContain('Service temporarily unavailable');
      expect(res.body.error.message).toContain('Meta error code 2');
      mockMetaAdapter.resetAds();
      const saved = await stored();
      expect(saved!.reconnectRequired).toBe(false);
      expect(saved!.lastError).toMatchObject({ code: 2 });
    });

    it('needs a connected account', async () => {
      const res = await post('owner', '/check');
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('AD_ACCOUNT_NOT_CONNECTED');
    });

    it('a saved token that cannot be read is a reconnect, not a guess', async () => {
      await connect();
      await MetaAdsConnection.updateOne({ organizationId: orgA }, { $set: { accessToken: 'not-a-real-ciphertext' } });
      const res = await post('owner', '/check');
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ADS_RECONNECT_REQUIRED');
      expect((await status()).health.needsReconnect).toBe(true);
    });

    it('only the owner can run the check', async () => {
      await connect();
      for (const who of ['manager', 'viewer']) expect((await post(who, '/check')).status).toBe(403);
    });
  });

  // ---------- reconnecting ----------
  describe('reconnecting Ads', () => {
    it('an expired connection asks to reconnect, and connecting again makes it healthy', async () => {
      await connect();
      await MetaAdsConnection.updateOne({ organizationId: orgA }, { $set: { tokenExpiresAt: new Date(Date.now() - DAY) } });
      expect((await status()).health).toMatchObject({ state: 'expired', needsReconnect: true });
      const again = await connect();
      expect(again.body.data.health).toMatchObject({ state: 'healthy', needsReconnect: false });
      expect(again.body.data.connected).toBe(true);
    });

    it('reconnecting clears an earlier "reconnect required" state and Meta error', async () => {
      await connect();
      mockMetaAdapter.ads.isValid = false;
      await post('owner', '/check');
      mockMetaAdapter.resetAds();
      const res = await connect();
      expect(res.body.data.health.state).toBe('healthy');
      const saved = await stored();
      expect(saved!.reconnectRequired).toBe(false);
      expect(saved!.lastError).toBeUndefined();
    });

    it('keeps the chosen ad account when several are shared', async () => {
      mockMetaAdapter.ads.accounts = [
        { id: 'act_one', name: 'First', currency: 'INR' },
        { id: 'act_two', name: 'Second', currency: 'INR' },
      ];
      const first = await connect();
      expect(first.body.data.connected).toBe(false);
      expect(first.body.data.choices).toHaveLength(2);
      expect((await post('owner', '/select-account', { accountId: 'act_two' })).body.data.account.id).toBe('act_two');
      const again = await connect();
      expect(again.body.data.connected).toBe(true);
      expect(again.body.data.account.id).toBe('act_two');
    });

    it('does not touch the Facebook Page connection', async () => {
      await MetaConnection.create({
        organizationId: orgA,
        facebookPage: { pageId: '111', pageName: 'Real Page', accessToken: encryptToken('PAGE_TOKEN_x'), connected: true },
        permissionCheck: { granted: ['pages_manage_posts'], missing: [], checkedAt: new Date('2026-12-22T00:00:00Z') },
      });
      const snapshot = async () => JSON.stringify((await MetaConnection.findOne({ organizationId: orgA }).select('+facebookPage.accessToken'))!.toObject());
      const before = await snapshot();
      await connect();
      await post('owner', '/check');
      mockMetaAdapter.ads.scopes = [];
      await post('owner', '/check');
      mockMetaAdapter.resetAds();
      await connect();
      await post('owner', '/disconnect');
      expect(await snapshot()).toBe(before);
    });
  });

  // ---------- later calls refuse a connection that must be reconnected ----------
  describe('using the connection', () => {
    const live = () => {
      env.META_ADAPTER = 'meta';
      process.env.META_ADS_ENABLED = 'true';
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_mock_9001';
    };
    const restore = () => {
      env.META_ADAPTER = 'mock';
      delete process.env.META_ADS_ENABLED;
      delete process.env.META_ADS_ALLOWED_ACCOUNT_IDS;
    };
    afterEach(restore);

    it('refuses to use an ads login that must be reconnected, and works when it is healthy', async () => {
      await connect();
      live();
      await expect(adAccountService.access(String(orgA))).resolves.toMatchObject({ adAccountId: 'act_mock_9001' });
      await MetaAdsConnection.updateOne({ organizationId: orgA }, { $set: { reconnectRequired: true } });
      await expect(adAccountService.access(String(orgA))).rejects.toMatchObject({ code: 'ADS_RECONNECT_REQUIRED' });
    });

    it('the check is refused while real Meta ads are switched off on the server', async () => {
      await connect();
      env.META_ADAPTER = 'meta';
      delete process.env.META_ADS_ENABLED;
      await expect(adAccountService.check(String(orgA))).rejects.toMatchObject({ code: 'META_ADS_DISABLED' });
    });
  });

  // ---------- health, worked out from what is saved ----------
  describe('token health states', () => {
    const now = new Date('2026-12-22T12:00:00Z');
    const conn = (over: Partial<IMetaAdsConnection> = {}) =>
      ({
        accountId: 'act_1',
        grantedScopes: ['ads_management', 'ads_read'],
        missingScopes: [],
        checkedAt: new Date(now.getTime() - 1000),
        tokenExpiresAt: new Date(now.getTime() + 40 * DAY),
        dataAccessExpiresAt: new Date(now.getTime() + 80 * DAY),
        reconnectRequired: false,
        ...over,
      }) as unknown as IMetaAdsConnection;

    it('not connected when there is no record', () => {
      expect(adsHealth(null, now)).toMatchObject({ state: 'not_connected', needsReconnect: false });
    });
    it('healthy when checked, valid and far from expiry', () => {
      expect(adsHealth(conn(), now)).toMatchObject({ state: 'healthy', needsReconnect: false, expiresInDays: 40, dataAccessDaysLeft: 80 });
    });
    it('expiring within 7 days (7 yes, 8 no), for the token or for data access', () => {
      expect(adsHealth(conn({ tokenExpiresAt: new Date(now.getTime() + 7 * DAY + 1000) }), now).state).toBe('expiring');
      expect(adsHealth(conn({ tokenExpiresAt: new Date(now.getTime() + 8 * DAY + 1000) }), now).state).toBe('healthy');
      expect(adsHealth(conn({ dataAccessExpiresAt: new Date(now.getTime() + 3 * DAY) }), now).message).toContain('3 day');
    });
    it('expired when the token ended, or when data access ended', () => {
      expect(adsHealth(conn({ tokenExpiresAt: new Date(now.getTime() - 1000) }), now)).toMatchObject({ state: 'expired', needsReconnect: true });
      const dataEnded = adsHealth(conn({ dataAccessExpiresAt: new Date(now.getTime() - 1000) }), now);
      expect(dataEnded).toMatchObject({ state: 'expired', needsReconnect: true });
      expect(dataEnded.message).toContain('data access');
    });
    it('missing permissions name what is missing', () => {
      const h = adsHealth(conn({ missingScopes: ['ads_read'] }), now);
      expect(h).toMatchObject({ state: 'missing_permissions', needsReconnect: true, missing: ['ads_read'] });
      expect(h.message).toContain('ads_read');
    });
    it('reconnect required keeps Meta\'s message and code', () => {
      const h = adsHealth(conn({ reconnectRequired: true, lastError: { code: 190, message: 'Session has expired', at: now } }), now);
      expect(h).toMatchObject({ state: 'reconnect_required', needsReconnect: true });
      expect(h.message).toContain('Session has expired');
      expect(h.message).toContain('Meta error code 190');
    });
    it('unknown when it was never checked, and that is not an error', () => {
      expect(adsHealth(conn({ checkedAt: undefined }), now)).toMatchObject({ state: 'unknown', needsReconnect: false });
    });
    it('a token with no expiry date from Meta is not "expiring"', () => {
      expect(adsHealth(conn({ tokenExpiresAt: undefined, dataAccessExpiresAt: undefined }), now).state).toBe('healthy');
    });
  });
});

// ---------- Part B: what the real Meta code sends ----------
describe('real Meta ads login requests (fetch replaced)', () => {
  const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body }) as Response;
  const sequence = (...answers: Array<unknown | Error>) => {
    const fetchMock = vi.fn();
    for (const a of answers) {
      if (a instanceof Error) fetchMock.mockRejectedValueOnce(a);
      else fetchMock.mockResolvedValueOnce(a);
    }
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  beforeEach(() => {
    process.env.META_APP_ID = 'APP_ID_1';
    process.env.META_APP_SECRET = 'APP_SECRET_SHOULD_NEVER_BE_IN_AN_ADDRESS';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.META_APP_ID;
    delete process.env.META_APP_SECRET;
  });

  it('swaps the login code for a token, then for a long-lived one, and uses the long-lived one', async () => {
    const f = sequence(reply({ access_token: 'SHORT_TOKEN', expires_in: 3600 }), reply({ access_token: 'LONG_TOKEN', expires_in: 5184000 }), reply({ id: 'fb_user_1' }));
    const out = await realMetaAdapter.exchangeAdsCode('CODE', 'http://localhost:5173/connections/ads-callback');
    expect(out).toMatchObject({ accessToken: 'LONG_TOKEN', longLived: true, facebookUserId: 'fb_user_1' });
    expect(out.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 59 * DAY);
    const second = new URLSearchParams(String(f.mock.calls[1][1]?.body));
    expect(second.get('grant_type')).toBe('fb_exchange_token');
    expect(second.get('fb_exchange_token')).toBe('SHORT_TOKEN');
    // the long-lived token, not the short one, is used to ask who logged in
    expect(String((f.mock.calls[2][1]?.headers as Record<string, string>).Authorization)).toContain('LONG_TOKEN');
    for (const call of f.mock.calls) expect(String(call[0])).not.toContain('APP_SECRET');
  });

  it('keeps the original token, and says it is not long-lived, when Meta refuses the exchange', async () => {
    sequence(reply({ access_token: 'SHORT_TOKEN', expires_in: 3600 }), reply({ error: { message: 'Cannot exchange', code: 190 } }, false), reply({ id: 'u' }));
    const out = await realMetaAdapter.exchangeAdsCode('CODE', 'http://x/ads-callback');
    expect(out).toMatchObject({ accessToken: 'SHORT_TOKEN', longLived: false });
    expect(out.expiresAt!.getTime()).toBeLessThan(Date.now() + DAY);
  });

  it('keeps the original token when the exchange cannot be reached', async () => {
    sequence(reply({ access_token: 'SHORT_TOKEN', expires_in: 3600 }), new Error('offline'), reply({ id: 'u' }));
    expect(await realMetaAdapter.exchangeAdsCode('CODE', 'http://x/ads-callback')).toMatchObject({ accessToken: 'SHORT_TOKEN', longLived: false });
  });

  it("throws Meta's own message and code when the login code is refused", async () => {
    sequence(reply({ error: { message: 'Code was already used', code: 100, error_subcode: 36009 } }, false));
    const err = await realMetaAdapter.exchangeAdsCode('CODE', 'http://x/ads-callback').catch((e) => e);
    expect(err).toBeInstanceOf(MetaAdsError);
    expect(err).toMatchObject({ message: 'Code was already used', metaCode: 100, metaSubcode: 36009 });
  });

  it('asks Meta about the token with the app secret in a header, never in the address, and reads the real dates and scopes', async () => {
    const expires = Math.floor(Date.now() / 1000) + 5000000;
    const dataExpires = Math.floor(Date.now() / 1000) + 7000000;
    const f = sequence(reply({ data: { is_valid: true, expires_at: expires, data_access_expires_at: dataExpires, scopes: ['ads_management', 'ads_read'] } }));
    const info = await realMetaAdapter.inspectAdsToken('USER_TOKEN');
    expect(info).toMatchObject({ isValid: true, scopes: ['ads_management', 'ads_read'] });
    expect(info.expiresAt!.getTime()).toBe(expires * 1000);
    expect(info.dataAccessExpiresAt!.getTime()).toBe(dataExpires * 1000);
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toContain('/debug_token?input_token=USER_TOKEN');
    expect(String(url)).not.toContain('APP_SECRET');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer APP_ID_1|APP_SECRET_SHOULD_NEVER_BE_IN_AN_ADDRESS');
  });

  it('treats an expiry of 0 as "no date reported", and an invalid token as invalid', async () => {
    sequence(reply({ data: { is_valid: false, expires_at: 0, scopes: [] } }));
    expect(await realMetaAdapter.inspectAdsToken('T')).toMatchObject({ isValid: false, expiresAt: undefined, dataAccessExpiresAt: undefined, scopes: [] });
  });

  it("throws Meta's own message and code when it cannot check the token", async () => {
    sequence(reply({ error: { message: 'Invalid OAuth access token', code: 190 } }, false));
    expect(await realMetaAdapter.inspectAdsToken('T').catch((e) => e)).toMatchObject({ metaCode: 190, message: 'Invalid OAuth access token' });
  });

  it("lists the accounts Meta allows and keeps Meta's reason for each it refuses", async () => {
    sequence(reply({ name: 'Realcrm Ads', currency: 'INR' }), reply({ error: { message: '(#200) Requires ads_management', code: 200 } }, false));
    const out = await realMetaAdapter.lookupAdAccounts('USER_TOKEN', ['act_1', 'act_2']);
    expect(out.found).toEqual([{ id: 'act_1', name: 'Realcrm Ads', currency: 'INR' }]);
    expect(out.refused).toEqual([{ id: 'act_2', code: 200, message: '(#200) Requires ads_management' }]);
  });

  it('a network failure is thrown, not mistaken for "Meta refused the account"', async () => {
    sequence(new Error('socket hang up'));
    await expect(realMetaAdapter.lookupAdAccounts('USER_TOKEN', ['act_1'])).rejects.toThrow('socket hang up');
  });

  it('later ads reads also carry Meta\'s error code', async () => {
    sequence(reply({ error: { message: 'Unsupported get request', code: 100 } }, false));
    expect(await realMetaAdapter.getObjectStatus('USER_TOKEN', '123').catch((e) => e)).toMatchObject({ metaCode: 100 });
  });
});
