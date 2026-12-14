import fsp from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { runFfmpeg } from '../../../utils/ffmpeg.js';

/**
 * Picture framing for the timeline render: where to crop a wide clip for a tall video, a blurred-background fit,
 * captions inside the safe zones, and the closing card. Everything here is free (no AI): "smart" crop looks at
 * where the detail is in a few frames of the clip.
 */

export type Framing = 'smart' | 'center' | 'fit';
export type Aspect = '9:16' | '16:9';

/** The 1080×1920 design size; every measurement below is for it and is scaled to the real size */
export const designSize = (aspect: Aspect) => (aspect === '9:16' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 });

/**
 * Where the crop window should sit, 0 (left edge) to 1 (right edge). Looks at 5 frames spread over the part used:
 * the window with the most detail (edges) wins, with a small pull towards the middle so flat walls do not make it jump to a side.
 * A clip that is not wider than the frame needs no crop and answers 0.5.
 */
export async function smartFocus(file: string, inSec: number, outSec: number, srcW: number, srcH: number, W: number, H: number, scratch: string): Promise<number> {
  if (srcW / srcH <= W / H + 0.01) return 0.5;
  const COLS = 96;
  const rows = Math.max(8, Math.round((COLS * srcH) / srcW));
  const energy = new Float64Array(COLS);
  let frames = 0;
  for (let k = 0; k < 5; k++) {
    const t = inSec + ((k + 0.5) / 5) * Math.max(0.2, outSec - inSec);
    const png = path.join(scratch, `focus-${k}.png`);
    try {
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-ss', t.toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale=${COLS}:${rows}`, png]);
      const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
      for (let y = 0; y < info.height - 1; y++) {
        for (let x = 0; x < info.width - 1; x++) {
          const v = data[y * info.width + x];
          energy[x] += Math.abs(data[y * info.width + x + 1] - v) + Math.abs(data[(y + 1) * info.width + x] - v);
        }
      }
      frames++;
    } catch {
      /* a frame that cannot be read is skipped */
    }
  }
  if (!frames) return 0.5;
  const win = Math.min(COLS, Math.max(1, Math.round(((srcH * W) / H / srcW) * COLS)));
  if (win >= COLS) return 0.5;
  let best = 0.5;
  let bestScore = -1;
  for (let s = 0; s + win <= COLS; s++) {
    let sum = 0;
    for (let x = s; x < s + win; x++) sum += energy[x];
    const pos = s / (COLS - win);
    const score = sum * (1 - 0.12 * Math.abs(pos - 0.5) * 2);
    if (score > bestScore) { bestScore = score; best = pos; }
  }
  return Math.round(best * 1000) / 1000;
}

/** The scale / crop part of the filter for one clip (no labels). `fit` needs a split and is built by the caller */
export function coverFilter(o: { srcW?: number; srcH?: number; W: number; H: number; framing: Framing; focusX?: number }): string {
  const { W, H } = o;
  const centred = `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`;
  if (!o.srcW || !o.srcH || o.framing === 'center') return centred;
  if (o.srcW / o.srcH <= W / H + 0.01) return centred; // as tall as the frame or taller: only the top and bottom are trimmed
  const fx = Math.min(1, Math.max(0, o.focusX ?? 0.5));
  return `scale=-2:${H}:flags=lanczos,crop=${W}:${H}:'(iw-${W})*${fx}':0`;
}

/** The whole picture, centred, over a blurred and darkened copy of itself that fills the frame. Uses labels [<from>] to [<to>] */
export function fitGraph(from: string, to: string, W: number, H: number): string[] {
  return [
    `[${from}]split=2[${to}a][${to}b]`,
    `[${to}a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=${Math.max(4, Math.round(H / 48))}:2,eq=brightness=-0.08[${to}bg]`,
    `[${to}b]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos[${to}fg]`,
    `[${to}bg][${to}fg]overlay=(W-w)/2:(H-h)/2[${to}]`,
  ];
}

// ── captions ────────────────────────────────────────────────────────────────────────────

const stamp = (s: number) => {
  const cs = Math.round(Math.max(0, s) * 100);
  return `${Math.floor(cs / 360000)}:${String(Math.floor((cs % 360000) / 6000)).padStart(2, '0')}:${String(Math.floor((cs % 6000) / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};

/**
 * Captions as an ASS file. They sit above the bottom UI zone: 9:16 keeps 380 px (at 1080×1920) clear below and 64 px at the sides;
 * 16:9 keeps 10 % clear below. Sizes scale with the real frame so a small test render is laid out the same way.
 */
export function buildCaptionAss(o: { aspect: Aspect; width: number; height: number; lines: Array<{ text: string; start: number; end: number }>; extra?: string[] }): string {
  const d = designSize(o.aspect);
  const k = o.height / d.height;
  const tall = o.aspect === '9:16';
  const size = Math.round((tall ? 64 : 52) * k);
  const marginV = Math.round((tall ? 400 : 110) * k);
  const side = Math.round((tall ? 64 : 160) * k);
  const clean = (t: string) => t.replace(/[{}\\]/g, '').replace(/\s*\n+\s*/g, ' ').trim();
  const events = o.lines
    .filter((l) => clean(l.text) && l.end - l.start > 0.3)
    .map((l) => `Dialogue: 1,${stamp(l.start)},${stamp(l.end)},Cap,,0,0,0,,{\\fad(250,250)}${clean(l.text)}`);
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${o.width}
PlayResY: ${o.height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: Cap,Noto Sans,${size},&H00FFFFFF,&H00FFFFFF,&H96000000,&H8C000000,1,0,0,0,100,100,0,0,1,${Math.max(1, Math.round(3 * k))},${Math.max(1, Math.round(2 * k))},2,${side},${side},${marginV},1

[Events]
Format: Layer,Start,End,Style,Name,Marginl,Marginr,Marginv,Effect,Text
${[...events, ...(o.extra || [])].join('\n')}
`;
}

// ── closing card ────────────────────────────────────────────────────────────────────────

const fit = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const assColour = (hex: string) => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? `&H00${m[3]}${m[2]}${m[1]}&`.toUpperCase() : '&H00FFFFFF&';
};

export interface EndCardInput {
  aspect: Aspect;
  width: number;
  height: number;
  title: string;
  developer?: string;
  contact?: string;
  rera?: string;
  accent: string;
  /** small lines at the bottom: what the footage is, the music credit */
  notes: string[];
  logoFile?: string;
}
export interface CardText { text: string; y: number; size: number; font: 'Playfair Display' | 'Noto Sans'; colour: string; alpha?: number }

/**
 * The closing card: a plain dark picture (with the client's logo if there is one) and the lines of text to put on it.
 * The text is drawn by the subtitle filter with the fonts bundled in /assets/fonts, so it looks the same on every machine.
 * Only what the project's own details say is used: nothing is invented.
 */
export async function renderEndCard(o: EndCardInput, out: string): Promise<CardText[]> {
  const d = designSize(o.aspect);
  const k = o.height / d.height;
  const W = o.width;
  const H = o.height;
  const tall = o.aspect === '9:16';
  const side = (tall ? 64 : 160) * k;
  const top = tall ? 560 * k : 240 * k;
  const texts: CardText[] = [];
  let y = top + (o.logoFile ? 200 * k : 0);
  const title = fit(o.title, 38);
  // Playfair is about half as wide as it is tall; shrink long names so they stay inside the side margins
  const titleSize = Math.min((tall ? 96 : 84) * k, (W - 2 * side) / (0.52 * Math.max(8, title.length)));
  texts.push({ text: title, y, size: titleSize, font: 'Playfair Display', colour: assColour(o.accent) });
  y += titleSize * 1.25;
  const ruleY = y;
  y += 56 * k;
  const small = (tall ? 40 : 34) * k;
  const row = (text: string) => {
    texts.push({ text: fit(text, 60), y, size: Math.min(small, (W - 2 * side) / (0.6 * Math.min(60, text.length + 3))), font: 'Noto Sans', colour: '&H00FFFFFF&' });
    y += small * 1.7;
  };
  if (o.developer) row(`By ${o.developer}`);
  if (o.contact) row(o.contact);
  if (o.rera) row(`RERA: ${o.rera}`);
  const noteSize = 26 * k * (tall ? 1 : 0.9);
  const noteY = tall ? 1500 * k : H - 170 * k;
  o.notes.filter(Boolean).slice(0, 3).forEach((n, i) => texts.push({ text: fit(n, 90), y: noteY + i * noteSize * 1.6, size: noteSize, font: 'Noto Sans', colour: '&H00FFFFFF&', alpha: 0x99 }));

  const rule = `<rect x="${W / 2 - 90 * k}" y="${ruleY}" width="${180 * k}" height="${Math.max(1, 3 * k)}" fill="${o.accent}"/>`;
  let img = sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#0E0E0E"/>${rule}</svg>`));
  if (o.logoFile) {
    const logo = await sharp(o.logoFile).resize(Math.round(520 * k), Math.round(170 * k), { fit: 'inside' }).png().toBuffer();
    const meta = await sharp(logo).metadata();
    img = img.composite([{ input: logo, left: Math.round(W / 2 - (meta.width || 0) / 2), top: Math.round(top - 20 * k) }]);
  }
  await fsp.mkdir(path.dirname(out), { recursive: true });
  await img.png().toFile(out);
  return texts;
}

/** ASS lines that put the card's text on screen between `start` and `end` seconds */
export function cardAssEvents(texts: CardText[], o: { width: number; start: number; end: number }): string[] {
  return texts.map((t) => {
    const alpha = t.alpha !== undefined ? `\\alpha&H${(255 - t.alpha).toString(16).padStart(2, '0').toUpperCase()}&` : '';
    return `Dialogue: 2,${stamp(o.start)},${stamp(o.end)},Cap,,0,0,0,,{\\an8\\pos(${(o.width / 2).toFixed(1)},${t.y.toFixed(1)})\\fn${t.font}\\fs${Math.round(t.size)}\\1c${t.colour}${alpha}\\bord0\\shad0\\fad(300,0)}${t.text.replace(/[{}\\]/g, '')}`;
  });
}
