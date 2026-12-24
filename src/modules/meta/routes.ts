import { Router, Request, Response } from 'express';
import { metaController } from './controller.js';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { authorize } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { reelRouter } from './reels/reelRoutes.js';
import { adsRouter } from './adsRoutes.js';
import { leadAdsSubscriptionService } from './leadAdsSubscription.js';
import { AuditLog } from '../../models/AuditLog.js';
import { sendSuccess } from '../../utils/response.js';
import { AppError } from '../../utils/AppError.js';

const router = Router();

router.use(authenticate);
router.use(resolveTenant);

router.get(
  '/connect-url',
  authorize('social:connect'),
  asyncHandler((req: Request, res: Response) => metaController.getConnectUrl(req, res))
);

router.post(
  '/callback',
  authorize('social:connect'),
  asyncHandler((req: Request, res: Response) => metaController.handleCallback(req, res))
);

router.post(
  '/select-page',
  authorize('social:connect'),
  asyncHandler((req: Request, res: Response) => metaController.selectPage(req, res))
);

router.get(
  '/status',
  authorize('campaigns:read'),
  asyncHandler((req: Request, res: Response) => metaController.getStatus(req, res))
);

router.post(
  '/check-connection',
  authorize('social:connect'),
  asyncHandler((req: Request, res: Response) => metaController.checkConnection(req, res))
);

router.post(
  '/disconnect',
  authorize('social:connect'),
  asyncHandler((req: Request, res: Response) => metaController.disconnect(req, res))
);

// Lead Ads: subscribing the Page to `leadgen` is owner-only and refuses while META_LEADADS_ENABLED is off
router.post(
  '/leadads/subscribe',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) => {
    const orgId = req.organizationId;
    if (!orgId) throw AppError.badRequest('Organization context is required');
    const result = await leadAdsSubscriptionService.subscribe(orgId);
    await AuditLog.create({ organizationId: orgId, userId: req.user?.userId, userEmail: req.user?.email, action: 'LEADADS_SUBSCRIBE', resourceType: 'MetaConnection', resourceId: result.pageId, details: { subscribed: result.subscribed, simulated: result.simulated } });
    return sendSuccess(res, result, 200, { message: 'Page subscription checked' });
  })
);

router.get(
  '/leadads/subscription',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) => {
    const orgId = req.organizationId;
    if (!orgId) throw AppError.badRequest('Organization context is required');
    return sendSuccess(res, await leadAdsSubscriptionService.status(orgId));
  })
);

// Meta Ads has its own login, separate from the Page connection above
router.use('/ads', adsRouter);

router.use(reelRouter);

export const metaRouter = router;
