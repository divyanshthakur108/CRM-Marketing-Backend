import { Router, Request } from 'express';
import { z } from 'zod';
import { validate } from '../../../middleware/validate.js';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { AppError } from '../../../utils/AppError.js';
import { sendSuccess } from '../../../utils/response.js';
import { getTodayGeminiUsage } from '../../videolab/cacheModel.js';
import { guardByProjectOf, guardProjectParam } from '../tenantGuard.js';
import { resolveReelMusic } from '../studio/music.js';
import { CreativeLabProject } from '../model.js';
import { CreativeLabClip } from './model.js';
import {
  CreativeLabTimeline, aiArrange, autoArrange, requestRender, storyboardEstimate, totalSeconds, validateItems,
  type ICreativeLabTimeline, type RawItem,
} from './timeline.js';

/** Timeline composer API. Mounted in the Creative Lab router after the clip routes, so tenant and role checks have run. */
const router = Router();
router.param('id', guardProjectParam);
router.param('timelineId', guardByProjectOf(CreativeLabTimeline as never, 'Timeline'));

const orgOf = async (projectId: string) => (await CreativeLabProject.findById(projectId).select('organizationId').lean())?.organizationId;

async function load(req: Request): Promise<ICreativeLabTimeline> {
  const t = await CreativeLabTimeline.findOne({ _id: req.params.timelineId, projectId: req.params.id });
  if (!t) throw AppError.notFound('Timeline not found');
  return t;
}

/** What the browser sees: the storage path of the video is not sent */
const view = (t: ICreativeLabTimeline, clips?: Map<string, { name: string; thumbnail?: string; duration: number; category: string; status: string; archived: boolean }>) => {
  const o = t.toObject() as unknown as Record<string, any>;
  if (o.output) delete o.output.key;
  if (o.music) delete o.music.key;
  o.seconds = t.items.length ? totalSeconds(t.items, t.transition) : 0;
  if (clips) o.items = o.items.map((i: any) => ({ ...i, clip: clips.get(String(i.clipId)) || null }));
  return o;
};

async function clipMap(items: Array<{ clipId: unknown }>) {
  const rows = await CreativeLabClip.find({ _id: { $in: items.map((i) => i.clipId) } }).select('name thumbnail duration category status archived').lean();
  return new Map(rows.map((c) => [String(c._id), { name: c.name, thumbnail: c.thumbnail, duration: c.duration, category: c.category, status: c.status, archived: c.archived }]));
}

const itemSchema = z.object({ clipId: z.string(), inSec: z.number().optional(), outSec: z.number().optional(), caption: z.string().max(220).optional(), framing: z.enum(['smart', 'center', 'fit']).optional() });
const musicSchema = z.object({ key: z.string(), volume: z.number().min(0).max(1).optional(), startSeconds: z.number().min(0).optional() });
const bodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  items: z.array(itemSchema).min(1).max(30),
  transition: z.enum(['fade', 'cut']).optional(),
  aspect: z.enum(['9:16', '16:9']).optional(),
  endCard: z.boolean().optional(),
  captions: z.boolean().optional(),
  music: musicSchema.nullable().optional(),
});

router.get('/projects/:id/timelines', asyncHandler(async (req, res) => {
  const archived = req.query.status === 'archived';
  const rows = await CreativeLabTimeline.find({ projectId: req.params.id, archived }).sort({ updatedAt: -1 }).limit(50);
  const clips = await clipMap(rows.flatMap((t) => t.items));
  sendSuccess(res, rows.map((t) => view(t, clips)));
}));

router.post('/projects/:id/timelines', validate({ body: bodySchema }), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof bodySchema>;
  const transition = b.transition || 'fade';
  const { items } = await validateItems(req.params.id, b.items as RawItem[], transition);
  const music = b.music ? await resolveReelMusic(b.music) : undefined;
  const t = await CreativeLabTimeline.create({ organizationId: await orgOf(req.params.id), projectId: req.params.id, createdBy: req.user!.userId, name: b.name, items, transition, music, origin: 'manual', aspect: b.aspect || '9:16', endCard: b.endCard ?? true, captions: b.captions ?? true });
  sendSuccess(res, view(t, await clipMap(t.items)), 201);
}));

/** The edit list as plain JSON, to read, copy or keep */
router.get('/projects/:id/timelines/:timelineId', asyncHandler(async (req, res) => {
  const t = await load(req);
  sendSuccess(res, view(t, await clipMap(t.items)));
}));

router.get('/projects/:id/timelines/:timelineId/edit-list', asyncHandler(async (req, res) => {
  const t = await load(req);
  sendSuccess(res, { name: t.name, aspect: t.aspect, transition: t.transition, endCard: t.endCard, captions: t.captions, music: t.music ? { name: t.music.name, volume: t.music.volume, startSeconds: t.music.startSeconds } : null, items: t.items.map((i) => ({ clipId: String(i.clipId), inSec: i.inSec, outSec: i.outSec, caption: i.caption, framing: i.framing || 'smart' })) });
}));

router.put('/projects/:id/timelines/:timelineId', validate({ body: bodySchema }), asyncHandler(async (req, res) => {
  const t = await load(req);
  if (t.status === 'QUEUED' || t.status === 'RENDERING') throw AppError.conflict('This video is being made. Wait for it to finish before changing it.', 'RENDER_ACTIVE');
  const b = req.body as z.infer<typeof bodySchema>;
  const transition = b.transition || t.transition;
  const { items } = await validateItems(req.params.id, b.items as RawItem[], transition);
  t.name = b.name;
  t.items = items as never;
  t.transition = transition;
  if (b.aspect) t.aspect = b.aspect;
  if (b.endCard !== undefined) t.endCard = b.endCard;
  if (b.captions !== undefined) t.captions = b.captions;
  if (b.music !== undefined) t.music = b.music ? await resolveReelMusic(b.music) : undefined;
  // a changed list no longer matches the finished video
  if (t.status === 'DONE' || t.status === 'FAILED') { t.status = 'DRAFT'; t.stage = undefined; t.error = undefined; }
  await t.save();
  sendSuccess(res, view(t, await clipMap(t.items)));
}));

router.post('/projects/:id/timelines/:timelineId/archive', asyncHandler(async (req, res) => {
  const t = await load(req);
  if (t.status === 'QUEUED' || t.status === 'RENDERING') throw AppError.conflict('This video is being made.', 'RENDER_ACTIVE');
  t.archived = true;
  await t.save();
  sendSuccess(res, view(t));
}));
router.post('/projects/:id/timelines/:timelineId/restore', asyncHandler(async (req, res) => {
  const t = await load(req);
  t.archived = false;
  await t.save();
  sendSuccess(res, view(t));
}));

// ── storyboards ───────────────────────────────────────────────────────────────────────

const autoSchema = z.object({ targetSeconds: z.number().min(6).max(90).default(30), name: z.string().trim().max(120).optional(), aspect: z.enum(['9:16', '16:9']).optional() });

/** Free: arranges the property's clips in story order. No AI. */
router.post('/projects/:id/timelines/auto', validate({ body: autoSchema }), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof autoSchema>;
  const clips = await CreativeLabClip.find({ projectId: req.params.id, status: 'READY', archived: { $ne: true } });
  if (!clips.length) throw AppError.badRequest('There are no cut clips yet. Cut clips from an analysed video first.', 'NO_CLIPS');
  const raw = autoArrange(clips, b.targetSeconds);
  const { items } = await validateItems(req.params.id, raw, 'fade');
  const t = await CreativeLabTimeline.create({
    organizationId: await orgOf(req.params.id), projectId: req.params.id, createdBy: req.user!.userId,
    name: b.name || `Auto storyboard ${new Date().toISOString().slice(0, 10)}`, items, origin: 'auto', aspect: b.aspect || '9:16',
    notes: ['Arranged automatically in story order (outside, rooms, extras). No AI was used.'],
  });
  sendSuccess(res, view(t, await clipMap(t.items)), 201);
}));

const aiSchema = z.object({ targetSeconds: z.number().min(6).max(90).default(30), name: z.string().trim().max(120).optional(), approve: z.boolean().optional(), aspect: z.enum(['9:16', '16:9']).optional() });

router.get('/projects/:id/timelines/ai/estimate', asyncHandler(async (req, res) => {
  const clips = await CreativeLabClip.find({ projectId: req.params.id, status: 'READY', archived: { $ne: true } });
  if (!clips.length) throw AppError.badRequest('There are no cut clips yet.', 'NO_CLIPS');
  sendSuccess(res, await storyboardEstimate(clips, Number(req.query.targetSeconds) || 30));
}));

/** Paid: 1 small text request to Gemini, only with approve:true. A bad answer saves nothing from the AI and falls back to the free arrangement. */
router.post('/projects/:id/timelines/ai', validate({ body: aiSchema }), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof aiSchema>;
  const clips = await CreativeLabClip.find({ projectId: req.params.id, status: 'READY', archived: { $ne: true } });
  if (!clips.length) throw AppError.badRequest('There are no cut clips yet.', 'NO_CLIPS');
  const { estimate, usage } = await storyboardEstimate(clips, b.targetSeconds);
  if (!b.approve) throw AppError.badRequest('Approve the estimate first. This sends the clip list (text only) to Gemini: 1 request.', 'APPROVAL_REQUIRED', { estimate, usage });
  if (usage.remaining < 1) throw AppError.conflict(`Today's Gemini limit (${usage.limit}) is used up. Try again tomorrow.`, 'DAILY_LIMIT');
  const notes: string[] = [];
  let raw: RawItem[] = [];
  let origin: 'ai' | 'auto' = 'ai';
  try {
    const ai = await aiArrange(clips, b.targetSeconds);
    notes.push(...ai.problems);
    raw = ai.items;
    if (raw.length) await validateItems(req.params.id, raw, 'fade');
  } catch (err) {
    notes.push(`The AI storyboard could not be used (${(err as Error).message.slice(0, 200)}).`);
    raw = [];
  }
  if (!raw.length) {
    raw = autoArrange(clips, b.targetSeconds);
    origin = 'auto';
    notes.push('The free automatic arrangement was used instead.');
  } else notes.unshift('Arranged by Gemini from the clip descriptions (1 text request). Check the order before making the video.');
  const { items } = await validateItems(req.params.id, raw, 'fade');
  const t = await CreativeLabTimeline.create({
    organizationId: await orgOf(req.params.id), projectId: req.params.id, createdBy: req.user!.userId,
    name: b.name || `${origin === 'ai' ? 'AI' : 'Auto'} storyboard ${new Date().toISOString().slice(0, 10)}`, items, origin, notes, aspect: b.aspect || '9:16',
  });
  sendSuccess(res, view(t, await clipMap(t.items)), 201);
}));

// ── render ────────────────────────────────────────────────────────────────────────────

/** Free (ffmpeg on this server). Returns at once; poll the timeline for progress. */
router.post('/projects/:id/timelines/:timelineId/render', asyncHandler(async (req, res) => {
  const t = await load(req);
  await requestRender(t);
  sendSuccess(res, view((await CreativeLabTimeline.findById(t._id))!, await clipMap(t.items)), 202);
}));

router.get('/projects/:id/usage', asyncHandler(async (_req, res) => {
  const u = await getTodayGeminiUsage();
  sendSuccess(res, { used: u.totalCount, limit: u.limit });
}));

export default router;
