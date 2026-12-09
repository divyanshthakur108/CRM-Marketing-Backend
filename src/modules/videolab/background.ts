/**
 * Background image for Video Lab reels. Pure functions only: they build ffmpeg filter text and
 * check the settings, so each fit mode can be tested without running ffmpeg.
 *
 * Used in two places:
 *  - behind clips that are not 9:16 (the bars above/below or left/right of the clip)
 *  - behind the end-card text
 * With no background set, every function returns exactly what the renderer used before.
 */
export const BACKGROUND_FITS = ['cover', 'contain', 'blur-fill'] as const;
export type BackgroundFit = (typeof BACKGROUND_FITS)[number];

export interface BackgroundSettings {
  /** Video Lab image key. Left out with 'blur-fill' = blur a dimmed copy of the clip itself */
  key?: string;
  fit: BackgroundFit;
  /** Blur strength, 0-40 (used by 'blur-fill') */
  blur: number;
  /** Darkening, 0-0.8 */
  dim: number;
}

export const BACKGROUND_KEY = /^video-lab\/(assets|library)\/[a-f0-9-]{36}\.(png|jpg|jpeg|webp)$/;
export const BACKGROUND_MAX_BYTES = 10 * 1024 * 1024;
export const BACKGROUND_DEFAULTS = { blur: 24, dim: 0.35 };

/** Never let the end-card text sit on a bright, un-dimmed picture */
export const END_CARD_MIN_DIM = 0.35;

/** What the renderer did before backgrounds existed: blur radius 40, no dimming */
const LEGACY_BLUR = 40;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const num = (n: number) => String(Math.round(n * 100) / 100);

export function normalizeBackground(raw: Partial<BackgroundSettings> | null | undefined): BackgroundSettings | null {
  if (!raw) return null;
  const fit: BackgroundFit = BACKGROUND_FITS.includes(raw.fit as BackgroundFit) ? (raw.fit as BackgroundFit) : 'blur-fill';
  if (!raw.key && fit !== 'blur-fill') return null; // cover / contain need a picture
  return {
    ...(raw.key ? { key: raw.key } : {}),
    fit,
    blur: clamp(Number.isFinite(raw.blur) ? (raw.blur as number) : BACKGROUND_DEFAULTS.blur, 0, 40),
    dim: clamp(Number.isFinite(raw.dim) ? (raw.dim as number) : BACKGROUND_DEFAULTS.dim, 0, 0.8),
  };
}

const dimFilter = (dim: number) => (dim > 0 ? `,drawbox=x=0:y=0:w=iw:h=ih:color=black@${num(dim)}:t=fill` : '');
const blurFilter = (blur: number) => (blur > 0 ? `,boxblur=luma_radius=${Math.round(blur)}:luma_power=2` : '');

/** Fills the whole frame from the picture (cropped to 9:16) */
function coverImage(input: string, w: number, h: number) {
  return `[${input}]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
}

/**
 * Filter text that turns one clip (input 0) into a full 9:16 frame. The caller continues the chain with `,fps=...`.
 * `imageInput` is the input index of the looped background picture, when there is one.
 */
export function clipFrameFilter(opts: { w: number; h: number; background: BackgroundSettings | null; imageInput?: number }): string {
  const { w, h } = opts;
  const bg = opts.background;
  const fg = `[0:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,setsar=1[fg]`;

  // No background: exactly the filter graph used before
  if (!bg) {
    return [
      `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=luma_radius=${LEGACY_BLUR}:luma_power=2,setsar=1[bg]`,
      fg,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2`,
    ].join(';');
  }

  // cover: the clip itself fills the frame, nothing of the background shows
  if (bg.fit === 'cover') {
    return `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;
  }

  const hasImage = Boolean(bg.key) && opts.imageInput !== undefined;
  // contain: the picture shows sharp behind the clip. blur-fill: the picture (or the clip) shows blurred.
  const source = hasImage ? coverImage(String(opts.imageInput) + ':v', w, h) : coverImage('0:v', w, h);
  const blur = bg.fit === 'blur-fill' ? bg.blur : 0;
  const backdrop = `${source}${blurFilter(blur)}${dimFilter(bg.dim)},setsar=1[bg]`;
  return [backdrop, fg, `[bg][fg]overlay=(W-w)/2:(H-h)/2`].join(';');
}

/** Filter text that prepares the picture as the end-card backdrop (input index given), output label [bgv] */
export function endCardBackdropFilter(opts: { w: number; h: number; background: BackgroundSettings; imageInput: number }): string {
  const { background: bg } = opts;
  const blur = bg.fit === 'blur-fill' ? bg.blur : 0;
  const dim = Math.max(bg.dim, END_CARD_MIN_DIM);
  const fit =
    bg.fit === 'contain'
      ? // whole picture visible, bars filled with a blurred copy of it
        `[${opts.imageInput}:v]split[a][b];[a]scale=${opts.w}:${opts.h}:force_original_aspect_ratio=increase,crop=${opts.w}:${opts.h},boxblur=luma_radius=30:luma_power=2[bk];[b]scale=${opts.w}:${opts.h}:force_original_aspect_ratio=decrease[fr];[bk][fr]overlay=(W-w)/2:(H-h)/2`
      : coverImage(`${opts.imageInput}:v`, opts.w, opts.h);
  return `${fit}${blurFilter(blur)}${dimFilter(dim)},setsar=1[bgv]`;
}

/** Input arguments that turn a still picture into a video stream of the given length */
export function loopImageArgs(imagePath: string, seconds: number, fps: number): string[] {
  return ['-loop', '1', '-framerate', String(fps), '-t', seconds.toFixed(3), '-i', imagePath];
}
