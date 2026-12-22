/** The separate Meta Ads login, automatic activation after owner approval, and results sync. Simulated Meta only. */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Project, Creative, Campaign, Budget, MetaConnection, MetaAdsConnection } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { raiseSpendDefaults } from './helpers/spendLimitDefaults.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { signOAuthState } from '../src/modules/meta/oauthState.js';
import { encryptToken } from '../src/utils/crypto.js';
import { runAdTick } from '../src/modules/publishing/adScheduler.js';
import { env } from '../src/config/env.js';

const day = (n: number) => new Date(Date.now() + 5.5 * 3600000 + n * 86400000).toISOString().slice(0, 10);

describe('Meta Ads connection, automatic activation and results', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projectA: string;
  let creativeA: string;
  const tokens: Record<string, string> = {};

  let restoreSpendDefaults: () => void;
  beforeAll(async () => {
    restoreSpendDefaults = raiseSpendDefaults();
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'Client A', slug: 'client-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'client-b' }))._id as Types.ObjectId;
    for (const [name, organizationId, role] of [
      ['owner', orgA, 'org_owner'],
      ['manager', orgA, 'marketing_manager'],
      ['ownerB', orgB, 'org_owner'],
    ] as const) {
      const user = await User.create({ email: `${name}@example.test`, passwordHash, fullName: name });
      await Membership.create({ organizationId, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      const login = await request(app).post('/api/v1/auth/login').send({ email: `${name}@example.test`, password: 'Password123!' });
      tokens[name] = login.body.data.accessToken;
    }
  });

  afterAll(async () => {
    restoreSpendDefaults?.();
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    mockMetaAdapter.resetCallCounts();
    await Promise.all([Campaign.deleteMany({}), Creative.deleteMany({}), Project.deleteMany({}), Budget.deleteMany({}), MetaConnection.deleteMany({}), MetaAdsConnection.deleteMany({})]);
    projectA = String(
      (
        await Project.create({
          organizationId: orgA, name: 'A', slug: `a-${new Types.ObjectId()}`, category: 'RESIDENTIAL', subtype: 'Apartments', status: 'ACTIVE',
          location: { address: 'Lake Road', city: 'Chandigarh', state: 'Chandigarh', pincode: '160001' }, priceRange: { min: 1, max: 2, display: '-' },
        })
      )._id
    );
    creativeA = await makeCreative('https://cdn.example.test/ad.jpg');
    for (const offset of [0, 1]) {
      const d = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + offset, 1));
      await Budget.create({
        organizationId: orgA, month: d.getUTCMonth() + 1, year: d.getUTCFullYear(), overallCap: 100000,
        projectAllocations: [{ projectId: projectA, projectName: 'A', amount: 100000, metaAds: 100000 }],
      });
    }
  });

  const makeCreative = async (renderedAssetUrl: string) =>
    String(
      (
        await Creative.create({
          organizationId: orgA, projectId: projectA, planItemId: new Types.ObjectId(), version: 1, format: '4:5', headline: 'Homes by the lake',
          caption: 'Visit this weekend.', renderedAssetUrl, language: 'English', status: 'GENERATED', approvalStatus: 'APPROVED', factCheckPassed: true,
        })
      )._id
    );

  const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
  const ads = (who: string, path: string, body: object = {}) => request(app).post(`/api/v1/meta/ads${path}`).set(as(who)).send(body);
  const connect = async (who = 'owner') => {
    const url = (await request(app).get('/api/v1/meta/ads/connect-url').set(as(who))).body.data;
    return ads(who, '/callback', { code: 'mock-code', state: url.state });
  };
  const draft = (extra: Record<string, unknown> = {}) => ({
    projectId: projectA, creativeId: creativeA, name: 'Weekend visits', objective: 'SITE_VISIT', dailyBudget: 500,
    startDate: day(0), endDate: day(4), destinationUrl: 'https://example.test/visit', ...extra,
  });
  const approved = async (approval: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const c = (await request(app).post('/api/v1/campaigns').set(as('manager')).send(draft(extra))).body.data;
    await request(app).post(`/api/v1/campaigns/${c._id}/submit`).set(as('manager'));
    const res = await request(app).post(`/api/v1/campaigns/${c._id}/approve`).set(as('owner')).send({ revision: c.revision, ...approval });
    expect(res.status).toBe(200);
    return res.body.data;
  };

  describe('separate ads login', () => {
    it('is only for the owner', async () => {
      expect((await request(app).get('/api/v1/meta/ads/connect-url').set(as('manager'))).status).toBe(403);
      for (const path of ['/callback', '/disconnect']) expect((await ads('manager', path, { code: 'x', state: 'y' })).status).toBe(403);
    });

    it('stores the ads token encrypted, never returns it, and leaves the Reel connection alone', async () => {
      const reel = { pageId: 'REEL_PAGE', pageName: 'Reel Page', accessToken: encryptToken('REEL_TOKEN'), connected: true };
      await MetaConnection.create({ organizationId: orgA, facebookPage: reel, systemUserActive: true });
      const res = await connect();
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ connected: true, account: { currency: 'INR' } });
      expect(JSON.stringify(res.body)).not.toContain('MOCK_ADS_TOKEN');
      const stored = await MetaAdsConnection.findOne({ organizationId: orgA }).select('+accessToken');
      expect(stored!.accessToken).not.toContain('MOCK_ADS_TOKEN');
      expect((await MetaConnection.findOne({ organizationId: orgA }))!.facebookPage.toObject()).toMatchObject(reel);
    });

    it('rejects a login started for the Reel connection', async () => {
      const res = await ads('owner', '/callback', { code: 'mock-code', state: signOAuthState(String(orgA)) });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_OAUTH_STATE');
    });

    it('will not give one ad account to two clients', async () => {
      await connect();
      const res = await connect('ownerB');
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('AD_ACCOUNT_IN_USE');
      expect((await request(app).get('/api/v1/meta/ads/status').set(as('ownerB'))).body.data.connected).toBe(false);
      expect(await MetaAdsConnection.countDocuments({ organizationId: orgB })).toBe(0);
    });

    it('cannot be disconnected while a campaign is running', async () => {
      await connect();
      const c = await approved();
      await request(app).patch(`/api/v1/campaigns/${c._id}/status`).set(as('owner')).send({ status: 'ACTIVE' });
      const res = await ads('owner', '/disconnect');
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CAMPAIGNS_ACTIVE');
    });
  });

  describe('automatic activation', () => {
    const active = async (id: string) => (await Campaign.findById(id))!.status;

    it('starts an approved campaign on its start date only when the owner asked for it', async () => {
      const yes = await approved({ autoActivate: true });
      const no = await approved({}, { name: 'Manual', endDate: day(3) });
      await runAdTick();
      expect(await active(yes._id)).toBe('ACTIVE');
      expect(await active(no._id)).toBe('PAUSED');
    });

    it('waits for the start date', async () => {
      const c = await approved({ autoActivate: true }, { startDate: day(2) });
      await runAdTick();
      expect(await active(c._id)).toBe('PAUSED');
    });

    it('never restarts a campaign somebody paused', async () => {
      const c = await approved({ autoActivate: true });
      await runAdTick();
      await request(app).patch(`/api/v1/campaigns/${c._id}/status`).set(as('manager')).send({ status: 'PAUSED' });
      await runAdTick();
      expect(await active(c._id)).toBe('PAUSED');
    });

    it('does not start when the approver is no longer an owner', async () => {
      const c = await approved({ autoActivate: true });
      const user = await User.findOne({ email: 'owner@example.test' });
      await Membership.updateOne({ userId: user!._id }, { role: 'viewer' });
      try {
        await runAdTick();
      } finally {
        await Membership.updateOne({ userId: user!._id }, { role: 'org_owner' });
      }
      expect(await active(c._id)).toBe('PAUSED');
      expect((await Campaign.findById(c._id))!.autoActivate).toBe(false);
    });

    it('does not start without budget', async () => {
      const c = await approved({ autoActivate: true });
      await Budget.deleteMany({});
      await runAdTick();
      expect(await active(c._id)).toBe('PAUSED');
    });

    it('does nothing with real Meta while the switches are off', async () => {
      const c = await approved({ autoActivate: true });
      const was = env.META_ADAPTER;
      env.META_ADAPTER = 'meta';
      try {
        await runAdTick();
      } finally {
        env.META_ADAPTER = was;
      }
      expect(await active(c._id)).toBe('PAUSED');
    });
  });

  it('leaves a campaign waiting when only the connection switch is on', async () => {
    const c = (await request(app).post('/api/v1/campaigns').set(as('manager')).send(draft())).body.data;
    await request(app).post(`/api/v1/campaigns/${c._id}/submit`).set(as('manager'));
    const was = env.META_ADAPTER;
    env.META_ADAPTER = 'meta';
    process.env.META_ADS_ENABLED = 'true';
    try {
      const res = await request(app).post(`/api/v1/campaigns/${c._id}/approve`).set(as('owner')).send({ revision: c.revision });
      expect(res.status).toBe(403);
      expect(res.body.error.message).toContain('META_ADS_WRITES_ENABLED');
    } finally {
      env.META_ADAPTER = was;
      process.env.META_ADS_ENABLED = 'false';
    }
    expect((await Campaign.findById(c._id))!.approvalStatus).toBe('PENDING');
    expect(mockMetaAdapter.sent).toHaveLength(0);
  });

  describe('results and media', () => {
    it('reads spend, impressions, clicks and leads from Meta', async () => {
      const c = await approved();
      mockMetaAdapter.insights.set(c.metaCampaignId, { spend: 1234.5, impressions: 900, clicks: 40, leads: 3 });
      const res = await request(app).post(`/api/v1/campaigns/${c._id}/sync`).set(as('manager'));
      expect(res.body.data.metrics).toMatchObject({ spend: 1234.5, impressions: 900, clicks: 40, leads: 3 });
      expect(res.body.data.totalSpend).toBe(1234.5);
    });

    it('lists the creative preview with each campaign', async () => {
      await approved();
      const list = (await request(app).get('/api/v1/campaigns').set(as('manager'))).body.data;
      expect(list[0].creativeId.renderedAssetUrl).toBe('https://cdn.example.test/ad.jpg');
    });

    it('creates a video ad from a video creative', async () => {
      const video = await makeCreative('https://cdn.example.test/walkthrough.mp4');
      await approved({}, { creativeId: video, name: 'Video ad' });
      const creative = mockMetaAdapter.sent.find((s) => s.step === 'CREATIVE')!.params;
      expect(creative.videoId).toMatch(/^mock_video_/);
      expect(creative.imageUrl).toBeTruthy();
    });
  });
});
