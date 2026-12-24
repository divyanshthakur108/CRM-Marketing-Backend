import { Router, Request, Response } from 'express';
import { authorize } from '../../middleware/authorize.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendSuccess } from '../../utils/response.js';
import { adAccountService } from '../publishing/adAccountService.js';
import { adBrowseService } from '../publishing/adBrowseService.js';
import { adSafetyStatusService } from '../publishing/adSafetyStatus.js';

// mounted under /meta/ads, after the login and organization checks of the meta router
export const adsRouter = Router();
const org = (req: Request) => req.organizationId!;

adsRouter.get(
  '/status',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adAccountService.status(org(req))))
);
adsRouter.get(
  '/connect-url',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adAccountService.connectUrl(org(req))))
);
adsRouter.post(
  '/callback',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) =>
    sendSuccess(res, await adAccountService.callback(org(req), req.user!.userId, req.body?.code, req.body?.state))
  )
);
adsRouter.get(
  '/accounts',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adAccountService.discover(org(req))))
);
adsRouter.post(
  '/check',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adAccountService.check(org(req))))
);
// Read-only: the connected ad account's own details (asks Meta) and the safety settings (asks only RealCRM)
adsRouter.get(
  '/account-summary',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adAccountService.summary(org(req))))
);
adsRouter.get(
  '/safety-status',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adSafetyStatusService.status(org(req), req.user?.userId)))
);
adsRouter.post(
  '/select-account',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adAccountService.selectAccount(org(req), req.body?.accountId)))
);
adsRouter.post(
  '/disconnect',
  authorize('social:connect'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adAccountService.disconnect(org(req))))
);

// Read-only lists of what already exists in the connected ad account. They create and change nothing.
adsRouter.get(
  '/campaigns',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adBrowseService.campaigns(org(req))))
);
adsRouter.get(
  '/adsets',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adBrowseService.adSets(org(req), req.query.campaignId)))
);
adsRouter.get(
  '/ads',
  authorize('campaigns:read'),
  asyncHandler(async (req: Request, res: Response) => sendSuccess(res, await adBrowseService.ads(org(req), req.query.adSetId)))
);
