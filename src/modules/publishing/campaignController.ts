import { Request, Response } from 'express';
import { publishingService } from './publishingService.js';
import { adCampaignService, Actor } from './adCampaignService.js';
import { adStopService } from './adStopService.js';
import { adSpendLimitService } from './adSpendLimits.js';
import { hasPermission } from '../../config/permissions.js';
import { sendSuccess } from '../../utils/response.js';
import { AppError } from '../../utils/AppError.js';

const orgOf = (req: Request): string => {
  const orgId = req.organizationId;
  if (!orgId) throw AppError.badRequest('Organization context is required');
  return orgId;
};
const actorOf = (req: Request): Actor => ({ userId: req.user!.userId, email: req.user!.email });
const mayAuthorizeSpend = (req: Request) =>
  Boolean(req.user?.isPlatformAdmin || (req.membership?.role && hasPermission(req.membership.role, 'ads:authorize')));

export const campaignController = {
  async getCampaigns(req: Request, res: Response) {
    const campaigns = await publishingService.getCampaigns(orgOf(req), req.query.status as string | undefined);
    return sendSuccess(res, campaigns, 200, { message: 'Campaigns retrieved successfully' });
  },

  async prepare(req: Request, res: Response) {
    const campaign = await adCampaignService.prepare(orgOf(req), req.body, actorOf(req));
    return sendSuccess(res, campaign, 201, { message: 'Campaign saved as a draft' });
  },

  /** Kept for older callers: it can no longer skip the owner */
  async deploy(req: Request, res: Response) {
    const org = orgOf(req);
    const actor = actorOf(req);
    const draft = await adCampaignService.prepare(org, req.body, actor);
    const submitted = await adCampaignService.submit(org, String(draft._id), actor);
    const campaign = mayAuthorizeSpend(req) ? await adCampaignService.approve(org, String(draft._id), submitted.revision, actor) : submitted;
    const message = campaign.approvalStatus === 'APPROVED' ? 'Campaign created on Meta, paused' : 'Campaign sent to the owner for approval';
    return sendSuccess(res, campaign, 201, { message });
  },

  async edit(req: Request, res: Response) {
    return sendSuccess(res, await adCampaignService.edit(orgOf(req), req.params.id, req.body, actorOf(req)), 200);
  },

  async submit(req: Request, res: Response) {
    return sendSuccess(res, await adCampaignService.submit(orgOf(req), req.params.id, actorOf(req)), 200);
  },

  async approve(req: Request, res: Response) {
    const campaign = await adCampaignService.approve(orgOf(req), req.params.id, req.body?.revision, actorOf(req), req.body?.autoActivate === true);
    return sendSuccess(res, campaign, 200, { message: 'Approved and created on Meta, paused' });
  },

  async reject(req: Request, res: Response) {
    return sendSuccess(res, await adCampaignService.reject(orgOf(req), req.params.id, req.body?.reason, actorOf(req)), 200);
  },

  async resume(req: Request, res: Response) {
    const campaign = await adCampaignService.resume(orgOf(req), req.params.id, actorOf(req));
    return sendSuccess(res, campaign, 200, { message: 'Campaign deployment resumed and completed successfully' });
  },

  async updateStatus(req: Request, res: Response) {
    const { status } = req.body;
    if (!['ACTIVE', 'PAUSED'].includes(status)) throw AppError.badRequest('Status must be either ACTIVE or PAUSED');
    if (status === 'ACTIVE' && !mayAuthorizeSpend(req)) {
      throw AppError.forbidden('Only the owner can activate a campaign', 'INSUFFICIENT_PERMISSIONS');
    }
    const run = status === 'ACTIVE' ? adCampaignService.activate : adCampaignService.pause;
    const campaign = await run(orgOf(req), req.params.id, actorOf(req));
    return sendSuccess(res, campaign, 200, { message: `Campaign status updated to ${campaign.status}` });
  },

  /** Emergency: pause every ad of this client. Marketing managers, owners and the platform admin. */
  async stopAll(req: Request, res: Response) {
    const result = await adStopService.stopOrganization(orgOf(req), actorOf(req), req.body?.reason);
    return sendSuccess(res, result, 200, { message: result.message });
  },

  /** Lift the stop for this client. Owner or platform admin. Nothing restarts by itself. */
  async releaseStop(req: Request, res: Response) {
    const result = await adStopService.releaseOrganization(orgOf(req), actorOf(req));
    return sendSuccess(res, result, 200, { message: result.message });
  },

  async stopStatus(req: Request, res: Response) {
    return sendSuccess(res, await adStopService.status(orgOf(req)), 200);
  },

  /** This client's spending limits and how much of them is committed */
  async spendLimits(req: Request, res: Response) {
    return sendSuccess(res, await adSpendLimitService.status(orgOf(req)), 200);
  },

  /** Change this client's limits: the Platform Admin may raise or lower, an Owner may only lower */
  async setSpendLimits(req: Request, res: Response) {
    return sendSuccess(res, await adSpendLimitService.setOrganization(orgOf(req), actorOf(req), req.body), 200);
  },

  async sync(req: Request, res: Response) {
    return sendSuccess(res, await adCampaignService.sync(orgOf(req), req.params.id), 200);
  },

  async cities(req: Request, res: Response) {
    return sendSuccess(res, await adCampaignService.searchCities(orgOf(req), String(req.query.q || '')), 200);
  },
};
