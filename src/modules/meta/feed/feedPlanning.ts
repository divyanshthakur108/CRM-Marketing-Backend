/**
 * A single photo on a calendar item (Facebook feed post): choose the image, label it, write the caption, and fingerprint
 * everything an approver signs off on. This file only prepares and checks content; sending is in feedPublishingService.
 *
 * Nothing here touches the Reel flow (PlanItem.reel, reelPlanning, reelScheduler).
 */
import crypto from 'crypto';
import { Types } from 'mongoose';
import { PlanItem, IPlanItem } from '../../../models/PlanItem.js';
import { MediaAsset, IMediaAsset } from '../../../models/MediaAsset.js';
import { Project } from '../../../models/Project.js';
import { MetaConnection } from '../../../models/MetaConnection.js';
import { AppError } from '../../../utils/AppError.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { mediaService } from '../../media/service.js';
import { supersedePendingApprovals } from '../../plans/reelPlanning.js';
import { AssetLabel, badgeFor, composeCaption, assertCaptionUsable, isAssetLabel } from './feedLabels.js';
import { checkPhoto } from './photoCheck.js';
import { renderBadgedCopy } from './feedImage.js';

/** Loads a calendar item together with the fields that are hidden from normal queries */
export const PHOTO_SELECT = '+photo.postedMediaKey +photo.sha256 +photo.approvedHash';

const LOCKED = ['PUBLISHING', 'PUBLISHED'];
/** Only a still-image calendar post can carry a feed photo */
const PHOTO_TYPES = ['POST_4x5'];

export function hasPhoto(item: IPlanItem): boolean {
  return !!item.photo?.postedMediaId;
}

/** The exact text that will be posted (caption plus label note) */
export function finalCaptionOf(item: IPlanItem): string {
  const p = item.photo;
  if (!p?.assetLabel) return '';
  return composeCaption(p.caption || '', { label: p.assetLabel, aiAssisted: p.aiAssisted });
}

/**
 * Fingerprint of everything an approver signs off on: client, item, the exact file (id, key and SHA-256), the final caption
 * (with its label note), the label, the destination Page and the exact publishing instant. Any change changes it.
 */
export function feedContentHash(item: IPlanItem): string {
  const p = item.photo || {};
  const payload = JSON.stringify({
    org: String(item.organizationId),
    item: String(item._id),
    media: p.postedMediaId ? String(p.postedMediaId) : '',
    key: p.postedMediaKey || '',
    sha: p.sha256 || '',
    caption: finalCaptionOf(item),
    label: p.assetLabel || '',
    ai: p.assetLabel === 'ENHANCED' ? !!p.aiAssisted : false,
    badge: p.badge || '',
    page: p.pageId || '',
    at: item.scheduledAt ? new Date(item.scheduledAt).toISOString() : '',
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/** True only if an approver approved exactly the content the item holds right now */
export function isFeedApproved(item: IPlanItem): boolean {
  return hasPhoto(item) && item.approvalStatus === 'APPROVED' && !!item.photo?.approvedHash && item.photo.approvedHash === feedContentHash(item);
}

/** Takes approval away (does not save). */
export function dropFeedApproval(item: IPlanItem): boolean {
  if (!item.photo) return false;
  const had = !!item.photo.approvedHash || item.approvalStatus === 'APPROVED' || item.approvalStatus === 'PENDING_APPROVAL';
  item.photo.approvedHash = undefined;
  item.photo.approvedAt = undefined;
  item.photo.approvedBy = undefined;
  if (had) item.approvalStatus = 'DRAFT';
  if (item.publishStatus === 'SCHEDULED') item.publishStatus = 'UNSCHEDULED';
  return had;
}

export function assertFeedNotLocked(item: IPlanItem, what: string) {
  if (hasPhoto(item) && LOCKED.includes(item.publishStatus)) {
    throw new AppError(409, 'FEED_LOCKED', `This photo post is already ${item.publishStatus === 'PUBLISHING' ? 'being sent to' : 'published on'} Facebook, so its ${what} cannot be changed.`);
  }
}

export interface SetPhotoInput {
  mediaId: string;
  caption: string;
  /** Required. There is no default: a person must choose. */
  assetLabel: AssetLabel | undefined;
  /** Required for ENHANCED: was AI used to enhance it? */
  aiAssisted?: boolean;
  /** Required for ENHANCED unless the image already has its original linked */
  originalMediaId?: string;
  altText?: string;
  /** The person who confirmed the label */
  userId: string;
}

const baseName = (filename: string) => filename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9-_]+/g, '-').slice(0, 40) || 'photo';

class PlanFeedService {
  private async load(organizationId: string, itemId: string): Promise<IPlanItem> {
    if (!Types.ObjectId.isValid(itemId)) throw AppError.notFound('Plan item not found');
    const item = await PlanItem.findOne({ _id: itemId, organizationId: new Types.ObjectId(organizationId) }).select(PHOTO_SELECT);
    if (!item) throw AppError.notFound('Plan item not found');
    return item;
  }

  private async ownedImage(organizationId: string, mediaId: string, what: string): Promise<IMediaAsset> {
    const asset = Types.ObjectId.isValid(mediaId) ? await MediaAsset.findOne({ _id: mediaId, organizationId: new Types.ObjectId(organizationId) }) : null;
    if (!asset) throw new AppError(404, 'MEDIA_NOT_FOUND', `The ${what} image was not found in this client's media library.`);
    if (asset.type !== 'IMAGE') throw new AppError(422, 'MEDIA_NOT_IMAGE', `The ${what} must be an image.`);
    return asset;
  }

  private async currentPageId(organizationId: string): Promise<string> {
    const conn = await MetaConnection.findOne({ organizationId: new Types.ObjectId(organizationId) });
    if (!conn?.facebookPage?.connected || !conn.facebookPage.pageId) {
      throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Connect your Facebook Page first (Connections page).');
    }
    return conn.facebookPage.pageId;
  }

  async setPhoto(organizationId: string, itemId: string, input: SetPhotoInput) {
    const item = await this.load(organizationId, itemId);
    if (item.reel?.mediaId) throw new AppError(409, 'ITEM_HAS_REEL', 'This item carries a Facebook Reel, so it cannot also carry a photo.');
    if (!PHOTO_TYPES.includes(item.type)) throw new AppError(422, 'NOT_A_PHOTO_ITEM', 'Only still-image post items can carry a Facebook photo.');
    if (!['FACEBOOK', 'BOTH'].includes(item.channel)) throw new AppError(422, 'NOT_A_FACEBOOK_ITEM', 'This item is not set to publish on Facebook.');
    assertFeedNotLocked(item, 'photo and caption');
    if (item.publishStatus === 'CANCELLED') throw new AppError(409, 'ITEM_CANCELLED', 'This item was cancelled.');

    // 1. the label: chosen by a person, never assumed
    if (!isAssetLabel(input.assetLabel)) {
      throw new AppError(422, 'LABEL_REQUIRED', 'Choose what this image is: an actual photo, an enhanced photo, or an illustrative image. A photo without a label cannot be posted.');
    }
    const label = input.assetLabel;
    if (label === 'ENHANCED' && typeof input.aiAssisted !== 'boolean') {
      throw new AppError(422, 'AI_FLAG_REQUIRED', 'Say whether AI was used to enhance this photo (yes or no).');
    }
    const aiAssisted = label === 'ENHANCED' ? input.aiAssisted === true : false;

    // 2. the image: this client's own, approved, with rights confirmed
    const asset = await this.ownedImage(organizationId, input.mediaId, 'chosen');
    if (!(asset.isApproved && asset.approvalStatus === 'APPROVED' && asset.rightsConsent?.confirmed)) {
      throw new AppError(422, 'MEDIA_NOT_APPROVED', 'Only approved images with confirmed rights can be posted.');
    }
    if (asset.actualOrIllustrative === 'ILLUSTRATIVE' && label === 'ACTUAL') {
      throw new AppError(422, 'PHOTO_LABEL_CONFLICT', 'This image is marked illustrative in the media library, so it cannot be posted as an actual photo.');
    }

    // 3. ENHANCED needs its untouched original linked (AGENTS.md: the original is always kept)
    let originalId: Types.ObjectId | undefined;
    if (label === 'ENHANCED') {
      const wanted = input.originalMediaId || (asset.originalMediaId ? String(asset.originalMediaId) : '');
      if (!wanted || wanted === String(asset._id)) {
        throw new AppError(422, 'ORIGINAL_REQUIRED', 'An enhanced photo needs its untouched original linked. Choose the original image.');
      }
      const original = await this.ownedImage(organizationId, wanted, 'original');
      originalId = original._id as Types.ObjectId;
    }

    // 4. the Page, and the caption (with the label note) checked against the project's real RERA number
    const pageId = await this.currentPageId(organizationId);
    const finalCaption = composeCaption(input.caption || '', { label, aiAssisted });
    const project = await Project.findOne({ _id: item.projectId, organizationId: item.organizationId }).select('reraNumber');
    assertCaptionUsable(finalCaption, project?.reraNumber);

    // 5. the file itself: real JPEG or PNG, within Facebook's size limit
    let original: Buffer;
    try {
      original = await defaultStorage.download(asset.storageKey);
    } catch {
      throw new AppError(404, 'MEDIA_FILE_MISSING', 'The image file could not be found in storage.');
    }
    const check = await checkPhoto(original);

    // 6. the file that is sent: the original itself, or a badged COPY (ILLUSTRATIVE and AI-ENHANCED only)
    let postedAsset: IMediaAsset = asset;
    let postedBuffer = original;
    const badge = badgeFor({ label, aiAssisted });
    if (badge) {
      postedBuffer = await renderBadgedCopy(original, badge, check.mime);
      await checkPhoto(postedBuffer); // the copy must also be sendable (size, readable)
      postedAsset = await mediaService.uploadMedia(
        organizationId,
        { buffer: postedBuffer, originalname: `feed-${baseName(asset.filename)}.${check.ext}`, mimetype: check.mime, size: postedBuffer.length },
        {
          projectId: asset.projectId ? String(asset.projectId) : String(item.projectId),
          category: asset.category,
          actualOrIllustrative: asset.actualOrIllustrative,
          rightsConsent: true,
          approvalStatus: 'APPROVED',
          tags: ['feed-copy', badge],
          userId: input.userId,
        }
      );
      postedAsset.originalMediaId = asset._id as Types.ObjectId; // the untouched file stays linked
      await postedAsset.save();
    }
    // the enhanced image remembers its original, so the link survives
    if (label === 'ENHANCED' && originalId && !asset.originalMediaId) {
      asset.originalMediaId = originalId;
      await asset.save();
    }

    // 7. an earlier badged copy made for this item is no longer needed (never the original, never a published one)
    const previous = item.photo?.postedMediaId;
    if (previous && String(previous) !== String(postedAsset._id) && String(previous) !== String(item.photo?.mediaId)) {
      const old = await MediaAsset.findOne({ _id: previous, organizationId: item.organizationId, tags: 'feed-copy' });
      if (old) {
        await defaultStorage.delete(old.storageKey).catch(() => undefined);
        await MediaAsset.deleteOne({ _id: old._id });
      }
    }

    const sha256 = crypto.createHash('sha256').update(postedBuffer).digest('hex');
    const before = feedContentHash(item);
    item.photo = {
      mediaId: asset._id as Types.ObjectId,
      postedMediaId: postedAsset._id as Types.ObjectId,
      postedMediaKey: postedAsset.storageKey,
      sha256,
      originalMediaId: originalId ?? (asset.originalMediaId as Types.ObjectId | undefined),
      caption: (input.caption || '').trim(),
      assetLabel: label,
      aiAssisted,
      badge: badge ?? undefined,
      labelConfirmedBy: Types.ObjectId.isValid(input.userId) ? new Types.ObjectId(input.userId) : undefined,
      labelConfirmedAt: new Date(),
      altText: input.altText?.trim() || undefined,
      pageId,
      // a new choice never keeps an old approval; it is dropped below when the content changed
      approvedHash: item.photo?.approvedHash,
      approvedAt: item.photo?.approvedAt,
      approvedBy: item.photo?.approvedBy,
      log: item.photo?.log,
    };
    if (before !== feedContentHash(item)) {
      dropFeedApproval(item);
      await supersedePendingApprovals(item.organizationId, item._id, 'The photo, caption, label or Page was changed after this was submitted. Please submit it again.');
    }
    item.version += 1;
    await item.save();
    return { item: await PlanItem.findById(item._id), warnings: check.warnings };
  }

  /** Removes the photo from an item (and withdraws any approval). Refused while it is being sent or after it was published. */
  async clearPhoto(organizationId: string, itemId: string) {
    const item = await this.load(organizationId, itemId);
    if (!hasPhoto(item)) return PlanItem.findById(item._id);
    assertFeedNotLocked(item, 'photo');
    dropFeedApproval(item);
    await supersedePendingApprovals(item.organizationId, item._id, 'The photo was removed after this was submitted.');
    item.photo = undefined;
    item.version += 1;
    await item.save();
    return PlanItem.findById(item._id);
  }
}

export const planFeedService = new PlanFeedService();
