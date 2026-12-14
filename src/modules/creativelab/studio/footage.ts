/**
 * Measures footage on this computer (ffmpeg + arithmetic, no AI, no cost): how sharp, how shaky, how dark,
 * and whether two files show the same thing. Used to pick the best seconds of a clip. Files are only read.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawnFfmpeg } from '../../../utils/ffmpeg.js';
import { logger } from '../../../config/logger.js';

export const SAMPLE_FPS = 4;
const W = 90;
const H = 160;
const VERSION = 1;

export interface FrameStat {
  /** edge detail: low means blurred, or a blank wall or door filling the picture */
  sharp: number;
  bright: number;
  /** how much the camera's movement changed since the last sample, in pixels of the small picture */
  jerk: number;
}

export interface FootageReport {
  version: number;
  frames: FrameStat[];
  /** picture fingerprints at a quarter, half and three quarters of the clip */
  hashes: string[];
  sharpness: number;
  shake: number;
  blurry: boolean;
  shaky: boolean;
}

const BLURRY_BELOW = 35;
const SHAKY_ABOVE = 3.2;

function sharpness(f: Uint8Array): number {
  let sum = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const l = 4 * f[i] - f[i - 1] - f[i + 1] - f[i - W] - f[i + W];
      sum += l * l;
    }
  }
  return sum / ((W - 2) * (H - 2));
}

/** Average of every column and of every row: enough to see which way the whole picture moved */
function profiles(f: Uint8Array) {
  const col = new Array<number>(W).fill(0);
  const row = new Array<number>(H).fill(0);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      col[x] += f[y * W + x] / H;
      row[y] += f[y * W + x] / W;
    }
  }
  return { col, row };
}

function bestShift(a: number[], b: number[], range: number): number {
  let best = 0;
  let low = Infinity;
  for (let s = -range; s <= range; s++) {
    let d = 0;
    let n = 0;
    for (let i = Math.max(0, -s); i < a.length - Math.max(0, s); i++) {
      d += Math.abs(a[i + s] - b[i]);
      n++;
    }
    const score = d / n + Math.abs(s) * 0.02; // a still picture should read as no movement
    if (score < low) {
      low = score;
      best = s;
    }
  }
  return best;
}

/** 64-bit "difference hash": which of each pair of neighbouring blocks is brighter */
export function fingerprint(f: Uint8Array): string {
  const cell = (cx: number, cy: number) => {
    let s = 0;
    let n = 0;
    for (let y = Math.floor((cy * H) / 8); y < Math.floor(((cy + 1) * H) / 8); y++) {
      for (let x = Math.floor((cx * W) / 9); x < Math.floor(((cx + 1) * W) / 9); x++) {
        s += f[y * W + x];
        n++;
      }
    }
    return s / n;
  };
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += cell(x, y) > cell(x + 1, y) ? '1' : '0';
  return bits;
}

const hamming = (a: string, b: string) => [...a].reduce((n, c, i) => n + (c === b[i] ? 0 : 1), 0);

/** The same footage uploaded twice (also after re-compression) */
export function sameFootage(a?: FootageReport, b?: FootageReport): boolean {
  if (!a?.hashes.length || !b?.hashes.length || a.hashes.length !== b.hashes.length) return false;
  return a.hashes.reduce((n, h, i) => n + hamming(h, b.hashes[i]), 0) / a.hashes.length <= 6;
}

const median = (v: number[]) => [...v].sort((x, y) => x - y)[Math.floor(v.length / 2)] ?? 0;

export function report(raw: Uint8Array[]): FootageReport {
  let last: ReturnType<typeof profiles> | null = null;
  let move = { x: 0, y: 0 };
  const frames = raw.map((f, i) => {
    const p = profiles(f);
    const now = last ? { x: bestShift(last.col, p.col, 8), y: bestShift(last.row, p.row, 12) } : { x: 0, y: 0 };
    const jerk = i > 1 ? Math.hypot(now.x - move.x, now.y - move.y) : 0;
    last = p;
    move = now;
    let bright = 0;
    for (const v of f) bright += v;
    return { sharp: sharpness(f), bright: bright / f.length, jerk };
  });
  const sharpnessAll = median(frames.map((f) => f.sharp));
  const shake = frames.reduce((n, f) => n + f.jerk, 0) / Math.max(1, frames.length);
  return {
    version: VERSION,
    frames,
    hashes: raw.length ? [0.25, 0.5, 0.75].map((q) => fingerprint(raw[Math.floor(q * (raw.length - 1))])) : [],
    sharpness: sharpnessAll,
    shake,
    blurry: sharpnessAll < BLURRY_BELOW,
    shaky: shake > SHAKY_ABOVE,
  };
}

/** 0 (unusable) to 1 (crisp, steady, well lit) for one stretch of the clip */
export function windowScore(r: FootageReport, from: number, seconds: number): number {
  const part = r.frames.slice(Math.round(from * SAMPLE_FPS), Math.max(Math.round(from * SAMPLE_FPS) + 1, Math.round((from + seconds) * SAMPLE_FPS)));
  if (!part.length) return 0;
  const one = (f: FrameStat) => {
    const crisp = Math.min(1, Math.max(0, (Math.log10(f.sharp + 1) - 1) / 1.8));
    const steady = Math.min(1, f.jerk / 8);
    const light = f.bright < 45 || f.bright > 225 ? 0.35 : 0;
    return Math.max(0, crisp - 0.45 * steady - light);
  };
  return part.reduce((n, f) => n + one(f), 0) / part.length;
}

/** The best `seconds` between `from` and `to`. Ties keep the earlier start, which the AI already liked */
export function bestWindow(r: FootageReport, from: number, to: number, seconds: number): { start: number; score: number } {
  const lastStart = Math.max(from, Math.min(to, r.frames.length / SAMPLE_FPS) - seconds);
  let best = { start: from, score: windowScore(r, from, seconds) };
  for (let s = from + 0.5; s <= lastStart + 0.001; s += 0.5) {
    const score = windowScore(r, s, seconds);
    if (score > best.score + 0.03) best = { start: s, score };
  }
  return best;
}

function sample(file: string, still: boolean, seconds = 180): Promise<Uint8Array[]> {
  const vf = `${still ? '' : `fps=${SAMPLE_FPS},`}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},format=gray`;
  return new Promise((resolve, reject) => {
    const proc = spawnFfmpeg(['-v', 'error', '-i', file, '-vf', vf, '-t', String(seconds), '-f', 'rawvideo', '-']);
    const chunks: Buffer[] = [];
    proc.stdout?.on('data', (d: Buffer) => chunks.push(d));
    proc.stderr?.on('data', () => undefined);
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg could not read the footage (code ${code})`));
      const all = Buffer.concat(chunks);
      const frames: Uint8Array[] = [];
      for (let i = 0; i + W * H <= all.length; i += W * H) frames.push(new Uint8Array(all.subarray(i, i + W * H)));
      resolve(frames);
    });
  });
}

const cacheDir = () => path.join(process.env.RENDER_TEMP_DIR || os.tmpdir(), 'footage-cache');

/** Measures a file once and remembers the result by its content hash */
export async function analyseFootage(key: string, file: () => Promise<string>, kind: 'image' | 'video', seconds = 180): Promise<FootageReport> {
  // a longer look (the clip library measures up to 10 minutes) is cached apart from the usual 3-minute one
  const cached = path.join(cacheDir(), `${key.replace(/[^a-z0-9_-]/gi, '')}${seconds === 180 ? '' : `-${seconds}`}.json`);
  try {
    const r = JSON.parse(await fs.readFile(cached, 'utf8')) as FootageReport;
    if (r.version === VERSION) return r;
  } catch {
    // not measured yet
  }
  const r = report(await sample(await file(), kind === 'image', seconds));
  await fs.mkdir(cacheDir(), { recursive: true });
  await fs.writeFile(cached, JSON.stringify(r), 'utf8');
  return r;
}

/** Measures every file of a project, a few at a time. A file that cannot be read is simply left unmeasured */
export async function measureFootage(
  assets: Array<{ _id: unknown; key: string; sha256?: string; kind: 'image' | 'video'; status: string }>,
  local: (key: string) => Promise<string>
): Promise<Map<string, FootageReport>> {
  const out = new Map<string, FootageReport>();
  const queue = assets.filter((a) => a.status === 'DONE');
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let a = queue.shift(); a; a = queue.shift()) {
        try {
          const key = a.key;
          out.set(String(a._id), await analyseFootage(a.sha256 || String(a._id), () => local(key), a.kind));
        } catch (err) {
          logger.warn({ asset: String(a._id), error: (err as Error).message }, 'Footage could not be measured');
        }
      }
    })
  );
  return out;
}
