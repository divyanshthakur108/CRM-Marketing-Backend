/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { Organization, MetaConnection } from '../src/models/index.js';
import { PlanItem } from '../src/models/PlanItem.js';
import { Plan } from '../src/models/Plan.js';
import { Approval } from '../src/models/Approval.js';
import { Notification } from '../src/models/Notification.js';
import { ReelPublication } from '../src/models/ReelPublication.js';
import { CreativeLabProject, CreativeLabResult } from '../src/modules/creativelab/model.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';
import { ReelScheduler, schedulerEnabled } from '../src/modules/meta/reels/reelScheduler.js';
import { planReelService, REEL_SELECT } from '../src/modules/plans/reelPlanning.js';
import { approvalService } from '../src/modules/approvals/service.js';
import { planService } from '../src/modules/plans/service.js';

const MIN = 60 * 1000;
const okFormat = async () => ({ ok: true, problems: [] as string[], warnings: [] as string[], summary: 'ok' });

describe('Reel scheduler (simulated Facebook, fake clock; nothing is sent anywhere)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let clock = new Date();
  const dirs: string[] = [];
  let sched: ReelScheduler;
  const user = new Types.ObjectId().toString();
  const future = () => new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    await mongoose.disconnect();
    await mongod.stop();
  });

  const makeSched = () => new ReelScheduler({ now: () => clock, formatCheck: okFormat });

  beforeEach(async () => {
    process.env.META_REEL_SCHEDULER_ENABLED = 'true';
    process.env.META_REEL_PUBLISH_ENABLED = 'true';
    delete process.env.META_REEL_ALLOWED_PAGE_IDS;
    delete process.env.META_REEL_DAILY_LIMIT;
    delete process.env.META_REEL_MAX_LATE_MINUTES;
    mockReelClient.reset();
    mockReelClient.statusSequence = [
      { videoStatus: 'processing', processingPhase: 'in_progress' },
      { videoStatus: 'ready', publishingPhase: 'completed', publishStatus: 'published' },
    ];
    await Promise.all([Organization, MetaConnection, PlanItem, Plan, Approval, Notification, ReelPublication, CreativeLabProject, CreativeLabResult].map((m) => (m as any).deleteMany({})));
    orgA = (await Organization.create({ name: 'Client A', slug: 'sch-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'sch-b' }))._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgA, facebookPage: { pageId: 'PAGE_A', pageName: 'Page A', accessToken: encryptToken('FAKE_A'), connected: true } });
    await MetaConnection.create({ organizationId: orgB, facebookPage: { pageId: 'PAGE_B', pageName: 'Page B', accessToken: encryptToken('FAKE_B'), connected: true } });
    sched = makeSched();
  });
  afterEach(async () => {
    await sched.drain();
  });

  let counter = 0;
  const makeVideo = async (org: Types.ObjectId, title: string) => {
    counter++;
    const folder = path.resolve(process.cwd(), 'storage', `org_${org}`, 'creative-lab', 'results');
    fs.mkdirSync(folder, { recursive: true });
    dirs.push(path.resolve(process.cwd(), 'storage', `org_${org}`));
    const name = `${title}-${counter}.mp4`;
    fs.writeFileSync(path.join(folder, name), Buffer.alloc(4096, counter % 250));
    const key = `org_${org}/creative-lab/results/${name}`;
    const proj = await CreativeLabProject.create({ name: `P ${title}`, organizationId: org, createdBy: new Types.ObjectId() });
    const r = await CreativeLabResult.create({ projectId: proj._id, title, key, url: '/x', filename: name, sizeBytes: 4096, sha256: `${title}-${counter}` });
    return { mediaId: String(r._id), key };
  };

  /** A calendar Reel that went through the real attach -> submit -> approve flow */
  async function approvedItem(org: Types.ObjectId, opts: { title?: string; time?: string; caption?: string; tags?: string[] } = {}) {
    const vid = await makeVideo(org, opts.title || 'clip');
    const plan = await Plan.create({ organizationId: org, projectId: new Types.ObjectId(), cycleName: 'Dec', month: 12, year: 2026, status: 'DRAFT', version: 1 });
    const it = await PlanItem.create({
      organizationId: org, planId: plan._id, projectId: new Types.ObjectId(), projectName: 'P', title: opts.title || 'Reel day', type: 'REEL_9x16', channel: 'FACEBOOK',
      scheduledDate: new Date(`${future()}T00:00:00.000Z`), scheduledTime: opts.time || '18:00', timezone: 'Asia/Kolkata', topic: 't', creativeBrief: 'b',
    });
    const id = String(it._id);
    await planReelService.setReel(String(org), id, { mediaId: vid.mediaId, caption: opts.caption || 'Tour of the show flat', hashtags: opts.tags || ['Mohali', 'Homes'], aiGenerated: true });
    const { approvalId } = await planReelService.requestApproval(String(org), id, 'Editor', user);
    await approvalService.decideApproval(org, String(approvalId), user, 'Boss', 'org_owner', { decision: 'APPROVED', factChecklist: { priceVerified: true, bedroomsVerified: true, amenitiesVerified: true, ctaVerified: true, reraDisclaimerVerified: true } });
    const fresh = await PlanItem.findById(id).select(REEL_SELECT);
    expect(fresh!.publishStatus).toBe('SCHEDULED');
    return { id, mediaId: vid.mediaId, key: vid.key, at: fresh!.scheduledAt! };
  }

  const reload = (id: string) => PlanItem.findById(id).select(REEL_SELECT) as any;
  /** run checks until nothing more changes (upload -> processing -> published) */
  async function settle(s: ReelScheduler = sched, rounds = 5) {
    for (let i = 0; i < rounds; i++) {
      await s.drain();
      await s.tick();
    }
    await s.drain();
  }
  const at = (d: Date, minutes: number) => new Date(d.getTime() + minutes * MIN);

  describe('switches', () => {
    it('is off by default', async () => {
      delete process.env.META_REEL_SCHEDULER_ENABLED;
      expect(schedulerEnabled()).toBe(false);
      expect(makeSched().start()).toBe(false);
      const a = await approvedItem(orgA);
      clock = at(a.at, 1);
      const r = await sched.tick();
      expect(r.skipped).toBe('scheduler-disabled');
      expect((await reload(a.id)).publishStatus).toBe('SCHEDULED');
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('sends nothing while publishing itself is off, and leaves the item scheduled', async () => {
      process.env.META_REEL_PUBLISH_ENABLED = 'false';
      const a = await approvedItem(orgA);
      clock = at(a.at, 1);
      expect((await sched.tick()).skipped).toBe('publishing-disabled');
      expect((await reload(a.id)).publishStatus).toBe('SCHEDULED');
      expect(mockReelClient.calls.start).toBe(0);
    });
  });

  describe('publishing at the scheduled time', () => {
    it('does nothing before the time, publishes once at the time, with the approved video, caption, hashtags and AI label', async () => {
      const a = await approvedItem(orgA);
      clock = at(a.at, -1);
      expect((await sched.tick()).due).toBe(0);
      expect(mockReelClient.calls.start).toBe(0);

      clock = a.at; // exactly on time
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('PUBLISHED');
      expect(it.externalPostId).toBeTruthy();
      expect(mockReelClient.calls.start).toBe(1);
      expect(mockReelClient.lastFinish.state).toBe('PUBLISHED');
      expect(mockReelClient.lastFinish.description).toBe('Tour of the show flat\n\n#Mohali #Homes');
      const recs = await ReelPublication.find({});
      expect(recs).toHaveLength(1);
      expect(recs[0].pageId).toBe('PAGE_A');
      expect(recs[0].sourceKey).toBe(a.key);
      expect(recs[0].isAiGenerated).toBe(true);
      expect(String(recs[0].planItemId)).toBe(a.id);
      expect(it.reel.log.map((l: any) => l.event)).toEqual(expect.arrayContaining(['claimed', 'sent-to-facebook', 'published']));
    });
    it('never publishes the same item twice: repeated checks and two workers at the same time', async () => {
      const a = await approvedItem(orgA);
      clock = at(a.at, 2);
      const s2 = makeSched();
      await Promise.all([sched.tick(), s2.tick(), sched.tick(), s2.tick()]);
      await Promise.all([sched.drain(), s2.drain()]);
      for (let i = 0; i < 4; i++) {
        await sched.tick();
        await s2.tick();
        await Promise.all([sched.drain(), s2.drain()]);
      }
      expect(mockReelClient.calls.start).toBe(1);
      expect(mockReelClient.calls.finish).toBe(1);
      expect(await ReelPublication.countDocuments({})).toBe(1);
      expect((await reload(a.id)).publishStatus).toBe('PUBLISHED');
    });
    it('only approved items are ever picked up', async () => {
      const a = await approvedItem(orgA);
      await PlanItem.updateOne({ _id: a.id }, { approvalStatus: 'PENDING_APPROVAL' });
      clock = at(a.at, 1);
      await settle();
      expect(mockReelClient.calls.start).toBe(0);
      expect((await reload(a.id)).publishStatus).toBe('SCHEDULED');
    });
    it('rechecks the approval fingerprint right before sending (content changed behind the scenes)', async () => {
      const a = await approvedItem(orgA);
      await PlanItem.updateOne({ _id: a.id }, { 'reel.caption': 'Changed without approval' });
      clock = at(a.at, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.lastError).toMatch(/no longer matches/);
      expect(it.approvalStatus).toBe('DRAFT');
      expect(it.reel.approvedHash).toBeUndefined();
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('a different video id slipped in after approval is refused', async () => {
      const a = await approvedItem(orgA);
      const other = await makeVideo(orgB, 'theirs');
      await PlanItem.updateOne({ _id: a.id }, { 'reel.mediaId': other.mediaId });
      clock = at(a.at, 1);
      await settle();
      expect((await reload(a.id)).publishStatus).toBe('FAILED');
      expect(mockReelClient.calls.start).toBe(0);
    });
  });

  describe('late items', () => {
    it('late by under two hours is still posted', async () => {
      const a = await approvedItem(orgA);
      clock = at(a.at, 119);
      await settle();
      expect((await reload(a.id)).publishStatus).toBe('PUBLISHED');
    });
    it('more than two hours late is not posted, is marked failed, and the client is told', async () => {
      const a = await approvedItem(orgA);
      clock = at(a.at, 121);
      const r = await sched.tick();
      expect(r.missed).toBe(1);
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.lastError).toMatch(/more than 2 hours/);
      expect(mockReelClient.calls.start).toBe(0);
      expect(await Notification.countDocuments({ organizationId: orgA })).toBe(1);
      await settle();
      expect(mockReelClient.calls.start).toBe(0);
    });
  });

  describe('pause, resume, cancel', () => {
    it('a paused or cancelled item is not published; a resumed one is', async () => {
      const p = await approvedItem(orgA, { title: 'p' });
      const c = await approvedItem(orgA, { title: 'c' });
      await planService.pausePlanItem(orgA, p.id);
      await planService.cancelPlanItem(orgA, c.id);
      clock = at(p.at, 1);
      await settle();
      expect(mockReelClient.calls.start).toBe(0);
      expect((await reload(p.id)).publishStatus).toBe('PAUSED');
      expect((await reload(c.id)).publishStatus).toBe('CANCELLED');
      await planService.resumePlanItem(orgA, p.id);
      await settle();
      expect((await reload(p.id)).publishStatus).toBe('PUBLISHED');
      expect((await reload(c.id)).publishStatus).toBe('CANCELLED');
      expect(mockReelClient.calls.start).toBe(1);
    });
    it('once publishing has started it can no longer be paused or cancelled', async () => {
      const a = await approvedItem(orgA);
      clock = at(a.at, 1);
      await sched.tick();
      await expect(planService.pausePlanItem(orgA, a.id)).rejects.toMatchObject({ code: 'REEL_IN_PROGRESS' });
      await expect(planService.cancelPlanItem(orgA, a.id)).rejects.toMatchObject({ code: 'REEL_IN_PROGRESS' });
    });
  });

  describe('separate clients', () => {
    it('each client\'s item goes to its own Page with its own video', async () => {
      const a = await approvedItem(orgA, { title: 'a' });
      const b = await approvedItem(orgB, { title: 'b' });
      clock = at(a.at, 1);
      await settle();
      const ra = await ReelPublication.findOne({ planItemId: a.id });
      const rb = await ReelPublication.findOne({ planItemId: b.id });
      expect(ra!.pageId).toBe('PAGE_A');
      expect(rb!.pageId).toBe('PAGE_B');
      expect(String(ra!.organizationId)).toBe(String(orgA));
      expect(String(rb!.organizationId)).toBe(String(orgB));
      expect(ra!.sourceKey).toBe(a.key);
      expect(rb!.sourceKey).toBe(b.key);
    });
    it('one client\'s failure does not stop another client', async () => {
      const a = await approvedItem(orgA, { title: 'a' });
      const b = await approvedItem(orgB, { title: 'b' });
      await MetaConnection.updateOne({ organizationId: orgA }, { reconnectRequired: true });
      clock = at(a.at, 1);
      await settle();
      expect((await reload(a.id)).publishStatus).toBe('FAILED');
      expect((await reload(a.id)).reel.lastError).toMatch(/Reconnect Facebook/);
      expect((await reload(b.id)).publishStatus).toBe('PUBLISHED');
      expect((await MetaConnection.findOne({ organizationId: orgB }))!.reconnectRequired).toBeFalsy();
      expect(await Notification.countDocuments({ organizationId: orgB })).toBe(0);
    });
    it('a Page change after approval stops the send', async () => {
      const a = await approvedItem(orgA);
      await MetaConnection.updateOne({ organizationId: orgA }, { 'facebookPage.pageId': 'PAGE_OTHER' });
      clock = at(a.at, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.lastError).toMatch(/not the one that was approved/);
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('a Reel record from another client is never applied to an item', async () => {
      const a = await approvedItem(orgA);
      const foreign = await ReelPublication.create({ organizationId: orgB, pageId: 'PAGE_B', sourceKey: 'x.mp4', sha256: 'zz', sizeBytes: 1, mode: 'mock', state: 'PUBLISHED', approvedAt: new Date(), videoId: 'V_FOREIGN' });
      await PlanItem.updateOne({ _id: a.id }, { publishStatus: 'PUBLISHING', 'reel.publicationId': foreign._id });
      clock = at(a.at, 1);
      await sched.tick();
      expect((await reload(a.id)).publishStatus).toBe('PUBLISHING');
      expect((await reload(a.id)).externalPostId).toBeUndefined();
    });
  });

  describe('Facebook problems', () => {
    it('expired or revoked access: failed, connection flagged, client told to reconnect, no resend', async () => {
      const a = await approvedItem(orgA);
      mockReelClient.failAt = 'start';
      mockReelClient.failCode = 190;
      mockReelClient.failMessage = 'Error validating access token: Session has expired';
      clock = at(a.at, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.lastErrorCode).toBe(190);
      expect(it.reel.uncertain).toBe(false);
      expect((await MetaConnection.findOne({ organizationId: orgA }))!.reconnectRequired).toBe(true);
      const n = await Notification.find({ organizationId: orgA });
      expect(n.some((x) => /Reconnect Facebook/.test(x.title))).toBe(true);
      expect(JSON.stringify(n)).not.toContain('FAKE_A');
      await settle();
      expect(mockReelClient.calls.start).toBe(1); // no automatic second try
    });
    it('a token past its expiry date is stopped before anything is sent', async () => {
      const a = await approvedItem(orgA);
      await MetaConnection.updateOne({ organizationId: orgA }, { tokenExpiresAt: at(a.at, -10) });
      clock = at(a.at, 1);
      await settle();
      expect((await reload(a.id)).publishStatus).toBe('FAILED');
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('Facebook\'s own rate limit: failed with a clear message, not resent', async () => {
      const a = await approvedItem(orgA);
      mockReelClient.failAt = 'finish';
      mockReelClient.failCode = 4;
      mockReelClient.failMessage = 'Application request limit reached';
      clock = at(a.at, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.lastError).toMatch(/limiting how many Reels/);
      await settle();
      expect(mockReelClient.calls.finish).toBe(1);
    });
    it('Page already at the daily limit: waits instead of failing, and is marked missed if it never frees up', async () => {
      process.env.META_REEL_DAILY_LIMIT = '2';
      const a = await approvedItem(orgA);
      clock = at(a.at, 1);
      for (let i = 0; i < 2; i++) await ReelPublication.create({ organizationId: orgA, pageId: 'PAGE_A', sourceKey: `k${i}.mp4`, sha256: `s${i}`, sizeBytes: 1, mode: 'mock', state: 'PUBLISHED', approvedAt: new Date(), createdAt: at(a.at, -60), dedupeKey: `d${i}` });
      const r = await sched.tick();
      expect(r.deferred).toBe(1);
      expect((await reload(a.id)).publishStatus).toBe('SCHEDULED');
      expect(mockReelClient.calls.start).toBe(0);
      clock = at(a.at, 125);
      await sched.tick();
      expect((await reload(a.id)).publishStatus).toBe('FAILED');
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('a video Facebook would reject (format check) is stopped before sending', async () => {
      const a = await approvedItem(orgA);
      sched = new ReelScheduler({ now: () => clock, formatCheck: async () => ({ ok: false, problems: ['Resolution 464x832 is below the 540x960 minimum'], warnings: [], summary: '' }) });
      clock = at(a.at, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.lastError).toMatch(/540x960/);
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('a missing video file fails that item only', async () => {
      const a = await approvedItem(orgA, { title: 'a' });
      const b = await approvedItem(orgB, { title: 'b' });
      fs.rmSync(path.resolve(process.cwd(), 'storage', a.key));
      clock = at(a.at, 1);
      await settle();
      expect((await reload(a.id)).publishStatus).toBe('FAILED');
      expect((await reload(b.id)).publishStatus).toBe('PUBLISHED');
    });
    it('a clear refusal while starting is failed (not uncertain) and never retried by itself', async () => {
      const a = await approvedItem(orgA);
      mockReelClient.failAt = 'start';
      mockReelClient.failKind = 'network';
      clock = at(a.at, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.uncertain).toBe(false);
      await settle();
      await settle();
      expect(mockReelClient.calls.start).toBe(1);
    });
  });

  describe('uncertain answers are never retried automatically', () => {
    it('a network failure after the upload began is shown as "check the Page" and nothing is resent', async () => {
      const a = await approvedItem(orgA);
      mockReelClient.failAt = 'finish';
      mockReelClient.failKind = 'network';
      clock = at(a.at, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.uncertain).toBe(true);
      expect(it.reel.lastError).toMatch(/check the Page/i);
      const rec = (await ReelPublication.findOne({ planItemId: a.id }))!;
      expect(rec.state).toBe('UNCERTAIN');
      expect(rec.dedupeKey).toBeTruthy(); // the duplicate lock stays
      mockReelClient.failAt = null;
      clock = at(a.at, 30);
      await settle();
      expect(mockReelClient.calls.start).toBe(1);
      expect(mockReelClient.calls.finish).toBe(1);
      expect((await Notification.find({ organizationId: orgA })).some((n) => /Check your Facebook Page/.test(n.title))).toBe(true);
    });
    it('even after a fresh approval, an unclear earlier send blocks a second copy', async () => {
      const a = await approvedItem(orgA);
      mockReelClient.failAt = 'finish';
      mockReelClient.failKind = 'network';
      clock = at(a.at, 1);
      await settle();
      mockReelClient.failAt = null;
      // owner approves again for a later time
      await PlanItem.updateOne({ _id: a.id }, { scheduledDate: new Date(`${future()}T00:00:00.000Z`) });
      const { approvalId } = await planReelService.requestApproval(String(orgA), a.id, 'Editor', user);
      await approvalService.decideApproval(orgA, String(approvalId), user, 'Boss', 'org_owner', { decision: 'APPROVED', factChecklist: { priceVerified: true, bedroomsVerified: true, amenitiesVerified: true, ctaVerified: true, reraDisclaimerVerified: true } });
      const again = await reload(a.id);
      expect(again.publishStatus).toBe('SCHEDULED');
      clock = at(again.scheduledAt, 1);
      await settle();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.lastError).toMatch(/already sent/);
      expect(mockReelClient.calls.start).toBe(1);
    });
  });

  describe('restarts and interrupted work', () => {
    it('a new worker after a restart continues an upload that Facebook is processing, without sending again', async () => {
      const a = await approvedItem(orgA);
      clock = at(a.at, 1);
      await sched.tick();
      await sched.drain(); // upload finished, Facebook still processing
      expect((await reload(a.id)).publishStatus).toBe('PUBLISHING');
      const restarted = makeSched();
      await settle(restarted);
      expect((await reload(a.id)).publishStatus).toBe('PUBLISHED');
      expect(mockReelClient.calls.start).toBe(1);
      expect(mockReelClient.calls.finish).toBe(1);
    });
    it('an upload cut off by a restart becomes "check the Page" and is not resent', async () => {
      const a = await approvedItem(orgA);
      const rec = await ReelPublication.create({ organizationId: orgA, planItemId: a.id, pageId: 'PAGE_A', sourceKey: a.key, sha256: 'stale', sizeBytes: 1, mode: 'mock', state: 'UPLOADING', approvedAt: new Date(), videoId: 'V1', dedupeKey: 'stale-key' });
      await PlanItem.updateOne({ _id: a.id }, { publishStatus: 'PUBLISHING', 'reel.publicationId': rec._id, 'reel.claimedAt': at(a.at, 0) });
      clock = at(a.at, 40);
      await ReelPublication.collection.updateOne({ _id: rec._id }, { $set: { updatedAt: at(a.at, 0) } });
      await sched.tick();
      const it = await reload(a.id);
      expect(it.publishStatus).toBe('FAILED');
      expect(it.reel.uncertain).toBe(true);
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('a claim whose worker died before sending anything is failed safely, or linked if an upload exists', async () => {
      const a = await approvedItem(orgA, { title: 'a' });
      const b = await approvedItem(orgA, { title: 'b' });
      await PlanItem.updateOne({ _id: a.id }, { publishStatus: 'PUBLISHING', 'reel.claimedAt': at(a.at, 0) });
      await PlanItem.updateOne({ _id: b.id }, { publishStatus: 'PUBLISHING', 'reel.claimedAt': at(a.at, 0) });
      const rec = await ReelPublication.create({ organizationId: orgA, planItemId: b.id, pageId: 'PAGE_A', sourceKey: b.key, sha256: 'bb', sizeBytes: 1, mode: 'mock', state: 'PROCESSING', approvedAt: new Date(), videoId: 'VB', dedupeKey: 'bb-key' });
      clock = at(a.at, 10);
      const r = await sched.tick();
      expect(r.recovered).toBe(2);
      const ia = await reload(a.id);
      expect(ia.publishStatus).toBe('FAILED');
      expect(ia.reel.lastError).toMatch(/Nothing was posted/);
      expect(ia.reel.uncertain).toBe(false);
      expect(String((await reload(b.id)).reel.publicationId)).toBe(String(rec._id));
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('a freshly claimed item is not touched by recovery', async () => {
      const a = await approvedItem(orgA);
      await PlanItem.updateOne({ _id: a.id }, { publishStatus: 'PUBLISHING', 'reel.claimedAt': at(a.at, 8) });
      clock = at(a.at, 10);
      expect((await sched.tick()).recovered).toBe(0);
      expect((await reload(a.id)).publishStatus).toBe('PUBLISHING');
    });
  });

  describe('no side doors', () => {
    it('the old image-publishing route refuses an item that carries a Reel', async () => {
      const a = await approvedItem(orgA);
      const { publishingService } = await import('../src/modules/publishing/publishingService.js');
      await expect(publishingService.publishOrganicPost(String(orgA), a.id)).rejects.toMatchObject({ code: 'USE_REEL_PUBLISHER' });
      expect(request).toBeDefined();
      void app;
    });
    it('items with an older stored time are still published at the right instant after approval', async () => {
      const a = await approvedItem(orgA);
      const it = await reload(a.id);
      const day = it.scheduledDate.toISOString().slice(0, 10);
      expect(it.scheduledAt.toISOString()).toBe(`${day}T12:30:00.000Z`);
    });
  });
});
