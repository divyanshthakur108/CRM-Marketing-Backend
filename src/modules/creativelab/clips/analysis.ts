import { env } from '../../../config/env.js';
import { CLIP_CATEGORIES, type ClipCategory, type ISourceMoment, type PrepassReport } from './model.js';

/** Rules for turning Gemini's answer about a long video into moments we can trust */

export const MIN_MOMENT_SECONDS = 2;
export const TARGET_MIN_SECONDS = 5;
export const TARGET_MAX_SECONDS = 15;
/** a boundary this close to a detected cut moves onto the cut */
export const SNAP_SECONDS = 0.6;

const CATEGORY_HELP: Record<ClipCategory, string> = {
  exterior: 'building outside, facade, entrance, gate, street view of the property',
  interior: 'inside, but not a specific room below (lobby, corridor, staircase, lift)',
  living_room: 'living or drawing room, dining area',
  bedroom: 'bedroom, wardrobe',
  kitchen: 'kitchen',
  bathroom: 'bathroom, toilet',
  balcony_view: 'balcony, terrace, window view',
  amenities: 'pool, gym, clubhouse, park, play area, parking, security, lifts',
  construction_progress: 'work in progress, scaffolding, bare structure',
  location: 'neighbourhood, roads, shops, schools, landmarks nearby',
  aerial_drone: 'shot from above or from a drone',
  other: 'anything else that does not fit',
};

export function buildMomentsPrompt(o: { seconds: number; sceneCuts: number[]; weak: PrepassReport['weak'] }): string {
  const cuts = o.sceneCuts.length ? o.sceneCuts.map((t) => t.toFixed(1)).join(', ') : 'none found';
  const weak = o.weak.length ? o.weak.map((w) => `${w.start}-${w.end}s (${w.reason})`).join('; ') : 'none found';
  return `You are a video editor choosing the best moments of raw real-estate footage for marketing videos.
The video is ${o.seconds.toFixed(1)} seconds long and has no sound. Every time you give is in SECONDS from the start of this video.

Hard shot cuts found by software (seconds): ${cuts}.
Stretches software found weak (blurry, shaky or dark): ${weak}.

Find each moment that shows ONE meaningful thing, ${TARGET_MIN_SECONDS} to ${TARGET_MAX_SECONDS} seconds long. Prefer a moment that starts and ends on a shot cut.
Skip: repeated views of the same thing (keep only the best one), blurry, shaky or very dark footage, the floor or ceiling alone, hands, people's faces up close, and anything that shows nothing useful.
Describe only what you can SEE. Do not guess the name, price, size or location of the property.

Categories (use exactly one id for each moment):
${CLIP_CATEGORIES.map((c) => `- ${c}: ${CATEGORY_HELP[c]}`).join('\n')}

Return JSON only:
{"moments":[{"start":number,"end":number,"description":"one plain sentence of what is visible","category":"<category id>","tags":["short","lowercase","words"],"quality":0-1,"usefulness":0-1}]}
"quality" is picture quality (sharp, steady, well lit, well framed). "usefulness" is how good the moment is for marketing the property.
Give between 4 and 20 moments, in time order.`;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const clamp01 = (n: number | null, fallback = 0.5) => (n === null ? fallback : Math.max(0, Math.min(1, n > 1 && n <= 10 ? n / 10 : n)));
const round2 = (n: number) => Math.round(n * 100) / 100;

const nearestCut = (t: number, cuts: number[]) =>
  cuts.reduce<number | null>((best, c) => (Math.abs(c - t) <= SNAP_SECONDS && (best === null || Math.abs(c - t) < Math.abs(best - t)) ? c : best), null);

/** how much of [a,b] lies inside the weak stretches, and the main reason */
function weakShare(a: number, b: number, weak: PrepassReport['weak']): { share: number; reason?: string } {
  let covered = 0;
  const reasons = new Map<string, number>();
  for (const w of weak) {
    const o = Math.max(0, Math.min(b, w.end) - Math.max(a, w.start));
    covered += o;
    if (o) reasons.set(w.reason, (reasons.get(w.reason) || 0) + o);
  }
  const top = [...reasons.entries()].sort((x, y) => y[1] - x[1])[0];
  return { share: b > a ? covered / (b - a) : 0, reason: top?.[0] };
}

const overlap = (a: ISourceMoment, b: ISourceMoment) => {
  const o = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
  return o / Math.min(a.end - a.start, b.end - b.start);
};

export interface ValidationResult {
  moments: ISourceMoment[];
  warnings: string[];
}

/**
 * Checks everything the AI said. A moment that fails a rule is KEPT in the list but marked `dropped` with the reason,
 * so the user can see what was left out and why. Only usable ones (`!dropped`) become clips later.
 */
export function validateMoments(raw: unknown, o: { duration: number; analyzedSeconds: number; sceneCuts: number[]; weak: PrepassReport['weak'] }): ValidationResult {
  const warnings: string[] = [];
  const list = (raw as { moments?: unknown })?.moments;
  if (!Array.isArray(list)) return { moments: [], warnings: ['The AI answer had no list of moments.'] };
  const limit = Math.min(o.duration, o.analyzedSeconds);
  const out: ISourceMoment[] = [];

  for (const item of list.slice(0, 60)) {
    const m = (item ?? {}) as Record<string, unknown>;
    let start = num(m.start);
    let end = num(m.end);
    const description = typeof m.description === 'string' ? m.description.trim().slice(0, 300) : '';
    const category = CLIP_CATEGORIES.includes(m.category as ClipCategory) ? (m.category as ClipCategory) : 'other';
    const tags = Array.isArray(m.tags)
      ? [...new Set(m.tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 8)
      : [];
    const base = { description, category, tags, quality: clamp01(num(m.quality)), usefulness: clamp01(num(m.usefulness)) };

    if (start === null || end === null) {
      warnings.push('A moment without usable times was ignored.');
      continue;
    }
    // times must fall inside the video
    if (start < 0 || end > limit + 0.5) {
      warnings.push(`Times ${start}-${end}s were outside the video (${limit.toFixed(1)}s) and were trimmed.`);
      start = Math.max(0, start);
      end = Math.min(limit, end);
    }
    if (!(start < end)) {
      out.push({ ...base, start: round2(Math.max(0, start)), end: round2(Math.max(0, end)), duration: 0, dropped: true, note: 'The start time was not before the end time.' });
      continue;
    }
    // snap to the nearest detected cut
    let snapped = false;
    const s = nearestCut(start, o.sceneCuts);
    const e = nearestCut(end, o.sceneCuts);
    if (s !== null && s !== start) { start = s; snapped = true; }
    if (e !== null && e !== end) { end = e; snapped = true; }
    if (!(start < end)) { start = num(m.start)!; end = num(m.end)!; snapped = false; }
    let note: string | undefined;
    if (end - start > TARGET_MAX_SECONDS) {
      end = start + TARGET_MAX_SECONDS;
      snapped = false;
      note = `Longer than ${TARGET_MAX_SECONDS}s, so only the first ${TARGET_MAX_SECONDS}s are kept.`;
    }
    const moment: ISourceMoment = { ...base, start: round2(start), end: round2(end), duration: round2(end - start), snapped, note };
    if (moment.duration < MIN_MOMENT_SECONDS) {
      moment.dropped = true;
      moment.note = `Shorter than ${MIN_MOMENT_SECONDS}s.`;
    } else {
      const w = weakShare(moment.start, moment.end, o.weak);
      if (w.share > 0.5) {
        moment.dropped = true;
        moment.note = `Mostly ${w.reason} footage.`;
      }
    }
    out.push(moment);
  }

  out.sort((a, b) => a.start - b.start);
  // near-duplicates: a moment that mostly overlaps a better one is dropped
  for (let i = 0; i < out.length; i++) {
    for (let j = 0; j < i; j++) {
      if (out[i].dropped || out[j].dropped) continue;
      const same = overlap(out[i], out[j]) > 0.5 || (out[i].category === out[j].category && out[i].description && out[i].description.toLowerCase() === out[j].description.toLowerCase());
      if (!same) continue;
      const loser = out[i].usefulness + out[i].quality <= out[j].usefulness + out[j].quality ? out[i] : out[j];
      loser.dropped = true;
      loser.note = 'Same view as another moment, which was kept.';
    }
  }
  if (!out.some((m) => !m.dropped)) warnings.push('No usable moments were found in this video.');
  return { moments: out, warnings };
}

/** What the user is shown and must approve before any paid request */
export interface AnalysisEstimate {
  requests: number;
  model: string;
  secondsSent: number;
  videoTokens: number;
  promptTokens: number;
  outputTokensMax: number;
  totalTokens: number;
  /** Dollars: input is exact for the tokens above, output is the most it can be. null when the price of this model is not known */
  price: { inputUsd: number; outputMaxUsd: number; totalMaxUsd: number; perMillionInput: number; perMillionOutput: number; source: string } | null;
  note: string;
}

/** Gemini API standard paid tier, USD per million tokens (Google's pricing page, read 2026-12-14). Video costs the same as text. */
const KNOWN_PRICES: Record<string, { input: number; output: number }> = { 'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 } };

const VIDEO_TOKENS_PER_SECOND = 263; // Google's published rate for video frames at default resolution

/** Dollars for a request of this size on the current model; null when the model's price is not known */
export function priceOf(inputTokens: number, outputTokensMax: number) {
  const p = KNOWN_PRICES[env.GEMINI_TEXT_MODEL];
  if (!p) return null;
  const inputUsd = (inputTokens * p.input) / 1e6;
  const outputMaxUsd = (outputTokensMax * p.output) / 1e6;
  return { inputUsd: Math.round(inputUsd * 1e5) / 1e5, outputMaxUsd: Math.round(outputMaxUsd * 1e5) / 1e5, totalMaxUsd: Math.round((inputUsd + outputMaxUsd) * 1e5) / 1e5, perMillionInput: p.input, perMillionOutput: p.output, source: 'Google Gemini API pricing page, standard paid tier' };
}

export function estimateAnalysis(durationSeconds: number): AnalysisEstimate {
  const secondsSent = Math.min(durationSeconds, 600);
  const videoTokens = Math.round(secondsSent * VIDEO_TOKENS_PER_SECOND);
  const promptTokens = 900;
  const outputTokensMax = 3000;
  const p = KNOWN_PRICES[env.GEMINI_TEXT_MODEL];
  const inputUsd = p ? ((videoTokens + promptTokens) * p.input) / 1e6 : 0;
  const outputMaxUsd = p ? (outputTokensMax * p.output) / 1e6 : 0;
  return {
    requests: 1,
    model: env.GEMINI_TEXT_MODEL,
    secondsSent: Math.round(secondsSent * 10) / 10,
    videoTokens,
    promptTokens,
    outputTokensMax,
    totalTokens: videoTokens + promptTokens + outputTokensMax,
    price: p
      ? { inputUsd: Math.round(inputUsd * 1e4) / 1e4, outputMaxUsd: Math.round(outputMaxUsd * 1e4) / 1e4, totalMaxUsd: Math.round((inputUsd + outputMaxUsd) * 1e4) / 1e4, perMillionInput: p.input, perMillionOutput: p.output, source: 'Google Gemini API pricing page, standard paid tier' }
      : null,
    note:
      durationSeconds > 600
        ? 'Only the first 10 minutes are analysed. A small low-resolution copy without sound is sent, never the original.'
        : 'A small low-resolution copy without sound is sent, never the original.',
  };
}
