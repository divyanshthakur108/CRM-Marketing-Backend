import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { CreativeLabAsset, CreativeLabProject } from '../src/modules/creativelab/model.js';
import { creativeLabService } from '../src/modules/creativelab/service.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';

describe('Creative Lab: clean all files', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let token: string;
  const admin = new Types.ObjectId();
  const cleaned: string[] = [];
  const url = (id: unknown) => `/api/v1/admin/creative-lab/projects/${id}/clean-all`;
  const post = (id: unknown) => request(app).post(url(id)).set({ Authorization: `Bearer ${token}` });
  // Clean-ups run one after another in the background; wait until the queue has drained
  const drained = () => (creativeLabService as any).waitForCleanups() as Promise<void>;

  const project = () => CreativeLabProject.create({ createdBy: admin, name: 'Green Heights' });
  const asset = (projectId: unknown, name: string, extra: Record<string, unknown> = {}) =>
    CreativeLabAsset.create({ projectId, createdBy: admin, kind: 'image', key: `test-clean-all/${name}`, url: `/storage/test-clean-all/${name}`, filename: name, mimeType: 'image/jpeg', sizeBytes: 1, sha256: name, status: 'DONE', ...extra });
  const statusOf = async (id: unknown) => (await CreativeLabAsset.findById(id).lean())?.cleaned?.status;
  /** Stands in for the ffmpeg work: records the order and marks the file ready */
  const fakeCleaning = () =>
    vi.spyOn(creativeLabService as any, 'cleanOne').mockImplementation(async (...args: unknown[]) => {
      cleaned.push(String(args[0]));
      await CreativeLabAsset.updateOne({ _id: args[0] }, { $set: { 'cleaned.status': 'READY' } });
    });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await seedAdmin();
    token = (await request(app).post('/api/v1/auth/login').send({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).body.data.accessToken;
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    cleaned.length = 0;
    await Promise.all([CreativeLabProject.deleteMany({}), CreativeLabAsset.deleteMany({})]);
  });

  it('queues every file that has no cleaned version, one after another, and leaves the rest alone', async () => {
    fakeCleaning();
    const p = await project();
    const fresh = await asset(p._id, 'new.jpg');
    const failed = await asset(p._id, 'failed.jpg', { cleaned: { status: 'FAILED', error: 'x' }, fixPlan: { orientation: 'ok' } });
    const ready = await asset(p._id, 'ready.jpg', { cleaned: { status: 'READY', url: 'u' } });
    const approved = await asset(p._id, 'approved.jpg', { cleaned: { status: 'APPROVED', url: 'u' } });
    const rejected = await asset(p._id, 'rejected.jpg', { cleaned: { status: 'REJECTED', url: 'u' } });
    const busy = await asset(p._id, 'busy.jpg', { cleaned: { status: 'WORKING', updatedAt: new Date() } });
    await asset(p._id, 'unread.jpg', { status: 'FAILED' });
    const other = await asset((await project())._id, 'other.jpg');

    const res = await post(p._id);
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({ queued: 2, aiChecks: 1, alreadyCleaned: 3, inProgress: 1, notAnalyzed: 1 });
    await drained();
    expect(cleaned).toEqual([String(fresh._id), String(failed._id)]);
    expect(await statusOf(ready._id)).toBe('READY');
    expect(await statusOf(approved._id)).toBe('APPROVED');
    expect(await statusOf(rejected._id)).toBe('REJECTED');
    expect(await statusOf(busy._id)).toBe('WORKING');
    expect(await statusOf(other._id)).toBeUndefined();
  });

  it('keeps a manually chosen orientation when a failed file is retried', async () => {
    fakeCleaning();
    const p = await project();
    const a = await asset(p._id, 'flip.jpg', { cleaned: { status: 'FAILED', orientationOverride: 'upside_down' } });
    await post(p._id);
    await drained();
    expect((await CreativeLabAsset.findById(a._id).lean())?.cleaned?.orientationOverride).toBe('upside_down');
  });

  it('does nothing the second time and needs a signed-in admin', async () => {
    fakeCleaning();
    const p = await project();
    await asset(p._id, 'once.jpg');
    await post(p._id);
    await drained();
    expect((await post(p._id)).body.data.queued).toBe(0);
    expect(cleaned).toHaveLength(1);
    expect((await request(app).post(url(p._id))).status).toBe(401);
    expect((await post(new Types.ObjectId())).status).toBe(404);
  });

  it('does not call a long wait in the queue "interrupted"', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    vi.spyOn(creativeLabService as any, 'cleanOne').mockImplementation(() => held);
    const p = await project();
    const a = await asset(p._id, 'first.jpg');
    const b = await asset(p._id, 'waiting.jpg');
    await post(p._id);
    // both were queued long ago, as happens behind several slow videos
    await CreativeLabAsset.collection.updateMany({ projectId: p._id }, { $set: { 'cleaned.updatedAt': new Date(Date.now() - 60 * 60 * 1000) } });
    await (creativeLabService as any).touchPendingCleanups();
    await creativeLabService.getProject(String(p._id));
    expect(await statusOf(a._id)).toBe('QUEUED');
    expect(await statusOf(b._id)).toBe('QUEUED');
    release();
    await drained();
  });

  it('produces a real cleaned picture next to the original, ready for approval', async () => {
    const p = await project();
    const picture = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#8a9aa8' } })
      .composite([{ input: Buffer.from('<svg width="640" height="480"><rect x="200" y="80" width="40" height="330" fill="#222"/><rect x="400" y="80" width="40" height="330" fill="#eee"/></svg>') }])
      .jpeg().toBuffer();
    const stored = await defaultStorage.upload({ buffer: picture, filename: 'front.jpg', mimetype: 'image/jpeg' }, 'test-clean-all');
    const a = await asset(p._id, 'front.jpg', { key: stored.key, url: stored.url, width: 640, height: 480, knowledge: { kind: 'image' } });
    expect((await post(p._id)).body.data.queued).toBe(1);
    await drained();
    const done = (await CreativeLabAsset.findById(a._id).lean())!;
    expect(done.cleaned?.error).toBeUndefined();
    expect(done.cleaned?.status).toBe('READY');
    expect(done.cleaned?.url).toBeTruthy();
    expect(done.url).toBe(stored.url);
    await defaultStorage.delete(stored.key);
    await defaultStorage.delete(done.cleaned!.key!);
  }, 180_000);
});
