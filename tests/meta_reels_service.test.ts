import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { Organization, User, Membership, MetaConnection } from '../src/models/index.js';
import { ReelPublication } from '../src/models/ReelPublication.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { reelPublishingService } from '../src/modules/meta/reels/reelPublishingService.js';
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';
import { assertSafeToStoreRealTokens } from '../src/modules/meta/tokenSafety.js';
import { signOAuthState, verifyOAuthState } from '../src/modules/meta/oauthState.js';

const FAKE_TOKEN = 'FAKE_TEST_PAGE_TOKEN_do_not_use';
const dir = path.resolve(process.cwd(), 'storage', 'zz-reel-test');
const KEY = 'zz-reel-test/clip.mp4';
const confirm = { confirmPublish: true as const };

describe('Facebook Reel publishing (simulated Facebook)', () => {
  let mongod: MongoMemoryServer;
  let orgId: string;
  let otherOrgId: string;
  const app = createApp();
  let ownerToken = '';
  let viewerToken = '';

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'clip.mp4'), Buffer.alloc(4096, 7));
    fs.writeFileSync(path.join(dir, 'other.mp4'), Buffer.alloc(4096, 9));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
  });
  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await mongoose.disconnect();
    await mongod.stop();
  });

  // API calls start the upload in the background: let it finish before the next test resets things
  const waitIdle = async () => {
    for (let i = 0; i < 100 && (await ReelPublication.countDocuments({ state: 'UPLOADING' })) > 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 30));
  };

  beforeEach(async () => {
    await waitIdle();
    process.env.META_REEL_PUBLISH_ENABLED = 'true';
    delete process.env.META_REEL_ALLOWED_PAGE_IDS;
    mockReelClient.reset();
    await Promise.all([User, Organization, Membership, MetaConnection, ReelPublication].map((m) => (m as any).deleteMany({})));
    const org = await Organization.create({ name: 'Reel Test Org', slug: 'reel-test' });
    const other = await Organization.create({ name: 'Other Org', slug: 'other-org' });
    orgId = String(org._id);
    otherOrgId = String(other._id);
    await MetaConnection.create({
      organizationId: org._id,
      facebookPage: { pageId: 'PAGE_TEST_1', pageName: 'Test Page', accessToken: encryptToken(FAKE_TOKEN), connected: true },
    });
    const hash = await bcrypt.hash('Password123!', 10);
    const owner = await User.create({ email: 'o@reel.test', passwordHash: hash, fullName: 'O', isEmailVerified: true });
    const viewer = await User.create({ email: 'v@reel.test', passwordHash: hash, fullName: 'V', isEmailVerified: true });
    await Membership.create([
      { organizationId: org._id, userId: owner._id, role: 'org_owner', isDefault: true },
      { organizationId: org._id, userId: viewer._id, role: 'viewer', isDefault: true },
    ]);
    ownerToken = (await request(app).post('/api/v1/auth/login').send({ email: 'o@reel.test', password: 'Password123!' })).body.data.accessToken;
    viewerToken = (await request(app).post('/api/v1/auth/login').send({ email: 'v@reel.test', password: 'Password123!' })).body.data.accessToken;
  });

  const run = async (extra: Partial<Parameters<typeof reelPublishingService.publishReel>[2]> = {}) => {
    const r = await reelPublishingService.publishReel(orgId, undefined, { sourceKey: KEY, caption: 'Test reel', ...confirm, ...extra });
    await r.done;
    return r.record;
  };

  describe('safety gates', () => {
    it('is off unless META_REEL_PUBLISH_ENABLED is on', async () => {
      process.env.META_REEL_PUBLISH_ENABLED = 'false';
      await expect(run()).rejects.toMatchObject({ code: 'REEL_PUBLISHING_DISABLED' });
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('needs explicit approval', async () => {
      await expect(reelPublishingService.publishReel(orgId, undefined, { sourceKey: KEY, caption: '', confirmPublish: false })).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    });
    it('refuses path tricks, non-MP4, missing files and other clients folders', async () => {
      for (const [key, code] of [
        ['../package.json', 'BAD_STORAGE_PATH'],
        ['zz-reel-test/../../package.json', 'BAD_STORAGE_PATH'],
        ['zz-reel-test\\clip.mp4', 'BAD_STORAGE_PATH'],
        ['zz-reel-test/notes.txt', 'REEL_NOT_MP4'],
        ['zz-reel-test/missing.mp4', 'REEL_FILE_NOT_FOUND'],
        [`org_${otherOrgId}/x.mp4`, 'FORBIDDEN'],
      ] as const) {
        await expect(run({ sourceKey: key }), key).rejects.toMatchObject({ code });
      }
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('needs a connected Page', async () => {
      await MetaConnection.deleteMany({});
      await expect(run()).rejects.toMatchObject({ code: 'META_PAGE_NOT_CONNECTED' });
    });
    it('honours the allowed-Page list', async () => {
      process.env.META_REEL_ALLOWED_PAGE_IDS = 'SOME_OTHER_PAGE';
      await expect(run()).rejects.toMatchObject({ code: 'REEL_PAGE_NOT_ALLOWED' });
      process.env.META_REEL_ALLOWED_PAGE_IDS = 'PAGE_TEST_1';
      expect((await run()).state).toBe('PROCESSING');
    });
    it('blocks real Facebook while ENCRYPTION_KEY is the public default', () => {
      const e = env as { META_ADAPTER: string };
      const old = e.META_ADAPTER;
      e.META_ADAPTER = 'meta';
      try {
        expect(() => assertSafeToStoreRealTokens()).toThrowError(/ENCRYPTION_KEY/);
      } finally {
        e.META_ADAPTER = old;
      }
    });
  });

  describe('publishing flow', () => {
    it('start -> upload from disk -> finish, then status moves to PUBLISHED', async () => {
      const rec = await run();
      expect(rec.state).toBe('PROCESSING');
      expect(rec.mode).toBe('mock');
      expect(rec.videoId).toMatch(/^mock_reel_/);
      expect(mockReelClient.calls).toMatchObject({ start: 1, upload: 1, finish: 1 });
      expect(mockReelClient.uploadedBytes).toEqual([4096]);
      expect(mockReelClient.lastFinish.state).toBe('PUBLISHED');

      const first = await reelPublishingService.refreshStatus(orgId, String(rec._id));
      expect(first.state).toBe('PROCESSING');
      const second = await reelPublishingService.refreshStatus(orgId, String(rec._id));
      expect(second.state).toBe('PUBLISHED');
      expect(second.postUrl).toContain(second.videoId!);
    });
    it('draft mode asks Facebook for a DRAFT, not a public post', async () => {
      mockReelClient.statusSequence = [{ videoStatus: 'ready', publishingPhase: 'completed', publishStatus: 'draft' }];
      const rec = await run({ asDraft: true });
      expect(mockReelClient.lastFinish.state).toBe('DRAFT');
      expect((await reelPublishingService.refreshStatus(orgId, String(rec._id))).state).toBe('DRAFT');
    });
    it('never stores or returns the token', async () => {
      const rec = await run();
      expect(JSON.stringify(rec.toObject())).not.toContain(FAKE_TOKEN);
    });
  });

  describe('duplicates', () => {
    it('blocks sending the same video to the same Page twice, even under another name', async () => {
      await run();
      await expect(run()).rejects.toMatchObject({ code: 'DUPLICATE_REEL' });
      fs.copyFileSync(path.join(dir, 'clip.mp4'), path.join(dir, 'copy.mp4'));
      await expect(run({ sourceKey: 'zz-reel-test/copy.mp4' })).rejects.toMatchObject({ code: 'DUPLICATE_REEL' });
      expect(mockReelClient.calls.start).toBe(1);
    });
    it('two requests at the same moment create only one Reel', async () => {
      const results = await Promise.allSettled([
        reelPublishingService.publishReel(orgId, undefined, { sourceKey: KEY, caption: 'a', ...confirm }),
        reelPublishingService.publishReel(orgId, undefined, { sourceKey: KEY, caption: 'b', ...confirm }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await ReelPublication.countDocuments({})).toBe(1);
    });
    it('allows a retry after a failure', async () => {
      mockReelClient.failAt = 'upload';
      expect((await run()).state).toBe('FAILED');
      mockReelClient.failAt = null;
      expect((await run()).state).toBe('PROCESSING');
    });
  });

  describe('errors', () => {
    it.each(['start', 'upload', 'finish'] as const)('records a failure at %s with Metas message and code', async (step) => {
      mockReelClient.failAt = step;
      mockReelClient.failMessage = 'Video duration unsupported';
      const rec = await run();
      expect(rec.state).toBe('FAILED');
      expect(rec.failedStep).toBe(step.toUpperCase());
      expect(rec.errorMessage).toBe('Video duration unsupported');
      expect(rec.errorCode).toBe(1363128);
      expect(rec.dedupeKey).toBeUndefined();
    });
    it('turns a Facebook processing error into FAILED', async () => {
      mockReelClient.statusSequence = [{ videoStatus: 'error', errorMessage: 'Processing failed' }];
      const rec = await run();
      const after = await reelPublishingService.refreshStatus(orgId, String(rec._id));
      expect(after.state).toBe('FAILED');
      expect(after.failedStep).toBe('PROCESSING');
    });
  });

  describe('API', () => {
    const post = (token: string, body: object) =>
      request(app).post('/api/v1/meta/reels').set('Authorization', `Bearer ${token}`).set('X-Organization-Id', orgId).send(body);

    it('viewer cannot publish; owner can; response has no token', async () => {
      expect((await post(viewerToken, { sourceKey: KEY, confirmPublish: true })).status).toBe(403);
      const ok = await post(ownerToken, { sourceKey: KEY, caption: 'Hello', confirmPublish: true });
      expect(ok.status).toBe(202);
      expect(JSON.stringify(ok.body)).not.toContain(FAKE_TOKEN);
      expect(ok.body.data.mode).toBe('mock');
    });
    it('rejects a request without confirmPublish: true', async () => {
      const res = await post(ownerToken, { sourceKey: KEY });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(mockReelClient.calls.start).toBe(0);
    });
    it('another client cannot read this clients reel', async () => {
      const ok = await post(ownerToken, { sourceKey: KEY, confirmPublish: true });
      const res = await request(app).get(`/api/v1/meta/reels/${ok.body.data.id}`).set('Authorization', `Bearer ${ownerToken}`).set('X-Organization-Id', otherOrgId);
      expect(res.status).toBeGreaterThanOrEqual(400);
    });
  });

  describe('OAuth state', () => {
    it('accepts its own fresh state, rejects tampering, wrong client and old states', () => {
      const s = signOAuthState(orgId);
      expect(verifyOAuthState(s, orgId)).toBe(true);
      expect(verifyOAuthState(s, otherOrgId)).toBe(false);
      expect(verifyOAuthState(s.slice(0, -2) + 'xx', orgId)).toBe(false);
      expect(verifyOAuthState('junk', orgId)).toBe(false);
      expect(verifyOAuthState(s, orgId, Date.now() + 11 * 60 * 1000)).toBe(false);
    });
  });
});
