/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaConnection, Project } from '../src/models/index.js';
import { PlanItem } from '../src/models/PlanItem.js';
import { Plan } from '../src/models/Plan.js';
import { Approval } from '../src/models/Approval.js';
import { CreativeLabProject, CreativeLabResult } from '../src/modules/creativelab/model.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';

describe('Calendar and Approvals support for Reels (simulated Facebook, nothing is sent)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let editor = '', approver = '', viewer = '', boss2 = '';
  let mediaA = '', mediaB = '', projA = '', projB = '';
  const day = () => new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString().slice(0, 10);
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

  const mkProject = async (org: Types.ObjectId, name: string) =>
    String(
      (
        await Project.create({
          organizationId: org, name, slug: name.toLowerCase().replace(/\W+/g, '-'), category: 'RESIDENTIAL', subtype: 'APARTMENT', status: 'DRAFT', version: 1, reraNumber: `R-${name}`,
          location: { address: 'a', city: 'Mohali', microMarket: 'm', state: 'Punjab', pincode: '160055' }, priceRange: { min: 1, max: 2, display: '1-2' }, amenities: [], details: {},
        })
      )._id
    );

  beforeEach(async () => {
    await Promise.all([User, Organization, Membership, MetaConnection, PlanItem, Plan, Approval, Project, CreativeLabProject, CreativeLabResult].map((m) => (m as any).deleteMany({})));
    orgA = (await Organization.create({ name: 'Royal Green Developers', slug: 'ui-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Other Builders', slug: 'ui-b' }))._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgA, facebookPage: { pageId: 'PAGE_A', pageName: 'Royal Green Page', accessToken: encryptToken('FAKE'), connected: true } });
    await MetaConnection.create({ organizationId: orgB, facebookPage: { pageId: 'PAGE_B', pageName: 'Other Page', accessToken: encryptToken('FAKE'), connected: true } });
    projA = await mkProject(orgA, 'Royal Green Heights');
    projB = await mkProject(orgB, 'Other Tower');
    const mk = async (o: Types.ObjectId, t: string) => {
      const p = await CreativeLabProject.create({ name: t, organizationId: o, createdBy: new Types.ObjectId() });
      return String((await CreativeLabResult.create({ projectId: p._id, title: t, key: `org_${o}/creative-lab/results/${t}.mp4`, url: '/x', filename: 'a.mp4', sizeBytes: 9, sha256: t }))._id);
    };
    mediaA = await mk(orgA, 'tour-a');
    mediaB = await mk(orgB, 'tour-b');
    const hash = await bcrypt.hash('Password123!', 10);
    const mkUser = async (email: string, org: Types.ObjectId, role: string) => {
      const u = await User.create({ email, passwordHash: hash, fullName: email, isEmailVerified: true });
      await Membership.create({ organizationId: org, userId: u._id, role, isDefault: true });
      return (await request(app).post('/api/v1/auth/login').send({ email, password: 'Password123!' })).body.data.accessToken as string;
    };
    editor = await mkUser('e@a.test', orgA, 'creative_contributor');
    approver = await mkUser('b@a.test', orgA, 'org_owner');
    viewer = await mkUser('v@a.test', orgA, 'viewer');
    boss2 = await mkUser('b@b.test', orgB, 'org_owner');
  });

  const body = (extra: Record<string, unknown> = {}) => ({ mediaId: mediaA, projectId: projA, caption: 'Tour', hashtags: ['#Mohali'], aiGenerated: true, scheduledDate: day(), scheduledTime: '18:00', timezone: 'Asia/Kolkata', ...extra });
  const schedule = (t: string, b: object) => request(app).post('/api/v1/plan-items/schedule-reel').set(auth(t)).send(b);
  const decide = (t: string, id: string, decision: string, feedback?: string) =>
    request(app).post(`/api/v1/approvals/${id}/decide`).set(auth(t)).send({ decision, feedback, factChecklist: { priceVerified: true, bedroomsVerified: true, amenitiesVerified: true, ctaVerified: true, reraDisclaimerVerified: true } });

  describe('Schedule to Facebook (from an existing generated video)', () => {
    it('adds a calendar item with the Reel attached, creating the month\'s plan if needed; nothing is uploaded', async () => {
      const res = await schedule(editor, body());
      expect(res.status).toBe(201);
      const it = res.body.data;
      expect(it.type).toBe('REEL_9x16');
      expect(it.channel).toBe('FACEBOOK');
      expect(it.reel.mediaId).toBe(mediaA);
      expect(it.reel.pageId).toBe('PAGE_A');
      expect(it.approvalStatus).toBe('DRAFT');
      expect(it.publishStatus).toBe('UNSCHEDULED');
      expect(it.scheduledAt.slice(11, 16)).toBe('12:30'); // 18:00 Kolkata
      expect(await Plan.countDocuments({ organizationId: orgA })).toBe(1);
      expect((await Plan.findOne({ organizationId: orgA }))!.itemsCount).toBe(1);
      // a second video in the same month reuses the plan
      const second = await CreativeLabResult.create({ projectId: (await CreativeLabProject.findOne({ organizationId: orgA }))!._id, title: 'tour-a2', key: `org_${orgA}/creative-lab/results/tour-a2.mp4`, url: '/x', filename: 'a2.mp4', sizeBytes: 9, sha256: 'tour-a2' });
      expect((await schedule(editor, body({ mediaId: String(second._id), scheduledTime: '19:00' }))).status).toBe(201);
      expect(await Plan.countDocuments({ organizationId: orgA })).toBe(1);
    });
    it('refuses another client\'s video or project, a viewer, a bad date/time/zone, and a missing Page', async () => {
      expect((await schedule(editor, body({ mediaId: mediaB }))).status).toBe(404);
      expect((await schedule(editor, body({ projectId: projB }))).status).toBe(404);
      expect((await schedule(viewer, body())).status).toBe(403);
      expect((await schedule(editor, body({ scheduledDate: 'tomorrow' }))).status).toBe(400);
      expect((await schedule(editor, body({ scheduledTime: '7pm' }))).status).toBe(400);
      expect((await schedule(editor, body({ timezone: 'Mars/Phobos' }))).status).toBe(400);
      expect((await schedule(editor, body({ caption: '' }))).status).toBe(400);
      expect(await PlanItem.countDocuments({})).toBe(0);
      await MetaConnection.updateOne({ organizationId: orgA }, { 'facebookPage.connected': false });
      expect((await schedule(editor, body())).status).toBe(422);
      expect(await PlanItem.countDocuments({})).toBe(0);
    });
  });

  describe('calendar list', () => {
    it('shows the preview link, Page name and Reel data, never the file path or fingerprint', async () => {
      await schedule(editor, body());
      const res = await request(app).get('/api/v1/plan-items').set(auth(editor));
      expect(res.status).toBe(200);
      const it = res.body.data[0];
      expect(it.reelView.previewUrl).toBe(`/storage/org_${orgA}/creative-lab/results/tour-a.mp4`);
      expect(it.reelView.pageName).toBe('Royal Green Page');
      expect(it.reel.mediaKey).toBeUndefined();
      expect(it.reel.approvedHash).toBeUndefined();
    });
    it('another client sees none of it', async () => {
      await schedule(editor, body());
      const res = await request(app).get('/api/v1/plan-items').set(auth(boss2));
      expect(res.body.data).toEqual([]);
    });
  });

  describe('approvals page', () => {
    async function submitted() {
      const created = (await schedule(editor, body())).body.data;
      const sub = await request(app).post(`/api/v1/plan-items/${created._id}/reel/request-approval`).set(auth(editor));
      expect(sub.status).toBe(200);
      return { itemId: created._id as string, approvalId: String(sub.body.meta.approvalId) };
    }
    it('lists the video, caption, hashtags, Page, time, project, client and AI label for the approver', async () => {
      await submitted();
      const res = await request(app).get('/api/v1/approvals').set(auth(approver));
      const a = res.body.data.find((x: any) => x.entityType === 'PLAN_ITEM');
      expect(a.reel.clientName).toBe('Royal Green Developers');
      expect(a.reel.projectName).toBe('Royal Green Heights');
      expect(a.reel.caption).toBe('Tour');
      expect(a.reel.hashtags).toEqual(['Mohali']);
      expect(a.reel.pageName).toBe('Royal Green Page');
      expect(a.reel.aiGenerated).toBe(true);
      expect(a.reel.timezone).toBe('Asia/Kolkata');
      expect(a.reel.scheduledAt).toBeTruthy();
      expect(a.reel.previewUrl).toContain('tour-a.mp4');
      expect(a.contentHash).toBeUndefined();
    });
    it('another client cannot see or decide it', async () => {
      const { approvalId } = await submitted();
      const list = await request(app).get('/api/v1/approvals').set(auth(boss2));
      expect(JSON.stringify(list.body)).not.toContain(approvalId);
      expect((await decide(boss2, approvalId, 'APPROVED')).status).toBe(404);
    });
    it('rejecting needs a reason; the reason is kept; approving later needs a new submission', async () => {
      const { itemId, approvalId } = await submitted();
      expect((await decide(approver, approvalId, 'CHANGES_REQUESTED')).status).toBe(400);
      expect((await decide(approver, approvalId, 'CHANGES_REQUESTED', '   ')).status).toBe(400);
      const ok = await decide(approver, approvalId, 'CHANGES_REQUESTED', 'Use the evening clip instead');
      expect(ok.status).toBe(200);
      const a = await Approval.findById(approvalId);
      expect(a!.comments.map((c) => c.text)).toContain('Use the evening clip instead');
      const it = await PlanItem.findById(itemId);
      expect(it!.approvalStatus).toBe('CHANGES_REQUESTED');
      expect((await decide(approver, approvalId, 'APPROVED')).status).toBe(409);
    });
    it('approval schedules it; a later edit asks for approval again', async () => {
      const { itemId, approvalId } = await submitted();
      expect((await decide(approver, approvalId, 'APPROVED')).status).toBe(200);
      expect((await PlanItem.findById(itemId))!.publishStatus).toBe('SCHEDULED');
      const edit = await request(app).put(`/api/v1/plan-items/${itemId}/reel`).set(auth(editor)).send({ mediaId: mediaA, caption: 'A new caption', hashtags: [], aiGenerated: true });
      expect(edit.status).toBe(200);
      expect(edit.body.data.approvalStatus).toBe('DRAFT');
      expect(edit.body.data.publishStatus).toBe('UNSCHEDULED');
    });
  });
});
