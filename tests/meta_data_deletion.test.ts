/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Facebook's deauthorize and data-deletion callbacks: signed requests only, leads are kept, the person's Facebook ID
 * is removed or anonymised, scheduled Reels stop, and nothing sensitive reaches the logs.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { logger } from '../src/config/logger.js';
import { env } from '../src/config/env.js';
import { Organization, Lead, MetaConnection, AuditLog, PlanItem } from '../src/models/index.js';
import { MetaAdsConnection } from '../src/models/MetaAdsConnection.js';
import { PendingMetaSelection } from '../src/models/PendingMetaSelection.js';
import { MetaDataDeletionRequest } from '../src/models/MetaDataDeletionRequest.js';
import { encryptToken } from '../src/utils/crypto.js';
import { metaConnectionService } from '../src/modules/meta/metaConnectionService.js';
import { parseSignedRequest } from '../src/modules/meta/dataDeletionService.js';

const SECRET = 'test-app-secret';
const FB_USER = '1234567890123456';
const OTHER_USER = '9999999999999999';
const PAGE_TOKEN = 'EAAB_PAGE_TOKEN_MUST_NEVER_LEAK_0123456789';
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Builds a signed_request the way Facebook does */
function signedRequest(payload: Record<string, unknown>, secret = SECRET): string {
  const body = b64url(JSON.stringify({ algorithm: 'HMAC-SHA256', issued_at: Math.floor(Date.now() / 1000), ...payload }));
  const sig = b64url(crypto.createHmac('sha256', secret).update(body).digest());
  return `${sig}.${body}`;
}

describe('Facebook data-deletion and deauthorize callbacks', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let org: Types.ObjectId;
  let otherOrg: Types.ObjectId;
  const saved: Record<string, string | undefined> = {};
  let logSpies: Array<ReturnType<typeof vi.spyOn>>;
  const logged = () => JSON.stringify(logSpies.flatMap((s) => s.mock.calls));

  const deletion = (sr: unknown) => request(app).post('/api/v1/meta-callbacks/data-deletion').type('form').send({ signed_request: sr });
  const deauth = (sr: unknown) => request(app).post('/api/v1/meta-callbacks/deauthorize').type('form').send({ signed_request: sr });

  async function seed() {
    await Promise.all([MetaConnection, MetaAdsConnection, PendingMetaSelection, MetaDataDeletionRequest, AuditLog, Lead, PlanItem].map((m: any) => m.deleteMany({})));
    await MetaConnection.create({
      organizationId: org,
      facebookUserId: FB_USER,
      facebookPage: { pageId: 'PAGE_A', pageName: 'A page', connected: true, accessToken: encryptToken(PAGE_TOKEN) },
      tokenExpiresAt: new Date(Date.now() + 86400000),
    });
    await MetaConnection.create({
      organizationId: otherOrg,
      facebookUserId: OTHER_USER,
      facebookPage: { pageId: 'PAGE_OTHER', pageName: 'Other page', connected: true, accessToken: encryptToken(PAGE_TOKEN) },
    });
    await Lead.create({ organizationId: org, name: 'Asha Verma', phone: '9876500000', source: 'META_AD', consentGiven: true, dedupeKey: 'seed-lead-1' } as any);
  }

  const reelItem = (organizationId: Types.ObjectId, pageId: string, publishStatus: string) =>
    PlanItem.create({
      organizationId, planId: new Types.ObjectId(), projectId: new Types.ObjectId(), projectName: 'P', title: `Reel ${pageId} ${publishStatus}`, type: 'REEL_9x16', channel: 'FACEBOOK',
      scheduledDate: new Date(Date.now() + 86400000), scheduledTime: '18:00', timezone: 'Asia/Kolkata', topic: 't', creativeBrief: 'b',
      approvalStatus: 'APPROVED', publishStatus, scheduledAt: new Date(Date.now() + 86400000),
      reel: { mediaId: new Types.ObjectId(), pageId, caption: 'c' },
    } as any);

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    org = (await Organization.create({ name: 'A', slug: 'a', status: 'ACTIVE' }))._id as Types.ObjectId;
    otherOrg = (await Organization.create({ name: 'O', slug: 'o', status: 'ACTIVE' }))._id as Types.ObjectId;
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    saved.META_APP_SECRET = process.env.META_APP_SECRET;
    process.env.META_APP_SECRET = SECRET;
    logSpies = (['info', 'warn', 'error', 'debug'] as const).map((l) => vi.spyOn(logger, l).mockImplementation((() => undefined) as any));
    await seed();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    logSpies.forEach((s) => s.mockRestore());
  });

  describe('signature check', () => {
    it('accepts a correctly signed request and returns who it is about', () => {
      expect(parseSignedRequest(signedRequest({ user_id: FB_USER })).userId).toBe(FB_USER);
    });
    it.each([
      ['signed with a different secret', () => signedRequest({ user_id: FB_USER }, 'wrong-secret')],
      ['missing', () => undefined],
      ['not a string', () => ({ a: 1 })],
      ['no dot', () => 'abcdef'],
      ['tampered payload', () => { const [s] = signedRequest({ user_id: FB_USER }).split('.'); return `${s}.${b64url(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: OTHER_USER }))}`; }],
      ['wrong algorithm', () => signedRequest({ user_id: FB_USER, algorithm: 'HMAC-SHA1' })],
      ['user id is not digits', () => signedRequest({ user_id: '{"$ne":1}' })],
      ['far too old (replay)', () => signedRequest({ user_id: FB_USER, issued_at: 1000 })],
    ])('refuses a request that is %s', (_name, make) => {
      expect(() => parseSignedRequest(make())).toThrow(/could not be verified/);
    });
    it('refuses everything when the app secret is not set', () => {
      const good = signedRequest({ user_id: FB_USER });
      delete process.env.META_APP_SECRET;
      expect(() => parseSignedRequest(good)).toThrow();
    });
    it('answers 400 on both endpoints for a bad signature and changes nothing', async () => {
      const bad = signedRequest({ user_id: FB_USER }, 'wrong-secret');
      expect((await deletion(bad)).status).toBe(400);
      expect((await deauth(bad)).status).toBe(400);
      expect((await deletion(undefined)).status).toBe(400);
      const conn = await MetaConnection.findOne({ organizationId: org });
      expect(conn!.facebookPage.connected).toBe(true);
      expect(conn!.facebookUserId).toBe(FB_USER);
      expect(await MetaDataDeletionRequest.countDocuments()).toBe(0);
    });
    it('needs no login (Facebook calls it directly)', async () => {
      const res = await deletion(signedRequest({ user_id: FB_USER }));
      expect(res.status).toBe(200);
    });
  });

  describe('data deletion', () => {
    it('answers in exactly the shape Meta requires: { url, confirmation_code }', async () => {
      const originalClientUrl = env.CLIENT_URL;
      (env as any).CLIENT_URL = 'https://crm.example.com';
      let res;
      try {
        res = await deletion(signedRequest({ user_id: FB_USER }));
      } finally {
        (env as any).CLIENT_URL = originalClientUrl;
      }
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['confirmation_code', 'url']);
      expect(res.body.confirmation_code).toMatch(/^[a-f0-9]{24}$/);
      expect(res.body.url).toBe(`https://crm.example.com/data-deletion?code=${res.body.confirmation_code}`);
    });

    it("removes that person's connection, tokens and Facebook user ID", async () => {
      await deletion(signedRequest({ user_id: FB_USER }));
      const conn = (await MetaConnection.findOne({ organizationId: org }))!;
      expect(conn.facebookUserId).toBeUndefined();
      expect(conn.facebookPage.accessToken).toBe('');
      expect(conn.facebookPage.connected).toBe(false);
      expect(conn.facebookPage.pageId).toBe('');
      expect(conn.reconnectRequired).toBe(true);
      expect(conn.dataDeletedAt).toBeInstanceOf(Date);
      expect(JSON.stringify(conn.toObject())).not.toContain(FB_USER);
    });

    it('does NOT delete leads (they belong to the client business)', async () => {
      await deletion(signedRequest({ user_id: FB_USER }));
      const lead = await Lead.findOne({ organizationId: org });
      expect(lead).not.toBeNull();
      expect(lead!.name).toBe('Asha Verma');
      expect(lead!.phone).toBe('9876500000');
    });

    it("does not touch another person's connection", async () => {
      await deletion(signedRequest({ user_id: FB_USER }));
      const other = (await MetaConnection.findOne({ organizationId: otherOrg }))!;
      expect(other.facebookUserId).toBe(OTHER_USER);
      expect(other.facebookPage.connected).toBe(true);
      expect(other.facebookPage.accessToken).not.toBe('');
    });

    it('removes the ads login too, and a half-finished Page choice', async () => {
      await MetaAdsConnection.create({ organizationId: org, accessToken: encryptToken('ADS_TOKEN'), accountId: 'act_1', facebookUserId: FB_USER });
      await PendingMetaSelection.create({ organizationId: org, pages: [{ id: 'P', name: 'P', accessToken: encryptToken('X') }], facebookUserId: FB_USER });
      const res = await deletion(signedRequest({ user_id: FB_USER }));
      expect(await MetaAdsConnection.countDocuments({ facebookUserId: FB_USER })).toBe(0);
      expect(await PendingMetaSelection.countDocuments({ facebookUserId: FB_USER })).toBe(0);
      const status = await request(app).get(`/api/v1/meta-callbacks/deletion-status?code=${res.body.confirmation_code}`);
      expect(status.body.data.summary).toMatchObject({ connectionsRemoved: 1, adsConnectionsRemoved: 1, pendingSelectionsRemoved: 1 });
    });

    it('replaces the Facebook ID and name with an anonymous marker in audit records, and keeps the records', async () => {
      await AuditLog.create({ organizationId: org, action: 'META_CONNECTED', resourceType: 'MetaConnection', details: { facebookUserId: FB_USER, facebookName: 'Real Person', pageId: 'PAGE_A' } });
      await AuditLog.create({ organizationId: otherOrg, action: 'META_CONNECTED', resourceType: 'MetaConnection', details: { facebookUserId: OTHER_USER } });
      await deletion(signedRequest({ user_id: FB_USER }));
      const mine = (await AuditLog.findOne({ action: 'META_CONNECTED', organizationId: org }))!;
      expect(mine.details).toMatchObject({ facebookUserId: 'ANONYMISED', facebookName: 'ANONYMISED', pageId: 'PAGE_A' });
      const theirs = (await AuditLog.findOne({ action: 'META_CONNECTED', organizationId: otherOrg }))!;
      expect(theirs.details.facebookUserId).toBe(OTHER_USER);
      // the deletion itself is recorded, with no ID in it
      const entry = (await AuditLog.findOne({ action: 'META_DATA_DELETED', organizationId: org }))!;
      expect(JSON.stringify(entry.toObject())).not.toContain(FB_USER);
    });

    it('stops Reels that were waiting to be posted on that Page, and leaves other Pages alone', async () => {
      const waiting = await reelItem(org, 'PAGE_A', 'SCHEDULED');
      const otherPage = await reelItem(otherOrg, 'PAGE_OTHER', 'SCHEDULED');
      await deletion(signedRequest({ user_id: FB_USER }));
      const w = (await PlanItem.findById(waiting._id))!;
      expect(w.publishStatus).toBe('PAUSED');
      expect((w as any).reel.lastError).toMatch(/not posted/);
      expect((await PlanItem.findById(otherPage._id))!.publishStatus).toBe('SCHEDULED');
    });

    it('for an unknown person still answers with a valid confirmation and records "nothing matched"', async () => {
      const res = await deletion(signedRequest({ user_id: '5555555555' }));
      expect(res.status).toBe(200);
      expect(res.body.confirmation_code).toMatch(/^[a-f0-9]{24}$/);
      const status = await request(app).get(`/api/v1/meta-callbacks/deletion-status?code=${res.body.confirmation_code}`);
      expect(status.status).toBe(200);
      expect(status.body.data.status).toBe('NOTHING_MATCHED');
      // nobody else was affected
      expect((await MetaConnection.findOne({ organizationId: org }))!.facebookUserId).toBe(FB_USER);
    });

    it('is safe to repeat: the second request still succeeds with its own code', async () => {
      const a = await deletion(signedRequest({ user_id: FB_USER }));
      const b = await deletion(signedRequest({ user_id: FB_USER }));
      expect(b.status).toBe(200);
      expect(b.body.confirmation_code).not.toBe(a.body.confirmation_code);
      expect(await MetaDataDeletionRequest.countDocuments()).toBe(2);
    });

    it('keeps no Facebook user ID in the request record or the logs', async () => {
      await deletion(signedRequest({ user_id: FB_USER }));
      const rec = (await MetaDataDeletionRequest.findOne())!;
      expect(JSON.stringify(rec.toObject())).not.toContain(FB_USER);
      expect(logged()).not.toContain(FB_USER);
      expect(logged()).not.toContain(PAGE_TOKEN);
      expect(logged()).not.toContain(SECRET);
    });
  });

  describe('deauthorize', () => {
    it('switches the connection off and wipes its token, keeping nothing usable', async () => {
      const res = await deauth(signedRequest({ user_id: FB_USER }));
      expect(res.status).toBe(200);
      const conn = (await MetaConnection.findOne({ organizationId: org }))!;
      expect(conn.facebookPage.connected).toBe(false);
      expect(conn.facebookPage.accessToken).toBe('');
      expect(conn.reconnectRequired).toBe(true);
      expect(conn.deauthorizedAt).toBeInstanceOf(Date);
      await expect(metaConnectionService.getDecryptedPageAccessToken(String(org))).rejects.toMatchObject({ code: 'FACEBOOK_PAGE_NOT_CONNECTED' });
    });

    it('stops scheduled Reels for that Page so nothing is posted afterwards, but not for other Pages', async () => {
      const waiting = await reelItem(org, 'PAGE_A', 'SCHEDULED');
      const alreadyDone = await reelItem(org, 'PAGE_A', 'PUBLISHED');
      const otherPage = await reelItem(otherOrg, 'PAGE_OTHER', 'SCHEDULED');
      await deauth(signedRequest({ user_id: FB_USER }));
      expect((await PlanItem.findById(waiting._id))!.publishStatus).toBe('PAUSED');
      expect((await PlanItem.findById(alreadyDone._id))!.publishStatus).toBe('PUBLISHED');
      expect((await PlanItem.findById(otherPage._id))!.publishStatus).toBe('SCHEDULED');
    });

    it('does not delete anything: the Facebook user ID, the Page and leads stay for a later reconnect', async () => {
      await deauth(signedRequest({ user_id: FB_USER }));
      const conn = (await MetaConnection.findOne({ organizationId: org }))!;
      expect(conn.facebookUserId).toBe(FB_USER);
      expect(conn.facebookPage.pageId).toBe('PAGE_A');
      expect(await Lead.countDocuments({ organizationId: org })).toBe(1);
    });

    it('turns off automatic ad starts for the client and makes the ads login unusable', async () => {
      await MetaAdsConnection.create({ organizationId: org, accessToken: encryptToken('ADS_TOKEN'), accountId: 'act_1', facebookUserId: FB_USER });
      await deauth(signedRequest({ user_id: FB_USER }));
      const ads = (await MetaAdsConnection.findOne({ organizationId: org }))!;
      expect(ads.tokenExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('for an unknown person still answers 200 and records "nothing matched"', async () => {
      expect((await deauth(signedRequest({ user_id: '5555555555' }))).status).toBe(200);
      expect((await MetaDataDeletionRequest.findOne())!.status).toBe('NOTHING_MATCHED');
      expect((await MetaConnection.findOne({ organizationId: org }))!.facebookPage.connected).toBe(true);
    });

    it('writes an audit entry without the Facebook ID', async () => {
      await deauth(signedRequest({ user_id: FB_USER }));
      const entry = (await AuditLog.findOne({ action: 'META_DEAUTHORIZED', organizationId: org }))!;
      expect(entry).not.toBeNull();
      expect(JSON.stringify(entry.toObject())).not.toContain(FB_USER);
    });
  });

  describe('status lookup', () => {
    it('answers 404 for an unknown or malformed code', async () => {
      expect((await request(app).get('/api/v1/meta-callbacks/deletion-status?code=' + 'a'.repeat(24))).status).toBe(404);
      expect((await request(app).get('/api/v1/meta-callbacks/deletion-status?code=nope')).status).toBe(404);
      expect((await request(app).get('/api/v1/meta-callbacks/deletion-status')).status).toBe(404);
    });
    it('shows what was done, never who', async () => {
      const res = await deletion(signedRequest({ user_id: FB_USER }));
      const status = await request(app).get(`/api/v1/meta-callbacks/deletion-status?code=${res.body.confirmation_code}`);
      expect(status.body.data.status).toBe('COMPLETED');
      expect(JSON.stringify(status.body)).not.toContain(FB_USER);
    });
  });

  describe('connect flow stores only the app-scoped user ID', () => {
    it('saves the ID and nothing else about the person', async () => {
      await MetaConnection.deleteMany({});
      const out = await metaConnectionService.handleCallback(String(org), 'mock-code');
      expect(out.kind).toBe('connected');
      const conn = (await MetaConnection.findOne({ organizationId: org }))!;
      expect(conn.facebookUserId).toBe('mock_fb_user_1');
      const keys = Object.keys(conn.toObject());
      expect(keys.filter((k) => /name|email|phone/i.test(k) && k !== 'facebookPage' && k !== 'adAccount' && k !== 'instagramAccount')).toEqual([]);
    });
    it('a reconnect after a deletion clears the deleted/deauthorized state', async () => {
      await MetaConnection.deleteMany({});
      await MetaConnection.create({ organizationId: org, deauthorizedAt: new Date(), dataDeletedAt: new Date(), reconnectRequired: true, facebookPage: { connected: false } });
      await metaConnectionService.handleCallback(String(org), 'mock-code');
      const conn = (await MetaConnection.findOne({ organizationId: org }))!;
      expect(conn.deauthorizedAt).toBeUndefined();
      expect(conn.dataDeletedAt).toBeUndefined();
      expect(conn.reconnectRequired).toBe(false);
      expect(conn.facebookPage.connected).toBe(true);
    });
  });
});
