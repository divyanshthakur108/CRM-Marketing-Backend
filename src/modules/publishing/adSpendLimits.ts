/**
 * Spending limits for paid ads: a daily and a monthly limit for each client and for the whole platform.
 *
 * What counts as committed money: the daily budget of every APPROVED campaign on each day it is scheduled to run.
 *  - a campaign that was started and is now paused or finished counts only up to today (its future days are released),
 *    unless it has been restarted (spendHold), which counts it in full again;
 *  - a campaign that was approved but never started counts in full, because it can still be started.
 *
 * Every step that commits money (approve, resume, activate, and so the automatic start) calls assertWithinSpendLimits
 * inside withSpendLock, so two campaigns decided at the same moment take turns and cannot both use the same room.
 * Anything that cannot be read or understood stops the step (fails closed); pausing is never blocked.
 *
 * Who may change limits: only a person. The Platform Admin sets the platform limits and may raise or lower any client's
 * limits; an Owner may only lower their own client's limits; marketing managers and everyone else cannot change them.
 */
import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import { AdSpendLimit, AdSpendLock, spendLimitKey } from '../../models/AdSpendLimit.js';
import { Campaign, ICampaign } from '../../models/Campaign.js';
import { MetaAdsConnection } from '../../models/MetaAdsConnection.js';
import { AuditLog } from '../../models/AuditLog.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';
import { today } from './adRules.js';
import { Actor, assertHumanActor, assertMayAuthorizeSpend, assertMayManagePlatformLimits, isActivePlatformAdmin } from './adAuthority.js';

export const SPEND_CURRENCY = 'INR';
const MAX_LIMIT = 100_000_000;
const DAY_MS = 86_400_000;

export interface Limits {
  daily: number;
  monthly: number;
}

// ---- defaults (configurable through the environment; the numbers below are used when nothing is set) ----
const BUILT_IN = { clientDaily: 500, clientMonthly: 10_000, platformDaily: 2_000, platformMonthly: 30_000 };

function fromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export const defaultClientLimits = (): Limits => ({
  daily: fromEnv('META_ADS_DEFAULT_CLIENT_DAILY_LIMIT', BUILT_IN.clientDaily),
  monthly: fromEnv('META_ADS_DEFAULT_CLIENT_MONTHLY_LIMIT', BUILT_IN.clientMonthly),
});
export const defaultPlatformLimits = (): Limits => ({
  daily: fromEnv('META_ADS_DEFAULT_PLATFORM_DAILY_LIMIT', BUILT_IN.platformDaily),
  monthly: fromEnv('META_ADS_DEFAULT_PLATFORM_MONTHLY_LIMIT', BUILT_IN.platformMonthly),
});

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
const unknown = (): never => {
  throw new AppError(503, 'SPEND_LIMITS_UNKNOWN', 'The spending limits could not be checked, so nothing was started. Try again in a moment.');
};

// ---- reading limits ----
export interface EffectiveLimits {
  client: Limits & { isDefault: boolean };
  platform: Limits & { isDefault: boolean };
}

const validLimits = (doc: { dailyLimit?: unknown; monthlyLimit?: unknown; currency?: unknown }): boolean =>
  typeof doc.dailyLimit === 'number' &&
  typeof doc.monthlyLimit === 'number' &&
  Number.isFinite(doc.dailyLimit) &&
  Number.isFinite(doc.monthlyLimit) &&
  doc.dailyLimit >= 0 &&
  doc.monthlyLimit >= 0 &&
  (doc.currency ?? SPEND_CURRENCY) === SPEND_CURRENCY;

/** Fails closed: a record that cannot be read, or is not a sensible limit, stops the step */
export async function readLimits(organizationId: string): Promise<EffectiveLimits> {
  let docs;
  try {
    docs = await AdSpendLimit.find({ key: { $in: [spendLimitKey('PLATFORM'), spendLimitKey('ORGANIZATION', organizationId)] } }).lean();
  } catch (err) {
    logger.error({ message: err instanceof Error ? err.message : 'unknown' }, 'Could not read the spending limits');
    return unknown();
  }
  const pick = (scope: 'PLATFORM' | 'ORGANIZATION', fallback: Limits) => {
    const doc = docs.find((d) => d.scope === scope);
    if (!doc) return { ...fallback, isDefault: true };
    if (!validLimits(doc)) return unknown();
    return { daily: doc.dailyLimit, monthly: doc.monthlyLimit, isDefault: false };
  };
  return { client: pick('ORGANIZATION', defaultClientLimits()), platform: pick('PLATFORM', defaultPlatformLimits()) };
}

async function readPlatformLimits(): Promise<Limits & { isDefault: boolean }> {
  return (await readLimits(new Types.ObjectId().toHexString())).platform;
}

/** Limits are in rupees. An ad account in another currency is refused rather than guessed at. */
async function assertCurrencySupported(organizationId: string): Promise<void> {
  let currency: string | undefined;
  try {
    currency = (await MetaAdsConnection.findOne({ organizationId }).select('currency').lean())?.currency;
  } catch {
    return unknown();
  }
  if (!currency) {
    if (env.META_ADAPTER === 'meta') {
      throw new AppError(422, 'SPEND_CURRENCY_UNKNOWN', 'Connect the Meta Ads account again so its currency is known. Spending limits are in rupees.');
    }
    return;
  }
  if (currency.toUpperCase() !== SPEND_CURRENCY) {
    throw new AppError(422, 'SPEND_CURRENCY_UNSUPPORTED', `The ad account uses ${currency}. Spending limits only support ${SPEND_CURRENCY} for now, so this was not started.`);
  }
}

// ---- dates ----
const addDays = (date: string, n: number) => new Date(Date.parse(date) + n * DAY_MS).toISOString().slice(0, 10);
const monthEnd = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
function* eachDay(from: string, to: string): Generator<string> {
  for (let d = from; d <= to; d = addDays(d, 1)) yield d;
}
function* eachMonth(from: string, to: string): Generator<string> {
  let [year, month] = from.split('-').map(Number);
  for (;;) {
    const label = `${year}-${String(month).padStart(2, '0')}`;
    if (label > to) return;
    yield label;
    if (month === 12) {
      year += 1;
      month = 1;
    } else {
      month += 1;
    }
  }
}

// ---- what is committed ----
interface Committed {
  org: Map<string, number>;
  platform: Map<string, number>;
}
type CountedCampaign = Pick<ICampaign, 'organizationId' | 'dailyBudget' | 'startDate' | 'endDate' | 'status' | 'activatedAt' | 'spendHold'>;

/** The days of this campaign that count as committed money, or null when none do */
function countedRange(c: CountedCampaign, now: string): [string, string] | null {
  if (!c.startDate || !c.endDate) return null;
  const settled = c.status === 'COMPLETED' || (c.status === 'PAUSED' && Boolean(c.activatedAt) && !c.spendHold);
  const end = settled && c.endDate > now ? now : c.endDate;
  return c.startDate > end ? null : [c.startDate, end];
}

async function loadCommitted(organizationId: string, from: string, to: string, excludeId?: unknown): Promise<Committed> {
  const campaigns = (await Campaign.find({
    approvalStatus: 'APPROVED',
    startDate: { $lte: to },
    endDate: { $gte: from },
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  })
    .select('organizationId dailyBudget startDate endDate status activatedAt spendHold')
    .lean()) as unknown as CountedCampaign[];
  const now = today();
  const result: Committed = { org: new Map(), platform: new Map() };
  for (const c of campaigns) {
    const range = countedRange(c, now);
    if (!range) continue;
    const mine = String(c.organizationId) === organizationId;
    for (const day of eachDay(range[0] > from ? range[0] : from, range[1] < to ? range[1] : to)) {
      result.platform.set(day, (result.platform.get(day) ?? 0) + c.dailyBudget);
      if (mine) result.org.set(day, (result.org.get(day) ?? 0) + c.dailyBudget);
    }
  }
  return result;
}

const sumMonth = (map: Map<string, number>, month: string) => {
  let total = 0;
  for (const [day, value] of map) if (day.startsWith(month)) total += value;
  return round2(total);
};

// ---- audit ----
const personId = (actor?: Actor) => (actor && !actor.automation && Types.ObjectId.isValid(String(actor.userId ?? '')) ? new Types.ObjectId(actor.userId) : undefined);

async function writeAudit(organizationId: unknown, actor: Actor | undefined, action: string, resourceType: string, resourceId: string, details: Record<string, unknown>) {
  try {
    await AuditLog.create({
      organizationId,
      userId: personId(actor),
      userEmail: actor?.email,
      action,
      resourceType,
      resourceId,
      details: { ...details, ...(actor?.automation ? { automation: true } : {}) },
    });
  } catch (err) {
    // a refusal must stay a refusal even when the note about it cannot be written, but the gap is made visible
    logger.error({ action, message: err instanceof Error ? err.message : 'unknown' }, 'Could not write the spending limit audit entry');
  }
}

// ---- taking turns ----
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withSpendLock<T>(work: () => Promise<T>): Promise<T> {
  const holder = randomUUID();
  const giveUpAt = Date.now() + 15_000;
  for (;;) {
    try {
      // takes the lease when none exists or the old one has run out; a live lease makes the insert collide
      await AdSpendLock.updateOne({ key: 'SPEND', expiresAt: { $lt: new Date() } }, { $set: { holder, expiresAt: new Date(Date.now() + 20_000) } }, { upsert: true });
      break;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) return unknown();
      if (Date.now() > giveUpAt) throw new AppError(503, 'SPEND_LOCK_BUSY', 'Another spending decision is taking too long. Nothing was started. Try again.');
      await sleep(40 + Math.random() * 80);
    }
  }
  try {
    return await work();
  } finally {
    await AdSpendLock.updateOne({ key: 'SPEND', holder }, { $set: { expiresAt: new Date(0) } }).catch((err) =>
      logger.error({ message: err instanceof Error ? err.message : 'unknown' }, 'Could not release the spending lock')
    );
  }
}

// ---- the check ----
/**
 * Throws unless this campaign, together with everything already committed, stays inside both the client's and the
 * platform's daily and monthly limits. Call it inside withSpendLock, immediately before the step that commits the money.
 */
export async function assertWithinSpendLimits(campaign: ICampaign, operation: string): Promise<void> {
  const organizationId = String(campaign.organizationId);
  const { startDate, endDate } = campaign;
  if (!startDate || !endDate) throw new AppError(422, 'INVALID_AD_SETTINGS', 'The campaign has no dates. Edit it first.');
  if (!Number.isFinite(campaign.dailyBudget) || campaign.dailyBudget < 0) throw new AppError(422, 'INVALID_AD_SETTINGS', 'The campaign has no valid daily budget');

  await assertCurrencySupported(organizationId);
  const limits = await readLimits(organizationId);

  const first = `${startDate.slice(0, 7)}-01`;
  const last = monthEnd(endDate.slice(0, 7));
  let load: Committed;
  try {
    load = await loadCommitted(organizationId, first, last, campaign._id);
  } catch (err) {
    logger.error({ message: err instanceof Error ? err.message : 'unknown' }, 'Could not read the committed spending');
    return unknown();
  }
  for (const day of eachDay(startDate, endDate)) {
    load.org.set(day, (load.org.get(day) ?? 0) + campaign.dailyBudget);
    load.platform.set(day, (load.platform.get(day) ?? 0) + campaign.dailyBudget);
  }

  const refuse = async (scope: 'client' | 'platform', period: 'daily' | 'monthly', when: string, total: number, limit: number): Promise<never> => {
    await writeAudit(campaign.organizationId, undefined, 'AD_SPEND_LIMIT_BLOCKED', 'Campaign', String(campaign._id), {
      operation,
      scope,
      period,
      when,
      limit,
      // another client's money is never shown to this client
      ...(scope === 'client' ? { wouldCommit: total } : {}),
    });
    if (scope === 'client') {
      throw new AppError(
        422,
        'SPEND_LIMIT_EXCEEDED',
        period === 'daily'
          ? `This would commit ${rupees(total)} on ${when}, over this client's daily limit of ${rupees(limit)}. Lower the daily budget or ask the Platform Admin to raise the limit.`
          : `This would commit ${rupees(total)} in ${when}, over this client's monthly limit of ${rupees(limit)}. Lower the budget or the dates, or ask the Platform Admin to raise the limit.`
      );
    }
    throw new AppError(
      422,
      'PLATFORM_SPEND_LIMIT_EXCEEDED',
      `The platform-wide ${period} spending limit would be exceeded (${when}). Try again later or ask the Platform Admin.`
    );
  };

  const now = today();
  // today's and future days only: a limit lowered later never blocks days that have already passed
  for (const day of eachDay(startDate > now ? startDate : now, endDate)) {
    const mine = round2(load.org.get(day) ?? 0);
    if (mine > limits.client.daily) await refuse('client', 'daily', day, mine, limits.client.daily);
    const all = round2(load.platform.get(day) ?? 0);
    if (all > limits.platform.daily) await refuse('platform', 'daily', day, all, limits.platform.daily);
  }
  for (const month of eachMonth(startDate.slice(0, 7), endDate.slice(0, 7))) {
    const mine = sumMonth(load.org, month);
    if (mine > limits.client.monthly) await refuse('client', 'monthly', month, mine, limits.client.monthly);
    const all = sumMonth(load.platform, month);
    if (all > limits.platform.monthly) await refuse('platform', 'monthly', month, all, limits.platform.monthly);
  }
}

// ---- changing limits ----
function parseAmount(value: unknown, label: string): number {
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
  const n = numeric ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) throw new AppError(422, 'INVALID_SPEND_LIMIT', `${label} must be a number, zero or more`);
  if (n > MAX_LIMIT) throw new AppError(422, 'INVALID_SPEND_LIMIT', `${label} cannot be more than ${rupees(MAX_LIMIT)}`);
  if (round2(n) !== n) throw new AppError(422, 'INVALID_SPEND_LIMIT', `${label} can have at most 2 decimals`);
  return n;
}

function parseChange(body: Record<string, unknown> | undefined): { daily?: number; monthly?: number; reason?: string } {
  const b = body ?? {};
  const has = (k: string) => b[k] !== undefined && b[k] !== null;
  if (!has('dailyLimit') && !has('monthlyLimit')) throw new AppError(422, 'INVALID_SPEND_LIMIT', 'Give a daily limit, a monthly limit, or both');
  const currency = b.currency;
  if (currency !== undefined && String(currency).toUpperCase() !== SPEND_CURRENCY) {
    throw new AppError(422, 'CURRENCY_NOT_SUPPORTED_YET', `Only ${SPEND_CURRENCY} is supported for now`);
  }
  return {
    ...(has('dailyLimit') ? { daily: parseAmount(b.dailyLimit, 'The daily limit') } : {}),
    ...(has('monthlyLimit') ? { monthly: parseAmount(b.monthlyLimit, 'The monthly limit') } : {}),
    reason: typeof b.reason === 'string' ? b.reason.trim().slice(0, 300) || undefined : undefined,
  };
}

const event = (actor: Actor, previous: Limits, next: Limits, reason?: string) => ({
  at: new Date(),
  byUserId: personId(actor),
  previousDailyLimit: previous.daily,
  previousMonthlyLimit: previous.monthly,
  dailyLimit: next.daily,
  monthlyLimit: next.monthly,
  reason,
});

async function describeUsage(organizationId: string) {
  const now = today();
  const month = now.slice(0, 7);
  const load = await loadCommitted(organizationId, `${month}-01`, monthEnd(month));
  return { today: round2(load.org.get(now) ?? 0), thisMonth: sumMonth(load.org, month) };
}

export const adSpendLimitService = {
  /** A client's limits, how much of them is committed, and the defaults. Anyone who can see campaigns may read it. */
  async status(organizationId: string) {
    const { client } = await readLimits(organizationId);
    const usage = await describeUsage(organizationId);
    return {
      currency: SPEND_CURRENCY,
      dailyLimit: client.daily,
      monthlyLimit: client.monthly,
      isDefault: client.isDefault,
      defaults: defaultClientLimits(),
      committed: usage,
      remaining: { today: round2(client.daily - usage.today), thisMonth: round2(client.monthly - usage.thisMonth) },
    };
  },

  /** The platform's limits and the committed total across all clients. Platform Admin only (the route enforces it). */
  async platformStatus() {
    const platform = await readPlatformLimits();
    const now = today();
    const month = now.slice(0, 7);
    const load = await loadCommitted(new Types.ObjectId().toHexString(), `${month}-01`, monthEnd(month));
    const committed = { today: round2(load.platform.get(now) ?? 0), thisMonth: sumMonth(load.platform, month) };
    return {
      currency: SPEND_CURRENCY,
      dailyLimit: platform.daily,
      monthlyLimit: platform.monthly,
      isDefault: platform.isDefault,
      defaults: defaultPlatformLimits(),
      committed,
      remaining: { today: round2(platform.daily - committed.today), thisMonth: round2(platform.monthly - committed.thisMonth) },
    };
  },

  /**
   * Change a client's limits. Only a person. The Platform Admin may raise or lower; an Owner may only lower.
   * A new limit never stops campaigns already running; it applies to every approval, resume and start from now on.
   */
  async setOrganization(organizationId: string, actor: Actor | undefined, body: Record<string, unknown> | undefined) {
    assertHumanActor(actor);
    await assertMayAuthorizeSpend(organizationId, actor);
    const change = parseChange(body);
    const platformAdmin = await isActivePlatformAdmin(actor.userId);

    return withSpendLock(async () => {
      const { client, platform } = await readLimits(organizationId);
      const next: Limits = { daily: change.daily ?? client.daily, monthly: change.monthly ?? client.monthly };
      if (next.daily > next.monthly) throw new AppError(422, 'INVALID_SPEND_LIMIT', 'The daily limit cannot be more than the monthly limit');

      const raises = next.daily > client.daily || next.monthly > client.monthly;
      if (raises && !platformAdmin) {
        await writeAudit(organizationId, actor, 'AD_SPEND_LIMIT_CHANGE_REFUSED', 'AdSpendLimit', spendLimitKey('ORGANIZATION', organizationId), {
          previous: { daily: client.daily, monthly: client.monthly },
          requested: next,
        });
        throw AppError.forbidden('Only the Platform Admin can raise a spending limit. You can lower it.', 'LIMIT_INCREASE_NOT_ALLOWED');
      }
      if ((next.daily > client.daily && next.daily > platform.daily) || (next.monthly > client.monthly && next.monthly > platform.monthly)) {
        throw new AppError(422, 'LIMIT_ABOVE_PLATFORM', `A client limit cannot be raised above the platform limit (${rupees(platform.daily)} a day, ${rupees(platform.monthly)} a month)`);
      }

      const unchanged = next.daily === client.daily && next.monthly === client.monthly;
      if (!unchanged) {
        await AdSpendLimit.updateOne(
          { key: spendLimitKey('ORGANIZATION', organizationId) },
          {
            $set: { scope: 'ORGANIZATION', organizationId, currency: SPEND_CURRENCY, dailyLimit: next.daily, monthlyLimit: next.monthly },
            $push: { history: { $each: [event(actor, client, next, change.reason)], $slice: -50 } },
          },
          { upsert: true }
        );
        await writeAudit(organizationId, actor, 'AD_SPEND_LIMIT_CHANGED', 'AdSpendLimit', spendLimitKey('ORGANIZATION', organizationId), {
          scope: 'client',
          previous: { daily: client.daily, monthly: client.monthly },
          next,
          reason: change.reason,
        });
      }
      return { ...(await adSpendLimitService.status(organizationId)), changed: !unchanged };
    });
  },

  /** Change the platform-wide limits. The Platform Admin only; the trail is kept on the record (no client owns it). */
  async setPlatform(actor: Actor | undefined, body: Record<string, unknown> | undefined) {
    await assertMayManagePlatformLimits(actor);
    const change = parseChange(body);
    return withSpendLock(async () => {
      const current = await readPlatformLimits();
      const next: Limits = { daily: change.daily ?? current.daily, monthly: change.monthly ?? current.monthly };
      if (next.daily > next.monthly) throw new AppError(422, 'INVALID_SPEND_LIMIT', 'The daily limit cannot be more than the monthly limit');
      const unchanged = next.daily === current.daily && next.monthly === current.monthly;
      if (!unchanged) {
        await AdSpendLimit.updateOne(
          { key: spendLimitKey('PLATFORM') },
          {
            $set: { scope: 'PLATFORM', currency: SPEND_CURRENCY, dailyLimit: next.daily, monthlyLimit: next.monthly },
            $push: { history: { $each: [event(actor!, current, next, change.reason)], $slice: -50 } },
          },
          { upsert: true }
        );
        logger.info({ previous: current, next }, 'Platform ad spending limits changed');
      }
      return { ...(await adSpendLimitService.platformStatus()), changed: !unchanged };
    });
  },

  /** Recent changes to the platform limits (they have no client, so there is no audit-log home for them) */
  async platformHistory() {
    const doc = await AdSpendLimit.findOne({ key: spendLimitKey('PLATFORM') }).select('history').lean();
    return doc?.history ?? [];
  },
};
