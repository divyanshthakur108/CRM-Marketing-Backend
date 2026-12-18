/**
 * Meta ad campaigns: draft -> submitted -> approved by the owner (created PAUSED on Meta) -> activated by the owner.
 * Nothing reaches Meta before approval, and the status shown is the one Meta confirmed.
 */
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import { Campaign, ICampaign } from '../../models/Campaign.js';
import { Creative, ICreative } from '../../models/Creative.js';
import { Project } from '../../models/Project.js';
import { PlanItem } from '../../models/PlanItem.js';
import { Budget } from '../../models/Budget.js';
import { MetaConnection } from '../../models/MetaConnection.js';
import { AuditLog } from '../../models/AuditLog.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';
import { decryptTokenWithFallback } from '../../utils/crypto.js';
import { getMetaAdapter } from '../meta/adapters/index.js';
import { GOALS, Goal, parseAdSettings, AdSettings, today, daysBetween, maxDailyBudget } from './adRules.js';
import { loadAdImage } from './adMedia.js';

export interface Actor {
  userId: string;
  email?: string;
}

const LOCK_MS = 10 * 60000;
const live = () => env.META_ADAPTER === 'meta';
const flag = (name: string) => /^(1|true|on)$/i.test(process.env[name] || '');
const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'unknown error');

/** Real Meta is used only when the server owner has switched it on */
function assertLiveAllowed(name: 'META_ADS_ENABLED' | 'META_ADS_ACTIVATION_ENABLED') {
  if (live() && !flag(name)) {
    throw new AppError(403, 'META_ADS_DISABLED', `Real Meta ads are switched off on this server (${name} is not true)`);
  }
}

async function audit(campaign: ICampaign, action: string, actor: Actor) {
  await AuditLog.create({
    organizationId: campaign.organizationId,
    userId: actor.userId,
    userEmail: actor.email,
    action,
    resourceType: 'Campaign',
    resourceId: String(campaign._id),
    details: { name: campaign.name, dailyBudget: campaign.dailyBudget, startDate: campaign.startDate, endDate: campaign.endDate },
  });
}

async function findOwn(organizationId: string, id: string): Promise<ICampaign> {
  const campaign = Types.ObjectId.isValid(id) ? await Campaign.findOne({ _id: id, organizationId }) : null;
  if (!campaign) throw new AppError(404, 'CAMPAIGN_NOT_FOUND', 'Campaign not found');
  return campaign;
}

async function approvedCreative(organizationId: string, creativeId: unknown): Promise<ICreative> {
  const creative = Types.ObjectId.isValid(String(creativeId)) ? await Creative.findOne({ _id: String(creativeId), organizationId }) : null;
  if (!creative) throw new AppError(404, 'CREATIVE_NOT_FOUND', 'Creative not found');
  if (creative.approvalStatus !== 'APPROVED') {
    throw new AppError(422, 'UNAPPROVED_CREATIVE', `Unapproved items cannot be published (creative status is ${creative.approvalStatus})`);
  }
  return creative;
}

async function assertLinks(organizationId: string, body: Record<string, unknown>) {
  const projectId = String(body.projectId || '');
  if (!Types.ObjectId.isValid(projectId) || !(await Project.exists({ _id: projectId, organizationId }))) {
    throw new AppError(404, 'PROJECT_NOT_FOUND', 'Project not found');
  }
  const creative = await approvedCreative(organizationId, body.creativeId);
  if (String(creative.projectId) !== projectId) throw new AppError(422, 'CREATIVE_PROJECT_MISMATCH', 'This creative belongs to another project');
  if (body.planItemId && !(await PlanItem.exists({ _id: String(body.planItemId), organizationId }))) {
    throw new AppError(404, 'PLAN_ITEM_NOT_FOUND', 'Calendar item not found');
  }
  return { projectId, creative };
}

const dedupeKey = (projectId: string, creativeId: string, s: AdSettings) =>
  createHash('sha256').update([projectId, creativeId, s.objective, s.startDate, s.endDate, s.destinationUrl || s.leadFormId].join('|')).digest('hex');

const asDuplicate = (err: unknown): never => {
  if ((err as { code?: number }).code === 11000) {
    throw new AppError(409, 'DUPLICATE_CAMPAIGN', 'This creative already has a campaign with the same goal, dates and link');
  }
  throw err;
};

/** Every month the campaign touches must have room left in the project's Meta ads budget */
async function assertWithinBudget(campaign: ICampaign) {
  const { startDate, endDate } = campaign;
  if (!startDate || !endDate) throw new AppError(422, 'INVALID_AD_SETTINGS', 'The campaign has no dates. Edit it first.');
  if (endDate < today()) throw new AppError(422, 'INVALID_AD_SETTINGS', 'The campaign end date has passed');
  if (campaign.dailyBudget > maxDailyBudget()) throw new AppError(422, 'BUDGET_CAP_EXCEEDED', `Daily budget cannot be more than ${maxDailyBudget()}`);

  const others = await Campaign.find({
    organizationId: campaign.organizationId,
    projectId: campaign.projectId,
    approvalStatus: 'APPROVED',
    _id: { $ne: campaign._id },
  });
  const daysIn = (from: string, to: string, first: string, last: string) => {
    const a = from > first ? from : first;
    const b = to < last ? to : last;
    return a > b ? 0 : daysBetween(a, b);
  };

  for (let month = startDate.slice(0, 7); month <= endDate.slice(0, 7); ) {
    const [year, m] = month.split('-').map(Number);
    const first = `${month}-01`;
    const last = new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
    const doc = await Budget.findOne({ organizationId: campaign.organizationId, month: m, year });
    const share = doc?.projectAllocations.find((a) => String(a.projectId) === String(campaign.projectId));
    const limit = share ? share.metaAds || share.amount : 0;
    if (!limit) throw new AppError(422, 'BUDGET_REQUIRED', `Set this project's Meta ads budget for ${month} first`);
    const committed = [campaign, ...others].reduce(
      (sum, c) => sum + (c.startDate && c.endDate ? daysIn(c.startDate, c.endDate, first, last) * c.dailyBudget : 0),
      0
    );
    if (committed > limit) {
      throw new AppError(422, 'BUDGET_CAP_EXCEEDED', `This would commit ${committed} of the ${limit} Meta ads budget for ${month}`);
    }
    month = new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 7);
  }
}

async function adsAccess(organizationId: unknown) {
  const conn = await MetaConnection.findOne({ organizationId }).select('+adAccount.accessToken');
  if (!live()) {
    return { accessToken: 'SIMULATED', adAccountId: conn?.adAccount.accountId || 'act_mock_9001', pageId: conn?.facebookPage.pageId || 'mock_page_101' };
  }
  if (!conn?.adAccount.connected || !conn.adAccount.accessToken || !conn.facebookPage.pageId) {
    throw new AppError(422, 'AD_ACCOUNT_NOT_CONNECTED', 'Connect Facebook again so RealCRM can use your ad account');
  }
  return {
    accessToken: decryptTokenWithFallback(conn.adAccount.accessToken),
    adAccountId: conn.adAccount.accountId,
    pageId: conn.facebookPage.pageId,
  };
}

/** Creates the campaign, ad set, creative and ad, all PAUSED. Finished steps are never repeated. */
async function push(campaign: ICampaign): Promise<ICampaign> {
  assertLiveAllowed('META_ADS_ENABLED');
  const orgId = String(campaign.organizationId);
  const creative = await approvedCreative(orgId, campaign.creativeId);
  const access = await adsAccess(campaign.organizationId);
  const goal = GOALS[campaign.objective as Goal];
  if (!goal) throw new AppError(422, 'INVALID_AD_SETTINGS', 'This campaign goal is not supported');

  const locked = await Campaign.updateOne(
    { _id: campaign._id, $or: [{ deployingAt: { $exists: false } }, { deployingAt: { $lt: new Date(Date.now() - LOCK_MS) } }] },
    { $set: { deployingAt: new Date() } }
  );
  if (!locked.modifiedCount) throw new AppError(409, 'DEPLOYMENT_IN_PROGRESS', 'This campaign is already being sent to Meta');

  const adapter = getMetaAdapter();
  const auth = { accessToken: access.accessToken, adAccountId: access.adAccountId };
  let step = 'CAMPAIGN';
  try {
    const fresh = await findOwn(orgId, String(campaign._id));
    const done = async () => {
      fresh.completedSteps.push(step as ICampaign['completedSteps'][number]);
      await fresh.save();
    };
    const countries = fresh.locations?.countries || ['IN'];
    if (!fresh.completedSteps.includes('CAMPAIGN')) {
      const res = await adapter.createCampaign({
        ...auth,
        name: fresh.name,
        objective: goal.objective,
        specialAdCategories: ['HOUSING'],
        countries,
        status: 'PAUSED',
        idempotencyKey: `realcrm-${fresh._id}-${fresh.revision}`,
      });
      fresh.metaCampaignId = res.campaignId;
      await done();
    }
    step = 'AD_SET';
    if (!fresh.completedSteps.includes('AD_SET')) {
      const res = await adapter.createAdSet({
        ...auth,
        campaignId: fresh.metaCampaignId!,
        name: `${fresh.name} - Ad set`,
        dailyBudget: fresh.dailyBudget,
        // Meta starts at once when no start time is given
        startTime: fresh.startDate! > today() ? `${fresh.startDate}T00:00:00+0530` : undefined,
        endTime: `${fresh.endDate}T23:59:59+0530`,
        billingEvent: 'IMPRESSIONS',
        optimizationGoal: goal.optimizationGoal,
        destinationType: goal.destinationType,
        pageId: access.pageId,
        countries,
        cities: fresh.locations?.cities || [],
        status: 'PAUSED',
      });
      fresh.metaAdSetId = res.adSetId;
      await done();
    }
    step = 'CREATIVE';
    if (!fresh.completedSteps.includes('CREATIVE')) {
      if (!fresh.metaImageHash) {
        const image = live() ? await loadAdImage(creative.renderedAssetUrl || '', orgId) : { filename: 'simulated.jpg', bytes: undefined };
        fresh.metaImageHash = (await adapter.uploadAdImage({ ...auth, ...image })).imageHash;
        await fresh.save();
      }
      const res = await adapter.createAdCreative({
        ...auth,
        name: `${fresh.name} - Creative v${creative.version}`,
        pageId: access.pageId,
        message: creative.caption || creative.headline || fresh.name,
        headline: creative.headline,
        imageHash: fresh.metaImageHash,
        link: fresh.objective === 'LEAD_GEN' ? 'https://fb.me/' : fresh.destinationUrl!,
        callToAction: goal.callToAction,
        leadFormId: fresh.leadFormId,
      });
      fresh.metaCreativeId = res.creativeId;
      await done();
    }
    step = 'AD';
    if (!fresh.completedSteps.includes('AD')) {
      const res = await adapter.createAd({ ...auth, adSetId: fresh.metaAdSetId!, creativeId: fresh.metaCreativeId!, name: `${fresh.name} - Ad`, status: 'PAUSED' });
      fresh.metaAdId = res.adId;
      await done();
    }
    fresh.needsAction = false;
    fresh.lastErrorStep = undefined;
    fresh.lastErrorMessage = undefined;
    fresh.status = 'PAUSED';
    fresh.deployingAt = undefined;
    await fresh.save();
    return fresh;
  } catch (err) {
    logger.error({ campaignId: String(campaign._id), step, message: messageOf(err) }, 'Sending the campaign to Meta failed');
    await Campaign.updateOne(
      { _id: campaign._id },
      { $set: { needsAction: true, lastErrorStep: step, lastErrorMessage: messageOf(err), status: 'PAUSED' }, $unset: { deployingAt: '' } }
    );
    throw new AppError(500, 'DEPLOYMENT_FAILED', `Deployment failed at step ${step}: ${messageOf(err)}`);
  }
}

export const adCampaignService = {
  async prepare(organizationId: string, body: Record<string, unknown>, actor: Actor): Promise<ICampaign> {
    const settings = parseAdSettings(body);
    const { projectId, creative } = await assertLinks(organizationId, body);
    const campaign = await Campaign.create({
      ...settings,
      organizationId,
      projectId,
      planItemId: body.planItemId || undefined,
      creativeId: creative._id,
      createdBy: actor.userId,
      approvalStatus: 'DRAFT',
      status: 'PAUSED',
      specialAdCategories: ['HOUSING'],
      dedupeKey: dedupeKey(projectId, String(creative._id), settings),
    }).catch(asDuplicate);
    await audit(campaign, 'AD_PREPARED', actor);
    return campaign;
  },

  async edit(organizationId: string, id: string, body: Record<string, unknown>, actor: Actor): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (campaign.approvalStatus === 'APPROVED' || campaign.completedSteps.length) {
      throw new AppError(409, 'CAMPAIGN_LOCKED', 'An approved campaign cannot be edited. Pause it and prepare a new one.');
    }
    const settings = parseAdSettings(body);
    const { projectId, creative } = await assertLinks(organizationId, body);
    campaign.set({
      ...settings,
      destinationUrl: settings.destinationUrl,
      leadFormId: settings.leadFormId,
      projectId,
      creativeId: creative._id,
      approvalStatus: 'DRAFT',
      revision: campaign.revision + 1,
      rejectedReason: undefined,
      dedupeKey: dedupeKey(projectId, String(creative._id), settings),
    });
    await campaign.save().catch(asDuplicate);
    await audit(campaign, 'AD_EDITED', actor);
    return campaign;
  },

  async submit(organizationId: string, id: string, actor: Actor): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (campaign.approvalStatus !== 'DRAFT') throw new AppError(409, 'NOT_DRAFT', 'Only a draft can be submitted');
    if (!campaign.startDate) throw new AppError(422, 'INVALID_AD_SETTINGS', 'The campaign has no dates. Edit it first.');
    campaign.set({ approvalStatus: 'PENDING', submittedBy: actor.userId, submittedAt: new Date() });
    await campaign.save();
    await audit(campaign, 'AD_SUBMITTED', actor);
    return campaign;
  },

  async approve(organizationId: string, id: string, revision: unknown, actor: Actor): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (campaign.approvalStatus !== 'PENDING') throw new AppError(409, 'NOT_PENDING', 'This campaign is not waiting for approval');
    if (Number(revision) !== campaign.revision) {
      throw new AppError(409, 'CAMPAIGN_CHANGED', 'The campaign changed since you opened it. Check it again.');
    }
    assertLiveAllowed('META_ADS_ENABLED');
    await approvedCreative(organizationId, campaign.creativeId);
    await assertWithinBudget(campaign);

    // atomic: two presses, or an edit in between, cannot both win
    const approved = await Campaign.findOneAndUpdate(
      { _id: campaign._id, approvalStatus: 'PENDING', revision: campaign.revision },
      { $set: { approvalStatus: 'APPROVED', approvedBy: actor.userId, approvedAt: new Date() } },
      { new: true }
    );
    if (!approved) throw new AppError(409, 'NOT_PENDING', 'This campaign is not waiting for approval');
    try {
      // again, now that it counts: two different campaigns approved at once must not both fit the same money
      await assertWithinBudget(approved);
    } catch (err) {
      await Campaign.updateOne({ _id: approved._id }, { $set: { approvalStatus: 'PENDING' }, $unset: { approvedBy: '', approvedAt: '' } });
      throw err;
    }
    await audit(approved, 'AD_APPROVED', actor);
    return push(approved);
  },

  async reject(organizationId: string, id: string, reason: unknown, actor: Actor): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (campaign.approvalStatus !== 'PENDING') throw new AppError(409, 'NOT_PENDING', 'This campaign is not waiting for approval');
    campaign.set({ approvalStatus: 'REJECTED', rejectedReason: String(reason || '').slice(0, 500), dedupeKey: undefined });
    await campaign.save();
    await audit(campaign, 'AD_REJECTED', actor);
    return campaign;
  },

  /** Retry after a failed step; only for a campaign the owner approved */
  async resume(organizationId: string, id: string): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (campaign.approvalStatus !== 'APPROVED') throw new AppError(409, 'NOT_APPROVED', 'The owner has not approved this campaign');
    await assertWithinBudget(campaign);
    return push(campaign);
  },

  async activate(organizationId: string, id: string, actor: Actor): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (campaign.approvalStatus !== 'APPROVED') throw new AppError(409, 'NOT_APPROVED', 'The owner has not approved this campaign');
    if (campaign.completedSteps.length < 4 || !campaign.metaCampaignId || !campaign.metaAdSetId || !campaign.metaAdId) {
      throw new AppError(409, 'CAMPAIGN_INCOMPLETE', 'This campaign is not fully created on Meta yet. Retry it first.');
    }
    assertLiveAllowed('META_ADS_ACTIVATION_ENABLED');
    await approvedCreative(organizationId, campaign.creativeId);
    await assertWithinBudget(campaign);
    const { accessToken } = await adsAccess(campaign.organizationId);
    const adapter = getMetaAdapter();
    try {
      // the campaign goes last: until then nothing can deliver
      await adapter.setObjectStatus(accessToken, campaign.metaAdId, 'ACTIVE');
      await adapter.setObjectStatus(accessToken, campaign.metaAdSetId, 'ACTIVE');
      await adapter.setObjectStatus(accessToken, campaign.metaCampaignId, 'ACTIVE');
      const real = await adapter.getObjectStatus(accessToken, campaign.metaCampaignId);
      campaign.set({ status: real.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED', metaEffectiveStatus: real.effectiveStatus, metaCheckedAt: new Date() });
    } catch (err) {
      await adapter.setObjectStatus(accessToken, campaign.metaCampaignId, 'PAUSED').catch(() => undefined);
      logger.error({ campaignId: id, message: messageOf(err) }, 'Activation failed');
      throw new AppError(502, 'META_STATUS_FAILED', 'Meta did not confirm the activation. Press Sync and check Ads Manager.');
    }
    await campaign.save();
    await audit(campaign, 'AD_ACTIVATED', actor);
    return campaign;
  },

  /** Stopping spend is never blocked by budget or feature switches */
  async pause(organizationId: string, id: string, actor: Actor): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (campaign.metaCampaignId) {
      try {
        const { accessToken } = await adsAccess(campaign.organizationId);
        const adapter = getMetaAdapter();
        await adapter.setObjectStatus(accessToken, campaign.metaCampaignId, 'PAUSED');
        const real = await adapter.getObjectStatus(accessToken, campaign.metaCampaignId);
        if (real.status === 'ACTIVE') throw new Error('Meta still reports the campaign as active');
        campaign.set({ metaEffectiveStatus: real.effectiveStatus, metaCheckedAt: new Date() });
      } catch (err) {
        logger.error({ campaignId: id, message: messageOf(err) }, 'Pause failed');
        throw new AppError(502, 'META_STATUS_FAILED', 'Meta did not confirm the pause, so the ad may still be spending. Pause it in Meta Ads Manager now.');
      }
    }
    campaign.status = 'PAUSED';
    await campaign.save();
    await audit(campaign, 'AD_PAUSED', actor);
    return campaign;
  },

  /** Reads the status from Meta, for changes made in Ads Manager */
  async sync(organizationId: string, id: string): Promise<ICampaign> {
    const campaign = await findOwn(organizationId, id);
    if (!campaign.metaCampaignId) return campaign;
    const { accessToken } = await adsAccess(campaign.organizationId);
    const real = await getMetaAdapter()
      .getObjectStatus(accessToken, campaign.metaCampaignId)
      .catch((err) => {
        logger.warn({ campaignId: id, message: messageOf(err) }, 'Status check failed');
        throw new AppError(502, 'META_STATUS_FAILED', 'Meta could not be asked for the status. Try again.');
      });
    campaign.set({ status: real.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED', metaEffectiveStatus: real.effectiveStatus, metaCheckedAt: new Date() });
    await campaign.save();
    return campaign;
  },

  async searchCities(organizationId: string, query: string) {
    if (query.trim().length < 2) return [];
    assertLiveAllowed('META_ADS_ENABLED');
    const { accessToken } = await adsAccess(organizationId);
    return getMetaAdapter().searchCities(accessToken, query.trim().slice(0, 60));
  },
};
