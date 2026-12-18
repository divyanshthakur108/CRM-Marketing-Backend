import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authorize } from '../../../middleware/authorize.js';
import { AuditLog } from '../../../models/AuditLog.js';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendSuccess } from '../../../utils/response.js';
import { AppError } from '../../../utils/AppError.js';
import { reelPublishingService } from './reelPublishingService.js';

const publishSchema = z.object({
  mediaId: z.string().trim().length(24).optional(),
  /** Developer/testing only; the app sends mediaId */
  sourceKey: z.string().trim().min(1).max(500).optional(),
  caption: z.string().trim().max(2200).default(''),
  title: z.string().trim().max(255).optional(),
  asDraft: z.boolean().default(false),
  isAiGenerated: z.boolean().default(false),
  confirmPublish: z.literal(true, { message: 'You must approve publishing this video' }),
});

function orgOf(req: Request): string {
  const orgId = req.organizationId;
  if (!orgId) throw AppError.badRequest('Organization context is required');
  return orgId;
}

/** Mounted under /api/v1/meta (authenticate + resolveTenant already applied) */
export const reelRouter = Router();

reelRouter.post(
  '/reels',
  authorize('social:publish'),
  asyncHandler(async (req: Request, res: Response) => {
    const body = publishSchema.parse(req.body);
    const { record } = await reelPublishingService.publishReel(orgOf(req), req.user?.userId, body);
    await AuditLog.create({ organizationId: orgOf(req), userId: req.user?.userId, userEmail: req.user?.email, action: 'REEL_PUBLISH_DIRECT', resourceType: 'ReelPublication', resourceId: String(record._id), details: {} });
    return sendSuccess(res, publicView(record), 202, { message: 'Reel upload started' });
  })
);

reelRouter.get(
  '/reels/candidates',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => {
    return sendSuccess(res, await reelPublishingService.listCandidates(orgOf(req)));
  })
);

reelRouter.post(
  '/reels/:id/retry',
  authorize('social:publish'),
  asyncHandler(async (req: Request, res: Response) => {
    const { record } = await reelPublishingService.retry(orgOf(req), req.params.id);
    return sendSuccess(res, publicView(record), 202, { message: 'Retry started' });
  })
);

reelRouter.get(
  '/reels',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => {
    const items = await reelPublishingService.list(orgOf(req));
    return sendSuccess(res, items.map(publicView));
  })
);

reelRouter.get(
  '/reels/:id',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => {
    const record = await reelPublishingService.refreshStatus(orgOf(req), req.params.id);
    return sendSuccess(res, publicView(record));
  })
);

function publicView(r: {
  _id: unknown; state: string; mode: string; videoId?: string; publishStatus?: string; postUrl?: string;
  errorMessage?: string; failedStep?: string; mediaId?: unknown; asDraft?: boolean; title?: string; caption: string; createdAt: Date; publishedAt?: Date;
}) {
  return {
    id: String(r._id),
    state: r.state,
    mode: r.mode,
    videoId: r.videoId,
    publishStatus: r.publishStatus,
    postUrl: r.postUrl,
    errorMessage: r.errorMessage,
    failedStep: r.failedStep,
    mediaId: r.mediaId ? String(r.mediaId) : undefined,
    asDraft: r.asDraft,
    title: r.title,
    caption: r.caption,
    createdAt: r.createdAt,
    publishedAt: r.publishedAt,
  };
}
