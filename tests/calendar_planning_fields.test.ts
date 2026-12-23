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
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';

describe('Calendar planning fields: company, campaign, budget, duration, headline, primary text and description (simulated Facebook)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let editor = '', viewer = '';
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
  });

  const FIELDS = { companyName: 'Royal Green Developers', campaignName: 'Winter Launch', budget: 25000.5, durationDays: 14, copySnippet: 'Line one\nLine two', headline: '3 BHK in Mohali', creativeBrief: 'Ready to move' };
  const patch = (id: string, body: Record<string, unknown>, t = editor) => request(app).patch(`/api/v1/plan-items/${id}`).set(auth(t)).send(body);

  const post = (over: Record<string, unknown> = {}, t = editor) =>
    request(app).post('/api/v1/plan-items/schedule-reel').set(auth(t)).send({ mediaId: mediaA, projectId: projA, title: 'Tour', caption: 'Tour', hashtags: [], aiGenerated: true, scheduledDate: day(), scheduledTime: '18:00', timezone: 'Asia/Kolkata', ...over });

  it('without the new fields everything works exactly as before', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    const it = await PlanItem.findById(res.body.data._id);
    for (const f of ['companyName', 'campaignName', 'budget', 'durationDays', 'headline']) expect((it as any)[f]).toBeUndefined();
    expect(it!.copySnippet).toBe('');
    expect(it!.creativeBrief).toBe('Existing generated video scheduled for Facebook.');
  });

  it('saves all nine fields exactly as typed (text trimmed, line breaks kept)', async () => {
    const res = await post({ ...FIELDS, companyName: '  Royal Green Developers ' });
    expect(res.status).toBe(201);
    const it = await PlanItem.findById(res.body.data._id);
    expect(it).toMatchObject({ ...FIELDS });
    expect(res.body.data).toMatchObject(FIELDS);
  });

  it('are planning notes: no Facebook call, no approval, no spend, still a draft', async () => {
    const res = await post(FIELDS);
    expect(mockReelClient.calls.start).toBe(0);
    const it = await PlanItem.findById(res.body.data._id);
    expect(it!.approvalStatus).toBe('DRAFT');
    expect(it!.publishStatus).toBe('UNSCHEDULED');
    expect(it!.isPaid).toBe(false);
    expect(it!.proposedBudget ?? 0).toBe(0);
    expect(await Approval.countDocuments({})).toBe(0);
  });

  it('changing them does not change what an approver signs off', async () => {
    const { reelContentHash } = await import('../src/modules/plans/reelPlanning.js');
    const id = (await post({ title: 'Same' })).body.data._id as string;
    const hash = async () => reelContentHash((await PlanItem.findById(id).select('+reel.mediaKey'))!);
    const before = await hash();
    expect((await patch(id, FIELDS)).status).toBe(200);
    expect(await hash()).toBe(before);
  });

  it.each([
    ['a negative budget', { budget: -1 }],
    ['a budget that is text', { budget: '100' }],
    ['a budget above the limit', { budget: 100_000_001 }],
    ['a duration of 0 days', { durationDays: 0 }],
    ['a duration of 366 days', { durationDays: 366 }],
    ['a duration with a fraction', { durationDays: 1.5 }],
    ['a duration that is text', { durationDays: 'ten' }],
    ['a company name over 120 characters', { companyName: 'x'.repeat(121) }],
    ['a campaign name over 120 characters', { campaignName: 'x'.repeat(121) }],
    ['a headline over 120 characters', { headline: 'x'.repeat(121) }],
    ['a description over 4,000 characters', { creativeBrief: 'x'.repeat(4001) }],
    ['primary text over 2,200 characters', { copySnippet: 'x'.repeat(2201) }],
  ])('refuses %s and creates nothing', async (_n, over) => {
    const res = await post(over);
    expect(res.status).toBe(400);
    expect(await PlanItem.countDocuments({})).toBe(0);
  });

  it('a budget of 0 is allowed and stays 0', async () => {
    const res = await post({ budget: 0 });
    expect(res.status).toBe(201);
    expect((await PlanItem.findById(res.body.data._id))!.budget).toBe(0);
  });

  it('are returned by the calendar list when the item is read again', async () => {
    const id = (await post(FIELDS)).body.data._id as string;
    const d = new Date(Date.now() + 5 * 86400000);
    const list = await request(app).get(`/api/v1/plan-items?month=${d.getUTCMonth() + 1}&year=${d.getUTCFullYear()}`).set(auth(editor));
    expect(list.body.data.find((x: any) => x._id === id)).toMatchObject(FIELDS);
  });

  describe('editing', () => {
    it('changes only what is sent and keeps the rest', async () => {
      const id = (await post(FIELDS)).body.data._id as string;
      const res = await patch(id, { headline: 'New headline', budget: 5000 });
      expect(res.status).toBe(200);
      const it = await PlanItem.findById(id);
      expect(it).toMatchObject({ ...FIELDS, headline: 'New headline', budget: 5000 });
    });

    it('an empty text, or null for a number, clears the note', async () => {
      const id = (await post(FIELDS)).body.data._id as string;
      expect((await patch(id, { campaignName: '', budget: null, durationDays: null })).status).toBe(200);
      const it = await PlanItem.findById(id);
      expect(it!.campaignName).toBeUndefined();
      expect(it!.budget).toBeUndefined();
      expect(it!.durationDays).toBeUndefined();
      expect(it!.companyName).toBe(FIELDS.companyName);
    });

    it('refuses bad values and changes nothing', async () => {
      const id = (await post(FIELDS)).body.data._id as string;
      expect((await patch(id, { budget: -5 })).status).toBe(400);
      expect((await patch(id, { durationDays: 0 })).status).toBe(400);
      expect(await PlanItem.findById(id)).toMatchObject(FIELDS);
    });

    it('a viewer cannot edit them', async () => {
      const id = (await post(FIELDS)).body.data._id as string;
      expect((await patch(id, { headline: 'x' }, viewer)).status).toBe(403);
      expect((await PlanItem.findById(id))!.headline).toBe(FIELDS.headline);
    });

    it('published content stays as published: these notes cannot be edited either', async () => {
      const id = (await post(FIELDS)).body.data._id as string;
      await PlanItem.updateOne({ _id: id }, { publishStatus: 'PUBLISHED' });
      const res = await patch(id, { headline: 'Changed after publishing' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PUBLISHED_IMMUTABLE');
      expect((await PlanItem.findById(id))!.headline).toBe(FIELDS.headline);
    });
  });

  describe('Budget and duration', () => {
    const mkAd = async () => {
      const res = await request(app).post('/api/v1/plan-items').set(auth(editor)).send({ projectId: projA, title: 'Ad', type: 'PAID_AD', channel: 'FACEBOOK', scheduledDate: day(), scheduledTime: '18:00', isPaid: true, proposedBudget: 500 });
      expect(res.status).toBe(201);
      return res.body.data._id as string;
    };

    it('the campaign Budget and the ad\'s planned daily budget are separate: editing one never changes the other', async () => {
      const id = await mkAd();
      expect((await patch(id, { budget: 90000 })).status).toBe(200);
      let it = await PlanItem.findById(id);
      expect(it!.budget).toBe(90000);
      expect(it!.proposedBudget).toBe(500);
      expect((await patch(id, { proposedBudget: 750 })).status).toBe(200);
      it = await PlanItem.findById(id);
      expect(it!.proposedBudget).toBe(750);
      expect(it!.budget).toBe(90000);
    });

    it('a Reel\'s Budget never touches proposedBudget (nothing is treated as ad spend)', async () => {
      const id = (await post({ budget: 12345 })).body.data._id as string;
      const it = await PlanItem.findById(id);
      expect(it!.budget).toBe(12345);
      expect(it!.proposedBudget ?? 0).toBe(0);
      expect(it!.isPaid).toBe(false);
    });

    it('duration is stored as durationDays and kept by edits of other fields', async () => {
      const id = (await post({ durationDays: 30 })).body.data._id as string;
      expect((await PlanItem.findById(id))!.durationDays).toBe(30);
      expect((await patch(id, { headline: 'Other edit' })).status).toBe(200);
      expect((await PlanItem.findById(id))!.durationDays).toBe(30);
      expect((await patch(id, { durationDays: 7 })).status).toBe(200);
      expect((await PlanItem.findById(id))!.durationDays).toBe(7);
    });

    it('the limits are 1 and 365 days: both ends are accepted', async () => {
      expect((await post({ durationDays: 1 })).status).toBe(201);
      await PlanItem.deleteMany({});
      expect((await post({ durationDays: 365 })).status).toBe(201);
    });

    it('a record saved before these fields existed can still be read and edited', async () => {
      const id = (await post()).body.data._id as string;
      await PlanItem.collection.updateOne({ _id: new Types.ObjectId(id) }, { $unset: { companyName: '', campaignName: '', budget: '', durationDays: '', headline: '' } });
      const d = new Date(Date.now() + 5 * 86400000);
      const list = await request(app).get(`/api/v1/plan-items?month=${d.getUTCMonth() + 1}&year=${d.getUTCFullYear()}`).set(auth(editor));
      const row = list.body.data.find((x: any) => x._id === id);
      expect(row.durationDays).toBeUndefined();
      expect((await patch(id, { campaignName: 'Added later' })).status).toBe(200);
      expect((await PlanItem.findById(id))!.campaignName).toBe('Added later');
    });
  });

  it('cancelling an item that was sent for approval closes its open approval request', async () => {
    const id = (await post()).body.data._id as string;
    expect((await request(app).post(`/api/v1/plan-items/${id}/reel/request-approval`).set(auth(editor))).status).toBe(200);
    expect(await Approval.countDocuments({ planItemId: id, status: 'PENDING' })).toBe(1);
    expect((await request(app).patch(`/api/v1/plan-items/${id}/cancel`).set(auth(editor))).status).toBe(200);
    expect(await Approval.countDocuments({ planItemId: id, status: 'PENDING' })).toBe(0);
    const after = await PlanItem.findById(id);
    expect(after!.publishStatus).toBe('CANCELLED');
    expect(after!.approvalStatus).toBe('DRAFT');
    expect(mockReelClient.calls.start).toBe(0);
  });

  it('three identical requests sent at the same moment create exactly one item', async () => {
    const results = await Promise.all([post({ title: 'Race' }), post({ title: 'Race' }), post({ title: 'Race' })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.error.code === 'REEL_ALREADY_PLANNED')).toBe(true);
    expect(await PlanItem.countDocuments({})).toBe(1);
  });

  it('nobody can save them on another organization\'s item', async () => {
    const id = (await post(FIELDS)).body.data._id as string;
    const hash = await bcrypt.hash('Password123!', 10);
    const u = await User.create({ email: 'o@b.test', passwordHash: hash, fullName: 'o', isEmailVerified: true });
    await Membership.create({ organizationId: orgB, userId: u._id, role: 'org_owner', isDefault: true });
    const t = (await request(app).post('/api/v1/auth/login').send({ email: 'o@b.test', password: 'Password123!' })).body.data.accessToken as string;
    expect((await patch(id, { headline: 'hijack' }, t)).status).toBe(404);
    expect((await PlanItem.findById(id))!.headline).toBe(FIELDS.headline);
  });
});
