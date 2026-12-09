import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

// ffmpeg/ffprobe are not needed for the paid-flow tests: the "conversion" writes a placeholder, the length is fixed
vi.mock('../src/utils/ffmpeg.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/ffmpeg.js')>();
  return {
    ...actual,
    runFfmpeg: vi.fn(async (args: string[]) => {
      await fs.writeFile(args[args.length - 1], Buffer.from('FAKE-MP3'));
      return { ms: 1 } as never;
    }),
    probeMedia: vi.fn(async () => ({ durationSeconds: 6.4, hasVideo: false, hasAudio: true })),
  };
});

import { env } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { generateAccessToken } from '../src/utils/token.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { sarvamCacheKey, sarvamSettings } from '../src/modules/ai/sarvamTts.js';
import { buildVariants, type LabInput } from '../src/modules/videolab/recipe.js';
import { createRendersSchema } from '../src/modules/videolab/routes.js';
import { LAB_ASSET_KEY, videoLabService } from '../src/modules/videolab/service.js';
import { VideoLabRender } from '../src/modules/videolab/model.js';
import {
  assertNarrationFits,
  cleanNarrationText,
  estimateNarration,
  estimateReelSeconds,
  narrationAssetKey,
  narrationMixFilter,
  normalizeNarration,
  prepareNarration,
  NARRATION_MAX_CHARS,
} from '../src/modules/videolab/narration.js';

const CACHE_DIR = path.resolve(process.cwd(), 'storage', 'cache', 'voiceover');

describe('narration settings and filters (no paid calls)', () => {
  it('tidies the script and defaults the clip sound to "duck"', () => {
    expect(cleanNarrationText('  Hello   world \r\n\r\n\r\n\r\nBye ')).toBe('Hello world\n\nBye');
    expect(normalizeNarration({ text: '  Namaste  ', language: 'hi' })).toEqual({ text: 'Namaste', language: 'hi', startOffset: 0, clipAudio: 'duck' });
    expect(normalizeNarration({ text: '   ', language: 'en' })).toBeNull();
    expect(normalizeNarration(undefined)).toBeNull();
    expect(normalizeNarration({ text: 'x', language: 'en', startOffset: -3 })?.startOffset).toBe(0);
  });

  it('keep: clip sound untouched, narration added at its start point', () => {
    const f = narrationMixFilter('keep', 2.5);
    expect(f).toContain('adelay=2500|2500');
    expect(f).not.toContain('sidechaincompress');
    expect(f).not.toContain('volume=0');
    expect(f).toContain('[0:a][n]amix=inputs=2:duration=first');
  });

  it('duck: the clip sound is lowered by the narration (sidechain)', () => {
    const f = narrationMixFilter('duck', 0);
    expect(f).not.toContain('adelay');
    expect(f).toContain('asplit=2[n][sc0]');
    expect(f).toContain('[sc0]apad[sc]'); // the clip sound must not stop when the narration ends
    expect(f).toContain('[0:a][sc]sidechaincompress=');
    expect(f).toContain('[low][n]amix=');
  });

  it('mute: the clip sound is removed', () => {
    const f = narrationMixFilter('mute', 1);
    expect(f).toContain('[0:a]volume=0[z]');
    expect(f).toContain('[z][n]amix=');
  });

  it('works out the reel length from the cuts, or says it is not known', () => {
    const cuts = [
      { key: 'a', start: 0 },
      { key: 'b', start: 0, end: 4 },
    ];
    expect(estimateReelSeconds(cuts, { a: 10, b: 30 }, 0.5, 25)).toBe(13.5);
    expect(estimateReelSeconds(cuts, { a: 40 }, 0, 25)).toBe(29); // a capped at 25, b 4
    expect(estimateReelSeconds([{ key: 'a', start: 0 }], {}, 0, 25)).toBeNull();
    expect(estimateReelSeconds([], {}, 0, 25)).toBeNull();
  });

  it('refuses a narration that runs past the reel, naming both lengths', () => {
    expect(() => assertNarrationFits(8, 0, 10)).not.toThrow();
    expect(() => assertNarrationFits(8, 0, null)).not.toThrow();
    try {
      assertNarrationFits(8, 4, 10);
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 400, code: 'NARRATION_TOO_LONG' });
      expect((err as Error).message).toContain('8s, starting at 4s');
      expect((err as Error).message).toContain('(10s)');
    }
  });

  it('gives the same shaped storage key for the same text, so repeats reuse one file', () => {
    const a = narrationAssetKey('Namaste', 'hi');
    expect(LAB_ASSET_KEY.test(a)).toBe(true);
    expect(narrationAssetKey('Namaste', 'hi')).toBe(a);
    expect(narrationAssetKey('Namaste', 'en')).not.toBe(a);
  });
});

describe('request validation and unchanged recipes', () => {
  const base = {
    clips: [{ key: 'video-lab/assets/a.mp4' }],
    facts: { orgName: 'O', projectName: 'P' },
    captions: { language: 'en' },
  };
  const ok = (narration: unknown) => createRendersSchema.safeParse({ ...base, narration }).success;

  it('accepts hi/en/pa/hinglish, the three clip-sound modes and a start point', () => {
    for (const language of ['hi', 'en', 'pa', 'hinglish']) expect(ok({ text: 'Hello', language })).toBe(true);
    for (const clipAudio of ['keep', 'duck', 'mute']) expect(ok({ text: 'Hello', language: 'en', clipAudio, startOffset: 2 })).toBe(true);
    expect(ok({ text: 'Hello', language: 'en', approved: true })).toBe(true);
  });

  it('rejects an unknown language or mode, a negative start point and a huge script', () => {
    expect(ok({ text: 'Hello', language: 'French' })).toBe(false);
    expect(ok({ text: 'Hello', language: 'en', clipAudio: 'loud' })).toBe(false);
    expect(ok({ text: 'Hello', language: 'en', startOffset: -1 })).toBe(false);
    expect(ok({ text: 'x'.repeat(NARRATION_MAX_CHARS * 2 + 1), language: 'en' })).toBe(false);
  });

  it('old requests without narration pass, and their recipes are identical to before', () => {
    expect(createRendersSchema.safeParse(base).success).toBe(true);
    const input: LabInput = { clips: [{ key: 'video-lab/assets/a.mp4' }], facts: { orgName: 'O', projectName: 'P' }, captions: { language: 'en', lines: ['One'] } };
    const withField = buildVariants({ ...input, narration: { text: 'Hello', language: 'en' } }, 2);
    expect(JSON.stringify(withField)).toBe(JSON.stringify(buildVariants(input, 2)));
    for (const r of buildVariants(input, 2)) expect(r).not.toHaveProperty('narration');
  });
});

describe('cost gate', () => {
  const fetchSpy = vi.fn();
  const saved = { key: env.SARVAM_API_KEY };
  let cacheFile = '';
  const text = `Welcome to Sky Line, sector 117 Mohali ${Date.now()}`;

  beforeEach(() => {
    fetchSpy.mockReset().mockResolvedValue({ ok: true, json: async () => ({ audios: [Buffer.from('RIFFWAVE').toString('base64')] }) });
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(defaultStorage, 'upload').mockResolvedValue({ url: 'x' } as never);
    vi.spyOn(defaultStorage, 'ensureLocal').mockResolvedValue('x');
    env.SARVAM_API_KEY = 'test-key';
    cacheFile = path.join(CACHE_DIR, `${sarvamCacheKey(text, 'en', sarvamSettings())}.mp3`);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    env.SARVAM_API_KEY = saved.key;
    await fs.rm(cacheFile, { force: true });
  });

  const req = () => normalizeNarration({ text, language: 'en' })!;

  it('shows an estimate for free and stops with 409 until approved, calling nothing', async () => {
    const est = await estimateNarration(text, 'en');
    expect(est).toMatchObject({ characters: text.length, cached: false });
    expect(est.estimatedInr).toBeGreaterThan(0);
    await expect(prepareNarration(req(), false)).rejects.toMatchObject({ statusCode: 409, code: 'VOICE_COST_APPROVAL_REQUIRED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('makes the voice once approved, then reuses it for free', async () => {
    const first = await prepareNarration(req(), true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ language: 'en', startOffset: 0, clipAudio: 'duck', seconds: 6.4, characters: text.length });
    expect(LAB_ASSET_KEY.test(first.key)).toBe(true);

    const again = await prepareNarration(req(), false); // no approval needed: it is cached
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(again.key).toBe(first.key);
    expect(await estimateNarration(text, 'en')).toMatchObject({ cached: true, estimatedInr: 0 });
  });

  it('without a Sarvam key it says so and never falls back to another voice', async () => {
    env.SARVAM_API_KEY = '';
    await expect(prepareNarration(req(), true)).rejects.toMatchObject({ statusCode: 503, code: 'SARVAM_NOT_CONFIGURED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a script over the character limit before anything is paid', async () => {
    const long = normalizeNarration({ text: 'a'.repeat(NARRATION_MAX_CHARS + 1), language: 'en' })!;
    await expect(prepareNarration(long, true)).rejects.toMatchObject({ statusCode: 400 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('render creation and endpoints', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const admin = () => `Bearer ${generateAccessToken({ userId: new mongoose.Types.ObjectId().toString(), email: 'a@x.in', isPlatformAdmin: true })}`;
  const client = () => `Bearer ${generateAccessToken({ userId: new mongoose.Types.ObjectId().toString(), email: 'c@x.in', isPlatformAdmin: false, organizationId: new mongoose.Types.ObjectId().toString(), role: 'OWNER' })}`;
  const fetchSpy = vi.fn();
  const saved = { key: env.SARVAM_API_KEY };

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
    env.SARVAM_API_KEY = 'test-key';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    env.SARVAM_API_KEY = saved.key;
  });

  const input = (narration: unknown): LabInput =>
    ({ clips: [{ key: 'video-lab/assets/11111111-1111-1111-1111-111111111111.mp4', durationSeconds: 10 }], facts: { orgName: 'O', projectName: 'P' }, captions: { language: 'en', lines: ['One'] }, narration }) as LabInput;

  it('an unapproved narration stops with 409 + estimate and queues NO render', async () => {
    const before = await VideoLabRender.countDocuments();
    const text = `A short line for the reel ${Date.now()}`;
    await expect(videoLabService.createRenders(input({ text, language: 'en' }), 1, new mongoose.Types.ObjectId().toString())).rejects.toMatchObject({
      statusCode: 409,
      code: 'VOICE_COST_APPROVAL_REQUIRED',
    });
    expect(await VideoLabRender.countDocuments()).toBe(before);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('POST /narration/estimate is free, platform-admin only, and shows the cost', async () => {
    const text = `Estimate me please ${Date.now()}`;
    const res = await request(app).post('/api/v1/admin/video-lab/narration/estimate').set('Authorization', admin()).send({ text, language: 'hi' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ characters: text.length, cached: false, maxCharacters: NARRATION_MAX_CHARS });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await request(app).post('/api/v1/admin/video-lab/narration/estimate').send({ text, language: 'hi' })).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/video-lab/narration/estimate').set('Authorization', client()).send({ text, language: 'hi' })).status).toBe(403);
  });

  it('POST /narration/preview asks for approval (409 + estimate) and calls nothing without it', async () => {
    const res = await request(app)
      .post('/api/v1/admin/video-lab/narration/preview')
      .set('Authorization', admin())
      .send({ text: `Preview line ${Date.now()}`, language: 'en' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VOICE_COST_APPROVAL_REQUIRED');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await request(app).post('/api/v1/admin/video-lab/narration/preview').set('Authorization', client()).send({ text: 'x', language: 'en' })).status).toBe(403);
  });
});
