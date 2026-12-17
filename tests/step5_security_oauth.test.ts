import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaConnection, RefreshToken } from '../src/models/index.js';
import { PendingMetaSelection } from '../src/models/PendingMetaSelection.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { decryptToken } from '../src/utils/crypto.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { RealMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { changeUserPassword, findDefaultPasswordUsers, passwordProblem } from '../src/scripts/passwordTools.js';
import { checkFacebookConfig } from '../src/scripts/checkFacebookConfig.js';

const DEFAULT_PW = 'AdminPassword123!';
const STRONG_PW = 'Tr1cky-Horse-Battery-77';

describe('Step 5: password safety, Facebook connection, isolation', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let ownerA: string;
  let ownerB: string;
  let viewerA: string;

  const login = async (email: string, password: string) =>
    request(app).post('/api/v1/auth/login').send({ email, password });
  const auth = (r: request.Test, token: string, org: Types.ObjectId) =>
    r.set('Authorization', `Bearer ${token}`).set('X-Organization-Id', org.toString());

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    mockMetaAdapter.simulatedPageCount = 1;
    await Promise.all([User, Organization, Membership, MetaConnection, RefreshToken, PendingMetaSelection].map((m) => m.deleteMany({})));
    const weak = await bcrypt.hash(DEFAULT_PW, 4);
    const strong = await bcrypt.hash(STRONG_PW, 4);
    const a = await Organization.create({ name: 'Client A', slug: 'client-a' });
    const b = await Organization.create({ name: 'Client B', slug: 'client-b' });
    orgA = a._id as Types.ObjectId;
    orgB = b._id as Types.ObjectId;
    const [uA, uB, uV] = await User.create([
      { email: 'admin@realcrm.in', passwordHash: weak, fullName: 'Admin', isPlatformAdmin: true },
      { email: 'ownerb@x.com', passwordHash: strong, fullName: 'Owner B' },
      { email: 'viewera@x.com', passwordHash: strong, fullName: 'Viewer A' },
    ]);
    const uOwnerA = await User.create({ email: 'ownera@x.com', passwordHash: weak, fullName: 'Owner A' });
    await Membership.create([
      { organizationId: orgA, userId: uOwnerA._id, role: 'org_owner', isDefault: true },
      { organizationId: orgB, userId: uB._id, role: 'org_owner', isDefault: true },
      { organizationId: orgA, userId: uV._id, role: 'viewer', isDefault: true },
    ]);
    void uA;
    ownerA = (await login('ownera@x.com', DEFAULT_PW)).body.data.accessToken;
    ownerB = (await login('ownerb@x.com', STRONG_PW)).body.data.accessToken;
    viewerA = (await login('viewera@x.com', STRONG_PW)).body.data.accessToken;
  });

  describe('1. Admin / default passwords', () => {
    it('audit lists only the e-mail of accounts still on a default password (no hashes, no passwords)', async () => {
      const found = await findDefaultPasswordUsers();
      expect(found.map((f) => f.email).sort()).toEqual(['admin@realcrm.in', 'ownera@x.com']);
      const text = JSON.stringify(found);
      expect(text).not.toMatch(/\$2[aby]\$/);
      expect(text).not.toContain(DEFAULT_PW);
      expect(found.find((f) => f.email === 'admin@realcrm.in')?.isPlatformAdmin).toBe(true);
    });

    it('refuses weak, short and default new passwords', () => {
      expect(passwordProblem('short1')).toMatch(/at least 12/);
      expect(passwordProblem('onlyletterspassword')).toMatch(/letter and one number/);
      expect(passwordProblem(DEFAULT_PW)).toMatch(/default|at least|number/);
      expect(passwordProblem('adminpassword123!')).toMatch(/default/);
      expect(passwordProblem(STRONG_PW)).toBeNull();
    });

    it('change: saves, proves the new password, ends old sessions, rejects the old password', async () => {
      const before = await login('admin@realcrm.in', DEFAULT_PW);
      expect(before.status).toBe(200);
      const oldRefresh = before.body.data.refreshToken as string;

      const r = await changeUserPassword('admin@realcrm.in', STRONG_PW);
      expect(r.verified).toBe(true);
      expect(r.sessionsEnded).toBeGreaterThanOrEqual(1);

      expect((await login('admin@realcrm.in', DEFAULT_PW)).status).toBe(401);
      expect((await login('admin@realcrm.in', STRONG_PW)).status).toBe(200);
      if (oldRefresh) {
        const refreshed = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: oldRefresh });
        expect(refreshed.status).toBe(401);
      }
      expect((await findDefaultPasswordUsers()).map((f) => f.email)).toEqual(['ownera@x.com']);
    });

    it('change: rejects a weak password and an unknown account without changing anything', async () => {
      await expect(changeUserPassword('admin@realcrm.in', 'weak')).rejects.toThrow(/at least 12/);
      await expect(changeUserPassword('nobody@x.com', STRONG_PW)).rejects.toThrow(/No account/);
      expect((await login('admin@realcrm.in', DEFAULT_PW)).status).toBe(200);
    });
  });

  describe('2. Real Facebook configuration check (no request is sent)', () => {
    const good = {
      META_ADAPTER: 'meta',
      META_APP_ID: '1147297828058829',
      META_APP_SECRET: 'x'.repeat(32),
      META_REDIRECT_URI: 'http://localhost:5173/connections/callback',
      META_LOGIN_CONFIG_ID: '1196004209602625',
      META_REEL_ALLOWED_PAGE_IDS: '1591353004055106',
      ENCRYPTION_KEY: 'k'.repeat(48),
      JWT_SECRET: 'j'.repeat(48),
    };
    it('passes a complete safe configuration and never echoes the secret', () => {
      const out = checkFacebookConfig(good);
      expect(out.every((c) => c.ok)).toBe(true);
      expect(JSON.stringify(out)).not.toContain('x'.repeat(32));
      expect(JSON.stringify(out)).not.toContain('k'.repeat(48));
    });
    it.each([
      ['META_REDIRECT_URI', { META_REDIRECT_URI: 'http://localhost:5173/connections/callback/' }],
      ['META_REDIRECT_URI', { META_REDIRECT_URI: 'http://example.com/connections/callback' }],
      ['META_APP_SECRET', { META_APP_SECRET: '' }],
      ['ENCRYPTION_KEY', { ENCRYPTION_KEY: 'realcrm_secure_token_encryption_key_32_bytes_len_2026' }],
      ['META_REEL_SCHEDULER_ENABLED', { META_REEL_SCHEDULER_ENABLED: 'true' }],
      ['META_LOGIN_CONFIG_ID', { META_LOGIN_CONFIG_ID: '' }],
    ])('flags %s', (name, over) => {
      const out = checkFacebookConfig({ ...good, ...over });
      expect(out.find((c) => c.name === name)?.ok).toBe(false);
    });
  });

  describe('3. Page choice, status, disconnect and reconnect (simulated Facebook)', () => {
    it('one shared Page connects directly and the status shows its real name, never a token', async () => {
      const res = await auth(request(app).post('/api/v1/meta/callback').send({ code: 'c1' }), ownerA, orgA);
      expect(res.status).toBe(200);
      expect(res.body.data.selectionRequired).toBeUndefined();
      expect(res.body.data.facebookPage.pageName).toBe('Apex Imperial Tower Official');
      expect(JSON.stringify(res.body)).not.toContain('EAAB_MOCK');
    });

    it('several shared Pages: nothing is connected until one is chosen; the answer lists names only', async () => {
      mockMetaAdapter.simulatedPageCount = 3;
      const res = await auth(request(app).post('/api/v1/meta/callback').send({ code: 'c2' }), ownerA, orgA);
      expect(res.status).toBe(200);
      expect(res.body.data.selectionRequired).toBe(true);
      expect(res.body.data.pages).toHaveLength(3);
      expect(JSON.stringify(res.body)).not.toContain('EAAB_MOCK');
      expect(await MetaConnection.countDocuments({ organizationId: orgA })).toBe(0);

      // tokens waiting for the choice are stored encrypted
      const pending = await PendingMetaSelection.findOne({ organizationId: orgA });
      expect(pending!.pages.every((p) => !p.accessToken.includes('EAAB_MOCK') && p.accessToken.includes(':'))).toBe(true);

      const chosen = res.body.data.pages[1] as { id: string; name: string };
      const done = await auth(request(app).post('/api/v1/meta/select-page').send({ selectionId: res.body.data.selectionId, pageId: chosen.id }), ownerA, orgA);
      expect(done.status).toBe(200);
      expect(done.body.data.facebookPage).toMatchObject({ connected: true, pageId: chosen.id, pageName: chosen.name });
      const conn = await MetaConnection.findOne({ organizationId: orgA });
      expect(decryptToken(conn!.facebookPage.accessToken!)).toContain('EAAB_MOCK_PAGE_TOKEN');
      expect(conn!.facebookPage.accessToken).not.toContain('EAAB');
      // the choice can be used only once
      const again = await auth(request(app).post('/api/v1/meta/select-page').send({ selectionId: res.body.data.selectionId, pageId: chosen.id }), ownerA, orgA);
      expect(again.status).toBe(404);
    });

    it('another client cannot finish, see or steal this client\'s Page choice', async () => {
      mockMetaAdapter.simulatedPageCount = 2;
      const res = await auth(request(app).post('/api/v1/meta/callback').send({ code: 'c3' }), ownerA, orgA);
      const steal = await auth(
        request(app).post('/api/v1/meta/select-page').send({ selectionId: res.body.data.selectionId, pageId: res.body.data.pages[0].id }),
        ownerB,
        orgB
      );
      expect(steal.status).toBe(404);
      expect(await MetaConnection.countDocuments({ organizationId: orgB })).toBe(0);
    });

    it('rejects a Page that was not shared, a bad id, and a viewer', async () => {
      mockMetaAdapter.simulatedPageCount = 2;
      const res = await auth(request(app).post('/api/v1/meta/callback').send({ code: 'c4' }), ownerA, orgA);
      const sel = res.body.data.selectionId as string;
      expect((await auth(request(app).post('/api/v1/meta/select-page').send({ selectionId: sel, pageId: 'not_shared' }), ownerA, orgA)).status).toBe(400);
      expect((await auth(request(app).post('/api/v1/meta/select-page').send({ selectionId: 'abc', pageId: 'x' }), ownerA, orgA)).status).toBe(400);
      expect((await auth(request(app).post('/api/v1/meta/select-page').send({ selectionId: sel, pageId: res.body.data.pages[0].id }), viewerA, orgA)).status).toBe(403);
    });

    it('disconnect wipes the token and Page, and reconnect works; the other client is untouched', async () => {
      await auth(request(app).post('/api/v1/meta/callback').send({ code: 'a' }), ownerA, orgA);
      await auth(request(app).post('/api/v1/meta/callback').send({ code: 'b' }), ownerB, orgB);

      const off = await auth(request(app).post('/api/v1/meta/disconnect'), ownerA, orgA);
      expect(off.status).toBe(200);
      const statusA = await auth(request(app).get('/api/v1/meta/status'), ownerA, orgA);
      expect(statusA.body.data.facebookPage.connected).toBe(false);
      expect(statusA.body.data.facebookPage.pageName).toBe('');
      const rec = await MetaConnection.findOne({ organizationId: orgA });
      expect(rec!.facebookPage.accessToken || '').toBe('');

      const statusB = await auth(request(app).get('/api/v1/meta/status'), ownerB, orgB);
      expect(statusB.body.data.facebookPage.connected).toBe(true);

      const back = await auth(request(app).post('/api/v1/meta/callback').send({ code: 'c' }), ownerA, orgA);
      expect(back.body.data.facebookPage.connected).toBe(true);
    });
  });

  describe('4. Real Facebook adapter (fetch is faked: no request leaves this computer)', () => {
    const OLD = { ...process.env };
    afterEach(() => {
      process.env = { ...OLD };
      vi.unstubAllGlobals();
    });

    it('swaps the login code for a long-lived user token, reads Pages with it, keeps the secret out of every URL', async () => {
      process.env.META_APP_ID = '1147297828058829';
      process.env.META_APP_SECRET = 'S'.repeat(32);
      process.env.META_REDIRECT_URI = 'http://localhost:5173/connections/callback';
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const body = String(init?.body ?? '');
        if (url.includes('/oauth/access_token') && body.includes('grant_type=fb_exchange_token')) return Response.json({ access_token: 'LONG_USER', expires_in: 5183944 });
        if (url.includes('/oauth/access_token')) return Response.json({ access_token: 'SHORT_USER', expires_in: 3600 });
        if (url.includes('/me/accounts')) return Response.json({ data: [{ id: '1591353004055106', name: 'Realcrm API', access_token: 'PAGE_TOKEN' }] });
        return Response.json({ data: [] });
      });
      const out = await new RealMetaAdapter().exchangeCodeForTokens('the_code');
      expect(out.pages).toEqual([{ id: '1591353004055106', name: 'Realcrm API', accessToken: 'PAGE_TOKEN' }]);
      expect(out.tokenExpiry).toBeUndefined();
      const accountsCall = calls.find((c) => c.url.includes('/me/accounts'))!;
      expect((accountsCall.init?.headers as Record<string, string>).Authorization).toBe('Bearer LONG_USER');
      expect(calls.some((c) => c.url.includes('S'.repeat(32)))).toBe(false);
      const exchange = calls.find((c) => String(c.init?.body).includes('fb_exchange_token'))!;
      expect(String(exchange.init?.body)).toContain('fb_exchange_token=SHORT_USER');
    });

    it('keeps the original token when Facebook refuses the long-lived swap', async () => {
      process.env.META_APP_ID = '1147297828058829';
      process.env.META_APP_SECRET = 'S'.repeat(32);
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const body = String(init?.body ?? '');
        if (url.includes('/oauth/access_token') && body.includes('fb_exchange_token')) return Response.json({ error: { message: 'no', code: 1 } }, { status: 400 });
        if (url.includes('/oauth/access_token')) return Response.json({ access_token: 'BUSINESS_TOKEN' });
        if (url.includes('/me/accounts')) {
          expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer BUSINESS_TOKEN');
          return Response.json({ data: [] });
        }
        return Response.json({ data: [] });
      });
      const out = await new RealMetaAdapter().exchangeCodeForTokens('code');
      expect(out.accessToken).toBe('BUSINESS_TOKEN');
    });

    it('reads the token check: expiry date, no-expiry (0) and invalid; app secret only in a header', async () => {
      process.env.META_APP_ID = '1147297828058829';
      process.env.META_APP_SECRET = 'S'.repeat(32);
      const seen: Array<{ url: string; auth: string }> = [];
      let reply: unknown = {};
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        seen.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
        return Response.json(reply);
      });
      const a = new RealMetaAdapter();
      reply = { data: { is_valid: true, expires_at: 0, scopes: ['pages_manage_posts'] } };
      expect(await a.inspectToken('PT')).toMatchObject({ isValid: true, expiresAt: undefined, scopes: ['pages_manage_posts'] });
      reply = { data: { is_valid: true, expires_at: 1800000000 } };
      expect((await a.inspectToken('PT')).expiresAt?.toISOString()).toBe(new Date(1800000000 * 1000).toISOString());
      reply = { data: { is_valid: false } };
      expect((await a.inspectToken('PT')).isValid).toBe(false);
      expect(seen[0].auth).toBe(`Bearer 1147297828058829|${'S'.repeat(32)}`);
      expect(seen.every((s) => !s.url.includes('S'.repeat(32)))).toBe(true);
      reply = { error: { message: 'bad' } };
      await expect(a.inspectToken('PT')).rejects.toThrow(/bad/);
    });

    it('login address carries the Configuration ID and the exact redirect address', async () => {
      process.env.META_APP_ID = '1147297828058829';
      process.env.META_LOGIN_CONFIG_ID = '1196004209602625';
      process.env.META_REDIRECT_URI = 'http://localhost:5173/connections/callback';
      const url = new URL(await new RealMetaAdapter().getAuthorizationUrl('STATE'));
      expect(url.searchParams.get('client_id')).toBe('1147297828058829');
      expect(url.searchParams.get('config_id')).toBe('1196004209602625');
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:5173/connections/callback');
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('scope')).toBeNull();
    });
  });
});
