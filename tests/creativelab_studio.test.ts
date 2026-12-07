import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { CreativeLabAsset, CreativeLabProject } from '../src/modules/creativelab/model.js';
import { CreativeLabReel, CreativeLabVoice } from '../src/modules/creativelab/studio/model.js';
import { buildAss, pageWords, parseCaption, planTiming, reelService, setRenderSizeOverride } from '../src/modules/creativelab/studio/reel.js';
import { buildVoicePrompt, setSpeechSynthesizerOverride, toPlayable, voiceErrorMessage, voiceService, wavFromPcm } from '../src/modules/creativelab/studio/voice.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { probeMedia, runFfmpeg } from '../src/utils/ffmpeg.js';
import * as cache from '../src/modules/videolab/cacheModel.js';

const sine = (seconds: number, rate = 24000) => {
  const pcm = Buffer.alloc(seconds * rate * 2);
  for (let i = 0; i < seconds * rate; i++) pcm.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 9000), i * 2);
  return pcm;
};

describe('Video Studio: pure helpers', () => {
  it('reads the gold keyword out of a caption', () => {
    expect(parseCaption('Khulla kamra, te *unit.*')).toEqual([
      { text: 'Khulla', key: false },
      { text: 'kamra,', key: false },
      { text: 'te', key: false },
      { text: 'unit.', key: true },
    ]);
  });

  it('puts a keyword on its own line and keeps pages to three lines', () => {
    const pages = pageWords(parseCaption('Eh *rasoi* vekho lamma counter te saaf suthriyan almariyan'));
    expect(pages.every((p) => p.length <= 3)).toBe(true);
    expect(pages.flat().some((line) => line.length === 1 && line[0].key)).toBe(true);
  });

  it('makes scene lengths follow the narration lines when they match one to one', () => {
    const { timed, total, followsVoice } = planTiming([{ durationSeconds: 4 }, { durationSeconds: 4 }], { durationSeconds: 8, lineChars: [30, 10] });
    expect(followsVoice).toBe(true);
    expect(timed[0].visible).toBeGreaterThan(timed[1].visible);
    expect(total).toBeGreaterThanOrEqual(8.35);
    expect(timed[0].len).toBeCloseTo(timed[0].visible + 0.6, 5);
    expect(timed[1].len).toBeCloseTo(timed[1].visible, 5);
  });

  it('keeps picked lengths when scenes and lines differ, but never cuts the voice short', () => {
    const { timed, total, followsVoice } = planTiming([{ durationSeconds: 3 }, { durationSeconds: 3 }], { durationSeconds: 12, lineChars: [10] });
    expect(followsVoice).toBe(false);
    expect(total).toBeGreaterThanOrEqual(12.35);
    expect(timed[0].visible).toBe(3);
  });

  it('never makes a scene shorter than the minimum', () => {
    expect(planTiming([{ durationSeconds: 0.5 }]).timed[0].visible).toBe(2);
  });

  it('writes an ASS track with the title, the gold keyword, room labels and the honesty line', () => {
    const scenes = [{ caption: 'Aao *andar* challiye', label: '', aiEnhanced: false }, { caption: 'Eh *rasoi* vekho', label: 'kitchen', aiEnhanced: true }, { caption: '', label: '' }];
    const { timed } = planTiming([{ durationSeconds: 4 }, { durationSeconds: 4 }, { durationSeconds: 4 }]);
    const ass = buildAss({ title: 'Green Heights', template: 'dark-gold', scenes, timed, captions: true, hasVoice: true, lead: 0.35 });
    expect(ass).toContain('Green Heights');
    expect(ass).toContain('Playfair Display');
    expect(ass).toContain('Kitchen');
    expect(ass).toContain('AI-ENHANCED IMAGE');
    expect(ass).toContain('Real property footage · AI voice · AI-enhanced images');
    expect(buildAss({ title: 'X', template: 'clean', scenes, timed, captions: false, hasVoice: false, lead: 0.35 })).not.toContain(',Cap,,');
  });

  it('strips ASS control characters typed in a caption', () => {
    const { timed } = planTiming([{ durationSeconds: 4 }]);
    const ass = buildAss({ title: 'A{\\fs500}B', template: 'clean', scenes: [{ caption: 'x{\\p1}y', label: '' }], timed, captions: true, hasVoice: false, lead: 0.35 });
    expect(ass).not.toContain(String.raw`{\fs500}`);
    expect(ass).not.toContain(String.raw`{\p1}y`);
    expect(ass).toContain('Afs500B'); // typed text stays as plain letters
  });

  it('builds the approved voice prompt and a playable WAV from raw PCM', () => {
    const p = buildVoicePrompt([{ text: 'ਇਹ ਹੈ ਬੈਠਕ।' }, { text: 'ਹੁਣ ਆਓ ਰਸੋਈ ਵਿੱਚ।' }], 'brisk');
    expect(p).toContain('young Punjabi Sikh man');
    expect(p).toContain('quicker');
    expect(p).toContain('ਇਹ ਹੈ ਬੈਠਕ।\n\nਹੁਣ ਆਓ ਰਸੋਈ ਵਿੱਚ।');
    const wav = wavFromPcm(Buffer.alloc(48000), 24000);
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(toPlayable({ audio: Buffer.alloc(100), mimeType: 'audio/L16;rate=24000' }).ext).toBe('wav');
  });

  it('turns speech-model failures into plain messages without the key', () => {
    expect(voiceErrorMessage(new Error('429 RESOURCE_EXHAUSTED quota'))).toMatch(/free requests are used up/);
    expect(voiceErrorMessage(new Error('403 PERMISSION_DENIED AIzaSyDUMMYKEY1234567890'))).not.toMatch(/AIza/);
  });
});

describe('Video Studio: voice and reel (API)', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let token: string;
  const admin = new Types.ObjectId();
  const keys: string[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const base = '/api/v1/admin/creative-lab';
  const synth = vi.fn(async () => ({ audio: sine(3), mimeType: 'audio/L16;rate=24000' }));
  const lines = [{ text: 'ਇਹ ਹੈ ਬੈਠਕ।', caption: 'Eh hai *baithak.*' }, { text: 'ਹੁਣ ਆਓ ਰਸੋਈ ਵਿੱਚ।', caption: 'Hun aao *rasoi* vich.' }];

  const project = () => CreativeLabProject.create({ createdBy: admin, name: 'Green Heights' });
  const photo = async (projectId: unknown, color: string, extra: Record<string, unknown> = {}) => {
    const buf = await sharp({ create: { width: 640, height: 480, channels: 3, background: color } }).jpeg().toBuffer();
    const stored = await defaultStorage.upload({ buffer: buf, filename: 'p.jpg', mimetype: 'image/jpeg' }, 'test-studio');
    keys.push(stored.key);
    return CreativeLabAsset.create({
      projectId, createdBy: admin, kind: 'image', key: stored.key, url: stored.url, filename: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: buf.length,
      sha256: stored.key, width: 640, height: 480, status: 'DONE', ...extra,
    });
  };
  const clip = async (projectId: unknown) => {
    const stored = await defaultStorage.upload({ buffer: Buffer.from('x'), filename: 'v.mp4', mimetype: 'video/mp4' }, 'test-studio');
    keys.push(stored.key);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=size=320x568:rate=30:duration=4', '-pix_fmt', 'yuv420p', await defaultStorage.getAbsolutePath(stored.key)]);
    return CreativeLabAsset.create({
      projectId, createdBy: admin, kind: 'video', key: stored.key, url: stored.url, filename: 'v.mp4', mimeType: 'video/mp4', sizeBytes: 1,
      sha256: stored.key, width: 320, height: 568, durationSeconds: 4, status: 'DONE',
    });
  };
  const makeVoice = async (projectId: unknown, approve = true) => {
    const res = await request(app).post(`${base}/projects/${projectId}/studio/voice`).set(auth()).send({ lines, pace: 'normal', confirmFreeRequest: true });
    expect(res.status).toBe(202);
    await voiceService.waitForIdle();
    const v = await CreativeLabVoice.findById(res.body.data._id);
    if (v?.key) keys.push(v.key);
    if (approve) await request(app).post(`${base}/studio/voices/${v!._id}/status`).set(auth()).send({ status: 'APPROVED' });
    return v!;
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await seedAdmin();
    token = (await request(app).post('/api/v1/auth/login').send({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).body.data.accessToken;
    setRenderSizeOverride({ width: 270, height: 480 });
  });
  afterAll(async () => {
    setSpeechSynthesizerOverride(null);
    setRenderSizeOverride(null);
    for (const k of keys) await defaultStorage.delete(k).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    synth.mockClear();
    setSpeechSynthesizerOverride(synth);
    await Promise.all([CreativeLabProject.deleteMany({}), CreativeLabAsset.deleteMany({}), CreativeLabVoice.deleteMany({}), CreativeLabReel.deleteMany({})]);
  });

  it('is for platform admins only', async () => {
    const res = await request(app).get(`${base}/studio/capabilities`);
    expect(res.status).toBe(401);
  });

  it('says plainly what is automated and what is manual', async () => {
    const res = await request(app).get(`${base}/studio/capabilities`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.data.voice).toMatchObject({ available: true, voice: 'Puck', freeTierOnly: true, usd: 0 });
    expect(res.body.data.presenter).toMatchObject({ available: false, mode: 'manual' });
    expect(res.body.data.reel.usd).toBe(0);
  });

  it('shows cost and remaining free requests before a voice is made', async () => {
    const p = await project();
    const res = await request(app).post(`${base}/projects/${p._id}/studio/voice/estimate`).set(auth()).send({ lines });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ requests: 1, usd: 0, freeTierOnly: true, voice: 'Puck' });
    expect(res.body.data.remainingToday).toBeGreaterThan(0);
    expect(synth).not.toHaveBeenCalled();
  });

  it('refuses to make a voice until the free request is confirmed, and refuses an empty script', async () => {
    const p = await project();
    const noConfirm = await request(app).post(`${base}/projects/${p._id}/studio/voice`).set(auth()).send({ lines });
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.body.error?.code || noConfirm.body.code).toBe('VOICE_NOT_CONFIRMED');
    const empty = await request(app).post(`${base}/projects/${p._id}/studio/voice`).set(auth()).send({ lines: [{ text: '   ' }], confirmFreeRequest: true });
    expect(empty.status).toBe(400);
    expect(synth).not.toHaveBeenCalled();
  });

  it('makes exactly one speech request, stores a playable take and waits for approval', async () => {
    const p = await project();
    const v = await makeVoice(p._id, false);
    expect(synth).toHaveBeenCalledTimes(1);
    expect(synth.mock.calls[0][0]).toMatchObject({ voiceName: 'Puck' });
    expect(v.status).toBe('READY');
    expect(v.requests).toBe(1);
    expect(v.durationSeconds).toBeGreaterThan(2.5);
    expect(v.url).toBeTruthy();
    const list = await request(app).get(`${base}/projects/${p._id}/studio`).set(auth());
    expect(list.body.data.voices).toHaveLength(1);
  });

  it('stops without a retry when the speech model fails, and says why', async () => {
    synth.mockRejectedValueOnce(new Error('429 RESOURCE_EXHAUSTED'));
    const p = await project();
    const res = await request(app).post(`${base}/projects/${p._id}/studio/voice`).set(auth()).send({ lines, confirmFreeRequest: true });
    expect(res.status).toBe(202);
    await voiceService.waitForIdle();
    expect(synth).toHaveBeenCalledTimes(1);
    const v = await CreativeLabVoice.findById(res.body.data._id);
    expect(v?.status).toBe('FAILED');
    expect(v?.error).toMatch(/used up/);
  });

  it('refuses when today’s free requests are used up', async () => {
    vi.spyOn(cache, 'getTodayGeminiUsage').mockResolvedValue({ date: 'x', totalCount: 20, limit: 20, byModel: {} });
    const p = await project();
    const res = await request(app).post(`${base}/projects/${p._id}/studio/voice`).set(auth()).send({ lines, confirmFreeRequest: true });
    expect(res.status).toBe(400);
    expect(synth).not.toHaveBeenCalled();
  });

  it('does not let a reel use a voice that was not approved, or a cleaned copy that was not approved', async () => {
    const p = await project();
    const a = await photo(p._id, '#aa8844');
    const v = await makeVoice(p._id, false);
    const noVoice = await request(app).post(`${base}/projects/${p._id}/studio/reels`).set(auth()).send({ title: 'T', voiceId: String(v._id), scenes: [{ assetId: String(a._id) }] });
    expect(noVoice.status).toBe(400);
    const noClean = await request(app).post(`${base}/projects/${p._id}/studio/reels`).set(auth()).send({ title: 'T', scenes: [{ assetId: String(a._id), source: 'cleaned' }] });
    expect(noClean.status).toBe(400);
    expect(await CreativeLabReel.countDocuments()).toBe(0);
  });

  it('rejects a file from another project', async () => {
    const p = await project();
    const other = await project();
    const a = await photo(other._id, '#445566');
    const res = await request(app).post(`${base}/projects/${p._id}/studio/reels`).set(auth()).send({ title: 'T', scenes: [{ assetId: String(a._id) }] });
    expect(res.status).toBe(400);
  });

  it('renders a real reel from photos, a video clip and the approved voice, and labels AI-enhanced images', async () => {
    const p = await project();
    const a1 = await photo(p._id, '#aa8844');
    const stored = await defaultStorage.upload({ buffer: await sharp({ create: { width: 640, height: 480, channels: 3, background: '#4477aa' } }).jpeg().toBuffer(), filename: 'c.jpg', mimetype: 'image/jpeg' }, 'test-studio');
    keys.push(stored.key);
    const a2 = await photo(p._id, '#335577', { cleaned: { status: 'APPROVED', key: stored.key, url: stored.url, method: 'ai' } });
    const a3 = await clip(p._id);
    const v = await makeVoice(p._id, true);

    const res = await request(app)
      .post(`${base}/projects/${p._id}/studio/reels`)
      .set(auth())
      .send({
        title: 'Green Heights',
        voiceId: String(v._id),
        scenes: [
          { assetId: String(a1._id), motion: 'push', caption: 'Eh hai *baithak.*' },
          { assetId: String(a2._id), source: 'cleaned', motion: 'drift', label: 'kitchen', caption: 'Hun aao *rasoi* vich.' },
          { assetId: String(a3._id), startSeconds: 0.5, motion: 'pull', caption: 'Aap *vekho* ji.' },
        ],
      });
    expect(res.status).toBe(202);
    await reelService.waitForIdle();
    const reel = await CreativeLabReel.findById(res.body.data._id);
    expect(reel?.error).toBeUndefined();
    expect(reel?.status).toBe('DONE');
    expect(reel?.progress).toBe(100);
    expect(reel?.scenes[1].aiEnhanced).toBe(true);
    expect(reel?.url).toBeTruthy();
    keys.push(reel!.key!);
    const probe = await probeMedia(await defaultStorage.ensureLocal(reel!.key!));
    expect(probe.hasVideo && probe.hasAudio).toBe(true);
    expect(probe.width).toBe(270);
    expect(probe.height).toBe(480);
    expect(probe.durationSeconds).toBeGreaterThan(3.5);
    expect(Math.abs(probe.durationSeconds - (reel!.durationSeconds || 0))).toBeLessThan(0.2);
    expect(reel!.notes.join(' ')).toMatch(/narration/);
    const list = await request(app).get(`${base}/projects/${p._id}/studio`).set(auth());
    expect(list.body.data.reels[0].status).toBe('DONE');
  }, 120000);

  it('renders a silent reel without a voice and refuses a second render while one is running', async () => {
    const p = await project();
    const a = await photo(p._id, '#999999');
    const body = { title: 'Silent', template: 'clean', scenes: [{ assetId: String(a._id), durationSeconds: 2 }] };
    const first = await request(app).post(`${base}/projects/${p._id}/studio/reels`).set(auth()).send(body);
    expect(first.status).toBe(202);
    const second = await request(app).post(`${base}/projects/${p._id}/studio/reels`).set(auth()).send(body);
    expect(second.status).toBe(400);
    await reelService.waitForIdle();
    const reel = await CreativeLabReel.findById(first.body.data._id);
    expect(reel?.status).toBe('DONE');
    keys.push(reel!.key!);
    expect((await probeMedia(await defaultStorage.ensureLocal(reel!.key!))).hasAudio).toBe(false);
  }, 120000);

  it('marks a render failed with a clear message when a picked file disappeared', async () => {
    const p = await project();
    const a = await photo(p._id, '#999999');
    const res = await request(app).post(`${base}/projects/${p._id}/studio/reels`).set(auth()).send({ title: 'Gone', scenes: [{ assetId: String(a._id) }] });
    await CreativeLabAsset.deleteOne({ _id: a._id });
    await reelService.waitForIdle();
    const reel = await CreativeLabReel.findById(res.body.data._id);
    expect(reel?.status).toBe('FAILED');
    expect(reel?.error).toMatch(/removed from the project/);
  }, 60000);

  it('marks reels left running by a restart as failed', async () => {
    const p = await project();
    const doc = await CreativeLabReel.create({ projectId: p._id, createdBy: admin, title: 'Old', scenes: [], status: 'RENDERING' });
    await CreativeLabReel.collection.updateOne({ _id: doc._id }, { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
    const res = await request(app).get(`${base}/projects/${p._id}/studio`).set(auth());
    expect(res.body.data.reels[0].status).toBe('FAILED');
  });
});
