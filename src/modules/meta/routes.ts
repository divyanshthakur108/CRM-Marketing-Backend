import { Router, Request, Response } from 'express';
import { metaController } from './controller.js';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { authorize } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { reelRouter } from './reels/reelRoutes.js';
import { adsRouter } from './adsRoutes.js';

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
  '/disconnect',
  authorize('social:connect'),
  asyncHandler((req: Request, res: Response) => metaController.disconnect(req, res))
);

// Meta Ads has its own login, separate from the Page connection above
router.use('/ads', adsRouter);

router.use(reelRouter);

export const metaRouter = router;
