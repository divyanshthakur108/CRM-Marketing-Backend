import { describe, it, expect } from 'vitest';
import path from 'path';
import fs from 'fs';
import fsp from 'fs/promises';
import { buildVariants, type LabInput, type EditRecipe } from '../src/modules/videolab/recipe.js';
import { createRendersSchema } from '../src/modules/videolab/routes.js';
import { assertMusicStartOffset, toTrackView } from '../src/modules/videolab/musicLibrary.js';
import { musicMixFilter, musicTrimArgs, renderRecipeWithFfmpeg } from '../src/modules/videolab/ffmpegRenderer.js';
import { probeMedia, runFfmpeg } from '../src/utils/ffmpeg.js';
import { Types } from 'mongoose';

const baseInput: LabInput = {
  clips: [
    { key: 'video-lab/assets/a.mp4', filename: 'a.mp4' },
    { key: 'video-lab/assets/b.mp4', filename: 'b.mp4' },
    { key: 'video-lab/assets/c.mp4', filename: 'c.mp4' },
  ],
  musicKey: 'video-lab/assets/m.mp3',
  facts: { orgName: 'Test Developers', projectName: 'Test Heights' },
  captions: { language: 'hinglish', lines: ['Line one'] },
};

describe('music volume and start point in the recipe', () => {
  it('without musicVolume every variant keeps its preset (0.22 / 0.16 / 0.30), exactly as before', () => {
    const variants = buildVariants(baseInput, 3);
    expect(variants.map((v) => v.music)).toEqual([
      { key: 'video-lab/assets/m.mp3', volume: 0.22 },
      { key: 'video-lab/assets/m.mp3', volume: 0.16 },
      { key: 'video-lab/assets/m.mp3', volume: 0.3 },
    ]);
    // no new fields appear in an old-style recipe
    for (const v of variants) expect(v.music).not.toHaveProperty('startOffset');
  });

  it('an old request and the same request with the new fields left out build identical recipes', () => {
    const withUndefined = buildVariants({ ...baseInput, musicVolume: undefined, musicStartOffset: undefined }, 3);
    expect(JSON.stringify(withUndefined)).toBe(JSON.stringify(buildVariants(baseInput, 3)));
  });

  it('a chosen volume replaces the presets in every variant, including 0 (silent)', () => {
    expect(buildVariants({ ...baseInput, musicVolume: 0.5 }, 3).map((v) => v.music?.volume)).toEqual([0.5, 0.5, 0.5]);
    expect(buildVariants({ ...baseInput, musicVolume: 0 }, 1)[0].music?.volume).toBe(0);
    expect(buildVariants({ ...baseInput, musicVolume: 0.5 }, 1)[0].variant.label).toContain('music 50%');
  });

  it('a start point is stored only when it is above zero', () => {
    expect(buildVariants({ ...baseInput, musicStartOffset: 12.5 }, 1)[0].music).toEqual({
      key: 'video-lab/assets/m.mp3',
      volume: 0.22,
      startOffset: 12.5,
    });
    expect(buildVariants({ ...baseInput, musicStartOffset: 0 }, 1)[0].music).not.toHaveProperty('startOffset');
  });

  it('no music key means no music, whatever the volume', () => {
    expect(buildVariants({ ...baseInput, musicKey: undefined, musicVolume: 0.5 }, 1)[0].music).toBeNull();
  });
});

describe('request validation', () => {
  const body = (extra: Record<string, unknown>) => ({
    clips: [{ key: 'video-lab/assets/a.mp4' }],
    musicKey: 'video-lab/assets/m.mp3',
    facts: { orgName: 'Org', projectName: 'Proj' },
    captions: { language: 'en' },
    ...extra,
  });

  it('accepts a volume from 0 to 1 and a start point of 0 or more', () => {
    for (const musicVolume of [0, 0.35, 1]) expect(createRendersSchema.safeParse(body({ musicVolume })).success).toBe(true);
    expect(createRendersSchema.safeParse(body({ musicStartOffset: 0 })).success).toBe(true);
    expect(createRendersSchema.safeParse(body({ musicStartOffset: 42.5 })).success).toBe(true);
  });

  it('rejects a volume outside 0-1 and a negative start point', () => {
    expect(createRendersSchema.safeParse(body({ musicVolume: 1.01 })).success).toBe(false);
    expect(createRendersSchema.safeParse(body({ musicVolume: -0.1 })).success).toBe(false);
    expect(createRendersSchema.safeParse(body({ musicStartOffset: -1 })).success).toBe(false);
    expect(createRendersSchema.safeParse(body({ musicVolume: 'loud' })).success).toBe(false);
  });

  it('old requests without the new fields still pass', () => {
    const parsed = createRendersSchema.parse(body({}));
    expect(parsed.musicVolume).toBeUndefined();
    expect(parsed.musicStartOffset).toBeUndefined();
  });

  it('refuses a volume or start point when no track is chosen', () => {
    const { musicKey: _omit, ...noMusic } = body({});
    void _omit;
    expect(createRendersSchema.safeParse({ ...noMusic, musicVolume: 0.5 }).success).toBe(false);
    expect(createRendersSchema.safeParse({ ...noMusic, musicStartOffset: 3 }).success).toBe(false);
    expect(createRendersSchema.safeParse(noMusic).success).toBe(true);
  });
});

describe('start point must be inside the track', () => {
  it('accepts a start point before the end', () => {
    expect(() => assertMusicStartOffset(0, 30)).not.toThrow();
    expect(() => assertMusicStartOffset(29.9, 30)).not.toThrow();
  });

  it('returns a clear 400 when the start point is at or past the end', () => {
    for (const offset of [30, 31, 500]) {
      try {
        assertMusicStartOffset(offset, 30);
        throw new Error('should have thrown');
      } catch (err) {
        expect(err).toMatchObject({ statusCode: 400, code: 'MUSIC_OFFSET_TOO_LONG' });
        expect((err as Error).message).toContain('must be less than the track length (30s)');
      }
    }
  });

  it('says so when the track length cannot be read', () => {
    expect(() => assertMusicStartOffset(5, undefined)).toThrowError(/Could not read the length/);
    expect(() => assertMusicStartOffset(5, 0)).toThrowError(/Could not read the length/);
    expect(() => assertMusicStartOffset(5, Number.NaN)).toThrowError(/Could not read the length/);
  });
});

describe('music library', () => {
  it('shows a track with its licence and no seeded placeholders', () => {
    const view = toTrackView({
      _id: new Types.ObjectId(),
      title: 'Warm Keys',
      mood: 'calm',
      durationSec: 92.4,
      key: 'video-lab/library/11111111-1111-1111-1111-111111111111.mp3',
      licence: { source: 'Example Stock', type: 'Royalty-free (purchased)' },
    });
    expect(view).toMatchObject({ title: 'Warm Keys', mood: 'calm', durationSec: 92.4, licence: { source: 'Example Stock', type: 'Royalty-free (purchased)' } });
    expect(view.url).toContain('11111111-1111-1111-1111-111111111111.mp3');
  });
});

describe('ffmpeg arguments for music', () => {
  it('keeps the existing mix: level, fades and ducking are unchanged', () => {
    expect(musicMixFilter(0.22, '28.50')).toBe(
      [
        '[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.22,afade=t=in:d=0.8,afade=t=out:st=28.50:d=1.5[m]',
        '[0:a]asplit=2[voice][sc]',
        '[m][sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[duck]',
        '[voice][duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]',
      ].join(';')
    );
  });

  it('uses the chosen volume in the mix', () => {
    expect(musicMixFilter(0.5, '10.00')).toContain('volume=0.5,');
  });

  it('cuts the track at the start point before anything loops it', () => {
    expect(musicTrimArgs('in.mp3', 12.5, 'out.wav')).toEqual(['-ss', '12.500', '-i', 'in.mp3', '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', 'out.wav']);
  });
});

// Real ffmpeg: uses the same local sample clip as the other render tests, and is skipped where it is not present
const SOURCE_CLIP_KEY = 'video-lab/assets/eeb3f88e-0035-4e27-8323-f684122ca1a7.mp4';
const hasSample = fs.existsSync(path.resolve(process.cwd(), 'storage', SOURCE_CLIP_KEY));

describe.skipIf(!hasSample)('rendering with a start point (real ffmpeg)', () => {
  const MUSIC_KEY = 'video-lab/assets/00000000-0000-4000-8000-0000000000aa.mp3';
  const musicPath = path.resolve(process.cwd(), 'storage', MUSIC_KEY);
  const outDir = path.resolve(process.cwd(), 'storage', 'scratch', 'music-offset-test');

  const recipe = (music: EditRecipe['music']): EditRecipe => ({
    version: 2,
    variant: { index: 0, label: 'music test' },
    output: { width: 1080, height: 1920, fps: 30, maxSecondsPerClip: 10 },
    editing: 'whole',
    cuts: [{ key: SOURCE_CLIP_KEY, filename: 'test.mp4', start: 0, end: 2.5 }],
    transitionSeconds: 0,
    captions: null,
    watermark: { text: 'Test' },
    endCard: { template: 'HERITAGE_LUXURY', seconds: 1.5, projectName: 'P', orgName: 'O' },
    music,
  });

  it('trims first, then loops, and the old no-offset path has no trim step', async () => {
    await fsp.mkdir(path.dirname(musicPath), { recursive: true });
    await fsp.mkdir(outDir, { recursive: true });
    // 6 s of tone: the offset has to be applied for the track to differ from the start
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', musicPath]);
    try {
      const withOffset = await renderRecipeWithFfmpeg(recipe({ key: MUSIC_KEY, volume: 0.3, startOffset: 4 }), {
        workDir: path.join(outDir, 'w1'),
        outputVideoPath: path.join(outDir, 'o1.mp4'),
        outputPosterPath: path.join(outDir, 'p1.jpg'),
      });
      const names = withOffset.steps.map((s) => s.name);
      const trimAt = names.findIndex((n) => n.startsWith('Start music at 4s'));
      const mixAt = names.findIndex((n) => n.startsWith('Add music at 30% volume, from 4s'));
      expect(trimAt).toBeGreaterThan(-1);
      expect(mixAt).toBeGreaterThan(trimAt);
      const trimCmd = withOffset.steps[trimAt].command!;
      expect(trimCmd).toContain('-ss 4.000');
      // the mix loops the TRIMMED file, not the original track
      expect(withOffset.steps[mixAt].command).toContain('music_start.wav');
      expect((await probeMedia(path.join(outDir, 'o1.mp4'))).hasAudio).toBe(true);

      const noOffset = await renderRecipeWithFfmpeg(recipe({ key: MUSIC_KEY, volume: 0.3 }), {
        workDir: path.join(outDir, 'w2'),
        outputVideoPath: path.join(outDir, 'o2.mp4'),
        outputPosterPath: path.join(outDir, 'p2.jpg'),
      });
      const names2 = noOffset.steps.map((s) => s.name);
      expect(names2.some((n) => n.startsWith('Start music'))).toBe(false);
      expect(names2).toContain('Add music at 30% volume, ducked under speech');
    } finally {
      await fsp.rm(musicPath, { force: true });
      await fsp.rm(outDir, { recursive: true, force: true });
    }
  }, 120000);
});
