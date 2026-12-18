/** Meta ads, phase 1: who may spend, budget limits, real status sync, client isolation. Simulated Meta only. */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Project, Creative, Campaign, Budget, MetaConnection, AuditLog } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { env } from '../src/config/env.js';

const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe('Meta ads phase 1', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projectA: string;
  let creativeA: string;
  let creativeB: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'Client A', slug: 'client-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'client-b' }))._id as Types.ObjectId;
    const people: Array<[string, Types.ObjectId, string]> = [
      ['owner', orgA, 'org_owner'],
      ['manager', orgA, 'marketing_manager'],
      ['viewer', orgA, 'viewer'],
      ['approver', orgA, 'client_approver'],
      ['ownerB', orgB, 'org_owner'],
    ];
    for (const [name, organizationId, role] of people) {
      const user = await User.create({ email: `${name}@example.test`, passwordHash, fullName: `Person ${name}` });
      await Membership.create({ organizationId, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      const login = await request(app).post('/api/v1/auth/login').send({ email: `${name}@example.test`, password: 'Password123!' });
      tokens[name] = login.body.data.accessToken;
    }
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  const makeCreative = async (organizationId: Types.ObjectId, projectId: string | Types.ObjectId) =>
    String(
      (
        await Creative.create({
          organizationId,
          projectId,
          planItemId: new Types.ObjectId(),
          version: 1,
          format: '4:5',
          headline: 'Homes by the lake',
          caption: 'Visit the show flat this weekend.',
          renderedAssetUrl: 'https://cdn.example.test/ad.jpg',
          language: 'English',
          status: 'GENERATED',
          approvalStatus: 'APPROVED',
          factCheckPassed: true,
        })
      )._id
    );

  const makeProject = async (organizationId: Types.ObjectId, slug: string) =>
    String(
      (
        await Project.create({
          organizationId,
          name: `Project ${slug}`,
          slug,
          category: 'RESIDENTIAL',
          subtype: 'Apartments',
          status: 'ACTIVE',
          location: { address: 'Lake Road', city: 'Chandigarh', state: 'Chandigarh', pincode: '160001' },
          priceRange: { min: 1, max: 2, display: '-' },
        })
      )._id
    );

  const setBudget = async (amount: number) => {
    await Budget.deleteMany({});
    for (const offset of [0, 1, 2]) {
      const d = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + offset, 1));
      await Budget.create({
        organizationId: orgA,
        month: d.getUTCMonth() + 1,
        year: d.getUTCFullYear(),
        overallCap: amount,
        projectAllocations: [{ projectId: projectA, projectName: 'A', amount, metaAds: amount }],
      });
    }
  };

  beforeEach(async () => {
    mockMetaAdapter.resetCallCounts();
    await Promise.all([Campaign.deleteMany({}), Creative.deleteMany({}), Project.deleteMany({}), MetaConnection.deleteMany({}), AuditLog.deleteMany({})]);
    projectA = await makeProject(orgA, `a-${new Types.ObjectId()}`);
    creativeA = await makeCreative(orgA, projectA);
    creativeB = await makeCreative(orgB, await makeProject(orgB, `b-${new Types.ObjectId()}`));
    await setBudget(100000);
  });

  afterEach(() => mockMetaAdapter.resetCallCounts());

  const draft = (extra: Record<string, unknown> = {}) => ({
    projectId: projectA,
    creativeId: creativeA,
    name: 'Weekend visits',
    objective: 'SITE_VISIT',
    dailyBudget: 500,
    startDate: day(1),
    endDate: day(5),
    destinationUrl: 'https://example.test/visit',
    locations: { countries: ['IN'] },
    ...extra,
  });
  const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
  const post = (who: string, url: string, body: object = {}) => request(app).post(`/api/v1/campaigns${url}`).set(as(who)).send(body);
  const setStatus = (who: string, id: string, status: string) => request(app).patch(`/api/v1/campaigns/${id}/status`).set(as(who)).send({ status });
  const prepare = async (extra: Record<string, unknown> = {}, who = 'manager') => (await post(who, '', draft(extra))).body.data;
  const approved = async () => {
    const c = await prepare();
    await post('manager', `/${c._id}/submit`);
    const res = await post('owner', `/${c._id}/approve`, { revision: c.revision });
    expect(res.status).toBe(200);
    return res.body.data;
  };
  const metaCalls = () => Object.values(mockMetaAdapter.calls).reduce((a, b) => a + b, 0);

  it('lets a manager prepare and submit without anything reaching Meta', async () => {
    const res = await post('manager', '', draft());
    expect(res.status).toBe(201);
    expect(res.body.data.approvalStatus).toBe('DRAFT');
    const sub = await post('manager', `/${res.body.data._id}/submit`);
    expect(sub.body.data.approvalStatus).toBe('PENDING');
    expect(metaCalls()).toBe(0);
  });

  it('lets only the owner approve, activate or retry', async () => {
    const c = await prepare();
    await post('manager', `/${c._id}/submit`);
    for (const who of ['manager', 'viewer', 'approver']) {
      expect((await post(who, `/${c._id}/approve`, { revision: c.revision })).status).toBe(403);
      expect((await setStatus(who, c._id, 'ACTIVE')).status).toBe(403);
      expect((await post(who, `/${c._id}/resume`)).status).toBe(403);
    }
    expect(metaCalls()).toBe(0);
  });

  it('creates everything paused on approval and records who did it', async () => {
    const c = await approved();
    expect(c.status).toBe('PAUSED');
    expect(c.completedSteps).toEqual(['CAMPAIGN', 'AD_SET', 'CREATIVE', 'AD']);
    expect(mockMetaAdapter.sent.filter((s) => 'status' in s.params).every((s) => s.params.status === 'PAUSED')).toBe(true);
    const campaign = mockMetaAdapter.sent.find((s) => s.step === 'CAMPAIGN')!.params;
    expect(campaign).toMatchObject({ objective: 'OUTCOME_TRAFFIC', specialAdCategories: ['HOUSING'], countries: ['IN'] });
    const adSet = mockMetaAdapter.sent.find((s) => s.step === 'AD_SET')!.params;
    expect(adSet).toMatchObject({ dailyBudget: 500, optimizationGoal: 'LINK_CLICKS', billingEvent: 'IMPRESSIONS' });
    expect(adSet.endTime).toBeTruthy();
    const actions = (await AuditLog.find({ resourceId: c._id })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['AD_PREPARED', 'AD_SUBMITTED', 'AD_APPROVED']));
  });

  it('refuses to activate a campaign that was never approved', async () => {
    const c = await prepare();
    const res = await setStatus('owner', c._id, 'ACTIVE');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_APPROVED');
  });

  it('refuses approval of a version the owner has not seen', async () => {
    const c = await prepare();
    await post('manager', `/${c._id}/submit`);
    await request(app).patch(`/api/v1/campaigns/${c._id}`).set(as('manager')).send(draft({ dailyBudget: 4000 }));
    await post('manager', `/${c._id}/submit`);
    const res = await post('owner', `/${c._id}/approve`, { revision: c.revision });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CAMPAIGN_CHANGED');
    expect(metaCalls()).toBe(0);
  });

  it('activates and pauses the real Meta objects and stores what Meta answers', async () => {
    const c = await approved();
    const on = await setStatus('owner', c._id, 'ACTIVE');
    expect(on.status).toBe(200);
    expect(on.body.data.status).toBe('ACTIVE');
    expect(mockMetaAdapter.statuses.get(c.metaCampaignId)).toBe('ACTIVE');
    expect(mockMetaAdapter.statuses.get(c.metaAdSetId)).toBe('ACTIVE');
    expect(mockMetaAdapter.statuses.get(c.metaAdId)).toBe('ACTIVE');
    const off = await setStatus('manager', c._id, 'PAUSED');
    expect(off.status).toBe(200);
    expect(mockMetaAdapter.statuses.get(c.metaCampaignId)).toBe('PAUSED');
  });

  it('does not claim "paused" when Meta did not confirm it', async () => {
    const c = await approved();
    await setStatus('owner', c._id, 'ACTIVE');
    mockMetaAdapter.setSimulatedFailure('STATUS');
    const res = await setStatus('owner', c._id, 'PAUSED');
    expect(res.status).toBe(502);
    expect((await Campaign.findById(c._id))!.status).toBe('ACTIVE');
  });

  it('leaves the campaign paused when activation fails part way', async () => {
    const c = await approved();
    mockMetaAdapter.setSimulatedFailure('STATUS');
    expect((await setStatus('owner', c._id, 'ACTIVE')).status).toBe(502);
    expect((await Campaign.findById(c._id))!.status).toBe('PAUSED');
    expect(mockMetaAdapter.statuses.get(c.metaCampaignId)).toBe('PAUSED');
  });

  it('picks up a change made in Ads Manager when synced', async () => {
    const c = await approved();
    mockMetaAdapter.statuses.set(c.metaCampaignId, 'ACTIVE');
    const res = await post('manager', `/${c._id}/sync`);
    expect(res.body.data.status).toBe('ACTIVE');
  });

  it('refuses to spend without a budget or above it', async () => {
    const c = await prepare({ dailyBudget: 3000 }); // 5 days = 15000
    await post('manager', `/${c._id}/submit`);
    await setBudget(10000);
    let res = await post('owner', `/${c._id}/approve`, { revision: c.revision });
    expect(res.body.error.code).toBe('BUDGET_CAP_EXCEEDED');
    await Budget.deleteMany({});
    res = await post('owner', `/${c._id}/approve`, { revision: c.revision });
    expect(res.body.error.code).toBe('BUDGET_REQUIRED');
    expect(metaCalls()).toBe(0);
  });

  it('counts other approved campaigns against the same budget', async () => {
    await setBudget(4000);
    // both inside next month, so the month boundary cannot split them
    const next = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));
    const on = (d: number) => `${next.toISOString().slice(0, 8)}${d}`;
    const first = await prepare({ startDate: on(10), endDate: on(14) }); // 500 x 5 = 2500
    await post('manager', `/${first._id}/submit`);
    expect((await post('owner', `/${first._id}/approve`, { revision: first.revision })).status).toBe(200);
    const c = await prepare({ name: 'Second', startDate: on(11), endDate: on(15) });
    await post('manager', `/${c._id}/submit`);
    const res = await post('owner', `/${c._id}/approve`, { revision: c.revision });
    expect(res.body.error.code).toBe('BUDGET_CAP_EXCEEDED');
  });

  it('rejects unsafe settings', async () => {
    const bad: Array<Record<string, unknown>> = [
      { dailyBudget: 0 },
      { dailyBudget: 1000000 },
      { startDate: day(-3), endDate: day(-1) },
      { endDate: undefined },
      { destinationUrl: 'http://example.test' },
      { objective: 'CONVERSIONS' },
      { objective: 'LEAD_GEN' },
      { locations: { countries: ['IN'], cities: [{ key: '1', radiusKm: 10 }] } },
      { targeting: { minAge: 30 } },
      { targeting: { genders: ['MALE'] } },
      { targeting: { interests: ['x'] } },
      { targeting: { zipCodes: ['160001'] } },
    ];
    for (const extra of bad) {
      const res = await post('manager', '', draft(extra));
      expect([extra, res.status]).toEqual([extra, 422]);
    }
  });

  it('accepts a city with a lawful radius', async () => {
    const c = await prepare({ locations: { countries: ['IN'], cities: [{ key: '1017', name: 'Chandigarh', radiusKm: 25 }] } });
    expect(c.locations.cities[0].radiusKm).toBe(25);
  });

  it('does not create the same campaign twice', async () => {
    await prepare();
    const again = await post('manager', '', draft());
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('DUPLICATE_CAMPAIGN');
  });

  it('pushes to Meta once even if approve is pressed twice together', async () => {
    const c = await prepare();
    await post('manager', `/${c._id}/submit`);
    await Promise.all([1, 2].map(() => post('owner', `/${c._id}/approve`, { revision: c.revision })));
    expect(mockMetaAdapter.calls.campaign).toBe(1);
  });

  it('keeps clients apart', async () => {
    const c = await approved();
    expect((await setStatus('ownerB', c._id, 'ACTIVE')).status).toBe(404);
    for (const url of [`/${c._id}/approve`, `/${c._id}/submit`, `/${c._id}/sync`, `/${c._id}/resume`]) {
      expect((await post('ownerB', url, { revision: c.revision })).status).toBe(404);
    }
    expect((await post('manager', '', draft({ creativeId: creativeB }))).status).toBe(404);
    expect((await request(app).get('/api/v1/campaigns').set(as('ownerB'))).body.data).toHaveLength(0);
  });

  it('keeps the old deploy call from skipping the owner', async () => {
    const res = await post('manager', '/deploy', draft());
    expect(res.status).toBe(201);
    expect(res.body.data.approvalStatus).toBe('PENDING');
    expect(metaCalls()).toBe(0);
  });

  it('sends nothing to real Meta until the server owner switches ads on', async () => {
    const c = await prepare();
    await post('manager', `/${c._id}/submit`);
    const was = env.META_ADAPTER;
    env.META_ADAPTER = 'meta';
    try {
      const res = await post('owner', `/${c._id}/approve`, { revision: c.revision });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('META_ADS_DISABLED');
      expect((await Campaign.findById(c._id))!.approvalStatus).toBe('PENDING');
    } finally {
      env.META_ADAPTER = was;
    }
  });
});
