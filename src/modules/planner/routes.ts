import { Router, Request, Response } from 'express';
import { plannerController } from './controller.js';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { authorize } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

/**
 * AI Monthly Planner drafts (/api/v1/planner).
 * Reuses the existing plan permissions: whoever may read / create / update / approve marketing plans may do the same to a
 * planner draft. A draft is a staging record only: nothing here touches the Calendar, Facebook, Instagram or Ads.
 */
export const plannerRouter = Router();

plannerRouter.use(authenticate);
plannerRouter.use(resolveTenant);

const h = (fn: (req: Request, res: Response) => Promise<void>) => asyncHandler((req: Request, res: Response) => fn(req, res));

plannerRouter.get('/drafts', authorize('plans:read'), h(plannerController.list));
plannerRouter.post('/drafts', authorize('plans:create'), h(plannerController.create));
plannerRouter.get('/drafts/:id', authorize('plans:read'), h(plannerController.get));
plannerRouter.patch('/drafts/:id', authorize('plans:update'), h(plannerController.update));
plannerRouter.patch('/drafts/:id/items/:itemKey', authorize('plans:update'), h(plannerController.editItem));
plannerRouter.post('/drafts/:id/generate', authorize('plans:create'), h(plannerController.generate));
plannerRouter.post('/drafts/:id/approve', authorize('plans:approve'), h(plannerController.approve));
plannerRouter.post('/drafts/:id/discard', authorize('plans:update'), h(plannerController.discard));
