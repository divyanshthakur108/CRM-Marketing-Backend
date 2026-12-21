/**
 * Sends ONE approved photo post to the Facebook Page. Safety order (nothing is skipped):
 *  1. the organic gate (flag + Page allowlist) - a closed gate returns its error before anything is read or saved
 *  2. an atomic claim of the calendar item (two requests can never both win)
 *  3. the approval fingerprint, the Page, the token, the file bytes (SHA-256) and the caption are checked again
 *  4. an exactly-once record is written BEFORE Facebook is called (unique per approved content)
 *  5. Facebook is called. A clear "no" frees the record for another attempt; an uncertain answer (timeout, 5xx,
 *     unknown error) is held for a person to check the Page and is never retried automatically.
 * No token, caption or file content is logged.
 */
import crypto from 'crypto';
import { Types } from 'mongoose';
import { PlanItem, IPlanItem } from '../../../models/PlanItem.js';
import { MetaConnection } from '../../../models/MetaConnection.js';
import { PublishedPost } from '../../../models/PublishedPost.js';
import { Project } from '../../../models/Project.js';
import { FeedPublication, IFeedPublication } from '../../../models/FeedPublication.js';
import { AppError } from '../../../utils/AppError.js';
import { logger } from '../../../config/logger.js';
import { env } from '../../../config/env.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { getMetaAdapter } from '../adapters/index.js';
import { metaConnectionService } from '../metaConnectionService.js';
import { assertOrganicPublishAllowed } from '../organicGate.js';
import { assertCaptionUsable } from './feedLabels.js';
import { checkPhoto } from './photoCheck.js';
import { PHOTO_SELECT, feedContentHash, finalCaptionOf, hasPhoto, isFeedApproved } from './feedPlanning.js';
import { MetaPhotoError, isDefinitePhotoRejection, photoNeedsReconnect } from './feedErrors.js';

const dailyLimit = () => Number(process.env.META_ORGANIC_DAILY_LIMIT) || 10;
const OPEN_STATES = ['SENDING', 'PUBLISHED', 'UNCERTAIN'];

/** A check that failed BEFORE anything was sent. `dropApproval`: what was approved no longer matches. */
class Stop extends Error {
  constructor(public code: string, message: string, public status = 422, public opts: { dropApproval?: boolean } = {}) {
    super(message);
  }
}

async function log(item: IPlanItem, event: string, detail?: string) {
  await PlanItem.updateOne(
    { _id: item._id, organizationId: item.organizationId },
    { $push: { 'photo.log': { $each: [{ at: new Date(), event, detail: detail?.slice(0, 400) }], $slice: -20 } } }
  );
}

export class FeedPublishingService {
  /**
   * Publishes an approved photo item now. Returns the finished record; throws an AppError for every other outcome.
   */
  async publishNow(organizationId: string, itemId: string): Promise<{ publication: IFeedPublication; item: IPlanItem }> {
    if (!Types.ObjectId.isValid(itemId)) throw AppError.notFound('Plan item not found');
    const orgId = new Types.ObjectId(organizationId);
    const first = await PlanItem.findOne({ _id: itemId, organizationId: orgId }).select(PHOTO_SELECT);
    if (!first) throw AppError.notFound('Plan item not found');
    if (!hasPhoto(first)) throw new AppError(422, 'NO_PHOTO', 'This item has no photo to post.');

    // 1. the gate comes first: closed means nothing is read, claimed or saved
    if (env.META_ADAPTER === 'meta') assertOrganicPublishAllowed(first.photo!.pageId || '');

    // 2. one atomic claim
    const now = new Date();
    const item = await PlanItem.findOneAndUpdate(
      {
        _id: first._id,
        organizationId: orgId,
        publishStatus: { $in: ['UNSCHEDULED', 'SCHEDULED', 'FAILED'] },
        approvalStatus: 'APPROVED',
        'photo.postedMediaId': { $exists: true },
        'photo.uncertain': { $ne: true },
      },
      { $set: { publishStatus: 'PUBLISHING', 'photo.claimedAt': now }, $inc: { 'photo.attempts': 1 } },
      { new: true }
    ).select(PHOTO_SELECT);
    if (!item) {
      if (first.photo?.uncertain) {
        throw new AppError(409, 'FEED_HELD_FOR_REVIEW', 'Facebook did not confirm an earlier attempt. Check the Page before sending this again.');
      }
      throw new AppError(409, 'FEED_NOT_PUBLISHABLE', 'This photo post is not approved, or it is already being sent, published or cancelled.');
    }

    let publication: IFeedPublication | null = null;
    try {
      await log(item, 'claimed', `Attempt ${item.photo?.attempts ?? 1}`);
      const prepared = await this.prepare(item, now);
      publication = await this.reserve(item);
      await log(item, 'sent-to-facebook', 'Upload started');
      return await this.send(item, publication, prepared);
    } catch (err) {
      if (err instanceof FeedOutcome) throw err.error; // already recorded
      await this.failBeforeSend(item, err);
      if (err instanceof Stop) throw new AppError(err.status, err.code, err.message);
      throw err;
    }
  }

  /** Every check that must hold right before sending. Nothing has been sent when one of these fails. */
  private async prepare(item: IPlanItem, now: Date) {
    const photo = item.photo!;
    if (!isFeedApproved(item)) {
      throw new Stop('APPROVAL_MISMATCH', 'What was approved (photo, caption, label, Page or time) no longer matches this item. Submit it for approval again.', 409, { dropApproval: true });
    }
    const conn = await MetaConnection.findOne({ organizationId: item.organizationId });
    if (!conn?.facebookPage?.connected || !conn.facebookPage.pageId) throw new Stop('META_PAGE_NOT_CONNECTED', 'Facebook Page is not connected.');
    if (conn.facebookPage.pageId !== photo.pageId) {
      throw new Stop('PAGE_CHANGED', 'The connected Facebook Page is not the one that was approved. Choose the photo again and get it approved.', 409, { dropApproval: true });
    }
    if (conn.reconnectRequired || (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < now.getTime())) {
      throw new Stop('META_RECONNECT_REQUIRED', 'Facebook access has expired or was removed. Reconnect Facebook, then approve a new time.');
    }

    // the exact file that was approved
    let buffer: Buffer;
    try {
      buffer = await defaultStorage.download(photo.postedMediaKey || '');
    } catch {
      throw new Stop('MEDIA_FILE_MISSING', 'The image file could not be found in storage.', 404);
    }
    if (crypto.createHash('sha256').update(buffer).digest('hex') !== photo.sha256) {
      throw new Stop('MEDIA_CHANGED', 'The image file changed after approval. Choose the photo again and get it approved.', 409, { dropApproval: true });
    }
    const check = await checkPhoto(buffer);

    // the caption again, against the project's real RERA number as it is now
    const project = await Project.findOne({ _id: item.projectId, organizationId: item.organizationId }).select('reraNumber');
    assertCaptionUsable(finalCaptionOf(item), project?.reraNumber);

    // our own daily safety limit per Page
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const used = await FeedPublication.countDocuments({ pageId: photo.pageId, createdAt: { $gte: since }, state: { $in: OPEN_STATES } });
    if (used >= dailyLimit()) {
      throw new Stop('ORGANIC_DAILY_LIMIT', `This Page already has ${used} photo posts in the last 24 hours (limit ${dailyLimit()}). Try again later.`, 429);
    }

    let token = '';
    try {
      token = await metaConnectionService.getDecryptedPageAccessToken(String(item.organizationId));
    } catch (err) {
      // a made-up token is acceptable only in simulated mode; real mode fails loudly
      if (env.META_ADAPTER === 'meta') throw err;
      token = 'EAAB_MOCK_FALLBACK_TOKEN';
    }
    return { buffer, mime: check.mime, ext: check.ext, token };
  }

  /** The exactly-once record, written before Facebook is called */
  private async reserve(item: IPlanItem): Promise<IFeedPublication> {
    const approved = item.photo!.approvedHash!;
    const key = `${String(item._id)}:${approved}`;
    try {
      return await FeedPublication.create({
        organizationId: item.organizationId,
        planItemId: item._id,
        pageId: item.photo!.pageId!,
        state: 'SENDING',
        dedupeKey: key,
        contentHash: feedContentHash(item),
      });
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err;
      const existing = await FeedPublication.findOne({ dedupeKey: key });
      if (existing?.state === 'PUBLISHED') {
        // already on the Page: make the calendar agree, and do not send again
        await PlanItem.updateOne(
          { _id: item._id, organizationId: item.organizationId },
          { $set: { publishStatus: 'PUBLISHED', externalPostId: existing.postId, 'photo.publicationId': existing._id } }
        );
        throw new FeedOutcome(new AppError(409, 'DUPLICATE_FEED_POST', 'This approved photo was already posted. It was not sent again.'));
      }
      await PlanItem.updateOne(
        { _id: item._id, organizationId: item.organizationId, publishStatus: 'PUBLISHING' },
        { $set: { publishStatus: 'FAILED', 'photo.uncertain': true, 'photo.lastError': 'An earlier attempt was not confirmed by Facebook. Check the Page before sending again.' } }
      );
      throw new FeedOutcome(new AppError(409, 'FEED_HELD_FOR_REVIEW', 'An earlier attempt was not confirmed by Facebook. Check the Page before sending again.'));
    }
  }

  private async send(item: IPlanItem, publication: IFeedPublication, p: { buffer: Buffer; mime: 'image/jpeg' | 'image/png'; ext: string; token: string }) {
    const caption = finalCaptionOf(item);
    try {
      const result = await getMetaAdapter().publishPhotoPost({
        pageId: item.photo!.pageId!,
        pageAccessToken: p.token,
        caption,
        file: p.buffer,
        filename: `photo-${String(item._id)}.${p.ext}`,
        mimeType: p.mime,
        altText: item.photo!.altText,
      });
      publication.set({ state: 'PUBLISHED', photoId: result.photoId, postId: result.postId, permalinkUrl: result.permalinkUrl });
      await publication.save();
      await PlanItem.updateOne(
        { _id: item._id, organizationId: item.organizationId },
        { $set: { publishStatus: 'PUBLISHED', externalPostId: result.postId, 'photo.publicationId': publication._id }, $unset: { 'photo.lastError': '', 'photo.lastErrorCode': '', 'photo.uncertain': '' } }
      );
      await PublishedPost.create({
        organizationId: item.organizationId,
        planItemId: item._id,
        projectId: item.projectId,
        platform: 'FACEBOOK',
        metaPostId: result.postId,
        postUrl: result.permalinkUrl,
        caption,
        status: 'PUBLISHED',
        publishedAt: new Date(),
        retryCount: 0,
      });
      await log(item, 'published', `Facebook post ${result.postId}`);
      logger.info({ planItemId: String(item._id), postId: result.postId }, 'Published a feed photo post');
      const fresh = (await PlanItem.findById(item._id))!;
      return { publication, item: fresh };
    } catch (err) {
      throw new FeedOutcome(await this.recordSendFailure(item, publication, err));
    }
  }

  /** Records what happened after Facebook was (or may have been) called and returns the error to show */
  private async recordSendFailure(item: IPlanItem, publication: IFeedPublication, err: unknown): Promise<AppError> {
    const definite = isDefinitePhotoRejection(err);
    const message = (err instanceof MetaPhotoError ? err.message : err instanceof Error ? err.message : 'Unknown error').slice(0, 400);
    const code = err instanceof MetaPhotoError ? err.code : undefined;
    if (definite) {
      // Facebook clearly said no, so another attempt is safe: free the exactly-once key
      await FeedPublication.updateOne({ _id: publication._id }, { $set: { state: 'FAILED', errorMessage: message, errorCode: code }, $unset: { dedupeKey: '' } });
      await PlanItem.updateOne(
        { _id: item._id, organizationId: item.organizationId, publishStatus: 'PUBLISHING' },
        { $set: { publishStatus: 'FAILED', 'photo.lastError': message, 'photo.uncertain': false, ...(code !== undefined ? { 'photo.lastErrorCode': code } : {}) } }
      );
      if (photoNeedsReconnect(err)) await MetaConnection.updateOne({ organizationId: item.organizationId }, { $set: { reconnectRequired: true } });
      await log(item, 'failed', `Facebook rejected it${code !== undefined ? ` (code ${code})` : ''}: ${message}`);
      logger.warn({ planItemId: String(item._id), metaCode: code }, 'Facebook rejected a feed photo post');
      return new AppError(502, 'FEED_REJECTED', `Facebook did not accept the photo${code !== undefined ? ` (code ${code})` : ''}: ${message}`);
    }
    // uncertain: the post may exist. Keep the key, hold for review, never retry by itself.
    const held = 'Facebook did not confirm whether the photo was posted. Check the Page before sending again.';
    await FeedPublication.updateOne({ _id: publication._id }, { $set: { state: 'UNCERTAIN', errorMessage: message } });
    await PlanItem.updateOne(
      { _id: item._id, organizationId: item.organizationId, publishStatus: 'PUBLISHING' },
      { $set: { publishStatus: 'FAILED', 'photo.uncertain': true, 'photo.lastError': held } }
    );
    await log(item, 'held-for-review', 'No confirmation from Facebook');
    logger.warn({ planItemId: String(item._id) }, 'A feed photo post was not confirmed by Facebook and is held for review');
    return new AppError(502, 'FEED_UNCERTAIN', held);
  }

  /** A check failed before anything was sent: the item fails with the reason (and loses its approval if it no longer matches) */
  private async failBeforeSend(item: IPlanItem, err: unknown) {
    let message = 'The photo post could not be started.';
    let drop = false;
    if (err instanceof Stop) {
      message = err.message;
      drop = !!err.opts.dropApproval;
    } else if (err instanceof AppError) {
      message = err.message;
    } else {
      logger.error({ planItemId: String(item._id), message: String((err as Error)?.message) }, 'Unexpected error before sending a feed photo post');
    }
    const set: Record<string, unknown> = { publishStatus: 'FAILED', 'photo.lastError': message.slice(0, 400), 'photo.uncertain': false };
    const unset: Record<string, ''> = { 'photo.lastErrorCode': '' };
    if (drop) {
      set.approvalStatus = 'DRAFT';
      unset['photo.approvedHash'] = '';
      unset['photo.approvedAt'] = '';
      unset['photo.approvedBy'] = '';
    }
    await PlanItem.updateOne({ _id: item._id, organizationId: item.organizationId, publishStatus: 'PUBLISHING' }, { $set: set, $unset: unset });
    await log(item, 'failed', message);
  }
}

/** Marks an error that has already been recorded, so it is shown as is and not recorded twice */
class FeedOutcome extends Error {
  constructor(public error: AppError) {
    super(error.message);
  }
}

export const feedPublishingService = new FeedPublishingService();
