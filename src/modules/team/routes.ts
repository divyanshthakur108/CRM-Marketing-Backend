import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { authorize } from '../../middleware/authorize.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../utils/response.js';
import { teamService, TEAM_ROLES } from './service.js';

const router = Router();
router.use(authenticate, resolveTenant);

const updateSchema = z
  .object({ role: z.enum(TEAM_ROLES).optional(), status: z.enum(['ACTIVE', 'INACTIVE']).optional() })
  .refine((v) => v.role !== undefined || v.status !== undefined, { message: 'Nothing to change' });

router.get(
  '/',
  authorize('members:read'),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await teamService.list(req.organizationId!));
  })
);

router.patch(
  '/members/:userId',
  authorize('members:manage'),
  validate({ body: updateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await teamService.updateMember(req.organizationId!, req.user!.userId, req.params.userId, req.body));
  })
);

router.delete(
  '/invitations/:id',
  authorize('members:manage'),
  asyncHandler(async (req: Request, res: Response) => {
    await teamService.revokeInvitation(req.organizationId!, req.user!.userId, req.params.id);
    sendSuccess(res, { revoked: true });
  })
);

export default router;
