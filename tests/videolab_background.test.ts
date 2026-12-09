import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { buildVariants, type LabInput } from '../src/modules/videolab/recipe.js';
import { createRendersSchema } from '../src/modules/videolab/routes.js';
import { videoLabService } from '../src/modules/videolab/service.js';
import {
  clipFrameFilter,
  endCardBackdropFilter,
  loopImageArgs,
  normalizeBackground,
  END_CARD_MIN_DIM,
  BACKGROUND_MAX_BYTES,
} from '../src/modules/videolab/background.js';

const W = 1080;
const H = 1920;
const KEY = 'video-lab/assets/11111111-1111-1111-1111-111111111111.jpg';

const baseInput: LabInput = {
  clips: [{ key: 'video-lab/assets/a.mp4', filename: 'a.mp4' }],
  facts: { orgName: 'Org', projectName: 'Proj' },
  captions: { language: 'en', lines: ['One'] },
};

describe('no background: nothing changes', () => {
  it('the clip frame filter is exactly the one used before backgrounds existed', () => {
    expect(clipFrameFilter({ w: W, h: H, background: null })).toBe(
      [
        '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=luma_radius=40:luma_power=2,setsar=1[bg]',
        '[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,setsar=1[fg]',
        '[bg][fg]overlay=(W-w)/2:(H-h)/2',
      ].join(';')
    );
  });

  it('a request without a background builds a recipe with no background field, identical to before', () => {
    const plain = buildVariants(baseInput, 3);
    const explicitUndefined = buildVariants({ ...baseInput, background: undefined }, 3);
    expect(JSON.stringify(explicitUndefined)).toBe(JSON.stringify(plain));
    for (const r of plain) expect(r).not.toHaveProperty('background');
  });

  it('cover or contain without a picture is ignored (they need one)', () => {
    expect(normalizeBackground({ fit: 'cover', blur: 10, dim: 0.2 })).toBeNull();
    expect(normalizeBackground({ fit: 'contain', blur: 10, dim: 0.2 })).toBeNull();
    expect(normalizeBackground(undefined)).toBeNull();
  });
});

describe('fit modes (clip frame)', () => {
  it('cover: the clip fills the frame, the picture is not used behind it', () => {
    const f = clipFrameFilter({ w: W, h: H, background: { key: KEY, fit: 'cover', blur: 20, dim: 0.4 }, imageInput: 1 });
    expect(f).toBe('[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1');
    expect(f).not.toContain('overlay');
  });

  it('contain: the picture shows sharp (no blur) and dimmed behind the whole clip', () => {
    const f = clipFrameFilter({ w: W, h: H, background: { key: KEY, fit: 'contain', blur: 30, dim: 0.4 }, imageInput: 1 });
    expect(f).toContain('[1:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920');
    expect(f).not.toContain('boxblur');
    expect(f).toContain('drawbox=x=0:y=0:w=iw:h=ih:color=black@0.4:t=fill');
    expect(f).toContain('[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,setsar=1[fg]');
    expect(f).toContain('[bg][fg]overlay=(W-w)/2:(H-h)/2');
  });

  it('blur-fill with a picture: blurred and dimmed copy of the picture behind the clip', () => {
    const f = clipFrameFilter({ w: W, h: H, background: { key: KEY, fit: 'blur-fill', blur: 24, dim: 0.4 }, imageInput: 2 });
    expect(f).toContain('[2:v]scale=1080:1920');
    expect(f).toContain('boxblur=luma_radius=24:luma_power=2');
    expect(f).toContain('drawbox=x=0:y=0:w=iw:h=ih:color=black@0.4:t=fill');
    expect(f.indexOf('boxblur')).toBeLessThan(f.indexOf('drawbox'));
  });

  it('blur-fill without a picture: blurred and dimmed copy of the clip itself', () => {
    const f = clipFrameFilter({ w: W, h: H, background: { fit: 'blur-fill', blur: 40, dim: 0.5 } });
    expect(f.startsWith('[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=luma_radius=40')).toBe(true);
    expect(f).toContain('black@0.5');
  });

  it('zero blur and zero dim leave those filters out', () => {
    const f = clipFrameFilter({ w: W, h: H, background: { key: KEY, fit: 'blur-fill', blur: 0, dim: 0 }, imageInput: 1 });
    expect(f).not.toContain('boxblur');
    expect(f).not.toContain('drawbox');
  });
});

describe('end card backdrop', () => {
  it('always dims at least enough to keep the text readable', () => {
    const f = endCardBackdropFilter({ w: W, h: H, background: { key: KEY, fit: 'cover', blur: 0, dim: 0 }, imageInput: 0 });
    expect(f).toContain(`black@${END_CARD_MIN_DIM}`);
    expect(f.endsWith('[bgv]')).toBe(true);
  });

  it('uses the chosen dim when it is stronger than the minimum', () => {
    expect(endCardBackdropFilter({ w: W, h: H, background: { key: KEY, fit: 'cover', blur: 0, dim: 0.7 }, imageInput: 0 })).toContain('black@0.7');
  });

  it('blur-fill blurs the end-card picture, cover does not, contain keeps the whole picture', () => {
    const mk = (fit: 'cover' | 'contain' | 'blur-fill') => endCardBackdropFilter({ w: W, h: H, background: { key: KEY, fit, blur: 20, dim: 0.5 }, imageInput: 0 });
    expect(mk('blur-fill')).toContain('boxblur=luma_radius=20');
    expect(mk('cover')).not.toContain('boxblur');
    expect(mk('contain')).toContain('force_original_aspect_ratio=decrease');
  });

  it('turns the still picture into a video of the end-card length', () => {
    expect(loopImageArgs('bg.jpg', 2.4, 30)).toEqual(['-loop', '1', '-framerate', '30', '-t', '2.400', '-i', 'bg.jpg']);
  });
});

describe('recipe and request', () => {
  it('stores the background (clamped) in every variant', () => {
    const [r] = buildVariants({ ...baseInput, background: { key: KEY, fit: 'contain', blur: 99, dim: 5 } }, 1);
    expect(r.background).toEqual({ key: KEY, fit: 'contain', blur: 40, dim: 0.8 });
  });

  const body = (background: unknown) => ({
    clips: [{ key: 'video-lab/assets/a.mp4' }],
    facts: { orgName: 'O', projectName: 'P' },
    captions: { language: 'en' },
    background,
  });

  it('validates fit, blur 0-40, dim 0-0.8 and the picture key', () => {
    const ok = (b: unknown) => createRendersSchema.safeParse(body(b)).success;
    expect(ok({ key: KEY, fit: 'cover', blur: 0, dim: 0 })).toBe(true);
    expect(ok({ key: KEY, fit: 'blur-fill', blur: 40, dim: 0.8 })).toBe(true);
    expect(ok({ fit: 'blur-fill', blur: 10, dim: 0.2 })).toBe(true);
    expect(ok({ key: KEY, fit: 'stretch', blur: 10, dim: 0.2 })).toBe(false);
    expect(ok({ key: KEY, fit: 'cover', blur: 41, dim: 0.2 })).toBe(false);
    expect(ok({ key: KEY, fit: 'cover', blur: 10, dim: 0.81 })).toBe(false);
    expect(ok({ key: KEY, fit: 'cover', blur: -1, dim: 0.2 })).toBe(false);
    expect(ok({ fit: 'cover', blur: 10, dim: 0.2 })).toBe(false);
    expect(ok({ key: 'video-lab/assets/11111111-1111-1111-1111-111111111111.svg', fit: 'cover', blur: 1, dim: 0 })).toBe(false);
    expect(ok({ key: 'video-lab/assets/11111111-1111-1111-1111-111111111111.mp4', fit: 'cover', blur: 1, dim: 0 })).toBe(false);
  });

  it('old requests without a background still pass', () => {
    expect(createRendersSchema.safeParse(body(undefined)).success).toBe(true);
  });
});

describe('uploading a background', () => {
  const file = (buffer: Buffer, name: string, mimetype: string) =>
    ({ buffer, originalname: name, mimetype, size: buffer.length }) as Express.Multer.File;

  it('refuses SVG, even when it is named like a PNG', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    await expect(videoLabService.uploadAsset(file(svg, 'logo.svg', 'image/svg+xml'), 'assets', 'background')).rejects.toThrow(/SVG is not accepted/);
    await expect(videoLabService.uploadAsset(file(svg, 'logo.png', 'image/png'), 'assets', 'background')).rejects.toThrow(/PNG, JPG or WebP/);
  });

  it('refuses a video, audio or a non-image pretending to be one', async () => {
    await expect(videoLabService.uploadAsset(file(Buffer.from('x'), 'a.mp4', 'video/mp4'), 'assets', 'background')).rejects.toThrow(/PNG, JPG or WebP/);
    await expect(videoLabService.uploadAsset(file(Buffer.from('not an image at all'), 'a.jpg', 'image/jpeg'), 'assets', 'background')).rejects.toThrow(/PNG, JPG or WebP/);
  });

  it('refuses a picture over 10 MB', async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#888' } }).png().toBuffer();
    const big = { ...file(png, 'a.png', 'image/png'), size: BACKGROUND_MAX_BYTES + 1 } as Express.Multer.File;
    await expect(videoLabService.uploadAsset(big, 'assets', 'background')).rejects.toThrow(/larger than 10 MB/);
  });
});
