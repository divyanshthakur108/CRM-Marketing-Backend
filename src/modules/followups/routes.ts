import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { Types } from 'mongoose';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { authorize } from '../../middleware/authorize.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../utils/response.js';
import { followUpService, Actor } from './service.js';

const router = Router();
router.use(authenticate, resolveTenant);

const objectId = z.string().refine((v) => Types.ObjectId.isValid(v), 'Invalid id');
const status = z.enum(['OPEN', 'DONE', 'CANCELLED']);
const listSchema = z.object({ status: status.default('OPEN'), leadId: objectId.optional() });
const createSchema = z.object({
  leadId: objectId,
  title: z.string().trim().min(1, 'Say what needs doing').max(200),
  dueAt: z.coerce.date(),
  assignedTo: objectId.optional(),
});
const updateSchema = z
  .object({
    status: status.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    dueAt: z.coerce.date().optional(),
    assignedTo: objectId.optional(),
    outcome: z.string().trim().max(1000).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

const actor = (req: Request): Actor => ({
  organizationId: req.organizationId!,
  userId: req.user!.userId,
  role: req.membership?.role,
  isPlatformAdmin: req.user!.isPlatformAdmin,
});

router.get(
  '/',
  authorize('leads:read'),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await followUpService.list(actor(req), listSchema.parse(req.query)));
  })
);

router.post(
  '/',
  authorize('leads:write'),
  validate({ body: createSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await followUpService.create(actor(req), req.body), 201);
  })
);

router.patch(
  '/:id',
  authorize('leads:write'),
  validate({ body: updateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, await followUpService.update(actor(req), req.params.id, req.body));
  })
);

export default router;
