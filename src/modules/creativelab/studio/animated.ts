/**
 * The animated reel style (Remotion, in /remotion with its own packages). Off unless CREATIVE_LAB_ANIMATED=true.
 * Each render gets a private folder holding only that reel's files; it is deleted with the job.
 * The video is rendered silent; the server adds voice, music and sound effects with ffmpeg.
 */
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import sharp from 'sharp';
import { env } from '../../../config/env.js';
import { escapeFilterPath, runFfmpeg } from '../../../utils/ffmpeg.js';
import { logger } from '../../../config/logger.js';

export const ANIMATED_FPS = 30;
const REMOTION_DIR = path.resolve(process.cwd(), 'remotion');
const FONTS_DIR = path.resolve(process.cwd(), 'assets', 'fonts');

let override: boolean | null = null;
/** Tests only */
export const setAnimatedAvailableOverride = (v: boolean | null) => {
  override = v;
};
export function animatedAvailable(): boolean {
  if (override !== null) return override;
  return env.CREATIVE_LAB_ANIMATED && fs.existsSync(path.join(REMOTION_DIR, 'node_modules', 'remotion'));
}

export interface AnimatedInput {
  template: 'dark-gold' | 'clean';
  accent: string;
  title: string;
  propertyType?: string;
  where?: string;
  homes?: string;
  captions: boolean;
  scenes: Array<{
    kind?: string;
    label?: string;
    caption?: string;
    aiEnhanced?: boolean;
    /** The camera move chosen for this scene */
    motion?: string;
    media?: { file: string; kind: 'image' | 'video'; startSeconds: number };
    places?: Array<{ name: string; label?: string }>;
    items?: string[];
    price?: string;
    facts?: { counters: Array<{ value: number; label: string }>; chips: string[] };
  }>;
  timed: Array<{ start: number; visible: number; len: number }>;
  speech?: Array<{ from: number; to: number }>;
  total: number;
  closing: { company?: string; contact?: string; rera?: string; logoFile?: string; notes: string[] };
}

/**
 * Caption words with the frame (inside the scene) on which each appears. They follow the spoken line, and a
 * longer word is given more of its time. Without a voice they are spread over the first half of the scene.
 * *Stars* mark the gold words; they may wrap several: "*3 & 4 BHK* homes".
 */
export function captionWords(caption: string, scene: { start: number; visible: number }, said?: { from: number; to: number }) {
  let gold = false;
  const words = caption.split(/\s+/).filter(Boolean).map((t) => {
    const stars = t.split('*').length - 1;
    const key = gold || stars > 0;
    if (stars % 2) gold = !gold;
    return { text: t.replace(/\*/g, ''), key };
  });
  const from = said ? said.from - scene.start : 0.5;
  const span = said ? Math.max(0.4, said.to - said.from) : Math.max(0.6, scene.visible * 0.55);
  const weight = words.map((w) => w.text.length + 1);
  const all = weight.reduce((n, w) => n + w, 0);
  let before = 0;
  return words.map((w, k) => {
    const at = Math.round((from + (before / all) * span) * ANIMATED_FPS);
    before += weight[k];
    return { ...w, at };
  });
}

/** What the template receives. `files` are the names inside the private folder, by scene index */
export function buildProps(input: AnimatedInput, files: Array<{ file: string; video: boolean } | undefined>, logo?: string) {
  const frames = (s: number) => Math.round(s * ANIMATED_FPS);
  return {
    fps: ANIMATED_FPS,
    durationInFrames: frames(input.total),
    template: input.template,
    accent: input.accent,
    title: input.title,
    propertyType: input.propertyType,
    where: input.where,
    homes: input.homes,
    scenes: input.scenes.map((s, i) => {
      const t = input.timed[i];
      return {
        type: s.kind && s.kind !== 'media' ? s.kind : 'media',
        from: frames(t.start),
        frames: Math.max(1, frames(t.len)),
        file: files[i]?.file,
        video: files[i]?.video,
        label: s.label,
        motion: s.motion,
        words: input.captions && s.caption?.trim() ? captionWords(s.caption, t, input.speech?.[i]) : undefined,
        aiEnhanced: s.aiEnhanced,
        places: s.places?.map((p) => ({ name: p.name, label: p.label })),
        items: s.items,
        price: s.price,
        counters: s.facts?.counters,
        chips: s.facts?.chips,
      };
    }),
    closing: { cta: 'Book a site visit today', company: input.closing.company, contact: input.closing.contact, rera: input.closing.rera, logo, notes: input.closing.notes },
  };
}

const browserPath = () =>
  [
    env.REMOTION_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].find((p): p is string => Boolean(p) && fs.existsSync(p as string));

/** The renderer gets only what it needs to run, not the server's keys */
const rendererEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]!])
  ) as NodeJS.ProcessEnv;

/** Renders the silent video into `out`. `work` is this job's temporary folder */
/**
 * Smooths hand shake: the camera's movement is measured first, then corrected, zooming in just enough to hide
 * the edges. Returns the filter to put in front of the others, or nothing if this ffmpeg cannot do it.
 */
export async function stabiliser(file: string, startSeconds: number, seconds: number, transforms: string): Promise<string> {
  // quoted and escaped: a Windows path has a colon, which ffmpeg would read as the next option
  const at = `'${escapeFilterPath(transforms)}'`;
  try {
    await runFfmpeg(['-y', '-ss', String(startSeconds), '-t', seconds.toFixed(3), '-i', file, '-an', '-vf', `vidstabdetect=shakiness=7:accuracy=15:result=${at}`, '-f', 'null', '-']);
    return `vidstabtransform=input=${at}:smoothing=20:optzoom=1:interpol=bicubic,`;
  } catch (err) {
    logger.warn({ error: (err as Error).message }, 'Clip could not be stabilised');
    return '';
  }
}

export async function renderAnimated(
  input: AnimatedInput,
  work: string,
  out: string,
  onProgress: (percent: number) => void,
  options: { scale?: number } = {}
): Promise<void> {
  const publicDir = path.join(work, 'public');
  await fsp.mkdir(path.join(publicDir, 'fonts'), { recursive: true });
  for (const f of await fsp.readdir(FONTS_DIR)) {
    if (f.endsWith('.ttf')) await fsp.copyFile(path.join(FONTS_DIR, f), path.join(publicDir, 'fonts', f));
  }

  const grade = input.template === 'dark-gold' ? ',eq=contrast=1.06:gamma=1.08,colorbalance=rm=0.03:bm=-0.03' : '';
  const files: Array<{ file: string; video: boolean } | undefined> = [];
  for (let i = 0; i < input.scenes.length; i++) {
    const m = input.scenes[i].media;
    if (!m) {
      files.push(undefined);
    } else if (m.kind === 'video') {
      const seconds = input.timed[i].len + 0.2;
      const name = `m${i}.mp4`;
      const steady = await stabiliser(m.file, m.startSeconds, seconds, path.join(work, `m${i}.trf`));
      // cut to the part used, full-screen size; the last frame is held if the clip is short
      await runFfmpeg([
        '-y', '-ss', String(m.startSeconds), '-i', m.file, '-an',
        '-vf', `${steady}scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,fps=${ANIMATED_FPS},unsharp=3:3:0.4${grade},tpad=stop_mode=clone:stop_duration=${Math.ceil(seconds)}`,
        '-t', seconds.toFixed(3), '-c:v', 'libx264', '-crf', '17', '-preset', 'fast', '-pix_fmt', 'yuv420p', path.join(publicDir, name),
      ]);
      files.push({ file: name, video: true });
    } else {
      const name = `m${i}.jpg`;
      await sharp(m.file).rotate().resize(1296, 2304, { fit: 'cover' }).jpeg({ quality: 92 }).toFile(path.join(publicDir, name));
      files.push({ file: name, video: false });
    }
  }
  let logo: string | undefined;
  if (input.closing.logoFile) {
    logo = 'logo.png';
    await sharp(input.closing.logoFile).resize(720, 300, { fit: 'inside' }).png().toFile(path.join(publicDir, logo));
  }

  const jobFile = path.join(work, 'job.json');
  const job = { props: buildProps(input, files, logo), publicDir, bundleDir: path.join(work, 'bundle'), out, browser: browserPath(), scale: options.scale };
  await fsp.writeFile(jobFile, JSON.stringify(job), 'utf8');

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(REMOTION_DIR, 'render.mjs'), jobFile], { cwd: REMOTION_DIR, env: rendererEnv() });
    let tail = '';
    const timer = setTimeout(() => proc.kill(), 20 * 60 * 1000);
    proc.stdout.on('data', (d: Buffer) => {
      for (const m of d.toString().matchAll(/PROGRESS (\d+)/g)) onProgress(Number(m[1]));
    });
    proc.stderr.on('data', (d: Buffer) => (tail = (tail + d.toString()).slice(-600)));
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`The animated renderer stopped (code ${code}). ${tail.trim().slice(-400)}`));
    });
  });
}
