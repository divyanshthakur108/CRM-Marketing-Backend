import express, { Router, Request } from 'express';
import { z } from 'zod';
import { validate } from '../../../middleware/validate.js';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { AppError } from '../../../utils/AppError.js';
import { sendSuccess } from '../../../utils/response.js';
import { CreativeLabProject } from '../model.js';
import { guardByProjectOf, guardProjectParam } from '../tenantGuard.js';
import { CreativeLabJob, CreativeLabSource, type ICreativeLabSource } from './model.js';
import { CHUNK_BYTES, analysisEstimate, beginUpload, completeUpload, requestAnalysis, retrySource, savePart } from './service.js';

/**
 * Clip library: original videos for the selected property (chunked upload, details, free checks, paid analysis
 * after approval). Mounted inside the Creative Lab router, so the tenant and role checks have already run.
 */
const router = Router();
router.param('id', guardProjectParam);
router.param('sourceId', guardByProjectOf(CreativeLabSource as never, 'Source video'));

const rawPart = express.raw({ type: 'application/octet-stream', limit: CHUNK_BYTES + 1024 });

/** The :sourceId must belong to the :id property in the URL, not just to the same client */
async function loadSource(req: Request): Promise<ICreativeLabSource> {
  const source = await CreativeLabSource.findOne({ _id: req.params.sourceId, projectId: req.params.id });
  if (!source) throw AppError.notFound('Source video not found');
  return source;
}

type JobLite = { type: string; status: string; progress: number; stage?: string; error?: string; attempts: number; updatedAt: Date };

async function latestJobs(sourceIds: unknown[]): Promise<Map<string, JobLite & { steps?: unknown[] }>> {
  const jobs = await CreativeLabJob.find({ sourceId: { $in: sourceIds } }).sort({ createdAt: -1 }).lean();
  const map = new Map<string, JobLite & { steps?: unknown[] }>();
  for (const j of jobs) if (!map.has(String(j.sourceId))) map.set(String(j.sourceId), { type: j.type, status: j.status, progress: j.progress, stage: j.stage, error: j.error, attempts: j.attempts, updatedAt: j.updatedAt, steps: j.steps });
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
    sendSuccess(res, sources.map((s) => view(s as never, jobs.get(String(s._id)))));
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

export default router;
