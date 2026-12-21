import { Types } from 'mongoose';
import { PlanItem } from '../../models/PlanItem.js';
import { Creative } from '../../models/Creative.js';
import { Campaign } from '../../models/Campaign.js';
import { PublishedPost, IPublishedPost } from '../../models/PublishedPost.js';
import { MetaConnection } from '../../models/MetaConnection.js';
import { getMetaAdapter } from '../meta/adapters/index.js';
import { metaConnectionService } from '../meta/metaConnectionService.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { assertOrganicPublishAllowed } from '../meta/organicGate.js';

export class PublishingService {
  /**
   * Publishes an approved organic post to Meta Facebook Page.
   * Enforces that creative must have APPROVED latest version and format checks.
   */
  async publishOrganicPost(
    organizationId: string,
    planItemId: string
  ): Promise<IPublishedPost> {
    const orgId = new Types.ObjectId(organizationId);

    // 1. Fetch Plan Item
    const planItem = await PlanItem.findOne({ _id: planItemId, organizationId: orgId });
    if (!planItem) {
      throw new AppError(404, 'PLAN_ITEM_NOT_FOUND', 'Plan item not found');
    }

    // A calendar item that carries a Facebook Reel is published only by the Reel publisher, after approval of its exact content
    if (planItem.reel?.mediaId) {
      throw new AppError(422, 'USE_REEL_PUBLISHER', 'This item carries a Facebook Reel. Reels are published through the Reel publisher, after approval.');
    }

    // 2. Fetch Linked Creative
    if (!planItem.creativeId) {
      throw new AppError(422, 'NO_CREATIVE', 'No creative has been generated for this plan item');
    }

    const creative = await Creative.findOne({
      _id: planItem.creativeId,
      organizationId: orgId,
    });

    if (!creative) {
      throw new AppError(404, 'CREATIVE_NOT_FOUND', 'Associated creative not found');
    }

    // 3. Approval Check: Creative must be APPROVED
    if (creative.approvalStatus !== 'APPROVED') {
      throw new AppError(
        422,
        'UNAPPROVED_CREATIVE',
        `Unapproved items cannot be published (creative status is ${creative.approvalStatus})`
      );
    }

    // 4. Format Verification
    const caption = creative.caption || creative.headline || planItem.title;
    if (!caption || caption.trim().length === 0) {
      throw new AppError(
        422,
        'FORMAT_ERROR',
        'Creative format error: Caption cannot be empty for publishing'
      );
    }

    const mediaUrl = creative.renderedAssetUrl;

    // 5. Check Meta Connection
    const conn = await MetaConnection.findOne({ organizationId: orgId });
    if (!conn || !conn.facebookPage.connected || !conn.facebookPage.pageId) {
      throw new AppError(
        422,
        'META_PAGE_NOT_CONNECTED',
        'Meta Facebook Page is not connected. Connect Meta integration in settings first.'
      );
    }

    // Real mode only posts when switched on and the Page is allowed. Checked before the token is read or anything is saved.
    if (env.META_ADAPTER === 'meta') assertOrganicPublishAllowed(conn.facebookPage.pageId);

    let pageAccessToken = '';
    try {
      pageAccessToken = await metaConnectionService.getDecryptedPageAccessToken(organizationId);
    } catch (err) {
      // A made-up token is only acceptable in simulated mode; real mode must fail loudly
      if (env.META_ADAPTER === 'meta') throw err;
      pageAccessToken = 'EAAB_MOCK_FALLBACK_TOKEN';
    }

    // 6. Dispatch via Meta Adapter
    const adapter = getMetaAdapter();
    const result = await adapter.publishOrganicPost({
      pageId: conn.facebookPage.pageId,
      pageAccessToken,
      message: caption,
      mediaUrl,
      headline: creative.headline,
      mediaType: 'IMAGE',
    });

    // 7. Save to PublishedPost collection
    const publishedPost = await PublishedPost.create({
      organizationId: orgId,
      planItemId: planItem._id,
      projectId: planItem.projectId,
      platform: 'FACEBOOK',
      metaPostId: result.postId,
      postUrl: result.permalinkUrl,
      caption,
      status: 'PUBLISHED',
      publishedAt: new Date(),
      retryCount: 0,
    });

    // 8. Update PlanItem Status
    planItem.publishStatus = 'PUBLISHED';
    planItem.externalPostId = result.postId;
    await planItem.save();

    logger.info(
      { organizationId, planItemId, postId: result.postId },
      'Successfully published organic post to Meta'
    );

    return publishedPost;
  }

  /**
   * Retrieves publishing logs for tenant.
   */
  async getPublishingLogs(organizationId: string, filter?: { platform?: string; status?: string }) {
    const query: Record<string, unknown> = {
      organizationId: new Types.ObjectId(organizationId),
    };
    if (filter?.platform && filter.platform !== 'ALL') {
      query.platform = filter.platform.toUpperCase();
    }
    if (filter?.status && filter.status !== 'ALL') {
      query.status = filter.status.toUpperCase();
    }

    return PublishedPost.find(query)
      .sort({ publishedAt: -1, createdAt: -1 })
      .populate('projectId', 'name')
      .populate('planItemId', 'title scheduledAt');
  }

  /**
   * Retries publishing a failed post.
   */
  async retryPublishingLog(organizationId: string, logId: string) {
    const orgId = new Types.ObjectId(organizationId);
    const post = await PublishedPost.findOne({ _id: logId, organizationId: orgId });
    if (!post) {
      throw new AppError(404, 'NOT_FOUND', 'Publishing log not found');
    }

    if (post.planItemId) {
      return this.publishOrganicPost(organizationId, post.planItemId.toString());
    }

    // Direct retry of post content
    const adapter = getMetaAdapter();
    const conn = await MetaConnection.findOne({ organizationId: orgId });
    const pageId = conn?.facebookPage.pageId || 'mock_page_101';
    if (env.META_ADAPTER === 'meta') assertOrganicPublishAllowed(pageId);
    let pageAccessToken = 'EAAB_MOCK_FALLBACK';
    try {
      pageAccessToken = await metaConnectionService.getDecryptedPageAccessToken(organizationId);
    } catch (err) {
      if (env.META_ADAPTER === 'meta') throw err;
    }

    const result = await adapter.publishOrganicPost({
      pageId,
      pageAccessToken,
      message: post.caption,
    });

    post.metaPostId = result.postId;
    post.postUrl = result.permalinkUrl;
    post.status = 'PUBLISHED';
    post.errorMessage = undefined;
    post.publishedAt = new Date();
    post.retryCount = (post.retryCount || 0) + 1;
    await post.save();

    return post;
  }

  /**
   * Retrieves campaigns for tenant.
   */
  async getCampaigns(organizationId: string, status?: string) {
    const query: Record<string, unknown> = {
      organizationId: new Types.ObjectId(organizationId),
    };
    if (status && status !== 'ALL') {
      query.status = status;
    }

    return Campaign.find(query)
      .sort({ createdAt: -1 })
      .populate('projectId', 'name')
      .populate('creativeId', 'headline format renderedAssetUrl');
  }
}

export const publishingService = new PublishingService();
