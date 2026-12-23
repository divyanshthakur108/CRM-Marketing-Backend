import fs from 'fs';
import { Types } from 'mongoose';
import { logger } from '../../../config/logger.js';
import { AppError } from '../../../utils/AppError.js';
import { MetaConnection } from '../../../models/MetaConnection.js';
import { Notification } from '../../../models/Notification.js';
import { IPlanItem, PlanItem } from '../../../models/PlanItem.js';
import { ReelPublication, IReelPublication } from '../../../models/ReelPublication.js';
import { REEL_SELECT, isReelApproved } from '../../plans/reelPlanning.js';
import { recordReelStep } from '../../plans/reelPeople.js';
import { reelPublishingService, resolveReelFile } from './reelPublishingService.js';
import { checkReelFile, ReelFormatResult } from './reelFormatCheck.js';

/**
 * Publishes approved calendar Reels when their time arrives.
 *
 * OFF unless META_REEL_SCHEDULER_ENABLED=true (and, to send anything, META_REEL_PUBLISH_ENABLED=true plus the Page allowlist).
 * Rules: one atomic claim per item; the approval fingerprint is checked again right before sending; no automatic
 * resend after an upload started; nothing more than two hours late is sent; a problem with one client never stops another.
 */

const TICK_MS = 60 * 1000;
const STALE_UPLOAD_MS = 30 * 60 * 1000; // an upload with no sign of life this long was cut off by a restart
const STALE_CLAIM_MS = 5 * 60 * 1000;
const ON = /^(1|true|on)$/i;
const RATE_LIMIT_CODES = [4, 17, 32, 613, 368];
const OPEN_STATES = ['UPLOADING', 'PROCESSING', 'PUBLISHED', 'DRAFT', 'UNCERTAIN'];

export const schedulerEnabled = () => ON.test(process.env.META_REEL_SCHEDULER_ENABLED || '');
const publishEnabled = () => ON.test(process.env.META_REEL_PUBLISH_ENABLED || '');
const maxLateMs = () => (Number(process.env.META_REEL_MAX_LATE_MINUTES) || 120) * 60 * 1000;
const dailyLimit = () => Number(process.env.META_REEL_DAILY_LIMIT) || 30;

export interface TickSummary {
  skipped?: string;
  due: number;
  claimed: number;
  started: number;
  missed: number;
  failed: number;
  deferred: number;
  synced: number;
  recovered: number;
}

export interface SchedulerDeps {
  now: () => Date;
  formatCheck: (file: string) => Promise<ReelFormatResult>;
}

class Stop extends Error {
  constructor(public code: string, message: string, public opts: { dropApproval?: boolean } = {}) {
    super(message);
  }
}

export class ReelScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** uploads this process is running right now (reel id -> finished promise) */
  private active = new Map<string, Promise<void>>();
  private claimedHere = new Set<string>();
  public deps: SchedulerDeps;

  constructor(deps: Partial<SchedulerDeps> = {}) {
    this.deps = { now: () => new Date(), formatCheck: checkReelFile, ...deps };
  }

  start(): boolean {
    if (!schedulerEnabled()) {
      logger.info('Reel scheduler is off (META_REEL_SCHEDULER_ENABLED is not true)');
      return false;
    }
    if (this.timer) return true;
    this.timer = setInterval(() => void this.tick().catch((err) => logger.error({ message: String((err as Error)?.message) }, 'Reel scheduler tick failed')), TICK_MS);
    this.timer.unref();
    logger.warn('Reel scheduler is ON: approved Reels will be published at their scheduled time');
    return true;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Waits for uploads started by this process (used by tests and shutdown) */
  async drain(): Promise<void> {
    while (this.active.size > 0) await Promise.allSettled([...this.active.values()]);
  }

  async tick(): Promise<TickSummary> {
    const s: TickSummary = { due: 0, claimed: 0, started: 0, missed: 0, failed: 0, deferred: 0, synced: 0, recovered: 0 };
    if (!schedulerEnabled()) return { ...s, skipped: 'scheduler-disabled' };
    if (this.running) return { ...s, skipped: 'already-running' };
    this.running = true;
    try {
      const now = this.deps.now();
      s.recovered = await this.recoverClaims(now);
      s.synced = await this.syncInFlight(now);
      if (!publishEnabled()) return { ...s, skipped: 'publishing-disabled' };

      const due = await PlanItem.find({
        publishStatus: 'SCHEDULED',
        approvalStatus: 'APPROVED',
        'reel.mediaId': { $exists: true },
        scheduledAt: { $lte: now },
      })
        .sort({ scheduledAt: 1 })
        .limit(50)
        .select('_id organizationId scheduledAt');
      s.due = due.length;
      for (const d of due) {
        try {
          const r = await this.processDue(d, now);
          if (r === 'started') {
            s.claimed++;
            s.started++;
          } else if (r === 'failed') {
            s.claimed++;
            s.failed++;
          } else if (r === 'missed') s.missed++;
          else if (r === 'deferred') {
            s.claimed++;
            s.deferred++;
          }
        } catch (err) {
          // never let one item stop the others
          logger.error({ itemId: String(d._id), message: String((err as Error)?.message) }, 'Reel scheduler could not process an item');
        }
      }
      return s;
    } finally {
      this.running = false;
    }
  }

  // ---------------------------------------------------------------- due items

  private async processDue(d: { _id: Types.ObjectId; organizationId: Types.ObjectId; scheduledAt?: Date }, now: Date): Promise<'started' | 'failed' | 'missed' | 'deferred' | 'lost'> {
    const id = d._id;
    // 1. too late: do not post a surprise hours after the planned time
    if (d.scheduledAt && now.getTime() - d.scheduledAt.getTime() > maxLateMs()) {
      const res = await PlanItem.updateOne(
        { _id: id, organizationId: d.organizationId, publishStatus: 'SCHEDULED' },
        { $set: { publishStatus: 'FAILED', 'reel.lastError': 'Missed its publishing time by more than 2 hours, so it was not posted. Choose a new time and approve it again.', 'reel.uncertain': false }, $unset: { 'reel.lastErrorCode': '' } }
      );
      if (res.modifiedCount) {
        await this.log(id, 'missed', 'More than 2 hours past the scheduled time; nothing was sent');
        await this.notify(d.organizationId, 'Facebook Reel missed its time', 'A scheduled Reel was more than 2 hours late, so it was not posted. Choose a new time and approve it again.');
        return 'missed';
      }
      return 'lost';
    }

    // 2. one atomic claim: two workers, or a pause/cancel at the same moment, can never both win
    const item = await PlanItem.findOneAndUpdate(
      {
        _id: id,
        organizationId: d.organizationId,
        publishStatus: 'SCHEDULED',
        approvalStatus: 'APPROVED',
        'reel.mediaId': { $exists: true },
        scheduledAt: { $lte: now },
      },
      { $set: { publishStatus: 'PUBLISHING', 'reel.claimedAt': now }, $inc: { 'reel.attempts': 1 } },
      { new: true }
    ).select(REEL_SELECT);
    if (!item) return 'lost';
    const key = String(item._id);
    this.claimedHere.add(key);
    try {
      await this.log(item._id, 'claimed', `Attempt ${item.reel?.attempts ?? 1}`);
      const prepared = await this.checkGates(item, now);
      if (prepared === 'deferred') return 'deferred';

      const reel = item.reel!;
      const tags = (reel.hashtags || []).map((t) => `#${t}`).join(' ');
      const caption = tags ? `${reel.caption}\n\n${tags}` : String(reel.caption);
      if (caption.length > 2200) throw new Stop('CAPTION_TOO_LONG', 'The caption and hashtags are longer than 2200 characters.');

      const { record, done } = await reelPublishingService.publishReel(String(item.organizationId), undefined, {
        mediaId: String(reel.mediaId),
        caption,
        title: reel.mediaTitle,
        isAiGenerated: reel.aiGenerated !== false,
        asDraft: false,
        planItemId: String(item._id),
        // the human approval was verified above (fingerprint), so this is the approved send
        confirmPublish: true,
      });
      await PlanItem.updateOne({ _id: item._id, organizationId: item.organizationId }, { $set: { 'reel.publicationId': record._id } });
      await this.log(item._id, 'sent-to-facebook', `Upload started (record ${String(record._id)})`);
      const rid = String(record._id);
      const p = done.then(() => this.syncItem(String(item._id), this.deps.now())).catch(() => undefined).finally(() => this.active.delete(rid));
      this.active.set(rid, p);
      return 'started';
    } catch (err) {
      await this.failItem(item, err);
      return 'failed';
    } finally {
      this.claimedHere.delete(key);
    }
  }

  private async checkGates(item: IPlanItem, now: Date): Promise<'ok' | 'deferred'> {
    const org = String(item.organizationId);
    const reel = item.reel!;
    // a Paid Ad only item is never posted on the Page, whatever its approval says
    if (item.publishingType === 'PAID_AD') throw new Stop('PAID_ONLY_NOT_PUBLISHABLE', 'This Reel is set to Paid Ad only, so it is not published on the Page.', { dropApproval: true });
    // approval fingerprint, immediately before sending
    if (!isReelApproved(item)) {
      throw new Stop('APPROVAL_MISMATCH', 'What was approved (video, caption, Page or time) no longer matches this item. Submit it for approval again.', { dropApproval: true });
    }
    const conn = await MetaConnection.findOne({ organizationId: item.organizationId });
    if (!conn?.facebookPage?.connected || !conn.facebookPage.pageId) throw new Stop('META_PAGE_NOT_CONNECTED', 'Facebook Page is not connected.');
    if (conn.facebookPage.pageId !== reel.pageId) throw new Stop('PAGE_CHANGED', 'The connected Facebook Page is not the one that was approved. Save the Reel again and get it approved.', { dropApproval: true });
    if (conn.reconnectRequired || (conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < now.getTime())) {
      throw new Stop('META_RECONNECT_REQUIRED', 'Facebook access has expired or was removed. Reconnect Facebook, then approve a new time.');
    }
    // same client's video, same file as approved
    const media = await reelPublishingService.resolveOwnedMedia(org, String(reel.mediaId));
    if (media.key !== reel.mediaKey) throw new Stop('MEDIA_CHANGED', 'The video file changed after approval. Save the Reel again and get it approved.', { dropApproval: true });
    const file = resolveReelFile(org, media.key);
    if (!fs.statSync(file).size) throw new Stop('REEL_BAD_SIZE', 'The video file is empty.');
    const fmt = await this.deps.formatCheck(file);
    if (!fmt.ok) throw new Stop('REEL_FORMAT', `Facebook would reject this video: ${fmt.problems.join('; ')}`);
    // Facebook allows 30 API Reels per Page per 24 h: wait instead of failing while there is still time
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const used = await ReelPublication.countDocuments({ pageId: reel.pageId, createdAt: { $gte: since }, state: { $in: OPEN_STATES } });
    if (used >= dailyLimit()) {
      await PlanItem.updateOne({ _id: item._id, publishStatus: 'PUBLISHING' }, { $set: { publishStatus: 'SCHEDULED' } });
      await this.log(item._id, 'deferred', `This Page already has ${used} Reels in 24 hours; will try again on the next check`);
      return 'deferred';
    }
    return 'ok';
  }

  private async failItem(item: IPlanItem, err: unknown) {
    let code = 'PUBLISH_FAILED';
    let message = 'The Reel could not be started.';
    let drop = false;
    if (err instanceof Stop) {
      code = err.code;
      message = err.message;
      drop = !!err.opts.dropApproval;
    } else if (err instanceof AppError) {
      code = err.code;
      message = err.code === 'DUPLICATE_REEL' ? `${err.message} It was not sent again.` : err.message;
    } else {
      logger.error({ itemId: String(item._id), message: String((err as Error)?.message) }, 'Unexpected error while starting a scheduled Reel');
    }
    const set: Record<string, unknown> = { publishStatus: 'FAILED', 'reel.lastError': message.slice(0, 400), 'reel.uncertain': false };
    const unset: Record<string, ''> = { 'reel.lastErrorCode': '' };
    if (drop) {
      set.approvalStatus = 'DRAFT';
      unset['reel.approvedHash'] = '';
      unset['reel.approvedAt'] = '';
      unset['reel.approvedBy'] = '';
    }
    const res = await PlanItem.updateOne({ _id: item._id, organizationId: item.organizationId, publishStatus: 'PUBLISHING' }, { $set: set, $unset: unset });
    if (res.modifiedCount) {
      await this.log(item._id, 'failed', `${code}: ${message}`);
      await this.notify(item.organizationId, 'Facebook Reel was not published', message);
    }
  }

  // ------------------------------------------------- in-flight items (progress, restarts)

  private async syncInFlight(now: Date): Promise<number> {
    const items = await PlanItem.find({ publishStatus: 'PUBLISHING', 'reel.publicationId': { $exists: true } }).limit(100).select('_id');
    let n = 0;
    for (const it of items) {
      try {
        await this.syncItem(String(it._id), now);
        n++;
      } catch (err) {
        logger.warn({ itemId: String(it._id), message: String((err as Error)?.message) }, 'Could not update a Reel in progress');
      }
    }
    return n;
  }

  /** Copies what the Reel publisher knows (and, while processing, what Facebook says) onto the calendar item. */
  async syncItem(itemId: string, now: Date): Promise<void> {
    const item = await PlanItem.findById(itemId);
    if (!item || item.publishStatus !== 'PUBLISHING' || !item.reel?.publicationId) return;
    // the record must belong to the same client as the item
    const found = await ReelPublication.findOne({ _id: item.reel.publicationId, organizationId: item.organizationId });
    if (!found) return;
    let rec: IReelPublication = found;

    if (rec.state === 'PROCESSING') {
      try {
        rec = await reelPublishingService.refreshStatus(String(item.organizationId), String(rec._id));
      } catch {
        return; // Facebook could not be asked right now; try again on the next check
      }
    }
    if (rec.state === 'UPLOADING') {
      if (this.active.has(String(rec._id))) return;
      if (now.getTime() - new Date(rec.updatedAt).getTime() < STALE_UPLOAD_MS) return;
      // cut off by a restart: we cannot know whether Facebook received the finish step, so do not resend
      await ReelPublication.updateOne(
        { _id: rec._id, state: 'UPLOADING' },
        { $set: { state: 'UNCERTAIN', errorMessage: 'The server stopped while this was uploading. Check the Page before sending again.', failedStep: 'UPLOAD' } }
      );
      const again = await ReelPublication.findById(rec._id);
      if (!again) return;
      rec = again;
    }
    await this.applyRecord(item, rec);
  }

  private async applyRecord(item: IPlanItem, rec: IReelPublication) {
    const base = { _id: item._id, organizationId: item.organizationId, publishStatus: 'PUBLISHING' as const };
    if (rec.state === 'PUBLISHED') {
      const r = await PlanItem.updateOne(base, { $set: { publishStatus: 'PUBLISHED', externalPostId: rec.videoId, 'reel.uncertain': false }, $unset: { 'reel.lastError': '', 'reel.lastErrorCode': '' } });
      if (r.modifiedCount) {
        await this.log(item._id, 'published', `Facebook video ${rec.videoId}`);
        await recordReelStep(item.organizationId, item._id, 'published');
      }
    } else if (rec.state === 'FAILED') {
      const code = rec.errorCode;
      const msg = code && RATE_LIMIT_CODES.includes(code) ? 'Facebook is limiting how many Reels this Page can post right now. Try again later.' : rec.errorMessage || 'Facebook did not accept the Reel.';
      const r = await PlanItem.updateOne(base, { $set: { publishStatus: 'FAILED', 'reel.lastError': msg.slice(0, 400), 'reel.lastErrorCode': code, 'reel.uncertain': false } });
      if (r.modifiedCount) {
        await this.log(item._id, 'failed', `${rec.failedStep || ''} ${code ?? ''}: ${msg}`.trim());
        const reconnect = code === 190 || code === 10 || (code !== undefined && code >= 200 && code < 300);
        await this.notify(item.organizationId, reconnect ? 'Reconnect Facebook to publish your Reel' : 'Facebook Reel was not published', reconnect ? 'Facebook access expired or was removed. Reconnect Facebook on the Connections page, then approve a new time.' : msg);
      }
    } else if (rec.state === 'UNCERTAIN') {
      const msg = 'Facebook did not confirm the result. It may or may not have been posted: check the Page before doing anything else. It will not be sent again automatically.';
      const r = await PlanItem.updateOne(base, { $set: { publishStatus: 'FAILED', 'reel.lastError': msg, 'reel.lastErrorCode': rec.errorCode, 'reel.uncertain': true } });
      if (r.modifiedCount) {
        await this.log(item._id, 'uncertain', rec.errorMessage || 'No clear answer from Facebook');
        await this.notify(item.organizationId, 'Check your Facebook Page', msg);
      }
    } else if (rec.state === 'DRAFT') {
      const r = await PlanItem.updateOne(base, { $set: { publishStatus: 'FAILED', 'reel.lastError': 'Facebook kept this Reel as a draft instead of publishing it. Check the Page.', 'reel.uncertain': true } });
      if (r.modifiedCount) await this.log(item._id, 'uncertain', 'Facebook reports a draft');
    }
    // UPLOADING / PROCESSING: still in progress, nothing to change
  }

  /** An item claimed by a process that died before it linked or started anything */
  private async recoverClaims(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - STALE_CLAIM_MS);
    const stuck = await PlanItem.find({ publishStatus: 'PUBLISHING', 'reel.publicationId': { $exists: false }, 'reel.claimedAt': { $lt: cutoff } }).select('_id organizationId');
    let n = 0;
    for (const it of stuck) {
      if (this.claimedHere.has(String(it._id))) continue;
      const rec = await ReelPublication.findOne({ organizationId: it.organizationId, planItemId: it._id, state: { $ne: 'FAILED' } });
      if (rec) {
        await PlanItem.updateOne({ _id: it._id, organizationId: it.organizationId, 'reel.publicationId': { $exists: false } }, { $set: { 'reel.publicationId': rec._id } });
        await this.log(it._id, 'recovered', 'Linked an upload that was started before a restart');
      } else {
        const r = await PlanItem.updateOne(
          { _id: it._id, organizationId: it.organizationId, publishStatus: 'PUBLISHING', 'reel.publicationId': { $exists: false } },
          { $set: { publishStatus: 'FAILED', 'reel.lastError': 'The server stopped before this Reel was sent. Nothing was posted. Choose a time and approve it again.', 'reel.uncertain': false } }
        );
        if (r.modifiedCount) await this.log(it._id, 'recovered', 'Interrupted before anything was sent');
      }
      n++;
    }
    return n;
  }

  // ------------------------------------------------------------------ helpers

  private async log(itemId: Types.ObjectId, event: string, detail?: string) {
    await PlanItem.updateOne({ _id: itemId }, { $push: { 'reel.log': { $each: [{ at: this.deps.now(), event, detail: detail?.slice(0, 400) }], $slice: -40 } } }).catch(() => undefined);
    logger.info({ itemId: String(itemId), event, detail }, 'Reel scheduler');
  }

  private async notify(organizationId: Types.ObjectId, title: string, message: string) {
    await Notification.create({ organizationId, title, message, category: 'SYSTEM', link: '/calendar', metadata: { kind: 'publish_failed' } }).catch(() => undefined);
  }
}

export const reelScheduler = new ReelScheduler();
