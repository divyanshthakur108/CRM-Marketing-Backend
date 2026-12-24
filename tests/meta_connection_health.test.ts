/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Facebook Phase 1: Instagram discovery, Page identity check, "Check connection", and the local disconnect cleanup.
 * Facebook is simulated everywhere: the adapter calls are replaced and global fetch THROWS, so a live call fails the test.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { logger } from '../src/config/logger.js';
import { Organization, User, Membership, MetaConnection } from '../src/models/index.js';
import { metaConnectionService, pageIdentityOf } from '../src/modules/meta/metaConnectionService.js';
import { RealMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { MetaGraphReadError } from '../src/modules/meta/adapters/graphReadError.js';
import { signOAuthState } from '../src/modules/meta/oauthState.js';
import { encryptToken, decryptTokenWithFallback } from '../src/utils/crypto.js';

const PAGE_TOKEN = 'FAKE_TEST_PAGE_TOKEN_do_not_use';
const PAGE_ID = '111222333444';
const FULL = ['pages_show_list', 'business_management', 'pages_read_engagement', 'pages_manage_metadata', 'pages_manage_posts', 'public_profile'];
const DAY = 24 * 3600 * 1000;

describe('Facebook Phase 1: connection health', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  const before = { adapter: env.META_ADAPTER, enc: env.ENCRYPTION_KEY };
  let fetchSpy: ReturnType<typeof vi.fn>;
  let inspect: ReturnType<typeof vi.spyOn>;
  let ig: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await MetaConnection.deleteMany({});
    env.META_ADAPTER = 'meta';
    env.ENCRYPTION_KEY = 'test-only-encryption-key-0123456789abcdef';
    fetchSpy = vi.fn(async () => {
      throw new Error('LIVE NETWORK CALL ATTEMPTED IN A TEST');
    });
    vi.stubGlobal('fetch', fetchSpy);
    inspect = vi.spyOn(RealMetaAdapter.prototype, 'inspectToken').mockResolvedValue({ isValid: true, scopes: FULL, profileId: PAGE_ID });
    ig = vi.spyOn(RealMetaAdapter.prototype, 'getLinkedInstagram').mockResolvedValue({ id: '17841400000000001', username: 'real_estate_demo' });
  });
  afterEach(() => {
    env.META_ADAPTER = before.adapter;
    env.ENCRYPTION_KEY = before.enc;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const newOrg = () => new Types.ObjectId().toString();
  const login = (pages = [{ id: PAGE_ID, name: 'Real Page', accessToken: PAGE_TOKEN }]) =>
    vi.spyOn(RealMetaAdapter.prototype, 'exchangeCodeForTokens').mockResolvedValue({ accessToken: 'USER', pages, adAccounts: [], instagramAccounts: [] } as never);
  const connect = async (org: string) => {
    login();
    return metaConnectionService.handleCallback(org, 'CODE', signOAuthState(org));
  };
  const record = (org: string) => MetaConnection.findOne({ organizationId: org });
  const facebookSays = (info: Record<string, unknown>) => inspect.mockResolvedValue({ isValid: true, scopes: FULL, profileId: PAGE_ID, ...info } as never);

  describe('pageIdentityOf', () => {
    it('verifies, detects a mismatch, and never guesses when Facebook gives no id', () => {
      expect(pageIdentityOf('123', '123')).toBe('verified');
      expect(pageIdentityOf('123', '999')).toBe('mismatch');
      expect(pageIdentityOf('123', undefined)).toBe('unavailable');
      expect(pageIdentityOf('123', '')).toBe('unavailable');
    });
  });

  describe('A. Instagram discovery', () => {
    it('saves the linked Instagram Business account (id and username) and shows it', async () => {
      const org = newOrg();
      await connect(org);
      expect(ig).toHaveBeenCalledWith(PAGE_ID, PAGE_TOKEN);
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.instagramAccount).toMatchObject({ connected: true, accountId: '17841400000000001', handle: '@real_estate_demo', discovery: 'linked' });
    });

    it('says plainly when no Instagram Business account is linked', async () => {
      ig.mockResolvedValue(null);
      const org = newOrg();
      await connect(org);
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.instagramAccount).toMatchObject({ connected: false, accountId: '', handle: '', discovery: 'not_linked' });
      expect(status.facebookPage.connected).toBe(true);
    });

    it('when Facebook refuses the lookup, the Facebook connection is still saved and the refusal is shown with its code', async () => {
      ig.mockRejectedValue(new MetaGraphReadError('(#10) Requires instagram_basic permission. Token EAAB_SECRET_LOOKING_VALUE_1234567890 was used', 10));
      const org = newOrg();
      await connect(org);
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.facebookPage.connected).toBe(true);
      expect(status.instagramAccount).toMatchObject({ connected: false, discovery: 'check_failed', discoveryErrorCode: 10 });
      expect(status.instagramAccount.discoveryError).toContain('instagram_basic');
      expect(JSON.stringify(status)).not.toContain('EAAB_SECRET_LOOKING_VALUE');
    });

    it('simulated mode keeps its made-up account and asks nobody', async () => {
      env.META_ADAPTER = 'mock';
      const org = newOrg();
      await metaConnectionService.handleCallback(org, 'CODE');
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.instagramAccount).toMatchObject({ connected: true, handle: '@apex_developments', discovery: 'linked' });
      expect(ig).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('RealMetaAdapter.getLinkedInstagram (fetch is simulated)', () => {
    const adapter = new RealMetaAdapter();
    beforeEach(() => {
      ig.mockRestore();
      process.env.META_APP_SECRET = 'test-app-secret';
    });
    const answer = (body: unknown, ok = true, status = 200) => fetchSpy.mockImplementation(async () => ({ ok, status, json: async () => body }) as Response);

    it('reads only the Instagram field, with the token in a header and never in the address', async () => {
      answer({ instagram_business_account: { id: '1784', username: 'demo' }, id: PAGE_ID });
      expect(await adapter.getLinkedInstagram(PAGE_ID, PAGE_TOKEN)).toEqual({ id: '1784', username: 'demo' });
      const [url, init] = fetchSpy.mock.calls[0] as [string, any];
      expect(url).toContain(`/${PAGE_ID}?`);
      expect(decodeURIComponent(url)).toContain('fields=instagram_business_account{id,username}');
      expect(url).toContain('appsecret_proof=');
      expect(url).not.toContain(PAGE_TOKEN);
      expect(init.headers.Authorization).toBe(`Bearer ${PAGE_TOKEN}`);
      expect(init.method).toBeUndefined(); // a plain GET
    });

    it('returns null when no Instagram account is linked', async () => {
      answer({ id: PAGE_ID });
      expect(await adapter.getLinkedInstagram(PAGE_ID, PAGE_TOKEN)).toBeNull();
    });

    it('throws Facebook\'s own error code when Facebook refuses', async () => {
      answer({ error: { message: 'Permissions error', code: 200, error_subcode: 2 } }, false, 403);
      await expect(adapter.getLinkedInstagram(PAGE_ID, PAGE_TOKEN)).rejects.toMatchObject({ name: 'MetaGraphReadError', metaCode: 200, metaSubcode: 2 });
    });

    it('refuses a Page id that is not digits, before any call is made', async () => {
      await expect(adapter.getLinkedInstagram('../me?x=1', PAGE_TOKEN)).rejects.toBeInstanceOf(MetaGraphReadError);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('B. Page identity when connecting', () => {
    it('saves a connection whose token belongs to the chosen Page, marked verified', async () => {
      const org = newOrg();
      await connect(org);
      expect((await record(org))?.pageIdentity?.status).toBe('verified');
    });

    it('refuses a token that belongs to another Page and saves nothing', async () => {
      facebookSays({ profileId: '999000999000' });
      const org = newOrg();
      login();
      await expect(metaConnectionService.handleCallback(org, 'CODE', signOAuthState(org))).rejects.toMatchObject({ code: 'PAGE_IDENTITY_MISMATCH' });
      expect(await record(org)).toBeNull();
      expect(ig).not.toHaveBeenCalled();
    });

    it('saves the connection when Facebook gives no profile id, marked unavailable (not verified)', async () => {
      facebookSays({ profileId: undefined });
      const org = newOrg();
      await connect(org);
      expect((await record(org))?.pageIdentity?.status).toBe('unavailable');
    });
  });

  describe('C. Check connection', () => {
    it('healthy: token valid, no expiry date, every permission, identity verified', async () => {
      const org = newOrg();
      await connect(org);
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('ok');
      expect(health.reconnectRequired).toBe(false);
      expect(health.neverExpires).toBe(true);
      expect(Object.values(health.checks).map((c) => c.status)).toEqual(['pass', 'pass', 'pass', 'pass']);
      const saved = await record(org);
      expect(saved?.lastHealthCheck?.state).toBe('ok');
      expect(saved?.pageIdentity?.status).toBe('verified');
      // the answer carries no token
      expect(JSON.stringify(health)).not.toContain(PAGE_TOKEN);
      // and the saved token is still readable and unchanged
      expect(decryptTokenWithFallback(saved!.facebookPage.accessToken!)).toBe(PAGE_TOKEN);
    });

    it('expired: fails and marks reconnect required', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ expiresAt: new Date(Date.now() - DAY) });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('failed');
      expect(health.checks.expiry.status).toBe('fail');
      expect(health.reconnectRequired).toBe(true);
      expect((await record(org))?.reconnectRequired).toBe(true);
      expect((await metaConnectionService.getConnectionStatus(org)).reelPermissions.ready).toBe(false);
    });

    it('expiring within 7 days: warns, no reconnect forced', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ expiresAt: new Date(Date.now() + 3 * DAY) });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('warning');
      expect(health.checks.expiry.status).toBe('warn');
      expect(health.reconnectRequired).toBe(false);
      expect((await record(org))?.tokenExpiresAt).toBeTruthy();
    });

    it('revoked (Facebook says the token is not valid): fails, reconnect required, permissions cleared', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ isValid: false, scopes: [] });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('failed');
      expect(health.checks.token.status).toBe('fail');
      expect(health.reconnectRequired).toBe(true);
      const saved = await record(org);
      expect(saved?.reconnectRequired).toBe(true);
      expect(saved?.permissionCheck?.granted).toEqual([]);
      expect(saved?.permissionCheck?.missing).toHaveLength(3);
    });

    it('missing permission: warns, names it, does not force a reconnect, and the connection is not ready for Reels', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ scopes: FULL.filter((s) => s !== 'pages_manage_posts') });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('warning');
      expect(health.missingPermissions).toEqual(['pages_manage_posts']);
      expect(health.checks.permissions.message).toContain('pages_manage_posts');
      expect(health.reconnectRequired).toBe(false);
      expect((await metaConnectionService.getConnectionStatus(org)).reelPermissions.ready).toBe(false);
    });

    it('mismatched Page: fails and marks reconnect required', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ profileId: '555666777888' });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('failed');
      expect(health.checks.identity.status).toBe('fail');
      expect(health.reconnectRequired).toBe(true);
      const saved = await record(org);
      expect(saved?.pageIdentity?.status).toBe('mismatch');
      expect(saved?.reconnectRequired).toBe(true);
    });

    it('identity not reported: warns and does not force a reconnect', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ profileId: undefined });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('warning');
      expect(health.checks.identity.status).toBe('warn');
      expect(health.reconnectRequired).toBe(false);
    });

    it('a healthy answer lifts an earlier "reconnect required" flag', async () => {
      const org = newOrg();
      await connect(org);
      await MetaConnection.updateOne({ organizationId: org }, { $set: { reconnectRequired: true } });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('ok');
      expect((await record(org))?.reconnectRequired).toBe(false);
    });

    it('when Facebook cannot be reached, it says so and changes nothing', async () => {
      const org = newOrg();
      await connect(org);
      const snapshot = JSON.stringify((await record(org))?.toObject());
      inspect.mockRejectedValue(new Error('network down'));
      await expect(metaConnectionService.checkConnection(org)).rejects.toMatchObject({ code: 'TOKEN_CHECK_FAILED' });
      expect(JSON.stringify((await record(org))?.toObject())).toBe(snapshot);
    });

    it('an unreadable saved token fails safely and marks reconnect required', async () => {
      const org = newOrg();
      await connect(org);
      await MetaConnection.updateOne({ organizationId: org }, { $set: { 'facebookPage.accessToken': 'not:a:token' } });
      const health = await metaConnectionService.checkConnection(org);
      expect(health.state).toBe('failed');
      expect(health.reconnectRequired).toBe(true);
      expect((await record(org))?.reconnectRequired).toBe(true);
    });

    it('refuses when no Page is connected', async () => {
      await expect(metaConnectionService.checkConnection(newOrg())).rejects.toMatchObject({ code: 'META_PAGE_NOT_CONNECTED' });
    });

    it('two simultaneous checks ask Facebook once and get the same answer', async () => {
      const org = newOrg();
      await connect(org);
      inspect.mockClear();
      let release: () => void = () => undefined;
      inspect.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ isValid: true, scopes: FULL, profileId: PAGE_ID } as never); }));
      const a = metaConnectionService.checkConnection(org);
      const b = metaConnectionService.checkConnection(org);
      await new Promise((r) => setTimeout(r, 20));
      release();
      const [ra, rb] = await Promise.all([a, b]);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(rb).toBe(ra);
      // and the next check, after the first finished, runs normally
      facebookSays({});
      await metaConnectionService.checkConnection(org);
      expect(inspect).toHaveBeenCalledTimes(2);
    });

    it('one client\'s check never touches another client\'s connection', async () => {
      const orgA = newOrg();
      const orgB = newOrg();
      await connect(orgA);
      await connect(orgB);
      facebookSays({ isValid: false });
      await metaConnectionService.checkConnection(orgA);
      expect((await record(orgA))?.reconnectRequired).toBe(true);
      expect((await record(orgB))?.reconnectRequired).toBe(false);
    });

    it('never calls Facebook directly and logs no token', async () => {
      const spies = (['info', 'warn', 'error', 'debug'] as const).map((l) => vi.spyOn(logger as any, l));
      const org = newOrg();
      await connect(org);
      facebookSays({ isValid: false });
      await metaConnectionService.checkConnection(org);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(PAGE_TOKEN);
    });
  });

  describe('D. Disconnect cleanup (local only)', () => {
    it('clears the stale check, expiry, reconnect flag, identity and Instagram lookup, and sends nothing to Facebook', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ expiresAt: new Date(Date.now() + 3 * DAY) });
      await metaConnectionService.checkConnection(org);
      await MetaConnection.updateOne({ organizationId: org }, { $set: { reconnectRequired: true } });
      inspect.mockClear();
      ig.mockClear();

      await metaConnectionService.disconnect(org);

      const saved = (await record(org))!.toObject() as any;
      expect(saved.facebookPage).toMatchObject({ connected: false, accessToken: '', pageId: '', pageName: '' });
      expect(saved.permissionCheck).toBeUndefined();
      expect(saved.tokenExpiresAt).toBeUndefined();
      expect(saved.reconnectRequired).toBe(false);
      expect(saved.pageIdentity).toBeUndefined();
      expect(saved.lastHealthCheck).toBeUndefined();
      expect(saved.instagramAccount.connected).toBe(false);
      expect(saved.instagramAccount.discovery).toBeUndefined();
      expect(saved.systemUserActive).toBe(false);
      // local only: nothing was asked of or sent to Facebook (no revoke)
      expect(inspect).not.toHaveBeenCalled();
      expect(ig).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.connected).toBe(false);
      expect(status.reconnectRequired).toBe(false);
      expect(status.tokenExpired).toBe(false);
    });

    it('a new connection after disconnecting starts clean', async () => {
      const org = newOrg();
      await connect(org);
      facebookSays({ isValid: false });
      await metaConnectionService.checkConnection(org);
      await metaConnectionService.disconnect(org);
      facebookSays({});
      await connect(org);
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reconnectRequired).toBe(false);
      expect(status.lastHealthCheck).toBeUndefined();
      expect(status.reelPermissions.ready).toBe(true);
    });
  });

  describe('API', () => {
    let org: Types.ObjectId;
    let ownerToken = '';
    let viewerToken = '';
    const headers = (t: string) => ({ Authorization: `Bearer ${t}`, 'X-Organization-Id': String(org) });

    beforeAll(async () => {
      org = (await Organization.create({ name: 'Health Co', slug: 'health-co', status: 'ACTIVE' }))._id as Types.ObjectId;
      const hash = await bcrypt.hash('Password123!', 10);
      for (const [who, role] of [['owner', 'org_owner'], ['viewer', 'viewer']] as const) {
        const u = await User.create({ email: `${who}@health.test`, passwordHash: hash, fullName: who, isEmailVerified: true });
        await Membership.create({ organizationId: org, userId: u._id, role, status: 'ACTIVE', isDefault: true });
      }
      const log = async (who: string) => (await request(app).post('/api/v1/auth/login').send({ email: `${who}@health.test`, password: 'Password123!' })).body.data.accessToken as string;
      ownerToken = await log('owner');
      viewerToken = await log('viewer');
    });
    const connectApi = async () => {
      await MetaConnection.deleteMany({ organizationId: org });
      login();
      await metaConnectionService.handleCallback(String(org), 'CODE', signOAuthState(String(org)));
    };

    it('POST /meta/check-connection answers with the result and never a token', async () => {
      await connectApi();
      const res = await request(app).post('/api/v1/meta/check-connection').set(headers(ownerToken));
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ state: 'ok', reconnectRequired: false, neverExpires: true });
      expect(res.body.data.checks.identity.status).toBe('pass');
      expect(JSON.stringify(res.body)).not.toContain(PAGE_TOKEN);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('reports a revoked connection as a failed check (200) and the status then says reconnect', async () => {
      await connectApi();
      facebookSays({ isValid: false });
      const res = await request(app).post('/api/v1/meta/check-connection').set(headers(ownerToken));
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ state: 'failed', reconnectRequired: true });
      const status = await request(app).get('/api/v1/meta/status').set(headers(ownerToken));
      expect(status.body.data.reconnectRequired).toBe(true);
      expect(status.body.data.lastHealthCheck.state).toBe('failed');
      expect(JSON.stringify(status.body)).not.toContain(PAGE_TOKEN);
    });

    it('answers 502 with a clear message when Facebook cannot be reached', async () => {
      await connectApi();
      inspect.mockRejectedValue(new Error('network down'));
      const res = await request(app).post('/api/v1/meta/check-connection').set(headers(ownerToken));
      expect(res.status).toBe(502);
      expect(res.body.error?.code ?? res.body.code).toBe('TOKEN_CHECK_FAILED');
    });

    it('answers 422 when no Page is connected', async () => {
      await MetaConnection.deleteMany({ organizationId: org });
      const res = await request(app).post('/api/v1/meta/check-connection').set(headers(ownerToken));
      expect(res.status).toBe(422);
    });

    it('is refused without a login and for a role that cannot connect accounts', async () => {
      await connectApi();
      expect((await request(app).post('/api/v1/meta/check-connection')).status).toBe(401);
      expect((await request(app).post('/api/v1/meta/check-connection').set(headers(viewerToken))).status).toBe(403);
    });

    it('GET /meta/status shows the Instagram account and the saved identity without any token', async () => {
      await connectApi();
      const res = await request(app).get('/api/v1/meta/status').set(headers(ownerToken));
      expect(res.status).toBe(200);
      expect(res.body.data.instagramAccount).toMatchObject({ connected: true, handle: '@real_estate_demo', discovery: 'linked' });
      expect(res.body.data.pageIdentity.status).toBe('verified');
      expect(JSON.stringify(res.body)).not.toContain(PAGE_TOKEN);
      expect(JSON.stringify(res.body)).not.toContain(encryptToken('x').slice(0, 4) + 'zzzz');
    });
  });
});
