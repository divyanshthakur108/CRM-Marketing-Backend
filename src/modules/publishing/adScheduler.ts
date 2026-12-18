/** Starts campaigns the owner asked to start by themselves, and refreshes running ones. Off unless switched on. */
import { Campaign } from '../../models/Campaign.js';
import { User } from '../../models/User.js';
import { Membership } from '../../models/Membership.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { hasPermission } from '../../config/permissions.js';
import { adCampaignService } from './adCampaignService.js';
import { today } from './adRules.js';

const flag = (name: string) => /^(1|true|on)$/i.test(process.env[name] || '');
const EVERY_MS = 5 * 60000;
const SYNC_AFTER_MS = 15 * 60000;

/** The permission is checked when the money starts to flow, not only when it was approved */
async function stillMayAuthorize(userId: unknown, organizationId: unknown): Promise<boolean> {
  const user = await User.findById(userId);
  if (!user || user.status !== 'active') return false;
  if (user.isPlatformAdmin) return true;
  const membership = await Membership.findOne({ userId: user._id, organizationId, status: 'ACTIVE' });
  return Boolean(membership && hasPermission(membership.role, 'ads:authorize'));
}

export async function runAdTick(): Promise<void> {
  if (env.META_ADAPTER === 'meta' && !flag('META_ADS_ACTIVATION_ENABLED')) return;

  const due = await Campaign.find({
    approvalStatus: 'APPROVED',
    autoActivate: true,
    activatedAt: null,
    startDate: { $lte: today() },
    endDate: { $gte: today() },
    completedSteps: { $size: 4 },
  });
  for (const campaign of due) {
    // taken once: a failure is shown to the owner, never retried by itself
    const claimed = await Campaign.updateOne({ _id: campaign._id, autoActivate: true }, { $set: { autoActivate: false } });
    if (!claimed.modifiedCount) continue;
    try {
      if (!(await stillMayAuthorize(campaign.approvedBy, campaign.organizationId))) {
        throw new Error('The person who approved it can no longer authorize spending');
      }
      await adCampaignService.activate(String(campaign.organizationId), String(campaign._id), { userId: String(campaign.approvedBy) });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown error';
      logger.warn({ campaignId: String(campaign._id), message }, 'Automatic activation did not happen');
      await Campaign.updateOne({ _id: campaign._id }, { $set: { lastErrorMessage: `Automatic start did not happen: ${message}` } });
    }
  }

  const stale = await Campaign.find({
    status: 'ACTIVE',
    metaCampaignId: { $exists: true },
    $or: [{ metaCheckedAt: null }, { metaCheckedAt: { $lt: new Date(Date.now() - SYNC_AFTER_MS) } }],
  }).limit(50);
  for (const campaign of stale) {
    await adCampaignService.sync(String(campaign.organizationId), String(campaign._id)).catch(() => undefined);
  }
}

let timer: NodeJS.Timeout | undefined;
let running = false;

export const adScheduler = {
  start() {
    if (timer || !flag('META_ADS_SCHEDULER_ENABLED')) return;
    timer = setInterval(() => {
      if (running) return;
      running = true;
      runAdTick()
        .catch((err) => logger.error({ message: err instanceof Error ? err.message : 'unknown' }, 'Ad scheduler run failed'))
        .finally(() => (running = false));
    }, EVERY_MS);
    logger.info('Meta ads scheduler started');
  },
  stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  },
};
