/** Platform-wide spending limits, and any client's limits. Platform administrators only. */
import { Router, Request, Response } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePlatformAdmin } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../utils/response.js';
import { AppError } from '../../utils/AppError.js';
import { Organization } from '../../models/Organization.js';
import { adSpendLimitService } from './adSpendLimits.js';
import { Actor } from './adAuthority.js';

const router = Router();

router.use(authenticate);
router.use(requirePlatformAdmin);

const actorOf = (req: Request): Actor => ({ userId: req.user!.userId, email: req.user!.email });

router.get(
  '/spend-limits',
  asyncHandler(async (_req: Request, res: Response) =>
    sendSuccess(res, { ...(await adSpendLimitService.platformStatus()), history: await adSpendLimitService.platformHistory() }, 200)
  )
);

router.put(
  '/spend-limits',
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adSpendLimitService.setPlatform(actorOf(req), req.body), 200))
);

/** The Platform Admin may raise or lower any client's limits */
router.put(
  '/spend-limits/clients/:organizationId',
  asyncHandler(async (req: Request, res: Response) => {
    const organizationId = String(req.params.organizationId);
    if (!/^[a-f\d]{24}$/i.test(organizationId) || !(await Organization.exists({ _id: organizationId }))) {
      throw new AppError(404, 'ORGANIZATION_NOT_FOUND', 'That client does not exist');
    }
    return sendSuccess(res, await adSpendLimitService.setOrganization(organizationId, actorOf(req), req.body), 200);
  })
);

export const adSpendAdminRouter = router;
