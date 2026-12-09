import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { spawnSync } from 'child_process';
import { probeMedia, resolveFfmpegBinary, runFfmpeg } from '../src/utils/ffmpeg.js';
import { buildVariants, type LabInput } from '../src/modules/videolab/recipe.js';
import { createRendersSchema } from '../src/modules/videolab/routes.js';
import { videoLabService } from '../src/modules/videolab/service.js';
import { estimateReelSeconds } from '../src/modules/videolab/narration.js';
import {
  clampPhotoSeconds,
  isPhotoKey,
  motionWindow,
  photoFrames,
  photoShotFilter,
  resolveMotion,
  smallPhotoWarning,
  MAX_SHOTS,
  PHOTO_SUPERSAMPLE,
} from '../src/modules/videolab/photoShots.js';

const P1 = 'video-lab/assets/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1.jpg';
const P2 = 'video-lab/assets/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2.png';
const V1 = 'video-lab/assets/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1.mp4';
const V2 = 'video-lab/assets/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2.mp4';

describe('photo shot pure functions', () => {
  it('recognises photo files and clamps the length to 2.5-4 s (default 3)', () => {
    expect(isPhotoKey(P1)).toBe(true);
    expect(isPhotoKey('x.WEBP')).toBe(true);
    expect(isPhotoKey(V1)).toBe(false);
    expect(isPhotoKey('x.svg')).toBe(false);
    expect(clampPhotoSeconds(undefined)).toBe(3);
    expect(clampPhotoSeconds(1)).toBe(2.5);
    expect(clampPhotoSeconds(9)).toBe(4);
    expect(clampPhotoSeconds(3.25)).toBe(3.25);
    expect(clampPhotoSeconds(NaN)).toBe(3);
  });

  it('gives whole frames at 30 fps for the chosen length', () => {
    expect(photoFrames(3, 30)).toBe(90);
    expect(photoFrames(2.5, 30)).toBe(75);
    expect(photoFrames(4, 30)).toBe(120);
  });

  it('Auto varies the motion photo by photo, deterministically', () => {
    const seq = [0, 1, 2, 3, 4].map((i) => resolveMotion('auto', i));
    expect(seq).toEqual(['zoom-in', 'pan-left', 'zoom-out', 'pan-left', 'zoom-in']);
    expect(resolveMotion('auto', 0)).toBe(resolveMotion('auto', 0));
    expect(resolveMotion('none', 3)).toBe('none');
    expect(resolveMotion('zoom-out', 0)).toBe('zoom-out');
    expect(resolveMotion('pan', 0)).toBe('pan-right');
    expect(resolveMotion('pan', 1)).toBe('pan-left');
  });

  it('each motion style has its own window (no commas: nothing to escape)', () => {
    const f = 90;
    expect(motionWindow('zoom-in', f).zoom).toBe('1+0.1*on/89');
    expect(motionWindow('zoom-out', f).zoom).toBe('1.1-0.1*on/89');
    expect(motionWindow('pan-right', f).x0).toBe('(W-W/1.12)*on/89');
    expect(motionWindow('pan-left', f).x0).toBe('(W-W/1.12)*(1-on/89)');
    expect(motionWindow('none', f).zoom).toBe('1');
    for (const m of ['zoom-in', 'zoom-out', 'pan-right', 'pan-left', 'none'] as const) {
      const w = motionWindow(m, f);
      expect(`${w.x0}${w.y0}${w.x1}${w.y1}`).not.toContain(',');
    }
  });

  it('builds the shot filter from the shared blur-fill filter, at the output size and 30 fps', () => {
    const f = photoShotFilter({ w: 1080, h: 1920, fps: 30, seconds: 3, motion: 'zoom-in', background: null });
    expect(f).toContain(`scale=${1080 * PHOTO_SUPERSAMPLE}:${1920 * PHOTO_SUPERSAMPLE}:force_original_aspect_ratio=increase`);
    expect(f).toContain('boxblur'); // blur-fill, the same filter clips use
    expect(f).toContain('overlay=(W-w)/2:(H-h)/2');
    expect(f).toContain('loop=loop=89:size=1,settb=1/30,setpts=N'); // 90 frames = 3 s at 30 fps, on a 1/30 s clock
    expect(f).toContain('eval=frame:interpolation=cubic'); // sub-pixel, so the motion is smooth
    expect(f).toContain('scale=1080:1920:flags=lanczos,fps=30');
    expect(photoShotFilter({ w: 1080, h: 1920, fps: 30, seconds: 4, motion: 'none', background: null })).toContain('loop=loop=119');
  });

  it('warns for a small photo only', () => {
    expect(smallPhotoWarning(800, 800)).toMatch(/800×800/);
    expect(smallPhotoWarning(1080, 1920)).toBeNull();
    expect(smallPhotoWarning(1920, 1080)).toBeNull();
    expect(smallPhotoWarning(undefined, undefined)).toBeNull();
  });
});

const input = (clips: LabInput['clips'], extra: Partial<LabInput> = {}): LabInput => ({
  clips,
  facts: { orgName: 'Org', projectName: 'Proj' },
  captions: { language: 'en', source: 'typed', lines: ['Hello'] },
  ...extra,
});

describe('photos in the recipe', () => {
  const mixed = input([
    { key: P1, filename: 'a.jpg', kind: 'photo', photoSeconds: 3, photoMotion: 'zoom-in' },
    { key: V1, filename: 'b.mp4', durationSeconds: 8 },
    { key: P2, filename: 'c.png', kind: 'photo' },
    { key: V2, filename: 'd.mp4', durationSeconds: 6 },
  ]);

  it('keeps the person\'s order in every variant (variants never reorder photo reels)', () => {
    for (const r of buildVariants(mixed, 3)) {
      expect(r.cuts.map((c) => c.key)).toEqual([P1, V1, P2, V2]);
    }
  });

  it('a photo cut is a whole shot of its own length and motion; videos are unchanged', () => {
    const [r] = buildVariants(mixed, 1);
    expect(r.cuts[0]).toMatchObject({ key: P1, start: 0, end: 3, kind: 'photo', motion: 'zoom-in' });
    expect(r.cuts[2]).toMatchObject({ key: P2, start: 0, end: 3, kind: 'photo', motion: 'auto' });
    expect(r.cuts[1].kind).toBeUndefined();
    expect(r.cuts[1].end).toBeUndefined();
    expect(r.editing).toBe('whole');
  });

  it('works without speech and without a smart-cut plan, even when smart cut was asked for', () => {
    const [r] = buildVariants({ ...mixed, editing: 'smart' }, 1);
    expect(r.editing).toBe('whole');
    expect(r.cuts).toHaveLength(4);
    expect(r.overlays).toBeUndefined();
  });

  it('the reel length counts photo seconds, so narration limits stay honest', () => {
    const [r] = buildVariants(input([{ key: P1, kind: 'photo', photoSeconds: 4 }, { key: P2, kind: 'photo', photoSeconds: 2.5 }]), 1);
    expect(estimateReelSeconds(r.cuts, {}, r.transitionSeconds, r.output.maxSecondsPerClip)).toBeCloseTo(4 + 2.5 - r.transitionSeconds, 5);
  });

  it('a video-only request builds exactly the recipe it built before', () => {
    const videos = input([{ key: V1, filename: 'a.mp4' }, { key: V2, filename: 'b.mp4' }]);
    const [a, b, c] = buildVariants(videos, 3);
    expect(a.cuts.map((x) => x.key)).toEqual([V1, V2]);
    expect(b.cuts.map((x) => x.key)).toEqual([V2, V1]); // the variant presets still reorder videos
    expect(c.cuts.map((x) => x.key)).toEqual([V2, V1]);
    for (const r of [a, b, c]) for (const cut of r.cuts) expect(cut).not.toHaveProperty('kind');
  });
});

describe('request validation for shots', () => {
  const body = (clips: unknown[]) => ({ clips, facts: { orgName: 'O', projectName: 'P' }, captions: { language: 'en' } });
  const ok = (clips: unknown[]) => createRendersSchema.safeParse(body(clips)).success;
  const photo = (i: number, extra = {}) => ({ key: `video-lab/assets/aaaaaaaa-aaaa-aaaa-aaaa-${String(i).padStart(12, '0')}.jpg`, kind: 'photo', ...extra });
  const video = (i: number) => ({ key: `video-lab/assets/bbbbbbbb-bbbb-bbbb-bbbb-${String(i).padStart(12, '0')}.mp4` });

  it('accepts up to 15 shots, photos and videos together', () => {
    expect(ok(Array.from({ length: 15 }, (_, i) => photo(i)))).toBe(true);
    expect(ok(Array.from({ length: MAX_SHOTS + 1 }, (_, i) => photo(i)))).toBe(false);
    expect(ok([photo(1), video(1), photo(2), video(2), photo(3)])).toBe(true);
  });

  it('old requests with 1-5 videos still pass; a sixth video does not', () => {
    expect(ok([video(1)])).toBe(true);
    expect(ok([1, 2, 3, 4, 5].map(video))).toBe(true);
    expect(ok([1, 2, 3, 4, 5, 6].map(video))).toBe(false);
    expect(ok([...[1, 2, 3, 4, 5].map(video), photo(9)])).toBe(true);
  });

  it('checks photo length (2.5-4 s), motion and that photo/video marks match the file', () => {
    expect(ok([photo(1, { photoSeconds: 2.5, photoMotion: 'pan' })])).toBe(true);
    expect(ok([photo(1, { photoSeconds: 2.4 })])).toBe(false);
    expect(ok([photo(1, { photoSeconds: 4.1 })])).toBe(false);
    expect(ok([photo(1, { photoMotion: 'spin' })])).toBe(false);
    expect(ok([{ ...video(1), kind: 'photo' }])).toBe(false); // a video marked as photo
    expect(ok([{ key: photo(1).key }])).toBe(false); // a picture not marked as photo
  });
});

describe('a photo shot rendered with real ffmpeg', () => {
  async function shot(width: number, height: number, motion: 'zoom-in' | 'pan-right' | 'none') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'photoshot-'));
    const img = path.join(dir, 'p.png');
    // a bright picture with a gradient, so any black bar would show clearly
    await sharp({ create: { width, height, channels: 3, background: { r: 200, g: 170, b: 120 } } })
      .composite([{ input: await sharp({ create: { width: Math.round(width / 3), height: Math.round(height / 3), channels: 3, background: { r: 30, g: 90, b: 200 } } }).png().toBuffer(), left: Math.round(width / 3), top: Math.round(height / 3) }])
      .png()
      .toFile(img);
    const out = path.join(dir, 'o.mp4');
    const f = photoShotFilter({ w: 1080, h: 1920, fps: 30, seconds: 3, motion, background: null });
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', img, '-t', '3', '-filter_complex', `${f},format=yuv420p[v]`, '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', out]);
    return { dir, out };
  }
  async function frame(video: string, which: 'first' | 'last', dir: string) {
    const png = path.join(dir, `${which}.png`);
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', ...(which === 'last' ? ['-sseof', '-0.1'] : []), '-i', video, '-frames:v', '1', png]);
    return sharp(png).raw().toBuffer({ resolveWithObject: true });
  }
  it.each([
    ['landscape 1920x1080', 1920, 1080],
    ['square 800x800', 800, 800],
    ['portrait 1080x1920', 1080, 1920],
  ] as const)('%s: 1080x1920, 90 frames (3 s), moves, no black bars', async (_name, w, h) => {
    const { dir, out } = await shot(w, h, 'zoom-in');
    const info = await probeMedia(out);
    expect([info.width, info.height]).toEqual([1080, 1920]);
    expect(info.durationSeconds).toBeGreaterThan(2.95);
    expect(info.durationSeconds).toBeLessThan(3.05); // 90 frames at 30 fps
    const first = await frame(out, 'first', dir);
    const last = await frame(out, 'last', dir);
    expect(first.info.width).toBe(1080);
    expect(first.info.height).toBe(1920);
    // moving: the first and last frame are not the same picture
    let diff = 0;
    for (let i = 0; i < first.data.length; i += 7) diff += Math.abs(first.data[i] - last.data[i]);
    expect(diff / (first.data.length / 7)).toBeGreaterThan(0.5);
    // no black bars: top and bottom strips are bright (blurred fill), not black
    const strip = (img: typeof first, rows: [number, number]) => {
      let s = 0;
      let n = 0;
      for (let y = rows[0]; y < rows[1]; y++) for (let x = 0; x < 1080; x += 9) for (let c = 0; c < 3; c++) { s += img.data[(y * 1080 + x) * img.info.channels + c]; n++; }
      return s / n;
    };
    for (const img of [first, last]) {
      expect(strip(img, [0, 120])).toBeGreaterThan(60);
      expect(strip(img, [1800, 1920])).toBeGreaterThan(60);
    }
  }, 120000);

  it('zoom and pan move in even steps (no stutter): frame-to-frame change varies by under 10%', async () => {
    const img = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'photosmooth-')), 'p.png');
    // an even texture (blurred noise), so every frame step has the same amount of detail to compare
    await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 128, g: 128, b: 128 }, noise: { type: 'gaussian', mean: 128, sigma: 40 } } })
      .blur(2)
      .png()
      .toFile(img);
    for (const motion of ['zoom-in', 'pan-right'] as const) {
      const f = photoShotFilter({ w: 1080, h: 1920, fps: 30, seconds: 3, motion, background: null });
      const r = spawnSync(resolveFfmpegBinary(), ['-hide_banner', '-nostats', '-i', img, '-filter_complex', `${f},tblend=all_mode=difference,signalstats,metadata=print:file=-:key=lavfi.signalstats.YAVG[v]`, '-map', '[v]', '-f', 'null', '-'], { encoding: 'utf8' });
      const steps = [...r.stdout.matchAll(/YAVG=([0-9.]+)/g)].map((m) => Number(m[1])).slice(2);
      expect(steps.length).toBeGreaterThan(80);
      const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
      const sd = Math.sqrt(steps.reduce((a, b) => a + (b - mean) ** 2, 0) / steps.length);
      expect(mean).toBeGreaterThan(0.05); // it does move
      expect(sd / mean).toBeLessThan(0.1);
    }
  }, 120000);

  it('motion "none" gives identical first and last frames; a pan moves sideways', async () => {
    const still = await shot(1920, 1080, 'none');
    const a = await frame(still.out, 'first', still.dir);
    const b = await frame(still.out, 'last', still.dir);
    let d = 0;
    for (let i = 0; i < a.data.length; i += 11) d += Math.abs(a.data[i] - b.data[i]);
    expect(d / (a.data.length / 11)).toBeLessThan(0.5);
    const pan = await shot(1920, 1080, 'pan-right');
    const p1 = await frame(pan.out, 'first', pan.dir);
    const p2 = await frame(pan.out, 'last', pan.dir);
    let pd = 0;
    for (let i = 0; i < p1.data.length; i += 11) pd += Math.abs(p1.data[i] - p2.data[i]);
    expect(pd / (p1.data.length / 11)).toBeGreaterThan(0.3);
  }, 120000);
});

describe('uploading a photo shot', () => {
  const file = (buffer: Buffer, name: string, mimetype: string) => ({ buffer, originalname: name, mimetype, size: buffer.length }) as Express.Multer.File;

  it('refuses SVG, even when named like a PNG, and files that are not real pictures', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    await expect(videoLabService.uploadAsset(file(svg, 'a.svg', 'image/svg+xml'), 'assets', 'shot')).rejects.toThrow(/PNG, JPG or WebP/);
    await expect(videoLabService.uploadAsset(file(svg, 'a.png', 'image/png'), 'assets', 'shot')).rejects.toThrow(/PNG, JPG or WebP/);
    await expect(videoLabService.uploadAsset(file(Buffer.from('not an image'), 'a.jpg', 'image/jpeg'), 'assets', 'shot')).rejects.toThrow(/PNG, JPG or WebP/);
  });
});
