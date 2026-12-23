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

describe('Step 4.1: failed Reel recovery, project facts, optional separate approver (simulated Facebook)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let editor = '', approver = '', viewer = '', boss2 = '';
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
    approver = await mkUser('b@a.test', orgA, 'marketing_manager');
    viewer = await mkUser('v@a.test', orgA, 'viewer');
    boss2 = await mkUser('b@b.test', orgB, 'org_owner');
  });

  const schedule = async () =>
    (await request(app).post('/api/v1/plan-items/schedule-reel').set(auth(editor)).send({ mediaId: mediaA, projectId: projA, caption: 'Tour', hashtags: [], aiGenerated: true, scheduledDate: day(), scheduledTime: '18:00', timezone: 'Asia/Kolkata' })).body.data;
  const failedItem = async (reelExtra: Record<string, unknown> = {}) => {
    const it = await schedule();
    await PlanItem.updateOne({ _id: it._id }, { publishStatus: 'FAILED', approvalStatus: 'APPROVED', 'reel.lastError': 'Facebook said no', 'reel.lastErrorCode': 190, 'reel.attempts': 1, ...Object.fromEntries(Object.entries(reelExtra).map(([k, v]) => ['reel.' + k, v])) });
    return String(it._id);
  };
  const recover = (t: string, id: string, b: object = { scheduledDate: day(7), scheduledTime: '19:30', timezone: 'Asia/Kolkata' }) => request(app).post(`/api/v1/plan-items/${id}/reel/recover`).set(auth(t)).send(b);
  const pub = (extra: Record<string, unknown>) => ReelPublication.create({ organizationId: orgA, pageId: 'PAGE_A', sourceKey: 'k.mp4', sha256: 's', sizeBytes: 1, mode: 'mock', approvedAt: new Date(), ...extra });

  describe('failed Reel recovery', () => {
    it('a clearly failed Reel gets a new time, loses its approval and needs fresh approval; nothing is sent', async () => {
      const id = await failedItem();
      const res = await recover(editor, id);
      expect(res.status).toBe(200);
      const it = await PlanItem.findById(id);
      expect(it!.publishStatus).toBe('UNSCHEDULED');
      expect(it!.approvalStatus).toBe('DRAFT');
      expect(it!.scheduledTime).toBe('19:30');
      expect(it!.scheduledAt!.toISOString().slice(11, 16)).toBe('14:00'); // 19:30 Kolkata
      expect(it!.reel!.lastError).toBeUndefined();
      expect(mockReelClient.calls.start).toBe(0);
      // it cannot be published until a fresh approval is granted
      expect((await request(app).post(`/api/v1/plan-items/${id}/reel/request-approval`).set(auth(editor))).status).toBe(200);
      expect((await PlanItem.findById(id))!.approvalStatus).toBe('PENDING_APPROVAL');
    });
    it('only failed items, future times, own client, and permitted roles', async () => {
      const ok = await schedule();
      expect((await recover(editor, ok._id)).status).toBe(409);
      await PlanItem.deleteMany({}); // one video can be planned only once
      const id = await failedItem();
      expect((await recover(editor, id, { scheduledDate: day(-1), scheduledTime: '10:00' })).status).toBe(422);
      expect((await recover(editor, id, { scheduledDate: 'soon' })).status).toBe(400);
      expect((await recover(boss2, id)).status).toBe(404);
      expect((await recover(viewer, id)).status).toBe(403);
      expect((await PlanItem.findById(id))!.publishStatus).toBe('FAILED');
    });
    it('an unclear earlier attempt is checked with Facebook first: already published -> not sent again, Calendar shows Published', async () => {
      const rec = await pub({ state: 'UNCERTAIN', videoId: 'V1' });
      const id = await failedItem({ publicationId: rec._id, uncertain: true });
      mockReelClient.statusSequence = [{ videoStatus: 'ready', publishingPhase: 'completed', publishStatus: 'published' }];
      const res = await recover(editor, id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('REEL_ALREADY_ON_FACEBOOK');
      expect((await PlanItem.findById(id))!.publishStatus).toBe('PUBLISHED');
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('still unclear (no video id) -> blocked until the Page is checked; the duplicate lock stays', async () => {
      const rec = await pub({ state: 'UNCERTAIN', dedupeKey: 'org:page:hash' });
      const id = await failedItem({ publicationId: rec._id, uncertain: true });
      const res = await recover(editor, id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('REEL_STILL_UNCERTAIN');
      expect((await PlanItem.findById(id))!.publishStatus).toBe('FAILED');
      expect((await ReelPublication.findById(rec._id))!.dedupeKey).toBe('org:page:hash');
    });
    it('Facebook cannot be reached while checking -> blocked, not guessed', async () => {
      const rec = await pub({ state: 'UNCERTAIN', videoId: 'V2' });
      const id = await failedItem({ publicationId: rec._id, uncertain: true });
      mockReelClient.failAt = 'status';
      mockReelClient.failKind = 'network';
      const res = await recover(editor, id);
      expect(res.status).toBe(409);
      expect((await PlanItem.findById(id))!.publishStatus).toBe('FAILED');
    });
    it('a Facebook-side definite failure (no live video) may be rescheduled', async () => {
      const rec = await pub({ state: 'FAILED', errorMessage: 'rejected' });
      const id = await failedItem({ publicationId: rec._id });
      expect((await recover(editor, id)).status).toBe(200);
      expect((await PlanItem.findById(id))!.reel!.publicationId).toBeUndefined();
    });
  });

  describe('approvals page facts come from the real project', () => {
    const submit = async () => {
      const it = await schedule();
      const sub = await request(app).post(`/api/v1/plan-items/${it._id}/reel/request-approval`).set(auth(editor));
      return String(sub.body.meta.approvalId);
    };
    it('shows the project record: RERA number, price, configuration, amenities', async () => {
      await submit();
      const a = (await request(app).get('/api/v1/approvals').set(auth(approver))).body.data[0];
      expect(a.projectFacts).toMatchObject({ projectName: 'Royal Green Heights', reraNumber: 'PBRERA-TEST-001', priceDisplay: '₹1.2 Cr onwards', configuration: '3 BHK', amenities: ['Clubhouse', 'Pool'] });
    });
    it('missing facts stay missing (nothing invented)', async () => {
      projA = await mkProject(orgA, 'Bare Project', { reraNumber: '  ', amenities: [], details: {} });
      await submit();
      const a = (await request(app).get('/api/v1/approvals').set(auth(approver))).body.data[0];
      expect(a.projectFacts.reraNumber).toBeUndefined();
      expect(a.projectFacts.configuration).toBeUndefined();
      expect(a.projectFacts.amenities).toEqual([]);
    });
    it('another client sees none of it', async () => {
      await submit();
      expect((await request(app).get('/api/v1/approvals').set(auth(boss2))).body.data).toEqual([]);
    });
  });

  describe('submitter and approver (configurable)', () => {
    const chk = { priceVerified: true, bedroomsVerified: true, amenitiesVerified: true, ctaVerified: true, reraDisclaimerVerified: true };
    const decide = (t: string, id: string, decision = 'APPROVED') => request(app).post(`/api/v1/approvals/${id}/decide`).set(auth(t)).send({ decision, factChecklist: chk, feedback: 'no' });
    const submitAs = async (t: string) => {
      const it = await schedule();
      return String((await request(app).post(`/api/v1/plan-items/${it._id}/reel/request-approval`).set(auth(t))).body.meta.approvalId);
    };
    it('OFF (default): the submitter can still approve, exactly as before', async () => {
      const id = await submitAs(editor);
      const list = (await request(app).get('/api/v1/approvals').set(auth(editor))).body.data[0];
      expect(list.selfApprovalBlocked).toBe(false);
      expect((await decide(editor, id)).status).toBe(200);
    });
    it('ON: the submitter cannot approve (but can reject); someone else can', async () => {
      process.env.APPROVAL_REQUIRE_SEPARATE_APPROVER = 'true';
      const id = await submitAs(editor);
      expect((await request(app).get('/api/v1/approvals').set(auth(editor))).body.data[0].selfApprovalBlocked).toBe(true);
      expect((await request(app).get('/api/v1/approvals').set(auth(approver))).body.data[0].selfApprovalBlocked).toBe(false);
      const self = await decide(editor, id);
      expect(self.status).toBe(403);
      expect(self.body.error.code).toBe('SELF_APPROVAL_NOT_ALLOWED');
      expect((await Approval.findById(id))!.status).toBe('PENDING');
      expect((await decide(approver, id)).status).toBe(200);
    });
    it('ON: role and client rules are unchanged (viewer refused, other client cannot see it)', async () => {
      process.env.APPROVAL_REQUIRE_SEPARATE_APPROVER = 'true';
      const id = await submitAs(editor);
      expect((await decide(viewer, id)).status).toBe(403);
      expect((await decide(boss2, id)).status).toBe(404);
    });
  });
});
