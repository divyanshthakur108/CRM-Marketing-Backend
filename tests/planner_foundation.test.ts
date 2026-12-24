/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI Monthly Planner, Phase 1 (backend foundation): draft model, budget split, verified facts, plan schema, provider
 * abstraction. Fake provider and fake data only. No AI, Meta or Calendar call is possible: nothing here uses a network
 * client, and the tests assert no PlanItem is ever created.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PlannerDraft, Project, PropertyUnit, MediaAsset, BrandProfile, PlanItem, Plan } from '../src/models/index.js';
import { allocateBudget, distributeByWeights, checkPlanWithinBudget, assertAllocationValid, hasTwoDecimals, MAX_MONTHLY_BUDGET } from '../src/modules/planner/budgetAllocation.js';
import { monthlyPlanSchema, planItemSchema, validatePlanForDraft, monthlyPlanJsonSchema, isRealDate } from '../src/modules/planner/planSchema.js';
import { buildPlannerFacts, factCheckPlan, assetLabelOf } from '../src/modules/planner/verifiedFacts.js';
import { plannerDraftService, planContentHash, calendarSaveKey, canonicalJson, GENERATION_LEASE_MS } from '../src/modules/planner/draftService.js';
import { setPlanProviderOverride, getPlanProvider, type IPlanProvider } from '../src/modules/planner/planProvider.js';
import { buildOpenAiRequest } from '../src/modules/planner/openAiProvider.js';
import { buildPlanRequest, PROMPT_VERSION } from '../src/modules/planner/prompt.js';
import { FakePlanProvider } from './fakes/fakePlanProvider.js';

const oid = () => new Types.ObjectId();
const ORG_A = oid();
const ORG_B = oid();
const USER = oid();
const SECRET_PHONE = '+91 98765 00000';
const SECRET_NOTE = 'owner wants a quick sale, below-market';
const SECRET_DOC = 'https://private.example/owner-agreement.pdf';

const base = (over: Record<string, unknown> = {}) => ({
  itemKey: 'fb-post-1',
  contentType: 'POST_4x5',
  channel: 'FACEBOOK',
  classification: 'ORGANIC',
  scheduledDate: '2027-03-05',
  scheduledTime: '18:00',
  topic: 'Meet the neighbourhood',
  contentIdea: 'A photo post about the location',
  creativeBrief: 'Use an exterior photo, calm tone',
  headline: 'Life at Green Heights',
  caption: 'Discover Green Heights in Sector 12, Noida.',
  hashtags: ['#GreenHeights', '#Noida'],
  suggestedMediaId: null,
  budgetSharePercent: 20,
  campaignObjective: null,
  dailyBudget: null,
  durationDays: null,
  totalSuggestedSpend: null,
  ...over,
});
const paid = (over: Record<string, unknown> = {}) =>
  base({
    itemKey: 'ad-1',
    contentType: 'PAID_AD',
    classification: 'PAID',
    campaignObjective: 'LEADS',
    dailyBudget: 500,
    durationDays: 10,
    totalSuggestedSpend: 5000,
    budgetSharePercent: 100,
    ...over,
  });
const plan = (items: any[], over: Record<string, unknown> = {}) => ({ strategySummary: 'Build awareness, then capture leads.', paidSharePercent: 40, items, ...over });

describe('AI Monthly Planner: Phase 1 foundation', () => {
  let mongod: MongoMemoryServer;
  let projectA: any;
  let projectA2: any;
  let projectB: any;
  const ids: Record<string, string> = {};
  const provider = new FakePlanProvider();

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await PlannerDraft.init();
  });
  afterAll(async () => {
    setPlanProviderOverride(null);
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    setPlanProviderOverride(null);
    provider.calls = [];
    provider.configured = true;
    await Promise.all([PlannerDraft, Project, PropertyUnit, MediaAsset, BrandProfile, PlanItem, Plan].map((m: any) => m.deleteMany({})));

    const mk = (organizationId: Types.ObjectId, name: string, extra: Record<string, unknown> = {}) =>
      Project.create({
        organizationId,
        name,
        slug: name.toLowerCase().replace(/\s+/g, '-') + '-' + String(oid()).slice(-4),
        category: 'RESIDENTIAL',
        subtype: 'Apartments',
        status: 'ACTIVE',
        reraNumber: 'UPRERAPRJ0001',
        location: { address: 'Sector 12', city: 'Noida', microMarket: 'Sector 12', state: 'Uttar Pradesh', pincode: '201301' },
        priceRange: { min: 9000000, max: 15000000, display: '₹90 Lakh - ₹1.5 Cr' },
        amenities: ['Swimming pool', 'Gym'],
        details: { bhkConfigs: ['2 BHK', '3 BHK'], internalCommission: '4% secret' },
        ownerContacts: [{ name: 'Owner One', phone: SECRET_PHONE }],
        privateDocuments: [{ title: 'Owner agreement', url: SECRET_DOC }],
        privateNotes: SECRET_NOTE,
        ...extra,
      });
    projectA = await mk(ORG_A, 'Green Heights');
    projectA2 = await mk(ORG_A, 'Blue Meadows');
    projectB = await mk(ORG_B, 'Other Org Tower');

    const media = (over: Record<string, unknown>) =>
      MediaAsset.create({
        organizationId: ORG_A,
        projectId: projectA._id,
        filename: 'f.jpg',
        storageKey: 'SECRET/storage/key.jpg',
        url: 'https://cdn.example/SECRET.jpg',
        mimetype: 'image/jpeg',
        sizeBytes: 10,
        type: 'IMAGE',
        category: 'EXTERIOR',
        actualOrIllustrative: 'ACTUAL',
        aspectRatio: '4:5',
        isApproved: true,
        approvalStatus: 'APPROVED',
        ...over,
      });
    const original = await media({ isApproved: false, approvalStatus: 'PENDING' });
    ids.actual = String((await media({}))._id);
    ids.enhanced = String((await media({ originalMediaId: original._id }))._id);
    ids.illustrative = String((await media({ actualOrIllustrative: 'ILLUSTRATIVE', category: 'INTERIOR' }))._id);
    ids.video = String((await media({ type: 'VIDEO', mimetype: 'video/mp4', category: 'VIDEOS', aspectRatio: '9:16', duration: 20 }))._id);
    ids.pending = String(original._id);
    ids.rejected = String((await media({ isApproved: false, approvalStatus: 'REJECTED' }))._id);
    ids.unapprovedFlag = String((await media({ isApproved: false, approvalStatus: 'APPROVED' }))._id);
    ids.feedCopy = String((await media({ tags: ['feed-copy', 'ILLUSTRATIVE'], originalMediaId: original._id }))._id);
    ids.doc = String((await media({ type: 'DOCUMENT', mimetype: 'application/pdf', category: 'BROCHURE' }))._id);
    ids.otherProject = String((await media({ projectId: projectA2._id }))._id);
    ids.otherOrg = String((await media({ organizationId: ORG_B, projectId: projectB._id }))._id);

    const unit = (over: Record<string, unknown>) =>
      PropertyUnit.create({ organizationId: ORG_A, projectId: projectA._id, unitNumber: 'A-' + String(oid()).slice(-5), unitType: '2 BHK', carpetAreaSqFt: 900, price: 9500000, status: 'AVAILABLE', ...over });
    await unit({});
    await unit({ carpetAreaSqFt: 1000, price: 11000000 });
    await unit({ unitType: '3 BHK', carpetAreaSqFt: 1400, price: 15000000 });
    await unit({ unitType: '4 BHK', status: 'SOLD' });
    await unit({ unitType: '5 BHK', status: 'BLOCKED' });
    await BrandProfile.create({ organizationId: ORG_A, primaryColor: '#111111', secondaryColor: '#222222', accentColor: '#333333', tone: 'Warm and premium', supportedLanguages: ['English', 'Hinglish'], defaultDisclaimer: 'Terms apply.' });
  });

  // ---------------------------------------------------------------- budget
  describe('budget allocation', () => {
    it('splits into organic and paid that always equal the total', () => {
      for (const [total, pct] of [[100000, 40], [100001, 33.33], [7, 50], [1, 99.99], [999999, 12.34], [500000, 0], [500000, 100]] as const) {
        const a = allocateBudget({ totalBudget: total, paidPercent: pct });
        expect(a.organicContent + a.paidFacebookAds).toBe(total);
        expect(a.paidFacebookAds).toBeLessThanOrEqual(total);
        expect(Number.isInteger(a.paidFacebookAds) && Number.isInteger(a.organicContent)).toBe(true);
        expect(a.organicBasisPoints + a.paidBasisPoints).toBe(10000);
      }
    });
    it('puts the rounding remainder on the organic side', () => {
      const a = allocateBudget({ totalBudget: 100001, paidPercent: 33.33 });
      expect(a.paidFacebookAds).toBe(33330); // floor(100001 x 0.3333) = 33330.33
      expect(a.organicContent).toBe(66671);
      expect(a.remainderTo).toBe('ORGANIC');
    });
    it('is exact at large amounts (no floating point drift)', () => {
      const a = allocateBudget({ totalBudget: 99_999_999_999, paidPercent: 33.33 });
      expect(a.organicContent + a.paidFacebookAds).toBe(99_999_999_999);
    });
    it('rejects invalid, negative, fractional and non-finite amounts', () => {
      for (const bad of [0, -1, -5000, 10.5, NaN, Infinity, -Infinity, MAX_MONTHLY_BUDGET + 1, '5000' as any, null as any, undefined as any]) {
        expect(() => allocateBudget({ totalBudget: bad, paidPercent: 40 }), String(bad)).toThrow();
      }
      for (const bad of [-1, 101, NaN, Infinity, '40' as any]) expect(() => allocateBudget({ totalBudget: 1000, paidPercent: bad })).toThrow();
    });
    it('rejects an edited allocation that does not add up', () => {
      const a = allocateBudget({ totalBudget: 1000, paidPercent: 40 });
      expect(() => assertAllocationValid({ ...a, paidFacebookAds: a.paidFacebookAds + 1 })).toThrow(/must equal/);
      expect(() => assertAllocationValid({ ...a, organicContent: -1, paidFacebookAds: a.totalBudget + 1 })).toThrow();
      expect(() => assertAllocationValid({ ...a, paidBasisPoints: 1 })).toThrow();
    });
    it('distributes by weights with exact sums (largest remainder)', () => {
      for (const [amt, w] of [[100, [1, 1, 1]], [10, [33.33, 33.33, 33.34]], [0, [1, 2]], [7, [0, 0]], [1, [1, 1, 1, 1]]] as const) {
        const out = distributeByWeights(amt, [...w]);
        const all0 = w.every((x) => x === 0);
        expect(out.reduce((s, x) => s + x, 0)).toBe(all0 ? 0 : amt);
        expect(out.every((x) => Number.isInteger(x) && x >= 0)).toBe(true);
      }
      expect(distributeByWeights(100, [1, 1, 1])).toEqual([34, 33, 33]);
      expect(() => distributeByWeights(100, [1, -1])).toThrow();
      expect(() => distributeByWeights(100, [NaN])).toThrow();
    });
    it('flags a plan whose paid items exceed the paid pot, or whose organic shares exceed 100%', () => {
      const a = allocateBudget({ totalBudget: 10000, paidPercent: 40 }); // paid 4000, organic 6000
      expect(checkPlanWithinBudget([{ itemKey: 'a', classification: 'PAID', budgetSharePercent: 100, totalSuggestedSpend: 4000 }, { itemKey: 'b', classification: 'ORGANIC', budgetSharePercent: 100 }], a).ok).toBe(true);
      const over = checkPlanWithinBudget([{ itemKey: 'a', classification: 'PAID', budgetSharePercent: 100, totalSuggestedSpend: 4001 }], a);
      expect(over.ok).toBe(false);
      expect(over.issues[0]).toMatch(/paid ads budget/);
      const shares = checkPlanWithinBudget([{ itemKey: 'a', classification: 'ORGANIC', budgetSharePercent: 60 }, { itemKey: 'b', classification: 'ORGANIC', budgetSharePercent: 50 }], a);
      expect(shares.ok).toBe(false);
    });
    it('turns organic shares into rupees that never exceed the organic pot', () => {
      const a = allocateBudget({ totalBudget: 10001, paidPercent: 0 });
      const r = checkPlanWithinBudget([{ itemKey: 'a', classification: 'ORGANIC', budgetSharePercent: 33.33 }, { itemKey: 'b', classification: 'ORGANIC', budgetSharePercent: 33.33 }, { itemKey: 'c', classification: 'ORGANIC', budgetSharePercent: 33.34 }], a);
      expect(r.ok).toBe(true);
      expect(Object.values(r.organicByItem).reduce((s, x) => s + x, 0)).toBe(r.organicSpend);
      expect(r.organicSpend).toBeLessThanOrEqual(a.organicContent);
    });
  });

  // ---------------------------------------------------------------- schema
  describe('plan schema', () => {
    it('accepts valid organic, paid and Instagram items', () => {
      const ok = monthlyPlanSchema.safeParse(plan([base(), paid(), base({ itemKey: 'ig-1', channel: 'INSTAGRAM', contentType: 'INSTAGRAM_REEL' })]));
      expect(ok.success).toBe(true);
    });
    it('rejects unsupported content types and channels', () => {
      for (const bad of [{ contentType: 'LINKEDIN_POST' }, { contentType: 'PRINT_FLYER' }, { contentType: 'STORY' }, { channel: 'LINKEDIN' }, { channel: 'WHATSAPP' }, { classification: 'MIXED' }]) {
        expect(planItemSchema.safeParse(base(bad)).success, JSON.stringify(bad)).toBe(false);
      }
    });
    it('rejects invalid dates and times', () => {
      for (const d of ['2027-02-30', '2027-13-01', '2027-3-5', '05/03/2027', 'tomorrow', '', '2027-03-32']) expect(planItemSchema.safeParse(base({ scheduledDate: d })).success, d).toBe(false);
      for (const t of ['25:00', '18:60', '6pm', '18', '']) expect(planItemSchema.safeParse(base({ scheduledTime: t })).success, t).toBe(false);
      expect(isRealDate('2028-02-29')).toBe(true);
      expect(isRealDate('2027-02-29')).toBe(false);
    });
    it('rejects dates outside the draft month', () => {
      const r = validatePlanForDraft(plan([base({ scheduledDate: '2027-04-01' })]), { month: 3, year: 2027, approvedMediaIds: new Set() });
      expect(r.ok).toBe(false);
      expect(r.issues[0]).toMatch(/outside 2027-03/);
    });
    it('requires paid fields on paid items and forbids them on organic items', () => {
      expect(planItemSchema.safeParse(paid({ campaignObjective: null })).success).toBe(false);
      expect(planItemSchema.safeParse(paid({ dailyBudget: null })).success).toBe(false);
      expect(planItemSchema.safeParse(paid({ totalSuggestedSpend: 4999 })).success).toBe(false); // must equal daily x days
      expect(planItemSchema.safeParse(paid({ channel: 'INSTAGRAM' })).success).toBe(false);
      expect(planItemSchema.safeParse(paid({ contentType: 'POST_4x5' })).success).toBe(false);
      expect(planItemSchema.safeParse(base({ campaignObjective: 'LEADS' })).success).toBe(false);
      expect(planItemSchema.safeParse(base({ contentType: 'PAID_AD' })).success).toBe(false);
      expect(planItemSchema.safeParse(paid({ durationDays: 0, totalSuggestedSpend: 0 })).success).toBe(false);
      expect(planItemSchema.safeParse(paid({ dailyBudget: -5, totalSuggestedSpend: -50 })).success).toBe(false);
      expect(planItemSchema.safeParse(paid({ dailyBudget: 10.5 })).success).toBe(false);
    });
    it('labels every Instagram item planned / manual only, whatever the AI says', () => {
      const ig = planItemSchema.parse(base({ channel: 'INSTAGRAM', contentType: 'INSTAGRAM_REEL' }));
      expect(ig.publishMode).toBe('PLANNED_MANUAL_ONLY');
      expect(planItemSchema.parse(base({ channel: 'INSTAGRAM', contentType: 'POST_4x5' })).publishMode).toBe('PLANNED_MANUAL_ONLY');
      expect(planItemSchema.parse(base()).publishMode).toBe('FACEBOOK_ORGANIC');
      expect(planItemSchema.parse(paid()).publishMode).toBe('PAID_PLANNING_ONLY');
      // The AI cannot claim otherwise: an unknown/forced field is refused
      expect(planItemSchema.safeParse(base({ channel: 'INSTAGRAM', publishMode: 'FACEBOOK_ORGANIC' })).success).toBe(false);
    });
    it('rejects placeholders, empty copy, bad hashtags, bad keys and duplicate keys', () => {
      for (const bad of [{ caption: 'Price: [price] only' }, { caption: 'Call {{phone}}' }, { headline: 'TBD' }, { caption: '' }, { caption: '   ' }, { creativeBrief: 'lorem ipsum dolor' }, { hashtags: ['NoHash'] }, { hashtags: ['#has space'] }, { itemKey: 'Bad Key' }, { suggestedMediaId: 'not-an-id' }]) {
        expect(planItemSchema.safeParse(base(bad)).success, JSON.stringify(bad)).toBe(false);
      }
      expect(monthlyPlanSchema.safeParse(plan([base(), base()])).success).toBe(false);
      expect(monthlyPlanSchema.safeParse(plan([])).success).toBe(false);
      expect(monthlyPlanSchema.safeParse({ ...plan([base()]), extra: 1 }).success).toBe(false);
    });
    it('only accepts approved media of this property as a suggestion', () => {
      const ctx = { month: 3, year: 2027, approvedMediaIds: new Set([ids.actual]) };
      expect(validatePlanForDraft(plan([base({ suggestedMediaId: ids.actual })]), ctx).ok).toBe(true);
      const bad = validatePlanForDraft(plan([base({ suggestedMediaId: ids.pending })]), ctx);
      expect(bad.ok).toBe(false);
      expect(bad.issues[0]).toMatch(/not an approved asset/);
    });
    it('exports a strict JSON Schema that OpenAI structured output can use', () => {
      const s = monthlyPlanJsonSchema() as any;
      const item = s.properties.items.items;
      expect(s.additionalProperties).toBe(false);
      expect(item.additionalProperties).toBe(false);
      // strict mode: every property is required
      expect([...item.required].sort()).toEqual(Object.keys(item.properties).sort());
      expect(item.properties.contentType.enum).toContain('POST_4x5');
      expect(item.properties.contentType.enum).not.toContain('LINKEDIN_POST');
      expect(JSON.stringify(s)).not.toContain('publishMode'); // derived by the server, not asked of the AI
    });
  });

  // ---------------------------------------------------------------- facts
  describe('verified facts', () => {
    it('never includes owner contacts, private documents, private notes or storage details', async () => {
      // the secrets really are stored on the project, so the check below is meaningful
      const stored = await Project.findById(projectA._id).lean();
      expect(JSON.stringify(stored)).toContain(SECRET_PHONE);
      expect(JSON.stringify(stored)).toContain(SECRET_NOTE);
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const dump = JSON.stringify(f);
      for (const leak of [SECRET_PHONE, 'Owner One', SECRET_DOC, SECRET_NOTE, 'internalCommission', '4% secret', 'SECRET/storage', 'cdn.example', 'ownerContacts', 'privateNotes', 'privateDocuments']) {
        expect(dump, leak).not.toContain(leak);
      }
      expect(f.factsBlock).not.toContain(SECRET_PHONE);
      const request = buildPlanRequest(f, { month: 3, year: 2027, totalMonthlyBudget: 100000, budgetAllocation: undefined, preferences: {} } as any);
      expect(JSON.stringify(request)).not.toContain(SECRET_NOTE);
    });
    it('includes only approved images and videos of this project', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const got = f.media.map((m) => m.mediaId).sort();
      expect(got).toEqual([ids.actual, ids.enhanced, ids.illustrative, ids.video].sort());
      for (const excluded of [ids.pending, ids.rejected, ids.unapprovedFlag, ids.doc, ids.feedCopy, ids.otherProject, ids.otherOrg]) expect(got).not.toContain(excluded);
    });
    it('preserves the stored ACTUAL / ILLUSTRATIVE label and never infers ENHANCED', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const m = (id: string) => f.media.find((x) => x.mediaId === id)!;
      expect(m(ids.actual)).toMatchObject({ label: 'ACTUAL', hasLinkedOriginal: false });
      // an ACTUAL file with a linked original is NOT promoted to ENHANCED: the library cannot say that
      expect(m(ids.enhanced)).toMatchObject({ label: 'ACTUAL', hasLinkedOriginal: true });
      expect(m(ids.illustrative).label).toBe('ILLUSTRATIVE');
      expect(JSON.stringify(f)).not.toContain('ENHANCED');
      expect(f.factsBlock).not.toContain('ENHANCED');
      expect(f.factsBlock).toContain('[ILLUSTRATIVE]');
      expect(f.factsBlock).toContain('(original linked)');
      // helper level: ILLUSTRATIVE stays ILLUSTRATIVE even with a link; nothing returns ENHANCED
      expect(assetLabelOf({ actualOrIllustrative: 'ILLUSTRATIVE', originalMediaId: oid() } as any)).toBe('ILLUSTRATIVE');
      expect(assetLabelOf({ actualOrIllustrative: 'ACTUAL', originalMediaId: oid() } as any)).toBe('ACTUAL');
    });
    it('leaves out one-off feed copies, which are not library photos', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      expect(f.media.map((x) => x.mediaId)).not.toContain(ids.feedCopy);
    });
    it('summarises only AVAILABLE units, without unit numbers', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      expect(f.units.map((u) => u.unitType).sort()).toEqual(['2 BHK', '3 BHK']);
      const two = f.units.find((u) => u.unitType === '2 BHK')!;
      expect(two).toMatchObject({ availableCount: 2, carpetAreaSqFt: { min: 900, max: 1000 }, price: { min: 9500000, max: 11000000 } });
      expect(JSON.stringify(f.units)).not.toContain('A-');
    });
    it('includes brand tone and the existing no-invention rules', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      expect(f.brand).toMatchObject({ tone: 'Warm and premium', defaultDisclaimer: 'Terms apply.' });
      expect(f.rules).toContain('Use ONLY the facts listed above');
      // The existing checker's baseline (reused as is) counts every unit type of the project, including sold and blocked ones
      expect([...f.checker.allowedBhk].sort()).toEqual([2, 3, 4, 5]);
    });
    it('isolates organizations and projects', async () => {
      await expect(buildPlannerFacts(ORG_B, projectA._id)).rejects.toMatchObject({ statusCode: 404 });
      await expect(buildPlannerFacts(ORG_A, projectB._id)).rejects.toMatchObject({ statusCode: 404 });
      const other = await buildPlannerFacts(ORG_A, projectA2._id);
      expect(other.media.map((m) => m.mediaId)).toEqual([ids.otherProject]);
      expect(other.units).toEqual([]);
      await expect(buildPlannerFacts(ORG_A, 'nope')).rejects.toMatchObject({ statusCode: 400 });
    });
    it('fact-checks plan copy with the existing checker', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const okPlan = monthlyPlanSchema.parse(plan([base({ caption: 'Spacious 2 BHK and 3 BHK homes.' })]));
      expect(factCheckPlan(okPlan, f).passed).toBe(true);
      const badPlan = monthlyPlanSchema.parse(plan([base({ caption: 'Luxurious 7 BHK penthouses from ₹1 Cr.' })]));
      const report = factCheckPlan(badPlan, f);
      expect(report.passed).toBe(false);
      expect(report.items[0].issues.join(' ')).toMatch(/7 BHK/);
    });
    it('notes illustrative media, and asks for a human check where a link makes the label uncertain', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const p = monthlyPlanSchema.parse(plan([base({ suggestedMediaId: ids.illustrative }), base({ itemKey: 'bb', suggestedMediaId: ids.enhanced }), base({ itemKey: 'cc', suggestedMediaId: ids.actual })]));
      const r = factCheckPlan(p, f);
      expect(r.mediaNotes.map((n) => n.itemKey).sort()).toEqual([plan([base()]).items[0].itemKey, 'bb'].sort());
      expect(r.mediaNotes.find((n) => n.itemKey === 'bb')!.note).toMatch(/confirm the label/);
      expect(r.mediaNotes.find((n) => n.itemKey !== 'bb')!.note).toMatch(/illustrative/);
      expect(r.mediaNotes.every((n) => n.label === 'ACTUAL' || n.label === 'ILLUSTRATIVE')).toBe(true);
    });
    it('flags a RERA claim when the property has no RERA number', async () => {
      await Project.updateOne({ _id: projectA._id }, { $set: { reraNumber: '' } });
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const r = factCheckPlan(monthlyPlanSchema.parse(plan([base({ caption: 'RERA approved project in Noida.' })])), f);
      expect(r.passed).toBe(false);
    });
  });

  // ---------------------------------------------------------------- model + identity
  describe('PlannerDraft model and identity', () => {
    const input = (over: Record<string, unknown> = {}) => ({ projectId: String(projectA._id), month: 3, year: 2027, totalMonthlyBudget: 100000, paidPercent: 40, ...over });

    it('creates a draft with the split stored, INR, status DRAFT and nothing generated', async () => {
      const d = await plannerDraftService.createDraft(ORG_A, USER, input());
      expect(d).toMatchObject({ status: 'DRAFT', currency: 'INR', totalMonthlyBudget: 100000 });
      expect(d.budgetAllocation).toMatchObject({ paidFacebookAds: 40000, organicContent: 60000, source: 'USER' });
      expect(d.generatedPlan).toBeUndefined();
      expect(d.contentHash).toBeUndefined();
      expect(d.activeKey).toBeTruthy();
    });
    it('the budget is the ADS budget: with no split given it is all paid ads and nothing is set aside for content', async () => {
      const d = await plannerDraftService.createDraft(ORG_A, USER, input({ paidPercent: undefined }));
      expect(d.budgetAllocation).toMatchObject({ totalBudget: 100000, paidFacebookAds: 100000, organicContent: 0, paidBasisPoints: 10000, organicBasisPoints: 0 });
    });
    it('validates the model itself', async () => {
      const mk = (over: Record<string, unknown>) => PlannerDraft.create({ organizationId: ORG_A, projectId: projectA._id, month: 3, year: 2027, totalMonthlyBudget: 1000, createdBy: USER, ...over });
      await expect(mk({ month: 13 })).rejects.toThrow();
      await expect(mk({ month: 0 })).rejects.toThrow();
      await expect(mk({ year: 1999 })).rejects.toThrow();
      await expect(mk({ totalMonthlyBudget: 0 })).rejects.toThrow();
      await expect(mk({ totalMonthlyBudget: -5 })).rejects.toThrow();
      await expect(mk({ totalMonthlyBudget: 10.5 })).rejects.toThrow();
      await expect(mk({ currency: 'USD' })).rejects.toThrow();
      await expect(mk({ status: 'LIVE' })).rejects.toThrow();
      await expect(mk({ contentHash: 'abc' })).rejects.toThrow();
      await expect(mk({ organizationId: undefined })).rejects.toThrow();
      await expect(mk({ createdBy: undefined })).rejects.toThrow();
      await expect(mk({ preferences: { organicPostsPerWeek: 50 } })).rejects.toThrow();
      await expect(mk({ budgetAllocation: { totalBudget: 1000, organicContent: 1, paidFacebookAds: 1, organicBasisPoints: 5000, paidBasisPoints: 5000, source: 'USER' }, activeKey: 'x' })).resolves.toBeTruthy();
    });
    it('rejects bad input before saving', async () => {
      for (const bad of [{ month: 13 }, { totalMonthlyBudget: -1 }, { totalMonthlyBudget: 10.5 }, { paidPercent: 120 }, { projectId: 'x' }, { surprise: 1 }]) {
        await expect(plannerDraftService.createDraft(ORG_A, USER, input(bad) as any), JSON.stringify(bad)).rejects.toMatchObject({ statusCode: 400 });
      }
      expect(await PlannerDraft.countDocuments()).toBe(0);
    });
    it('blocks a second live draft for the same project and month', async () => {
      const first = await plannerDraftService.createDraft(ORG_A, USER, input());
      await expect(plannerDraftService.createDraft(ORG_A, USER, input({ totalMonthlyBudget: 5000 }))).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_EXISTS', details: { draftId: String(first._id) } });
      expect(await PlannerDraft.countDocuments()).toBe(1);
    });
    it('blocks two simultaneous creates for the same project and month', async () => {
      const results = await Promise.allSettled([1, 2, 3, 4].map(() => plannerDraftService.createDraft(ORG_A, USER, input())));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await PlannerDraft.countDocuments()).toBe(1);
    });
    it('allows separate drafts for different projects, months and years', async () => {
      await plannerDraftService.createDraft(ORG_A, USER, input());
      await plannerDraftService.createDraft(ORG_A, USER, input({ projectId: String(projectA2._id) }));
      await plannerDraftService.createDraft(ORG_A, USER, input({ month: 4 }));
      await plannerDraftService.createDraft(ORG_A, USER, input({ year: 2028 }));
      expect(await PlannerDraft.countDocuments()).toBe(4);
    });
    it('lets a discarded draft be replaced', async () => {
      const first = await plannerDraftService.createDraft(ORG_A, USER, input());
      const discarded = await plannerDraftService.discardDraft(ORG_A, String(first._id));
      expect(discarded.status).toBe('DISCARDED');
      expect(discarded.activeKey).toBeUndefined();
      const second = await plannerDraftService.createDraft(ORG_A, USER, input());
      expect(String(second._id)).not.toBe(String(first._id));
    });
    it('isolates organizations: no cross-organization project, read or discard', async () => {
      await expect(plannerDraftService.createDraft(ORG_A, USER, input({ projectId: String(projectB._id) }))).rejects.toMatchObject({ statusCode: 404 });
      await expect(plannerDraftService.createDraft(ORG_B, USER, input())).rejects.toMatchObject({ statusCode: 404 });
      const d = await plannerDraftService.createDraft(ORG_A, USER, input());
      await expect(plannerDraftService.getDraft(ORG_B, String(d._id))).rejects.toMatchObject({ statusCode: 404 });
      await expect(plannerDraftService.discardDraft(ORG_B, String(d._id))).rejects.toMatchObject({ statusCode: 404 });
      await expect(plannerDraftService.setPaidShare(ORG_B, String(d._id), 10)).rejects.toMatchObject({ statusCode: 404 });
      expect((await plannerDraftService.list(ORG_B)).length).toBe(0);
      expect((await plannerDraftService.list(ORG_A)).length).toBe(1);
    });
    it('isolates projects in listings', async () => {
      await plannerDraftService.createDraft(ORG_A, USER, input());
      await plannerDraftService.createDraft(ORG_A, USER, input({ projectId: String(projectA2._id) }));
      expect((await plannerDraftService.list(ORG_A, { projectId: String(projectA2._id) })).length).toBe(1);
    });
    it('keeps the split editable before approval and always valid', async () => {
      const d = await plannerDraftService.createDraft(ORG_A, USER, input());
      const e = await plannerDraftService.setPaidShare(ORG_A, String(d._id), 25.5);
      expect(e.budgetAllocation!.paidFacebookAds + e.budgetAllocation!.organicContent).toBe(100000);
      await expect(plannerDraftService.setPaidShare(ORG_A, String(d._id), 101)).rejects.toMatchObject({ statusCode: 400 });
    });
    it('has the identity, hash and per-item key ready for a Calendar save', () => {
      expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
      const h1 = planContentHash('p', 2027, 3, { a: 1, b: 2 });
      expect(h1).toMatch(/^[a-f0-9]{64}$/);
      expect(planContentHash('p', 2027, 3, { b: 2, a: 1 })).toBe(h1);
      expect(planContentHash('p', 2027, 3, { a: 1, b: 3 })).not.toBe(h1);
      expect(planContentHash('q', 2027, 3, { a: 1, b: 2 })).not.toBe(h1);
      expect(calendarSaveKey('d1', 'fb-post-1')).toBe('planner:d1:fb-post-1');
      expect(calendarSaveKey('d1', 'fb-post-1')).toBe(calendarSaveKey('d1', 'fb-post-1'));
    });
  });

  // ---------------------------------------------------------------- generation (fake provider) + no fabrication
  describe('generation through the provider abstraction', () => {
    const newDraft = (over: Record<string, unknown> = {}) =>
      plannerDraftService.createDraft(ORG_A, USER, { projectId: String(projectA._id), month: 3, year: 2027, totalMonthlyBudget: 100000, paidPercent: 40, ...over } as any);
    const goodPlan = () => plan([base({ suggestedMediaId: ids.actual }), base({ itemKey: 'ig-1', channel: 'INSTAGRAM', contentType: 'INSTAGRAM_REEL', scheduledDate: '2027-03-09', budgetSharePercent: 30 }), paid()]);

    it('returns no content at all when no provider is configured (production default)', async () => {
      expect(getPlanProvider().isConfigured()).toBe(false);
      await expect(getPlanProvider().generatePlan({} as any)).rejects.toMatchObject({ statusCode: 503, code: 'PLANNER_AI_NOT_CONFIGURED' });
      const d = await newDraft();
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 503 });
      const after = await PlannerDraft.findById(d._id);
      expect(after!.status).toBe('DRAFT');
      expect(after!.generatedPlan).toBeUndefined();
      expect(after!.contentHash).toBeUndefined();
    });
    it('refuses when the installed provider says it is not configured', async () => {
      provider.configured = false;
      setPlanProviderOverride(provider);
      const d = await newDraft();
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ code: 'PLANNER_AI_NOT_CONFIGURED' });
      expect(provider.calls).toHaveLength(0);
    });
    it('stores a validated, fact-checked plan with provider metadata and a content hash', async () => {
      provider.setAnswer(goodPlan());
      setPlanProviderOverride(provider);
      const d = await newDraft();
      const out = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      expect(out.status).toBe('READY');
      expect(out.ai).toMatchObject({ provider: 'fake', model: 'fake-model-1' });
      expect(out.promptVersion).toBe(PROMPT_VERSION);
      expect(out.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect((out.factCheckReport as any).passed).toBe(true);
      const items = (out.generatedPlan as any).items;
      expect(items.find((i: any) => i.itemKey === 'ig-1').publishMode).toBe('PLANNED_MANUAL_ONLY');
      expect(items.find((i: any) => i.itemKey === 'ad-1').publishMode).toBe('PAID_PLANNING_ONLY');
      expect(provider.calls).toHaveLength(1);
      expect(provider.calls[0].userPrompt).toContain('Green Heights');
      expect(provider.calls[0].systemPrompt).toContain('Use ONLY the facts listed above');
    });
    it('creates no Calendar item and no Plan', async () => {
      provider.setAnswer(goodPlan());
      setPlanProviderOverride(provider);
      const d = await newDraft();
      await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await plannerDraftService.approveDraft(ORG_A, String(d._id), USER);
      expect(await PlanItem.countDocuments()).toBe(0);
      expect(await Plan.countDocuments()).toBe(0);
    });
    it('rejects an invalid AI answer and keeps the draft as it was (no fabricated fallback)', async () => {
      setPlanProviderOverride(provider);
      for (const bad of [{}, null, 'text', plan([base({ contentType: 'LINKEDIN_POST' })]), plan([base({ scheduledDate: '2027-04-02' })]), plan([base({ suggestedMediaId: ids.rejected })])]) {
        provider.setAnswer(bad);
        const d = await newDraft();
        await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 422, code: 'PLANNER_INVALID_PLAN' });
        const after = await PlannerDraft.findById(d._id);
        expect(after!.status).toBe('DRAFT');
        expect(after!.generatedPlan).toBeUndefined();
        expect(after!.generationError).toMatch(/not a valid plan/);
        await plannerDraftService.discardDraft(ORG_A, String(d._id));
      }
    });
    it('rejects a plan that is over budget', async () => {
      provider.setAnswer(plan([paid({ dailyBudget: 5000, durationDays: 10, totalSuggestedSpend: 50000 })]));
      setPlanProviderOverride(provider);
      const d = await newDraft(); // paid pot is 40000
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ code: 'PLAN_EXCEEDS_BUDGET' });
      expect((await PlannerDraft.findById(d._id))!.generatedPlan).toBeUndefined();
    });
    it('a draft that has no stored split (older records) still gets the AI share, marked AI_PROPOSED; a stored split is never overwritten', async () => {
      provider.setAnswer(plan([base({ budgetSharePercent: 50 }), paid({ dailyBudget: 100, durationDays: 10, totalSuggestedSpend: 1000 })], { paidSharePercent: 30 }));
      setPlanProviderOverride(provider);
      const d = await newDraft({ paidPercent: undefined });
      await PlannerDraft.updateOne({ _id: d._id }, { $unset: { budgetAllocation: 1 } });
      const out = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      expect(out.budgetAllocation).toMatchObject({ source: 'AI_PROPOSED', paidFacebookAds: 30000, organicContent: 70000 });
      // and a user's split is never overwritten
      const d2 = await newDraft({ month: 4, paidPercent: 10 });
      provider.setAnswer(plan([base({ scheduledDate: '2027-04-05' })], { paidSharePercent: 90 }));
      const out2 = await plannerDraftService.generateIntoDraft(ORG_A, String(d2._id));
      expect(out2.budgetAllocation).toMatchObject({ source: 'USER', paidFacebookAds: 10000 });
    });
    it('a provider failure puts the draft back and reports a safe message', async () => {
      provider.setAnswer(() => {
        throw new Error('401 from upstream with key sk-SECRET-KEY-123');
      });
      setPlanProviderOverride(provider);
      const d = await newDraft();
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 502, code: 'PLANNER_AI_FAILED' });
      const after = await PlannerDraft.findById(d._id);
      expect(after!.status).toBe('DRAFT');
      expect(JSON.stringify(after)).not.toContain('sk-SECRET');
    });
    it('only one of two simultaneous generations runs', async () => {
      provider.setAnswer(goodPlan());
      setPlanProviderOverride(provider);
      const d = await newDraft();
      const r = await Promise.allSettled([plannerDraftService.generateIntoDraft(ORG_A, String(d._id)), plannerDraftService.generateIntoDraft(ORG_A, String(d._id))]);
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(provider.calls).toHaveLength(1);
    });
    it('cannot generate into another organization\'s draft', async () => {
      provider.setAnswer(goodPlan());
      setPlanProviderOverride(provider);
      const d = await newDraft();
      await expect(plannerDraftService.generateIntoDraft(ORG_B, String(d._id))).rejects.toMatchObject({ statusCode: 404 });
      expect(provider.calls).toHaveLength(0);
    });
    it('refuses approval while claims are unverified, and keeps the content hash stable for an unchanged plan', async () => {
      provider.setAnswer(plan([base({ caption: 'Exclusive 9 BHK mansions.' })]));
      setPlanProviderOverride(provider);
      const d = await newDraft();
      const out = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      expect((out.factCheckReport as any).passed).toBe(false);
      await expect(plannerDraftService.approveDraft(ORG_A, String(d._id), USER)).rejects.toMatchObject({ code: 'FACT_CHECK_FAILED' });

      provider.setAnswer(goodPlan());
      const a = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      const hash = a.contentHash;
      const b = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      expect(b.contentHash).toBe(hash);
    });
    it('approval is only for a READY draft, and the split locks afterwards', async () => {
      provider.setAnswer(goodPlan());
      setPlanProviderOverride(provider);
      const d = await newDraft();
      await expect(plannerDraftService.approveDraft(ORG_A, String(d._id), USER)).rejects.toMatchObject({ code: 'DRAFT_NOT_READY' });
      await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      const ok = await plannerDraftService.approveDraft(ORG_A, String(d._id), USER);
      expect(ok.status).toBe('APPROVED');
      expect(String(ok.approvedBy)).toBe(String(USER));
      await expect(plannerDraftService.setPaidShare(ORG_A, String(d._id), 10)).rejects.toMatchObject({ code: 'DRAFT_LOCKED' });
    });
    it('a new split must still fit an already generated plan', async () => {
      provider.setAnswer(goodPlan()); // paid item spends 5000
      setPlanProviderOverride(provider);
      const d = await newDraft();
      await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await expect(plannerDraftService.setPaidShare(ORG_A, String(d._id), 1)).rejects.toMatchObject({ code: 'PLAN_EXCEEDS_BUDGET' });
    });
  });

  // ---------------------------------------------------------------- OpenAI compatibility
  describe('OpenAI compatibility (design only, nothing is sent)', () => {
    it('builds a strict structured-output request body', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const req = buildPlanRequest(f, { month: 3, year: 2027, totalMonthlyBudget: 100000, budgetAllocation: allocateBudget({ totalBudget: 100000, paidPercent: 40 }), preferences: {} } as any);
      const body = buildOpenAiRequest('any-model-name', req) as any;
      expect(body.text.format.type).toBe('json_schema');
      expect(body.text.format.strict).toBe(true);
      expect(body.text.format.schema.additionalProperties).toBe(false);
      expect(body.input.map((m: any) => m.role)).toEqual(['system', 'user']);
      expect(body.input[1].content).toContain('INR 40000');
      expect(body.store).toBe(false);
      expect(JSON.stringify(body)).not.toMatch(/api[_-]?key|authorization|Bearer/i);
    });
    it('the provider interface is swappable: any implementation works', async () => {
      class Other extends FakePlanProvider {
        readonly name2 = 'other';
      }
      const other = new Other(plan([base()]));
      setPlanProviderOverride(other);
      const d = await plannerDraftService.createDraft(ORG_A, USER, { projectId: String(projectA._id), month: 3, year: 2027, totalMonthlyBudget: 50000, paidPercent: 0 });
      const out = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      expect(out.status).toBe('READY');
    });
  });

  // ---------------------------------------------------------------- review 2: configuration vs availability
  describe('property configuration vs available inventory', () => {
    it('keeps configuration and availability apart', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      expect(f.inventory.configurations).toEqual(['2 BHK', '3 BHK', '4 BHK', '5 BHK']); // sold/blocked types are still valid configurations
      expect(f.inventory.available).toEqual(['2 BHK', '3 BHK']);
      expect(f.inventory.noneAvailable).toEqual(['4 BHK', '5 BHK']);
      expect(f.inventory.notTracked).toEqual([]);
      expect(f.units.map((u) => u.unitType).sort()).toEqual(['2 BHK', '3 BHK']); // never lists sold or blocked as available
      expect(f.units.reduce((n, u) => n + u.availableCount, 0)).toBe(3);
    });
    it('never counts sold or blocked units as available, even within an available type', async () => {
      await PropertyUnit.create({ organizationId: ORG_A, projectId: projectA._id, unitNumber: 'S-1', unitType: '2 BHK', carpetAreaSqFt: 5000, price: 1, status: 'SOLD' });
      await PropertyUnit.create({ organizationId: ORG_A, projectId: projectA._id, unitNumber: 'B-1', unitType: '2 BHK', carpetAreaSqFt: 1, price: 999999999, status: 'BLOCKED' });
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const two = f.units.find((u) => u.unitType === '2 BHK')!;
      expect(two.availableCount).toBe(2); // unchanged
      expect(two.carpetAreaSqFt).toEqual({ min: 900, max: 1000 }); // the sold/blocked sizes and prices are not in the range
      expect(two.price).toEqual({ min: 9500000, max: 11000000 });
    });
    it('a project whose units are all sold has configurations but nothing available', async () => {
      await PropertyUnit.updateMany({ projectId: projectA._id }, { $set: { status: 'SOLD' } });
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      expect(f.units).toEqual([]);
      expect(f.inventory.available).toEqual([]);
      expect(f.inventory.noneAvailable).toEqual(['2 BHK', '3 BHK', '4 BHK', '5 BHK']);
      expect(f.factsBlock).toContain('No unit currently available');
      expect(f.factsBlock).not.toContain('Available units now');
    });
    it('a declared configuration with no unit records is "not recorded", not "sold"', async () => {
      await Project.updateOne({ _id: projectA._id }, { $set: { 'details.bhkConfigs': ['2 BHK', '3 BHK', 'Penthouse', '2bhk'] } });
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      expect(f.inventory.notTracked).toEqual(['Penthouse']);
      expect(f.inventory.configurations.filter((c) => /^2\s*bhk$/i.test(c))).toHaveLength(1); // "2bhk" is the same type as "2 BHK"
      expect(f.inventory.noneAvailable).not.toContain('Penthouse');
    });
    it('a property with no unit records at all says availability is not recorded', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA2._id);
      expect(f.inventory.available).toEqual([]);
      expect(f.inventory.noneAvailable).toEqual([]);
      expect(f.inventory.notTracked).toEqual(['2 BHK', '3 BHK']);
    });
    it('puts the rule in front of the AI', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const req = buildPlanRequest(f, { month: 3, year: 2027, totalMonthlyBudget: 1000, budgetAllocation: undefined, preferences: {} } as any);
      expect(req.systemPrompt).toContain('Only say a home type is available if it is listed under Available units now');
      expect(req.systemPrompt).toContain('4 BHK, 5 BHK');
    });
    it('the fact check accepts a sold-out type as a configuration but not as available', async () => {
      const f = await buildPlannerFacts(ORG_A, projectA._id);
      const check = (caption: string) => factCheckPlan(monthlyPlanSchema.parse(plan([base({ caption })])), f);
      expect(check('The tower includes 4 BHK residences with a private terrace.').passed).toBe(true); // valid configuration
      expect(check('Book your 2 BHK today. Few units left in 3 BHK.').passed).toBe(true); // available types
      const bad = check('4 BHK homes available now, book today.');
      expect(bad.passed).toBe(false);
      expect(bad.items[0].issues.join(' ')).toMatch(/4 BHK has no unit currently available/);
      expect(check('Limited units: book a 5 BHK.').passed).toBe(false);
      expect(check('Love the 4 BHK layout. Our 2 BHK is available.').passed).toBe(true); // different sentences
    });
  });

  // ---------------------------------------------------------------- review 3: budget
  describe('budget validation: boundaries and combined items', () => {
    const A = (total = 10000, pct = 40) => allocateBudget({ totalBudget: total, paidPercent: pct }); // paid 4000 / organic 6000
    const P = (key: string, daily: number, days: number, extra: Record<string, unknown> = {}) => ({ itemKey: key, classification: 'PAID' as const, budgetSharePercent: 100, dailyBudget: daily, durationDays: days, totalSuggestedSpend: daily * days, ...extra });
    const O = (key: string, share: number) => ({ itemKey: key, classification: 'ORGANIC' as const, budgetSharePercent: share });

    it('paid items together may equal the paid pot, never exceed it', () => {
      expect(checkPlanWithinBudget([P('a', 100, 10), P('b', 200, 10), P('c', 100, 10)], A()).ok).toBe(true); // 1000+2000+1000 = 4000 exactly
      const over = checkPlanWithinBudget([P('a', 100, 10), P('b', 200, 10), P('c', 100, 10), P('d', 1, 1)], A()); // 4001
      expect(over.ok).toBe(false);
      expect(over.paidSpend).toBe(4001);
      expect(over.issues.join(' ')).toMatch(/more than the paid ads budget of 4000/);
    });
    it('many small paid items add up correctly (no per-item rounding hides an overrun)', () => {
      const many = Array.from({ length: 31 }, (_, i) => P('p' + (i + 10), 1, 130)); // 31 x 130 = 4030
      expect(checkPlanWithinBudget(many, A()).ok).toBe(false);
      expect(checkPlanWithinBudget(many.slice(0, 30), A()).ok).toBe(true); // 3900
    });
    it('a paid item is refused when there is no paid budget at all', () => {
      expect(checkPlanWithinBudget([P('a', 1, 1)], A(10000, 0)).ok).toBe(false);
      expect(checkPlanWithinBudget([O('o', 100)], A(10000, 0)).ok).toBe(true);
      expect(checkPlanWithinBudget([P('a', 1, 1)], A(10000, 100)).ok).toBe(true);
    });
    it('re-checks daily x duration = total for every paid item, even if the plan was edited later', () => {
      expect(checkPlanWithinBudget([P('a', 100, 10, { totalSuggestedSpend: 999 })], A()).issues.join(' ')).toMatch(/daily budget x duration/);
      expect(checkPlanWithinBudget([P('a', 100, 10, { durationDays: 0, totalSuggestedSpend: 0 })], A()).ok).toBe(false);
      expect(checkPlanWithinBudget([P('a', 100, 10, { dailyBudget: 100.5 })], A()).ok).toBe(false);
      expect(checkPlanWithinBudget([P('a', 100, 10, { dailyBudget: -100, totalSuggestedSpend: -1000 })], A()).ok).toBe(false);
      for (const bad of [NaN, Infinity, -1, 10.5]) expect(checkPlanWithinBudget([P('a', 1, 1, { totalSuggestedSpend: bad })], A()).ok, String(bad)).toBe(false);
    });
    it('a paid item with a nonsense share cannot hide an overrun or cause a false one', () => {
      const r = checkPlanWithinBudget([P('a', 100, 10, { budgetSharePercent: 100 }), P('b', 100, 10, { budgetSharePercent: 100 })], A()); // shares total 200, spend 2000
      expect(r.ok).toBe(true); // paid spend is what counts
      expect(checkPlanWithinBudget([P('a', 100, 41, { budgetSharePercent: 1 })], A()).ok).toBe(false); // 4100 > 4000 whatever the share says
    });
    it('organic shares may total exactly 100% of the organic budget, not more', () => {
      const exact = checkPlanWithinBudget([O('a', 33.33), O('b', 33.33), O('c', 33.34)], A());
      expect(exact.ok).toBe(true);
      expect(exact.organicSpend).toBe(6000);
      expect(Object.values(exact.organicByItem).reduce((x, y) => x + y, 0)).toBe(6000);
      const over = checkPlanWithinBudget([O('a', 33.33), O('b', 33.33), O('c', 33.35)], A()); // 100.01%
      expect(over.ok).toBe(false);
      expect(over.issues.join(' ')).toMatch(/more than 100%/);
    });
    it('shares with more than two decimals, negative or non-finite are refused', () => {
      expect(hasTwoDecimals(33.33)).toBe(true);
      expect(hasTwoDecimals(33.333)).toBe(false);
      for (const bad of [33.333, -1, 101, NaN, Infinity]) expect(checkPlanWithinBudget([O('a', bad)], A()).ok, String(bad)).toBe(false);
      expect(planItemSchema.safeParse(base({ budgetSharePercent: 12.345 })).success).toBe(false);
      expect(planItemSchema.safeParse(base({ budgetSharePercent: 12.34 })).success).toBe(true);
    });
    it('item rupee amounts never overrun the organic pot, across thousands of random plans', () => {
      let seed = 12345;
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      for (let t = 0; t < 400; t++) {
        const total = 1 + rnd(2_000_000_000);
        const alloc = allocateBudget({ totalBudget: total, paidPercent: rnd(10001) / 100 });
        const n = 1 + rnd(25);
        // random shares in basis points that add up to at most 100%
        let left = 10000;
        const items = Array.from({ length: n }, (_, i) => {
          const bp = Math.min(left, rnd(Math.ceil(10000 / n) + 200));
          left -= bp;
          return O('o' + (i + 10), bp / 100);
        });
        const r = checkPlanWithinBudget(items, alloc);
        expect(r.ok, `total=${total}`).toBe(true);
        const parts = Object.values(r.organicByItem);
        expect(parts.every((x) => Number.isInteger(x) && x >= 0)).toBe(true);
        expect(parts.reduce((x, y) => x + y, 0)).toBeLessThanOrEqual(alloc.organicContent);
        expect(r.organicSpend + alloc.paidFacebookAds).toBeLessThanOrEqual(alloc.totalBudget);
      }
    });
    it('combined plan: paid + organic together stay within the approved total, at the boundary', () => {
      const a = allocateBudget({ totalBudget: 100001, paidPercent: 33.33 });
      const spend = a.paidFacebookAds; // 33330
      const ok = checkPlanWithinBudget([P('a', spend, 1), O('o1', 50), O('o2', 50)], a);
      expect(ok.ok).toBe(true);
      expect(ok.paidSpend + ok.organicSpend).toBe(a.totalBudget);
      expect(checkPlanWithinBudget([P('a', spend + 1, 1), O('o1', 50), O('o2', 50)], a).ok).toBe(false);
    });
    it('a tampered or inconsistent allocation is refused', () => {
      const a = A();
      expect(() => checkPlanWithinBudget([], { ...a, paidFacebookAds: a.paidFacebookAds + 1 })).toThrow();
      expect(() => checkPlanWithinBudget([], { ...a, organicContent: -1, paidFacebookAds: a.totalBudget + 1 })).toThrow();
    });
    it('a paid run must finish inside the draft month', () => {
      const ctx = { month: 3, year: 2027, approvedMediaIds: new Set<string>() };
      const run = (date: string, days: number) => validatePlanForDraft(plan([paid({ scheduledDate: date, durationDays: days, dailyBudget: 100, totalSuggestedSpend: 100 * days })]), ctx);
      expect(run('2027-03-22', 10).ok).toBe(true); // ends 31 March exactly
      const spill = run('2027-03-23', 10); // ends 1 April
      expect(spill.ok).toBe(false);
      expect(spill.issues.join(' ')).toMatch(/ends after the month/);
      expect(run('2027-03-31', 1).ok).toBe(true);
      expect(run('2027-03-31', 2).ok).toBe(false);
    });
  });

  // ---------------------------------------------------------------- review 4: concurrency and state
  describe('draft concurrency and state safety', () => {
    const newDraft = (over: Record<string, unknown> = {}) =>
      plannerDraftService.createDraft(ORG_A, USER, { projectId: String(projectA._id), month: 3, year: 2027, totalMonthlyBudget: 100000, paidPercent: 40, ...over } as any);
    const planA = () => plan([base({ suggestedMediaId: ids.actual })]);
    const planB = () => plan([base({ headline: 'Another headline', caption: 'A different caption for Green Heights.' })]);

    /** A provider whose answer is held back until the test lets it go */
    const gated = (answer: unknown) => {
      let release!: () => void;
      let started!: () => void;
      const startedP = new Promise<void>((res) => (started = res));
      const gate = new Promise<void>((res) => (release = res));
      const p: IPlanProvider = {
        name: 'gated',
        isConfigured: () => true,
        generatePlan: async () => {
          started();
          await gate;
          return { json: answer, provider: 'fake', model: 'gated-1' };
        },
      };
      return { provider: p, started: startedP, release };
    };
    const ready = async (answer: unknown = planA()) => {
      setPlanProviderOverride(new FakePlanProvider(answer));
      const d = await newDraft();
      await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      return d;
    };
    const fresh = (id: unknown) => PlannerDraft.findById(id).lean() as Promise<any>;
    afterEach(() => vi.restoreAllMocks());

    it('while generating, approve, discard, split changes and a second generate are all refused', async () => {
      const d = await ready();
      const before = await fresh(d._id);
      const g = gated(planB());
      setPlanProviderOverride(g.provider);
      const running = plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await g.started;
      expect((await fresh(d._id)).status).toBe('GENERATING');

      await expect(plannerDraftService.approveDraft(ORG_A, String(d._id), USER)).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_NOT_READY' });
      await expect(plannerDraftService.discardDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_LOCKED' });
      await expect(plannerDraftService.setPaidShare(ORG_A, String(d._id), 10)).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_LOCKED' });
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_LOCKED' });
      expect((await fresh(d._id)).status).toBe('GENERATING'); // nothing disturbed it

      g.release();
      const done = await running;
      expect(done.status).toBe('READY');
      expect(done.contentHash).not.toBe(before.contentHash);
      expect(done.generationToken).toBeUndefined();
      expect(done.generationStartedAt).toBeUndefined();
    });
    it('only one of two simultaneous approvals succeeds', async () => {
      const d = await ready();
      const r = await Promise.allSettled([1, 2, 3].map(() => plannerDraftService.approveDraft(ORG_A, String(d._id), USER)));
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect((await fresh(d._id)).status).toBe('APPROVED');
    });
    it('approval loses cleanly if a generation starts between its check and its write', async () => {
      const d = await ready();
      const real = plannerDraftService.getDraft.bind(plannerDraftService);
      vi.spyOn(plannerDraftService, 'getDraft').mockImplementationOnce(async (org: any, id: string) => {
        const doc = await real(org, id);
        await PlannerDraft.updateOne({ _id: d._id }, { $set: { status: 'GENERATING' } }); // a generation claims the draft right now
        return doc;
      });
      await expect(plannerDraftService.approveDraft(ORG_A, String(d._id), USER)).rejects.toMatchObject({ code: 'DRAFT_CHANGED' });
      const after = await fresh(d._id);
      expect(after.status).toBe('GENERATING'); // not APPROVED
      expect(after.approvedAt).toBeUndefined();
    });
    it('approval cannot apply to a plan that was replaced after it was checked', async () => {
      const d = await ready();
      const real = plannerDraftService.getDraft.bind(plannerDraftService);
      vi.spyOn(plannerDraftService, 'getDraft').mockImplementationOnce(async (org: any, id: string) => {
        const doc = await real(org, id);
        await PlannerDraft.updateOne({ _id: d._id }, { $set: { contentHash: 'f'.repeat(64) } }); // a newer plan landed
        return doc;
      });
      await expect(plannerDraftService.approveDraft(ORG_A, String(d._id), USER)).rejects.toMatchObject({ code: 'DRAFT_CHANGED' });
      expect((await fresh(d._id)).status).toBe('READY');
    });
    it('refuses to approve a stored plan that no longer matches its hash', async () => {
      const d = await ready();
      await PlannerDraft.updateOne({ _id: d._id }, { $set: { 'generatedPlan.strategySummary': 'edited behind the back' } });
      await expect(plannerDraftService.approveDraft(ORG_A, String(d._id), USER)).rejects.toMatchObject({ code: 'PLAN_CHANGED' });
    });
    it('a split change loses cleanly if the draft changes underneath it', async () => {
      const d = await ready();
      const real = plannerDraftService.getDraft.bind(plannerDraftService);
      vi.spyOn(plannerDraftService, 'getDraft').mockImplementationOnce(async (org: any, id: string) => {
        const doc = await real(org, id);
        await PlannerDraft.updateOne({ _id: d._id }, { $set: { status: 'APPROVED' } });
        return doc;
      });
      const before = (await fresh(d._id)).budgetAllocation;
      await expect(plannerDraftService.setPaidShare(ORG_A, String(d._id), 41)).rejects.toMatchObject({ code: 'DRAFT_CHANGED' });
      expect((await fresh(d._id)).budgetAllocation).toEqual(before);
    });
    it('an approved draft cannot be regenerated or have its plan replaced', async () => {
      const d = await ready();
      await plannerDraftService.approveDraft(ORG_A, String(d._id), USER);
      const hash = (await fresh(d._id)).contentHash;
      setPlanProviderOverride(new FakePlanProvider(planB()));
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_LOCKED' });
      expect((await fresh(d._id)).contentHash).toBe(hash);
    });
    it('discard frees the month, never revives, and is harmless to repeat', async () => {
      const d = await newDraft();
      const a = await plannerDraftService.discardDraft(ORG_A, String(d._id));
      const b = await plannerDraftService.discardDraft(ORG_A, String(d._id));
      expect(a.status).toBe('DISCARDED');
      expect(b.status).toBe('DISCARDED');
      setPlanProviderOverride(new FakePlanProvider(planA()));
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ code: 'DRAFT_LOCKED' }); // a discarded draft is not regenerated
      expect((await fresh(d._id)).status).toBe('DISCARDED');
      expect((await fresh(d._id)).activeKey).toBeUndefined();
      await expect(newDraft()).resolves.toBeTruthy(); // the month is free again
    });
    it('discard is refused for every protected state and changes nothing', async () => {
      // APPROVED keeps its plan and approval record
      const d = await ready();
      await plannerDraftService.approveDraft(ORG_A, String(d._id), USER);
      const approved = await fresh(d._id);
      await expect(plannerDraftService.discardDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 409, code: 'DRAFT_LOCKED', message: expect.stringMatching(/approved draft cannot be discarded/) });
      const after = await fresh(d._id);
      expect(after.status).toBe('APPROVED');
      expect(after.activeKey).toBe(approved.activeKey); // still owns its project and month
      expect(after.generatedPlan).toEqual(approved.generatedPlan);
      expect(after.contentHash).toBe(approved.contentHash);
      expect(after.factCheckReport).toEqual(approved.factCheckReport);
      expect(String(after.approvedBy)).toBe(String(USER));
      expect(after.approvedAt).toEqual(approved.approvedAt);
      await expect(newDraft()).rejects.toMatchObject({ code: 'DRAFT_EXISTS' }); // the month is still taken

      // GENERATING, SAVED, and an unknown id / another organization
      const g = await newDraft({ month: 8 });
      await PlannerDraft.updateOne({ _id: g._id }, { $set: { status: 'GENERATING', generationStartedAt: new Date(), generationToken: 't' } });
      await expect(plannerDraftService.discardDraft(ORG_A, String(g._id))).rejects.toMatchObject({ code: 'DRAFT_LOCKED' });
      expect((await fresh(g._id)).status).toBe('GENERATING');
      const sv = await newDraft({ month: 9 });
      await PlannerDraft.updateOne({ _id: sv._id }, { $set: { status: 'SAVED' } });
      await expect(plannerDraftService.discardDraft(ORG_A, String(sv._id))).rejects.toMatchObject({ code: 'DRAFT_LOCKED', message: expect.stringMatching(/Calendar/) });
      expect((await fresh(sv._id)).status).toBe('SAVED');
      await expect(plannerDraftService.discardDraft(ORG_B, String(d._id))).rejects.toMatchObject({ statusCode: 404 });
      await expect(plannerDraftService.discardDraft(ORG_A, String(oid()))).rejects.toMatchObject({ statusCode: 404 });
    });
    it('discard still works for DRAFT and READY drafts', async () => {
      const a = await newDraft({ month: 10 });
      expect((await plannerDraftService.discardDraft(ORG_A, String(a._id))).status).toBe('DISCARDED');
      const r = await ready();
      expect((await plannerDraftService.discardDraft(ORG_A, String(r._id))).status).toBe('DISCARDED');
      expect((await fresh(r._id)).activeKey).toBeUndefined();
    });
    it('an approved draft survives a discard attempt racing its approval', async () => {
      const d = await ready();
      await Promise.allSettled([plannerDraftService.approveDraft(ORG_A, String(d._id), USER), plannerDraftService.discardDraft(ORG_A, String(d._id))]);
      const end = await fresh(d._id);
      expect(['APPROVED', 'DISCARDED']).toContain(end.status);
      if (end.status === 'APPROVED') expect(end.approvedAt).toBeTruthy(); // never approved-then-discarded
      if (end.status === 'DISCARDED') expect(end.approvedAt).toBeUndefined();
    });
    it('every kind of failed generation leaves the draft out of GENERATING, ready to retry', async () => {
      const cases: Array<[string, () => Promise<void> | void, number]> = [
        ['provider throws', () => setPlanProviderOverride(new FakePlanProvider(() => { throw new Error('boom'); })), 502],
        ['invalid answer', () => setPlanProviderOverride(new FakePlanProvider({ nope: true })), 422],
        ['over budget', () => setPlanProviderOverride(new FakePlanProvider(plan([paid({ dailyBudget: 4000, durationDays: 2, totalSuggestedSpend: 8000 })]))), 422],
        ['project removed mid-way', async () => { setPlanProviderOverride(new FakePlanProvider(planA())); await Project.deleteOne({ _id: projectA._id }); }, 404],
      ];
      for (const [name, arrange, status] of cases) {
        await Project.deleteMany({ _id: projectA._id });
        await Project.create({ _id: projectA._id, organizationId: ORG_A, name: 'Green Heights', slug: 'gh-' + name.length + Math.random(), category: 'RESIDENTIAL', subtype: 'x', status: 'ACTIVE', reraNumber: 'R1', location: { city: 'Noida' }, priceRange: { min: 1, max: 2, display: 'x' }, amenities: [] });
        const d = await newDraft({ month: 5 + cases.findIndex((c) => c[0] === name) });
        await arrange();
        await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id)), name).rejects.toMatchObject({ statusCode: status });
        const after = await fresh(d._id);
        expect(after.status, name).toBe('DRAFT');
        expect(after.generationToken, name).toBeUndefined();
        expect(after.generationStartedAt, name).toBeUndefined();
        expect(after.generationError, name).toBeTruthy();
        expect(after.generatedPlan, name).toBeUndefined();
        // and it can be retried straight away
        await Project.deleteMany({ _id: projectA._id });
        await Project.create({ _id: projectA._id, organizationId: ORG_A, name: 'Green Heights', slug: 'gh2-' + Math.random(), category: 'RESIDENTIAL', subtype: 'x', status: 'ACTIVE', reraNumber: 'R1', location: { city: 'Noida' }, priceRange: { min: 1, max: 2, display: 'x' }, amenities: [] });
        setPlanProviderOverride(new FakePlanProvider(plan([base({ scheduledDate: `2027-${String(5 + cases.findIndex((c) => c[0] === name)).padStart(2, '0')}-05` })])));
        const retry = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
        expect(retry.status, name).toBe('READY');
        expect(retry.generationError, name).toBeUndefined();
      }
    });
    it('a failed regeneration returns a READY draft to READY with its old plan intact', async () => {
      const d = await ready();
      const before = await fresh(d._id);
      setPlanProviderOverride(new FakePlanProvider({ broken: 1 }));
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ statusCode: 422 });
      const after = await fresh(d._id);
      expect(after.status).toBe('READY');
      expect(after.contentHash).toBe(before.contentHash);
      expect(after.generatedPlan).toEqual(before.generatedPlan);
      await expect(plannerDraftService.approveDraft(ORG_A, String(d._id), USER)).resolves.toBeTruthy();
    });
    it('a generation that died (crash) is reclaimed after the lease, and the old run can no longer overwrite', async () => {
      const d = await newDraft();
      const slow = gated(planA());
      setPlanProviderOverride(slow.provider);
      const oldRun = plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await slow.started;
      // inside the lease a second run is refused
      setPlanProviderOverride(new FakePlanProvider(planB()));
      await expect(plannerDraftService.generateIntoDraft(ORG_A, String(d._id))).rejects.toMatchObject({ code: 'DRAFT_LOCKED' });
      // the process is considered dead once the lease runs out
      await PlannerDraft.updateOne({ _id: d._id }, { $set: { generationStartedAt: new Date(Date.now() - GENERATION_LEASE_MS - 1000) } });
      const newRun = await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      expect(newRun.status).toBe('READY');
      const newHash = newRun.contentHash;
      // the old run finally answers: it must not replace the newer plan
      slow.release();
      await expect(oldRun).rejects.toMatchObject({ code: 'GENERATION_SUPERSEDED' });
      const after = await fresh(d._id);
      expect(after.status).toBe('READY');
      expect(after.contentHash).toBe(newHash);
      expect(after.ai.model).toBe('fake-model-1');
    });
    it('an old run that finishes while a newer run is still running cannot take over the draft', async () => {
      const d = await newDraft();
      const runA = gated(planA());
      setPlanProviderOverride(runA.provider);
      const a = plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await runA.started;
      await PlannerDraft.updateOne({ _id: d._id }, { $set: { generationStartedAt: new Date(Date.now() - GENERATION_LEASE_MS - 1000) } });
      const runB = gated(planB());
      setPlanProviderOverride(runB.provider);
      const b = plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await runB.started;
      runA.release(); // A answers first, but B owns the draft now
      await expect(a).rejects.toMatchObject({ code: 'GENERATION_SUPERSEDED' });
      const mid = await fresh(d._id);
      expect(mid.status).toBe('GENERATING');
      expect(mid.generatedPlan).toBeUndefined();
      runB.release();
      const done = await b;
      expect(done.status).toBe('READY');
      expect((done.generatedPlan as any).items[0].headline).toBe('Another headline'); // B's plan, not A's
    });
    it('a failing old run cannot knock a newer run or an approval back', async () => {
      const d = await newDraft();
      let fail!: () => void;
      let started!: () => void;
      const startedP = new Promise<void>((r) => (started = r));
      const gate = new Promise<void>((_, rej) => (fail = () => rej(new Error('late failure'))));
      setPlanProviderOverride({ name: 'x', isConfigured: () => true, generatePlan: async () => { started(); await gate; return { json: {}, provider: 'x', model: 'x' }; } });
      const oldRun = plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await startedP;
      await PlannerDraft.updateOne({ _id: d._id }, { $set: { generationStartedAt: new Date(Date.now() - GENERATION_LEASE_MS - 1000) } });
      setPlanProviderOverride(new FakePlanProvider(planA()));
      await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
      await plannerDraftService.approveDraft(ORG_A, String(d._id), USER);
      fail();
      await expect(oldRun).rejects.toMatchObject({ code: 'PLANNER_AI_FAILED' });
      expect((await fresh(d._id)).status).toBe('APPROVED'); // not reverted to DRAFT by the late failure
    });
    it('simultaneous generate, approve and discard calls end in one consistent state', async () => {
      for (let round = 0; round < 8; round++) {
        const d = await newDraft({ month: 1 + (round % 12), year: 2030 + Math.floor(round / 12) });
        setPlanProviderOverride(new FakePlanProvider(plan([base({ scheduledDate: `${2030 + Math.floor(round / 12)}-${String(1 + (round % 12)).padStart(2, '0')}-05` })])));
        await plannerDraftService.generateIntoDraft(ORG_A, String(d._id));
        await Promise.allSettled([
          plannerDraftService.generateIntoDraft(ORG_A, String(d._id)),
          plannerDraftService.approveDraft(ORG_A, String(d._id), USER),
          plannerDraftService.discardDraft(ORG_A, String(d._id)),
          plannerDraftService.setPaidShare(ORG_A, String(d._id), 50),
        ]);
        await new Promise((r) => setTimeout(r, 30));
        const end = await fresh(d._id);
        expect(['READY', 'APPROVED', 'DISCARDED']).toContain(end.status); // never stuck, never half-way
        expect(end.generationToken).toBeUndefined();
        expect(end.generationStartedAt).toBeUndefined();
        // identity stays consistent with status
        expect(Boolean(end.activeKey)).toBe(end.status !== 'DISCARDED');
        // an approved draft is always one whose plan matches its hash and passed the checks
        if (end.status === 'APPROVED') {
          expect(end.contentHash).toBe(planContentHash(String(end.projectId), end.year, end.month, end.generatedPlan));
          expect(end.factCheckReport.passed).toBe(true);
        }
        // the allocation is always valid
        expect(end.budgetAllocation.organicContent + end.budgetAllocation.paidFacebookAds).toBe(end.totalMonthlyBudget);
      }
    });
    it('still creates no Calendar item through any of this', async () => {
      await ready();
      expect(await PlanItem.countDocuments()).toBe(0);
      expect(await Plan.countDocuments()).toBe(0);
    });
  });
});
