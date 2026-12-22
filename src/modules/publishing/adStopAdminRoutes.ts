/** Platform-wide emergency stop. Platform administrators only. */
import { Router, Request, Response } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePlatformAdmin } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../utils/response.js';
import { adStopService } from './adStopService.js';
import { Actor } from './adAuthority.js';

const router = Router();

router.use(authenticate);
router.use(requirePlatformAdmin);

const actorOf = (req: Request): Actor => ({ userId: req.user!.userId, email: req.user!.email });

router.get('/stop-all/status', asyncHandler(async (_req: Request, res: Response) => sendSuccess(res, await adStopService.status(), 200)));

router.post(
  '/stop-all',
  asyncHandler(async (req: Request, res: Response) => {
    const result = await adStopService.stopPlatform(actorOf(req), req.body?.reason);
    return sendSuccess(res, result, 200, { message: result.message });
  })
);

router.post(
  '/stop-all/release',
  asyncHandler(async (req: Request, res: Response) => {
    const result = await adStopService.releasePlatform(actorOf(req));
    return sendSuccess(res, result, 200, { message: result.message });
  })
);

export const adStopAdminRouter = router;
