/**
 * "Stop All Ads" and the emergency kill switch.
 *
 *  - Engaging a switch is the FIRST thing that happens, so nothing new can start while the pausing is still running.
 *  - Every running campaign is paused through the normal pause(), which only reports success when Meta confirms it.
 *    A campaign Meta did not confirm is listed ("may still be spending"), never hidden.
 *  - A second sweep catches a campaign that was being started at the very moment of the stop.
 *  - Campaigns waiting for an automatic start lose that flag: after a stop, only a person restarts them.
 *  - Who: a client's owner, marketing manager or the Platform Admin may stop that client; only the Platform Admin may stop
 *    everything. A safety process (automation) may stop but can never release.
 *  - Release: owner or Platform Admin for a client, Platform Admin only for the platform. Releasing does NOT restart anything:
 *    campaigns stay paused until an owner or platform admin activates them again.
 *  - Works whatever the META_ADS_* switches say: stopping is never blocked.
 */
import { Types } from 'mongoose';
import { Campaign } from '../../models/Campaign.js';
import { AuditLog } from '../../models/AuditLog.js';
import { AdsKillSwitch, KillSwitchScope, killSwitchKey } from '../../models/AdsKillSwitch.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';
import { adCampaignService } from './adCampaignService.js';
import { Actor, assertMayAuthorizeSpend, assertMayReleasePlatform, assertMayStop } from './adAuthority.js';

const RUNNING = ['ACTIVE', 'LEARNING'];
const MAX_SWEEPS = 2;

export interface StopFailure {
  campaignId: string;
  name: string;
  message: string;
}

export interface StopSummary {
  organizationId: string;
  paused: Array<{ campaignId: string; name: string; wasRunning: boolean }>;
  failed: StopFailure[];
  autoStartCleared: number;
}

export interface StopResult {
  scope: KillSwitchScope;
  engaged: true;
  engagedAt: Date;
  alreadyEngaged: boolean;
  pausedCount: number;
  failedCount: number;
  /** true when Meta did not confirm every pause: those ads may still be spending */
  partial: boolean;
  organizations: StopSummary[];
  message: string;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'unknown error');
const cleanReason = (reason: unknown) => String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'Stop All Ads';
const personId = (actor: Actor) => (!actor.automation && Types.ObjectId.isValid(String(actor.userId ?? '')) ? new Types.ObjectId(actor.userId) : undefined);

/** Campaigns that could be delivering: running in our records, or started at some point and not finished */
const couldBeRunning = (organizationId: string) => ({
  organizationId,
  status: { $ne: 'COMPLETED' },
  $or: [{ status: { $in: RUNNING } }, { activatedAt: { $ne: null } }],
});

async function writeAudit(organizationId: string, actor: Actor, action: string, details: Record<string, unknown>) {
  try {
    await AuditLog.create({
      organizationId,
      userId: personId(actor),
      userEmail: actor.email,
      action,
      resourceType: 'AdsKillSwitch',
      resourceId: String(details.key ?? ''),
      details: { ...details, ...(actor.automation ? { automation: true } : {}) },
    });
  } catch (err) {
    // the stop itself must never fail because the note about it could not be written, but the gap is made visible
    logger.error({ organizationId, action, message: messageOf(err) }, 'Could not write the Stop All Ads audit entry');
  }
}

/** Sets the switch on and remembers who. This happens before any pausing. */
async function engage(scope: KillSwitchScope, organizationId: string | undefined, actor: Actor, reason: string) {
  const key = killSwitchKey(scope, organizationId);
  const before = await AdsKillSwitch.findOne({ key }).select('engaged engagedAt').lean();
  const now = new Date();
  const doc = await AdsKillSwitch.findOneAndUpdate(
    { key },
    before?.engaged
      ? { $setOnInsert: { scope } }
      : {
          $set: { engaged: true, reason, engagedBy: personId(actor), engagedAt: now },
          $unset: { releasedBy: '', releasedAt: '' },
          $setOnInsert: { scope, ...(organizationId ? { organizationId } : {}) },
        },
    { upsert: true, new: true }
  );
  return { key, alreadyEngaged: Boolean(before?.engaged), engagedAt: doc!.engagedAt ?? now };
}

async function recordEvent(key: string, event: { action: 'ENGAGED' | 'RERUN' | 'RELEASED'; actor: Actor; reason?: string; paused?: number; failed?: number }) {
  await AdsKillSwitch.updateOne(
    { key },
    {
      $push: {
        history: {
          $each: [{ action: event.action, byUserId: personId(event.actor), byAutomation: event.actor.automation === true, at: new Date(), reason: event.reason, paused: event.paused, failed: event.failed }],
          $slice: -50,
        },
      },
    }
  );
}

/** Pauses everything of one client that could be delivering, with a second sweep for anything started meanwhile */
async function pauseClient(organizationId: string, actor: Actor): Promise<StopSummary> {
  const cleared = await Campaign.updateMany({ organizationId, autoActivate: true }, { $set: { autoActivate: false } });
  const summary: StopSummary = { organizationId, paused: [], failed: [], autoStartCleared: cleared.modifiedCount ?? 0 };
  const tried = new Set<string>();
  for (let sweep = 0; sweep < MAX_SWEEPS; sweep++) {
    const targets = await Campaign.find({ ...couldBeRunning(organizationId), _id: { $nin: [...tried].map((id) => new Types.ObjectId(id)) } });
    if (!targets.length) break;
    for (const campaign of targets) {
      const id = String(campaign._id);
      tried.add(id);
      const wasRunning = RUNNING.includes(campaign.status);
      try {
        await adCampaignService.pause(organizationId, id, actor);
        summary.paused.push({ campaignId: id, name: campaign.name, wasRunning });
      } catch (err) {
        logger.error({ campaignId: id, message: messageOf(err) }, 'Stop All Ads could not confirm a pause');
        summary.failed.push({ campaignId: id, name: campaign.name, message: messageOf(err) });
        await Campaign.updateOne({ _id: campaign._id }, { $set: { needsAction: true, lastErrorMessage: 'Stop All Ads: Meta did not confirm the pause. It may still be spending. Pause it in Meta Ads Manager now.' } }).catch(() => undefined);
      }
    }
  }
  return summary;
}

function resultOf(scope: KillSwitchScope, engagedAt: Date, alreadyEngaged: boolean, organizations: StopSummary[]): StopResult {
  const pausedCount = organizations.reduce((n, o) => n + o.paused.length, 0);
  const failedCount = organizations.reduce((n, o) => n + o.failed.length, 0);
  const partial = failedCount > 0;
  const where = scope === 'PLATFORM' ? 'the whole platform' : 'this client';
  return {
    scope,
    engaged: true,
    engagedAt,
    alreadyEngaged,
    pausedCount,
    failedCount,
    partial,
    organizations,
    message: partial
      ? `Ads are stopped for ${where}, but Meta did not confirm ${failedCount} pause(s). Those ads may still be spending: pause them in Meta Ads Manager now.`
      : `All ads are stopped for ${where}. ${pausedCount} campaign(s) confirmed paused by Meta. Nothing can start until an owner or platform admin releases the stop.`,
  };
}

export const adStopService = {
  /** Stop every ad of one client */
  async stopOrganization(organizationId: string, actor: Actor, reason?: unknown): Promise<StopResult> {
    await assertMayStop(organizationId, actor);
    const why = cleanReason(reason);
    let state;
    try {
      state = await engage('ORGANIZATION', organizationId, actor, why);
    } catch (err) {
      logger.error({ organizationId, message: messageOf(err) }, 'Stop All Ads could not set the switch');
      throw new AppError(500, 'ADS_STOP_FAILED', 'The stop could not be saved. Pause the ads in Meta Ads Manager now, then try again.');
    }
    const summary = await pauseClient(organizationId, actor);
    await recordEvent(state.key, { action: state.alreadyEngaged ? 'RERUN' : 'ENGAGED', actor, reason: why, paused: summary.paused.length, failed: summary.failed.length });
    await writeAudit(organizationId, actor, 'AD_STOP_ALL', {
      key: state.key,
      scope: 'ORGANIZATION',
      reason: why,
      paused: summary.paused.length,
      failed: summary.failed.map((f) => f.campaignId),
      autoStartCleared: summary.autoStartCleared,
      alreadyEngaged: state.alreadyEngaged,
    });
    return resultOf('ORGANIZATION', state.engagedAt, state.alreadyEngaged, [summary]);
  },

  /** Stop every ad of every client. One client's failure never stops the others. */
  async stopPlatform(actor: Actor, reason?: unknown): Promise<StopResult> {
    await assertMayStop(undefined, actor);
    const why = cleanReason(reason);
    let state;
    try {
      state = await engage('PLATFORM', undefined, actor, why);
    } catch (err) {
      logger.error({ message: messageOf(err) }, 'Platform-wide Stop All Ads could not set the switch');
      throw new AppError(500, 'ADS_STOP_FAILED', 'The stop could not be saved. Pause the ads in Meta Ads Manager now, then try again.');
    }
    await Campaign.updateMany({ autoActivate: true }, { $set: { autoActivate: false } });
    const orgIds = new Set<string>();
    for (const id of await Campaign.distinct('organizationId', { status: { $ne: 'COMPLETED' }, $or: [{ status: { $in: RUNNING } }, { activatedAt: { $ne: null } }] })) orgIds.add(String(id));
    const organizations: StopSummary[] = [];
    for (const organizationId of orgIds) {
      try {
        const summary = await pauseClient(organizationId, actor);
        organizations.push(summary);
        await writeAudit(organizationId, actor, 'AD_STOP_ALL', {
          key: state.key,
          scope: 'PLATFORM',
          reason: why,
          paused: summary.paused.length,
          failed: summary.failed.map((f) => f.campaignId),
          autoStartCleared: summary.autoStartCleared,
        });
      } catch (err) {
        logger.error({ organizationId, message: messageOf(err) }, 'Platform stop could not finish one client');
        organizations.push({ organizationId, paused: [], failed: [{ campaignId: '', name: '(whole client)', message: messageOf(err) }], autoStartCleared: 0 });
      }
    }
    const result = resultOf('PLATFORM', state.engagedAt, state.alreadyEngaged, organizations);
    await recordEvent(state.key, { action: state.alreadyEngaged ? 'RERUN' : 'ENGAGED', actor, reason: why, paused: result.pausedCount, failed: result.failedCount });
    return result;
  },

  /** Lift one client's stop. Owner or Platform Admin. Campaigns stay paused. */
  async releaseOrganization(organizationId: string, actor: Actor) {
    await assertMayAuthorizeSpend(organizationId, actor);
    const key = killSwitchKey('ORGANIZATION', organizationId);
    const released = await AdsKillSwitch.findOneAndUpdate({ key, engaged: true }, { $set: { engaged: false, releasedBy: personId(actor), releasedAt: new Date() } }, { new: true });
    const platform = await AdsKillSwitch.exists({ key: killSwitchKey('PLATFORM'), engaged: true });
    if (!released) return { released: false, platformStillEngaged: Boolean(platform), message: 'This client was not stopped.' };
    await recordEvent(key, { action: 'RELEASED', actor });
    await writeAudit(organizationId, actor, 'AD_STOP_RELEASED', { key, scope: 'ORGANIZATION' });
    return {
      released: true,
      platformStillEngaged: Boolean(platform),
      message: platform
        ? 'This client\'s stop is released, but the platform-wide stop is still on. Campaigns stay paused until they are restarted.'
        : 'The stop is released. Campaigns stay paused: an owner or platform admin must restart each one.',
    };
  },

  /** Lift the platform-wide stop. Platform Admin only. Client stops stay as they are. */
  async releasePlatform(actor: Actor) {
    await assertMayReleasePlatform(actor);
    const key = killSwitchKey('PLATFORM');
    const released = await AdsKillSwitch.findOneAndUpdate({ key, engaged: true }, { $set: { engaged: false, releasedBy: personId(actor), releasedAt: new Date() } }, { new: true });
    if (!released) return { released: false, message: 'The platform was not stopped.' };
    await recordEvent(key, { action: 'RELEASED', actor });
    const touched: string[] = (await Campaign.distinct('organizationId', {})).map(String);
    for (const organizationId of touched.slice(0, 500)) await writeAudit(organizationId, actor, 'AD_STOP_RELEASED', { key, scope: 'PLATFORM' });
    return { released: true, message: 'The platform-wide stop is released. Campaigns stay paused until an owner or platform admin restarts them. Any client-level stop stays on.' };
  },

  async status(organizationId?: string) {
    const platform = await AdsKillSwitch.findOne({ key: killSwitchKey('PLATFORM') }).lean();
    const client = organizationId ? await AdsKillSwitch.findOne({ key: killSwitchKey('ORGANIZATION', organizationId) }).lean() : null;
    const shape = (s: typeof platform) => ({
      engaged: Boolean(s?.engaged),
      reason: s?.engaged ? s.reason : undefined,
      engagedAt: s?.engaged ? s.engagedAt : undefined,
      releasedAt: s && !s.engaged ? s.releasedAt : undefined,
    });
    return { organization: organizationId ? shape(client) : undefined, platform: shape(platform), history: (organizationId ? client : platform)?.history?.slice(-10) ?? [] };
  },
};
