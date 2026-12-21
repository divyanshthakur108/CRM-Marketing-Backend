/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Real mode must never post a link/text update to a Facebook Page unless it was switched on on purpose
 * (META_ORGANIC_PUBLISH_ENABLED) AND the Page is on META_ORGANIC_ALLOWED_PAGE_IDS.
 * fetch is replaced in every test, so nothing leaves this computer.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { Organization, User, Membership, Project, Plan, PlanItem, Creative, PublishedPost, MetaConnection, Job } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { publishingService } from '../src/modules/publishing/publishingService.js';
import { RealMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { jobQueue } from '../src/queue/jobQueue.js';
import { processNextJob } from '../src/worker.js';

const PAGE = 'PAGE_A_1';
const SECRET_TOKEN = 'EAAB_TEST_PAGE_TOKEN_DO_NOT_LEAK_0123456789';

describe('organic Facebook posting is gated in real mode', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgId: Types.ObjectId;
  let ownerToken = '';
  let planItem: any;
  const before = { adapter: env.META_ADAPTER, enc: env.ENCRYPTION_KEY };
  let fetchMock: ReturnType<typeof vi.fn>;

  const stubFacebook = () => {
    fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: `${PAGE}_9001` }) }) as Response);
    vi.stubGlobal('fetch', fetchMock);
  };
  const open = (pages = PAGE) => {
    process.env.META_ORGANIC_PUBLISH_ENABLED = 'true';
    process.env.META_ORGANIC_ALLOWED_PAGE_IDS = pages;
  };
  const owner = () => ({ Authorization: `Bearer ${ownerToken}`, 'X-Organization-Id': String(orgId) });
  const nothingChanged = async () => {
    expect(await PublishedPost.countDocuments({})).toBe(0);
    const item = await PlanItem.findById(planItem._id);
    expect(item!.publishStatus).toBe('SCHEDULED');
    expect(item!.externalPostId).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  };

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
    env.META_ADAPTER = 'meta';
    env.ENCRYPTION_KEY = 'test-only-encryption-key-0123456789abcdef';
    delete process.env.META_ORGANIC_PUBLISH_ENABLED;
    delete process.env.META_ORGANIC_ALLOWED_PAGE_IDS;
    stubFacebook();

    await Promise.all([User, Organization, Membership, Project, Plan, PlanItem, Creative, PublishedPost, MetaConnection, Job].map((m) => (m as any).deleteMany({})));
    orgId = (await Organization.create({ name: 'Skyline', slug: 'skyline' }))._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgId, facebookPage: { pageId: PAGE, pageName: 'Page A', accessToken: encryptToken(SECRET_TOKEN), connected: true } });

    const user = await User.create({ email: 'owner@gate.test', passwordHash: await bcrypt.hash('Password123!', 10), fullName: 'Owner', isEmailVerified: true });
    await Membership.create({ organizationId: orgId, userId: user._id, role: 'org_owner', isDefault: true });

    const project = await Project.create({
      organizationId: orgId, name: 'Skyline Crown', slug: 'skyline-crown', category: 'RESIDENTIAL', subtype: 'High-Rise Apartments', status: 'ACTIVE',
      location: { address: 'Golf Course Extension Road', city: 'Gurugram', microMarket: 'Sector 62', state: 'Haryana', pincode: '122002' },
      priceRange: { min: 25000000, max: 65000000, display: '₹2.5 Cr - ₹6.5 Cr' },
      details: { totalUnits: 120, bhkConfigs: ['3 BHK'] },
    });
    const plan = await Plan.create({ organizationId: orgId, month: 11, year: 2026, cycleName: 'Nov 2026', status: 'APPROVED', timezone: 'Asia/Kolkata' });
    planItem = await PlanItem.create({
      organizationId: orgId, planId: plan._id, projectId: project._id, projectName: project.name, title: 'Launch announcement', type: 'POST_4x5', channel: 'FACEBOOK',
      scheduledDate: new Date('2026-11-12'), scheduledTime: '18:00', topic: 'Launch', creativeBrief: 'Announce the launch', approvalStatus: 'APPROVED', publishStatus: 'SCHEDULED', version: 1,
    });
    const creative = await Creative.create({
      organizationId: orgId, projectId: project._id, planItemId: planItem._id, version: 1, format: '4:5', headline: 'Elevated living', caption: 'Discover our residences.',
      renderedAssetUrl: 'https://cdn.example.test/hero.jpg', language: 'English', status: 'GENERATED', approvalStatus: 'APPROVED', factCheckPassed: true,
    });
    planItem.creativeId = creative._id;
    await planItem.save();

    ownerToken = (await request(app).post('/api/v1/auth/login').send({ email: 'owner@gate.test', password: 'Password123!' })).body.data.accessToken;
  });

  afterEach(() => {
    env.META_ADAPTER = before.adapter;
    env.ENCRYPTION_KEY = before.enc;
    delete process.env.META_ORGANIC_PUBLISH_ENABLED;
    delete process.env.META_ORGANIC_ALLOWED_PAGE_IDS;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('service', () => {
    it('refuses when the switch is off, and changes nothing', async () => {
      process.env.META_ORGANIC_ALLOWED_PAGE_IDS = PAGE; // listed, but the switch is still off
      await expect(publishingService.publishOrganicPost(String(orgId), String(planItem._id))).rejects.toMatchObject({ code: 'ORGANIC_PUBLISHING_DISABLED', statusCode: 403 });
      await nothingChanged();
    });

    it('refuses when the switch is on but no Page is listed', async () => {
      process.env.META_ORGANIC_PUBLISH_ENABLED = 'true';
      await expect(publishingService.publishOrganicPost(String(orgId), String(planItem._id))).rejects.toMatchObject({ code: 'ORGANIC_PAGE_ALLOWLIST_MISSING', statusCode: 422 });
      await nothingChanged();
    });

    it('refuses when only a different Page is listed', async () => {
      open('SOME_OTHER_PAGE, ANOTHER_ONE');
      await expect(publishingService.publishOrganicPost(String(orgId), String(planItem._id))).rejects.toMatchObject({ code: 'ORGANIC_PAGE_NOT_ALLOWED', statusCode: 403 });
      await nothingChanged();
    });

    it('does not accept a Page id that only contains a listed id', async () => {
      open('PAGE_A'); // PAGE is PAGE_A_1
      await expect(publishingService.publishOrganicPost(String(orgId), String(planItem._id))).rejects.toMatchObject({ code: 'ORGANIC_PAGE_NOT_ALLOWED' });
      await nothingChanged();
    });

    it('posts once when the switch is on and the Page is listed, with the token in the body and not the address', async () => {
      open(`OTHER, ${PAGE}`);
      const post = await publishingService.publishOrganicPost(String(orgId), String(planItem._id));
      expect(post.status).toBe('PUBLISHED');
      expect(post.metaPostId).toBe(`${PAGE}_9001`);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toContain(`/${PAGE}/feed`);
      expect(url).not.toContain(SECRET_TOKEN);
      expect(String(init.body)).toContain(SECRET_TOKEN); // in the request body only
      expect(await PublishedPost.countDocuments({})).toBe(1);
      expect((await PlanItem.findById(planItem._id))!.publishStatus).toBe('PUBLISHED');
    });

    it('does not use the Reel switches: Reels enabled and listed is not enough', async () => {
      process.env.META_REEL_PUBLISH_ENABLED = 'true';
      process.env.META_REEL_ALLOWED_PAGE_IDS = PAGE;
      try {
        await expect(publishingService.publishOrganicPost(String(orgId), String(planItem._id))).rejects.toMatchObject({ code: 'ORGANIC_PUBLISHING_DISABLED' });
        await nothingChanged();
      } finally {
        delete process.env.META_REEL_PUBLISH_ENABLED;
        delete process.env.META_REEL_ALLOWED_PAGE_IDS;
      }
    });

    it('does not change simulated mode', async () => {
      env.META_ADAPTER = 'mock';
      const post = await publishingService.publishOrganicPost(String(orgId), String(planItem._id));
      expect(post.metaPostId).toMatch(/^mock_post_/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('real adapter (last line of defence)', () => {
    const params = { pageId: PAGE, pageAccessToken: SECRET_TOKEN, message: 'hello' };

    it('throws without calling Facebook when the switch is off', async () => {
      await expect(new RealMetaAdapter().publishOrganicPost(params)).rejects.toMatchObject({ code: 'ORGANIC_PUBLISHING_DISABLED' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws without calling Facebook when the Page is not listed', async () => {
      open('SOME_OTHER_PAGE');
      await expect(new RealMetaAdapter().publishOrganicPost(params)).rejects.toMatchObject({ code: 'ORGANIC_PAGE_NOT_ALLOWED' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('calls Facebook exactly once when allowed', async () => {
      open();
      const out = await new RealMetaAdapter().publishOrganicPost(params);
      expect(out.postId).toBe(`${PAGE}_9001`);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('retry', () => {
    it('a retry that belongs to a calendar item is refused when the switch is off', async () => {
      const log = await PublishedPost.create({ organizationId: orgId, planItemId: planItem._id, platform: 'FACEBOOK', caption: 'x', status: 'FAILED', errorMessage: 'earlier failure' });
      await expect(publishingService.retryPublishingLog(String(orgId), String(log._id))).rejects.toMatchObject({ code: 'ORGANIC_PUBLISHING_DISABLED' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await PublishedPost.findById(log._id))!.status).toBe('FAILED');
    });

    it('a direct retry (no calendar item) is refused when the switch is off', async () => {
      const log = await PublishedPost.create({ organizationId: orgId, platform: 'FACEBOOK', caption: 'x', status: 'FAILED' });
      await expect(publishingService.retryPublishingLog(String(orgId), String(log._id))).rejects.toMatchObject({ code: 'ORGANIC_PUBLISHING_DISABLED' });
      expect(fetchMock).not.toHaveBeenCalled();
      const after = await PublishedPost.findById(log._id);
      expect(after!.status).toBe('FAILED');
      expect(after!.metaPostId).toBeUndefined();
    });

    it('a direct retry is refused for a Page that is not listed', async () => {
      open('SOME_OTHER_PAGE');
      const log = await PublishedPost.create({ organizationId: orgId, platform: 'FACEBOOK', caption: 'x', status: 'FAILED' });
      await expect(publishingService.retryPublishingLog(String(orgId), String(log._id))).rejects.toMatchObject({ code: 'ORGANIC_PAGE_NOT_ALLOWED' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('HTTP', () => {
    it('POST /publishing/organic answers 403 with the error code when the switch is off', async () => {
      const res = await request(app).post('/api/v1/publishing/organic').set(owner()).send({ planItemId: String(planItem._id) });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ORGANIC_PUBLISHING_DISABLED');
      expect(JSON.stringify(res.body)).not.toContain(SECRET_TOKEN);
      await nothingChanged();
    });

    it('POST /publishing/organic answers 422 when no Page is listed', async () => {
      process.env.META_ORGANIC_PUBLISH_ENABLED = 'true';
      const res = await request(app).post('/api/v1/publishing/organic').set(owner()).send({ planItemId: String(planItem._id) });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ORGANIC_PAGE_ALLOWLIST_MISSING');
      await nothingChanged();
    });

    it('POST /publishing/organic works when allowed', async () => {
      open();
      const res = await request(app).post('/api/v1/publishing/organic').set(owner()).send({ planItemId: String(planItem._id) });
      expect(res.status).toBe(201);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('queue worker', () => {
    const enqueue = (planItemId: string) =>
      jobQueue.enqueueJob({
        organizationId: String(orgId),
        idempotencyKey: `publish-organic-${planItemId}`,
        jobType: 'PUBLISH_ORGANIC',
        queueName: 'media-rendering',
        payload: { planItemId, organizationId: String(orgId) },
        maxAttempts: 3,
      });

    it('a refused PUBLISH_ORGANIC job fails with the error code and is never retried', async () => {
      const queued = await enqueue(String(planItem._id));
      const ran = await processNextJob('media-rendering');

      expect(ran!.status).toBe('FAILED');
      expect(ran!.errorCode).toBe('ORGANIC_PUBLISHING_DISABLED');
      expect(ran!.errorMessage).toContain('ORGANIC_PUBLISHING_DISABLED');
      expect(ran!.errorMessage).not.toContain(SECRET_TOKEN);

      const stored = await Job.findById(queued._id);
      expect(stored!.status).toBe('FAILED');
      expect(stored!.attempts).toBe(1); // ran once, although 3 attempts were allowed
      expect(stored!.nextRunAt).toBeUndefined(); // no backoff was scheduled

      // Nothing is waiting: another pass finds no job, and even after the backoff time it would not run
      expect(await processNextJob('media-rendering')).toBeNull();
      await Job.updateMany({}, { $set: { nextRunAt: new Date(Date.now() - 60_000) } });
      expect(await processNextJob('media-rendering')).toBeNull();
      expect((await Job.findById(queued._id))!.attempts).toBe(1);

      await nothingChanged();
    });

    it('is refused the same way for a Page that is not listed', async () => {
      open('SOME_OTHER_PAGE');
      await enqueue(String(planItem._id));
      const ran = await processNextJob('media-rendering');
      expect(ran!.status).toBe('FAILED');
      expect(ran!.errorCode).toBe('ORGANIC_PAGE_NOT_ALLOWED');
      expect(await processNextJob('media-rendering')).toBeNull();
      await nothingChanged();
    });

    it('other failures still retry with backoff (the new rule is only for gate refusals)', async () => {
      const queued = await enqueue(String(new Types.ObjectId())); // plan item does not exist
      await processNextJob('media-rendering');
      const stored = await Job.findById(queued._id); // the worker hands back the job as it was claimed, so read the stored one
      expect(stored!.status).toBe('PENDING');
      expect(stored!.nextRunAt).toBeInstanceOf(Date);
      expect(stored!.errorCode).toBeUndefined();
    });

    it('an allowed job still completes and posts once', async () => {
      open();
      await enqueue(String(planItem._id));
      const ran = await processNextJob('media-rendering');
      expect(ran!.status).toBe('COMPLETED');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await PublishedPost.countDocuments({})).toBe(1);
    });
  });
});
