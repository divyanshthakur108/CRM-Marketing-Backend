import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import mongoose, { Schema, Document, Types } from 'mongoose';
import { AppError } from '../../../utils/AppError.js';
import { env } from '../../../config/env.js';
import { logger } from '../../../config/logger.js';
import { escapeFilterPath, probeVideoDetails, runFfmpeg } from '../../../utils/ffmpeg.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { getAIProvider } from '../../ai/providers/index.js';
import { getTodayGeminiUsage } from '../../videolab/cacheModel.js';
import { musicTrimArgs } from '../../videolab/ffmpegRenderer.js';
import { CREATIVE_LAB_DB } from '../model.js';
import { tenantFolder } from '../tenantGuard.js';
import { reelAudioGraph, type ReelMusic } from '../studio/music.js';
import { BrandProfile } from '../../../models/BrandProfile.js';
import { Organization } from '../../../models/Organization.js';
import { CreativeLabProject } from '../model.js';
import { factSet } from '../studio/synth.js';
import { CreativeLabClip, type ClipCategory, type ICreativeLabClip } from './model.js';
import { buildCaptionAss, cardAssEvents, coverFilter, designSize, fitGraph, renderEndCard, smartFocus, type Aspect, type CardText, type Framing } from './framing.js';
import { priceOf } from './analysis.js';

/**
 * Phase 3: the timeline composer. A timeline is a plain edit list (JSON): which clips, in what order, and which part
 * of each. It is checked against the clip library, can be made by hand, arranged automatically (free), or
 * arranged by Gemini after approval (1 small text request), and is rendered with ffmpeg as a 9:16 video.
 * Clips are only READ: nothing in the library changes when a timeline is edited or rendered.
 */

const labDb = mongoose.connection.useDb(CREATIVE_LAB_DB, { useCache: true });

export const TIMELINE_ASPECTS = ['9:16', '16:9'] as const;
export const MAX_ITEMS = 30;
export const MIN_ITEM_SECONDS = 1;
export const MAX_TOTAL_SECONDS = 90;
export const MIN_TOTAL_SECONDS = 3;
export const FADE = 0.4;
/** Output frame size and rate. Tests may shrink the size. */
let sizeOverride: { width: number; height: number } | null = null;
export const setTimelineSizeOverride = (s: { width: number; height: number } | null) => { sizeOverride = s; };

export interface TimelineItem {
  clipId: Types.ObjectId;
  /** seconds inside the clip */
  inSec: number;
  outSec: number;
  caption?: string;
  /** smart = crop where the detail is, center = middle, fit = whole picture over a blurred copy */
  framing?: 'smart' | 'center' | 'fit';
}
export type TimelineStatus = 'DRAFT' | 'QUEUED' | 'RENDERING' | 'DONE' | 'FAILED';

export interface ICreativeLabTimeline extends Document {
  organizationId?: Types.ObjectId;
  projectId: Types.ObjectId;
  createdBy: Types.ObjectId;
  name: string;
  aspect: (typeof TIMELINE_ASPECTS)[number];
  origin: 'manual' | 'auto' | 'ai';
  items: TimelineItem[];
  transition: 'fade' | 'cut';
  /** closing card with the property's own details */
  endCard: boolean;
  captions: boolean;
  music?: ReelMusic;
  notes: string[];
  status: TimelineStatus;
  stage?: string;
  progress: number;
  error?: string;
  steps: Array<{ at: Date; name: string; ms?: number; error?: string }>;
  output?: { key: string; url: string; sizeBytes: number; durationSeconds: number; width: number; height: number; fps: number };
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const timelineSchema = new Schema<ICreativeLabTimeline>(
  {
    organizationId: { type: Schema.Types.ObjectId, index: true },
    projectId: { type: Schema.Types.ObjectId, required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true, maxlength: 120 },
    aspect: { type: String, enum: TIMELINE_ASPECTS, default: '9:16' },
    origin: { type: String, enum: ['manual', 'auto', 'ai'], default: 'manual' },
    items: [{ _id: false, clipId: { type: Schema.Types.ObjectId, required: true }, inSec: Number, outSec: Number, caption: String, framing: { type: String, enum: ['smart', 'center', 'fit'] } }],
    transition: { type: String, enum: ['fade', 'cut'], default: 'fade' },
    endCard: { type: Boolean, default: true },
    captions: { type: Boolean, default: true },
    music: { type: Schema.Types.Mixed },
    notes: { type: [String], default: [] },
    status: { type: String, enum: ['DRAFT', 'QUEUED', 'RENDERING', 'DONE', 'FAILED'], default: 'DRAFT' },
    stage: String,
    progress: { type: Number, default: 0 },
    error: String,
    steps: [{ _id: false, at: Date, name: String, ms: Number, error: String }],
    output: { type: Schema.Types.Mixed },
    archived: { type: Boolean, default: false },
  },
  { timestamps: true }
);
timelineSchema.index({ projectId: 1, archived: 1, updatedAt: -1 });

export const CreativeLabTimeline = (labDb.models.CreativeLabTimeline as mongoose.Model<ICreativeLabTimeline>) || labDb.model<ICreativeLabTimeline>('CreativeLabTimeline', timelineSchema);

// ── edit list: checking ─────────────────────────────────────────────────────────────────

const round = (n: number) => Math.round(n * 100) / 100;
export const itemSeconds = (i: Pick<TimelineItem, 'inSec' | 'outSec'>) => round(i.outSec - i.inSec);
/** Length of the finished video: fades overlap the clips */
export function totalSeconds(items: Array<Pick<TimelineItem, 'inSec' | 'outSec'>>, transition: 'fade' | 'cut' = 'fade') {
  const sum = items.reduce((n, i) => n + itemSeconds(i), 0);
  return round(sum - (transition === 'fade' ? Math.max(0, items.length - 1) * FADE : 0));
}

export interface RawItem { clipId: string; inSec?: number; outSec?: number; caption?: string; framing?: 'smart' | 'center' | 'fit' }

/**
 * Checks an edit list against the library. Every clip must belong to THIS property, be cut (READY) and not archived;
 * the part used must lie inside the clip. Missing in/out mean the whole clip.
 */
export async function validateItems(projectId: string | Types.ObjectId, raw: RawItem[], transition: 'fade' | 'cut' = 'fade') {
  if (!Array.isArray(raw) || !raw.length) throw AppError.badRequest('Add at least one clip.', 'TIMELINE_EMPTY');
  if (raw.length > MAX_ITEMS) throw AppError.badRequest(`A timeline can have at most ${MAX_ITEMS} clips.`, 'TIMELINE_TOO_MANY');
  const ids = [...new Set(raw.map((r) => String(r.clipId)))];
  if (ids.some((id) => !Types.ObjectId.isValid(id))) throw AppError.badRequest('One of the clips does not exist.', 'TIMELINE_BAD_CLIP');
  const clips = await CreativeLabClip.find({ _id: { $in: ids }, projectId });
  if (clips.length !== ids.length) throw AppError.badRequest('One of the clips is not part of this property.', 'TIMELINE_BAD_CLIP');
  const byId = new Map(clips.map((c) => [String(c._id), c]));
  const items: TimelineItem[] = raw.map((r, k) => {
    const c = byId.get(String(r.clipId))!;
    if (c.archived) throw AppError.badRequest(`"${c.name}" is archived. Restore it or take it out of the timeline.`, 'TIMELINE_CLIP_ARCHIVED', { index: k });
    if (c.status !== 'READY') throw AppError.badRequest(`"${c.name}" is not cut yet.`, 'TIMELINE_CLIP_NOT_READY', { index: k });
    const inSec = r.inSec === undefined ? 0 : Number(r.inSec);
    const outSec = r.outSec === undefined ? c.duration : Number(r.outSec);
    if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || inSec < 0 || outSec > c.duration + 0.05) {
      throw AppError.badRequest(`The part chosen for "${c.name}" is outside the clip (it is ${c.duration.toFixed(1)} s long).`, 'TIMELINE_BAD_RANGE', { index: k });
    }
    if (outSec - inSec < MIN_ITEM_SECONDS) throw AppError.badRequest(`Use at least ${MIN_ITEM_SECONDS} second of "${c.name}".`, 'TIMELINE_BAD_RANGE', { index: k });
    return { clipId: c._id as Types.ObjectId, inSec: round(inSec), outSec: round(Math.min(outSec, c.duration)), caption: r.caption ? String(r.caption).slice(0, 220) : undefined, framing: r.framing };
  });
  const total = totalSeconds(items, transition);
  if (total > MAX_TOTAL_SECONDS) throw AppError.badRequest(`The video would be ${total.toFixed(0)} s. The longest allowed is ${MAX_TOTAL_SECONDS} s.`, 'TIMELINE_TOO_LONG');
  if (total < MIN_TOTAL_SECONDS) throw AppError.badRequest(`The video would be ${total.toFixed(1)} s. The shortest allowed is ${MIN_TOTAL_SECONDS} s.`, 'TIMELINE_TOO_SHORT');
  return { items, total, clips: byId };
}

// ── storyboard: free automatic arrangement ──────────────────────────────────────────────

/** The order a property is usually shown in: outside, the main rooms, extras, then the area */
export const STORY_ORDER: ClipCategory[] = ['aerial_drone', 'exterior', 'living_room', 'interior', 'kitchen', 'bedroom', 'bathroom', 'balcony_view', 'amenities', 'location', 'construction_progress', 'other'];
const score = (c: Pick<ICreativeLabClip, 'quality' | 'usefulness'>) => c.usefulness * 0.6 + c.quality * 0.4;

/**
 * Arranges clips without AI: one best clip per category in story order first, then the next best ones until the
 * target length is reached. No clip is used twice; clips from one video are not put back to back when another fits.
 */
export function autoArrange(clips: ICreativeLabClip[], targetSeconds: number): RawItem[] {
  const per = Math.max(2.5, Math.min(6, targetSeconds / 6));
  const ready = clips.filter((c) => c.status === 'READY' && !c.archived).sort((a, b) => score(b) - score(a));
  const picked: ICreativeLabClip[] = [];
  const length = () => picked.reduce((n, c) => n + Math.min(c.duration, per), 0) - Math.max(0, picked.length - 1) * FADE;
  for (const cat of STORY_ORDER) {
    const best = ready.find((c) => c.category === cat && !picked.includes(c));
    if (best && length() < targetSeconds) picked.push(best);
  }
  for (const c of ready) if (length() < targetSeconds && !picked.includes(c)) picked.push(c);
  // keep story order; a stable sort keeps the better clip first inside one category
  const rank = (c: ICreativeLabClip) => STORY_ORDER.indexOf(c.category);
  picked.sort((a, b) => rank(a) - rank(b));
  // avoid two clips from the same video in a row where a swap fixes it
  for (let i = 1; i < picked.length - 1; i++) {
    if (String(picked[i].sourceId) === String(picked[i - 1].sourceId) && String(picked[i + 1].sourceId) !== String(picked[i].sourceId) && rank(picked[i + 1]) === rank(picked[i])) {
      [picked[i], picked[i + 1]] = [picked[i + 1], picked[i]];
    }
  }
  return picked.map((c) => ({ clipId: String(c._id), inSec: 0, outSec: round(Math.min(c.duration, per)) }));
}

// ── storyboard: AI (1 small text request, only after approval) ──────────────────────────

const AI_OUTPUT_TOKENS_MAX = 800;
const clipLine = (c: ICreativeLabClip) => `${c._id} | ${c.category} | ${c.duration.toFixed(1)}s | q${c.quality.toFixed(2)} u${c.usefulness.toFixed(2)} | ${c.description}`.slice(0, 260);

export function buildStoryboardPrompt(clips: ICreativeLabClip[], targetSeconds: number): string {
  return `You are a video editor putting together a vertical (9:16) real-estate marketing video of about ${targetSeconds} seconds.
Below are the available clips, one per line: id | category | length | quality and usefulness (0-1) | what it shows.
Choose and order clips to tell a clear story: start with the strongest outside or opening shot, move through the main rooms, finish on a view or amenity.
Rules:
- Use only the ids listed. Use each id at most once. Do not invent clips.
- "seconds" is how long to show the clip, between 1 and the clip's length.
- Stay close to ${targetSeconds} seconds in total.
Reply with JSON only: {"order":[{"id":"<clip id>","seconds":<number>}]}

CLIPS:
${clips.map(clipLine).join('\n')}`;
}

export async function storyboardEstimate(clips: ICreativeLabClip[], targetSeconds: number) {
  const promptTokens = Math.ceil(buildStoryboardPrompt(clips, targetSeconds).length / 4);
  const usage = await getTodayGeminiUsage();
  return {
    estimate: { requests: 1, model: env.GEMINI_TEXT_MODEL, clips: clips.length, promptTokens, outputTokensMax: AI_OUTPUT_TOKENS_MAX, price: priceOf(promptTokens, AI_OUTPUT_TOKENS_MAX), note: 'Text only: no video is sent.' },
    usage: { used: usage.totalCount, limit: usage.limit, remaining: Math.max(0, usage.limit - usage.totalCount) },
  };
}

/** Keeps only ids that were offered, each once, with seconds inside the clip. Returns what was wrong, in plain words. */
export function parseStoryboard(raw: unknown, offered: ICreativeLabClip[]): { items: RawItem[]; problems: string[] } {
  const problems: string[] = [];
  const byId = new Map(offered.map((c) => [String(c._id), c]));
  const list = (raw as { order?: unknown })?.order;
  if (!Array.isArray(list)) return { items: [], problems: ['The AI answer had no "order" list.'] };
  const seen = new Set<string>();
  const items: RawItem[] = [];
  for (const row of list as Array<{ id?: unknown; seconds?: unknown }>) {
    const id = String(row?.id ?? '');
    const clip = byId.get(id);
    if (!clip) { problems.push(`The AI named a clip that does not exist (${id.slice(0, 24) || 'no id'}); it was left out.`); continue; }
    if (seen.has(id)) { problems.push(`The AI used "${clip.name}" twice; the second use was left out.`); continue; }
    seen.add(id);
    const s = Number(row.seconds);
    const secs = Number.isFinite(s) ? Math.min(clip.duration, Math.max(MIN_ITEM_SECONDS, s)) : Math.min(clip.duration, 4);
    items.push({ clipId: id, inSec: 0, outSec: round(secs) });
  }
  return { items, problems };
}

export async function aiArrange(clips: ICreativeLabClip[], targetSeconds: number) {
  const raw = await getAIProvider().generateJson<unknown>(buildStoryboardPrompt(clips, targetSeconds), { feature: 'Creative Lab clip storyboard' });
  return { raw, ...parseStoryboard(raw, clips) };
}

// ── render: 9:16 or 16:9, ffmpeg only ───────────────────────────────────────────────────

const OUT_FPS = 30;
export const END_CARD_SECONDS = 3.5;

/** Pixel size of the video. Tests may shrink it; the shape stays the same. */
export function outputSize(aspect: Aspect) {
  if (sizeOverride) return aspect === '9:16' ? { ...sizeOverride } : { width: sizeOverride.height, height: sizeOverride.width };
  return designSize(aspect);
}

export interface GraphItem {
  inSec: number;
  outSec: number;
  srcW?: number;
  srcH?: number;
  framing?: Framing;
  /** 0 to 1, from smartFocus */
  focusX?: number;
  /** the closing card: a still picture shown for outSec seconds */
  card?: boolean;
}

/** ffmpeg graph: every clip is framed to fill (or fit) the frame, then joined with soft fades. Pure, so tests can check it. */
export function buildVideoGraph(items: GraphItem[], o: { width: number; height: number; transition: 'fade' | 'cut' }): { graph: string[]; label: string; total: number; starts: number[] } {
  const graph: string[] = [];
  const { width: W, height: H } = o;
  items.forEach((it, i) => {
    const tail = `setsar=1,fps=${OUT_FPS},format=yuv420p`;
    if (it.card) {
      graph.push(`[${i}:v]scale=${W}:${H},trim=duration=${it.outSec.toFixed(3)},setpts=PTS-STARTPTS,${tail}[v${i}]`);
      return;
    }
    const cut = `[${i}:v]trim=start=${it.inSec.toFixed(3)}:end=${it.outSec.toFixed(3)},setpts=PTS-STARTPTS`;
    if (it.framing === 'fit') {
      graph.push(`${cut}[f${i}]`, ...fitGraph(`f${i}`, `g${i}`, W, H), `[g${i}]${tail}[v${i}]`);
    } else {
      graph.push(`${cut},${coverFilter({ srcW: it.srcW, srcH: it.srcH, W, H, framing: it.framing || 'smart', focusX: it.focusX })},${tail}[v${i}]`);
    }
  });
  const len = (i: GraphItem) => itemSeconds(i);
  const starts: number[] = [];
  let acc = 0;
  items.forEach((it, i) => { starts.push(round(acc)); acc += len(it) - (o.transition === 'fade' && i < items.length - 1 ? FADE : 0); });
  if (items.length === 1) return { graph, label: 'v0', total: len(items[0]), starts };
  if (o.transition === 'cut') {
    graph.push(`${items.map((_, i) => `[v${i}]`).join('')}concat=n=${items.length}:v=1:a=0[vout]`);
    return { graph, label: 'vout', total: totalSeconds(items, 'cut'), starts };
  }
  let last = 'v0';
  let run = len(items[0]);
  for (let i = 1; i < items.length; i++) {
    const out = i === items.length - 1 ? 'vout' : `x${i}`;
    graph.push(`[${last}][v${i}]xfade=transition=fade:duration=${FADE}:offset=${(run - FADE).toFixed(3)}[${out}]`);
    run += len(items[i]) - FADE;
    last = out;
  }
  return { graph, label: 'vout', total: round(run), starts };
}

let chain: Promise<void> = Promise.resolve();
export const waitForRenders = () => chain;

export async function requestRender(timeline: ICreativeLabTimeline) {
  if (timeline.status === 'QUEUED' || timeline.status === 'RENDERING') throw AppError.conflict('This video is already being made.', 'RENDER_ACTIVE');
  if (await CreativeLabTimeline.exists({ projectId: timeline.projectId, status: { $in: ['QUEUED', 'RENDERING'] } })) {
    throw AppError.conflict('Another video of this property is being made. Wait for it to finish.', 'RENDER_BUSY');
  }
  await validateItems(timeline.projectId, timeline.items.map(toRaw), timeline.transition);
  await CreativeLabTimeline.updateOne({ _id: timeline._id }, { $set: { status: 'QUEUED', stage: 'Waiting', progress: 0, steps: [] }, $unset: { error: 1 } });
  chain = chain.then(() => render(String(timeline._id))).catch(() => undefined);
}

const toRaw = (i: TimelineItem): RawItem => ({ clipId: String(i.clipId), inSec: i.inSec, outSec: i.outSec, caption: i.caption, framing: i.framing });

async function render(id: string) {
  const doc = await CreativeLabTimeline.findById(id);
  if (!doc || doc.status !== 'QUEUED') return;
  const work = path.join(os.tmpdir(), `lab-timeline-${crypto.randomUUID()}`);
  const log = async (name: string, started: number, progress: number) => {
    doc.steps.push({ at: new Date(), name, ms: Date.now() - started });
    doc.stage = name;
    doc.progress = progress;
    doc.status = 'RENDERING';
    await doc.save();
  };
  let outAbs: string | undefined;
  try {
    await fsp.mkdir(work, { recursive: true });
    let t = Date.now();
    // checked again now: a clip may have been archived or cut again since the list was saved
    const { items, clips } = await validateItems(doc.projectId, doc.items.map(toRaw), doc.transition);
    await log('Checked the clips', t, 5);

    const aspect = doc.aspect as Aspect;
    const { width: W, height: H } = outputSize(aspect);
    const notes: string[] = [];
    const inputs: string[] = [];
    const gItems: GraphItem[] = [];
    t = Date.now();
    for (const [k, it] of items.entries()) {
      const c = clips.get(String(it.clipId))!;
      const file = await defaultStorage.ensureLocal(c.key!);
      inputs.push('-i', file);
      const framing = (it.framing || 'smart') as Framing;
      let focusX: number | undefined;
      if (framing === 'smart' && c.width && c.height) focusX = await smartFocus(file, it.inSec, it.outSec, c.width, c.height, W, H, work).catch(() => 0.5);
      gItems.push({ inSec: it.inSec, outSec: it.outSec, srcW: c.width, srcH: c.height, framing, focusX });
      if (framing === 'fit') notes.push(`Clip ${k + 1} is shown whole over a blurred copy of itself.`);
    }
    await log('Chose how to frame each clip', t, 15);

    // closing card: only what the property's own details say
    let cardInput: GraphItem | undefined;
    let cardTexts: CardText[] = [];
    if (doc.endCard) {
      t = Date.now();
      const project = await CreativeLabProject.findById(doc.projectId);
      const plain = (project?.toObject() || {}) as { brief?: Record<string, unknown>; brand?: { logoKey?: string }; name?: string };
      const facts = factSet(plain);
      const orgId = doc.organizationId;
      const brand = orgId ? await BrandProfile.findOne({ organizationId: orgId }).select('accentColor').lean() : null;
      const company = orgId ? (await Organization.findById(orgId).select('name').lean())?.name : undefined;
      const accent = /^#[0-9a-f]{6}$/i.test(brand?.accentColor || '') ? brand!.accentColor! : '#E0B44D';
      const logoFile = plain.brand?.logoKey ? await defaultStorage.ensureLocal(plain.brand.logoKey).catch(() => undefined) : undefined;
      const card = path.join(work, 'endcard.png');
      cardTexts = await renderEndCard(
        {
          aspect, width: W, height: H, accent, logoFile,
          title: facts.name || plain.name || doc.name,
          developer: facts.developer || company,
          contact: facts.contact,
          rera: facts.rera,
          notes: ['Real property footage', ...(doc.music?.credit ? [doc.music.credit] : [])],
        },
        card
      );
      inputs.push('-loop', '1', '-framerate', String(OUT_FPS), '-t', String(END_CARD_SECONDS), '-i', card);
      cardInput = { inSec: 0, outSec: END_CARD_SECONDS, card: true };
      gItems.push(cardInput);
      await log('Made the closing card', t, 25);
    }

    const { graph, label, total, starts } = buildVideoGraph(gItems, { width: W, height: H, transition: doc.transition });
    let n = gItems.length;
    let finalLabel = label;

    // captions: above the bottom UI zone, one per clip, not on the closing card
    const lines = items.map((it, i) => ({ text: it.caption || '', start: starts[i] + 0.3, end: starts[i] + itemSeconds(it) - (i < gItems.length - 1 && doc.transition === 'fade' ? FADE : 0) - 0.2 })).filter((l) => l.text.trim());
    const showCaptions = doc.captions && lines.length > 0;
    const cardEvents = cardInput ? cardAssEvents(cardTexts, { width: W, start: starts.at(-1)! + 0.2, end: total }) : [];
    if (showCaptions || cardEvents.length) {
      const ass = path.join(work, 'captions.ass');
      await fsp.writeFile(ass, buildCaptionAss({ aspect, width: W, height: H, lines: showCaptions ? lines : [], extra: cardEvents }), 'utf8');
      graph.push(`[${label}]ass=filename='${escapeFilterPath(ass)}':fontsdir='${escapeFilterPath(path.resolve(process.cwd(), 'assets', 'fonts'))}'[vcap]`);
      finalLabel = 'vcap';
      if (showCaptions) notes.push(`${lines.length} caption${lines.length === 1 ? '' : 's'} added.`);
    }

    const audio: string[] = [];
    let map = ['-an'];
    if (doc.music?.key) {
      t = Date.now();
      const trimmed = path.join(work, 'music.wav');
      await runFfmpeg(musicTrimArgs(await defaultStorage.ensureLocal(doc.music.key), doc.music.startSeconds, trimmed));
      inputs.push('-stream_loop', '-1', '-i', trimmed);
      audio.push(...reelAudioGraph({ musicInput: n++, volume: doc.music.volume, total }));
      map = ['-map', '[a]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000'];
      await log('Prepared the music', t, 35);
    }

    t = Date.now();
    const key = `${tenantFolder(doc.organizationId, 'timelines')}/${crypto.randomUUID()}.mp4`;
    outAbs = defaultStorage.getAbsolutePath(key);
    await fsp.mkdir(path.dirname(outAbs), { recursive: true });
    await runFfmpeg(
      ['-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', [...graph, ...audio].join(';'), '-map', `[${finalLabel}]`, ...map,
        '-t', total.toFixed(3), '-r', String(OUT_FPS), '-c:v', 'libx264', '-profile:v', 'high', '-crf', '17', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outAbs],
      20 * 60 * 1000
    );
    await log('Rendered the video', t, 85);

    t = Date.now();
    const d = await probeVideoDetails(outAbs);
    if (Math.abs(d.durationSeconds - total) > 0.5) throw new Error(`The video is ${d.durationSeconds.toFixed(1)} s long but ${total.toFixed(1)} s was expected.`);
    if (d.width !== W || d.height !== H) throw new Error(`The video is ${d.width}×${d.height} but ${W}×${H} was expected.`);
    await defaultStorage.persist(key);
    doc.output = { key, url: defaultStorage.getUrl(key), sizeBytes: (await fsp.stat(outAbs)).size, durationSeconds: round(d.durationSeconds), width: d.width, height: d.height, fps: d.fps };
    doc.notes = [
      ...(doc.notes || []).filter((x) => /^(Arranged|The AI|The free)/.test(x)),
      ...notes,
      ...(doc.endCard ? ['A closing card with the property details was added.'] : []),
      ...(doc.music ? [`Music: ${doc.music.name}.${doc.music.credit ? ` ${doc.music.credit}` : ''}`] : ['No music.']),
      'The sound of the clips is not used.',
    ];
    await log('Checked and saved', t, 100);
    doc.status = 'DONE';
    doc.stage = 'Done';
    doc.error = undefined;
    await doc.save();
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 800);
    logger.warn({ err: message, id }, 'Creative Lab: timeline render failed');
    if (outAbs) await fsp.rm(outAbs, { force: true }).catch(() => undefined);
    doc.steps.push({ at: new Date(), name: 'Failed', error: message });
    doc.status = 'FAILED';
    doc.stage = 'Failed';
    doc.error = message;
    await doc.save().catch(() => undefined);
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Renders left "working" by a restart are marked failed so the page does not wait forever. Free, so just press render again. */
export async function markStaleRenders(projectId?: string) {
  const filter: Record<string, unknown> = { status: { $in: ['QUEUED', 'RENDERING'] } };
  if (projectId) filter.projectId = projectId;
  const r = await CreativeLabTimeline.updateMany(filter, { $set: { status: 'FAILED', stage: 'Failed', error: 'The server restarted while this video was being made. Nothing was lost. Press "Make video" again.' } });
  return r.modifiedCount;
}

