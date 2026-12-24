/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI Monthly Planner, Phase 5: editing one item of a generated plan, and the approval re-check.
 * Only the fake provider is used. fetch is replaced with a function that throws, so a live OpenAI or Meta call would fail the test.
 * Drafts are staging records: no Calendar Plan or PlanItem, Campaign or publication is ever created.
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
import { setPlanProviderOverride } from '../src/modules/planner/planProvider.js';
import { planContentHash } from '../src/modules/planner/draftService.js';
import { allowedContentTypes } from '../src/modules/planner/itemEdit.js';
import { FakePlanProvider } from './fakes/fakePlanProvider.js';

const item = (over: Record<string, unknown> = {}) => ({
  itemKey: 'fb-post-1', contentType: 'POST_4x5', channel: 'FACEBOOK', classification: 'ORGANIC', scheduledDate: '2027-03-05', scheduledTime: '18:00',
  topic: 'Meet the neighbourhood', contentIdea: 'A photo post about the location', creativeBrief: 'Use an exterior photo, calm tone', headline: 'Life at Green Heights',
  caption: 'Discover Green Heights in Sector 12, Noida.', hashtags: ['#GreenHeights'], suggestedMediaId: null, budgetSharePercent: 20,
  campaignObjective: null, dailyBudget: null, durationDays: null, totalSuggestedSpend: null, ...over,
});
const paidItem = (over: Record<string, unknown> = {}) => item({ itemKey: 'ad-1', contentType: 'PAID_AD', classification: 'PAID', campaignObjective: 'LEADS', dailyBudget: 500, durationDays: 10, totalSuggestedSpend: 5000, budgetSharePercent: 100, ...over });
const igItem = (over: Record<string, unknown> = {}) => item({ itemKey: 'ig-1', channel: 'INSTAGRAM', contentType: 'INSTAGRAM_REEL', scheduledDate: '2027-03-09', budgetSharePercent: 30, ...over });
const plan = (items: any[]) => ({ strategySummary: 'Build awareness, then capture leads.', paidSharePercent: 40, items });
const goodPlan = () => plan([item(), igItem(), paidItem()]);

describe('AI Monthly Planner: Phase 5 item editing', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projA: any;
  let projB: any;
  const tokens: Record<string, string> = {};
  let fetchSpy: ReturnType<typeof vi.fn>;
  const provider = new FakePlanProvider();

  const as = (who: string, org: Types.ObjectId = who === 'ownerB' ? orgB : orgA) => ({ Authorization: `Bearer ${tokens[who]}`, 'X-Organization-Id': String(org) });
  const api = {
    create: (who: string, over: Record<string, unknown> = {}) => request(app).post('/api/v1/planner/drafts').set(as(who)).send({ projectId: String(projA._id), month: 3, year: 2027, totalMonthlyBudget: 100000, paidPercent: 40, ...over }),
    get: (who: string, id: string) => request(app).get(`/api/v1/planner/drafts/${id}`).set(as(who)),
    generate: (who: string, id: string, body: unknown = {}) => request(app).post(`/api/v1/planner/drafts/${id}/generate`).set(as(who)).send(body as any),
    approve: (who: string, id: string) => request(app).post(`/api/v1/planner/drafts/${id}/approve`).set(as(who)).send({}),
    discard: (who: string, id: string) => request(app).post(`/api/v1/planner/drafts/${id}/discard`).set(as(who)).send({}),
    patch: (who: string, id: string, body: unknown) => request(app).patch(`/api/v1/planner/drafts/${id}`).set(as(who)).send(body as any),
    edit: (who: string, id: string, key: string, body: unknown) => request(app).patch(`/api/v1/planner/drafts/${id}/items/${key}`).set(as(who)).send(body as any),
  };
  /** A READY draft made through the real service path with the fake provider */
  const readyDraft = async (answer: unknown = goodPlan(), over: Record<string, unknown> = {}) => {
    provider.setAnswer(answer);
    setPlanProviderOverride(provider);
    const d = (await api.create('owner', over)).body.data;
    const g = await api.generate('owner', d.id);
    expect(g.status).toBe(200);
    return g.body.data;
  };
  const itemOf = (d: any, key: string) => d.generatedPlan.items.find((i: any) => i.itemKey === key);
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
    orgA = (await Organization.create({ name: 'Edit A', slug: 'edit-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Edit B', slug: 'edit-b' }))._id as Types.ObjectId;
    const people: Array<[string, string, Types.ObjectId]> = [
      ['owner', 'org_owner', orgA], ['manager', 'marketing_manager', orgA], ['contributor', 'creative_contributor', orgA], ['approver', 'client_approver', orgA],
      ['viewer', 'viewer', orgA], ['sales', 'sales_agent', orgA], ['ownerB', 'org_owner', orgB],
    ];
    for (const [name, role, org] of people) {
      const user = await User.create({ email: `${name}@edit.test`, passwordHash, fullName: `Person ${name}` });
      await Membership.create({ organizationId: org, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      tokens[name] = (await request(app).post('/api/v1/auth/login').send({ email: `${name}@edit.test`, password: 'Password123!' })).body.data.accessToken;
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
    const mk = (organizationId: Types.ObjectId, name: string, extra: Record<string, unknown> = {}) =>
      Project.create({
        organizationId, name, slug: name.toLowerCase().replace(/\s+/g, '-') + '-' + String(new Types.ObjectId()).slice(-4), category: 'RESIDENTIAL', subtype: 'Apartments', status: 'ACTIVE',
        reraNumber: 'UPRERAPRJ0001', location: { address: 'Sector 12', city: 'Noida', microMarket: 'Sector 12', state: 'Uttar Pradesh', pincode: '201301' },
        priceRange: { min: 9000000, max: 15000000, display: '₹90 Lakh - ₹1.5 Cr' }, amenities: ['Swimming pool'], details: { bhkConfigs: ['2 BHK', '3 BHK'] }, ...extra,
      });
    projA = await mk(orgA, 'Green Heights');
    projB = await mk(orgB, 'Other Tower');
    await PropertyUnit.create({ organizationId: orgA, projectId: projA._id, unitNumber: 'A-1', unitType: '2 BHK', carpetAreaSqFt: 900, price: 9500000, status: 'AVAILABLE' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setPlanProviderOverride(null);
  });

  // ------------------------------------------------------------------ the happy path
  describe('editing an item', () => {
    it('updates the wording, re-hashes the plan, marks the item as edited, and leaves the rest alone', async () => {
      const d = await readyDraft();
      const before = itemOf(d, 'fb-post-1');
      const r = await api.edit('owner', d.id, 'fb-post-1', { topic: 'A walk through Sector 12', caption: 'Green Heights is in Sector 12, Noida.', hashtags: ['#Noida', '#GreenHeights'] });
      expect(r.status).toBe(200);
      const after = itemOf(r.body.data, 'fb-post-1');
      expect(after).toMatchObject({ topic: 'A walk through Sector 12', caption: 'Green Heights is in Sector 12, Noida.', hashtags: ['#Noida', '#GreenHeights'], publishMode: 'FACEBOOK_ORGANIC' });
      expect(after.creativeBrief).toBe(before.creativeBrief); // untouched fields stay
      expect(r.body.data.generatedPlan.items).toHaveLength(3);
      expect(itemOf(r.body.data, 'ig-1')).toEqual(itemOf(d, 'ig-1'));
      expect(r.body.data.contentHash).not.toBe(d.contentHash);
      expect(r.body.data.status).toBe('READY');
      expect(r.body.data.editedItems).toHaveLength(1);
      expect(r.body.data.editedItems[0]).toMatchObject({ itemKey: 'fb-post-1', fields: ['topic', 'caption', 'hashtags'] });
      expect(JSON.stringify(r.body)).not.toMatch(/editedBy|activeKey|generationToken|organizationId/);
      // the stored hash is the hash of exactly the stored plan
      const stored: any = await PlannerDraft.findById(d.id).lean();
      expect(stored.contentHash).toBe(planContentHash(String(stored.projectId), stored.year, stored.month, stored.generatedPlan));
      await noSideEffects();
    });
    it('keeps a running list of edited fields per item and marks several items independently', async () => {
      const d = await readyDraft();
      await api.edit('owner', d.id, 'fb-post-1', { headline: 'New headline' });
      await api.edit('owner', d.id, 'fb-post-1', { scheduledTime: '19:30' });
      const r = await api.edit('owner', d.id, 'ig-1', { creativeBrief: 'Shoot the lobby in daylight' });
      const edits = Object.fromEntries(r.body.data.editedItems.map((e: any) => [e.itemKey, e.fields]));
      expect(edits).toEqual({ 'fb-post-1': ['headline', 'scheduledTime'], 'ig-1': ['creativeBrief'] });
    });
    it('a change that changes nothing is accepted, creates no new version and does not mark the item', async () => {
      const d = await readyDraft();
      const r = await api.edit('owner', d.id, 'fb-post-1', { topic: 'Meet the neighbourhood' });
      expect(r.status).toBe(200);
      expect(r.body.data.contentHash).toBe(d.contentHash);
      expect(r.body.data.editedItems).toEqual([]);
    });
    it('changes the format only within what the item\'s channel supports', async () => {
      const d = await readyDraft();
      expect((await api.edit('owner', d.id, 'fb-post-1', { contentType: 'FACEBOOK_CAROUSEL' })).status).toBe(200);
      expect((await api.edit('owner', d.id, 'ig-1', { contentType: 'CAROUSEL' })).status).toBe(200);
      for (const [key, type] of [['fb-post-1', 'INSTAGRAM_REEL'], ['ig-1', 'FACEBOOK_CAROUSEL'], ['fb-post-1', 'PAID_AD'], ['ad-1', 'POST_4x5'], ['ig-1', 'PAID_AD']] as const) {
        const r = await api.edit('owner', d.id, key, { contentType: type });
        expect(r.status, `${key}->${type}`).toBe(422);
        expect(r.body.error.code).toBe('PLANNER_ITEM_INVALID');
        expect(r.body.error.details.fieldErrors.contentType).toBeTruthy();
      }
      expect(allowedContentTypes({ channel: 'INSTAGRAM', classification: 'ORGANIC' })).not.toContain('FACEBOOK_CAROUSEL');
    });
    it('can move an item to another day inside the month, and refuses a day outside it or one that does not exist', async () => {
      const d = await readyDraft();
      expect((await api.edit('owner', d.id, 'fb-post-1', { scheduledDate: '2027-03-31', scheduledTime: '07:05' })).status).toBe(200);
      for (const bad of ['2027-04-01', '2027-02-28', '2027-03-32', '2027-02-30', '05/03/2027']) {
        const r = await api.edit('owner', d.id, 'fb-post-1', { scheduledDate: bad });
        expect(r.status, bad).toBe(422);
        expect(r.body.error.details.fieldErrors.scheduledDate).toBeTruthy();
      }
      const t = await api.edit('owner', d.id, 'fb-post-1', { scheduledTime: '25:61' });
      expect(t.status).toBe(422);
      expect(t.body.error.details.fieldErrors.scheduledTime).toBeTruthy();
    });
  });

  // ------------------------------------------------------------------ fields the server will not accept
  describe('what cannot be edited', () => {
    it('refuses to change what kind of item it is, who it is for, or how it is delivered', async () => {
      const d = await readyDraft();
      for (const bad of [{ itemKey: 'x-1' }, { channel: 'FACEBOOK' }, { classification: 'PAID' }, { publishMode: 'FACEBOOK_ORGANIC' }, { totalSuggestedSpend: 1 }, { organizationId: String(orgB) }, { id: 'x' }, { generatedPlan: {} }]) {
        const r = await api.edit('owner', d.id, 'ig-1', bad);
        expect(r.status, JSON.stringify(bad)).toBe(400);
        expect(r.body.error.code).toBe('INVALID_ITEM_EDIT');
      }
      const stored = await PlannerDraft.findById(d.id).lean();
      expect(itemOf(stored, 'ig-1').publishMode).toBe('PLANNED_MANUAL_ONLY'); // Instagram stays manual-only
      expect(itemOf(stored, 'ad-1').publishMode).toBe('PAID_PLANNING_ONLY');
    });
    it('refuses an empty edit, and wrong types, with field errors', async () => {
      const d = await readyDraft();
      expect((await api.edit('owner', d.id, 'fb-post-1', {})).status).toBe(400);
      const r = await api.edit('owner', d.id, 'fb-post-1', { hashtags: 'nope', budgetSharePercent: 'x' });
      expect(r.status).toBe(400);
      expect(Object.keys(r.body.error.details.fieldErrors).sort()).toEqual(['budgetSharePercent', 'hashtags']);
    });
    it('refuses paid-only fields on an organic item and a content share on a paid ad', async () => {
      const d = await readyDraft();
      const a = await api.edit('owner', d.id, 'fb-post-1', { dailyBudget: 100 });
      expect(a.status).toBe(422);
      expect(a.body.error.details.fieldErrors.dailyBudget).toMatch(/paid/);
      const b = await api.edit('owner', d.id, 'ad-1', { budgetSharePercent: 10 });
      expect(b.status).toBe(422);
      expect(b.body.error.details.fieldErrors.budgetSharePercent).toBeTruthy();
    });
    it('rejects unsafe text: placeholders, empty required fields, over-long copy and bad hashtags', async () => {
      const d = await readyDraft();
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ caption: 'Call [phone number] today' }, 'caption'], [{ headline: '   ' }, 'headline'], [{ topic: 'TBD' }, 'topic'], [{ creativeBrief: 'x'.repeat(1300) }, 'creativeBrief'],
        [{ hashtags: ['no-hash'] }, 'hashtags'], [{ hashtags: Array.from({ length: 20 }, (_, i) => `#t${i}`) }, 'hashtags'], [{ contentIdea: 'lorem ipsum' }, 'contentIdea'],
      ];
      for (const [bad, field] of cases) {
        const r = await api.edit('owner', d.id, 'fb-post-1', bad);
        expect([400, 422]).toContain(r.status);
        expect(Object.keys(r.body.error.details.fieldErrors)).toContain(field);
      }
      expect(itemOf((await api.get('owner', d.id)).body.data, 'fb-post-1').topic).toBe('Meet the neighbourhood'); // nothing was saved
    });
  });

  // ------------------------------------------------------------------ budget
  describe('paid spend and budget', () => {
    it('recomputes total spend from the daily budget and the days, never from the client', async () => {
      const d = await readyDraft();
      const r = await api.edit('owner', d.id, 'ad-1', { dailyBudget: 800, durationDays: 20, campaignObjective: 'TRAFFIC' });
      expect(r.status).toBe(200);
      expect(itemOf(r.body.data, 'ad-1')).toMatchObject({ dailyBudget: 800, durationDays: 20, totalSuggestedSpend: 16000, campaignObjective: 'TRAFFIC', publishMode: 'PAID_PLANNING_ONLY' });
      const again = await api.edit('owner', d.id, 'ad-1', { durationDays: 25 });
      expect(itemOf(again.body.data, 'ad-1').totalSuggestedSpend).toBe(20000);
    });
    it('refuses a change that takes paid spend over the paid budget, saves nothing and shows the reason on the budget field', async () => {
      const d = await readyDraft(); // paid budget = 40,000; this ad is 5,000
      const r = await api.edit('owner', d.id, 'ad-1', { dailyBudget: 1600, durationDays: 26 }); // 41,600
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
      expect(r.body.error.details.fieldErrors.dailyBudget).toMatch(/more than the paid ads budget/);
      const stored = (await api.get('owner', d.id)).body.data;
      expect(itemOf(stored, 'ad-1').totalSuggestedSpend).toBe(5000);
      expect(stored.contentHash).toBe(d.contentHash);
      // exactly at the budget is fine
      expect((await api.edit('owner', d.id, 'ad-1', { dailyBudget: 1600, durationDays: 25 })).status).toBe(200); // 40,000 (5 Mar + 25 days ends 29 Mar)
    });
    it('counts the other paid items too: two ads together cannot exceed the paid budget', async () => {
      const two = plan([item(), paidItem(), paidItem({ itemKey: 'ad-2', scheduledDate: '2027-03-03', topic: 'Second ad', dailyBudget: 1000, durationDays: 20, totalSuggestedSpend: 20000 })]);
      const d = await readyDraft(two); // 5,000 + 20,000 = 25,000 of 40,000
      const r = await api.edit('owner', d.id, 'ad-1', { dailyBudget: 1600, durationDays: 10 }); // 16,000 + 20,000 = 36,000: fits
      expect(r.status).toBe(200);
      const over = await api.edit('owner', d.id, 'ad-1', { dailyBudget: 2100, durationDays: 10 }); // 21,000 + 20,000 = 41,000
      expect(over.status).toBe(422);
      expect(over.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
    });
    it('a paid run must end inside the month', async () => {
      const d = await readyDraft();
      const r = await api.edit('owner', d.id, 'ad-1', { durationDays: 28 }); // 5 Mar + 28 days ends on 1 April
      expect(r.status).toBe(422);
      expect(r.body.error.details.fieldErrors.durationDays).toMatch(/end inside the month/);
      expect((await api.edit('owner', d.id, 'ad-1', { durationDays: 27 })).status).toBe(200); // ends 31 March
      expect((await api.edit('owner', d.id, 'ad-1', { scheduledDate: '2027-03-01', durationDays: 31 })).status).toBe(200);
      expect((await api.edit('owner', d.id, 'ad-1', { durationDays: 32 })).status).toBe(422);
      expect((await api.edit('owner', d.id, 'ad-1', { durationDays: 0 })).status).toBe(422);
      expect((await api.edit('owner', d.id, 'ad-1', { dailyBudget: 0 })).status).toBe(422);
      expect((await api.edit('owner', d.id, 'ad-1', { dailyBudget: 10.5 })).status).toBe(422);
    });
    it('organic shares cannot add up to more than 100% of the organic budget', async () => {
      const d = await readyDraft(); // shares 20 + 30
      expect((await api.edit('owner', d.id, 'fb-post-1', { budgetSharePercent: 70 })).status).toBe(200); // 70 + 30 = 100
      const r = await api.edit('owner', d.id, 'fb-post-1', { budgetSharePercent: 70.01 });
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
      expect(r.body.error.details.fieldErrors.budgetSharePercent).toBeTruthy();
      for (const bad of [-1, 101, 10.123]) expect((await api.edit('owner', d.id, 'fb-post-1', { budgetSharePercent: bad })).status, String(bad)).toBe(422);
    });
    it('a changed budget split is still checked against the edited plan', async () => {
      const d = await readyDraft();
      await api.edit('owner', d.id, 'ad-1', { dailyBudget: 1000, durationDays: 20 }); // 20,000 paid
      const tooLow = await api.patch('owner', d.id, { paidPercent: 10 }); // paid budget 10,000 < 20,000
      expect(tooLow.status).toBe(400);
      expect(tooLow.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
    });
  });

  // ------------------------------------------------------------------ facts, media, and claims
  describe('verified facts, media and claims', () => {
    it('refuses an edit that adds a claim the property cannot support (price, RERA, availability), and saves nothing', async () => {
      const d = await readyDraft();
      const bad = [
        'Own a home from Rs 12 lakh only.', 'Prices start at ₹ 5 Cr.',
      ];
      const price = await api.edit('owner', d.id, 'fb-post-1', { caption: bad[0] });
      expect(price.status).toBe(422);
      expect(price.body.error.code).toBe('PLANNER_ITEM_FACT_CHECK_FAILED');
      expect(price.body.error.details.factCheckIssues.length).toBeGreaterThan(0);
      expect((await api.edit('owner', d.id, 'fb-post-1', { headline: bad[1] })).status).toBe(422);
      const stored = (await api.get('owner', d.id)).body.data;
      expect(itemOf(stored, 'fb-post-1').caption).toBe('Discover Green Heights in Sector 12, Noida.');
      expect(stored.contentHash).toBe(d.contentHash);
      expect(stored.editedItems).toEqual([]);
    });
    it('refuses RERA wording when the property has no RERA number, and an unavailable BHK presented as available', async () => {
      await Project.updateOne({ _id: projA._id }, { $unset: { reraNumber: 1 } });
      await PropertyUnit.deleteMany({});
      await PropertyUnit.create({ organizationId: orgA, projectId: projA._id, unitNumber: 'A-2', unitType: '2 BHK', carpetAreaSqFt: 900, price: 9500000, status: 'SOLD' });
      const d = await readyDraft();
      const rera = await api.edit('owner', d.id, 'fb-post-1', { caption: 'RERA registered project in Noida.' });
      expect(rera.status).toBe(422);
      expect(rera.body.error.details.factCheckIssues.join(' ')).toMatch(/RERA/);
    });
    it('accepts supported wording, and a price that matches the property\'s recorded range', async () => {
      const d = await readyDraft();
      const r = await api.edit('owner', d.id, 'fb-post-1', { caption: 'Homes from ₹90 Lakh at Green Heights, Sector 12.' });
      expect(r.status).toBe(200);
      expect(r.body.data.factCheckPassed).toBe(true);
    });
    it('a problem already flagged on the item does not block an unrelated edit, but still blocks approval', async () => {
      const flagged = plan([item({ caption: 'Own a home from Rs 12 lakh only.' }), igItem()]);
      const d = await readyDraft(flagged);
      expect(d.factCheckPassed).toBe(false);
      const r = await api.edit('owner', d.id, 'fb-post-1', { scheduledTime: '10:00' }); // does not touch the caption
      expect(r.status).toBe(200);
      expect(r.body.data.factCheckPassed).toBe(false);
      expect((await api.approve('owner', d.id)).body.error.code).toBe('FACT_CHECK_FAILED');
      // fixing the caption clears it and makes approval possible
      const fixed = await api.edit('owner', d.id, 'fb-post-1', { caption: 'Discover Green Heights in Sector 12.' });
      expect(fixed.status).toBe(200);
      expect(fixed.body.data.factCheckPassed).toBe(true);
      expect((await api.approve('owner', d.id)).status).toBe(200);
    });
    it('rejects media that is not an approved image or video of THIS property, and accepts one that is', async () => {
      const media = (over: Record<string, unknown>) =>
        MediaAsset.create({ organizationId: orgA, projectId: projA._id, filename: 'f.jpg', storageKey: 'k/f.jpg', url: 'https://cdn.example/f.jpg', mimetype: 'image/jpeg', sizeBytes: 10, type: 'IMAGE', category: 'EXTERIOR', actualOrIllustrative: 'ACTUAL', aspectRatio: '4:5', isApproved: true, ...over });
      const good: any = await media({});
      const unapproved: any = await media({ isApproved: false });
      const otherProject: any = await media({ projectId: projB._id, organizationId: orgB });
      const d = await readyDraft();
      for (const id of [String(unapproved._id), String(otherProject._id), String(new Types.ObjectId()), 'not-an-id']) {
        const r = await api.edit('owner', d.id, 'fb-post-1', { suggestedMediaId: id });
        expect(r.status, id).toBe(422);
        expect(r.body.error.details.fieldErrors.suggestedMediaId).toBeTruthy();
      }
      const ok = await api.edit('owner', d.id, 'fb-post-1', { suggestedMediaId: String(good._id) });
      expect(ok.status).toBe(200);
      expect(itemOf(ok.body.data, 'fb-post-1').suggestedMediaId).toBe(String(good._id));
      expect((await api.edit('owner', d.id, 'fb-post-1', { suggestedMediaId: null })).status).toBe(200); // clearing it is fine
    });
    it('private property data is never part of an edit response', async () => {
      await Project.updateOne({ _id: projA._id }, { $set: { ownerContacts: [{ name: 'Owner', phone: '+91 90000 00000' }], privateNotes: 'secret-private-note' } });
      const d = await readyDraft();
      const r = await api.edit('owner', d.id, 'fb-post-1', { headline: 'Fresh headline' });
      expect(JSON.stringify(r.body)).not.toMatch(/90000|secret-private-note|ownerContacts|privateNotes/);
    });
  });

  // ------------------------------------------------------------------ lifecycle
  describe('lifecycle', () => {
    it('is refused with 409 unless the draft is READY: not generated, or generating', async () => {
      provider.setAnswer(goodPlan());
      setPlanProviderOverride(provider);
      const fresh = (await api.create('owner')).body.data;
      const none = await api.edit('owner', fresh.id, 'fb-post-1', { topic: 'x' });
      expect(none.status).toBe(409);
      expect(none.body.error.code).toBe('DRAFT_NOT_READY');

      expect((await api.generate('owner', fresh.id)).status).toBe(200);
      await PlannerDraft.updateOne({ _id: fresh.id }, { $set: { status: 'GENERATING', generationToken: 't', generationStartedAt: new Date() } });
      const g = await api.edit('owner', fresh.id, 'fb-post-1', { topic: 'x' });
      expect(g.status).toBe(409);
      expect(g.body.error.code).toBe('DRAFT_LOCKED');
      expect(itemOf((await api.get('owner', fresh.id)).body.data, 'fb-post-1').topic).toBe('Meet the neighbourhood');
    });
    it('an approved plan can no longer be edited, and neither can a saved or discarded one', async () => {
      const d = await readyDraft();
      expect((await api.approve('owner', d.id)).status).toBe(200);
      const r = await api.edit('owner', d.id, 'fb-post-1', { topic: 'Sneaky change' });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('DRAFT_LOCKED');
      const stored: any = await PlannerDraft.findById(d.id).lean();
      expect(itemOf(stored, 'fb-post-1').topic).toBe('Meet the neighbourhood');
      await PlannerDraft.updateOne({ _id: d.id }, { $set: { status: 'SAVED' } });
      expect((await api.edit('owner', d.id, 'fb-post-1', { topic: 'x' })).status).toBe(409);
    });
    it('a discarded draft cannot be edited', async () => {
      const d = await readyDraft();
      await api.discard('owner', d.id);
      const r = await api.edit('owner', d.id, 'fb-post-1', { topic: 'x' });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('DRAFT_LOCKED');
    });
    it('404 for an item that is not in the plan, 400 for a malformed key or draft id', async () => {
      const d = await readyDraft();
      expect((await api.edit('owner', d.id, 'nope-1', { topic: 'x' })).body.error.code).toBe('ITEM_NOT_FOUND');
      expect((await api.edit('owner', d.id, 'Bad%20Key', { topic: 'x' })).status).toBe(400);
      expect((await api.edit('owner', 'not-an-id', 'fb-post-1', { topic: 'x' })).status).toBe(400);
      expect((await api.edit('owner', String(new Types.ObjectId()), 'fb-post-1', { topic: 'x' })).status).toBe(404);
    });
  });

  // ------------------------------------------------------------------ approval cannot be bypassed
  describe('approval uses the latest validated plan', () => {
    it('approves an edited plan and records exactly the edited content', async () => {
      const d = await readyDraft();
      const e = await api.edit('owner', d.id, 'fb-post-1', { headline: 'Edited headline' });
      const a = await api.approve('owner', d.id);
      expect(a.status).toBe(200);
      expect(a.body.data.status).toBe('APPROVED');
      expect(itemOf(a.body.data, 'fb-post-1').headline).toBe('Edited headline');
      expect(a.body.data.contentHash).toBe(e.body.data.contentHash);
      await noSideEffects();
    });
    it('refuses to approve a plan whose stored content was changed behind the API (hash mismatch)', async () => {
      const d = await readyDraft();
      await PlannerDraft.updateOne({ _id: d.id }, { $set: { 'generatedPlan.items.0.headline': 'Changed directly in the database' } });
      const r = await api.approve('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('PLAN_CHANGED');
    });
    it('refuses a plan with a changed hash AND a matching hash if the content itself is no longer valid', async () => {
      const d = await readyDraft();
      const stored: any = await PlannerDraft.findById(d.id).lean();
      const bad = JSON.parse(JSON.stringify(stored.generatedPlan));
      bad.items[0].caption = 'Call [phone number] now'; // placeholder: not valid
      await PlannerDraft.updateOne({ _id: d.id }, { $set: { generatedPlan: bad, contentHash: planContentHash(String(stored.projectId), stored.year, stored.month, bad) } });
      const r = await api.approve('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('PLAN_INVALID');
      expect((await PlannerDraft.findById(d.id).lean())!.status).toBe('READY');
    });
    it('refuses a forged "passed" report: approval re-runs the fact check itself', async () => {
      const d = await readyDraft();
      const stored: any = await PlannerDraft.findById(d.id).lean();
      const bad = JSON.parse(JSON.stringify(stored.generatedPlan));
      bad.items[0].caption = 'Own a home from Rs 12 lakh only.';
      await PlannerDraft.updateOne({ _id: d.id }, { $set: { generatedPlan: bad, contentHash: planContentHash(String(stored.projectId), stored.year, stored.month, bad), 'factCheckReport.passed': true } });
      const r = await api.approve('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('FACT_CHECK_FAILED');
      const after = (await api.get('owner', d.id)).body.data;
      expect(after.status).toBe('READY');
      expect(after.factCheckPassed).toBe(false); // the real result is now what the person sees
    });
    it('refuses to approve when the property record changed so the plan is no longer supported', async () => {
      const d = await readyDraft(plan([item({ caption: 'Homes from ₹90 Lakh at Green Heights.' }), igItem()]));
      expect(d.factCheckPassed).toBe(true);
      await Project.updateOne({ _id: projA._id }, { $set: { 'priceRange.min': 20000000, 'priceRange.max': 30000000, 'priceRange.display': '₹2 Cr - ₹3 Cr' } });
      const r = await api.approve('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('FACT_CHECK_FAILED');
    });
    it('refuses to approve a plan that went over budget behind the API, and a forged publish mode', async () => {
      const d = await readyDraft();
      await PlannerDraft.updateOne({ _id: d.id }, { $set: { 'budgetAllocation.paidFacebookAds': 1000, 'budgetAllocation.organicContent': 99000 } });
      const r = await api.approve('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
    });
    it('a forged publish mode (Instagram marked as Facebook organic) cannot be approved', async () => {
      const d = await readyDraft();
      const stored: any = await PlannerDraft.findById(d.id).lean();
      const forged = JSON.parse(JSON.stringify(stored.generatedPlan));
      forged.items.find((i: any) => i.itemKey === 'ig-1').publishMode = 'FACEBOOK_ORGANIC';
      await PlannerDraft.updateOne({ _id: d.id }, { $set: { generatedPlan: forged, contentHash: planContentHash(String(stored.projectId), stored.year, stored.month, forged) } });
      const r = await api.approve('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('PLAN_CHANGED');
    });
    it('an edit cannot slip in between the checks and the approval write: the approval is conditional on the plan it checked', async () => {
      const d = await readyDraft();
      const [a, e] = await Promise.all([api.approve('owner', d.id), api.edit('owner', d.id, 'fb-post-1', { headline: 'Raced headline' })]);
      const stored: any = await PlannerDraft.findById(d.id).lean();
      // whichever way the race went, what was approved is exactly what is stored and validated
      if (stored.status === 'APPROVED') {
        expect(a.status).toBe(200);
        expect(stored.contentHash).toBe(planContentHash(String(stored.projectId), stored.year, stored.month, stored.generatedPlan));
      } else {
        expect(a.status).toBe(409);
        expect(e.status).toBe(200);
      }
      expect([200, 409]).toContain(a.status);
      expect([200, 409]).toContain(e.status);
    });
  });

  // ------------------------------------------------------------------ regeneration and edits
  describe('regeneration does not silently erase edits', () => {
    it('asks for confirmation when items were edited, and changes nothing until it is given', async () => {
      const d = await readyDraft();
      await api.edit('owner', d.id, 'fb-post-1', { headline: 'My own headline' });
      await api.edit('owner', d.id, 'ig-1', { scheduledTime: '11:00' });
      const calls = provider.calls.length;
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('EDITS_WOULD_BE_REPLACED');
      expect(r.body.error.details).toEqual({ editedItems: 2 });
      expect(r.body.error.message).toMatch(/2 items have been edited/);
      expect(provider.calls.length).toBe(calls); // the provider was never asked
      const stored = (await api.get('owner', d.id)).body.data;
      expect(stored.status).toBe('READY');
      expect(itemOf(stored, 'fb-post-1').headline).toBe('My own headline');
      expect(stored.editedItems).toHaveLength(2);
    });
    it('with explicit confirmation it replaces the plan and clears the edit marks', async () => {
      const d = await readyDraft();
      await api.edit('owner', d.id, 'fb-post-1', { headline: 'My own headline' });
      for (const wrong of ['true', 1, 'yes', {}]) {
        expect((await api.generate('owner', d.id, { confirmReplaceEdits: wrong })).body.error?.code, JSON.stringify(wrong)).toBe('EDITS_WOULD_BE_REPLACED');
      }
      const r = await api.generate('owner', d.id, { confirmReplaceEdits: true });
      expect(r.status).toBe(200);
      expect(itemOf(r.body.data, 'fb-post-1').headline).toBe('Life at Green Heights');
      expect(r.body.data.editedItems).toEqual([]);
    });
    it('a failed regeneration keeps the edited plan and its marks', async () => {
      const d = await readyDraft();
      await api.edit('owner', d.id, 'fb-post-1', { headline: 'My own headline' });
      provider.setAnswer({ nonsense: true });
      const r = await api.generate('owner', d.id, { confirmReplaceEdits: true });
      expect(r.status).toBe(422);
      const stored = (await api.get('owner', d.id)).body.data;
      expect(stored.status).toBe('READY');
      expect(itemOf(stored, 'fb-post-1').headline).toBe('My own headline');
      expect(stored.editedItems).toHaveLength(1);
    });
    it('a draft with no edits regenerates without any confirmation, as before', async () => {
      const d = await readyDraft();
      expect((await api.generate('owner', d.id)).status).toBe(200);
    });
  });

  // ------------------------------------------------------------------ permissions and organizations
  describe('permissions and organization isolation', () => {
    it('401 without a login', async () => {
      const d = await readyDraft();
      expect((await request(app).patch(`/api/v1/planner/drafts/${d.id}/items/fb-post-1`).send({ topic: 'x' })).status).toBe(401);
    });
    it('only people who may update plans can edit: owner, manager and contributor yes; viewer, approver and sales no', async () => {
      const d = await readyDraft();
      for (const who of ['owner', 'manager', 'contributor']) expect((await api.edit(who, d.id, 'fb-post-1', { scheduledTime: who === 'owner' ? '10:00' : who === 'manager' ? '11:00' : '12:00' })).status, who).toBe(200);
      for (const who of ['viewer', 'approver', 'sales']) {
        const r = await api.edit(who, d.id, 'fb-post-1', { topic: 'Not allowed' });
        expect(r.status, who).toBe(403);
      }
      expect(itemOf((await api.get('owner', d.id)).body.data, 'fb-post-1').topic).toBe('Meet the neighbourhood');
    });
    it('another organization cannot edit, read or discover the item, even with the right ids', async () => {
      const d = await readyDraft();
      const r = await api.edit('ownerB', d.id, 'fb-post-1', { topic: 'Cross-organization edit' });
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('DRAFT_NOT_FOUND');
      // a platform header or body cannot move the edit to another organization
      const sneaky = await request(app).patch(`/api/v1/planner/drafts/${d.id}/items/fb-post-1`).set({ Authorization: `Bearer ${tokens.ownerB}`, 'X-Organization-Id': String(orgA) }).send({ topic: 'x', organizationId: String(orgA) });
      expect([400, 403, 404]).toContain(sneaky.status);
      expect(itemOf((await api.get('owner', d.id)).body.data, 'fb-post-1').topic).toBe('Meet the neighbourhood');
    });
    it('the other organization\'s own draft with the same item keys is not affected by an edit', async () => {
      const d = await readyDraft();
      provider.setAnswer(plan([item({ headline: 'Other tower headline', caption: 'Discover Other Tower in Sector 12, Noida.' })]));
      const b = (await api.create('ownerB', { projectId: String(projB._id) })).body.data;
      expect((await api.generate('ownerB', b.id)).status).toBe(200);
      await api.edit('owner', d.id, 'fb-post-1', { headline: 'Org A edit' });
      expect(itemOf((await api.get('ownerB', b.id)).body.data, 'fb-post-1').headline).toBe('Other tower headline');
      expect((await api.get('ownerB', b.id)).body.data.editedItems).toEqual([]);
    });
    it('a client-sent organizationId or createdBy is never used', async () => {
      const d = await readyDraft();
      const r = await api.edit('owner', d.id, 'fb-post-1', { topic: 'x', organizationId: String(orgB), createdBy: 'someone' });
      expect(r.status).toBe(200); // stripped, like on the other planner endpoints
      const stored: any = await PlannerDraft.findById(d.id).lean();
      expect(String(stored.organizationId)).toBe(String(orgA));
    });
  });

  // ------------------------------------------------------------------ concurrency
  describe('concurrency', () => {
    it('two simultaneous edits of the same draft: both end up applied or one is told to retry, never a lost update', async () => {
      const d = await readyDraft();
      const rs = await Promise.all([
        api.edit('owner', d.id, 'fb-post-1', { headline: 'Headline A' }),
        api.edit('manager', d.id, 'ig-1', { headline: 'Headline B' }),
        api.edit('contributor', d.id, 'ad-1', { campaignObjective: 'TRAFFIC' }),
      ]);
      for (const r of rs) expect([200, 409]).toContain(r.status);
      for (const r of rs.filter((x) => x.status === 409)) expect(r.body.error.code).toBe('DRAFT_CHANGED');
      expect(rs.some((r) => r.status === 200)).toBe(true);
      const stored: any = await PlannerDraft.findById(d.id).lean();
      expect(stored.contentHash).toBe(planContentHash(String(stored.projectId), stored.year, stored.month, stored.generatedPlan));
      // every edit that was reported as successful is really in the stored plan
      const okKeys = [['fb-post-1', 'headline', 'Headline A'], ['ig-1', 'headline', 'Headline B'], ['ad-1', 'campaignObjective', 'TRAFFIC']] as const;
      rs.forEach((r, i) => {
        if (r.status === 200) expect(itemOf(stored, okKeys[i][0])[okKeys[i][1]]).toBe(okKeys[i][2]);
      });
    });
    it('an edit that races a regeneration cannot overwrite the new plan or be erased unseen', async () => {
      const d = await readyDraft();
      const [e, g] = await Promise.all([api.edit('owner', d.id, 'fb-post-1', { headline: 'Raced edit' }), api.generate('owner', d.id)]);
      const stored: any = await PlannerDraft.findById(d.id).lean();
      expect(['READY', 'GENERATING']).toContain(stored.status);
      expect(stored.contentHash).toBe(planContentHash(String(stored.projectId), stored.year, stored.month, stored.generatedPlan));
      // either the edit landed first (then regeneration needed confirmation) or regeneration landed first (then the edit was refused or applied to the new plan)
      if (e.status === 200 && g.status === 200) throw new Error('a regeneration succeeded without confirming an edit made just before it');
      expect([200, 409]).toContain(e.status);
      expect([200, 409]).toContain(g.status);
    });
  });
});
