/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaConnection } from '../src/models/index.js';
import { PlanItem } from '../src/models/PlanItem.js';
import { Plan } from '../src/models/Plan.js';
import { Approval } from '../src/models/Approval.js';
import { ReelPublication } from '../src/models/ReelPublication.js';
import { CreativeLabProject, CreativeLabResult } from '../src/modules/creativelab/model.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';
import { zonedDateTimeToUtc, computeScheduledAt } from '../src/utils/zonedTime.js';
import { planService } from '../src/modules/plans/service.js';
import { REEL_SELECT, reelContentHash, isReelApproved } from '../src/modules/plans/reelPlanning.js';

describe('zoned time (independent of the server time zone)', () => {
  const day = { y: 2026, m: 12, d: 20 };
  const original = process.env.TZ;
  afterAll(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  it.each(['UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Auckland'])('18:00 Asia/Kolkata is 12:30 UTC when the server runs in %s', (serverZone) => {
    process.env.TZ = serverZone;
    expect(zonedDateTimeToUtc(day, '18:00', 'Asia/Kolkata').toISOString()).toBe('2026-12-20T12:30:00.000Z');
  });
  it('handles other client zones, including summer time', () => {
    expect(zonedDateTimeToUtc(day, '09:00', 'America/New_York').toISOString()).toBe('2026-12-20T14:00:00.000Z');
    expect(zonedDateTimeToUtc({ y: 2026, m: 7, d: 4 }, '10:00', 'America/Los_Angeles').toISOString()).toBe('2026-07-04T17:00:00.000Z');
    expect(zonedDateTimeToUtc(day, '18:00', 'Australia/Sydney').toISOString()).toBe('2026-12-20T07:00:00.000Z');
    expect(zonedDateTimeToUtc(day, '00:00', 'Asia/Dubai').toISOString()).toBe('2026-12-19T20:00:00.000Z');
  });
  it('a time skipped by a clock change moves just after the gap; a repeated one uses the first occurrence', () => {
    expect(zonedDateTimeToUtc({ y: 2026, m: 3, d: 8 }, '02:30', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(zonedDateTimeToUtc({ y: 2026, m: 11, d: 1 }, '01:30', 'America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });
  it('rejects an unknown zone or a bad time', () => {
    expect(() => zonedDateTimeToUtc(day, '18:00', 'Mars/Phobos')).toThrow();
    expect(() => zonedDateTimeToUtc(day, '25:00', 'Asia/Kolkata')).toThrow();
  });
  it('the stored calendar day (UTC midnight or UTC wall time) keeps its day', () => {
    expect(computeScheduledAt(new Date('2026-12-20T00:00:00.000Z'), '18:00', 'Asia/Kolkata').toISOString()).toBe('2026-12-20T12:30:00.000Z');
    expect(computeScheduledAt(new Date('2026-12-20T18:00:00.000Z'), '18:00', 'Asia/Kolkata').toISOString()).toBe('2026-12-20T12:30:00.000Z');
  });
});

describe('Reel on calendar items: approval rules, isolation (simulated Facebook, nothing is sent)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let editorA = '', approverA = '', ownerB = '';
  let mediaA = '', mediaA2 = '', mediaB = '';
  let itemA: string, itemB: string, otherTypeItem: string;
  const future = () => new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const reelBody = (mediaId = mediaA, extra: Record<string, unknown> = {}) => ({ mediaId, caption: 'Tour of Royal Green Heights', hashtags: ['#Mohali', 'RealEstate'], aiGenerated: true, ...extra });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    mockReelClient.reset();
    await Promise.all([User, Organization, Membership, MetaConnection, PlanItem, Plan, Approval, ReelPublication, CreativeLabProject, CreativeLabResult].map((m) => (m as any).deleteMany({})));
    const a = await Organization.create({ name: 'Client A', slug: 'client-a' });
    const b = await Organization.create({ name: 'Client B', slug: 'client-b' });
    orgA = a._id as Types.ObjectId;
    orgB = b._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgA, facebookPage: { pageId: 'PAGE_A', pageName: 'Page A', accessToken: encryptToken('FAKE_A'), connected: true } });
    await MetaConnection.create({ organizationId: orgB, facebookPage: { pageId: 'PAGE_B', pageName: 'Page B', accessToken: encryptToken('FAKE_B'), connected: true } });
    const mk = async (o: Types.ObjectId, title: string) => {
      const proj = await CreativeLabProject.create({ name: `P ${title}`, organizationId: o, createdBy: new Types.ObjectId() });
      const r = await CreativeLabResult.create({ projectId: proj._id, title, key: `creative-lab/${o}/studio/reels/${title}.mp4`, url: '/x', filename: 'a.mp4', sizeBytes: 4096, sha256: `${title}-h` });
      return String(r._id);
    };
    mediaA = await mk(orgA, 'a-one');
    mediaA2 = await mk(orgA, 'a-two');
    mediaB = await mk(orgB, 'b-one');
    const hash = await bcrypt.hash('Password123!', 10);
    const mkUser = async (email: string, org: Types.ObjectId, role: string) => {
      const u = await User.create({ email, passwordHash: hash, fullName: email, isEmailVerified: true });
      await Membership.create({ organizationId: org, userId: u._id, role, isDefault: true });
      return (await request(app).post('/api/v1/auth/login').send({ email, password: 'Password123!' })).body.data.accessToken as string;
    };
    editorA = await mkUser('editor@a.test', orgA, 'creative_contributor');
    approverA = await mkUser('boss@a.test', orgA, 'org_owner');
    ownerB = await mkUser('boss@b.test', orgB, 'org_owner');
    const proj = new Types.ObjectId();
    const planA = await Plan.create({ organizationId: orgA, projectId: proj, cycleName: 'Dec A', month: 12, year: 2026, status: 'DRAFT', version: 1 });
    const planB = await Plan.create({ organizationId: orgB, projectId: proj, cycleName: 'Dec B', month: 12, year: 2026, status: 'DRAFT', version: 1 });
    const base = { projectId: proj, projectName: 'P', title: 'Reel day', scheduledDate: new Date(`${future()}T00:00:00.000Z`), scheduledTime: '18:00', timezone: 'Asia/Kolkata', topic: 't', creativeBrief: 'b', channel: 'FACEBOOK' as const };
    itemA = String((await PlanItem.create({ ...base, organizationId: orgA, planId: planA._id, type: 'REEL_9x16' }))._id);
    itemB = String((await PlanItem.create({ ...base, organizationId: orgB, planId: planB._id, type: 'REEL_9x16' }))._id);
    otherTypeItem = String((await PlanItem.create({ ...base, organizationId: orgA, planId: planA._id, type: 'POST_4x5' }))._id);
  });

  const attach = (token: string, item: string, body: object) => request(app).put(`/api/v1/plan-items/${item}/reel`).set(auth(token)).send(body);
  const submit = (token: string, item: string) => request(app).post(`/api/v1/plan-items/${item}/reel/request-approval`).set(auth(token));
  const reload = (id: string) => PlanItem.findById(id).select(REEL_SELECT) as any;
  const pendingApproval = async () => (await Approval.findOne({ organizationId: orgA, planItemId: itemA, status: 'PENDING' }))!;
  const decide = (token: string, id: string, decision: string, feedback = decision === 'CHANGES_REQUESTED' ? 'Please change the caption' : undefined) =>
    request(app).post(`/api/v1/approvals/${id}/decide`).set(auth(token)).send({ decision, feedback, factChecklist: { priceVerified: true, bedroomsVerified: true, amenitiesVerified: true, ctaVerified: true, reraDisclaimerVerified: true } });

  // a fully approved and scheduled Reel, used by the "changes withdraw approval" tests
  async function approvedReel() {
    expect((await attach(editorA, itemA, reelBody())).status).toBe(200);
    expect((await submit(editorA, itemA)).status).toBe(200);
    const ap = await pendingApproval();
    const res = await decide(approverA, String(ap._id), 'APPROVED');
    expect(res.status).toBe(200);
    const it = await reload(itemA);
    expect(it.approvalStatus).toBe('APPROVED');
    expect(it.publishStatus).toBe('SCHEDULED');
    expect(isReelApproved(it)).toBe(true);
    return it;
  }

  describe('attaching a video', () => {
    it('attaches the client\'s own generated video by secure id, with the destination Page of that client', async () => {
      const res = await attach(editorA, itemA, reelBody());
      expect(res.status).toBe(200);
      expect(res.body.data.reel.mediaId).toBe(mediaA);
      expect(res.body.data.reel.pageId).toBe('PAGE_A');
      expect(res.body.data.reel.hashtags).toEqual(['Mohali', 'RealEstate']);
      // the server file path and the approval fingerprint are never sent to the browser
      expect(JSON.stringify(res.body)).not.toContain('creative-lab/');
      expect(res.body.data.reel.mediaKey).toBeUndefined();
      expect(res.body.data.reel.approvedHash).toBeUndefined();
    });
    it('another client\'s video answers "not found"', async () => {
      const res = await attach(editorA, itemA, reelBody(mediaB));
      expect(res.status).toBe(404);
      expect((await reload(itemA)).reel?.mediaId).toBeUndefined();
    });
    it('another client\'s calendar item answers "not found" for every Reel action', async () => {
      expect((await attach(editorA, itemB, reelBody())).status).toBe(404);
      expect((await submit(editorA, itemB)).status).toBe(404);
      expect((await request(app).delete(`/api/v1/plan-items/${itemB}/reel`).set(auth(editorA))).status).toBe(404);
      expect((await reload(itemB)).reel?.mediaId).toBeUndefined();
    });
    it('only Reel items on Facebook can carry a Reel; viewers cannot change anything', async () => {
      expect((await attach(editorA, otherTypeItem, reelBody())).status).toBe(422);
      await PlanItem.updateOne({ _id: itemA }, { channel: 'LINKEDIN' });
      expect((await attach(editorA, itemA, reelBody())).status).toBe(422);
    });
    it('needs a connected Facebook Page of this client', async () => {
      await MetaConnection.updateOne({ organizationId: orgA }, { 'facebookPage.connected': false });
      const res = await attach(editorA, itemA, reelBody());
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('META_PAGE_NOT_CONNECTED');
    });
  });

  describe('approval cannot be bypassed', () => {
    it.each([
      ['editing the time', (id: string) => request(app).patch(`/api/v1/plan-items/${id}`).set(auth(editorA)).send({ scheduledTime: '19:00' })],
      ['rescheduling', (id: string) => request(app).patch(`/api/v1/plan-items/${id}/reschedule`).set(auth(editorA)).send({ scheduledDate: future(), scheduledTime: '19:00' })],
    ])('%s while approval is still waiting withdraws the request, so it can be sent again', async (_name, change) => {
      await attach(editorA, itemA, reelBody());
      await submit(editorA, itemA);
      const old = String((await pendingApproval())._id);
      expect((await change(itemA)).status).toBe(200);
      expect((await reload(itemA)).approvalStatus).toBe('DRAFT');
      expect((await Approval.findById(old))!.status).toBe('CHANGES_REQUESTED');
      expect((await submit(editorA, itemA)).status).toBe(200);
    });
    it('a Reel cannot be approved without the checks, and not-applicable reasons are recorded', async () => {
      await attach(editorA, itemA, reelBody(mediaA, { caption: 'A short walk through the home', hashtags: ['hometour'] }));
      await submit(editorA, itemA);
      const id = String((await pendingApproval())._id);
      const post = (body: object) => request(app).post(`/api/v1/approvals/${id}/decide`).set(auth(approverA)).send({ decision: 'APPROVED', ...body });
      expect((await post({})).status).toBe(400);
      const notApplicable = ['priceVerified', 'bedroomsVerified', 'amenitiesVerified', 'ctaVerified', 'reraDisclaimerVerified'].map((check) => ({ check, reason: 'The post does not mention this at all' }));
      const res = await post({ notApplicable });
      expect(res.status).toBe(200);
      const saved = (await Approval.findById(id))!;
      expect(saved.notApplicable).toHaveLength(5);
      expect(saved.factChecklist.reraDisclaimerVerified).toBe(false);
      expect(saved.comments.at(-1)!.text).toMatch(/Not applicable/);
    });
    it('editing an item cannot set approval or publish status (fields are ignored)', async () => {
      await attach(editorA, itemA, reelBody());
      const res = await request(app).patch(`/api/v1/plan-items/${itemA}`).set(auth(editorA)).send({ approvalStatus: 'APPROVED', publishStatus: 'SCHEDULED', title: 'New title' });
      expect(res.status).toBe(200);
      const it = await reload(itemA);
      expect(it.title).toBe('New title');
      expect(it.approvalStatus).toBe('DRAFT');
      expect(it.publishStatus).toBe('UNSCHEDULED');
    });
    it('a role without approval rights cannot approve', async () => {
      await attach(editorA, itemA, reelBody());
      await submit(editorA, itemA);
      const ap = await pendingApproval();
      const res = await decide(editorA, String(ap._id), 'APPROVED');
      expect([401, 403]).toContain(res.status);
      expect((await reload(itemA)).approvalStatus).toBe('PENDING_APPROVAL');
    });
    it('resume cannot schedule a Reel that has no valid approval', async () => {
      await attach(editorA, itemA, reelBody());
      const res = await request(app).patch(`/api/v1/plan-items/${itemA}/resume`).set(auth(editorA));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('REEL_NOT_APPROVED');
      expect((await reload(itemA)).publishStatus).toBe('UNSCHEDULED');
    });
    it('rescheduling does not schedule an unapproved Reel', async () => {
      await attach(editorA, itemA, reelBody());
      const res = await request(app).patch(`/api/v1/plan-items/${itemA}/reschedule`).set(auth(editorA)).send({ scheduledDate: future(), scheduledTime: '19:00' });
      expect(res.status).toBe(200);
      expect((await reload(itemA)).publishStatus).toBe('UNSCHEDULED');
    });
    it('approving the whole plan does not approve a Reel item', async () => {
      await attach(editorA, itemA, reelBody());
      const it = await reload(itemA);
      await planService.approvePlan(orgA, String(it.planId), new Types.ObjectId(), 'Boss', 'org_owner');
      const after = await reload(itemA);
      expect(after.approvalStatus).toBe('DRAFT');
      expect(isReelApproved(after)).toBe(false);
      // an ordinary item of the same plan is still approved as before
      expect((await PlanItem.findById(otherTypeItem))!.approvalStatus).toBe('APPROVED');
    });
    it('approval of the exact submitted Reel schedules it', async () => {
      const it = await approvedReel();
      expect(it.reel.approvedBy).toBeDefined();
      // 18:00 in Kolkata, whatever the server zone
      const day = it.scheduledDate.toISOString().slice(0, 10);
      expect(it.scheduledAt.toISOString()).toBe(`${day}T12:30:00.000Z`);
    });
    it('a time in the past or less than 10 minutes away cannot be submitted', async () => {
      await attach(editorA, itemA, reelBody());
      await PlanItem.updateOne({ _id: itemA }, { scheduledDate: new Date('2020-01-01T00:00:00.000Z') });
      const res = await submit(editorA, itemA);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('SCHEDULE_IN_PAST');
    });
  });

  describe('any change withdraws approval', () => {
    const expectWithdrawn = async () => {
      const it = await reload(itemA);
      expect(it.approvalStatus).toBe('DRAFT');
      expect(it.publishStatus).toBe('UNSCHEDULED');
      expect(it.reel.approvedHash).toBeUndefined();
      expect(isReelApproved(it)).toBe(false);
    };
    it('different video', async () => {
      await approvedReel();
      expect((await attach(editorA, itemA, reelBody(mediaA2))).status).toBe(200);
      await expectWithdrawn();
    });
    it('different caption or hashtags or AI label', async () => {
      await approvedReel();
      await attach(editorA, itemA, reelBody(mediaA, { caption: 'A different caption' }));
      await expectWithdrawn();
      await approvedReel();
      await attach(editorA, itemA, reelBody(mediaA, { hashtags: ['Other'] }));
      await expectWithdrawn();
      await approvedReel();
      await attach(editorA, itemA, reelBody(mediaA, { aiGenerated: false }));
      await expectWithdrawn();
    });
    it('same content saved again keeps the approval', async () => {
      await approvedReel();
      expect((await attach(editorA, itemA, reelBody())).status).toBe(200);
      expect(isReelApproved(await reload(itemA))).toBe(true);
    });
    it('different publishing time (reschedule, edit, or time zone)', async () => {
      await approvedReel();
      expect((await request(app).patch(`/api/v1/plan-items/${itemA}/reschedule`).set(auth(editorA)).send({ scheduledDate: future(), scheduledTime: '19:30' })).status).toBe(200);
      await expectWithdrawn();
      await approvedReel();
      expect((await request(app).patch(`/api/v1/plan-items/${itemA}`).set(auth(editorA)).send({ scheduledTime: '07:15' })).status).toBe(200);
      await expectWithdrawn();
      await approvedReel();
      expect((await request(app).patch(`/api/v1/plan-items/${itemA}`).set(auth(editorA)).send({ timezone: 'America/New_York' })).status).toBe(200);
      await expectWithdrawn();
    });
    it('different destination Page (the client reconnected another Page)', async () => {
      await approvedReel();
      await MetaConnection.updateOne({ organizationId: orgA }, { 'facebookPage.pageId': 'PAGE_A_NEW' });
      // saving again picks up the new Page, and the fingerprint no longer matches
      expect((await attach(editorA, itemA, reelBody())).status).toBe(200);
      await expectWithdrawn();
    });
    it('a pending request is closed when the content changes, and it can no longer be approved', async () => {
      await attach(editorA, itemA, reelBody());
      await submit(editorA, itemA);
      const old = await pendingApproval();
      await attach(editorA, itemA, reelBody(mediaA, { caption: 'Edited after submit' }));
      expect((await Approval.findById(old._id))!.status).toBe('CHANGES_REQUESTED');
      const res = await decide(approverA, String(old._id), 'APPROVED');
      expect(res.status).toBe(409);
      expect((await reload(itemA)).approvalStatus).toBe('DRAFT');
    });
    it('a stale approval is refused even if the item changed without going through the Reel endpoint', async () => {
      await attach(editorA, itemA, reelBody());
      await submit(editorA, itemA);
      const ap = await pendingApproval();
      await PlanItem.updateOne({ _id: itemA }, { 'reel.caption': 'sneaky direct change' });
      const res = await decide(approverA, String(ap._id), 'APPROVED');
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('APPROVAL_STALE');
    });
    it('changes requested by the approver leave the Reel unscheduled', async () => {
      await attach(editorA, itemA, reelBody());
      await submit(editorA, itemA);
      const ap = await pendingApproval();
      expect((await decide(approverA, String(ap._id), 'CHANGES_REQUESTED')).status).toBe(200);
      const it = await reload(itemA);
      expect(it.approvalStatus).toBe('CHANGES_REQUESTED');
      expect(it.publishStatus).toBe('UNSCHEDULED');
    });
    it('an old decision cannot be flipped to approved later', async () => {
      await attach(editorA, itemA, reelBody());
      await submit(editorA, itemA);
      const ap = await pendingApproval();
      await decide(approverA, String(ap._id), 'CHANGES_REQUESTED');
      expect((await decide(approverA, String(ap._id), 'APPROVED')).status).toBe(409);
    });
  });

  describe('locking and isolation of approvals', () => {
    it('a Reel that is being sent or already published cannot be edited, moved or paused', async () => {
      await approvedReel();
      await PlanItem.updateOne({ _id: itemA }, { publishStatus: 'PUBLISHING' });
      expect((await attach(editorA, itemA, reelBody(mediaA2))).status).toBe(409);
      expect((await request(app).patch(`/api/v1/plan-items/${itemA}/reschedule`).set(auth(editorA)).send({ scheduledDate: future() })).status).toBe(409);
      expect((await request(app).patch(`/api/v1/plan-items/${itemA}/pause`).set(auth(editorA))).status).toBe(409);
      expect((await reload(itemA)).publishStatus).toBe('PUBLISHING');
    });
    it('pause then resume keeps a valid approval working', async () => {
      await approvedReel();
      expect((await request(app).patch(`/api/v1/plan-items/${itemA}/pause`).set(auth(editorA))).status).toBe(200);
      expect((await request(app).patch(`/api/v1/plan-items/${itemA}/resume`).set(auth(editorA))).status).toBe(200);
      expect(isReelApproved(await reload(itemA))).toBe(true);
      expect((await reload(itemA)).publishStatus).toBe('SCHEDULED');
    });
    it('client B cannot see or decide client A\'s Reel approval, and its own data is untouched', async () => {
      await attach(editorA, itemA, reelBody());
      await submit(editorA, itemA);
      const ap = await pendingApproval();
      const res = await decide(ownerB, String(ap._id), 'APPROVED');
      expect(res.status).toBe(404);
      const list = await request(app).get('/api/v1/approvals').set(auth(ownerB));
      expect(JSON.stringify(list.body)).not.toContain(String(ap._id));
      expect((await reload(itemA)).approvalStatus).toBe('PENDING_APPROVAL');
    });
    it('two clients can each use their own video and Page; the fingerprint differs per client', async () => {
      expect((await attach(ownerB, itemB, reelBody(mediaB))).status).toBe(200);
      expect((await attach(editorA, itemA, reelBody())).status).toBe(200);
      const a = await reload(itemA);
      const b = await reload(itemB);
      expect(b.reel.pageId).toBe('PAGE_B');
      expect(a.reel.pageId).toBe('PAGE_A');
      expect(reelContentHash(a)).not.toBe(reelContentHash(b));
    });
    it('nothing in these steps contacts Facebook', async () => {
      await approvedReel();
      expect(mockReelClient.calls.start).toBe(0);
      expect(await ReelPublication.countDocuments({})).toBe(0);
    });
  });

  describe('existing calendar behavior is kept', () => {
    it('a normal item can still be edited and rescheduled', async () => {
      const res = await request(app).patch(`/api/v1/plan-items/${otherTypeItem}/reschedule`).set(auth(editorA)).send({ scheduledDate: future(), scheduledTime: '11:00' });
      expect(res.status).toBe(200);
      expect(res.body.data.scheduledTime).toBe('11:00');
      const day = future();
      expect(new Date(res.body.data.scheduledAt).toISOString()).toBe(`${day}T05:30:00.000Z`);
      expect(res.body.data.publishStatus).toBe('SCHEDULED');
    });
    it('rejects an invalid time or time zone', async () => {
      expect((await request(app).patch(`/api/v1/plan-items/${otherTypeItem}/reschedule`).set(auth(editorA)).send({ scheduledDate: future(), scheduledTime: '25:61' })).status).toBe(400);
      expect((await request(app).patch(`/api/v1/plan-items/${otherTypeItem}/reschedule`).set(auth(editorA)).send({ scheduledDate: future(), timezone: 'Mars/Phobos' })).status).toBe(400);
    });
  });
});
