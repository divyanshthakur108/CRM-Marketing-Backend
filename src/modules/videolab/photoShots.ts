/**
 * Photos as main shots (pure functions, no ffmpeg run here).
 *
 * A photo becomes a still 9:16 frame (blurred fill when it is not vertical: the same filter the clips and the
 * background feature use, so there are no black bars), then slow smooth motion over a few seconds at 30 fps.
 * The picture is shown as it is: no AI changes, only a crop window moving over it.
 */
import { clipFrameFilter, type BackgroundSettings } from './background.js';

export const PHOTO_MOTIONS = ['auto', 'zoom-in', 'zoom-out', 'pan', 'none'] as const;
export type PhotoMotion = (typeof PHOTO_MOTIONS)[number];
/** What actually runs: 'auto' and 'pan' are turned into one of these */
export type ConcreteMotion = 'zoom-in' | 'zoom-out' | 'pan-right' | 'pan-left' | 'none';

export const PHOTO_MIN_SECONDS = 2.5;
export const PHOTO_MAX_SECONDS = 4;
export const PHOTO_DEFAULT_SECONDS = 3;
/** Photos shorter than this on their short side look soft on a 1080-wide reel */
export const PHOTO_MIN_SHORT_SIDE = 1080;
/** Total shots (photos + videos) in one reel, and how many of them may be videos */
export const MAX_SHOTS = 15;
export const MAX_VIDEO_SHOTS = 5;
/** The still is built this many times larger than the output so the moving window stays smooth (no pixel jitter) */
export const PHOTO_SUPERSAMPLE = 3;
const ZOOM_AMOUNT = 0.1;
const PAN_ZOOM = 1.12;

export const PHOTO_KEY = /\.(png|jpe?g|webp)$/i;

export function isPhotoKey(key: string): boolean {
  return PHOTO_KEY.test(key);
}

export function clampPhotoSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return PHOTO_DEFAULT_SECONDS;
  return Math.round(Math.min(PHOTO_MAX_SECONDS, Math.max(PHOTO_MIN_SECONDS, seconds)) * 100) / 100;
}

export function normalizeMotion(motion: string | undefined): PhotoMotion {
  return PHOTO_MOTIONS.includes(motion as PhotoMotion) ? (motion as PhotoMotion) : 'auto';
}

/** `ordinal` = which photo this is in the reel (0, 1, 2…), so Auto gives variety without randomness */
export function resolveMotion(motion: PhotoMotion, ordinal: number): ConcreteMotion {
  if (motion === 'none') return 'none';
  if (motion === 'zoom-in' || motion === 'zoom-out') return motion;
  const pan: ConcreteMotion = ordinal % 2 === 0 ? 'pan-right' : 'pan-left';
  if (motion === 'pan') return pan;
  return (['zoom-in', pan, 'zoom-out', pan] as ConcreteMotion[])[ordinal % 4];
}

export function photoFrames(seconds: number, fps: number): number {
  return Math.max(2, Math.round(seconds * fps));
}

/** zoompan expressions (no commas, so they need no escaping). `on` = output frame number. */
export function motionExpressions(motion: ConcreteMotion, frames: number): { z: string; x: string; y: string } {
  const last = Math.max(1, frames - 1);
  const centre = { x: 'iw/2-(iw/zoom/2)', y: 'ih/2-(ih/zoom/2)' };
  switch (motion) {
    case 'zoom-in':
      return { z: `1+${ZOOM_AMOUNT}*on/${last}`, ...centre };
    case 'zoom-out':
      return { z: `${1 + ZOOM_AMOUNT}-${ZOOM_AMOUNT}*on/${last}`, ...centre };
    case 'pan-right':
      return { z: String(PAN_ZOOM), x: `(iw-iw/zoom)*on/${last}`, y: centre.y };
    case 'pan-left':
      return { z: String(PAN_ZOOM), x: `(iw-iw/zoom)*(1-on/${last})`, y: centre.y };
    default:
      return { z: '1', ...centre };
  }
}

/**
 * Filter text from one picture (input 0, a single frame, no -loop) to a moving 9:16 shot.
 * The caller continues the chain with its own `,fps=..,format=..[v]`; the output is already `w×h` at `fps`.
 * `imageInput` = input index of the optional background picture.
 */
export function photoShotFilter(opts: {
  w: number;
  h: number;
  fps: number;
  seconds: number;
  motion: ConcreteMotion;
  background: BackgroundSettings | null;
  imageInput?: number;
}): string {
  const { w, h, fps } = opts;
  const frames = photoFrames(opts.seconds, fps);
  const big = clipFrameFilter({ w: w * PHOTO_SUPERSAMPLE, h: h * PHOTO_SUPERSAMPLE, background: opts.background, imageInput: opts.imageInput });
  const { z, x, y } = motionExpressions(opts.motion, frames);
  return `${big},zoompan=z='${z}':x='${x}':y='${y}':d=${frames}:s=${w}x${h}:fps=${fps}`;
}

/** Warning text for a small picture, or null */
export function smallPhotoWarning(width: number | undefined, height: number | undefined): string | null {
  if (!width || !height) return null;
  if (Math.min(width, height) >= PHOTO_MIN_SHORT_SIDE) return null;
  return `This photo is ${width}×${height}. Its short side is under ${PHOTO_MIN_SHORT_SIDE} px, so it may look soft in the video.`;
}
