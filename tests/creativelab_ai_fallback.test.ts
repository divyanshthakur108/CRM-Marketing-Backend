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
import { getAIProvider, setAIProviderOverride } from '../src/modules/ai/providers/index.js';
import { aiOrchestrator } from '../src/modules/ai/providers/aiProviderOrchestrator.js';
import { AppError } from '../src/utils/AppError.js';
import { MockAIProvider } from './fakes/fakeAIProvider.js';

/** Upload checks, retry queue and the admin status. No external service is called. */
describe('Creative Lab: provider fallback, photo checks and retry queue', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let token: string;
  const admin = new Types.ObjectId();
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const project = () => CreativeLabProject.create({ createdBy: admin, name: 'Green Heights' });
  const bars = (seed: number) =>
    sharp(Buffer.from(`<svg width="1200" height="900"><rect width="1200" height="900" fill="#888"/>${Array.from({ length: 60 }, (_, i) => `<rect x="${(i * 117 * seed) % 1150}" y="${(i * 71) % 600}" width="14" height="300" fill="${i % 2 ? '#111' : '#eee'}"/>`).join('')}</svg>`))
      .jpeg()
      .toBuffer();
  const upload = async (projectId: unknown, file: Buffer, name: string) =>
    request(app).post(`/api/v1/admin/creative-lab/projects/${projectId}/assets`).set(auth()).attach('file', file, { filename: name, contentType: 'image/jpeg' });
  const settled = async (id: unknown) => {
    for (let i = 0; i < 100; i++) {
      const d = (await CreativeLabAsset.findById(id).lean())!;
      if (d.status === 'DONE' || d.status === 'FAILED') return d;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('analysis did not finish');
  };
  const failing = (code: string) => {
    const p = new MockAIProvider();
    p.generateJson = vi.fn().mockRejectedValue(new AppError(503, code, 'Every AI service is busy.')) as never;
    setAIProviderOverride(p);
  };
  const asset = (projectId: unknown, extra: Record<string, unknown> = {}) =>
    CreativeLabAsset.create({ projectId, createdBy: admin, kind: 'image', key: 'missing.jpg', url: '/storage/missing.jpg', filename: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 1, sha256: 'a', status: 'FAILED', ...extra });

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
    env.AI_FALLBACK_ENABLED = false;
    setAIProviderOverride(new MockAIProvider());
    await Promise.all([CreativeLabProject.deleteMany({}), CreativeLabAsset.deleteMany({})]);
  });

  it('checks a photo at upload and notes a look-alike in the same property only', async () => {
    const p = await project();
    const first = await upload(p._id, await bars(1), 'hall.jpg');
    expect(first.status).toBeLessThan(300);
    const again = await upload(p._id, await sharp(await bars(1)).resize(900).jpeg({ quality: 60 }).toBuffer(), 'hall-small.jpg');
    const other = await upload((await project())._id, await bars(1), 'hall-elsewhere.jpg');
    const load = async (r: typeof first) => settled(r.body.data._id || r.body.data.id);
    expect((await load(first)).localCheck?.issues).toEqual([]);
    expect((await load(again)).localCheck?.similarTo).toBe('hall.jpg');
    expect((await load(other)).localCheck?.similarTo).toBeUndefined();
  });

  it('queues a failed analysis for later only when fallbacks are on, at most three times', async () => {
    failing('AI_ALL_BUSY');
    const off = await upload((await project())._id, await bars(2), 'off.jpg');
    expect((await settled(off.body.data._id)).retryAt).toBeUndefined();

    env.AI_FALLBACK_ENABLED = true;
    const on = await upload((await project())._id, await bars(3), 'on.jpg');
    let d = await settled(on.body.data._id);
    expect(d.retryCount).toBe(1);
    expect(d.error).toMatch(/tried again automatically/);
    for (const count of [2, 3]) {
      expect(await creativeLabService.runDueRetries(new Date(Date.now() + 2 * 3600 * 1000))).toBe(1);
      d = await settled(on.body.data._id);
      expect(d.retryCount).toBe(count);
    }
    await creativeLabService.runDueRetries(new Date(Date.now() + 2 * 3600 * 1000));
    d = await settled(on.body.data._id);
    expect(d.retryAt).toBeUndefined();
    expect(d.status).toBe('FAILED');
  });

  it('retries only what is due, and not for an archived property', async () => {
    const open = await project();
    const closed = await CreativeLabProject.create({ createdBy: admin, name: 'Old', status: 'ARCHIVED' });
    await asset(open._id, { retryAt: new Date(Date.now() + 3600_000) });
    await asset(closed._id, { retryAt: new Date(Date.now() - 1000) });
    expect(await creativeLabService.runDueRetries()).toBe(0);
  });

  it('uses the fallbacks for a photo only when switched on', async () => {
    setAIProviderOverride(null);
    const run = vi.spyOn(aiOrchestrator.vision, 'run').mockResolvedValue({ data: { title: 'T' }, provider: 'groq', model: 'm' });
    const gemini = vi.spyOn((aiOrchestrator as any).geminiProvider, 'generateJson').mockResolvedValue({ title: 'G' });
    const images = [{ data: Buffer.from('x'), mimeType: 'image/jpeg' }];
    const used: string[] = [];
    const ask = (over: Record<string, unknown> = {}) => getAIProvider().generateJson('p', { images, fallback: true, onProvider: (u) => used.push(u.provider), ...over });

    expect(await ask()).toEqual({ title: 'G' });
    env.AI_FALLBACK_ENABLED = true;
    expect(await ask()).toEqual({ title: 'T' });
    expect(await ask({ fallback: false })).toEqual({ title: 'G' });
    expect(await ask({ images: [{ data: Buffer.from('x'), mimeType: 'video/mp4' }] })).toEqual({ title: 'G' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(gemini).toHaveBeenCalledTimes(3);
    expect(used).toEqual(['gemini', 'groq', 'gemini', 'gemini']);
    setAIProviderOverride(new MockAIProvider());
  });

  it('shows provider status to a signed-in admin, without keys', async () => {
    const res = await request(app).get('/api/v1/admin/creative-lab/ai-providers').set(auth());
    expect(res.status).toBe(200);
    expect(res.body.data.fallbackEnabled).toBe(false);
    expect(res.body.data.providers.map((p: { id: string }) => p.id)).toEqual(['gemini', 'groq', 'openrouter']);
    expect(res.body.data.providers[1].state).toBe('off');
    expect((await request(app).get('/api/v1/admin/creative-lab/ai-providers')).status).toBe(401);
  });
});
