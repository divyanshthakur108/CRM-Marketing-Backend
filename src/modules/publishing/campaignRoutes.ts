import { Router, Request, Response } from 'express';
import { campaignController } from './campaignController.js';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveTenant } from '../../middleware/resolveTenant.js';
import { authorize } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);
router.use(resolveTenant);

// Emergency stop. Declared first so "stop-all" is never read as a campaign id.
router.get('/stop-all/status', authorize('campaigns:read'), asyncHandler((req: Request, res: Response) => campaignController.stopStatus(req, res)));
router.post('/stop-all', authorize('campaigns:publish'), asyncHandler((req: Request, res: Response) => campaignController.stopAll(req, res)));
router.post('/stop-all/release', authorize('ads:authorize'), asyncHandler((req: Request, res: Response) => campaignController.releaseStop(req, res)));

// Spending limits. Reading is open to anyone who can see campaigns; changing needs the owner or the platform admin
// (marketing managers cannot), and the service decides whether the change is allowed (an owner can only lower).
router.get('/spend-limits', authorize('campaigns:read'), asyncHandler((req: Request, res: Response) => campaignController.spendLimits(req, res)));
router.put('/spend-limits', authorize('ads:authorize'), asyncHandler((req: Request, res: Response) => campaignController.setSpendLimits(req, res)));

router.get(
  '/',
  authorize('campaigns:read'),
  asyncHandler((req: Request, res: Response) => campaignController.getCampaigns(req, res))
);

// Preparing needs campaigns:publish; anything that can lead to spending needs ads:authorize (owner and platform admin)
router.get('/locations/cities', authorize('campaigns:publish'), asyncHandler((req: Request, res: Response) => campaignController.cities(req, res)));
router.post('/', authorize('campaigns:publish'), asyncHandler((req: Request, res: Response) => campaignController.prepare(req, res)));
router.post('/deploy', authorize('campaigns:publish'), asyncHandler((req: Request, res: Response) => campaignController.deploy(req, res)));
router.patch('/:id', authorize('campaigns:publish'), asyncHandler((req: Request, res: Response) => campaignController.edit(req, res)));
router.post('/:id/submit', authorize('campaigns:publish'), asyncHandler((req: Request, res: Response) => campaignController.submit(req, res)));
router.post('/:id/approve', authorize('ads:authorize'), asyncHandler((req: Request, res: Response) => campaignController.approve(req, res)));
router.post('/:id/reject', authorize('ads:authorize'), asyncHandler((req: Request, res: Response) => campaignController.reject(req, res)));
router.post('/:id/resume', authorize('ads:authorize'), asyncHandler((req: Request, res: Response) => campaignController.resume(req, res)));
router.post('/:id/sync', authorize('campaigns:read'), asyncHandler((req: Request, res: Response) => campaignController.sync(req, res)));
// activating also needs ads:authorize (checked in the controller); pausing stops spending, so preparers may do it
router.patch('/:id/status', authorize('campaigns:publish'), asyncHandler((req: Request, res: Response) => campaignController.updateStatus(req, res)));

export const campaignsRouter = router;
