/**
 * Facebook's two "a person removed the app" callbacks.
 *
 * - Deauthorize: the person removed the app. The connection is switched off, its tokens are wiped, and any Reel still
 *   waiting for its time on that Page is stopped, so nothing is posted afterwards. Nothing is deleted.
 * - Data deletion: the person asked Facebook to delete their data. Their connection, tokens and Facebook user ID are
 *   removed and their ID is replaced by an anonymous marker in the audit records. Leads are NOT deleted: they belong to
 *   the client's business, not to the person who connected the Page.
 *
 * Both arrive as a `signed_request` that is only trusted after its signature is checked with the app secret.
 * Nothing here logs a token, a Facebook user ID or a name.
 */
import crypto from 'crypto';
import { Types } from 'mongoose';
import { MetaConnection } from '../../models/MetaConnection.js';
import { MetaAdsConnection } from '../../models/MetaAdsConnection.js';
import { PendingMetaSelection } from '../../models/PendingMetaSelection.js';
import { PlanItem } from '../../models/PlanItem.js';
import { Campaign } from '../../models/Campaign.js';
import { AuditLog } from '../../models/AuditLog.js';
import { MetaDataDeletionRequest, IMetaDataDeletionRequest } from '../../models/MetaDataDeletionRequest.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';
import { adCampaignService } from '../publishing/adCampaignService.js';

export const ANONYMOUS_MARKER = 'ANONYMISED';
/** Replay guard: a signed request older than a week (or from the far future) is refused */
const MAX_AGE_SECONDS = 7 * 24 * 3600;

const b64urlDecode = (s: string): Buffer => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export interface SignedRequestPayload {
  userId: string;
  issuedAt?: number;
}

/**
 * Checks a Facebook `signed_request` (base64url(signature).base64url(payload), HMAC-SHA256 with the app secret) and returns who it is about.
 * Anything wrong with it is a 400 that says nothing about why, so it cannot be used to probe.
 */
export function parseSignedRequest(signedRequest: unknown, now = Date.now()): SignedRequestPayload {
  const reject = (): never => {
    throw new AppError(400, 'INVALID_SIGNED_REQUEST', 'The request could not be verified');
  };
  const secret = process.env.META_APP_SECRET;
  if (!secret) {
    logger.error('A Facebook callback arrived but META_APP_SECRET is not set; it was refused');
    return reject();
  }
  if (typeof signedRequest !== 'string' || signedRequest.length > 4096) return reject();
  const parts = signedRequest.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return reject();
  const [encodedSig, encodedPayload] = parts;

  const given = b64urlDecode(encodedSig);
  const expected = crypto.createHmac('sha256', secret).update(encodedPayload).digest();
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return reject();

  let payload: { algorithm?: unknown; user_id?: unknown; issued_at?: unknown };
  try {
    payload = JSON.parse(b64urlDecode(encodedPayload).toString('utf8'));
  } catch {
    return reject();
  }
  if (typeof payload.algorithm !== 'string' || payload.algorithm.toUpperCase() !== 'HMAC-SHA256') return reject();
  if (typeof payload.user_id !== 'string' || !/^\d{1,40}$/.test(payload.user_id)) return reject();
  const issuedAt = typeof payload.issued_at === 'number' ? payload.issued_at : undefined;
  if (issuedAt !== undefined && Math.abs(now / 1000 - issuedAt) > MAX_AGE_SECONDS) return reject();
  return { userId: payload.user_id, issuedAt };
}

/** A keyed hash of the Facebook user ID: lets a repeat request be recognised without keeping the ID */
function userRefOf(userId: string): string {
  return crypto.createHmac('sha256', process.env.META_APP_SECRET || 'unset').update(`fb-user:${userId}`).digest('hex');
}

const newCode = () => crypto.randomBytes(12).toString('hex');

const SYSTEM_ACTOR = { userId: '000000000000000000000000', email: 'facebook-callback' };

interface Summary {
  connectionsRemoved: number;
  adsConnectionsRemoved: number;
  reelsStopped: number;
  auditRecordsAnonymised: number;
  pendingSelectionsRemoved: number;
  runningAdsPaused: number;
  runningAdsNotPaused: number;
}
const emptySummary = (): Summary => ({
  connectionsRemoved: 0,
  adsConnectionsRemoved: 0,
  reelsStopped: 0,
  auditRecordsAnonymised: 0,
  pendingSelectionsRemoved: 0,
  runningAdsPaused: 0,
  runningAdsNotPaused: 0,
});

const STOP_MESSAGE = 'Facebook was disconnected by the person who connected it, so this Reel was not posted. Connect Facebook again, then choose a time and approve it again.';

/** Stops every Reel that is still waiting for its time on one Page. A Reel already being uploaded is left to finish or fail on its own. */
async function stopScheduledReels(organizationId: Types.ObjectId, pageId: string | undefined): Promise<number> {
  if (!pageId) return 0;
  const res = await PlanItem.updateMany(
    { organizationId, publishStatus: 'SCHEDULED', 'reel.pageId': pageId },
    { $set: { publishStatus: 'PAUSED', 'reel.lastError': STOP_MESSAGE, 'reel.uncertain': false } }
  );
  return res.modifiedCount;
}

/**
 * Running ads cannot be left spending without a login. Pause each one on Meta first (best effort), and never claim it worked unless Meta confirmed.
 * Returns how many were confirmed paused and how many were not.
 */
async function pauseRunningAds(organizationId: Types.ObjectId): Promise<{ paused: number; failed: number }> {
  const running = await Campaign.find({ organizationId, status: 'ACTIVE' }).select('_id');
  let paused = 0;
  let failed = 0;
  for (const c of running) {
    try {
      await adCampaignService.pause(String(organizationId), String(c._id), SYSTEM_ACTOR);
      paused++;
    } catch {
      failed++;
    }
  }
  await Campaign.updateMany({ organizationId }, { $set: { autoActivate: false } });
  return { paused, failed };
}

async function auditFor(organizationId: Types.ObjectId, action: string, details: Record<string, unknown>) {
  await AuditLog.create({
    organizationId,
    userEmail: 'facebook-callback',
    action,
    resourceType: 'MetaConnection',
    details,
  });
}

async function record(kind: 'DELETION' | 'DEAUTHORIZE', userId: string, summary: Summary, matched: boolean, warnings: string[]): Promise<IMetaDataDeletionRequest> {
  const status = !matched ? 'NOTHING_MATCHED' : warnings.length ? 'COMPLETED_WITH_WARNINGS' : 'COMPLETED';
  return MetaDataDeletionRequest.create({ kind, confirmationCode: newCode(), userRef: userRefOf(userId), status, summary, warnings, completedAt: new Date() });
}

export const dataDeletionService = {
  /** Deauthorize: switch the connection off and stop anything scheduled. Deletes nothing. */
  async deauthorize(userId: string): Promise<IMetaDataDeletionRequest> {
    const summary = emptySummary();
    const warnings: string[] = [];
    const connections = await MetaConnection.find({ facebookUserId: userId });
    const adsConnections = await MetaAdsConnection.find({ facebookUserId: userId });

    for (const conn of connections) {
      const stopped = await stopScheduledReels(conn.organizationId, conn.facebookPage.pageId);
      summary.reelsStopped += stopped;
      await MetaConnection.updateOne(
        { _id: conn._id },
        {
          $set: {
            'facebookPage.connected': false,
            'facebookPage.accessToken': '',
            'instagramAccount.connected': false,
            'adAccount.connected': false,
            systemUserActive: false,
            reconnectRequired: true,
            deauthorizedAt: new Date(),
          },
        }
      );
      summary.connectionsRemoved++;
      await auditFor(conn.organizationId, 'META_DEAUTHORIZED', { reelsStopped: stopped, pageId: conn.facebookPage.pageId });
    }

    for (const ads of adsConnections) {
      // The login is revoked, so a pause may not go through; the attempt is still made and reported honestly.
      const r = await pauseRunningAds(ads.organizationId);
      summary.runningAdsPaused += r.paused;
      summary.runningAdsNotPaused += r.failed;
      if (r.failed) warnings.push(`${r.failed} running ad(s) could not be paused from here. Pause them in Meta Ads Manager.`);
      await MetaAdsConnection.updateOne({ _id: ads._id }, { $set: { tokenExpiresAt: new Date() } });
      summary.adsConnectionsRemoved++;
      await auditFor(ads.organizationId, 'META_ADS_DEAUTHORIZED', { runningAdsPaused: r.paused, runningAdsNotPaused: r.failed });
    }

    const matched = connections.length + adsConnections.length > 0;
    logger.info({ matched, reelsStopped: summary.reelsStopped }, 'Facebook deauthorize callback handled');
    return record('DEAUTHORIZE', userId, summary, matched, warnings);
  },

  /** Data deletion: remove the connection, tokens and Facebook user ID, and anonymise the ID in audit records. Leads are kept. */
  async deleteUserData(userId: string): Promise<IMetaDataDeletionRequest> {
    const summary = emptySummary();
    const warnings: string[] = [];
    const connections = await MetaConnection.find({ facebookUserId: userId });
    const adsConnections = await MetaAdsConnection.find({ facebookUserId: userId });

    for (const conn of connections) {
      const stopped = await stopScheduledReels(conn.organizationId, conn.facebookPage.pageId);
      summary.reelsStopped += stopped;
      await MetaConnection.updateOne(
        { _id: conn._id },
        {
          $set: {
            'facebookPage.connected': false,
            'facebookPage.accessToken': '',
            'facebookPage.pageId': '',
            'facebookPage.pageName': '',
            'instagramAccount.connected': false,
            'adAccount.connected': false,
            systemUserActive: false,
            reconnectRequired: true,
            dataDeletedAt: new Date(),
          },
          $unset: { facebookUserId: '', webhookSecret: '', tokenExpiresAt: '' },
        }
      );
      summary.connectionsRemoved++;
      await auditFor(conn.organizationId, 'META_DATA_DELETED', { reelsStopped: stopped, leadsKept: true });
    }

    for (const ads of adsConnections) {
      const r = await pauseRunningAds(ads.organizationId);
      summary.runningAdsPaused += r.paused;
      summary.runningAdsNotPaused += r.failed;
      if (r.failed) warnings.push(`${r.failed} running ad(s) could not be paused from here. Pause them in Meta Ads Manager.`);
      await MetaAdsConnection.deleteOne({ _id: ads._id });
      summary.adsConnectionsRemoved++;
      await auditFor(ads.organizationId, 'META_ADS_DATA_DELETED', { runningAdsPaused: r.paused, runningAdsNotPaused: r.failed });
    }

    const pending = await PendingMetaSelection.deleteMany({ facebookUserId: userId });
    summary.pendingSelectionsRemoved = pending.deletedCount;

    // Replace the person's ID wherever an audit record holds it. Audit records themselves stay (the business needs its history).
    const anonymised = await AuditLog.updateMany(
      { 'details.facebookUserId': userId },
      { $set: { 'details.facebookUserId': ANONYMOUS_MARKER, 'details.facebookName': ANONYMOUS_MARKER } }
    );
    summary.auditRecordsAnonymised = anonymised.modifiedCount;

    const matched = connections.length + adsConnections.length + pending.deletedCount + anonymised.modifiedCount > 0;
    logger.info({ matched, connections: summary.connectionsRemoved }, 'Facebook data deletion callback handled');
    return record('DELETION', userId, summary, matched, warnings);
  },

  async status(code: unknown) {
    if (typeof code !== 'string' || !/^[a-f0-9]{24}$/.test(code)) return null;
    const r = await MetaDataDeletionRequest.findOne({ confirmationCode: code });
    if (!r) return null;
    return { kind: r.kind, status: r.status, requestedAt: r.createdAt, completedAt: r.completedAt, summary: r.summary, warnings: r.warnings };
  },
};
