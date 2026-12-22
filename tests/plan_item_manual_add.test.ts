/**
 * Adding items to the calendar by hand: Social post, Advertisement and Other marketing activity.
 * A new item is always a Draft nobody approved, is never sent anywhere, and creates no ad campaign.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Project, Plan, PlanItem, Campaign, Approval } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';

describe('adding calendar items by hand', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projectA: string;
  let projectB: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'Client A', slug: 'client-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'client-b' }))._id as Types.ObjectId;
    const mkProject = async (org: Types.ObjectId, name: string) =>
      String(
        (
          await Project.create({
            organizationId: org, name, slug: name.toLowerCase().replace(/\W+/g, '-'), category: 'RESIDENTIAL', subtype: 'APARTMENT', status: 'DRAFT', version: 1, reraNumber: `R-${name}`,
            location: { address: 'a', city: 'Mohali', microMarket: 'm', state: 'Punjab', pincode: '160055' }, priceRange: { min: 1, max: 2, display: '1-2' }, amenities: [], details: {},
          })
        )._id
      );
    projectA = await mkProject(orgA, 'Green Heights');
    projectB = await mkProject(orgB, 'Other Towers');
    for (const [name, org, role] of [['manager', orgA, 'marketing_manager'], ['viewer', orgA, 'viewer'], ['otherOwner', orgB, 'org_owner']] as const) {
      const u = await User.create({ email: `${name}@example.test`, passwordHash, fullName: `Person ${name}` });
      await Membership.create({ organizationId: org, userId: u._id, role, isDefault: true, status: 'ACTIVE' });
      tokens[name] = (await request(app).post('/api/v1/auth/login').send({ email: `${name}@example.test`, password: 'Password123!' })).body.data.accessToken;
    }
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await Promise.all([PlanItem.deleteMany({}), Plan.deleteMany({}), Campaign.deleteMany({}), Approval.deleteMany({})]);
  });

  const as = (who: string, org: Types.ObjectId = orgA) => ({ Authorization: `Bearer ${tokens[who]}`, 'X-Organization-Id': String(org) });
  const add = (body: object, who = 'manager', org = orgA) => request(app).post('/api/v1/plan-items').set(as(who, org)).send(body);
  const post = (over: object = {}) => ({ projectId: projectA, title: 'Weekend open house', type: 'POST_4x5', channel: 'FACEBOOK', scheduledDate: '2026-12-28', scheduledTime: '10:30', ...over });
  const ad = (over: object = {}) => ({ projectId: projectA, title: 'Diwali offer', type: 'PAID_AD', channel: 'FACEBOOK', scheduledDate: '2026-12-28', endDate: '2027-01-05', proposedBudget: 500, ...over });
  const other = (over: object = {}) => ({ projectId: projectA, title: 'Site visit day', type: 'OTHER_ACTIVITY', activityType: 'Site visit', scheduledDate: '2026-12-28', ...over });

  describe('every new item is an unapproved Draft that is not sent anywhere', () => {
    it.each([['post', post], ['advertisement', ad], ['other activity', other]])('%s starts as DRAFT and UNSCHEDULED', async (_n, make) => {
      const res = await add(make());
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ approvalStatus: 'DRAFT', publishStatus: 'UNSCHEDULED', manual: true, version: 1 });
      expect(res.body.data.reel).toBeUndefined();
    });

    it('a request cannot choose the approval or publish status', async () => {
      const res = await add({ ...post(), approvalStatus: 'APPROVED', publishStatus: 'SCHEDULED' });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ approvalStatus: 'DRAFT', publishStatus: 'UNSCHEDULED' });
    });

    it('creates no ad campaign and no approval, even for an advertisement', async () => {
      await add(ad());
      expect(await Campaign.countDocuments({})).toBe(0);
      expect(await Approval.countDocuments({})).toBe(0);
    });

    it('records who added it', async () => {
      const res = await add(post());
      const saved = await PlanItem.findById(res.body.data._id);
      expect(saved!.createdBy).toBeTruthy();
    });
  });

  describe('the month plan is found or created from the date', () => {
    it('creates the month plan once, then reuses it and counts the items', async () => {
      await add(post());
      await add(post({ title: 'Second', scheduledDate: '2026-12-30' }));
      const plans = await Plan.find({ organizationId: orgA });
      expect(plans).toHaveLength(1);
      expect(plans[0]).toMatchObject({ month: 12, year: 2026, status: 'DRAFT', itemsCount: 2 });
      expect(plans[0].cycleName).toBe('December 2026 Marketing Plan');
    });

    it('a different month gets its own plan', async () => {
      await add(post());
      await add(post({ scheduledDate: '2027-01-12' }));
      expect(await Plan.countDocuments({ organizationId: orgA })).toBe(2);
    });

    it('a plan from another organization is refused', async () => {
      const foreign = await Plan.create({ organizationId: orgB, projectId: projectB, month: 12, year: 2026, cycleName: 'x' });
      const res = await add(post({ planId: String(foreign._id) }));
      expect(res.status).toBe(404);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });

    it('a project from another organization is refused', async () => {
      const res = await add(post({ projectId: projectB }));
      expect(res.status).toBe(404);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });

    it('keeps the date on the chosen day and builds the exact time from day, time and zone', async () => {
      const res = await add(post({ scheduledDate: '2026-12-28', scheduledTime: '10:30', timezone: 'Asia/Kolkata' }));
      expect(new Date(res.body.data.scheduledDate).toISOString()).toBe('2026-12-28T00:00:00.000Z');
      expect(new Date(res.body.data.scheduledAt).toISOString()).toBe('2026-12-28T05:00:00.000Z'); // 10:30 IST
    });
  });

  describe('social post', () => {
    it('keeps title, description, platform, caption and image link, with defaults filled in', async () => {
      const res = await add(post({ creativeBrief: 'Show the clubhouse', copySnippet: 'Visit us this weekend', previewUrl: 'https://example.test/a.jpg', channel: 'INSTAGRAM' }));
      expect(res.body.data).toMatchObject({ title: 'Weekend open house', type: 'POST_4x5', channel: 'INSTAGRAM', creativeBrief: 'Show the clubhouse', copySnippet: 'Visit us this weekend', isPaid: false });
    });
    it('description and topic default to the title', async () => {
      const res = await add(post());
      expect(res.body.data).toMatchObject({ topic: 'Weekend open house', creativeBrief: 'Weekend open house' });
    });
    it('is not paid, and cannot carry a budget or an end date', async () => {
      expect((await add(post({ isPaid: true }))).status).toBe(400);
      expect((await add(post({ proposedBudget: 100 }))).status).toBe(400);
      expect((await add(post({ endDate: '2027-01-01' }))).status).toBe(400);
    });
    it('"Other" is not a platform for a post', async () => {
      expect((await add(post({ channel: 'OTHER' }))).status).toBe(400);
    });
  });

  describe('advertisement', () => {
    it('is saved as a paid planning item with budget and run dates, and no campaign', async () => {
      const res = await add(ad({ targetAudience: 'Chandigarh, 28-45', ctaText: 'Book a visit' }));
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ type: 'PAID_AD', isPaid: true, proposedBudget: 500, endDate: '2027-01-05', targetAudience: 'Chandigarh, 28-45', ctaText: 'Book a visit' });
      expect(await Campaign.countDocuments({})).toBe(0);
    });
    it('needs a budget above zero', async () => {
      for (const proposedBudget of [undefined, 0, -5]) expect((await add(ad({ proposedBudget }))).status).toBe(400);
    });
    it('the end date cannot be before the start date, and the same day is fine', async () => {
      expect((await add(ad({ endDate: '2026-12-27' }))).status).toBe(400);
      expect((await add(ad({ endDate: '2026-12-28' }))).status).toBe(201);
    });
    it('runs on Facebook or Instagram only, and is always paid', async () => {
      expect((await add(ad({ channel: 'LINKEDIN' }))).status).toBe(400);
      expect((await add(ad({ isPaid: false }))).status).toBe(400);
      expect((await add(ad({ channel: undefined }))).body.data.channel).toBe('FACEBOOK');
    });
  });

  describe('other marketing activity', () => {
    it('keeps its type and is not published on any platform', async () => {
      const res = await add(other({ creativeBrief: 'Meet buyers on site' }));
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ type: 'OTHER_ACTIVITY', channel: 'OTHER', activityType: 'Site visit', isPaid: false, creativeBrief: 'Meet buyers on site' });
    });
    it('cannot be given a platform, a budget or an end date', async () => {
      expect((await add(other({ channel: 'FACEBOOK' }))).status).toBe(400);
      expect((await add(other({ proposedBudget: 10 }))).status).toBe(400);
      expect((await add(other({ endDate: '2027-01-01' }))).status).toBe(400);
    });
  });

  describe('input checks and access', () => {
    it.each([
      ['no title', { title: '   ' }],
      ['no project', { projectId: undefined }],
      ['a bad project id', { projectId: 'abc' }],
      ['a bad date', { scheduledDate: '28/12/2026' }],
      ['an impossible time', { scheduledTime: '25:61' }],
      ['an unknown time zone', { timezone: 'Mars/Base' }],
      ['an unknown type', { type: 'TELEPATHY' }],
      ['a title that is too long', { title: 'x'.repeat(161) }],
    ])('refuses %s', async (_n, over) => {
      const res = await add(post(over));
      expect(res.status).toBe(400);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });

    it('only people who may create plans can add; a viewer cannot', async () => {
      expect((await add(post(), 'viewer')).status).toBe(403);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });

    it('an item added in one organization is invisible to another', async () => {
      const res = await add(post());
      const list = await request(app).get('/api/v1/plan-items').query({ month: 12, year: 2026 }).set(as('otherOwner', orgB));
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body.data)).not.toContain(res.body.data._id);
    });

    it('an added item shows up in its month', async () => {
      const res = await add(post());
      const list = await request(app).get('/api/v1/plan-items').query({ month: 12, year: 2026 }).set(as('manager'));
      expect(list.body.data.map((i: { _id: string }) => i._id)).toContain(res.body.data._id);
    });
  });

  describe('editing and rescheduling keep working for the new types', () => {
    it('can be rescheduled, and the exact time follows', async () => {
      const created = (await add(ad())).body.data;
      const res = await request(app).patch(`/api/v1/plan-items/${created._id}/reschedule`).set(as('manager')).send({ scheduledDate: '2026-12-30', scheduledTime: '09:00' });
      expect(res.status).toBe(200);
      expect(new Date(res.body.data.scheduledAt).toISOString()).toBe('2026-12-30T03:30:00.000Z');
    });
    it('the end date and activity type can be edited, and an end before the start is refused', async () => {
      const a = (await add(ad())).body.data;
      const ok = await request(app).patch(`/api/v1/plan-items/${a._id}`).set(as('manager')).send({ endDate: '2027-02-01' });
      expect(ok.status).toBe(200);
      expect(ok.body.data.endDate).toBe('2027-02-01');
      const bad = await request(app).patch(`/api/v1/plan-items/${a._id}`).set(as('manager')).send({ endDate: '2026-01-01' });
      expect(bad.status).toBe(422);
      const o = (await add(other())).body.data;
      expect((await request(app).patch(`/api/v1/plan-items/${o._id}`).set(as('manager')).send({ activityType: 'Print run' })).body.data.activityType).toBe('Print run');
      expect((await request(app).patch(`/api/v1/plan-items/${o._id}`).set(as('manager')).send({ endDate: '2027-02-01' })).status).toBe(422);
    });
    it('cannot be given a status through an edit', async () => {
      const created = (await add(post())).body.data;
      const res = await request(app).patch(`/api/v1/plan-items/${created._id}`).set(as('manager')).send({ approvalStatus: 'APPROVED', publishStatus: 'PUBLISHED' });
      expect(res.body.data).toMatchObject({ approvalStatus: 'DRAFT', publishStatus: 'UNSCHEDULED' });
    });
    it('can be cancelled', async () => {
      const created = (await add(other())).body.data;
      const res = await request(app).patch(`/api/v1/plan-items/${created._id}/cancel`).set(as('manager'));
      expect(res.status).toBe(200);
      expect(res.body.data.publishStatus).toBe('CANCELLED');
    });
  });
});
