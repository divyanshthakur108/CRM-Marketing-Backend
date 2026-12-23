/** What an item may and may not do once it is published, being published or cancelled. */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Project, Plan, PlanItem, Campaign, Approval } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';

describe('published and in-flight calendar items are immutable', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projectA: string;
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
    await mkProject(orgB, 'Other Towers');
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
  const make = async (publishStatus: string, over: object = {}) => {
    const created = await request(app).post('/api/v1/plan-items').set(as('manager')).send({ projectId: projectA, title: 'Weekend open house', type: 'POST_4x5', channel: 'FACEBOOK', scheduledDate: '2026-12-28', scheduledTime: '10:00', ...over });
    expect(created.status).toBe(201);
    await PlanItem.updateOne({ _id: created.body.data._id }, { $set: { publishStatus } });
    return String(created.body.data._id);
  };
  const patch = (id: string, body: object) => request(app).patch(`/api/v1/plan-items/${id}`).set(as('manager')).send(body);
  const reload = (id: string) => PlanItem.findById(id);

  describe.each(['PUBLISHED', 'PUBLISHING'])('an item that is %s', (state) => {
    it.each([['title', { title: 'New title' }], ['copy', { copySnippet: 'new words' }], ['call to action', { ctaText: 'Buy' }], ['budget', { proposedBudget: 50 }], ['brief', { creativeBrief: 'x' }]])('cannot change its %s', async (_n, body) => {
      const id = await make(state);
      const res = await patch(id, body);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PUBLISHED_IMMUTABLE');
      expect((await reload(id))!.title).toBe('Weekend open house');
    });

    it('cannot be cancelled or paused', async () => {
      const id = await make(state);
      for (const path of ['cancel', 'pause']) {
        const res = await request(app).patch(`/api/v1/plan-items/${id}/${path}`).set(as('manager'));
        expect(res.status).toBe(409);
        expect(['ALREADY_PUBLISHED', 'REEL_IN_PROGRESS']).toContain(res.body.error.code);
      }
      expect((await reload(id))!.publishStatus).toBe(state);
    });

    it('cannot be rescheduled', async () => {
      const id = await make(state);
      const res = await request(app).patch(`/api/v1/plan-items/${id}/reschedule`).set(as('manager')).send({ scheduledDate: '2026-12-30', scheduledTime: '11:00' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ITEM_LOCKED');
      expect((await reload(id))!.scheduledTime).toBe('10:00');
    });

    it('cannot be rescheduled through an edit either', async () => {
      const id = await make(state);
      const res = await patch(id, { scheduledDate: '2026-12-30' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ITEM_LOCKED');
    });
  });

  it('a cancelled item cannot be edited, but cancelling it again changes nothing', async () => {
    const id = await make('CANCELLED');
    const res = await patch(id, { title: 'Renamed' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ITEM_CANCELLED');
    const again = await request(app).patch(`/api/v1/plan-items/${id}/cancel`).set(as('manager'));
    expect(again.status).toBe(200);
    expect((await reload(id))!.publishStatus).toBe('CANCELLED');
  });

  describe('items that are not published stay editable', () => {
    it.each(['UNSCHEDULED', 'SCHEDULED', 'PAUSED', 'FAILED'])('a %s item can be edited, rescheduled and cancelled', async (state) => {
      const id = await make(state);
      expect((await patch(id, { title: 'Renamed', ctaText: 'Call now' })).status).toBe(200);
      const moved = await request(app).patch(`/api/v1/plan-items/${id}/reschedule`).set(as('manager')).send({ scheduledDate: '2026-12-30', scheduledTime: '11:00' });
      expect(moved.status).toBe(200);
      expect(moved.body.data.scheduledTime).toBe('11:00');
      expect((await request(app).patch(`/api/v1/plan-items/${id}/cancel`).set(as('manager'))).status).toBe(200);
      const saved = await reload(id);
      expect(saved).toMatchObject({ title: 'Renamed', ctaText: 'Call now', publishStatus: 'CANCELLED' });
    });
  });

  it('a viewer cannot edit, reschedule or cancel, and another client cannot reach the item', async () => {
    const id = await make('SCHEDULED');
    expect((await request(app).patch(`/api/v1/plan-items/${id}`).set(as('viewer')).send({ title: 'x' })).status).toBe(403);
    expect((await request(app).patch(`/api/v1/plan-items/${id}/cancel`).set(as('viewer'))).status).toBe(403);
    expect((await request(app).patch(`/api/v1/plan-items/${id}`).set(as('otherOwner', orgB)).send({ title: 'x' })).status).toBe(404);
    expect((await reload(id))!.title).toBe('Weekend open house');
  });

  it('a stale edit is rejected and nothing changes', async () => {
    const id = await make('SCHEDULED');
    const res = await patch(id, { title: 'Late', version: 99 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONCURRENT_UPDATE_CONFLICT');
    expect((await reload(id))!.title).toBe('Weekend open house');
  });
});
