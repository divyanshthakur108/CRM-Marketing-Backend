import express, { Router, Request } from 'express';
import { z } from 'zod';
import { validate } from '../../../middleware/validate.js';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { AppError } from '../../../utils/AppError.js';
import { sendSuccess } from '../../../utils/response.js';
import { CreativeLabProject } from '../model.js';
import { guardByProjectOf, guardProjectParam } from '../tenantGuard.js';
import { CLIP_CATEGORIES, CreativeLabClip, CreativeLabJob, CreativeLabSource, type ICreativeLabClip, type ICreativeLabSource } from './model.js';
import { retrim, retryFailed, startExtraction } from './extract.js';
import { CHUNK_BYTES, analysisEstimate, beginUpload, completeUpload, requestAnalysis, retrySource, savePart } from './service.js';

/**
 * Clip library: original videos for the selected property (chunked upload, details, free checks, paid analysis
 * after approval). Mounted inside the Creative Lab router, so the tenant and role checks have already run.
 */
const router = Router();
router.param('id', guardProjectParam);
router.param('sourceId', guardByProjectOf(CreativeLabSource as never, 'Source video'));
router.param('clipId', guardByProjectOf(CreativeLabClip as never, 'Clip'));

const rawPart = express.raw({ type: 'application/octet-stream', limit: CHUNK_BYTES + 1024 });

/** The :sourceId must belong to the :id property in the URL, not just to the same client */
async function loadSource(req: Request): Promise<ICreativeLabSource> {
  const source = await CreativeLabSource.findOne({ _id: req.params.sourceId, projectId: req.params.id });
  if (!source) throw AppError.notFound('Source video not found');
  return source;
}

/** The :clipId must belong to the :id property in the URL */
async function loadClip(req: Request): Promise<ICreativeLabClip> {
  const clip = await CreativeLabClip.findOne({ _id: req.params.clipId, projectId: req.params.id });
  if (!clip) throw AppError.notFound('Clip not found');
  return clip;
}

const cleanTags = (tags: string[]) => [...new Set(tags.map((t) => t.trim().toLowerCase().replace(/^#/, '').slice(0, 30)).filter(Boolean))].slice(0, 12);

type JobLite = { type: string; status: string; progress: number; stage?: string; error?: string; attempts: number; updatedAt: Date };

async function latestJobs(sourceIds: unknown[]): Promise<Map<string, JobLite & { steps?: unknown[] }>> {
  const jobs = await CreativeLabJob.find({ sourceId: { $in: sourceIds } }).sort({ createdAt: -1 }).lean();
  const map = new Map<string, JobLite & { steps?: unknown[] }>();
  for (const j of jobs) if (!map.has(String(j.sourceId))) map.set(String(j.sourceId), { type: j.type, status: j.status, progress: j.progress, stage: j.stage, error: j.error, attempts: j.attempts, updatedAt: j.updatedAt, steps: j.steps });
  return map;
}

async function clipCounts(sourceIds: unknown[]) {
  const rows = await CreativeLabClip.aggregate<{ _id: { s: unknown; st: string }; n: number }>([
    { $match: { sourceId: { $in: sourceIds }, archived: { $ne: true } } },
    { $group: { _id: { s: '$sourceId', st: '$status' }, n: { $sum: 1 } } },
  ]);
  const map = new Map<string, { total: number; ready: number; failed: number; working: number }>();
  for (const r of rows) {
    const k = String(r._id.s);
    const c = map.get(k) || { total: 0, ready: 0, failed: 0, working: 0 };
    c.total += r.n;
    if (r._id.st === 'READY') c.ready += r.n;
    else if (r._id.st === 'FAILED') c.failed += r.n;
    else c.working += r.n;
    map.set(k, c);
  }
  return map;
}

function view(s: ICreativeLabSource | (Record<string, unknown> & { _id: unknown }), job?: JobLite & { steps?: unknown[] }, detail = false) {
  const o = (typeof (s as ICreativeLabSource).toObject === 'function' ? (s as ICreativeLabSource).toObject() : s) as Record<string, unknown>;
  const prepass = o.prepass as { sceneCuts?: number[]; weak?: unknown[] } | undefined;
  const { rawAiResponse, prepass: _p, receivedParts, ...rest } = o;
  void _p;
  return {
    ...rest,
    receivedParts: Array.isArray(receivedParts) ? receivedParts.length : 0,
    totalParts: Math.max(1, Math.ceil(Number(o.declaredSizeBytes) / Number(o.chunkSize))),
    prepass: prepass ? { sceneCuts: prepass.sceneCuts || [], weak: prepass.weak || [] } : undefined,
    rawAiAvailable: Boolean(rawAiResponse),
    job: job ? { type: job.type, status: job.status, progress: job.progress, stage: job.stage, error: job.error, attempts: job.attempts, ...(detail ? { steps: job.steps } : {}) } : null,
  };
}

// ── upload ──────────────────────────────────────────────────────────────────────

const beginSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  sizeBytes: z.number().int().positive(),
  mimeType: z.string().trim().min(1).max(100),
});

router.post(
  '/projects/:id/sources',
  validate({ body: beginSchema }),
  asyncHandler(async (req, res) => {
    const project = await CreativeLabProject.findById(req.params.id).select('organizationId').lean();
    if (!project) throw AppError.notFound('Project not found');
    const source = await beginUpload(project as never, String(req.user!.userId), req.body);
    sendSuccess(res, view(source), 201);
  })
);

router.put(
  '/projects/:id/sources/:sourceId/parts/:index',
  rawPart,
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    sendSuccess(res, await savePart(source, Number(req.params.index), data));
  })
);

router.get(
  '/projects/:id/sources/:sourceId/upload-status',
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    sendSuccess(res, { status: source.status, chunkSize: source.chunkSize, receivedParts: [...source.receivedParts].sort((a, b) => a - b), totalParts: Math.max(1, Math.ceil(source.declaredSizeBytes / source.chunkSize)) });
  })
);

router.post(
  '/projects/:id/sources/:sourceId/complete',
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    await completeUpload(source);
    sendSuccess(res, view((await CreativeLabSource.findById(source._id))!), 202);
  })
);

// ── read ────────────────────────────────────────────────────────────────────────

router.get(
  '/projects/:id/sources',
  asyncHandler(async (req, res) => {
    const sources = await CreativeLabSource.find({ projectId: req.params.id }).select('-rawAiResponse').sort({ createdAt: -1 }).lean();
    const jobs = await latestJobs(sources.map((s) => s._id));
    const counts = await clipCounts(sources.map((s) => s._id));
    sendSuccess(res, sources.map((s) => ({ ...view(s as never, jobs.get(String(s._id))), clips: counts.get(String(s._id)) || { total: 0, ready: 0, failed: 0, working: 0 } })));
  })
);

router.get(
  '/projects/:id/sources/:sourceId',
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    sendSuccess(res, view(source, (await latestJobs([source._id])).get(String(source._id)), true));
  })
);

/** The answer Gemini gave, exactly as it came back, before our checks */
router.get(
  '/projects/:id/sources/:sourceId/raw-ai',
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    sendSuccess(res, { model: source.aiModel, response: source.rawAiResponse ? JSON.parse(source.rawAiResponse) : null });
  })
);

// ── analysis (paid; needs approval) ───────────────────────────────────────────────────

router.get(
  '/projects/:id/sources/:sourceId/analyse/estimate',
  asyncHandler(async (req, res) => sendSuccess(res, await analysisEstimate(await loadSource(req))))
);

router.post(
  '/projects/:id/sources/:sourceId/analyse',
  validate({ body: z.object({ approve: z.boolean().default(false) }) }),
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    await requestAnalysis(source, req.body.approve === true);
    sendSuccess(res, view((await CreativeLabSource.findById(source._id))!), 202);
  })
);

router.post(
  '/projects/:id/sources/:sourceId/retry',
  validate({ body: z.object({ approve: z.boolean().default(false) }) }),
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    await retrySource(source, req.body.approve === true);
    sendSuccess(res, view((await CreativeLabSource.findById(source._id))!), 202);
  })
);

// ── cutting clips (free, no AI) ───────────────────────────────────────────────────

router.post(
  '/projects/:id/sources/:sourceId/extract',
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    const { created, skipped } = await startExtraction(source);
    sendSuccess(res, { created, alreadyCut: skipped }, 202);
  })
);

router.post(
  '/projects/:id/sources/:sourceId/extract/retry',
  asyncHandler(async (req, res) => {
    const source = await loadSource(req);
    await retryFailed(source._id as never);
    sendSuccess(res, { started: true }, 202);
  })
);

// ── the clip library ──────────────────────────────────────────────────────────────

const clipView = (c: ICreativeLabClip | Record<string, unknown>) => {
  const o = (typeof (c as ICreativeLabClip).toObject === 'function' ? (c as ICreativeLabClip).toObject() : c) as Record<string, unknown>;
  const { key: _k, ...rest } = o;
  void _k;
  return rest;
};

const listQuery = z.object({
  status: z.enum(['active', 'archived', 'all']).default('active'),
  category: z.enum(CLIP_CATEGORIES).optional(),
  tag: z.string().trim().toLowerCase().max(30).optional(),
  sourceId: z.string().length(24).optional(),
  q: z.string().trim().max(80).optional(),
});

router.get(
  '/projects/:id/clips',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof listQuery>;
    const filter: Record<string, unknown> = { projectId: req.params.id };
    if (q.status === 'active') filter.archived = { $ne: true };
    if (q.status === 'archived') filter.archived = true;
    if (q.category) filter.category = q.category;
    if (q.tag) filter.tags = q.tag;
    if (q.sourceId) filter.sourceId = q.sourceId;
    if (q.q) filter.name = { $regex: q.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const clips = await CreativeLabClip.find(filter).sort({ createdAt: -1, start: 1 }).limit(500).lean();
    // what the filters can offer, for the whole property
    const all = await CreativeLabClip.find({ projectId: req.params.id, archived: { $ne: true } }).select('tags category sourceId').lean();
    const tags = [...new Set(all.flatMap((c) => c.tags))].sort();
    sendSuccess(res, { clips: clips.map((c) => clipView(c as never)), facets: { tags, categories: [...new Set(all.map((c) => c.category))] } });
  })
);

router.get(
  '/projects/:id/clips/:clipId',
  asyncHandler(async (req, res) => sendSuccess(res, clipView(await loadClip(req))))
);

const patchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  tags: z.array(z.string().trim().max(30)).max(12).optional(),
  category: z.enum(CLIP_CATEGORIES).optional(),
});

router.patch(
  '/projects/:id/clips/:clipId',
  validate({ body: patchSchema }),
  asyncHandler(async (req, res) => {
    const clip = await loadClip(req);
    const { name, tags, category } = req.body as z.infer<typeof patchSchema>;
    if (name !== undefined) clip.name = name;
    if (tags !== undefined) clip.tags = cleanTags(tags);
    if (category !== undefined) clip.category = category;
    await clip.save();
    sendSuccess(res, clipView(clip));
  })
);

router.put(
  '/projects/:id/clips/:clipId/trim',
  validate({ body: z.object({ start: z.number(), end: z.number() }) }),
  asyncHandler(async (req, res) => {
    const clip = await loadClip(req);
    await retrim(clip, req.body.start, req.body.end);
    sendSuccess(res, clipView((await CreativeLabClip.findById(clip._id))!), 202);
  })
);

router.post(
  '/projects/:id/clips/:clipId/archive',
  asyncHandler(async (req, res) => {
    const clip = await loadClip(req);
    clip.archived = true;
    clip.archivedAt = new Date();
    await clip.save();
    sendSuccess(res, clipView(clip));
  })
);

router.post(
  '/projects/:id/clips/:clipId/restore',
  asyncHandler(async (req, res) => {
    const clip = await loadClip(req);
    clip.archived = false;
    clip.archivedAt = undefined;
    await clip.save();
    sendSuccess(res, clipView(clip));
  })
);

const bulkSchema = z.object({
  ids: z.array(z.string().length(24)).min(1).max(200),
  action: z.enum(['archive', 'restore', 'addTags', 'setCategory']),
  tags: z.array(z.string().trim().max(30)).max(12).optional(),
  category: z.enum(CLIP_CATEGORIES).optional(),
});

router.post(
  '/projects/:id/clips/bulk',
  validate({ body: bulkSchema }),
  asyncHandler(async (req, res) => {
    const b = req.body as z.infer<typeof bulkSchema>;
    const ids = [...new Set(b.ids)];
    // every id must be a clip of THIS property, or nothing is changed
    if ((await CreativeLabClip.countDocuments({ _id: { $in: ids }, projectId: req.params.id })) !== ids.length) throw AppError.notFound('Clip not found');
    if (b.action === 'archive') await CreativeLabClip.updateMany({ _id: { $in: ids } }, { $set: { archived: true, archivedAt: new Date() } });
    else if (b.action === 'restore') await CreativeLabClip.updateMany({ _id: { $in: ids } }, { $set: { archived: false }, $unset: { archivedAt: 1 } });
    else if (b.action === 'addTags') {
      const tags = cleanTags(b.tags || []);
      if (!tags.length) throw AppError.badRequest('Give at least one tag.');
      for (const clip of await CreativeLabClip.find({ _id: { $in: ids } })) {
        clip.tags = cleanTags([...clip.tags, ...tags]);
        await clip.save();
      }
    } else {
      if (!b.category) throw AppError.badRequest('Give a category.');
      await CreativeLabClip.updateMany({ _id: { $in: ids } }, { $set: { category: b.category } });
    }
    sendSuccess(res, { changed: ids.length });
  })
);

export default router;
