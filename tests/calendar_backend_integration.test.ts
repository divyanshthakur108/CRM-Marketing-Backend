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

describe('Calendar and backend integration: time zones, double booking, property links, permissions (simulated Facebook)', () => {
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

  const post = (over: Record<string, unknown> = {}, t = editor) =>
    request(app).post('/api/v1/plan-items/schedule-reel').set(auth(t)).send({ mediaId: mediaA, projectId: projA, title: 'Tour', caption: 'Tour', hashtags: [], aiGenerated: true, scheduledDate: day(), scheduledTime: '18:00', timezone: 'Asia/Kolkata', ...over });
  const mkMedia = async (name: string) => {
    const p = await CreativeLabProject.create({ name, organizationId: orgA, createdBy: new Types.ObjectId() });
    return String((await CreativeLabResult.create({ projectId: p._id, title: name, key: `org_${orgA}/creative-lab/results/${name}.mp4`, url: '/x', filename: `${name}.mp4`, sizeBytes: 9, sha256: name }))._id);
  };
  const move = (id: string, body: object, t = editor) => request(app).patch(`/api/v1/plan-items/${id}/reschedule`).set(auth(t)).send(body);
  const items = () => PlanItem.countDocuments({ organizationId: orgA });

  describe('time zones', () => {
    it.each([
      ['Asia/Kolkata', '18:00', '12:30:00.000Z', 0],
      ['Asia/Kolkata', '00:30', '19:00:00.000Z', -1],
      ['Asia/Dubai', '18:00', '14:00:00.000Z', 0],
      ['Asia/Tokyo', '08:00', '23:00:00.000Z', -1],
    ])('%s %s becomes the right UTC moment', async (timezone, time, utc, dayShift) => {
      const d = '2027-03-10';
      const res = await post({ scheduledDate: d, scheduledTime: time, timezone });
      expect(res.status).toBe(201);
      const saved = await PlanItem.findById(res.body.data._id);
      const expectedDay = new Date(Date.parse(`${d}T00:00:00Z`) + dayShift * 86400000).toISOString().slice(0, 10);
      expect(saved!.scheduledAt!.toISOString()).toBe(`${expectedDay}T${utc}`);
      expect(saved!.scheduledDate.toISOString().slice(0, 10)).toBe(d); // the calendar day stays the local day
      expect(saved!.scheduledTime).toBe(time);
      expect(saved!.timezone).toBe(timezone);
    });

    it('follows daylight saving: 09:00 in New York is 14:00Z in winter and 13:00Z in summer', async () => {
      const winter = await post({ scheduledDate: '2027-01-15', scheduledTime: '09:00', timezone: 'America/New_York' });
      const summer = await post({ mediaId: await mkMedia('summer'), scheduledDate: '2027-07-15', scheduledTime: '09:00', timezone: 'America/New_York' });
      expect((await PlanItem.findById(winter.body.data._id))!.scheduledAt!.toISOString()).toBe('2027-01-15T14:00:00.000Z');
      expect((await PlanItem.findById(summer.body.data._id))!.scheduledAt!.toISOString()).toBe('2027-07-15T13:00:00.000Z');
    });

    it('rescheduling keeps the same conversion and the item time zone', async () => {
      const made = await post({ scheduledDate: '2027-03-10', scheduledTime: '18:00', timezone: 'Asia/Dubai' });
      const res = await move(made.body.data._id, { scheduledDate: '2027-03-12', scheduledTime: '09:15', timezone: 'Asia/Dubai' });
      expect(res.status).toBe(200);
      const saved = await PlanItem.findById(made.body.data._id);
      expect(saved!.scheduledAt!.toISOString()).toBe('2027-03-12T05:15:00.000Z');
      expect(saved!.timezone).toBe('Asia/Dubai');
    });

    it('an unknown time zone is refused and nothing is created', async () => {
      const before = await items();
      expect((await post({ timezone: 'Mars/Olympus' })).status).toBe(400);
      expect(await items()).toBe(before);
    });
  });

  describe('double booking is refused when planning', () => {
    it('the same video cannot be planned twice for the Page, and the refusal creates nothing', async () => {
      expect((await post()).status).toBe(201);
      const before = await items();
      const again = await post({ scheduledDate: day(9) });
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('REEL_ALREADY_PLANNED');
      expect(again.body.error.message).toContain('"Tour"');
      expect(await items()).toBe(before);
    });

    it('a cancelled item frees its video', async () => {
      const first = await post();
      await request(app).patch(`/api/v1/plan-items/${first.body.data._id}/cancel`).set(auth(editor));
      expect((await post({ scheduledDate: day(9) })).status).toBe(201);
    });

    it('a different video at a different time is fine', async () => {
      expect((await post()).status).toBe(201);
      expect((await post({ mediaId: await mkMedia('second'), scheduledTime: '19:00' })).status).toBe(201);
    });

    it('two Reels cannot leave for the Page in the same minute', async () => {
      expect((await post({ scheduledDate: day(6) })).status).toBe(201);
      const clash = await post({ mediaId: await mkMedia('second'), scheduledDate: day(6) });
      expect(clash.status).toBe(409);
      expect(clash.body.error.code).toBe('REEL_SLOT_TAKEN');
    });

    it('moving a Reel into a taken minute is refused and leaves it where it was', async () => {
      await post({ scheduledDate: day(6) });
      const other = await post({ mediaId: await mkMedia('second'), scheduledDate: day(7) });
      const res = await move(other.body.data._id, { scheduledDate: day(6), scheduledTime: '18:00', timezone: 'Asia/Kolkata' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('REEL_SLOT_TAKEN');
      expect((await PlanItem.findById(other.body.data._id))!.scheduledDate.toISOString().slice(0, 10)).toBe(day(7));
    });

    it('moving a Reel onto its own minute again is not a clash', async () => {
      const made = await post();
      expect((await move(made.body.data._id, { scheduledDate: day(), scheduledTime: '18:00', timezone: 'Asia/Kolkata' })).status).toBe(200);
    });

    it('changing a draft to a video that is planned elsewhere is refused', async () => {
      const first = await post();
      const second = await post({ mediaId: await mkMedia('second'), scheduledDate: day(8) });
      const res = await request(app).put(`/api/v1/plan-items/${second.body.data._id}/reel`).set(auth(editor)).send({ mediaId: mediaA, caption: 'x', hashtags: [], aiGenerated: true });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('REEL_ALREADY_PLANNED');
      expect(String((await PlanItem.findById(first.body.data._id))!.reel!.mediaId)).toBe(mediaA);
    });

    it('saving the same video on its own item again is not a clash', async () => {
      const made = await post();
      expect((await request(app).put(`/api/v1/plan-items/${made.body.data._id}/reel`).set(auth(editor)).send({ mediaId: mediaA, caption: 'new words', hashtags: [], aiGenerated: true })).status).toBe(200);
    });
  });

  describe('property and video relationships', () => {
    it('the item carries the property it was planned for, and the month plan is that property\'s', async () => {
      const res = await post();
      const saved = await PlanItem.findById(res.body.data._id);
      expect(String(saved!.projectId)).toBe(projA);
      expect(saved!.projectName).toBe('Royal Green Heights');
      const plan = await Plan.findById(saved!.planId);
      expect(String(plan!.projectId)).toBe(projA);
      expect(plan!.itemsCount).toBe(1);
    });

    it('another client\'s property or video is answered "not found" and nothing is created', async () => {
      const projB = await mkProject(orgB, 'Other Towers');
      const before = await items();
      expect((await post({ projectId: projB })).status).toBe(404);
      const pB = await CreativeLabProject.create({ name: 'b', organizationId: orgB, createdBy: new Types.ObjectId() });
      const mediaB = String((await CreativeLabResult.create({ projectId: pB._id, title: 'b', key: `org_${orgB}/x.mp4`, url: '/x', filename: 'b.mp4', sizeBytes: 9, sha256: 'b' }))._id);
      const res = await post({ mediaId: mediaB });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('MEDIA_NOT_FOUND');
      expect(await items()).toBe(before);
    });
  });

  describe('scheduling never publishes', () => {
    it('planning, approving and rescheduling make no Facebook call and create no publication', async () => {
      const made = await post();
      await request(app).post(`/api/v1/plan-items/${made.body.data._id}/reel/request-approval`).set(auth(editor));
      await move(made.body.data._id, { scheduledDate: day(9), scheduledTime: '10:00', timezone: 'Asia/Kolkata' });
      expect(mockReelClient.calls).toEqual({ start: 0, upload: 0, finish: 0, status: 0 });
      expect(await ReelPublication.countDocuments({})).toBe(0);
      expect((await PlanItem.findById(made.body.data._id))!.publishStatus).not.toBe('PUBLISHED');
    });
  });

  describe('permissions', () => {
    it('a viewer cannot plan, move or cancel; another client cannot touch the item', async () => {
      const made = await post();
      const id = made.body.data._id;
      expect((await post({ mediaId: await mkMedia('v') }, viewer)).status).toBe(403);
      expect((await move(id, { scheduledDate: day(9), scheduledTime: '10:00', timezone: 'Asia/Kolkata' }, viewer)).status).toBe(403);
      expect((await request(app).patch(`/api/v1/plan-items/${id}/cancel`).set(auth(viewer))).status).toBe(403);
      expect((await move(id, { scheduledDate: day(9), scheduledTime: '10:00', timezone: 'Asia/Kolkata' }, boss2)).status).toBe(404);
      expect((await PlanItem.findById(id))!.publishStatus).toBe('UNSCHEDULED');
    });

    it('a request without a login is refused', async () => {
      expect((await request(app).post('/api/v1/plan-items/schedule-reel').send({})).status).toBe(401);
    });

    it('the Reel publishing endpoint exists and answers with a rule, not "not found"', async () => {
      const noConfirm = await request(app).post('/api/v1/meta/reels').set(auth(editor)).send({ mediaId: mediaA });
      expect(noConfirm.status).toBe(400); // asks for the approval box
      const viewerTry = await request(app).post('/api/v1/meta/reels').set(auth(viewer)).send({ mediaId: mediaA, confirmPublish: true });
      expect(viewerTry.status).toBe(403);
      expect((await request(app).get('/api/v1/meta/reels/candidates').set(auth(editor))).status).toBe(200);
      expect((await request(app).post('/api/v1/meta/no-such-endpoint').set(auth(editor)).send({})).status).toBe(404);
    });
  });
});
