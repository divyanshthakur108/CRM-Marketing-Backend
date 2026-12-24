import { Types } from 'mongoose';
import { MetaConnection, IMetaConnection } from '../../models/MetaConnection.js';
import { getMetaAdapter } from './adapters/index.js';
import { encryptToken, decryptTokenWithFallback } from '../../utils/crypto.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { signOAuthState, verifyOAuthState } from './oauthState.js';
import { assertSafeToStoreRealTokens } from './tokenSafety.js';
import { PendingMetaSelection } from '../../models/PendingMetaSelection.js';
import { REEL_REQUIRED_PERMISSIONS, checkReelPermissions, missingPermissionsMessage } from './permissionCheck.js';
import { MetaGraphReadError } from './adapters/graphReadError.js';

export type PageIdentityStatus = 'verified' | 'mismatch' | 'unavailable';

/** Does Facebook say this token belongs to this Page? A missing profile_id is "unavailable", never a guess. */
export function pageIdentityOf(savedPageId: string, profileId?: string): PageIdentityStatus {
  if (!profileId) return 'unavailable';
  return String(profileId) === String(savedPageId) ? 'verified' : 'mismatch';
}

/** Facebook's own words for a refusal, shortened, with anything shaped like an access token removed */
const safeMessage = (raw: unknown): string =>
  String(raw ?? 'Facebook did not answer')
    .replace(/EAA[A-Za-z0-9_-]{10,}/g, '[removed]')
    .slice(0, 300);

export type HealthState = 'ok' | 'warning' | 'failed';
export type CheckStatus = 'pass' | 'warn' | 'fail';
export interface HealthCheckLine { status: CheckStatus; message: string }
export interface ConnectionHealth {
  state: HealthState;
  checkedAt: Date;
  checks: { token: HealthCheckLine; expiry: HealthCheckLine; permissions: HealthCheckLine; identity: HealthCheckLine };
  expiresAt?: Date;
  neverExpires: boolean;
  missingPermissions: string[];
  reconnectRequired: boolean;
  summary: string;
}

const EXPIRY_WARNING_DAYS = 7;
/** One check at a time per client: a second request while one runs gets that same answer (and Facebook is asked once) */
const checksInFlight = new Map<string, Promise<ConnectionHealth>>();

export type CallbackOutcome =
  | { kind: 'connected'; missingPermissions: string[] }
  | { kind: 'select_page'; selectionId: string; pages: Array<{ id: string; name: string }> };

interface ChosenAccounts {
  page: { id: string; name: string; accessToken: string };
  adAccount?: { id: string; name: string; currency: string };
  instagram?: { id: string; handle: string };
  /** App-scoped Facebook user ID of the person who connected (ID only) */
  facebookUserId?: string;
}

export class MetaConnectionService {
  /**
   * Generates OAuth authorization URL.
   */
  async getConnectUrl(organizationId: string): Promise<{ url: string; state: string; adapterMode: string }> {
    const adapter = getMetaAdapter();
    // Signed and time-limited, so a callback can only finish a login this server started for this client
    const state = signOAuthState(organizationId);
    const url = await adapter.getAuthorizationUrl(state);
    return {
      url,
      state,
      adapterMode: env.META_ADAPTER,
    };
  }

  /**
   * Handles OAuth callback, exchanges authorization code for tokens, encrypts tokens, and stores them.
   */
  async handleCallback(organizationId: string, code: string, state?: string): Promise<CallbackOutcome> {
    const live = env.META_ADAPTER === 'meta';
    if (live) {
      assertSafeToStoreRealTokens();
      if (!state || !verifyOAuthState(state, organizationId)) {
        throw new AppError(400, 'INVALID_OAUTH_STATE', 'The Facebook login could not be verified. Start the connection again.');
      }
    }
    const adapter = getMetaAdapter();
    const result = await adapter.exchangeCodeForTokens(code);

    if (live && result.pages.length === 0) {
      throw new AppError(422, 'NO_FACEBOOK_PAGE', 'No Facebook Page was shared with the app. Choose a Page in the Facebook login and try again.');
    }
    // Made-up placeholder accounts exist only in simulated mode; real mode never invents a Page
    const pages = result.pages.length
      ? result.pages
      : [{ id: 'mock_page_default', name: 'RealCRM Default Page', accessToken: 'EAAB_MOCK_FALLBACK' }];
    const adAccount = result.adAccounts[0] || (live ? undefined : { id: 'act_mock_default', name: 'RealCRM Ad Manager', currency: 'INR' });
    const instagram = result.instagramAccounts[0] || (live ? undefined : { id: 'mock_ig_default', handle: '@realcrm_official' });

    if (pages.length > 1) {
      // The person picks the Page; nothing is connected until they do. Tokens wait encrypted for 10 minutes.
      await PendingMetaSelection.deleteMany({ organizationId });
      const pending = await PendingMetaSelection.create({
        organizationId,
        pages: pages.map((p) => ({ id: p.id, name: p.name, accessToken: encryptToken(p.accessToken) })),
        adAccount,
        instagram,
        facebookUserId: result.facebookUserId,
      });
      return { kind: 'select_page', selectionId: String(pending._id), pages: pages.map((p) => ({ id: p.id, name: p.name })) };
    }

    const saved = await this.completeConnection(organizationId, { page: pages[0], adAccount, instagram, facebookUserId: result.facebookUserId });
    return { kind: 'connected', missingPermissions: saved.permissionCheck?.missing ?? [] };
  }

  /** Finishes a connection after the person chose one of the Pages they shared. */
  async selectPage(organizationId: string, selectionId: string, pageId: string): Promise<void> {
    if (!Types.ObjectId.isValid(selectionId)) throw AppError.badRequest('This Page choice is no longer valid. Connect again.');
    // Scoped to this client: another client's pending choice is simply "not found"
    const pending = await PendingMetaSelection.findOne({ _id: selectionId, organizationId });
    if (!pending) throw new AppError(404, 'SELECTION_EXPIRED', 'This Page choice expired. Connect Facebook again.');
    const chosen = pending.pages.find((p) => p.id === pageId);
    if (!chosen) throw AppError.badRequest('That Page was not one of the Pages you shared.');
    if (env.META_ADAPTER === 'meta') assertSafeToStoreRealTokens();
    await this.completeConnection(organizationId, {
      page: { id: chosen.id, name: chosen.name, accessToken: decryptTokenWithFallback(chosen.accessToken) },
      adAccount: pending.adAccount,
      instagram: pending.instagram,
      facebookUserId: pending.facebookUserId,
    });
    await PendingMetaSelection.deleteOne({ _id: pending._id });
  }

  private async completeConnection(organizationId: string, chosen: ChosenAccounts): Promise<IMetaConnection> {
    const live = env.META_ADAPTER === 'meta';
    const adapter = getMetaAdapter();
    const { page, adAccount, instagram } = chosen;

    // Ask Facebook about the Page token itself: refuse a token that is already invalid, keep its real expiry,
    // and note which permissions it really has (an incomplete connection is saved, but never counts as ready for Reels)
    let info;
    try {
      info = await adapter.inspectToken(page.accessToken);
    } catch (err) {
      logger.warn({ organizationId, err: err instanceof Error ? err.message : 'unknown' }, 'Could not check the Page token with Facebook');
      throw new AppError(502, 'TOKEN_CHECK_FAILED', 'Facebook could not confirm this Page token. Try again in a moment.');
    }
    if (!info.isValid) {
      throw new AppError(422, 'TOKEN_INVALID', 'Facebook says this Page token is not valid. Connect Facebook again.');
    }
    // The token must belong to the Page the person chose. A token for another Page is never saved.
    const identity = pageIdentityOf(page.id, info.profileId);
    if (live && identity === 'mismatch') {
      logger.warn({ organizationId }, 'Facebook says the Page token belongs to a different Page than the one chosen');
      throw new AppError(422, 'PAGE_IDENTITY_MISMATCH', 'Facebook says this access belongs to a different Page than the one you chose. Connect Facebook again and choose the Page.');
    }
    const expiresAt: Date | undefined = live ? info.expiresAt : new Date(Date.now() + 60 * 24 * 3600 * 1000);
    const permissions = checkReelPermissions(info.scopes);

    // The Instagram Business account linked to this Page (read-only). A refusal never blocks the Facebook connection.
    let ig: { id: string; handle: string } | undefined = instagram;
    let igState: { discovery: 'linked' | 'not_linked' | 'check_failed'; discoveryError?: string; discoveryErrorCode?: number } | undefined;
    if (live) {
      try {
        const found = await adapter.getLinkedInstagram(page.id, page.accessToken);
        ig = found ? { id: found.id, handle: found.username ? `@${found.username.replace(/^@/, '')}` : '' } : undefined;
        igState = { discovery: found ? 'linked' : 'not_linked' };
      } catch (err) {
        ig = undefined;
        const code = err instanceof MetaGraphReadError ? err.metaCode : undefined;
        logger.warn({ organizationId, metaCode: code }, 'Could not look up the Instagram account linked to the Page');
        igState = { discovery: 'check_failed', discoveryError: safeMessage(err instanceof Error ? err.message : undefined), discoveryErrorCode: code };
      }
    } else if (instagram) {
      igState = { discovery: 'linked' };
    }
    if (permissions.missing.length) {
      logger.warn({ organizationId, missing: permissions.missing }, 'The Facebook connection is missing permissions needed for Reels');
    }

    // Encrypt Page Access Token using AES-256-GCM
    const set: Record<string, unknown> = {
      facebookPage: { pageId: page.id, pageName: page.name, accessToken: encryptToken(page.accessToken), connected: true },
      instagramAccount: {
        accountId: ig?.id || '',
        handle: ig?.handle || '',
        connected: Boolean(ig),
        ...(igState ? { ...igState, discoveryCheckedAt: new Date() } : {}),
      },
      pageIdentity: { status: identity, checkedAt: new Date() },
      adAccount: { accountId: adAccount?.id || '', name: adAccount?.name || '', currency: adAccount?.currency || 'INR', connected: Boolean(adAccount) },
      systemUserActive: true,
      reconnectRequired: false,
      permissionCheck: { ...permissions, checkedAt: new Date() },
    };
    // A new connection ends any earlier "removed the app" state
    const unset: Record<string, ''> = { deauthorizedAt: '', dataDeletedAt: '', lastHealthCheck: '' };
    // Only this person's ID is kept. If Facebook did not give one, drop the old one rather than leave another person's ID behind.
    if (chosen.facebookUserId) set.facebookUserId = chosen.facebookUserId;
    else unset.facebookUserId = '';
    const update: Record<string, unknown> = { $set: set, $unset: unset };
    if (expiresAt) set.tokenExpiresAt = expiresAt;
    else unset.tokenExpiresAt = '';

    const connection = await MetaConnection.findOneAndUpdate({ organizationId }, update, { upsert: true, new: true });
    logger.info({ organizationId }, 'Meta accounts connected successfully and token encrypted');
    return connection!;
  }

  /**
   * Asks Facebook what the saved Page token can do right now, and saves the answer.
   * A token Facebook no longer accepts (access revoked or expired) switches the connection to "reconnect required".
   * Throws with a clear message when the answer cannot be had; it never guesses that permissions are fine.
   */
  async verifyPermissions(organizationId: string): Promise<{ granted: string[]; missing: string[] }> {
    const conn = await MetaConnection.findOne({ organizationId });
    if (!conn?.facebookPage.connected || !conn.facebookPage.accessToken) {
      throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Facebook Page is not connected.');
    }
    const live = env.META_ADAPTER === 'meta';
    let token = '';
    try {
      token = decryptTokenWithFallback(conn.facebookPage.accessToken);
    } catch {
      if (live) {
        await MetaConnection.updateOne({ organizationId }, { $set: { reconnectRequired: true } });
        throw new AppError(422, 'META_RECONNECT_REQUIRED', 'The saved Facebook access cannot be read. Reconnect Facebook.');
      }
    }
    let info;
    try {
      info = await getMetaAdapter().inspectToken(token);
    } catch (err) {
      logger.warn({ organizationId, err: err instanceof Error ? err.message : 'unknown' }, 'Could not check the Page permissions with Facebook');
      throw new AppError(502, 'TOKEN_CHECK_FAILED', 'Facebook could not confirm the permissions right now. Nothing was changed. Try again in a moment.');
    }
    if (!info.isValid) {
      await MetaConnection.updateOne(
        { organizationId },
        { $set: { reconnectRequired: true, permissionCheck: { granted: [], missing: [...REEL_REQUIRED_PERMISSIONS], checkedAt: new Date() } } }
      );
      throw new AppError(422, 'TOKEN_INVALID', 'Facebook says the saved Page token is no longer valid (access was removed or has expired). Reconnect Facebook.');
    }
    const result = checkReelPermissions(info.scopes);
    await MetaConnection.updateOne({ organizationId }, { $set: { permissionCheck: { ...result, checkedAt: new Date() } } });
    return result;
  }

  /**
   * "Check connection": asks Facebook whether the saved Page token is valid, when it expires, which permissions it has and
   * whether it belongs to the saved Page, then saves the answer. Read-only toward Facebook. The token is never returned.
   * Only one check runs per client at a time; a second request gets the answer of the one already running.
   * If Facebook cannot be reached the saved state is left untouched and an error is thrown (nothing is guessed).
   */
  checkConnection(organizationId: string): Promise<ConnectionHealth> {
    const running = checksInFlight.get(organizationId);
    if (running) return running;
    const run = this.runConnectionCheck(organizationId).finally(() => checksInFlight.delete(organizationId));
    checksInFlight.set(organizationId, run);
    return run;
  }

  private async runConnectionCheck(organizationId: string): Promise<ConnectionHealth> {
    const conn = await MetaConnection.findOne({ organizationId });
    if (!conn?.facebookPage.connected || !conn.facebookPage.accessToken || (env.META_ADAPTER === 'meta' && /mock/i.test(conn.facebookPage.pageId || ''))) {
      throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Facebook Page is not connected.');
    }
    const live = env.META_ADAPTER === 'meta';
    const now = new Date();
    const savedPageId = conn.facebookPage.pageId;

    let token = '';
    try {
      token = decryptTokenWithFallback(conn.facebookPage.accessToken);
    } catch {
      if (live) {
        const issues = ['The saved Facebook access cannot be read. Reconnect Facebook.'];
        await MetaConnection.updateOne({ organizationId }, { $set: { reconnectRequired: true, lastHealthCheck: { state: 'failed', checkedAt: now, issues } } });
        return this.unreadable(now, issues[0]);
      }
    }

    let info;
    try {
      info = await getMetaAdapter().inspectToken(token);
    } catch (err) {
      logger.warn({ organizationId, err: err instanceof Error ? err.message : 'unknown' }, 'Could not check the Page connection with Facebook');
      throw new AppError(502, 'TOKEN_CHECK_FAILED', 'Facebook could not be reached to check the connection. Nothing was changed. Try again in a moment.');
    }

    const issues: string[] = [];
    const set: Record<string, unknown> = {};
    const unset: Record<string, ''> = {};
    let reconnectRequired = false;
    const checks = {} as ConnectionHealth['checks'];

    // 1. Token validity
    if (!info.isValid) {
      reconnectRequired = true;
      checks.token = { status: 'fail', message: 'Facebook says the saved access is no longer valid (it was removed or has expired). Reconnect Facebook.' };
      issues.push(checks.token.message);
      set.permissionCheck = { granted: [], missing: [...REEL_REQUIRED_PERMISSIONS], checkedAt: now };
    } else {
      checks.token = { status: 'pass', message: 'Facebook accepts the saved access.' };
    }

    // 2. Expiry (Page tokens normally report none)
    const expiresAt = live ? info.expiresAt : conn.tokenExpiresAt;
    const neverExpires = live ? !info.expiresAt : false;
    if (!info.isValid) {
      checks.expiry = { status: 'fail', message: 'Not checked: the access is not valid.' };
    } else if (live && info.expiresAt && info.expiresAt.getTime() < now.getTime()) {
      reconnectRequired = true;
      checks.expiry = { status: 'fail', message: 'The saved access has expired. Reconnect Facebook.' };
      issues.push(checks.expiry.message);
    } else if (live && info.expiresAt && info.expiresAt.getTime() - now.getTime() < EXPIRY_WARNING_DAYS * 24 * 3600 * 1000) {
      checks.expiry = { status: 'warn', message: 'The saved access expires within 7 days. Reconnect Facebook soon.' };
      issues.push(checks.expiry.message);
    } else {
      checks.expiry = { status: 'pass', message: neverExpires ? 'Facebook reports no expiry date for this access.' : 'The saved access has not expired.' };
    }
    if (live && info.isValid) {
      if (info.expiresAt) set.tokenExpiresAt = info.expiresAt;
      else unset.tokenExpiresAt = '';
    }

    // 3. Permissions
    const permissions = checkReelPermissions(info.isValid ? info.scopes : []);
    if (info.isValid) {
      set.permissionCheck = { ...permissions, checkedAt: now };
      checks.permissions = permissions.missing.length
        ? { status: 'warn', message: missingPermissionsMessage(permissions.missing) }
        : { status: 'pass', message: 'Every permission needed for Reels is granted.' };
      if (permissions.missing.length) issues.push(checks.permissions.message);
    } else {
      checks.permissions = { status: 'fail', message: 'Not checked: the access is not valid.' };
    }

    // 4. Page identity
    const identity: PageIdentityStatus = info.isValid ? pageIdentityOf(savedPageId, info.profileId) : 'unavailable';
    if (live && identity === 'mismatch') {
      reconnectRequired = true;
      checks.identity = { status: 'fail', message: 'Facebook says this access belongs to a different Page than the one saved. Reconnect Facebook and choose the Page.' };
      issues.push(checks.identity.message);
    } else if (!info.isValid) {
      checks.identity = { status: 'fail', message: 'Not checked: the access is not valid.' };
    } else if (identity === 'verified') {
      checks.identity = { status: 'pass', message: 'The access belongs to the saved Page.' };
    } else {
      checks.identity = { status: 'warn', message: live ? 'Facebook did not say which Page this access belongs to, so it could not be confirmed.' : 'Simulated mode: the Page identity is not checked.' };
      if (live) issues.push(checks.identity.message);
    }
    set.pageIdentity = { status: identity, checkedAt: now };

    const failed = Object.values(checks).some((c) => c.status === 'fail');
    const warned = Object.values(checks).some((c) => c.status === 'warn');
    const state: HealthState = failed ? 'failed' : warned ? 'warning' : 'ok';
    // A flag raised by an earlier problem is lifted only when Facebook now confirms everything it can
    set.reconnectRequired = reconnectRequired;
    set.lastHealthCheck = { state, checkedAt: now, issues };

    await MetaConnection.updateOne({ organizationId }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) });

    return {
      state,
      checkedAt: now,
      checks,
      expiresAt,
      neverExpires,
      missingPermissions: info.isValid ? permissions.missing : [...REEL_REQUIRED_PERMISSIONS],
      reconnectRequired,
      summary:
        state === 'ok'
          ? 'The Facebook connection is healthy.'
          : state === 'warning'
            ? 'The Facebook connection works, but needs attention.'
            : 'The Facebook connection has a problem. Reconnect Facebook.',
    };
  }

  private unreadable(now: Date, message: string): ConnectionHealth {
    const fail = (m: string): HealthCheckLine => ({ status: 'fail', message: m });
    return {
      state: 'failed',
      checkedAt: now,
      checks: { token: fail(message), expiry: fail('Not checked.'), permissions: fail('Not checked.'), identity: fail('Not checked.') },
      neverExpires: false,
      missingPermissions: [...REEL_REQUIRED_PERMISSIONS],
      reconnectRequired: true,
      summary: 'The Facebook connection has a problem. Reconnect Facebook.',
    };
  }

  /**
   * The gate for Reel publishing: the connection must be known to hold every required permission.
   * A connection saved before permissions were recorded is checked with Facebook now.
   */
  async assertReelReady(organizationId: string): Promise<void> {
    const conn = await MetaConnection.findOne({ organizationId });
    const result = conn?.permissionCheck ?? (await this.verifyPermissions(organizationId));
    if (result.missing.length) {
      throw new AppError(422, 'META_PERMISSIONS_MISSING', missingPermissionsMessage(result.missing));
    }
  }

  /**
   * Retrieves connection status for tenant without exposing unencrypted secrets.
   */
  async getConnectionStatus(organizationId: string) {
    let conn = await MetaConnection.findOne({ organizationId });

    // A connection saved before permissions were recorded is checked once, so the answer is real, not assumed
    let permissionCheckError: string | undefined;
    if (conn?.facebookPage.connected && conn.facebookPage.accessToken && !conn.permissionCheck && !/mock/i.test(conn.facebookPage.pageId || '')) {
      try {
        await this.verifyPermissions(organizationId);
      } catch (err) {
        permissionCheckError = err instanceof AppError ? err.message : 'The permissions could not be checked.';
      }
      conn = (await MetaConnection.findOne({ organizationId })) ?? conn;
    }

    if (!conn) {
      return {
        connected: false,
        adapterMode: env.META_ADAPTER,
        facebookPage: { connected: false, pageId: '', pageName: '' },
        instagramAccount: { connected: false, accountId: '', handle: '' },
        adAccount: { connected: false, accountId: '', name: '', currency: 'INR' },
        systemUserActive: false,
        disclaimer:
          'Live Meta Marketing API publishing requires Meta App Review and verified permissions. Running in simulated Mock Adapter mode.',
      };
    }

    // Never show any part of the token. Only say whether a readable one is stored.
    let tokenPreview = 'None';
    if (conn.facebookPage.accessToken) {
      try {
        decryptTokenWithFallback(conn.facebookPage.accessToken);
        tokenPreview = 'Stored (encrypted)';
      } catch {
        tokenPreview = 'Stored but unreadable - reconnect Facebook';
      }
    }

    // In real mode an account made up by the simulated mode is not a connection (older records may still hold one)
    const real = (id: string) => env.META_ADAPTER !== 'meta' || !/mock/i.test(id || '');
    const pageReal = real(conn.facebookPage.pageId || '');
    const instagramReal = real(conn.instagramAccount.accountId);
    const adReal = real(conn.adAccount.accountId);

    return {
      connected: (pageReal && conn.facebookPage.connected) || (adReal && conn.adAccount.connected),
      adapterMode: env.META_ADAPTER,
      facebookPage: {
        connected: pageReal && conn.facebookPage.connected,
        pageId: pageReal ? conn.facebookPage.pageId : '',
        pageName: pageReal ? conn.facebookPage.pageName : '',
        tokenPreview: pageReal ? tokenPreview : 'None',
      },
      instagramAccount: instagramReal
        ? {
            connected: conn.instagramAccount.connected,
            accountId: conn.instagramAccount.accountId,
            handle: conn.instagramAccount.handle,
            // linked / not_linked / check_failed; absent for a connection saved before Instagram was looked up
            discovery: conn.instagramAccount.discovery,
            discoveryCheckedAt: conn.instagramAccount.discoveryCheckedAt,
            discoveryError: conn.instagramAccount.discoveryError,
            discoveryErrorCode: conn.instagramAccount.discoveryErrorCode,
          }
        : { connected: false, accountId: '', handle: '' },
      pageIdentity: pageReal ? conn.pageIdentity : undefined,
      lastHealthCheck: pageReal ? conn.lastHealthCheck : undefined,
      adAccount: adReal
        ? { connected: conn.adAccount.connected, accountId: conn.adAccount.accountId, name: conn.adAccount.name, currency: conn.adAccount.currency }
        : { connected: false, accountId: '', name: '', currency: 'INR' },
      systemUserActive: conn.systemUserActive,
      tokenExpiresAt: conn.tokenExpiresAt,
      // Facebook reported no expiry date for this Page token (long-lived Page tokens)
      tokenNeverExpires: Boolean(conn.facebookPage.connected && conn.facebookPage.accessToken && !conn.tokenExpiresAt),
      tokenExpired: Boolean(conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < Date.now()),
      reconnectRequired: Boolean(conn.reconnectRequired) || Boolean(conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < Date.now()),
      reelsEnabled: /^(1|true|on)$/i.test(process.env.META_REEL_PUBLISH_ENABLED || ''),
      reelPermissions: (() => {
        const check = conn.permissionCheck;
        const checked = Boolean(check);
        const missing = check?.missing ?? [];
        const expired = Boolean(conn.tokenExpiresAt && conn.tokenExpiresAt.getTime() < Date.now());
        return {
          required: [...REEL_REQUIRED_PERMISSIONS],
          checked,
          granted: check?.granted ?? [],
          missing,
          checkedAt: check?.checkedAt,
          // ready only when Facebook has been asked and every required permission is there
          ready: Boolean(pageReal && conn.facebookPage.connected && checked && missing.length === 0 && !conn.reconnectRequired && !expired),
          message: missing.length ? missingPermissionsMessage(missing) : checked ? undefined : permissionCheckError ?? 'The permissions have not been checked yet.',
        };
      })(),
      disclaimer:
        env.META_ADAPTER === 'meta'
          ? 'Live Meta connection. Publishing needs the matching permissions on your Meta app.'
          : 'Live Meta Marketing API publishing requires Meta App Review and verified business permissions. Active in Mock Mode for development & simulation.',
    };
  }

  /**
   * Disconnects Meta integration and wipes tokens.
   */
  async disconnect(organizationId: string): Promise<void> {
    await MetaConnection.findOneAndUpdate(
      { organizationId },
      {
        $set: {
          'facebookPage.connected': false,
          'facebookPage.accessToken': '',
          'facebookPage.pageId': '',
          'facebookPage.pageName': '',
          'instagramAccount.connected': false,
          'adAccount.connected': false,
          systemUserActive: false,
          // a disconnected connection is not "reconnect required": there is nothing left to reconnect
          reconnectRequired: false,
        },
        // Local cleanup only: whatever was checked, expired or discovered belonged to the access that is now gone.
        // Nothing is sent to Facebook; the app is not removed there.
        $unset: {
          permissionCheck: '',
          tokenExpiresAt: '',
          pageIdentity: '',
          lastHealthCheck: '',
          'instagramAccount.discovery': '',
          'instagramAccount.discoveryCheckedAt': '',
          'instagramAccount.discoveryError': '',
          'instagramAccount.discoveryErrorCode': '',
        },
      }
    );
    logger.info({ organizationId }, 'Meta integration disconnected');
  }

  /**
   * Helper to retrieve decrypted page access token for publishing.
   */
  async getDecryptedPageAccessToken(organizationId: string): Promise<string> {
    const conn = await MetaConnection.findOne({ organizationId });
    if (!conn || !conn.facebookPage.connected || !conn.facebookPage.accessToken) {
      throw new AppError(
        422,
        'FACEBOOK_PAGE_NOT_CONNECTED',
        'Facebook Page is not connected. Connect Meta integration first.'
      );
    }
    return decryptTokenWithFallback(conn.facebookPage.accessToken);
  }
}

export const metaConnectionService = new MetaConnectionService();
