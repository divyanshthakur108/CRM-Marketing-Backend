import crypto from 'crypto';
import { Types } from 'mongoose';
import { PlanItem, IPlanItem } from '../../models/PlanItem.js';
import { Approval } from '../../models/Approval.js';
import { MetaConnection } from '../../models/index.js';
import { AppError } from '../../utils/AppError.js';
import { computeScheduledAt } from '../../utils/zonedTime.js';
import { reelPublishingService } from '../meta/reels/reelPublishingService.js';
import { PlanItemReelInput } from './validation.js';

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
  if (hasReel(item) && LOCKED.includes(item.publishStatus)) {
    throw new AppError(409, 'REEL_LOCKED', `This Reel is already ${item.publishStatus === 'PUBLISHING' ? 'being sent to' : 'published on'} Facebook, so its ${what} cannot be changed.`);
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
    const tags = input.hashtags.map((t) => t.replace(/^#+/, '').replace(/\s+/g, '')).filter(Boolean);

    const before = reelContentHash(item);
    item.reel = {
      ...(item.reel ? { publicationId: item.reel.publicationId } : {}),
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

export const planReelService = new PlanReelService();
