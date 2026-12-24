/**
 * Read-only view of every safety setting that guards ad spending, for the person looking at the Ads connection.
 * It reuses the services that enforce those settings (kill switch, spend limits, budgets) and changes nothing.
 * Each part is read on its own: one that cannot be read says so ("unknown") instead of hiding the others or guessing.
 */
import { Budget } from '../../models/Budget.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { adStopService } from './adStopService.js';
import { adSpendLimitService, SPEND_CURRENCY } from './adSpendLimits.js';
import { isActivePlatformAdmin } from './adAuthority.js';
import { allowedAccounts } from './adAccountService.js';
import { maxDailyBudget, today } from './adRules.js';

const flag = (name: string) => /^(1|true|on)$/i.test(process.env[name] || '');

type Part<T> = { state: 'ok'; value: T } | { state: 'unknown'; message: string };
async function read<T>(what: string, fn: () => Promise<T>): Promise<Part<T>> {
  try {
    return { state: 'ok', value: await fn() };
  } catch (err) {
    logger.warn({ what, message: err instanceof Error ? err.message : 'unknown' }, 'Could not read an ads safety setting');
    return { state: 'unknown', message: `The ${what} could not be read right now.` };
  }
}

export const adSafetyStatusService = {
  async status(organizationId: string, userId?: string) {
    const month = today().slice(0, 7);
    const [year, m] = month.split('-').map(Number);

    const [killSwitch, clientLimits, platformLimits, budget] = await Promise.all([
      read('Stop All Ads status', async () => {
        const s = await adStopService.status(organizationId);
        // only whether it is on, why and when. The history stays out of this view.
        return { organization: s.organization, platform: s.platform };
      }),
      read('spend limits', () => adSpendLimitService.status(organizationId)),
      // the platform's own limits and the total committed across all clients are for the Platform Admin only
      read('platform spend limits', async () => ((await isActivePlatformAdmin(userId)) ? adSpendLimitService.platformStatus() : null)),
      read('monthly project budget', async () => {
        const doc = await Budget.findOne({ organizationId, month: m, year }).lean();
        const projects = (doc?.projectAllocations ?? [])
          .map((a) => ({ projectId: String(a.projectId), projectName: a.projectName, metaAds: a.metaAds || 0 }))
          .filter((a) => a.metaAds > 0);
        return {
          month,
          configured: projects.length > 0,
          totalMetaAds: projects.reduce((s, p) => s + p.metaAds, 0),
          projects,
          currency: doc?.currency || SPEND_CURRENCY,
        };
      }),
    ]);

    return {
      // plain on/off values only; nothing here comes from a secret
      gates: {
        adapterMode: env.META_ADAPTER,
        adsEnabled: flag('META_ADS_ENABLED'),
        writesEnabled: flag('META_ADS_WRITES_ENABLED'),
        activationEnabled: flag('META_ADS_ACTIVATION_ENABLED'),
        schedulerEnabled: flag('META_ADS_SCHEDULER_ENABLED'),
        allowedAccountCount: allowedAccounts().length,
      },
      dailyBudgetCap: { amount: maxDailyBudget(), currency: SPEND_CURRENCY },
      killSwitch,
      clientLimits,
      platformLimits,
      monthlyBudget: budget,
      readAt: new Date(),
    };
  },
};
