/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaConnection, Project } from '../src/models/index.js';
import { PlanItem } from '../src/models/PlanItem.js';
import { Plan } from '../src/models/Plan.js';
import { Approval } from '../src/models/Approval.js';
import { ReelPublication } from '../src/models/ReelPublication.js';
import { CreativeLabProject, CreativeLabResult } from '../src/modules/creativelab/model.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { MetaAdsConnection } from '../src/models/MetaAdsConnection.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';

describe('Reel-to-ad mapping: read-only lists from Meta, checked relationships, a stored link and nothing else (simulated Meta)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let editor = '', viewer = '', boss2 = '';
  let mediaA = '', projA = '';
  const day = (n = 5) => new Date(Date.now() + n * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  afterEach(() => {
    delete process.env.APPROVAL_REQUIRE_SEPARATE_APPROVER;
  });

  const mkProject = async (org: Types.ObjectId, name: string, extra: Record<string, unknown> = {}) =>
    String(
      (
        await Project.create({
          organizationId: org, name, slug: name.toLowerCase().replace(/\W+/g, '-'), category: 'RESIDENTIAL', subtype: 'APARTMENT', status: 'DRAFT', version: 1, reraNumber: 'PBRERA-TEST-001',
          location: { address: 'a', city: 'Mohali', microMarket: 'm', state: 'Punjab', pincode: '160055' }, priceRange: { min: 1, max: 2, display: '₹1.2 Cr onwards' }, amenities: ['Clubhouse', 'Pool'], details: { bhk: 3 }, ...extra,
        })
      )._id
    );

  beforeEach(async () => {
    mockReelClient.reset();
    await Promise.all([User, Organization, Membership, MetaConnection, PlanItem, Plan, Approval, Project, ReelPublication, CreativeLabProject, CreativeLabResult].map((m) => (m as any).deleteMany({})));
    orgA = (await Organization.create({ name: 'Royal Green Developers', slug: 'rc-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Other Builders', slug: 'rc-b' }))._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgA, facebookPage: { pageId: 'PAGE_A', pageName: 'Royal Green Page', accessToken: encryptToken('FAKE'), connected: true } });
    projA = await mkProject(orgA, 'Royal Green Heights');
    const p = await CreativeLabProject.create({ name: 't', organizationId: orgA, createdBy: new Types.ObjectId() });
    mediaA = String((await CreativeLabResult.create({ projectId: p._id, title: 'tour-a', key: `org_${orgA}/creative-lab/results/tour-a.mp4`, url: '/x', filename: 'a.mp4', sizeBytes: 9, sha256: 'tour-a' }))._id);
    const hash = await bcrypt.hash('Password123!', 10);
    const mkUser = async (email: string, org: Types.ObjectId, role: string) => {
      const u = await User.create({ email, passwordHash: hash, fullName: email, isEmailVerified: true });
      await Membership.create({ organizationId: org, userId: u._id, role, isDefault: true });
      return (await request(app).post('/api/v1/auth/login').send({ email, password: 'Password123!' })).body.data.accessToken as string;
    };
    editor = await mkUser('e@a.test', orgA, 'org_owner');
    viewer = await mkUser('v@a.test', orgA, 'viewer');
    boss2 = await mkUser('b@b.test', orgB, 'org_owner');
  });

  const meta = mockMetaAdapter;
  const ACCOUNT = 'act_mock_9001';
  const camp = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Campaign ${id}`, objective: 'OUTCOME_TRAFFIC', status: 'PAUSED', effectiveStatus: 'PAUSED', dailyBudget: 500, ...extra });
  const adset = (id: string, campaignId: string, extra: Record<string, unknown> = {}) => ({
    id, campaignId, name: `Ad set ${id}`, status: 'PAUSED', optimizationGoal: 'LINK_CLICKS', dailyBudget: 500,
    placements: { automatic: false, platforms: ['facebook', 'instagram'], facebookPositions: ['feed', 'facebook_reels'], instagramPositions: ['reels'] },
    audience: { countries: ['IN'], cities: ['Mohali'], ageMin: 25, ageMax: 55, genders: ['All'], interests: ['Real estate'], customAudiences: 0 }, ...extra,
  });
  const ad = (id: string, adSetId: string, campaignId: string) => ({ id, adSetId, campaignId, name: `Ad ${id}`, status: 'PAUSED', effectiveStatus: 'PAUSED', creativeName: 'Creative' });
  const seed = () => {
    meta.ads.campaigns = [camp('1000001'), camp('1000002')] as never;
    meta.ads.adSets = [adset('2000001', '1000001'), adset('2000002', '1000001'), adset('2000003', '1000002')] as never;
    meta.ads.adList = [ad('3000001', '2000001', '1000001'), ad('3000002', '2000002', '1000001'), ad('3000003', '2000003', '1000002')] as never;
  };
  const connectAds = async (org = orgA, accountId: string | null = ACCOUNT) =>
    MetaAdsConnection.create({ organizationId: org, accessToken: encryptToken('FAKE_ADS_TOKEN'), ...(accountId ? { accountId, accountName: 'Simulated ad account', currency: 'INR' } : {}), choices: [], grantedScopes: ['ads_read', 'ads_management'], missingScopes: [] });

  beforeEach(async () => {
    await MetaAdsConnection.deleteMany({});
    meta.resetCallCounts();
    meta.browseCalls = [];
    delete process.env.META_ADS_ALLOWED_ACCOUNT_IDS;
    seed();
    await connectAds();
  });

  const get = (path: string, t = editor) => request(app).get(`/api/v1/meta/ads/${path}`).set(auth(t));
  const post = (over: Record<string, unknown> = {}, t = editor) =>
    request(app).post('/api/v1/plan-items/schedule-reel').set(auth(t)).send({ mediaId: mediaA, projectId: projA, title: 'Tour', caption: 'Tour', hashtags: [], aiGenerated: true, scheduledDate: day(), scheduledTime: '18:00', timezone: 'Asia/Kolkata', ...over });
  const chain = { campaignId: '1000001', adSetId: '2000001', adId: '3000001' };
  const put = (id: string, body: Record<string, unknown>, t = editor) => request(app).put(`/api/v1/plan-items/${id}/ad-mapping`).set(auth(t)).send(body);

  describe('lists come from Meta, read-only', () => {
    it('lists the real campaigns, and only reads', async () => {
      const res = await get('campaigns');
      expect(res.status).toBe(200);
      expect(res.body.data.account).toMatchObject({ id: ACCOUNT, currency: 'INR' });
      expect(res.body.data.campaigns.map((c: any) => c.id)).toEqual(['1000001', '1000002']);
      expect(res.body.data.campaigns[0]).toMatchObject({ objective: 'OUTCOME_TRAFFIC', dailyBudget: 500 });
      expect(meta.browseCalls).toEqual([`campaigns:${ACCOUNT}`]);
    });
    it('with nothing in the account it returns an empty list: nothing is invented', async () => {
      meta.ads.campaigns = [];
      expect((await get('campaigns')).body.data.campaigns).toEqual([]);
    });
    it('ad sets are filtered by the chosen campaign', async () => {
      expect((await get('adsets?campaignId=1000001')).body.data.adSets.map((a: any) => a.id)).toEqual(['2000001', '2000002']);
      expect((await get('adsets?campaignId=1000002')).body.data.adSets.map((a: any) => a.id)).toEqual(['2000003']);
      expect((await get('adsets?campaignId=9999999')).body.data.adSets).toEqual([]);
    });
    it('shows budget, placements and audience of an ad set', async () => {
      const a = (await get('adsets?campaignId=1000001')).body.data.adSets[0];
      expect(a.dailyBudget).toBe(500);
      expect(a.placements.platforms).toEqual(['facebook', 'instagram']);
      expect(a.audience).toMatchObject({ countries: ['IN'], ageMin: 25, ageMax: 55 });
    });
    it('ads are filtered by the chosen ad set', async () => {
      expect((await get('ads?adSetId=2000001')).body.data.ads.map((a: any) => a.id)).toEqual(['3000001']);
      expect((await get('ads?adSetId=2000003')).body.data.ads.map((a: any) => a.id)).toEqual(['3000003']);
    });
    it.each([['adsets'], ['adsets?campaignId=abc'], ['adsets?campaignId=../act_1'], ['ads'], ['ads?adSetId=12'], ['ads?adSetId=1/2/3/4/5']])('refuses a missing or malformed id (%s) and asks Meta nothing', async (path) => {
      expect((await get(path)).status).toBe(400);
      expect(meta.browseCalls).toEqual([]);
    });
    it('needs the ads login, a chosen account and an authorized account', async () => {
      await MetaAdsConnection.deleteMany({});
      expect((await get('campaigns')).body.error.code).toBe('AD_ACCOUNT_NOT_CONNECTED');
      await connectAds(orgA, null);
      expect((await get('campaigns')).body.error.code).toBe('AD_ACCOUNT_NOT_SELECTED');
      await MetaAdsConnection.deleteMany({});
      await connectAds();
      process.env.META_ADS_ALLOWED_ACCOUNT_IDS = 'act_other';
      expect((await get('campaigns')).status).toBe(403);
      expect(meta.browseCalls).toEqual([]);
    });
    it('an expired or removed login asks to reconnect', async () => {
      await MetaAdsConnection.updateOne({ organizationId: orgA }, { reconnectRequired: true });
      expect((await get('campaigns')).body.error.code).toBe('ADS_RECONNECT_REQUIRED');
    });
    it("shows only the client's own ad account: another client never sees it", async () => {
      expect((await get('campaigns', boss2)).body.error.code).toBe('AD_ACCOUNT_NOT_CONNECTED');
    });
    it('a Meta error is shown with its message and code, and the token is not in it', async () => {
      meta.ads.failAt = 'browse';
      meta.ads.failCode = 190;
      meta.ads.failMessage = 'Error validating access token: Session has expired';
      const res = await get('campaigns');
      expect(res.status).toBe(502);
      expect(res.body.error.message).toContain('Session has expired');
      expect(res.body.error.message).toContain('190');
      expect(JSON.stringify(res.body)).not.toContain('FAKE_ADS_TOKEN');
    });
    it('the viewer role can look (campaigns:read); a login is needed', async () => {
      expect((await get('campaigns', viewer)).status).toBe(200);
      expect((await request(app).get('/api/v1/meta/ads/campaigns')).status).toBe(401);
    });
  });

  describe('saving the link', () => {
    it('Organic only: no link, and the item is exactly as before', async () => {
      const res = await post({ publishingType: 'ORGANIC' });
      expect(res.status).toBe(201);
      const it = await PlanItem.findById(res.body.data._id);
      expect(it!.publishingType).toBe('ORGANIC');
      expect(it!.adMapping).toBeUndefined();
      expect(meta.browseCalls).toEqual([]);
    });
    it('Organic + Paid: stores the verified link with Meta\'s own facts, and sends nothing', async () => {
      const res = await post({ publishingType: 'ORGANIC_AND_PAID', adMapping: chain });
      expect(res.status).toBe(201);
      const it: any = await PlanItem.findById(res.body.data._id);
      expect(it.publishingType).toBe('ORGANIC_AND_PAID');
      expect(it.adMapping).toMatchObject({ adAccountId: ACCOUNT, ...chain, objective: 'OUTCOME_TRAFFIC' });
      expect(it.adMapping.snapshot.campaign.name).toBe('Campaign 1000001');
      expect(it.adMapping.snapshot.adSet.placements.platforms).toEqual(['facebook', 'instagram']);
      expect(it.adMapping.snapshot.adSet.audience.countries).toEqual(['IN']);
      expect(it.adMapping.snapshot.ad.name).toBe('Ad 3000001');
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('does not create or change anything in the ad account: only reads were made', async () => {
      await post({ publishingType: 'PAID_AD', adMapping: chain });
      expect(meta.browseCalls).toEqual([`campaigns:${ACCOUNT}`, 'adsets:1000001', 'ads:2000001']);
      // no campaign, ad set, creative, ad, post or status change was made
      expect(meta.calls).toEqual({ campaign: 0, adSet: 0, creative: 0, ad: 0, organic: 0 });
      expect(meta.sent).toEqual([]);
      expect(meta.statuses.size).toBe(0);
    });
    it('what is stored comes from Meta, not from the request (extra fields are refused)', async () => {
      const res = await post({ publishingType: 'PAID_AD', adMapping: { ...chain, name: 'Forged', dailyBudget: 1 } });
      expect(res.status).toBe(400);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });
    it.each([
      ['an ad set from another campaign', { ...chain, adSetId: '2000003' }, 'AD_SET_NOT_IN_CAMPAIGN'],
      ['an ad from another ad set', { ...chain, adId: '3000002' }, 'AD_NOT_IN_AD_SET'],
      ['a campaign that does not exist', { ...chain, campaignId: '9999999' }, 'AD_CAMPAIGN_NOT_FOUND'],
      ['an ad that does not exist', { ...chain, adId: '9999999' }, 'AD_NOT_IN_AD_SET'],
    ])('refuses %s and creates nothing', async (_n, mapping, code) => {
      const res = await post({ publishingType: 'PAID_AD', adMapping: mapping });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(code);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });
    it.each([
      ['a paid type with no link', { publishingType: 'PAID_AD' }],
      ['a paid type with a half link', { publishingType: 'ORGANIC_AND_PAID', adMapping: { campaignId: '1000001', adSetId: '2000001' } }],
      ['an organic type with a link', { publishingType: 'ORGANIC', adMapping: chain }],
      ['a link with no type', { adMapping: chain }],
      ['an unknown type', { publishingType: 'BOOSTED', adMapping: chain }],
      ['ids that are not numbers', { publishingType: 'PAID_AD', adMapping: { campaignId: 'a', adSetId: 'b', adId: 'c' } }],
    ])('refuses %s', async (_n, over) => {
      expect((await post(over)).status).toBe(400);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });
    it('with no ads login, a paid link is refused and nothing is created', async () => {
      await MetaAdsConnection.deleteMany({});
      const res = await post({ publishingType: 'PAID_AD', adMapping: chain });
      expect(res.status).toBe(422);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });
    it('another client\'s ad account is never used', async () => {
      const res = await post({ publishingType: 'PAID_AD', adMapping: chain }, boss2);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });
  });

  describe('changing the link later', () => {
    it('the campaign and ad can be changed, and each change is checked again', async () => {
      const id = (await post({ publishingType: 'ORGANIC_AND_PAID', adMapping: chain })).body.data._id;
      const ok = await put(id, { publishingType: 'ORGANIC_AND_PAID', adMapping: { campaignId: '1000002', adSetId: '2000003', adId: '3000003' } });
      expect(ok.status).toBe(200);
      const it: any = await PlanItem.findById(id);
      expect(it.adMapping).toMatchObject({ campaignId: '1000002', adSetId: '2000003', adId: '3000003' });
      expect((await put(id, { publishingType: 'ORGANIC_AND_PAID', adMapping: { campaignId: '1000002', adSetId: '2000001', adId: '3000001' } })).status).toBe(422);
      expect(String((await PlanItem.findById(id) as any).adMapping.adSetId)).toBe('2000003'); // the refused change left the saved link alone
    });
    it('the delivery type is saved with the change, and Paid Ad only can be set on an organic item', async () => {
      const id = (await post()).body.data._id;
      expect((await put(id, { publishingType: 'ORGANIC_AND_PAID', adMapping: chain })).status).toBe(200);
      expect((await PlanItem.findById(id))!.publishingType).toBe('ORGANIC_AND_PAID');
      expect((await put(id, { publishingType: 'PAID_AD', adMapping: chain })).status).toBe(200);
      expect((await PlanItem.findById(id))!.publishingType).toBe('PAID_AD');
    });
    it.each([
      ['a paid type with no link', { publishingType: 'PAID_AD' }],
      ['a paid type with a half link', { publishingType: 'ORGANIC_AND_PAID', adMapping: { campaignId: '1000001', adSetId: '2000001' } }],
      ['an organic type with a link', { publishingType: 'ORGANIC', adMapping: chain }],
      ['extra fields in the link', { publishingType: 'PAID_AD', adMapping: { ...chain, name: 'Forged' } }],
      ['extra fields beside it', { publishingType: 'ORGANIC', somethingElse: 1 }],
      ['an unknown type', { publishingType: 'BOOSTED', adMapping: chain }],
    ])('changing the link refuses %s and leaves the saved link alone', async (_n, body) => {
      const id = (await post({ publishingType: 'ORGANIC_AND_PAID', adMapping: chain })).body.data._id;
      expect((await put(id, body)).status).toBe(400);
      const it: any = await PlanItem.findById(id);
      expect(it.publishingType).toBe('ORGANIC_AND_PAID');
      expect(it.adMapping.adId).toBe('3000001');
    });
    it('switching to Organic only removes the link', async () => {
      const id = (await post({ publishingType: 'ORGANIC_AND_PAID', adMapping: chain })).body.data._id;
      expect((await put(id, { publishingType: 'ORGANIC' })).status).toBe(200);
      const it: any = await PlanItem.findById(id);
      expect(it.publishingType).toBe('ORGANIC');
      expect(it.adMapping).toBeUndefined();
    });
    it('only Reel items, only your own client, only permitted roles', async () => {
      const id = (await post()).body.data._id;
      expect((await put(id, { publishingType: 'PAID_AD', adMapping: chain }, boss2)).status).toBe(404);
      expect((await put(id, { publishingType: 'PAID_AD', adMapping: chain }, viewer)).status).toBe(403);
      expect((await put(String(new Types.ObjectId()), { publishingType: 'ORGANIC' })).status).toBe(404);
    });
  });

  describe('Paid Ad only is never published on the Page', () => {
    it('it can not be sent for approval', async () => {
      const id = (await post({ publishingType: 'PAID_AD', adMapping: chain })).body.data._id;
      const res = await request(app).post(`/api/v1/plan-items/${id}/reel/request-approval`).set(auth(editor));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PAID_ONLY_NOT_PUBLISHABLE');
      expect((await PlanItem.findById(id))!.approvalStatus).toBe('DRAFT');
      expect(await Approval.countDocuments({})).toBe(0);
    });
    it('Organic and Organic + Paid can still be sent for approval', async () => {
      for (const body of [{ publishingType: 'ORGANIC' }, { publishingType: 'ORGANIC_AND_PAID', adMapping: chain }]) {
        const id = (await post(body)).body.data._id;
        expect((await request(app).post(`/api/v1/plan-items/${id}/reel/request-approval`).set(auth(editor))).status).toBe(200);
        await PlanItem.deleteMany({}); // one video can be planned only once, so start clean for the next delivery type
      }
    });
    it('changing an approved Reel to Paid Ad only withdraws its approval so it can not be posted', async () => {
      const id = (await post({ publishingType: 'ORGANIC_AND_PAID', adMapping: chain })).body.data._id;
      await request(app).post(`/api/v1/plan-items/${id}/reel/request-approval`).set(auth(editor));
      expect((await PlanItem.findById(id))!.approvalStatus).toBe('PENDING_APPROVAL');
      expect((await put(id, { publishingType: 'PAID_AD', adMapping: chain })).status).toBe(200);
      expect((await PlanItem.findById(id))!.approvalStatus).toBe('DRAFT');
    });
    it('even if such an item were somehow approved, the scheduler refuses to post it and drops the approval', async () => {
      const { reelScheduler } = await import('../src/modules/meta/reels/reelScheduler.js');
      const id = (await post({ publishingType: 'PAID_AD', adMapping: chain })).body.data._id;
      const item = (await PlanItem.findById(id).select('+reel.mediaKey +reel.approvedHash'))!;
      await expect((reelScheduler as any).checkGates(item, new Date())).rejects.toMatchObject({ code: 'PAID_ONLY_NOT_PUBLISHABLE', opts: { dropApproval: true } });
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('the link does not change what an approver signs off', async () => {
      const { reelContentHash } = await import('../src/modules/plans/reelPlanning.js');
      const id = (await post()).body.data._id as string;
      const hash = async () => reelContentHash((await PlanItem.findById(id).select('+reel.mediaKey'))!);
      const before = await hash();
      await put(id, { publishingType: 'ORGANIC_AND_PAID', adMapping: chain });
      expect(await hash()).toBe(before);
    });
  });
});
