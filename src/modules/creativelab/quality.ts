import sharp from 'sharp';
import { createRequire } from 'module';
import type cvModule from '@techstark/opencv-js';

const require = createRequire(import.meta.url);

/**
 * Free checks done on this server before any AI: blur, exposure, size and near-duplicates.
 * They only read the photo and never change it.
 */

export interface PhotoCheck {
  /** Variance of the Laplacian: low means few sharp edges */
  sharpness: number;
  brightness: number;
  issues: Array<'blurry' | 'too_dark' | 'overexposed' | 'low_resolution'>;
  /** 64-bit difference hash, as 16 hex characters */
  dhash: string;
  /** Name of an earlier photo of the same property that looks almost the same */
  similarTo?: string;
}

const BLURRY_BELOW = 250;
const DARK_BELOW = 55;
const BRIGHT_ABOVE = 215;
const SMALL_LONG_SIDE = 800;
const SIMILAR_WITHIN = 5;

type Cv = typeof cvModule;
let ready: Promise<{ cv: Cv }> | undefined;

/**
 * Depending on the loader the package hands out a promise, a ready module or one still starting.
 * The ready module is itself "then-able", so it travels wrapped in an object.
 */
function loadCv(): Promise<{ cv: Cv }> {
  ready ||= new Promise((resolve) => {
    // Loaded only when first needed (about 15 MB)
    const mod = require('@techstark/opencv-js') as Cv & { Mat?: unknown; onRuntimeInitialized?: () => void; then?: unknown };
    if (mod instanceof Promise) void mod.then((cv: Cv) => resolve({ cv }));
    else if (mod.Mat) resolve({ cv: mod });
    else mod.onRuntimeInitialized = () => resolve({ cv: mod });
  });
  return ready;
}

export async function checkPhoto(input: Buffer): Promise<PhotoCheck> {
  const { cv } = await loadCv();
  const meta = await sharp(input).metadata();
  // One working size, so the blur score means the same for every camera
  const { data, info } = await sharp(input).rotate().resize(512, 512, { fit: 'inside' }).grayscale().raw().toBuffer({ resolveWithObject: true });

  const grey = new cv.Mat(info.height, info.width, cv.CV_8UC1);
  const edges = new cv.Mat();
  const mean = new cv.Mat();
  const dev = new cv.Mat();
  const small = new cv.Mat();
  try {
    for (let i = 0; i < info.width * info.height; i++) grey.data[i] = data[i * info.channels];
    cv.Laplacian(grey, edges, cv.CV_64F);
    cv.meanStdDev(edges, mean, dev);
    const sharpness = dev.data64F[0] ** 2;
    cv.meanStdDev(grey, mean, dev);
    const brightness = mean.data64F[0];

    cv.resize(grey, small, new cv.Size(9, 8), 0, 0, cv.INTER_AREA);
    let bits = '';
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += small.data[y * 9 + x] > small.data[y * 9 + x + 1] ? '1' : '0';
    const dhash = BigInt(`0b${bits}`).toString(16).padStart(16, '0');

    const issues: PhotoCheck['issues'] = [];
    if (brightness < DARK_BELOW) issues.push('too_dark');
    else if (brightness > BRIGHT_ABOVE) issues.push('overexposed');
    // A dark photo has weak edges anyway, so it is not also called blurry
    else if (sharpness < BLURRY_BELOW) issues.push('blurry');
    if (Math.max(meta.width || 0, meta.height || 0) < SMALL_LONG_SIDE) issues.push('low_resolution');
    return { sharpness: Math.round(sharpness), brightness: Math.round(brightness), issues, dhash };
  } finally {
    for (const m of [grey, edges, mean, dev, small]) m.delete();
  }
}

export function hashDistance(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  for (; x; x >>= 1n) n += Number(x & 1n);
  return n;
}

export function findSimilar(dhash: string, others: Array<{ name: string; dhash: string }>): string | undefined {
  return others.find((o) => hashDistance(dhash, o.dhash) <= SIMILAR_WITHIN)?.name;
}
