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
/** The still is built this many times larger than the output so a zoomed-in window stays sharp */
export const PHOTO_SUPERSAMPLE = 2;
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

/**
 * The part of the still that is shown at output frame `on`: four corner expressions (no commas, nothing to escape).
 * Window = centre crop of size W/z x H/z for zooms, a W/1.12 wide window sliding left or right for pans.
 */
export function motionWindow(motion: ConcreteMotion, frames: number): { x0: string; y0: string; x1: string; y1: string; zoom: string } {
  const last = Math.max(1, frames - 1);
  const progress = `on/${last}`;
  const centred = (zoom: string) => ({
    zoom,
    x0: `W/2-W/(2*(${zoom}))`,
    x1: `W/2+W/(2*(${zoom}))`,
    y0: `H/2-H/(2*(${zoom}))`,
    y1: `H/2+H/(2*(${zoom}))`,
  });
  switch (motion) {
    case 'zoom-in':
      return centred(`1+${ZOOM_AMOUNT}*${progress}`);
    case 'zoom-out':
      return centred(`${1 + ZOOM_AMOUNT}-${ZOOM_AMOUNT}*${progress}`);
    case 'pan-right':
    case 'pan-left': {
      const along = motion === 'pan-right' ? progress : `(1-${progress})`;
      const x0 = `(W-W/${PAN_ZOOM})*${along}`;
      return { zoom: String(PAN_ZOOM), x0, x1: `${x0}+W/${PAN_ZOOM}`, y0: `H/2-H/(2*${PAN_ZOOM})`, y1: `H/2+H/(2*${PAN_ZOOM})` };
    }
    default:
      return centred('1');
  }
}

/**
 * Filter text from one picture (input 0, a single frame, no -loop) to a moving 9:16 shot.
 * The caller continues the chain with its own `,format=..[v]`; the output is already `w×h` at `fps`.
 * `imageInput` = input index of the optional background picture.
 *
 * Why `perspective` and not `zoompan`: zoompan moves its window in whole input pixels, which shows as a stuttering
 * zoom even on a 3x picture (measured: uneven frame steps). `perspective` with eval=frame interpolates sub-pixel,
 * so the steps are even (measured: step size varies by about 2%).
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
  const m = motionWindow(opts.motion, frames);
  return (
    // settb first: a still picture's clock ticks at 1/25 s, and re-timing 30 fps frames onto it drops and doubles frames
    `${big},loop=loop=${frames - 1}:size=1,settb=1/${fps},setpts=N,` +
    `perspective=x0='${m.x0}':y0='${m.y0}':x1='${m.x1}':y1='${m.y0}':x2='${m.x0}':y2='${m.y1}':x3='${m.x1}':y3='${m.y1}':eval=frame:interpolation=cubic,` +
    `scale=${w}:${h}:flags=lanczos,fps=${fps}`
  );
}

/** Warning text for a small picture, or null */
export function smallPhotoWarning(width: number | undefined, height: number | undefined): string | null {
  if (!width || !height) return null;
  if (Math.min(width, height) >= PHOTO_MIN_SHORT_SIDE) return null;
  return `This photo is ${width}×${height}. Its short side is under ${PHOTO_MIN_SHORT_SIDE} px, so it may look soft in the video.`;
}
