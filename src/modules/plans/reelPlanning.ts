import crypto from 'crypto';
import { Types } from 'mongoose';
import { PlanItem, IPlanItem } from '../../models/PlanItem.js';
import { Plan } from '../../models/Plan.js';
import { Project } from '../../models/Project.js';
import { Organization } from '../../models/Organization.js';
import { ReelPublication, IReelPublication } from '../../models/ReelPublication.js';
import { Approval } from '../../models/Approval.js';
import { MetaConnection, Membership, User } from '../../models/index.js';
import { AppError } from '../../utils/AppError.js';
import { computeScheduledAt, dayFromInput, zonedDateTimeToUtc } from '../../utils/zonedTime.js';
import { findOrCreateMonthlyPlan } from './monthlyPlan.js';
import { reelPublishingService } from '../meta/reels/reelPublishingService.js';
import { AdMappingInput, PlanItemReelInput, RecoverReelInput, ScheduleReelInput } from './validation.js';
import { adBrowseService } from '../publishing/adBrowseService.js';

/** Loads a calendar item together with the fields that are hidden from normal queries */
export const REEL_SELECT = '+reel.mediaKey +reel.approvedHash';

const REEL_TYPES = ['REEL_9x16', 'INSTAGRAM_REEL'];
const MIN_LEAD_MS = 10 * 60 * 1000; // Facebook needs scheduled posts at least 10 minutes ahead
const LOCKED = ['PUBLISHING', 'PUBLISHED'];

export function hasReel(item: IPlanItem): boolean {
  return !!item.reel?.mediaId;
}

/**
 * Fingerprint of everything an approver signs off on: client, item, video, caption, hashtags, AI label,
 * destination Page and the exact publishing instant. If any of it changes, the fingerprint changes.
 */
export function reelContentHash(item: IPlanItem): string {
  const r = item.reel || {};
  const payload = JSON.stringify({
    org: String(item.organizationId),
    item: String(item._id),
    media: r.mediaId ? String(r.mediaId) : '',
    key: r.mediaKey || '',
    caption: r.caption || '',
    tags: r.hashtags || [],
    ai: r.aiGenerated !== false,
    page: r.pageId || '',
    at: item.scheduledAt ? new Date(item.scheduledAt).toISOString() : '',
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/** True only if an approver approved exactly the content the item holds right now */
export function isReelApproved(item: IPlanItem): boolean {
  return (
    hasReel(item) &&
    item.approvalStatus === 'APPROVED' &&
    !!item.reel?.approvedHash &&
    item.reel.approvedHash === reelContentHash(item)
  );
}

/** Takes approval away (does not save). */
export function dropReelApproval(item: IPlanItem): boolean {
  if (!item.reel) return false;
  const had = !!item.reel.approvedHash || item.approvalStatus === 'APPROVED' || item.approvalStatus === 'PENDING_APPROVAL';
  item.reel.approvedHash = undefined;
  item.reel.approvedAt = undefined;
  item.reel.approvedBy = undefined;
  if (item.reel.people?.approvedBy) {
    // the name goes with the approval it belonged to
    const rest = { ...item.reel.people };
    delete rest.approvedBy;
    item.reel.people = rest;
  }
  if (had) item.approvalStatus = 'DRAFT';
  if (item.publishStatus === 'SCHEDULED') item.publishStatus = 'UNSCHEDULED';
  return had;
}

/** If an approved item no longer matches what was approved, approval is withdrawn (does not save). */
export function syncReelApproval(item: IPlanItem): boolean {
  if (!hasReel(item) || !item.reel?.approvedHash) return false;
  if (item.reel.approvedHash === reelContentHash(item)) return false;
  return dropReelApproval(item);
}

/**
 * After a time change: an approval, granted or still waiting, that described the old content is withdrawn (does not
 * save). `hashBefore` is the content fingerprint from before the change.
 */
export function withdrawApprovalIfChanged(item: IPlanItem, hashBefore: string): boolean {
  if (!hasReel(item) || reelContentHash(item) === hashBefore) return false;
  return dropReelApproval(item);
}

/** Open approval requests for this item no longer describe its content */
export async function supersedePendingApprovals(organizationId: Types.ObjectId, itemId: Types.ObjectId, reason: string) {
  const pending = await Approval.find({ organizationId, planItemId: itemId, status: 'PENDING' });
  for (const a of pending) {
    a.status = 'CHANGES_REQUESTED';
    a.decidedByName = 'System';
    a.decidedAt = new Date();
    a.comments.push({ authorName: 'System', text: reason, createdAt: new Date() });
    await a.save();
  }
}

export function assertNotLocked(item: IPlanItem, what: string) {
  if (!LOCKED.includes(item.publishStatus)) return;
  if (hasReel(item)) {
    throw new AppError(409, 'REEL_LOCKED', `This Reel is already ${item.publishStatus === 'PUBLISHING' ? 'being sent to' : 'published on'} Facebook, so its ${what} cannot be changed.`);
  }
  throw new AppError(409, 'ITEM_LOCKED', `This item is already ${item.publishStatus === 'PUBLISHING' ? 'being published' : 'published'}, so its ${what} cannot be changed. Duplicate it to make a new version.`);
}

/**
 * A video can be sent to a Page only once (the publishing layer refuses a second send), and two Reels should not
 * leave for the same Page in the same minute. Both are refused when planning, not at publishing time.
 * Cancelled items do not count.
 */
export async function assertReelNotDoubleBooked(
  organizationId: Types.ObjectId,
  check: { mediaId?: Types.ObjectId | string; pageId: string; scheduledAt?: Date; exceptItemId?: Types.ObjectId | string }
) {
  const base: Record<string, unknown> = { organizationId, publishStatus: { $ne: 'CANCELLED' }, 'reel.pageId': check.pageId };
  if (check.exceptItemId) base._id = { $ne: check.exceptItemId };
  if (check.mediaId) {
    const same = await PlanItem.findOne({ ...base, 'reel.mediaId': check.mediaId }).select('title scheduledDate scheduledTime');
    if (same) {
      const day = same.scheduledDate ? same.scheduledDate.toISOString().slice(0, 10) : '';
      throw new AppError(409, 'REEL_ALREADY_PLANNED', `This video is already planned as "${same.title}"${day ? ` on ${day} at ${same.scheduledTime}` : ''}. A video can be sent to a Page only once. Cancel that item first, or choose another video.`);
    }
  }
  if (check.scheduledAt) {
    const start = new Date(Math.floor(check.scheduledAt.getTime() / 60_000) * 60_000);
    const clash = await PlanItem.findOne({ ...base, 'reel.mediaId': { $exists: true }, scheduledAt: { $gte: start, $lt: new Date(start.getTime() + 60_000) } }).select('title');
    if (clash) throw new AppError(409, 'REEL_SLOT_TAKEN', `Another Reel ("${clash.title}") is already planned for this Page at the same time. Choose a different time.`);
  }
}

const CONTENT_FIELDS = ['title', 'type', 'channel', 'topic', 'creativeBrief', 'copySnippet', 'previewUrl', 'targetAudience', 'ctaText', 'isPaid', 'proposedBudget', 'activityType', 'endDate', 'companyName', 'campaignName', 'budget', 'durationDays', 'headline'] as const;
/** Fields of an edit request that change what the item says or costs (not its schedule or status) */
export const touchesContent = (data: object) => CONTENT_FIELDS.some((f) => (data as Record<string, unknown>)[f] !== undefined);

/**
 * What an edit may not do to an item in its current state. Published content stays as it was published, an item
 * being sent cannot be changed or stopped, and a cancelled item is not edited (duplicate it instead).
 */
export function assertEditAllowed(item: IPlanItem, data: { publishStatus?: string } & object) {
  const state = item.publishStatus;
  if (touchesContent(data) && ['PUBLISHING', 'PUBLISHED'].includes(state)) {
    throw new AppError(409, 'PUBLISHED_IMMUTABLE', state === 'PUBLISHED' ? 'Published content cannot be edited. Duplicate it to make a new version.' : 'This item is being published right now, so it cannot be edited.');
  }
  if (touchesContent(data) && state === 'CANCELLED') {
    throw new AppError(409, 'ITEM_CANCELLED', 'A cancelled item cannot be edited. Duplicate it to make a new version.');
  }
  if (data.publishStatus && data.publishStatus !== state) {
    if (state === 'PUBLISHED') throw new AppError(409, 'ALREADY_PUBLISHED', 'This item is already published, so its schedule cannot be paused or cancelled. A published post can only be removed on the platform itself.');
    if (state === 'PUBLISHING' && ['PAUSED', 'CANCELLED'].includes(data.publishStatus)) throw new AppError(409, 'REEL_IN_PROGRESS', 'This item is being published right now, so it cannot be paused or cancelled.');
  }
}

/** What the browser needs to show a Reel on a calendar item (no file paths, no fingerprints) */
export interface ReelView {
  previewUrl?: string;
  pageName?: string;
  postUrl?: string;
  publicationState?: string;
}

/** Plain JSON of calendar items with the preview link, Page name and Facebook link of their Reel added */
export async function withReelViews<T extends IPlanItem>(organizationId: Types.ObjectId, items: T[]): Promise<Array<Record<string, unknown>>> {
  const withReel = items.filter((i) => i.reel?.mediaId);
  if (withReel.length === 0) return items.map((i) => i.toJSON() as unknown as Record<string, unknown>);
  const [keyed, conn, pubs] = await Promise.all([
    PlanItem.find({ _id: { $in: withReel.map((i) => i._id) }, organizationId }).select('+reel.mediaKey'),
    MetaConnection.findOne({ organizationId }).select('facebookPage.pageId facebookPage.pageName'),
    ReelPublication.find({ organizationId, _id: { $in: withReel.map((i) => i.reel?.publicationId).filter(Boolean) } }).select('state postUrl'),
  ]);
  const keys = new Map(keyed.map((k) => [String(k._id), k.reel?.mediaKey]));
  const pubById = new Map(pubs.map((p) => [String(p._id), p]));
  return items.map((i) => {
    const json = i.toJSON() as unknown as Record<string, unknown> & { reel?: Record<string, unknown> };
    if (!i.reel?.mediaId) return json;
    const key = keys.get(String(i._id));
    const pub = i.reel.publicationId ? pubById.get(String(i.reel.publicationId)) : undefined;
    const view: ReelView = {
      previewUrl: key ? `/storage/${key}` : undefined,
      pageName: conn?.facebookPage?.pageId === i.reel.pageId ? conn?.facebookPage?.pageName : undefined,
      postUrl: pub?.postUrl,
      publicationState: pub?.state,
    };
    return { ...json, reelView: view };
  });
}

/** Runs jobs for the same key one after another (in this server process) */
const orgLocks = new Map<string, Promise<unknown>>();
async function withOrgLock<T>(key: string, job: () => Promise<T>): Promise<T> {
  const previous = orgLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(job);
  const tail = run.catch(() => undefined);
  orgLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (orgLocks.get(key) === tail) orgLocks.delete(key);
  }
}

class PlanReelService {
  private async load(organizationId: string, itemId: string): Promise<IPlanItem> {
    if (!Types.ObjectId.isValid(itemId)) throw AppError.notFound('Plan item not found');
    const item = await PlanItem.findOne({ _id: itemId, organizationId: new Types.ObjectId(organizationId) }).select(REEL_SELECT);
    if (!item) throw AppError.notFound('Plan item not found');
    return item;
  }

  private async currentPageId(organizationId: string): Promise<string> {
    const conn = await MetaConnection.findOne({ organizationId: new Types.ObjectId(organizationId) });
    if (!conn?.facebookPage?.connected || !conn.facebookPage.pageId) {
      throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Connect your Facebook Page first (Connections page).');
    }
    return conn.facebookPage.pageId;
  }

  async setReel(organizationId: string, itemId: string, input: PlanItemReelInput) {
    const item = await this.load(organizationId, itemId);
    if (!REEL_TYPES.includes(item.type)) throw new AppError(422, 'NOT_A_REEL_ITEM', 'Only Reel items can carry a Facebook Reel.');
    if (!['FACEBOOK', 'BOTH'].includes(item.channel)) throw new AppError(422, 'NOT_A_FACEBOOK_ITEM', 'This item is not set to publish on Facebook.');
    assertNotLocked(item, 'video and caption');
    if (item.publishStatus === 'CANCELLED') throw new AppError(409, 'ITEM_CANCELLED', 'This item was cancelled.');

    const media = await reelPublishingService.resolveOwnedMedia(organizationId, input.mediaId);
    const pageId = await this.currentPageId(organizationId);
    if (String(item.reel?.mediaId || '') !== String(media.mediaId)) await assertReelNotDoubleBooked(item.organizationId, { mediaId: media.mediaId, pageId, exceptItemId: item._id });
    const tags = input.hashtags.map((t) => t.replace(/^#+/, '').replace(/\s+/g, '')).filter(Boolean);

    const before = reelContentHash(item);
    item.reel = {
      // the history of the item survives a change of video or text
      ...(item.reel ? { publicationId: item.reel.publicationId, people: item.reel.people, log: item.reel.log } : {}),
      mediaId: media.mediaId,
      mediaKey: media.key,
      mediaTitle: media.title,
      caption: input.caption,
      hashtags: tags,
      aiGenerated: input.aiGenerated,
      pageId,
      approvedHash: item.reel?.approvedHash,
      approvedAt: item.reel?.approvedAt,
      approvedBy: item.reel?.approvedBy,
    };
    const changed = before !== reelContentHash(item);
    if (changed) {
      dropReelApproval(item);
      await supersedePendingApprovals(item.organizationId, item._id, 'The video, caption, hashtags or Page was changed after this was submitted. Please submit it again.');
    }
    item.version += 1;
    await item.save();
    return PlanItem.findById(item._id);
  }

  /**
   * Checks with Meta that the ad really sits inside the ad set and campaign of the connected account,
   * and returns what to store. Read-only: nothing is created, changed, activated or spent.
   */
  private async verifiedAdMapping(organizationId: string, input: AdMappingInput, userId?: string) {
    const { account, campaign, adSet, ad } = await adBrowseService.verifyChain(organizationId, input);
    return {
      adAccountId: account.id,
      campaignId: campaign.id,
      adSetId: adSet.id,
      adId: ad.id,
      objective: campaign.objective,
      snapshot: { account, campaign, adSet, ad, fetchedAt: new Date().toISOString() } as Record<string, unknown>,
      linkedAt: new Date(),
      ...(userId && Types.ObjectId.isValid(userId) ? { linkedBy: new Types.ObjectId(userId) } : {}),
    };
  }

  /** Change how an item is delivered and which existing ad it is linked to. A link only: no ad is created or switched on. */
  async setAdMapping(organizationId: string, itemId: string, input: { publishingType: 'ORGANIC' | 'PAID_AD' | 'ORGANIC_AND_PAID'; adMapping?: AdMappingInput }, userId?: string) {
    const item = await this.load(organizationId, itemId);
    if (!hasReel(item)) throw new AppError(422, 'NOT_A_REEL', 'Only Reel items can be linked to an ad here.');
    if (item.publishStatus === 'CANCELLED') throw new AppError(409, 'ITEM_CANCELLED', 'This item was cancelled.');
    if (input.publishingType === 'ORGANIC') {
      item.publishingType = 'ORGANIC';
      item.adMapping = undefined;
    } else {
      // asked of Meta BEFORE anything is saved
      item.adMapping = await this.verifiedAdMapping(organizationId, input.adMapping!, userId);
      item.publishingType = input.publishingType;
      if (input.publishingType === 'PAID_AD' && ['PENDING_APPROVAL', 'APPROVED'].includes(item.approvalStatus)) {
        // a Reel that is no longer going to be posted organically must not stay queued for posting
        dropReelApproval(item);
        await supersedePendingApprovals(item.organizationId, item._id, 'This item was changed to Paid Ad only, so it is not published organically.');
      }
    }
    item.version += 1;
    await item.save();
    return PlanItem.findById(item._id);
  }

  /** A team member of THIS organization who is still active; anyone else is refused */
  private async resolveAgent(orgId: Types.ObjectId, userId: string) {
    const member = Types.ObjectId.isValid(userId) ? await Membership.findOne({ organizationId: orgId, userId, status: 'ACTIVE' }) : null;
    const user = member ? await User.findById(userId).select('fullName email') : null;
    if (!user) throw new AppError(422, 'AGENT_NOT_FOUND', 'That team member is not active in this organization.');
    return { userId: user._id as Types.ObjectId, name: (user.fullName || user.email).slice(0, 160) };
  }

  /** "Schedule to Facebook": an existing generated video becomes a calendar item (still needs approval) */
  async scheduleFromVideo(organizationId: string, input: ScheduleReelInput, userId?: string) {
    // One at a time per organization: two identical requests sent together (a double click) must not both pass the
    // "already planned" check before either has been saved
    return withOrgLock(organizationId, () => this.scheduleFromVideoUnlocked(organizationId, input, userId));
  }

  private async scheduleFromVideoUnlocked(organizationId: string, input: ScheduleReelInput, userId?: string) {
    const orgId = new Types.ObjectId(organizationId);
    const project = Types.ObjectId.isValid(input.projectId) ? await Project.findOne({ _id: input.projectId, organizationId: orgId }) : null;
    if (!project) throw AppError.notFound('Project not found');
    const media = await reelPublishingService.resolveOwnedMedia(organizationId, input.mediaId);
    const pageForNew = await this.currentPageId(organizationId); // fail early, before anything is created
    await assertReelNotDoubleBooked(orgId, { mediaId: media.mediaId, pageId: pageForNew, scheduledAt: zonedDateTimeToUtc(dayFromInput(input.scheduledDate), input.scheduledTime, input.timezone) });
    const assignedTo = input.assignedAgentId ? await this.resolveAgent(orgId, input.assignedAgentId) : undefined;
    // the ad link is checked with Meta before anything is created
    const adMapping = input.adMapping && input.publishingType && input.publishingType !== 'ORGANIC' ? await this.verifiedAdMapping(organizationId, input.adMapping, userId) : undefined;

    const day = dayFromInput(input.scheduledDate);
    const plan = await findOrCreateMonthlyPlan(orgId, project._id as Types.ObjectId, day);
    const title = (input.title || media.title || 'Facebook Reel').slice(0, 160);
    const item = await PlanItem.create({
      organizationId: orgId,
      planId: plan._id,
      projectId: project._id,
      projectName: project.name,
      title,
      type: 'REEL_9x16',
      channel: 'FACEBOOK',
      scheduledDate: new Date(Date.UTC(day.y, day.m - 1, day.d)),
      scheduledTime: input.scheduledTime,
      scheduledAt: zonedDateTimeToUtc(day, input.scheduledTime, input.timezone),
      timezone: input.timezone,
      topic: title,
      creativeBrief: input.creativeBrief || 'Existing generated video scheduled for Facebook.',
      ...(input.copySnippet ? { copySnippet: input.copySnippet } : {}),
      ...(input.ctaText ? { ctaText: input.ctaText } : {}),
      ...(input.landingUrl ? { landingUrl: input.landingUrl } : {}),
      ...(input.companyName ? { companyName: input.companyName } : {}),
      ...(input.campaignName ? { campaignName: input.campaignName } : {}),
      ...(input.budget != null ? { budget: input.budget } : {}),
      ...(input.durationDays != null ? { durationDays: input.durationDays } : {}),
      ...(input.headline ? { headline: input.headline } : {}),
      ...(assignedTo ? { assignedTo } : {}),
      ...(input.publishingType ? { publishingType: input.publishingType } : {}),
      ...(adMapping ? { adMapping } : {}),
      approvalStatus: 'DRAFT',
      publishStatus: 'UNSCHEDULED',
      version: 1,
    });
    await Plan.updateOne({ _id: plan._id }, { $inc: { itemsCount: 1 } });
    return this.setReel(organizationId, String(item._id), { mediaId: input.mediaId, caption: input.caption, hashtags: input.hashtags, aiGenerated: input.aiGenerated });
  }

  async clearReel(organizationId: string, itemId: string) {
    const item = await this.load(organizationId, itemId);
    assertNotLocked(item, 'video');
    dropReelApproval(item);
    item.reel = undefined;
    await supersedePendingApprovals(item.organizationId, item._id, 'The Reel was removed from this item.');
    item.version += 1;
    await item.save();
    return PlanItem.findById(item._id);
  }

  async requestApproval(organizationId: string, itemId: string, userName: string, userId: string) {
    const item = await this.load(organizationId, itemId);
    if (!hasReel(item) || !item.reel?.caption || !item.reel.pageId) throw new AppError(422, 'REEL_INCOMPLETE', 'Choose a video and write a caption first.');
    assertNotLocked(item, 'approval');
    if (item.publishingType === 'PAID_AD') {
      throw new AppError(409, 'PAID_ONLY_NOT_PUBLISHABLE', 'This Reel is set to Paid Ad only, so it is not published on the Page. Paid delivery is not available from the calendar yet. Change it to Organic or Organic + Paid to publish it.');
    }
    if (item.publishStatus === 'CANCELLED') throw new AppError(409, 'ITEM_CANCELLED', 'This item was cancelled.');

    const pageId = await this.currentPageId(organizationId);
    if (pageId !== item.reel.pageId) {
      throw new AppError(409, 'REEL_PAGE_CHANGED', 'The connected Facebook Page changed. Save the Reel again to use the current Page.');
    }
    // Always rebuild the exact instant from day + time + time zone (older items may hold a wrong one)
    item.scheduledAt = computeScheduledAt(item.scheduledDate, item.scheduledTime, item.timezone);
    if (item.scheduledAt.getTime() < Date.now() + MIN_LEAD_MS) {
      throw new AppError(422, 'SCHEDULE_IN_PAST', 'Choose a publishing time at least 10 minutes from now.');
    }

    await supersedePendingApprovals(item.organizationId, item._id, 'A newer approval request replaced this one.');
    dropReelApproval(item);
    item.approvalStatus = 'PENDING_APPROVAL';
    item.version += 1;
    await item.save();

    const approval = await Approval.create({
      organizationId: item.organizationId,
      entityType: 'PLAN_ITEM',
      planItemId: item._id,
      title: `${item.title} (Facebook Reel)`,
      status: 'PENDING',
      contentHash: reelContentHash(item),
      requestedBy: new Types.ObjectId(userId),
      factChecklist: { priceVerified: false, bedroomsVerified: false, amenitiesVerified: false, ctaVerified: false, reraDisclaimerVerified: false },
      comments: [
        {
          authorId: new Types.ObjectId(userId),
          authorName: userName,
          text: `Reel submitted: "${item.reel.mediaTitle || 'video'}", to be published ${item.scheduledAt.toISOString()} on the connected Page. Video, caption, Page and time are fixed until this is decided.`,
          createdAt: new Date(),
        },
      ],
    });
    return { item: await PlanItem.findById(item._id), approvalId: approval._id };
  }

  /**
   * Safe recovery of a FAILED Reel. Facebook is asked first (an unclear earlier attempt may in fact have gone through);
   * only when it is clearly not on Facebook can a new time be chosen. Approval is always withdrawn, so a fresh approval
   * is needed, and nothing is sent from here: the worker only sends approved items.
   */
  async recover(organizationId: string, itemId: string, input: RecoverReelInput, userName: string) {
    const item = await this.load(organizationId, itemId);
    if (!hasReel(item)) throw new AppError(422, 'REEL_INCOMPLETE', 'This item has no Reel.');
    if (item.publishStatus !== 'FAILED') throw new AppError(409, 'REEL_NOT_FAILED', 'Only a failed Reel can be recovered.');
    const orgId = new Types.ObjectId(organizationId);

    let rec: IReelPublication | null = item.reel?.publicationId ? await ReelPublication.findOne({ _id: item.reel.publicationId, organizationId: orgId }) : null;
    if (rec && rec.videoId && (rec.state === 'PROCESSING' || rec.state === 'UNCERTAIN')) {
      try {
        rec = await reelPublishingService.refreshStatus(organizationId, String(rec._id));
      } catch {
        throw new AppError(409, 'REEL_RECONCILE_FAILED', 'Could not ask Facebook whether this Reel went out. Try again in a few minutes, or check your Page.');
      }
    }
    if (rec && (rec.state === 'PUBLISHED' || rec.state === 'DRAFT')) {
      if (rec.state === 'PUBLISHED') {
        await PlanItem.updateOne({ _id: item._id, organizationId: orgId }, { $set: { publishStatus: 'PUBLISHED', 'reel.uncertain': false }, $unset: { 'reel.lastError': '', 'reel.lastErrorCode': '' } });
      }
      throw new AppError(409, 'REEL_ALREADY_ON_FACEBOOK', rec.state === 'PUBLISHED' ? 'Facebook shows this Reel is already published. It was not sent again, and the Calendar now shows Published.' : 'Facebook already has this video as a draft. It was not sent again; check your Page.');
    }
    if ((rec && ['UPLOADING', 'PROCESSING', 'UNCERTAIN'].includes(rec.state)) || (!rec && item.reel?.uncertain)) {
      throw new AppError(409, 'REEL_STILL_UNCERTAIN', 'Facebook has not confirmed what happened to this Reel. Check your Page first; it cannot be sent again until the earlier attempt is settled.');
    }

    const day = dayFromInput(input.scheduledDate);
    const at = zonedDateTimeToUtc(day, input.scheduledTime, input.timezone);
    if (at.getTime() < Date.now() + MIN_LEAD_MS) throw new AppError(422, 'SCHEDULE_IN_PAST', 'Choose a publishing time at least 10 minutes from now.');

    await supersedePendingApprovals(item.organizationId, item._id, 'The Reel was rescheduled after a failure.');
    item.scheduledDate = new Date(Date.UTC(day.y, day.m - 1, day.d));
    item.scheduledTime = input.scheduledTime;
    item.timezone = input.timezone;
    item.scheduledAt = at;
    dropReelApproval(item);
    item.approvalStatus = 'DRAFT';
    item.publishStatus = 'UNSCHEDULED';
    if (item.reel) {
      item.reel.lastError = undefined;
      item.reel.lastErrorCode = undefined;
      item.reel.uncertain = undefined;
      item.reel.attempts = 0;
      item.reel.claimedAt = undefined;
      item.reel.publicationId = undefined;
    }
    item.version += 1;
    await item.save();
    await PlanItem.updateOne({ _id: item._id }, { $push: { 'reel.log': { $each: [{ at: new Date(), event: 'recovered', detail: `${userName} chose a new time; fresh approval needed` }], $slice: -40 } } });
    return PlanItem.findById(item._id);
  }

  /** Called before an approver's APPROVED decision is saved: refuses it if the content moved on. */
  async assertApprovalCurrent(organizationId: string, approval: { planItemId?: Types.ObjectId; contentHash?: string; status: string }) {
    if (!approval.planItemId) return;
    const item = await PlanItem.findOne({ _id: approval.planItemId, organizationId: new Types.ObjectId(organizationId) }).select(REEL_SELECT);
    if (!item || !hasReel(item)) return;
    if (!approval.contentHash) {
      throw new AppError(409, 'APPROVAL_STALE', 'This item has a Facebook Reel. Submit it for approval again so the approver sees the exact video.');
    }
    if (approval.status !== 'PENDING') throw new AppError(409, 'APPROVAL_ALREADY_DECIDED', 'This approval was already decided. Submit the Reel again.');
    const pageId = await this.currentPageId(organizationId);
    if (approval.contentHash !== reelContentHash(item) || pageId !== item.reel?.pageId) {
      throw new AppError(409, 'APPROVAL_STALE', 'The video, caption, Page or time changed after this was submitted. Submit it again.');
    }
    if (!item.scheduledAt || item.scheduledAt.getTime() < Date.now() + MIN_LEAD_MS) {
      throw new AppError(422, 'SCHEDULE_IN_PAST', 'The publishing time is too close or already past. Pick a new time and submit again.');
    }
  }

  /** After the decision is saved: an approval of a Reel makes it Scheduled; anything else removes approval. */
  async applyDecision(organizationId: string, planItemId: Types.ObjectId, decision: 'APPROVED' | 'CHANGES_REQUESTED', userId: string) {
    const item = await PlanItem.findOne({ _id: planItemId, organizationId: new Types.ObjectId(organizationId) }).select(REEL_SELECT);
    if (!item || !hasReel(item) || !item.reel) return;
    if (decision === 'APPROVED') {
      item.approvalStatus = 'APPROVED';
      item.reel.approvedHash = reelContentHash(item);
      item.reel.approvedAt = new Date();
      item.reel.approvedBy = new Types.ObjectId(userId);
      item.reel.lastError = undefined;
      item.reel.lastErrorCode = undefined;
      item.reel.uncertain = undefined;
      if (!['PAUSED', 'CANCELLED', 'PUBLISHING', 'PUBLISHED'].includes(item.publishStatus)) item.publishStatus = 'SCHEDULED';
    } else {
      dropReelApproval(item);
      item.approvalStatus = 'CHANGES_REQUESTED';
    }
    await item.save();
  }
}

/** Everything an approver needs to judge a Reel approval: video, caption, Page, time, project and client */
export async function reelApprovalDetails(organizationId: Types.ObjectId, planItemIds: Types.ObjectId[]) {
  if (planItemIds.length === 0) return new Map<string, Record<string, unknown>>();
  const [items, org, conn] = await Promise.all([
    PlanItem.find({ _id: { $in: planItemIds }, organizationId, 'reel.mediaId': { $exists: true } }).select('+reel.mediaKey'),
    Organization.findById(organizationId).select('name'),
    MetaConnection.findOne({ organizationId }).select('facebookPage.pageId facebookPage.pageName'),
  ]);
  const out = new Map<string, Record<string, unknown>>();
  for (const i of items) {
    const r = i.reel!;
    out.set(String(i._id), {
      planItemId: String(i._id),
      title: i.title,
      projectName: i.projectName,
      clientName: org?.name,
      mediaTitle: r.mediaTitle,
      previewUrl: r.mediaKey ? `/storage/${r.mediaKey}` : undefined,
      caption: r.caption,
      hashtags: r.hashtags || [],
      aiGenerated: r.aiGenerated !== false,
      pageId: r.pageId,
      pageName: conn?.facebookPage?.pageId === r.pageId ? conn?.facebookPage?.pageName : undefined,
      scheduledAt: i.scheduledAt,
      scheduledTime: i.scheduledTime,
      timezone: i.timezone,
      itemApprovalStatus: i.approvalStatus,
      itemPublishStatus: i.publishStatus,
    });
  }
  return out;
}

/** The real project record behind a calendar item, for the approver's fact checks. Missing facts stay missing. */
export async function approvalProjectFacts(organizationId: Types.ObjectId, planItemIds: Types.ObjectId[]) {
  const out = new Map<string, Record<string, unknown>>();
  if (planItemIds.length === 0) return out;
  const items = await PlanItem.find({ _id: { $in: planItemIds }, organizationId }).select('projectId');
  const projects = await Project.find({ _id: { $in: items.map((i) => i.projectId).filter(Boolean) }, organizationId }).select('name reraNumber priceRange subtype details amenities');
  const byId = new Map(projects.map((p) => [String(p._id), p]));
  for (const i of items) {
    const p = i.projectId ? byId.get(String(i.projectId)) : undefined;
    if (!p) continue;
    const d = (p.details || {}) as Record<string, unknown>;
    const bhk = d.bhk ?? d.bedrooms ?? d.configuration;
    out.set(String(i._id), {
      projectName: p.name,
      reraNumber: p.reraNumber?.trim() || undefined,
      priceDisplay: p.priceRange?.display?.trim() || undefined,
      configuration: bhk !== undefined && bhk !== null && String(bhk).trim() ? `${String(bhk)}${/bhk/i.test(String(bhk)) ? '' : ' BHK'}` : undefined,
      propertyType: p.subtype || undefined,
      amenities: Array.isArray(p.amenities) ? p.amenities.filter(Boolean).slice(0, 30) : [],
    });
  }
  return out;
}

export const planReelService = new PlanReelService();
