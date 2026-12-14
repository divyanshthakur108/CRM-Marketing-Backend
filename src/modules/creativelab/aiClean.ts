import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { getAIProvider } from '../ai/providers/index.js';
import { assertGeminiAllowance, recordGeminiUsage } from '../videolab/cacheModel.js';
import { CreativeLabAiSpend } from './model.js';

/**
 * AI photo cleaning (paid Gemini image model, behind CREATIVE_LAB_AI_CLEAN): removes clutter and
 * distractions and makes the photo look professionally shot, without changing the property.
 * Fixed signs get their original pixels back, because image models redraw small lettering wrongly.
 */

/** Gemini 3.1 Flash Image, one 2K output (Google price list, checked 2026-12-03) */
export const AI_PHOTO_USD = 0.101;

export type PhotoEdit = (input: { image: Buffer; mimeType: string; prompt: string }) => Promise<Buffer>;
let editorOverride: PhotoEdit | null = null;
/** Tests inject a fake editor */
export function setPhotoEditorOverride(editor: PhotoEdit | null): void {
  editorOverride = editor;
}

export async function aiSpentUsd(): Promise<number> {
  const [row] = await CreativeLabAiSpend.aggregate<{ usd: number }>([{ $group: { _id: null, usd: { $sum: '$usd' } } }]);
  return Math.round((row?.usd || 0) * 1000) / 1000;
}

// Permanent parts of a property: never listed as something to remove, whatever the analysis called them
const PERMANENT = /\b(barrier arm|boom|gate|sign|signboard|signage|board|post|street ?light|lamp|railing|wall|fence|manhole)s?\b/i;

export function buildAiCleanPrompt(clutter: Array<{ what: string; where: string }>): string {
  const listed = clutter.filter((c) => !PERMANENT.test(c.what)).map((c) => `${c.what}${c.where ? ` (${c.where})` : ''}`);
  return [
    'Edit this attached real-estate photograph and return the edited image. It must stay a truthful photo of the same property.',
    'KEEP EXACTLY: camera angle, framing and aspect ratio; every building, wall, window, balcony, railing, roof, door, ceiling, floor and fixture with the same shape, size, count, colour and material; gates, barriers, street lights, signboards and their text; the layout of paths, kerbs, lawns, trees and plants; fitted furniture and appliances.',
    'DO NOT add furniture, plants, decor, people, vehicles or amenities; do not repaint, repair or restyle any surface; do not hide cracks, peeling paint or stains; do not change the view.',
    `REMOVE completely: litter, fallen leaves and debris; loose personal belongings; hanging laundry; overhead and loose wires, cables and hoses; people; parked two-wheelers; movable temporary stands and equipment${listed.length ? `; and these, seen in this photo: ${listed.join('; ')}` : ''}.`,
    'QUALITY: natural realistic light and colour, balanced exposure, accurate white balance, a clean natural sky where sky is visible, crisp sharp detail with no blur, smearing, plastic smoothing or HDR halos.',
    'Fill removed areas with what would naturally be behind them. Output at the highest resolution available.',
  ].join(' ');
}

const geminiEdit: PhotoEdit = async ({ image, mimeType, prompt }) => {
  if (env.NODE_ENV === 'test') throw new Error('The paid image API is not available in tests');
  if (!env.GEMINI_API_KEY) throw new Error('Gemini is not configured on the server (GEMINI_API_KEY)');
  await assertGeminiAllowance();
  await recordGeminiUsage(env.GEMINI_IMAGE_MODEL).catch(() => undefined);
  const res = await new GoogleGenAI({ apiKey: env.GEMINI_API_KEY }).models.generateContent({
    model: env.GEMINI_IMAGE_MODEL,
    contents: [{ role: 'user', parts: [{ inlineData: { data: image.toString('base64'), mimeType } }, { text: prompt }] }],
    config: { imageConfig: { imageSize: '2K' } },
  });
  const data = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
  if (!data) throw new Error('Gemini returned no image (it may have been blocked)');
  return Buffer.from(data, 'base64');
};

type Box = { left: number; top: number; width: number; height: number };

/** Fixed signs in the photo, as pixel boxes in a width×height picture. undefined = could not check. */
async function findSigns(jpeg: Buffer, width: number, height: number): Promise<Box[] | undefined> {
  try {
    const raw = await getAIProvider().generateJson<{ signs?: Array<{ box?: number[] }> }>(
      'Find fixed signboards, nameplates and painted lettering that belong to the property. Ignore anything on vehicles, clothing or movable objects. Reply as JSON {"signs":[{"box":[ymin,xmin,ymax,xmax]}]} with coordinates from 0 to 1000; [] if none.',
      { images: [{ data: jpeg, mimeType: 'image/jpeg' }], feature: 'Clean-up signs' }
    );
    return (raw?.signs || []).slice(0, 12).flatMap((s) => {
      if (!Array.isArray(s.box) || s.box.length !== 4 || !s.box.every((n) => Number.isFinite(n))) return [];
      const [y0, x0, y1, x1] = s.box.map((n) => Math.min(1000, Math.max(0, n)) / 1000);
      const box = { left: Math.round(x0 * width), top: Math.round(y0 * height), width: Math.round((x1 - x0) * width), height: Math.round((y1 - y0) * height) };
      // A very large "sign" would paste most of the original (and its clutter) back
      return box.width >= 8 && box.height >= 8 && box.width * box.height <= width * height * 0.08 ? [box] : [];
    });
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'Creative Lab: could not look for signs');
    return undefined;
  }
}

const SEARCH = 12; // pixels
const MIN_MATCH = 0.8;

/** How well the surroundings of a box still line up, and the colour change between the two pictures there */
function compareRing(a: Buffer, b: Buffer, width: number, outer: Box, inner: Box, dx: number, dy: number): { match: number; shift: number[] } {
  const xs: number[] = [];
  const ys: number[] = [];
  const shift = [0, 0, 0];
  for (let y = outer.top; y < outer.top + outer.height; y++) {
    for (let x = outer.left; x < outer.left + outer.width; x++) {
      if (x >= inner.left && x < inner.left + inner.width && y >= inner.top && y < inner.top + inner.height) continue;
      const i = (y * width + x) * 3;
      const j = ((y + dy) * width + x + dx) * 3;
      xs.push(a[i] + a[i + 1] + a[i + 2]);
      ys.push(b[j] + b[j + 1] + b[j + 2]);
      for (let c = 0; c < 3; c++) shift[c] += b[j + c] - a[i + c];
    }
  }
  const n = xs.length || 1;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let xy = 0;
  let xx = 0;
  let yy = 0;
  for (let i = 0; i < xs.length; i++) {
    xy += (xs[i] - mx) * (ys[i] - my);
    xx += (xs[i] - mx) ** 2;
    yy += (ys[i] - my) ** 2;
  }
  const flat = !dx && !dy && xx / n < 36 && yy / n < 36;
  return { match: flat ? 1 : xy / Math.sqrt(xx * yy || 1), shift: shift.map((s) => s / n) };
}

export async function restoreSigns(original: Buffer, edited: Buffer, width: number, height: number, boxes: Box[]): Promise<{ image: Buffer; restored: number; unsure: number }> {
  const raw = (x: Buffer) => sharp(x).resize(width, height, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const [a, b] = await Promise.all([raw(original), raw(edited)]);
  const out = Buffer.from(b);
  let restored = 0;
  let unsure = 0;
  for (const box of boxes) {
    const grow = (by: number): Box => {
      const left = Math.max(0, box.left - by);
      const top = Math.max(0, box.top - by);
      return { left, top, width: Math.min(width, box.left + box.width + by) - left, height: Math.min(height, box.top + box.height + by) - top };
    };
    const inner = grow(4);
    const outer = grow(4 + Math.max(10, Math.round(Math.min(box.width, box.height) * 0.25)));
    // image models move the picture by a few pixels: find where the surroundings fit best
    let ring = compareRing(a, b, width, outer, inner, 0, 0);
    let at = { dx: 0, dy: 0 };
    for (let dy = Math.max(-SEARCH, -outer.top); dy <= Math.min(SEARCH, height - outer.top - outer.height); dy++) {
      for (let dx = Math.max(-SEARCH, -outer.left); dx <= Math.min(SEARCH, width - outer.left - outer.width); dx++) {
        const next = compareRing(a, b, width, outer, inner, dx, dy);
        if (next.match > ring.match + 0.005) {
          ring = next;
          at = { dx, dy };
        }
      }
    }
    if (ring.match < MIN_MATCH) {
      unsure++;
      continue;
    }
    for (let y = inner.top; y < inner.top + inner.height; y++) {
      for (let x = inner.left; x < inner.left + inner.width; x++) {
        // soft edge so the patch does not show
        const alpha = Math.min(1, (Math.min(x - inner.left, inner.left + inner.width - 1 - x, y - inner.top, inner.top + inner.height - 1 - y) + 1) / 5);
        const i = (y * width + x) * 3;
        const j = ((y + at.dy) * width + x + at.dx) * 3;
        for (let c = 0; c < 3; c++) out[j + c] = Math.round(b[j + c] * (1 - alpha) + Math.min(255, Math.max(0, a[i + c] + ring.shift[c])) * alpha);
      }
    }
    restored++;
  }
  return { image: await sharp(out, { raw: { width, height, channels: 3 } }).png().toBuffer(), restored, unsure };
}

export const sameShape = (a: { width: number; height: number }, b: { width: number; height: number }) => Math.abs(a.width / a.height / (b.width / b.height) - 1) <= 0.04;

/** Puts the original sign lettering back into an AI-edited picture and says what happened */
export async function keepSigns(original: Buffer, edited: Buffer, width: number, height: number): Promise<{ image: Buffer; notes: string[] }> {
  const boxes = await findSigns(original, width, height);
  if (!boxes) return { image: edited, notes: ['Signs could not be checked: check the sign lettering yourself.'] };
  if (!boxes.length) return { image: edited, notes: [] };
  const r = await restoreSigns(original, edited, width, height, boxes);
  const notes: string[] = [];
  if (r.restored) notes.push(`Original lettering put back on ${r.restored} sign${r.restored > 1 ? 's' : ''}.`);
  if (r.unsure) notes.push(`${r.unsure} sign${r.unsure > 1 ? 's' : ''} moved too much to restore: check the sign lettering.`);
  return { image: r.image, notes };
}

/** Cleans one upright JPEG. The cost is recorded as soon as the API returns a picture. */
export async function aiCleanPhoto(input: {
  assetId: string;
  image: Buffer;
  clutter: Array<{ what: string; where: string }>;
}): Promise<{ buffer: Buffer; width: number; height: number; fixes: string[]; costUsd: number }> {
  const spent = await aiSpentUsd();
  if (spent + AI_PHOTO_USD > env.CREATIVE_LAB_AI_BUDGET_USD) {
    throw new Error(`AI spending limit reached ($${spent.toFixed(2)} of $${env.CREATIVE_LAB_AI_BUDGET_USD}). Raise CREATIVE_LAB_AI_BUDGET_USD to continue.`);
  }
  let edited: Buffer;
  try {
    edited = await (editorOverride ?? geminiEdit)({ image: input.image, mimeType: 'image/jpeg', prompt: buildAiCleanPrompt(input.clutter) });
  } catch (err) {
    const message = (err as Error).message || String(err);
    if (/quota|429|RESOURCE_EXHAUSTED|billing|limit: 0/i.test(message)) {
      throw new Error("AI cleaning didn't run: this Gemini key has no image quota. Turn on billing for the key, then clean again.");
    }
    throw new Error(`AI cleaning didn't run: ${message.slice(0, 300)}`);
  }
  await CreativeLabAiSpend.create({ assetId: input.assetId, usd: AI_PHOTO_USD, model: env.GEMINI_IMAGE_MODEL });

  const before = await sharp(input.image).metadata();
  const after = await sharp(edited).metadata();
  const width = after.width!;
  const height = after.height!;
  if (!sameShape({ width, height }, { width: before.width!, height: before.height! })) {
    throw new Error(`The AI changed the framing (${before.width}x${before.height} became ${width}x${height}), so the result was not used. Clean again.`);
  }

  const signed = await keepSigns(input.image, edited, width, height);
  edited = signed.image;
  const notes = ['AI-ENHANCED: clutter removed and light, colour and sky improved by Gemini. Compare carefully before approving.', ...signed.notes];
  return { buffer: await sharp(edited).jpeg({ quality: 93 }).toBuffer(), width, height, fixes: notes, costUsd: AI_PHOTO_USD };
}
