import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import sharp from 'sharp';
import fsp from 'fs/promises';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { CreativeLabAiSpend, CreativeLabAsset, CreativeLabProject } from '../src/modules/creativelab/model.js';
import { creativeLabService } from '../src/modules/creativelab/service.js';
import { buildAiCleanPrompt, setPhotoEditorOverride, type PhotoEdit } from '../src/modules/creativelab/aiClean.js';
import { getAIProvider } from '../src/modules/ai/providers/index.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';

const W = 640;
const H = 480;
const SIGN = { left: 256, top: 144, width: 128, height: 96 };
/** Textured wall with a striped "sign" in the middle */
const original = () => {
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#999"/>`;
  for (let x = 0; x < W; x += 24) s += `<rect x="${x}" y="${(x / 24) % 5 * 20}" width="11" height="${H}" fill="rgb(${60 + (x % 180)},110,90)"/>`;
  for (let y = 0; y < H; y += 40) s += `<rect y="${y}" width="${W}" height="7" fill="#ddd"/>`;
  s += `<rect x="${SIGN.left}" y="${SIGN.top}" width="${SIGN.width}" height="${SIGN.height}" fill="#0a4fb0"/>`;
  for (let i = 0; i < 6; i++) s += `<rect x="${SIGN.left + 10 + i * 19}" y="${SIGN.top + 20}" width="9" height="56" fill="#fff"/>`;
  return sharp(Buffer.from(s + '</svg>')).jpeg({ quality: 95 }).toBuffer();
};
/** The AI's answer: same picture, a bit brighter, with the sign lettering destroyed */
const brightenAndScramble: PhotoEdit = async ({ image }) => {
  const garbled = await sharp({ create: { width: SIGN.width, height: SIGN.height, channels: 3, background: '#c02020' } }).png().toBuffer();
  const base = await sharp(image).composite([{ input: garbled, left: SIGN.left, top: SIGN.top }]).png().toBuffer();
  return sharp(base).linear(1, 18).png().toBuffer();
};
const signBox = { box: [(SIGN.top / H) * 1000, (SIGN.left / W) * 1000, ((SIGN.top + SIGN.height) / H) * 1000, ((SIGN.left + SIGN.width) / W) * 1000] };

describe('Creative Lab: AI photo cleaning', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let token: string;
  const admin = new Types.ObjectId();
  const keys: string[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const base = (id: unknown) => `/api/v1/admin/creative-lab/projects/${id}/clean-all`;
  const drained = () => creativeLabService.waitForCleanups();
  const editor = vi.fn<PhotoEdit>();

  const project = () => CreativeLabProject.create({ createdBy: admin, name: 'Green Heights' });
  const photo = async (projectId: unknown, extra: Record<string, unknown> = {}) => {
    const stored = await defaultStorage.upload({ buffer: await original(), filename: 'p.jpg', mimetype: 'image/jpeg' }, 'test-ai-clean');
    keys.push(stored.key);
    return CreativeLabAsset.create({
      projectId, createdBy: admin, kind: 'image', key: stored.key, url: stored.url, filename: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 1,
      sha256: stored.key, width: W, height: H, status: 'DONE',
      fixPlan: { orientation: 'ok', tiltDegrees: 0, keystone: 'none', exposure: 'ok', colourCast: 'none', noise: 'low', notes: '', clutter: [{ what: 'plastic bags', where: 'bottom left' }, { what: 'barrier arm', where: 'center' }] },
      ...extra,
    });
  };
  const read = async (id: unknown) => (await CreativeLabAsset.findById(id).lean())!;
  const run = async (id: unknown) => {
    await creativeLabService.startCleanup(String(id));
    await drained();
    const a = await read(id);
    if (a.cleaned?.key) keys.push(a.cleaned.key);
    return a;
  };
  const regionDiff = async (a: Buffer, b: Buffer, r: typeof SIGN) => {
    const px = (x: Buffer) => sharp(x).resize(W, H, { fit: 'fill' }).extract({ left: r.left + 12, top: r.top + 12, width: r.width - 24, height: r.height - 24 }).removeAlpha().raw().toBuffer();
    const [p, q] = await Promise.all([px(a), px(b)]);
    return p.reduce((s, v, i) => s + Math.abs(v - q[i]), 0) / p.length;
  };
  const output = async (a: any) => fsp.readFile(await defaultStorage.ensureLocal(a.cleaned.key));
  const signs = (list: unknown[]) =>
    vi.spyOn(getAIProvider(), 'generateJson').mockImplementation(async () => ({ signs: list }) as never);

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await seedAdmin();
    token = (await request(app).post('/api/v1/auth/login').send({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).body.data.accessToken;
  });
  afterAll(async () => {
    env.CREATIVE_LAB_AI_CLEAN = false;
    setPhotoEditorOverride(null);
    for (const k of keys) await defaultStorage.delete(k).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    env.CREATIVE_LAB_AI_CLEAN = true;
    env.CREATIVE_LAB_AI_BUDGET_USD = 5;
    editor.mockReset().mockImplementation(brightenAndScramble);
    setPhotoEditorOverride(editor);
    await Promise.all([CreativeLabProject.deleteMany({}), CreativeLabAsset.deleteMany({}), CreativeLabAiSpend.deleteMany({})]);
  });

  it('writes instructions that remove the listed clutter but never permanent features', () => {
    const text = buildAiCleanPrompt([{ what: 'plastic bags', where: 'bottom left' }, { what: 'barrier arm', where: 'center' }, { what: 'parking sign', where: 'right' }]);
    expect(text).toContain('plastic bags (bottom left)');
    expect(text).not.toContain('barrier arm (center)');
    expect(text).not.toContain('parking sign (right)');
    expect(text).toMatch(/KEEP EXACTLY/);
    expect(text).toMatch(/do not repaint, repair/i);
  });

  it('makes an AI version, keeps the original, records the cost and asks for approval', async () => {
    signs([]);
    const a = await photo((await project())._id);
    const before = await fsp.readFile(await defaultStorage.ensureLocal(a.key));
    const done = await run(a._id);
    expect(done.cleaned?.error).toBeUndefined();
    expect(done.cleaned).toMatchObject({ status: 'READY', method: 'ai', costUsd: 0.101, width: W, height: H });
    expect(done.cleaned?.fixes?.join(' ')).toContain('AI-ENHANCED');
    expect(editor).toHaveBeenCalledTimes(1);
    expect(editor.mock.calls[0][0].prompt).toContain('plastic bags');
    expect((await fsp.readFile(await defaultStorage.ensureLocal(a.key))).equals(before)).toBe(true);
    expect(await CreativeLabAiSpend.countDocuments()).toBe(1);
  });

  it('puts the original sign lettering back', async () => {
    signs([signBox]);
    const a = await photo((await project())._id);
    const done = await run(a._id);
    expect(await regionDiff(await original(), await output(done), SIGN)).toBeLessThan(30);
    expect(done.cleaned?.fixes?.join(' ')).toMatch(/1 sign/);
  });

  it('lines the sign up first when the AI shifted the picture a few pixels', async () => {
    signs([signBox]);
    const shift = async (image: Buffer) => sharp(image).extend({ left: 6, top: 3, extendWith: 'mirror' }).extract({ left: 0, top: 0, width: W, height: H }).png().toBuffer();
    editor.mockImplementation(async (input) => shift(await brightenAndScramble(input)));
    const done = await run((await photo((await project())._id))._id);
    expect(done.cleaned?.fixes?.join(' ')).toMatch(/1 sign/);
    expect(await regionDiff(await shift(await original()), await output(done), SIGN)).toBeLessThan(30);
  });

  it('does not paste a sign when its surroundings no longer match, and says so', async () => {
    signs([signBox]);
    // a redrawn scene: nothing around the sign lines up any more (the striped wall repeats, so a mirror image would still fit)
    let dots = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#777"/>`;
    for (let i = 0; i < 700; i++) dots += `<circle cx="${(i * 97) % W}" cy="${(i * 61) % H}" r="${4 + (i % 7)}" fill="rgb(${(i * 53) % 255},${(i * 29) % 255},90)"/>`;
    editor.mockImplementation(async () => sharp(Buffer.from(dots + '</svg>')).png().toBuffer());
    const done = await run((await photo((await project())._id))._id);
    expect(done.cleaned?.status).toBe('READY');
    expect(done.cleaned?.fixes?.join(' ')).toMatch(/check the sign lettering/i);
  });

  it('shows an AI failure instead of passing off a basic clean-up, and charges nothing', async () => {
    editor.mockRejectedValue(new Error('429 RESOURCE_EXHAUSTED limit: 0'));
    const done = await run((await photo((await project())._id))._id);
    expect(done.cleaned?.status).toBe('FAILED');
    expect(done.cleaned?.error).toMatch(/billing/i);
    expect(done.cleaned?.url).toBeUndefined();
    expect(await CreativeLabAiSpend.countDocuments()).toBe(0);
  });

  it('rejects a result with different framing (but the picture was still paid for)', async () => {
    signs([]);
    editor.mockImplementation(async () => sharp({ create: { width: 500, height: 500, channels: 3, background: '#888' } }).png().toBuffer());
    const done = await run((await photo((await project())._id))._id);
    expect(done.cleaned?.status).toBe('FAILED');
    expect(done.cleaned?.error).toMatch(/framing/i);
    expect(await CreativeLabAiSpend.countDocuments()).toBe(1);
  });

  it('stays within the spending limit and shows the estimate first', async () => {
    signs([]);
    env.CREATIVE_LAB_AI_BUDGET_USD = 0.15;
    const p = await project();
    await photo(p._id);
    await photo(p._id);
    const est = await request(app).get(`${base(p._id)}/estimate`).set(auth());
    expect(est.body.data).toMatchObject({ ai: true, files: 1, photos: 1, skippedForBudget: 1, estimatedUsd: 0.1, spentUsd: 0, capUsd: 0.15 });
    expect(editor).not.toHaveBeenCalled();
    const res = await request(app).post(base(p._id)).set(auth());
    expect(res.body.data).toMatchObject({ queued: 1, skippedForBudget: 1 });
    await drained();
    expect(editor).toHaveBeenCalledTimes(1);
    const left = (await CreativeLabAsset.find({ projectId: p._id }).lean()).find((a) => !a.cleaned)!;
    await expect(creativeLabService.startCleanup(String(left._id))).rejects.toThrow(/limit/i);
    for (const a of await CreativeLabAsset.find().lean()) if (a.cleaned?.key) keys.push(a.cleaned.key);
  });

  it('redoes unapproved basic photo results, leaving approved and AI ones alone', async () => {
    signs([]);
    const p = await project();
    const basic = await photo(p._id, { cleaned: { status: 'READY', url: 'old' } });
    const rejected = await photo(p._id, { cleaned: { status: 'REJECTED', url: 'old' } });
    await photo(p._id, { cleaned: { status: 'APPROVED', url: 'keep' } });
    await photo(p._id, { cleaned: { status: 'READY', url: 'ai', method: 'ai' } });
    const res = await request(app).post(base(p._id)).set(auth());
    expect(res.body.data).toMatchObject({ queued: 2, alreadyCleaned: 2 });
    await drained();
    for (const id of [basic._id, rejected._id]) {
      const a = await read(id);
      expect(a.cleaned?.method).toBe('ai');
      keys.push(a.cleaned!.key!);
    }
  });

  it('leaves everything as before while switched off', async () => {
    env.CREATIVE_LAB_AI_CLEAN = false;
    const p = await project();
    await photo(p._id, { cleaned: { status: 'READY', url: 'old' } });
    const est = await request(app).get(`${base(p._id)}/estimate`).set(auth());
    expect(est.body.data).toMatchObject({ ai: false, files: 0 });
    const done = await run((await photo(p._id))._id);
    expect(done.cleaned?.status).toBe('READY');
    expect(done.cleaned?.method).toBeUndefined();
    expect(editor).not.toHaveBeenCalled();
  }, 120_000);

  describe('a photo tidied by hand on the Gemini website', () => {
    const attach = (id: unknown, file: Buffer) =>
      request(app).post(`/api/v1/admin/creative-lab/assets/${id}/cleaned/upload`).set(auth()).attach('file', file, { filename: 'tidied.png', contentType: 'image/png' });
    const tidied = async (scale = 0.95) => sharp(await brightenAndScramble({ image: await original(), mimeType: 'image/jpeg', prompt: '' })).resize(Math.round(W * scale), Math.round(H * scale)).png().toBuffer();

    it('is attached for approval, labelled AI-ENHANCED, free, with signs restored', async () => {
      env.CREATIVE_LAB_AI_CLEAN = false;
      signs([signBox]);
      const a = await photo((await project())._id, { cleaned: { status: 'READY', url: 'basic' } });
      const res = await attach(a._id, await tidied());
      expect(res.status).toBe(201);
      const done = await read(a._id);
      keys.push(done.cleaned!.key!);
      expect(done.cleaned).toMatchObject({ status: 'READY', method: 'ai', costUsd: 0, width: 608, height: 456 });
      expect(done.cleaned?.fixes?.join(' ')).toMatch(/AI-ENHANCED.*by hand/);
      expect(await regionDiff(await original(), await output(done), SIGN)).toBeLessThan(35);
      expect(done.url).toBe(a.url);
      expect(editor).not.toHaveBeenCalled();
      expect(await CreativeLabAiSpend.countDocuments()).toBe(0);
    });

    it('is refused when it is another shape, not a picture, or would replace an approved one', async () => {
      signs([]);
      const p = await project();
      const a = await photo(p._id);
      const square = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#555' } }).png().toBuffer();
      expect((await attach(a._id, square)).body.error?.message ?? (await attach(a._id, square)).text).toMatch(/shape/i);
      expect((await attach(a._id, Buffer.from('not a picture'))).status).toBe(400);
      const approved = await photo(p._id, { cleaned: { status: 'APPROVED', url: 'keep' } });
      expect((await attach(approved._id, await tidied())).status).toBe(409);
      expect((await read(approved._id)).cleaned?.url).toBe('keep');
    });
  });

  it('never reaches the real paid API from tests', async () => {
    signs([]);
    setPhotoEditorOverride(null);
    const done = await run((await photo((await project())._id))._id);
    expect(done.cleaned?.status).toBe('FAILED');
    expect(done.cleaned?.error).toMatch(/not available in tests/i);
  });
});
