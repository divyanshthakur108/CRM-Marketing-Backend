/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI Monthly Planner, Phase 2: the API (/api/v1/planner). Only the fake provider is ever used. fetch is replaced with a function
 * that throws, so any live OpenAI or Meta call would fail the test. Drafts are staging records: no Calendar Plan or PlanItem,
 * Campaign or publication is ever created.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Project, PropertyUnit, MediaAsset, PlannerDraft, Plan, PlanItem, Campaign, MetaConnection, MetaAdsConnection } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { setPlanProviderOverride, getPlanProvider, type IPlanProvider } from '../src/modules/planner/planProvider.js';
import { FakePlanProvider } from './fakes/fakePlanProvider.js';

const SECRET_PHONE = '+91 98765 11111';
const SECRET_NOTE = 'owner will accept a much lower price';
const SECRET_KEY = 'sk-THIS-MUST-NEVER-LEAK-1234567890';

const item = (over: Record<string, unknown> = {}) => ({
  itemKey: 'fb-post-1', contentType: 'POST_4x5', channel: 'FACEBOOK', classification: 'ORGANIC',
  scheduledDate: '2027-03-05', scheduledTime: '18:00', topic: 'Meet the neighbourhood', contentIdea: 'A photo post about the location',
  creativeBrief: 'Use an exterior photo, calm tone', headline: 'Life at Green Heights', caption: 'Discover Green Heights in Sector 12, Noida.',
  hashtags: ['#GreenHeights'], suggestedMediaId: null, budgetSharePercent: 20,
  campaignObjective: null, dailyBudget: null, durationDays: null, totalSuggestedSpend: null, ...over,
});
const paidItem = (over: Record<string, unknown> = {}) => item({ itemKey: 'ad-1', contentType: 'PAID_AD', classification: 'PAID', campaignObjective: 'LEADS', dailyBudget: 500, durationDays: 10, totalSuggestedSpend: 5000, budgetSharePercent: 100, ...over });
const plan = (items: any[], over: Record<string, unknown> = {}) => ({ strategySummary: 'Build awareness, then capture leads.', paidSharePercent: 40, items, ...over });
const goodPlan = () => plan([item(), item({ itemKey: 'ig-1', channel: 'INSTAGRAM', contentType: 'INSTAGRAM_REEL', scheduledDate: '2027-03-09', budgetSharePercent: 30 }), paidItem()]);

describe('AI Monthly Planner: Phase 2 API', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projA: any;
  let projA2: any;
  let projB: any;
  const tokens: Record<string, string> = {};
  const userIds: Record<string, string> = {};
  let fetchSpy: ReturnType<typeof vi.fn>;
  const provider = new FakePlanProvider();

  const as = (who: string, org: Types.ObjectId = orgA) => ({ Authorization: `Bearer ${tokens[who]}`, 'X-Organization-Id': String(org) });
  const api = {
    create: (who: string, body: unknown, org?: Types.ObjectId) => request(app).post('/api/v1/planner/drafts').set(as(who, org)).send(body as any),
    list: (who: string, qs = '', org?: Types.ObjectId) => request(app).get(`/api/v1/planner/drafts${qs}`).set(as(who, org)),
    get: (who: string, id: string, org?: Types.ObjectId) => request(app).get(`/api/v1/planner/drafts/${id}`).set(as(who, org)),
    patch: (who: string, id: string, body: unknown, org?: Types.ObjectId) => request(app).patch(`/api/v1/planner/drafts/${id}`).set(as(who, org)).send(body as any),
    generate: (who: string, id: string, org?: Types.ObjectId) => request(app).post(`/api/v1/planner/drafts/${id}/generate`).set(as(who, org)).send({}),
    approve: (who: string, id: string, org?: Types.ObjectId) => request(app).post(`/api/v1/planner/drafts/${id}/approve`).set(as(who, org)).send({}),
    discard: (who: string, id: string, org?: Types.ObjectId) => request(app).post(`/api/v1/planner/drafts/${id}/discard`).set(as(who, org)).send({}),
  };
  const body = (over: Record<string, unknown> = {}) => ({ projectId: String(projA._id), month: 3, year: 2027, totalMonthlyBudget: 100000, paidPercent: 40, ...over });
  const newDraft = async (over: Record<string, unknown> = {}, who = 'owner') => (await api.create(who, body(over))).body.data;
  const useFake = (answer: unknown) => {
    provider.calls = [];
    provider.setAnswer(answer);
    setPlanProviderOverride(provider);
  };
  const noSideEffects = async () => {
    expect(await Plan.countDocuments()).toBe(0);
    expect(await PlanItem.countDocuments()).toBe(0);
    expect(await Campaign.countDocuments()).toBe(0);
    expect(await MetaConnection.countDocuments()).toBe(0);
    expect(await MetaAdsConnection.countDocuments()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'Planner A', slug: 'planner-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Planner B', slug: 'planner-b' }))._id as Types.ObjectId;
    const people: Array<[string, string, Types.ObjectId, boolean]> = [
      ['owner', 'org_owner', orgA, false], ['manager', 'marketing_manager', orgA, false], ['contributor', 'creative_contributor', orgA, false],
      ['approver', 'client_approver', orgA, false], ['viewer', 'viewer', orgA, false], ['sales', 'sales_agent', orgA, false],
      ['ownerB', 'org_owner', orgB, false], ['admin', 'org_owner', orgA, true],
    ];
    for (const [name, role, org, platform] of people) {
      const user = await User.create({ email: `${name}@planner.test`, passwordHash, fullName: `Person ${name}`, isPlatformAdmin: platform });
      userIds[name] = String(user._id);
      await Membership.create({ organizationId: org, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      tokens[name] = (await request(app).post('/api/v1/auth/login').send({ email: `${name}@planner.test`, password: 'Password123!' })).body.data.accessToken;
    }
  });
  afterAll(async () => {
    setPlanProviderOverride(null);
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    setPlanProviderOverride(null);
    fetchSpy = vi.fn(async () => {
      throw new Error('LIVE NETWORK CALL ATTEMPTED IN A TEST');
    });
    vi.stubGlobal('fetch', fetchSpy);
    await Promise.all([PlannerDraft, Project, PropertyUnit, MediaAsset, Plan, PlanItem, Campaign].map((m: any) => m.deleteMany({})));
    const mk = (organizationId: Types.ObjectId, name: string) =>
      Project.create({
        organizationId, name, slug: name.toLowerCase().replace(/\s+/g, '-') + '-' + String(new Types.ObjectId()).slice(-4), category: 'RESIDENTIAL', subtype: 'Apartments', status: 'ACTIVE',
        reraNumber: 'UPRERAPRJ0001', location: { address: 'Sector 12', city: 'Noida', microMarket: 'Sector 12', state: 'Uttar Pradesh', pincode: '201301' },
        priceRange: { min: 9000000, max: 15000000, display: '₹90 Lakh - ₹1.5 Cr' }, amenities: ['Swimming pool'],
        details: { bhkConfigs: ['2 BHK', '3 BHK'] }, ownerContacts: [{ name: 'Owner', phone: SECRET_PHONE }], privateNotes: SECRET_NOTE,
      });
    projA = await mk(orgA, 'Green Heights');
    projA2 = await mk(orgA, 'Blue Meadows');
    projB = await mk(orgB, 'Other Tower');
    await PropertyUnit.create({ organizationId: orgA, projectId: projA._id, unitNumber: 'A-1', unitType: '2 BHK', carpetAreaSqFt: 900, price: 9500000, status: 'AVAILABLE' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setPlanProviderOverride(null);
  });

  // ------------------------------------------------------------ authentication and permissions
  describe('authentication and permissions', () => {
    it('401 without a login or with a bad token, on every endpoint', async () => {
      const id = String(new Types.ObjectId());
      const calls = [
        request(app).get('/api/v1/planner/drafts'), request(app).post('/api/v1/planner/drafts').send(body()), request(app).get(`/api/v1/planner/drafts/${id}`),
        request(app).patch(`/api/v1/planner/drafts/${id}`).send({ paidPercent: 1 }), request(app).post(`/api/v1/planner/drafts/${id}/generate`),
        request(app).post(`/api/v1/planner/drafts/${id}/approve`), request(app).post(`/api/v1/planner/drafts/${id}/discard`),
      ];
      for (const r of calls) expect((await r).status).toBe(401);
      expect((await request(app).get('/api/v1/planner/drafts').set({ Authorization: 'Bearer not-a-token' })).status).toBe(401);
    });
    it('403 for a role with no plan permissions at all', async () => {
      expect((await api.list('sales', '')).status).toBe(403);
      expect((await api.create('sales', body())).status).toBe(403);
    });
    it('a viewer can read but not create, edit, generate, approve or discard', async () => {
      const d = await newDraft();
      expect((await api.list('viewer')).status).toBe(200);
      expect((await api.get('viewer', d.id)).status).toBe(200);
      expect((await api.create('viewer', body({ month: 4 }))).status).toBe(403);
      expect((await api.patch('viewer', d.id, { paidPercent: 10 })).status).toBe(403);
      expect((await api.generate('viewer', d.id)).status).toBe(403);
      expect((await api.approve('viewer', d.id)).status).toBe(403);
      expect((await api.discard('viewer', d.id)).status).toBe(403);
      expect((await PlannerDraft.findById(d.id))!.status).toBe('DRAFT');
    });
    it('only roles with plans:approve can approve: contributor is refused, manager, owner and client approver may', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      expect((await api.generate('contributor', d.id)).status).toBe(200); // may create and generate
      const refused = await api.approve('contributor', d.id);
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');
      expect((await PlannerDraft.findById(d.id))!.status).toBe('READY'); // nothing changed
      expect((await api.approve('sales', d.id)).status).toBe(403);
      expect((await api.approve('viewer', d.id)).status).toBe(403);
      const ok = await api.approve('approver', d.id);
      expect(ok.status).toBe(200);
      expect(ok.body.data.approvedBy).toBe(userIds.approver);
      for (const [who, month] of [['manager', 4], ['owner', 5]] as const) {
        useFake(plan([item({ scheduledDate: `2027-0${month}-05` })]));
        const x = await newDraft({ month });
        await api.generate(who, x.id);
        expect((await api.approve(who, x.id)).status).toBe(200);
      }
    });
    it('a client approver can read and approve but cannot create', async () => {
      expect((await api.create('approver', body())).status).toBe(403);
      expect((await api.list('approver')).status).toBe(200);
    });
    it('a platform admin can work inside a chosen organization', async () => {
      const d = await newDraft();
      expect((await api.get('admin', d.id, orgA)).status).toBe(200);
    });
  });

  // ------------------------------------------------------------ isolation
  describe('organization and project isolation', () => {
    it('another organization cannot see, edit, generate, approve or discard a draft (404)', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      await api.generate('owner', d.id);
      const calls = [api.get('ownerB', d.id, orgB), api.patch('ownerB', d.id, { paidPercent: 5 }, orgB), api.generate('ownerB', d.id, orgB), api.approve('ownerB', d.id, orgB), api.discard('ownerB', d.id, orgB)];
      for (const r of await Promise.all(calls)) expect(r.status).toBe(404);
      expect((await PlannerDraft.findById(d.id))!.status).toBe('READY');
      expect((await api.list('ownerB', '', orgB)).body.data).toEqual([]);
    });
    it('a member of one organization cannot act as another by sending its id', async () => {
      const d = await newDraft();
      // ownerB names organization A in the header: not a member, so refused
      const r = await api.get('ownerB', d.id, orgA);
      expect([401, 403, 404]).toContain(r.status);
      expect(r.status).not.toBe(200);
      expect((await api.create('ownerB', body(), orgA)).status).not.toBe(201);
      expect(await PlannerDraft.countDocuments()).toBe(1);
    });
    it('a project of another organization cannot be used (404)', async () => {
      const r = await api.create('owner', body({ projectId: String(projB._id) }));
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('PROJECT_NOT_FOUND');
      expect((await api.create('ownerB', body(), orgB)).status).toBe(404); // and orgB cannot use A's project
      expect(await PlannerDraft.countDocuments()).toBe(0);
    });
    it('ignores organizationId and createdBy sent by the client', async () => {
      const r = await api.create('owner', { ...body(), organizationId: String(orgB), createdBy: userIds.ownerB });
      expect(r.status).toBe(201);
      const stored = (await PlannerDraft.findById(r.body.data.id))!;
      expect(String(stored.organizationId)).toBe(String(orgA));
      expect(String(stored.createdBy)).toBe(userIds.owner);
      expect(r.body.data.createdBy).toBe(userIds.owner);
      expect((await api.list('ownerB', '', orgB)).body.data).toEqual([]);
      const patched = await api.patch('owner', r.body.data.id, { paidPercent: 20, organizationId: String(orgB), createdBy: userIds.ownerB });
      expect(patched.status).toBe(200);
      expect(String((await PlannerDraft.findById(r.body.data.id))!.organizationId)).toBe(String(orgA));
    });
    it('keeps drafts of different projects apart, with filters', async () => {
      await newDraft();
      await newDraft({ projectId: String(projA2._id) });
      await newDraft({ month: 4 });
      await newDraft({ year: 2028 });
      expect((await api.list('owner')).body.data).toHaveLength(4);
      expect((await api.list('owner', `?projectId=${projA2._id}`)).body.data).toHaveLength(1);
      expect((await api.list('owner', '?month=3&year=2027')).body.data).toHaveLength(2);
      expect((await api.list('owner', `?projectId=${projA._id}&month=3&year=2027`)).body.data).toHaveLength(1);
      expect((await api.list('owner', '?status=READY')).body.data).toHaveLength(0);
      expect((await api.list('owner', '?status=DRAFT&limit=2')).body.data).toHaveLength(2);
      for (const bad of ['?month=13', '?month=x', '?projectId=nope', '?status=LIVE', '?year=1900', '?limit=0']) expect((await api.list('owner', bad)).status, bad).toBe(400);
    });
  });

  // ------------------------------------------------------------ validation and duplicates
  describe('request validation and duplicate drafts', () => {
    it('creates a draft (201) and returns a safe view', async () => {
      const r = await api.create('owner', body());
      expect(r.status).toBe(201);
      expect(r.body.success).toBe(true);
      expect(r.body.data).toMatchObject({ status: 'DRAFT', currency: 'INR', totalMonthlyBudget: 100000, month: 3, year: 2027, budgetAllocation: { paidFacebookAds: 40000, organicContent: 60000 } });
      for (const hidden of ['activeKey', 'generationToken', 'generationStartedAt', 'organizationId', '__v', '_id']) expect(r.body.data).not.toHaveProperty(hidden);
    });
    it('400 for invalid requests, and nothing is saved', async () => {
      const bad: Array<Record<string, unknown>> = [
        { month: 13 }, { month: 0 }, { year: 1999 }, { totalMonthlyBudget: -1 }, { totalMonthlyBudget: 0 }, { totalMonthlyBudget: 10.5 }, { totalMonthlyBudget: '100000' }, { totalMonthlyBudget: null },
        { paidPercent: 101 }, { paidPercent: -1 }, { paidPercent: 'x' }, { projectId: 'nope' }, { projectId: undefined }, { surprise: 1 }, { preferences: { organicPostsPerWeek: 99 } },
        { preferences: { languages: ['Klingon'] } }, { preferences: { extra: 1 } }, { status: 'APPROVED' }, { generatedPlan: {} }, { contentHash: 'x' },
      ];
      for (const b of bad) {
        const r = await api.create('owner', body(b));
        expect(r.status, JSON.stringify(b)).toBe(400);
        expect(r.body.success).toBe(false);
      }
      expect((await request(app).post('/api/v1/planner/drafts').set(as('owner')).send({})).status).toBe(400);
      expect((await request(app).post('/api/v1/planner/drafts').set({ ...as('owner'), 'Content-Type': 'application/json' }).send('{bad json')).status).toBe(400);
      expect(await PlannerDraft.countDocuments()).toBe(0);
    });
    it('invalid ids are 400, unknown ones 404', async () => {
      expect((await api.get('owner', 'not-an-id')).status).toBe(400);
      expect((await api.get('owner', String(new Types.ObjectId()))).status).toBe(404);
      expect((await api.generate('owner', 'x')).status).toBe(400);
    });
    it('a second draft for the same project and month is 409 and points at the first', async () => {
      const first = await newDraft();
      const r = await api.create('owner', body({ totalMonthlyBudget: 5000 }));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('DRAFT_EXISTS');
      expect(r.body.error.details.draftId).toBe(first.id);
      expect(await PlannerDraft.countDocuments()).toBe(1);
    });
    it('simultaneous creates produce exactly one draft', async () => {
      const rs = await Promise.all([1, 2, 3, 4, 5].map(() => api.create('owner', body())));
      expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
      expect(rs.filter((r) => r.status === 409)).toHaveLength(4);
      expect(await PlannerDraft.countDocuments()).toBe(1);
    });
    it('a discarded draft frees the month', async () => {
      const d = await newDraft();
      expect((await api.discard('owner', d.id)).body.data.status).toBe('DISCARDED');
      expect((await api.create('owner', body())).status).toBe(201);
    });
  });

  // ------------------------------------------------------------ generation
  describe('generation with the fake provider', () => {
    it('the production default refuses (503) and returns no content', async () => {
      expect(getPlanProvider().isConfigured()).toBe(false);
      const d = await newDraft();
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe('PLANNER_AI_NOT_CONFIGURED');
      expect(r.body.data).toBeUndefined();
      const after = (await api.get('owner', d.id)).body.data;
      expect(after).toMatchObject({ status: 'DRAFT', generatedPlan: null, itemCount: 0, contentHash: null });
      await noSideEffects();
    });
    it('generates a validated draft: READY, fact-checked, labelled, nothing on the Calendar', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(200);
      const data = r.body.data;
      expect(data).toMatchObject({ status: 'READY', itemCount: 3, factCheckPassed: true, ai: { provider: 'fake', model: 'fake-model-1' }, promptVersion: 'planner-v2' });
      expect(data.contentHash).toMatch(/^[a-f0-9]{64}$/);
      const byKey = Object.fromEntries(data.generatedPlan.items.map((i: any) => [i.itemKey, i]));
      expect(byKey['ig-1'].publishMode).toBe('PLANNED_MANUAL_ONLY'); // Instagram stays manual
      expect(byKey['ad-1'].publishMode).toBe('PAID_PLANNING_ONLY'); // paid ads stay planning only
      expect(byKey['fb-post-1'].publishMode).toBe('FACEBOOK_ORGANIC');
      expect(r.body.meta.message).toMatch(/nothing has been added to the Calendar/);
      expect(provider.calls).toHaveLength(1);
      await noSideEffects();
    });
    it('sends the provider only verified facts, never private property data', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      await api.generate('owner', d.id);
      const sent = JSON.stringify(provider.calls[0]);
      expect(sent).toContain('Green Heights');
      for (const leak of [SECRET_PHONE, SECRET_NOTE, 'ownerContacts', 'privateNotes']) expect(sent).not.toContain(leak);
    });
    it('no response ever carries private property data or internals', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      const out = [
        await api.get('owner', d.id), await api.generate('owner', d.id), await api.list('owner'), await api.approve('owner', d.id), await api.get('owner', d.id),
      ].map((r) => JSON.stringify(r.body)).join('\n');
      for (const leak of [SECRET_PHONE, SECRET_NOTE, 'activeKey', 'generationToken', 'storageKey', 'ownerContacts']) expect(out).not.toContain(leak);
    });
    it('422 for an invalid AI answer, and the draft is unchanged and retryable', async () => {
      const d = await newDraft();
      for (const bad of [{}, null, 'text', plan([item({ contentType: 'LINKEDIN_POST' })]), plan([item({ scheduledDate: '2027-04-02' })]), plan([item({ scheduledDate: '2027-02-30' })]), plan([item({ caption: 'Call [phone number]' })]), plan([paidItem({ totalSuggestedSpend: 1 })])]) {
        useFake(bad);
        const r = await api.generate('owner', d.id);
        expect(r.status, JSON.stringify(bad)).toBe(422);
        expect(r.body.error.code).toBe('PLANNER_INVALID_PLAN');
        const cur = (await api.get('owner', d.id)).body.data;
        expect(cur).toMatchObject({ status: 'DRAFT', generatedPlan: null });
        expect(cur.generationError).toBeTruthy();
      }
      useFake(goodPlan());
      expect((await api.generate('owner', d.id)).status).toBe(200); // retry works
    });
    it('422 for a plan over budget, with nothing stored', async () => {
      useFake(plan([paidItem({ dailyBudget: 5000, durationDays: 10, totalSuggestedSpend: 50000 })]));
      const d = await newDraft(); // paid pot 40000
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
      expect((await api.get('owner', d.id)).body.data.generatedPlan).toBeNull();
      useFake(plan([item({ budgetSharePercent: 60 }), item({ itemKey: 'fb-2', budgetSharePercent: 50 })])); // organic over 100%
      expect((await api.generate('owner', d.id)).body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
      useFake(plan([paidItem({ scheduledDate: '2027-03-28', durationDays: 10, totalSuggestedSpend: 5000 })])); // runs past month end
      expect((await api.generate('owner', d.id)).status).toBe(422);
    });
    it('a plan with unverified claims is stored but cannot be approved (fact-check rejection)', async () => {
      useFake(plan([item({ caption: 'Exclusive 9 BHK mansions with a clubhouse.' })]));
      const d = await newDraft();
      const g = await api.generate('owner', d.id);
      expect(g.status).toBe(200);
      expect(g.body.data.factCheckPassed).toBe(false);
      expect(g.body.data.factCheckReport.items[0].issues.join(' ')).toMatch(/9 BHK/);
      const r = await api.approve('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('FACT_CHECK_FAILED');
      expect((await PlannerDraft.findById(d.id))!.status).toBe('READY');
    });
    it('rejects copy that advertises an unavailable home type or an invented price', async () => {
      await PropertyUnit.create({ organizationId: orgA, projectId: projA._id, unitNumber: 'A-9', unitType: '3 BHK', carpetAreaSqFt: 1400, price: 15000000, status: 'SOLD' });
      useFake(plan([item({ caption: '3 BHK homes available now, book today.' }), item({ itemKey: 'fb-2', caption: 'Homes from Rs 12 lakh only.' })]));
      const d = await newDraft();
      const g = await api.generate('owner', d.id);
      expect(g.body.data.factCheckPassed).toBe(false);
      const issues = g.body.data.factCheckReport.items.map((i: any) => i.issues.join(' ')).join(' | ');
      expect(issues).toMatch(/no unit currently available/);
      expect(issues).toMatch(/Unverified price/);
    });
    it('a provider failure is a generic 502 with no internal detail, and can be retried', async () => {
      useFake(() => {
        throw new Error(`upstream said 401 for key ${SECRET_KEY}`);
      });
      const d = await newDraft();
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(502);
      expect(r.body.error.code).toBe('PLANNER_AI_FAILED');
      expect(JSON.stringify(r.body)).not.toContain(SECRET_KEY);
      expect(JSON.stringify((await api.get('owner', d.id)).body)).not.toContain(SECRET_KEY);
      expect((await api.get('owner', d.id)).body.data.status).toBe('DRAFT');
      useFake(goodPlan());
      expect((await api.generate('owner', d.id)).status).toBe(200);
    });
    it('simultaneous generate calls: one runs, the others get 409', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      const rs = await Promise.all([1, 2, 3].map(() => api.generate('owner', d.id)));
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      expect(rs.filter((r) => r.status === 409)).toHaveLength(2);
      expect(provider.calls).toHaveLength(1);
      expect((await PlannerDraft.findById(d.id))!.status).toBe('READY');
    });
    it('while a generation is running, approve, discard and edit are refused with 409', async () => {
      let release!: () => void;
      let started!: () => void;
      const startedP = new Promise<void>((r) => (started = r));
      const gate = new Promise<void>((r) => (release = r));
      const slow: IPlanProvider = { name: 'slow', isConfigured: () => true, generatePlan: async () => { started(); await gate; return { json: goodPlan(), provider: 'fake', model: 'fake-model-1' }; } };
      setPlanProviderOverride(slow);
      const d = await newDraft();
      const running = api.generate('owner', d.id).then((r) => r);
      await startedP;
      expect((await api.approve('owner', d.id)).status).toBe(409);
      expect((await api.discard('owner', d.id)).status).toBe(409);
      expect((await api.patch('owner', d.id, { paidPercent: 10 })).status).toBe(409);
      expect((await api.generate('owner', d.id)).status).toBe(409);
      release();
      expect((await running).status).toBe(200);
    });
    it('treats the budget as the client\'s ADS budget when no split is given: all paid, nothing for content, and the AI cannot change that', async () => {
      useFake(plan([item({ budgetSharePercent: 0 }), paidItem({ dailyBudget: 100, durationDays: 10, totalSuggestedSpend: 1000 })], { paidSharePercent: 30 }));
      const d = await newDraft({ paidPercent: undefined });
      expect(d.budgetAllocation).toMatchObject({ totalBudget: 100000, paidFacebookAds: 100000, organicContent: 0, paidBasisPoints: 10000 });
      const g = await api.generate('owner', d.id);
      expect(g.status).toBe(200);
      expect(g.body.data.budgetAllocation).toMatchObject({ paidFacebookAds: 100000, organicContent: 0, source: 'USER' });
      const sent = provider.calls[0].userPrompt;
      expect(sent).toMatch(/Monthly paid Facebook Ads budget: INR 100000/);
      expect(sent).toMatch(/Content production is covered separately/);
      expect(sent).not.toMatch(/content production \+ paid/);
    });
    it('a plan may not spend more than the ads budget, and organic items cost nothing against it', async () => {
      useFake(plan([item({ budgetSharePercent: 50 }), paidItem({ dailyBudget: 4000, durationDays: 26, totalSuggestedSpend: 104000 })]));
      const d = await newDraft({ paidPercent: undefined });
      const g = await api.generate('owner', d.id);
      expect(g.status).toBe(422);
      expect(g.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
    });
  });

  // ------------------------------------------------------------ editing
  describe('editing a draft', () => {
    it('changes the split and the preferences', async () => {
      const d = await newDraft();
      const r = await api.patch('owner', d.id, { paidPercent: 25.5, preferences: { organicPostsPerWeek: 3, notes: 'Focus on families' } });
      expect(r.status).toBe(200);
      expect(r.body.data.budgetAllocation.paidFacebookAds + r.body.data.budgetAllocation.organicContent).toBe(100000);
      expect(r.body.data.preferences).toMatchObject({ organicPostsPerWeek: 3, notes: 'Focus on families' });
    });
    it('changes the total before generation and keeps the split proportional', async () => {
      const d = await newDraft();
      const r = await api.patch('owner', d.id, { totalMonthlyBudget: 50001 });
      expect(r.status).toBe(200);
      expect(r.body.data.totalMonthlyBudget).toBe(50001);
      expect(r.body.data.budgetAllocation.paidFacebookAds + r.body.data.budgetAllocation.organicContent).toBe(50001);
      expect(r.body.data.budgetAllocation.paidBasisPoints).toBe(4000);
    });
    it('refuses to change the total once a plan exists, and a split the plan does not fit', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      await api.generate('owner', d.id);
      const before = (await api.get('owner', d.id)).body.data;
      expect((await api.patch('owner', d.id, { totalMonthlyBudget: 999 })).status).toBe(409);
      const tight = await api.patch('owner', d.id, { paidPercent: 1 }); // paid pot 1000 < the ad's 5000
      expect(tight.status).toBe(400);
      expect(tight.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
      const after = (await api.get('owner', d.id)).body.data;
      expect(after.budgetAllocation).toEqual(before.budgetAllocation);
      expect(after.contentHash).toBe(before.contentHash);
      expect((await api.patch('owner', d.id, { paidPercent: 60 })).status).toBe(200); // a split it does fit
    });
    it('rejects invalid or empty edits and edits that name protected fields', async () => {
      const d = await newDraft();
      for (const bad of [{}, { paidPercent: 101 }, { paidPercent: -1 }, { totalMonthlyBudget: -5 }, { totalMonthlyBudget: 1.5 }, { status: 'APPROVED' }, { generatedPlan: {} }, { contentHash: 'a'.repeat(64) }, { projectId: String(projA2._id) }, { month: 4 }, { preferences: { organicPostsPerWeek: 50 } }]) {
        expect((await api.patch('owner', d.id, bad)).status, JSON.stringify(bad)).toBe(400);
      }
      expect((await PlannerDraft.findById(d.id))!.totalMonthlyBudget).toBe(100000);
    });
    it('an approved or discarded draft cannot be edited', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      await api.generate('owner', d.id);
      await api.approve('owner', d.id);
      expect((await api.patch('owner', d.id, { paidPercent: 50 })).status).toBe(409);
      const e = await newDraft({ month: 4 });
      await api.discard('owner', e.id);
      expect((await api.patch('owner', e.id, { paidPercent: 50 })).status).toBe(409);
    });
  });

  // ------------------------------------------------------------ approval and discard
  describe('approval and discard restrictions', () => {
    it('approves only a READY draft, once, and creates nothing on the Calendar', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      const early = await api.approve('owner', d.id);
      expect(early.status).toBe(409);
      expect(early.body.error.code).toBe('DRAFT_NOT_READY');
      await api.generate('owner', d.id);
      const ok = await api.approve('owner', d.id);
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ status: 'APPROVED', approvedBy: userIds.owner });
      expect(ok.body.data.approvedAt).toBeTruthy();
      expect(ok.body.meta.message).toMatch(/not been added to the Calendar/);
      expect((await api.approve('owner', d.id)).status).toBe(409); // not twice
      await noSideEffects();
    });
    it('simultaneous approvals: exactly one succeeds', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      await api.generate('owner', d.id);
      const rs = await Promise.all([1, 2, 3].map(() => api.approve('owner', d.id)));
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      expect(rs.filter((r) => r.status === 409)).toHaveLength(2);
    });
    it('an approved draft cannot be discarded or regenerated, and keeps its approval record', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      await api.generate('owner', d.id);
      const approved = (await api.approve('owner', d.id)).body.data;
      const discard = await api.discard('owner', d.id);
      expect(discard.status).toBe(409);
      expect(discard.body.error.code).toBe('DRAFT_LOCKED');
      expect((await api.generate('owner', d.id)).status).toBe(409);
      const after = (await api.get('owner', d.id)).body.data;
      expect(after).toMatchObject({ status: 'APPROVED', approvedBy: userIds.owner, contentHash: approved.contentHash });
      expect(after.approvedAt).toEqual(approved.approvedAt);
      expect((await api.create('owner', body())).status).toBe(409); // the month stays taken
    });
    it('a generating or saved draft cannot be discarded', async () => {
      const g = await newDraft();
      await PlannerDraft.updateOne({ _id: g.id }, { $set: { status: 'GENERATING', generationStartedAt: new Date(), generationToken: 't' } });
      expect((await api.discard('owner', g.id)).status).toBe(409);
      const s = await newDraft({ month: 6 });
      await PlannerDraft.updateOne({ _id: s.id }, { $set: { status: 'SAVED' } });
      expect((await api.discard('owner', s.id)).status).toBe(409);
      expect((await PlannerDraft.findById(s.id))!.status).toBe('SAVED');
    });
    it('discards a DRAFT or READY draft, and repeating it is harmless', async () => {
      useFake(goodPlan());
      const a = await newDraft();
      expect((await api.discard('owner', a.id)).body.data.status).toBe('DISCARDED');
      expect((await api.discard('owner', a.id)).status).toBe(200);
      const b = await newDraft({ month: 5 });
      await api.generate('owner', b.id);
      expect((await api.discard('contributor', b.id)).body.data.status).toBe('DISCARDED');
      expect((await api.generate('owner', a.id)).status).toBe(409); // a discarded draft is not revived
    });
  });

  // ------------------------------------------------------------ nothing outside the draft
  describe('no side effects outside the draft', () => {
    it('a full lifecycle makes no Calendar, campaign, Meta or network activity', async () => {
      useFake(goodPlan());
      const d = await newDraft();
      await api.patch('owner', d.id, { paidPercent: 50 });
      await api.generate('owner', d.id);
      await api.approve('owner', d.id);
      await api.list('owner');
      await noSideEffects();
      expect(await PlannerDraft.countDocuments()).toBe(1);
    });
  });
});
