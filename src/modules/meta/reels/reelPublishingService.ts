import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { logger } from '../../../config/logger.js';
import { AppError } from '../../../utils/AppError.js';
import { MetaConnection } from '../../../models/MetaConnection.js';
import { IReelPublication, ReelPublication } from '../../../models/ReelPublication.js';
import { metaConnectionService } from '../metaConnectionService.js';
import { assertSafeToStoreRealTokens } from '../tokenSafety.js';
import { MetaGraphError, ReelStatus } from './graphReelClient.js';
import { getReelClient } from './reelClient.js';

const MAX_REEL_BYTES = 1024 * 1024 * 1024; // 1 GB safety cap

export interface PublishReelInput {
  /** Path of the MP4 inside the storage folder, e.g. "creative-lab/results/reel.mp4" */
  sourceKey: string;
  caption: string;
  title?: string;
  /** true = save as a private draft on the Page instead of publishing publicly */
  asDraft?: boolean;
  isAiGenerated?: boolean;
  /** Must be true: the person clicked "I approve publishing this video" */
  confirmPublish: boolean;
}

function storageRoot(): string {
  return path.resolve(process.cwd(), 'storage');
}

/** Turns a storage key into a file path, refusing anything outside the storage folder or another client's folder */
export function resolveReelFile(organizationId: string, sourceKey: string): string {
  const key = sourceKey.replace(/^\/+/, '').replace(/^storage\//, '');
  if (!key || key.includes('\0') || key.includes('\\') || key.split('/').some((p) => p === '..' || p === '.' || p === '')) {
    throw new AppError(400, 'BAD_STORAGE_PATH', 'That video path is not valid');
  }
  const orgFolder = /^org_([0-9a-f]{24})\//.exec(key);
  if (orgFolder && orgFolder[1] !== organizationId) {
    throw new AppError(403, 'FORBIDDEN', 'That video belongs to another client');
  }
  if (!key.toLowerCase().endsWith('.mp4')) {
    throw new AppError(422, 'REEL_NOT_MP4', 'Only MP4 videos can be published as Reels');
  }
  const root = storageRoot();
  const full = path.resolve(root, key);
  if (!full.startsWith(root + path.sep)) throw new AppError(400, 'BAD_STORAGE_PATH', 'That video path is not valid');
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    throw new AppError(404, 'REEL_FILE_NOT_FOUND', 'Video file not found in storage');
  }
  return full;
}

function sha256Of(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

function assertPageAllowed(pageId: string): void {
  const allowed = (process.env.META_REEL_ALLOWED_PAGE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (env.META_ADAPTER === 'meta' && allowed.length === 0) {
    throw new AppError(422, 'REEL_PAGE_ALLOWLIST_MISSING', 'Set META_REEL_ALLOWED_PAGE_IDS to the test Page id before publishing for real.');
  }
  if (allowed.length > 0 && !allowed.includes(pageId)) {
    throw new AppError(403, 'REEL_PAGE_NOT_ALLOWED', 'This Page is not on the allowed list for Reel publishing.');
  }
}

function describeError(err: unknown): { message: string; code?: number } {
  if (err instanceof MetaGraphError) return { message: err.message, code: err.code };
  return { message: err instanceof Error ? err.message : 'Reel publishing failed' };
}

export class ReelPublishingService {
  /**
   * Starts a Reel upload. Returns right after the record is saved; the upload runs in the background
   * (`result.done` resolves when it finishes, used by tests).
   */
  async publishReel(
    organizationId: string,
    userId: string | undefined,
    input: PublishReelInput
  ): Promise<{ record: IReelPublication; done: Promise<void> }> {
    if (!/^(1|true|on)$/i.test(process.env.META_REEL_PUBLISH_ENABLED || '')) {
      throw new AppError(403, 'REEL_PUBLISHING_DISABLED', 'Reel publishing is switched off. Set META_REEL_PUBLISH_ENABLED=true to allow it.');
    }
    if (input.confirmPublish !== true) {
      throw new AppError(422, 'APPROVAL_REQUIRED', 'Publishing needs explicit approval (confirmPublish: true).');
    }
    assertSafeToStoreRealTokens();

    const orgId = new Types.ObjectId(organizationId);
    const file = resolveReelFile(organizationId, input.sourceKey);
    const size = fs.statSync(file).size;
    if (size === 0 || size > MAX_REEL_BYTES) throw new AppError(422, 'REEL_BAD_SIZE', 'The video file is empty or too large');

    const conn = await MetaConnection.findOne({ organizationId: orgId });
    if (!conn || !conn.facebookPage.connected || !conn.facebookPage.pageId) {
      throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Facebook Page is not connected.');
    }
    const pageId = conn.facebookPage.pageId;
    assertPageAllowed(pageId);

    const sha256 = await sha256Of(file);
    const dedupeKey = `${organizationId}:${pageId}:${sha256}`;
    const existing = await ReelPublication.findOne({ dedupeKey });
    if (existing) {
      throw new AppError(409, 'DUPLICATE_REEL', `This video was already sent to this Page (${existing.state}). Reel id ${existing._id}.`);
    }

    let record: IReelPublication;
    try {
      record = await ReelPublication.create({
        organizationId: orgId,
        requestedBy: userId ? new Types.ObjectId(userId) : undefined,
        pageId,
        sourceKey: input.sourceKey,
        sha256,
        sizeBytes: size,
        caption: input.caption,
        title: input.title,
        isAiGenerated: Boolean(input.isAiGenerated),
        mode: env.META_ADAPTER === 'meta' ? 'meta' : 'mock',
        state: 'UPLOADING',
        approvedAt: new Date(),
        dedupeKey,
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new AppError(409, 'DUPLICATE_REEL', 'This video is already being sent to this Page.');
      }
      throw err;
    }

    const done = this.run(record, file, Boolean(input.asDraft)).catch((e) =>
      logger.error({ reelId: String(record._id), message: describeError(e).message }, 'Reel pipeline crashed')
    );
    return { record, done };
  }

  private async run(record: IReelPublication, file: string, asDraft: boolean): Promise<void> {
    const client = getReelClient();
    let step: NonNullable<IReelPublication['failedStep']> = 'START';
    try {
      const token = await metaConnectionService.getDecryptedPageAccessToken(String(record.organizationId));
      const { videoId, uploadUrl } = await client.start(record.pageId, token);
      record.videoId = videoId;
      await record.save();

      step = 'UPLOAD';
      await client.uploadLocalFile(uploadUrl, token, file);

      step = 'FINISH';
      await client.finish(record.pageId, token, {
        videoId,
        description: record.caption,
        title: record.title,
        state: asDraft ? 'DRAFT' : 'PUBLISHED',
        isAiGenerated: record.isAiGenerated,
      });
      record.state = 'PROCESSING';
      await record.save();
      logger.info({ reelId: String(record._id), videoId }, 'Reel submitted to Facebook; waiting for processing');
    } catch (err) {
      await this.fail(record, step, err);
    }
  }

  private async fail(record: IReelPublication, step: NonNullable<IReelPublication['failedStep']>, err: unknown): Promise<void> {
    const d = describeError(err);
    record.state = 'FAILED';
    record.failedStep = step;
    record.errorMessage = d.message.slice(0, 500);
    record.errorCode = d.code;
    record.dedupeKey = undefined; // lets a person retry after fixing the problem
    await record.save();
    logger.warn({ reelId: String(record._id), step, code: d.code }, 'Reel publishing failed');
  }

  /** Asks Facebook for the current progress and updates the saved record */
  async refreshStatus(organizationId: string, reelId: string): Promise<IReelPublication> {
    const record = await ReelPublication.findOne({ _id: reelId, organizationId: new Types.ObjectId(organizationId) });
    if (!record) throw new AppError(404, 'REEL_NOT_FOUND', 'Reel not found');
    if (record.state !== 'PROCESSING' || !record.videoId) return record;

    try {
      const token = await metaConnectionService.getDecryptedPageAccessToken(organizationId);
      const s: ReelStatus = await getReelClient().status(record.videoId, token);
      record.publishStatus = s.publishStatus;
      if (s.videoStatus === 'error' || s.videoStatus === 'upload_failed' || s.videoStatus === 'expired' || s.publishStatus === 'error') {
        await this.fail(record, 'PROCESSING', new Error(s.errorMessage || `Facebook reported: ${s.videoStatus}`));
        return record;
      }
      if (s.publishStatus === 'published') {
        record.state = 'PUBLISHED';
        record.publishedAt = new Date();
        record.postUrl = `https://www.facebook.com/reel/${record.videoId}`;
      } else if (s.publishStatus === 'draft' && s.videoStatus === 'ready') {
        record.state = 'DRAFT';
      }
      await record.save();
    } catch (err) {
      logger.warn({ reelId, message: describeError(err).message }, 'Could not read Reel status');
      throw new AppError(502, 'META_STATUS_FAILED', describeError(err).message);
    }
    return record;
  }

  async list(organizationId: string) {
    return ReelPublication.find({ organizationId: new Types.ObjectId(organizationId) }).sort({ createdAt: -1 }).limit(50);
  }
}

export const reelPublishingService = new ReelPublishingService();
