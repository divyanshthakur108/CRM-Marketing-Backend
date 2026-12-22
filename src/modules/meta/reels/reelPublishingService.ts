import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { logger } from '../../../config/logger.js';
import { AppError } from '../../../utils/AppError.js';
import { MetaConnection } from '../../../models/MetaConnection.js';
import { IReelPublication, ReelPublication } from '../../../models/ReelPublication.js';
import { CreativeLabProject, CreativeLabResult } from '../../creativelab/model.js';
import { CreativeLabReel } from '../../creativelab/studio/model.js';
import { metaConnectionService } from '../metaConnectionService.js';
import { assertSafeToStoreRealTokens } from '../tokenSafety.js';
import { MetaGraphError, ReelStatus } from './graphReelClient.js';
import { getReelClient } from './reelClient.js';

const MAX_REEL_BYTES = 1024 * 1024 * 1024; // 1 GB safety cap

export interface PublishReelInput {
  /** Preferred: id of a generated video (Creative Lab result). The server finds the file, the client never sends a path. */
  mediaId?: string;
  /** Developer/testing only: path of an MP4 inside the storage folder */
  sourceKey?: string;
  caption: string;
  title?: string;
  /** true = save as a private draft on the Page instead of publishing publicly */
  asDraft?: boolean;
  isAiGenerated?: boolean;
  /** Set by the scheduled publisher so the record can be traced back to its calendar item */
  planItemId?: string;
  /** Must be true: the person clicked "I approve publishing this video" */
  confirmPublish: boolean;
}

type Step = NonNullable<IReelPublication['failedStep']>;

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

function assertEnabled(): void {
  if (!/^(1|true|on)$/i.test(process.env.META_REEL_PUBLISH_ENABLED || '')) {
    throw new AppError(403, 'REEL_PUBLISHING_DISABLED', 'Reel publishing is switched off. Set META_REEL_PUBLISH_ENABLED=true to allow it.');
  }
}

function describeError(err: unknown): { message: string; code?: number } {
  if (err instanceof MetaGraphError) return { message: err.message, code: err.code };
  return { message: err instanceof Error ? err.message : 'Reel publishing failed' };
}

/**
 * Did Facebook clearly say no? Only then is it safe to treat the attempt as "not posted".
 * A timeout, dropped connection, 5xx or Meta's "unknown error" (1, 2) could still have gone through.
 */
export function isDefiniteRejection(err: unknown): boolean {
  if (!(err instanceof MetaGraphError)) return false;
  if ((err.httpStatus ?? 0) >= 500) return false;
  return err.code !== 1 && err.code !== 2;
}

/** Token expired / permission removed / app revoked */
export function needsReconnect(err: unknown): boolean {
  if (!(err instanceof MetaGraphError)) return false;
  return err.code === 190 || err.code === 10 || (err.code !== undefined && err.code >= 200 && err.code <= 299);
}

export class ReelPublishingService {
  /** Generated videos of this client that can be published (no file paths leave the server) */
  async listCandidates(organizationId: string) {
    const projects = await CreativeLabProject.find({ organizationId: new Types.ObjectId(organizationId) }).select('_id name');
    const ids = projects.map((p) => p._id);
    const names = new Map(projects.map((p) => [String(p._id), p.name]));
    const [results, studio] = await Promise.all([
      CreativeLabResult.find({ projectId: { $in: ids } }).sort({ createdAt: -1 }).limit(100),
      CreativeLabReel.find({ projectId: { $in: ids }, status: 'DONE', key: { $exists: true } }).sort({ createdAt: -1 }).limit(100),
    ]);
    const all = [
      ...studio.map((r) => ({ id: r._id as Types.ObjectId, source: 'Video Studio', key: r.key!, title: r.title, projectId: r.projectId, durationSeconds: r.durationSeconds, width: undefined as number | undefined, height: undefined as number | undefined, sizeBytes: r.sizeBytes, aiDisclosure: '', createdAt: r.createdAt })),
      ...results.map((r) => ({ id: r._id as Types.ObjectId, source: 'Generated result', key: r.key, title: r.title, projectId: r.projectId, durationSeconds: r.durationSeconds, width: r.width, height: r.height, sizeBytes: r.sizeBytes, aiDisclosure: r.aiDisclosure, createdAt: r.createdAt })),
    ].filter((m) => m.key.toLowerCase().endsWith('.mp4'));
    const sent = await ReelPublication.find({ organizationId: new Types.ObjectId(organizationId), mediaId: { $in: all.map((m) => m.id) }, state: { $ne: 'FAILED' } }).select('mediaId state');
    const sentState = new Map(sent.map((s) => [String(s.mediaId), s.state]));
    return all
      .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))
      .map((m) => ({
        id: String(m.id),
        source: m.source,
        title: m.title,
        projectName: names.get(String(m.projectId)) || '',
        durationSeconds: m.durationSeconds,
        width: m.width,
        height: m.height,
        sizeBytes: m.sizeBytes,
        aiDisclosure: m.aiDisclosure,
        createdAt: m.createdAt,
        previewUrl: `/storage/${m.key}`,
        alreadySent: sentState.get(String(m.id)) || null,
      }));
  }

  /** A generated video that belongs to this client, by secure id (another client's id answers "not found") */
  async resolveOwnedMedia(organizationId: string, mediaId: string) {
    return this.resolveMedia(organizationId, { mediaId } as PublishReelInput);
  }

  private async resolveMedia(organizationId: string, input: PublishReelInput) {
    if (input.mediaId) {
      if (!Types.ObjectId.isValid(input.mediaId)) throw new AppError(404, 'MEDIA_NOT_FOUND', 'Video not found');
      const found =
        (await CreativeLabResult.findById(input.mediaId)) ||
        (await CreativeLabReel.findOne({ _id: input.mediaId, status: 'DONE', key: { $exists: true } }));
      const project = found ? await CreativeLabProject.findById(found.projectId).select('organizationId') : null;
      // Someone else's video answers "not found" so its existence is not revealed
      if (!found || !found.key || !project || String(project.organizationId) !== organizationId) throw new AppError(404, 'MEDIA_NOT_FOUND', 'Video not found');
      return { key: found.key, mediaId: found._id as Types.ObjectId, title: found.title };
    }
    if (input.sourceKey) return { key: input.sourceKey, mediaId: undefined, title: undefined };
    throw new AppError(422, 'MEDIA_REQUIRED', 'Choose a video to publish.');
  }

  /**
   * Starts a Reel upload. Returns right after the record is saved; the upload runs in the background
   * (`result.done` resolves when it finishes, used by tests).
   */
  async publishReel(
    organizationId: string,
    userId: string | undefined,
    input: PublishReelInput
  ): Promise<{ record: IReelPublication; done: Promise<void> }> {
    assertEnabled();
    if (input.confirmPublish !== true) {
      throw new AppError(422, 'APPROVAL_REQUIRED', 'Publishing needs explicit approval (confirmPublish: true).');
    }
    assertSafeToStoreRealTokens();

    const orgId = new Types.ObjectId(organizationId);
    const media = await this.resolveMedia(organizationId, input);
    const file = resolveReelFile(organizationId, media.key);
    const size = fs.statSync(file).size;
    if (size === 0 || size > MAX_REEL_BYTES) throw new AppError(422, 'REEL_BAD_SIZE', 'The video file is empty or too large');

    const conn = await MetaConnection.findOne({ organizationId: orgId });
    if (!conn || !conn.facebookPage.connected || !conn.facebookPage.pageId) {
      throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Facebook Page is not connected.');
    }
    if (conn.reconnectRequired || (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < Date.now())) {
      throw new AppError(422, 'META_RECONNECT_REQUIRED', 'Facebook access has expired or was removed. Reconnect Facebook first.');
    }
    const pageId = conn.facebookPage.pageId;
    assertPageAllowed(pageId);
    // the connection must hold every permission a Reel needs; an incomplete one is refused with the names of what is missing
    await metaConnectionService.assertReelReady(organizationId);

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
        sourceKey: media.key,
        mediaId: media.mediaId,
        planItemId: input.planItemId ? new Types.ObjectId(input.planItemId) : undefined,
        asDraft: Boolean(input.asDraft),
        sha256,
        sizeBytes: size,
        caption: input.caption,
        title: input.title || media.title,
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

    const done = this.run(record, file, { resume: false }).catch((e) =>
      logger.error({ reelId: String(record._id), message: describeError(e).message }, 'Reel pipeline crashed')
    );
    return { record, done };
  }

  /**
   * Sends the file. With `resume`, the Facebook upload session already exists (same video id), so a retry can
   * never create a second Reel: Facebook ties publishing to that one video id.
   */
  private async run(record: IReelPublication, file: string, opts: { resume: boolean; offset?: number; skipUpload?: boolean }): Promise<void> {
    const resume = opts.resume;
    const client = getReelClient();
    let step: Step = 'START';
    try {
      const token = await metaConnectionService.getDecryptedPageAccessToken(String(record.organizationId));
      let uploadUrl = '';
      let videoId = record.videoId;
      if (!resume || !videoId) {
        const started = await client.start(record.pageId, token);
        videoId = started.videoId;
        uploadUrl = started.uploadUrl;
        record.videoId = videoId;
        await record.save();
      } else {
        uploadUrl = `https://rupload.facebook.com/video-upload/${process.env.META_GRAPH_VERSION || 'v27.0'}/${videoId}`;
      }

      step = 'UPLOAD';
      if (!opts.skipUpload) await client.uploadLocalFile(uploadUrl, token, file, opts.offset || 0);

      step = 'FINISH';
      await client.finish(record.pageId, token, {
        videoId,
        description: record.caption,
        title: record.title,
        state: record.asDraft ? 'DRAFT' : 'PUBLISHED',
        isAiGenerated: record.isAiGenerated,
      });
      record.state = 'PROCESSING';
      record.failedStep = undefined;
      record.errorMessage = undefined;
      record.errorCode = undefined;
      await record.save();
      logger.info({ reelId: String(record._id), videoId }, 'Reel submitted to Facebook; waiting for processing');
    } catch (err) {
      await this.fail(record, step, err);
    }
  }

  private async fail(record: IReelPublication, step: Step, err: unknown): Promise<void> {
    const d = describeError(err);
    record.failedStep = step;
    record.errorMessage = d.message.slice(0, 500);
    record.errorCode = d.code;
    if (needsReconnect(err)) {
      await MetaConnection.updateOne({ organizationId: record.organizationId }, { $set: { reconnectRequired: true } });
    }
    if (isDefiniteRejection(err) || (step === 'START' && !record.videoId)) {
      // Clear refusal (or nothing was created yet): safe to try again from scratch
      record.state = 'FAILED';
      record.dedupeKey = undefined;
    } else {
      // No clear answer: Facebook may already hold the video. Keep the duplicate lock; the next step is a status check.
      record.state = 'UNCERTAIN';
    }
    await record.save();
    logger.warn({ reelId: String(record._id), step, code: d.code, state: record.state }, 'Reel publishing did not complete');
  }

  private async load(organizationId: string, reelId: string): Promise<IReelPublication> {
    if (!Types.ObjectId.isValid(reelId)) throw new AppError(404, 'REEL_NOT_FOUND', 'Reel not found');
    const record = await ReelPublication.findOne({ _id: reelId, organizationId: new Types.ObjectId(organizationId) });
    if (!record) throw new AppError(404, 'REEL_NOT_FOUND', 'Reel not found');
    return record;
  }

  /** Asks Facebook for the current progress and updates the saved record */
  async refreshStatus(organizationId: string, reelId: string): Promise<IReelPublication> {
    const record = await this.load(organizationId, reelId);
    if ((record.state !== 'PROCESSING' && record.state !== 'UNCERTAIN') || !record.videoId) return record;

    try {
      const token = await metaConnectionService.getDecryptedPageAccessToken(organizationId);
      const s: ReelStatus = await getReelClient().status(record.videoId, token);
      this.applyStatus(record, s);
      await record.save();
    } catch (err) {
      if (needsReconnect(err)) await MetaConnection.updateOne({ organizationId: record.organizationId }, { $set: { reconnectRequired: true } });
      logger.warn({ reelId, message: describeError(err).message }, 'Could not read Reel status');
      throw new AppError(502, 'META_STATUS_FAILED', describeError(err).message);
    }
    return record;
  }

  private applyStatus(record: IReelPublication, s: ReelStatus): void {
    record.publishStatus = s.publishStatus;
    if (s.videoStatus === 'error' || s.videoStatus === 'upload_failed' || s.videoStatus === 'expired' || s.publishStatus === 'error') {
      record.state = 'FAILED';
      record.failedStep = 'PROCESSING';
      record.errorMessage = (s.errorMessage || `Facebook reported: ${s.videoStatus}`).slice(0, 500);
      record.dedupeKey = undefined;
    } else if (s.publishStatus === 'published') {
      record.state = 'PUBLISHED';
      record.publishedAt = new Date();
      record.postUrl = `https://www.facebook.com/reel/${record.videoId}`;
      record.errorMessage = undefined;
    } else if (s.publishStatus === 'draft' && s.videoStatus === 'ready') {
      record.state = 'DRAFT';
      record.errorMessage = undefined;
    } else if (record.state === 'UNCERTAIN' && (s.publishingPhase === 'in_progress' || s.publishingPhase === 'completed' || s.publishingPhase === 'complete' || s.publishStatus)) {
      // Facebook shows a publish step under way, so it did get the publish request: adopt it instead of sending again.
      // (Mere video processing is not proof; a repeat "finish" on the same video id is safe because it cannot make a second Reel.)
      record.state = 'PROCESSING';
      record.errorMessage = undefined;
    }
  }

  /**
   * Safe retry. Order matters:
   *  1. If a Facebook video id exists, ask Facebook first. If it is already processing or published, adopt it and stop.
   *  2. If Facebook has the session but not a finished upload, continue with the SAME video id (no second Reel possible).
   *  3. Only a clearly failed attempt (no live video id) starts over, and the unique duplicate lock is taken again.
   */
  async retry(organizationId: string, reelId: string): Promise<{ record: IReelPublication; done: Promise<void> }> {
    assertEnabled();
    assertSafeToStoreRealTokens();
    const record = await this.load(organizationId, reelId);
    const original = record.state;
    if (record.state !== 'FAILED' && record.state !== 'UNCERTAIN') {
      throw new AppError(409, 'REEL_NOT_RETRYABLE', `This Reel is ${record.state}; there is nothing to retry.`);
    }
    const file = resolveReelFile(organizationId, record.sourceKey);
    const conn = await MetaConnection.findOne({ organizationId: record.organizationId });
    if (!conn?.facebookPage.connected) throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Facebook Page is not connected.');
    if (conn.reconnectRequired) throw new AppError(422, 'META_RECONNECT_REQUIRED', 'Reconnect Facebook first.');
    if (conn.facebookPage.pageId !== record.pageId) throw new AppError(409, 'PAGE_CHANGED', 'The connected Page changed. Send the video again as a new Reel.');
    assertPageAllowed(record.pageId);
    await metaConnectionService.assertReelReady(organizationId);

    let resume = false;
    let offset = 0;
    let skipUpload = false;
    if (record.videoId) {
      let live: ReelStatus | null = null;
      try {
        const token = await metaConnectionService.getDecryptedPageAccessToken(organizationId);
        live = await getReelClient().status(record.videoId, token);
      } catch (err) {
        // Only a clear "no such video" lets us treat it as never created. Anything else: stop, resend nothing.
        if (!isDefiniteRejection(err)) {
          throw new AppError(502, 'META_STATUS_FAILED', `Could not check Facebook first (${describeError(err).message}). Try again in a moment; nothing was resent.`);
        }
      }
      if (live) {
        record.state = 'UNCERTAIN'; // lets applyStatus adopt what Facebook already has
        this.applyStatus(record, live);
        const now: string = record.state;
        if (now === 'PROCESSING' || now === 'PUBLISHED' || now === 'DRAFT') {
          record.dedupeKey = record.dedupeKey || `${organizationId}:${record.pageId}:${record.sha256}`;
          await record.save();
          return { record, done: Promise.resolve() };
        }
        if (now !== 'FAILED') {
          // Facebook holds an unfinished upload for this same video id: carry on with it
          resume = true;
          skipUpload = live.videoStatus === 'upload_complete';
          offset = skipUpload ? 0 : live.bytesTransferred || 0;
        }
      }
    }

    // Atomic claim: if two retries arrive together, only one can move the Reel out of its failed/unclear state
    const lock = `${organizationId}:${record.pageId}:${record.sha256}`;
    const claimed = await ReelPublication.findOneAndUpdate(
      { _id: record._id, state: original },
      resume ? { $set: { state: 'UPLOADING', dedupeKey: lock } } : { $set: { state: 'UPLOADING', dedupeKey: lock }, $unset: { videoId: '' } },
      { new: true }
    ).catch((err) => {
      if ((err as { code?: number }).code === 11000) throw new AppError(409, 'DUPLICATE_REEL', 'This video is already being sent to this Page.');
      throw err;
    });
    if (!claimed) throw new AppError(409, 'REEL_RETRY_IN_PROGRESS', 'This Reel is already being retried.');
    const done = this.run(claimed, file, { resume, offset, skipUpload }).catch((e) =>
      logger.error({ reelId: String(claimed._id), message: describeError(e).message }, 'Reel retry crashed')
    );
    return { record: claimed, done };
  }

  async list(organizationId: string) {
    return ReelPublication.find({ organizationId: new Types.ObjectId(organizationId) }).sort({ createdAt: -1 }).limit(50);
  }
}

export const reelPublishingService = new ReelPublishingService();
