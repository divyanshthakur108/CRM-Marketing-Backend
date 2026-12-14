import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { escapeFilterPath, runFfmpeg } from '../../../utils/ffmpeg.js';
import { parseSceneCuts } from '../../videolab/analyze.js';
import { analyseFootage, SAMPLE_FPS, type FootageReport } from '../studio/footage.js';
import type { PrepassReport } from './model.js';

/**
 * The free check done before any paid AI: where the shots change, and which stretches are blurry, shaky or dark.
 * It only reads the original. Nothing here costs money.
 */

/** How much of a video the checks and the AI look at */
export const MAX_ANALYZE_SECONDS = 600;

const BLURRY_BELOW = 35;
const SHAKY_ABOVE = 3.2;
const DARK_BELOW = 38;

export const scratchDir = (...parts: string[]) => path.resolve(process.cwd(), 'storage', 'scratch', ...parts);

/** One second at a time: average edge detail, brightness and camera jerk from the 4-per-second samples */
export function perSecond(r: FootageReport, seconds: number): PrepassReport['seconds'] {
  const out: PrepassReport['seconds'] = [];
  for (let t = 0; t < seconds; t++) {
    const part = r.frames.slice(Math.floor(t * SAMPLE_FPS), Math.floor((t + 1) * SAMPLE_FPS));
    if (!part.length) break;
    const mean = (k: 'sharp' | 'bright' | 'jerk') => part.reduce((n, f) => n + f[k], 0) / part.length;
    out.push({ t, sharp: Math.round(mean('sharp') * 10) / 10, bright: Math.round(mean('bright') * 10) / 10, jerk: Math.round(mean('jerk') * 100) / 100 });
  }
  return out;
}

/** Joins neighbouring weak seconds into stretches. A single odd second is ignored (a blink of the camera is normal) */
export function weakStretches(seconds: PrepassReport['seconds']): PrepassReport['weak'] {
  const reasonOf = (s: PrepassReport['seconds'][number]): 'blurry' | 'shaky' | 'dark' | null =>
    s.bright < DARK_BELOW ? 'dark' : s.sharp < BLURRY_BELOW ? 'blurry' : s.jerk > SHAKY_ABOVE ? 'shaky' : null;
  const out: PrepassReport['weak'] = [];
  let open: { start: number; reason: 'blurry' | 'shaky' | 'dark'; end: number } | null = null;
  const close = () => {
    if (open && open.end - open.start >= 2) out.push({ start: open.start, end: open.end, reason: open.reason });
    open = null;
  };
  for (const s of seconds) {
    const reason = reasonOf(s);
    if (reason && open && open.reason === reason && s.t === open.end) open.end = s.t + 1;
    else {
      close();
      if (reason) open = { start: s.t, end: s.t + 1, reason };
    }
  }
  close();
  return out;
}

/** Hard cuts, found on a small copy of the video so even a large original is quick */
export async function findSceneCuts(file: string, seconds: number): Promise<number[]> {
  const dir = scratchDir(`prepass-${crypto.randomUUID()}`);
  await fsp.mkdir(dir, { recursive: true });
  const out = path.join(dir, 'scenes.txt');
  try {
    await runFfmpeg(
      ['-hide_banner', '-loglevel', 'error', '-y', '-t', String(seconds), '-i', file, '-map', '0:v:0',
        '-vf', `scale='if(gte(iw,ih),320,-2)':'if(gte(iw,ih),-2,320)',fps=5,select='gt(scene,0.30)',metadata=print:file='${escapeFilterPath(out)}'`, '-f', 'null', '-'],
      30 * 60 * 1000
    );
    return parseSceneCuts(fs.existsSync(out) ? await fsp.readFile(out, 'utf8') : '').filter((t) => t > 0.2 && t < seconds - 0.2);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runPrepass(file: string, sha: string, durationSeconds: number): Promise<PrepassReport> {
  const seconds = Math.min(durationSeconds, MAX_ANALYZE_SECONDS);
  const [sceneCuts, footage] = await Promise.all([
    findSceneCuts(file, seconds),
    analyseFootage(`src-${sha}`, async () => file, 'video', MAX_ANALYZE_SECONDS),
  ]);
  const secs = perSecond(footage, Math.ceil(seconds));
  return { sceneCuts, seconds: secs, weak: weakStretches(secs), fingerprint: footage.hashes };
}

/** One frame as a small JPEG data URL (fast seek: works on large originals) */
export async function frameAt(file: string, at: number, width = 320): Promise<string | undefined> {
  const dir = scratchDir(`frame-${crypto.randomUUID()}`);
  await fsp.mkdir(dir, { recursive: true });
  const out = path.join(dir, 'f.jpg');
  try {
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-ss', Math.max(0, at).toFixed(2), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '5', out]);
    return `data:image/jpeg;base64,${(await fsp.readFile(out)).toString('base64')}`;
  } catch {
    return undefined;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
