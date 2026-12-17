import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaConnection } from '../src/models/index.js';
import { ReelPublication } from '../src/models/ReelPublication.js';
import { CreativeLabProject, CreativeLabResult } from '../src/modules/creativelab/model.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { reelPublishingService } from '../src/modules/meta/reels/reelPublishingService.js';
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';

const FAKE_TOKEN = 'FAKE_TEST_PAGE_TOKEN_retry';
const confirm = { confirmPublish: true as const };

describe('Reel retries after unclear Facebook answers never duplicate', () => {
  let mongod: MongoMemoryServer;
  let orgId = '';
  let otherOrgId = '';
  let mediaId = '';
  let otherMediaId = '';
  let ownerToken = '';
  const app = createApp();
  const dirs: string[] = [];

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
    await mongoose.disconnect();
    await mongod.stop();
  });

  const makeFile = (org: string, name: string, byte: number) => {
    const folder = path.resolve(process.cwd(), 'storage', `org_${org}`, 'creative-lab', 'results');
    fs.mkdirSync(folder, { recursive: true });
    dirs.push(path.resolve(process.cwd(), 'storage', `org_${org}`));
    fs.writeFileSync(path.join(folder, name), Buffer.alloc(4096, byte));
    return `org_${org}/creative-lab/results/${name}`;
  };

  beforeEach(async () => {
    for (let i = 0; i < 100 && (await ReelPublication.countDocuments({ state: 'UPLOADING' })) > 0; i++) await new Promise((r) => setTimeout(r, 20));
    process.env.META_REEL_PUBLISH_ENABLED = 'true';
    delete process.env.META_REEL_ALLOWED_PAGE_IDS;
    mockReelClient.reset();
    mockReelClient.statusSequence = [{ videoStatus: 'processing', processingPhase: 'in_progress' }];
    await Promise.all([User, Organization, Membership, MetaConnection, ReelPublication, CreativeLabProject, CreativeLabResult].map((m) => (m as any).deleteMany({})));
    const org = await Organization.create({ name: 'Retry Org', slug: 'retry-org' });
    const other = await Organization.create({ name: 'Other Org', slug: 'retry-other' });
    orgId = String(org._id);
    otherOrgId = String(other._id);
    await MetaConnection.create({ organizationId: org._id, facebookPage: { pageId: 'PAGE_T', pageName: 'Test Page', accessToken: encryptToken(FAKE_TOKEN), connected: true } });
    const mk = async (o: Types.ObjectId, key: string, title: string) => {
      const proj = await CreativeLabProject.create({ name: `P ${title}`, organizationId: o, createdBy: new Types.ObjectId() });
      const r = await CreativeLabResult.create({ projectId: proj._id, title, key, url: `/storage/${key}`, filename: 'a.mp4', sizeBytes: 4096, sha256: `${title}-hash` });
      return String(r._id);
    };
    mediaId = await mk(org._id as Types.ObjectId, makeFile(orgId, 'mine.mp4', 3), 'Mine');
    otherMediaId = await mk(other._id as Types.ObjectId, makeFile(otherOrgId, 'theirs.mp4', 5), 'Theirs');
    const hash = await bcrypt.hash('Password123!', 10);
    const owner = await User.create({ email: 'o@retry.test', passwordHash: hash, fullName: 'O', isEmailVerified: true });
    await Membership.create({ organizationId: org._id, userId: owner._id, role: 'org_owner', isDefault: true });
    ownerToken = (await request(app).post('/api/v1/auth/login').send({ email: 'o@retry.test', password: 'Password123!' })).body.data.accessToken;
  });

  const send = async (extra: object = {}) => {
    const r = await reelPublishingService.publishReel(orgId, undefined, { mediaId, caption: 'c', ...confirm, ...extra });
    await r.done;
    return r.record;
  };

  it('publishes by secure media id (no path from the client)', async () => {
    const rec = await send();
    expect(rec.state).toBe('PROCESSING');
    expect(rec.sourceKey).toContain(`org_${orgId}/`);
    expect(String(rec.mediaId)).toBe(mediaId);
  });
  it("another client's media id looks like it does not exist", async () => {
    await expect(send({ mediaId: otherMediaId })).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND' });
    await expect(send({ mediaId: 'zzz' })).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND' });
    expect(mockReelClient.calls.start).toBe(0);
  });
  it('candidates list only this clients videos, with no file paths', async () => {
    const res = await request(app).get('/api/v1/meta/reels/candidates').set('Authorization', `Bearer ${ownerToken}`).set('X-Organization-Id', orgId);
    expect(res.status).toBe(200);
    expect(res.body.data.map((c: any) => c.title)).toEqual(['Mine']);
  });

  it('a timeout while finishing is UNCERTAIN, keeps the duplicate lock, and cannot be resent as new', async () => {
    mockReelClient.failAt = 'finish';
    mockReelClient.failKind = 'network';
    const rec = await send();
    expect(rec.state).toBe('UNCERTAIN');
    expect(rec.dedupeKey).toBeTruthy();
    mockReelClient.failAt = null;
    await expect(send()).rejects.toMatchObject({ code: 'DUPLICATE_REEL' });
    expect(mockReelClient.calls.start).toBe(1);
  });
  it('retry first asks Facebook; if it already has the video it adopts it and sends nothing', async () => {
    mockReelClient.failAt = 'finish';
    mockReelClient.failKind = 'network';
    const rec = await send();
    mockReelClient.failAt = null;
    mockReelClient.statusSequence = [{ videoStatus: 'processing', publishingPhase: 'in_progress' }];
    const { record, done } = await reelPublishingService.retry(orgId, String(rec._id));
    await done;
    expect(record.state).toBe('PROCESSING');
    expect(mockReelClient.calls).toMatchObject({ start: 1, upload: 1, finish: 1 });
  });
  it('retry with an unfinished upload continues the SAME video id (no new session)', async () => {
    mockReelClient.failAt = 'finish';
    mockReelClient.failKind = 'network';
    const rec = await send();
    const vid = rec.videoId;
    mockReelClient.failAt = null;
    mockReelClient.statusSequence = [{ videoStatus: 'upload_complete' }];
    const { record, done } = await reelPublishingService.retry(orgId, String(rec._id));
    await done;
    expect(record.videoId).toBe(vid);
    expect(record.state).toBe('PROCESSING');
    expect(mockReelClient.calls.start).toBe(1);
    expect(mockReelClient.calls.upload).toBe(1); // upload was already complete: only finish is repeated
    expect(mockReelClient.calls.finish).toBe(2);
  });
  it('if Facebook cannot be asked, retry stops and resends nothing', async () => {
    mockReelClient.failAt = 'finish';
    mockReelClient.failKind = 'network';
    const rec = await send();
    mockReelClient.failAt = null;
    const orig = mockReelClient.status.bind(mockReelClient);
    mockReelClient.status = async () => { throw new Error('socket hang up'); };
    await expect(reelPublishingService.retry(orgId, String(rec._id))).rejects.toMatchObject({ code: 'META_STATUS_FAILED' });
    mockReelClient.status = orig;
    expect(mockReelClient.calls.finish).toBe(1);
    expect((await ReelPublication.findById(rec._id))!.state).toBe('UNCERTAIN');
  });
  it('a clear Facebook refusal can be retried from scratch, once', async () => {
    mockReelClient.failAt = 'finish';
    const rec = await send();
    expect(rec.state).toBe('FAILED');
    mockReelClient.failAt = null;
    const a = reelPublishingService.retry(orgId, String(rec._id));
    const b = reelPublishingService.retry(orgId, String(rec._id));
    const settled = await Promise.allSettled([a, b]);
    await Promise.all(settled.map((s) => (s.status === 'fulfilled' ? s.value.done : undefined)));
    expect((await ReelPublication.findById(rec._id))!.state).toBe('PROCESSING');
    expect(mockReelClient.calls.finish).toBe(2); // 1 failed + 1 retry, never 3
  });
  it('a finished or processing reel is not retryable', async () => {
    const rec = await send();
    await expect(reelPublishingService.retry(orgId, String(rec._id))).rejects.toMatchObject({ code: 'REEL_NOT_RETRYABLE' });
  });
  it('another client cannot retry this reel', async () => {
    mockReelClient.failAt = 'finish';
    const rec = await send();
    await expect(reelPublishingService.retry(otherOrgId, String(rec._id))).rejects.toMatchObject({ code: 'REEL_NOT_FOUND' });
  });

  it('expired or revoked access (code 190) marks the connection for reconnect and blocks publishing', async () => {
    mockReelClient.failAt = 'start';
    mockReelClient.failCode = 190;
    mockReelClient.failMessage = 'Error validating access token';
    await send();
    expect((await MetaConnection.findOne({}))!.reconnectRequired).toBe(true);
    await expect(send({ caption: 'again' })).rejects.toMatchObject({ code: 'META_RECONNECT_REQUIRED' });
    const st = await request(app).get('/api/v1/meta/status').set('Authorization', `Bearer ${ownerToken}`).set('X-Organization-Id', orgId);
    expect(st.body.data.reconnectRequired).toBe(true);
    expect(JSON.stringify(st.body)).not.toContain(FAKE_TOKEN);
  });
  it('an expired token date also asks for reconnect', async () => {
    await MetaConnection.updateMany({}, { $set: { tokenExpiresAt: new Date(Date.now() - 1000) } });
    await expect(send()).rejects.toMatchObject({ code: 'META_RECONNECT_REQUIRED' });
  });
});
