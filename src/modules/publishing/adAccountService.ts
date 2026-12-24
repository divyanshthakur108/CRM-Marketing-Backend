/** The Meta Ads login: its own configuration, its own token, one ad account per client. */
import { MetaAdsConnection } from '../../models/MetaAdsConnection.js';
import { Campaign } from '../../models/Campaign.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';
import { encryptToken, decryptTokenWithFallback } from '../../utils/crypto.js';
import { getMetaAdapter } from '../meta/adapters/index.js';
import { MetaAdsError } from '../meta/adapters/metaAdsError.js';
import { ADS_REQUIRED_PERMISSIONS, checkAdsPermissions, missingAdsPermissionsMessage } from '../meta/adsPermissionCheck.js';
import { IMetaAdsConnection } from '../../models/MetaAdsConnection.js';
import { signOAuthState, verifyOAuthState } from '../meta/oauthState.js';
import { assertSafeToStoreRealTokens } from '../meta/tokenSafety.js';

export const live = () => env.META_ADAPTER === 'meta';
const enabled = () => /^(1|true|on)$/i.test(process.env.META_ADS_ENABLED || '');
export const allowedAccounts = () =>
  (process.env.META_ADS_ALLOWED_ACCOUNT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
/** Ties the login to this client AND to ads, so a Page login cannot be finished here */
const stateKey = (organizationId: string) => `${organizationId}:ads`;

export const adsRedirectUri = () =>
  process.env.META_ADS_REDIRECT_URI ||
  (process.env.META_REDIRECT_URI || 'http://localhost:5173/connections/callback').replace(/\/callback$/, '/ads-callback');

export function assertAdsLoginAllowed() {
  if (!live()) return;
  if (!enabled()) throw new AppError(403, 'META_ADS_DISABLED', 'Real Meta ads are switched off on this server (META_ADS_ENABLED is not true)');
  if (!allowedAccounts().length) {
    throw new AppError(403, 'META_ADS_DISABLED', 'No ad account is allowed on this server (META_ADS_ALLOWED_ACCOUNT_IDS)');
  }
  assertSafeToStoreRealTokens();
}

async function claim(organizationId: string, account: { id: string; name: string; currency: string }) {
  const inUse = new AppError(409, 'AD_ACCOUNT_IN_USE', 'This ad account is already connected to another organization');
  if (await MetaAdsConnection.exists({ accountId: account.id, organizationId: { $ne: organizationId } })) throw inUse;
  await MetaAdsConnection.updateOne(
    { organizationId },
    { $set: { accountId: account.id, accountName: account.name, currency: account.currency, choices: [] } }
  ).catch((err: { code?: number }) => {
    throw err.code === 11000 ? inUse : err;
  });
}

/** A Meta error turned into one clear sentence that keeps Meta's own message and error code, with no token in it */
export function metaFailure(status: number, code: string, prefix: string, err: unknown, token?: string): AppError {
  const metaCode = err instanceof MetaAdsError ? err.metaCode : undefined;
  const metaSubcode = err instanceof MetaAdsError ? err.metaSubcode : undefined;
  const raw = err instanceof Error ? err.message : 'unknown error';
  const clean = (token ? raw.split(token).join('[token]') : raw).replace(/EA[A-Za-z0-9]{20,}/g, '[token]');
  logger.warn({ code, metaCode, metaSubcode, message: clean }, prefix);
  const detail = err instanceof MetaAdsError ? `${clean}${metaCode !== undefined ? ` (Meta error code ${metaCode})` : ''}` : 'Meta could not be reached. Try again in a moment.';
  return new AppError(status, code, `${prefix}: ${detail}`, { metaCode, metaSubcode });
}

export type AdsHealthState = 'not_connected' | 'healthy' | 'expiring' | 'expired' | 'missing_permissions' | 'reconnect_required' | 'unknown';
const EXPIRING_DAYS = 7;
const daysLeft = (date: Date | undefined, now: Date) => (date ? Math.floor((date.getTime() - now.getTime()) / 86400000) : undefined);

/** Token health from what is saved (no call to Meta): what to tell the person and whether they must reconnect */
export function adsHealth(conn: IMetaAdsConnection | null, now = new Date()) {
  const base = {
    required: [...ADS_REQUIRED_PERMISSIONS] as string[],
    granted: conn?.grantedScopes ?? [],
    missing: conn?.missingScopes ?? [],
    expiresAt: conn?.tokenExpiresAt,
    expiresInDays: daysLeft(conn?.tokenExpiresAt, now),
    dataAccessExpiresAt: conn?.dataAccessExpiresAt,
    dataAccessDaysLeft: daysLeft(conn?.dataAccessExpiresAt, now),
    checkedAt: conn?.checkedAt,
    longLived: conn?.longLived,
    lastError: conn?.lastError ? { code: conn.lastError.code, message: conn.lastError.message, at: conn.lastError.at } : undefined,
  };
  const out = (state: AdsHealthState, message: string) => ({
    ...base,
    state,
    message,
    needsReconnect: state === 'expired' || state === 'reconnect_required' || state === 'missing_permissions',
  });
  if (!conn) return out('not_connected', 'The Meta Ads account is not connected.');
  const tokenGone = Boolean(conn.tokenExpiresAt && conn.tokenExpiresAt < now);
  const dataGone = Boolean(conn.dataAccessExpiresAt && conn.dataAccessExpiresAt < now);
  if (tokenGone || dataGone) {
    return out('expired', dataGone && !tokenGone ? "Meta's data access for this ads login has ended. Reconnect Ads." : 'The Meta Ads access has expired. Reconnect Ads.');
  }
  if (conn.missingScopes?.length) return out('missing_permissions', missingAdsPermissionsMessage(conn.missingScopes));
  if (conn.reconnectRequired) {
    const why = conn.lastError ? ` Meta said: ${conn.lastError.message}${conn.lastError.code !== undefined ? ` (Meta error code ${conn.lastError.code})` : ''}.` : '';
    return out('reconnect_required', `Meta no longer accepts the saved ads login.${why} Reconnect Ads.`);
  }
  if (!conn.checkedAt) return out('unknown', 'The ads login has not been checked with Meta yet. Press Check connection.');
  const left = [daysLeft(conn.tokenExpiresAt, now), daysLeft(conn.dataAccessExpiresAt, now)].filter((n): n is number => n !== undefined);
  if (left.length && Math.min(...left) <= EXPIRING_DAYS) {
    return out('expiring', `The Meta Ads access ends in ${Math.max(0, Math.min(...left))} day(s). Reconnect Ads before then.`);
  }
  return out('healthy', 'Meta confirmed the ads login and both ads permissions.');
}

export const adAccountService = {
  async status(organizationId: string) {
    const conn = await MetaAdsConnection.findOne({ organizationId });
    return {
      adapterMode: env.META_ADAPTER,
      connected: Boolean(conn?.accountId),
      account: conn?.accountId ? { id: conn.accountId, name: conn.accountName, currency: conn.currency } : null,
      choices: conn && !conn.accountId ? conn.choices.map((c) => ({ id: c.id, name: c.name, currency: c.currency })) : [],
      expiresAt: conn?.tokenExpiresAt,
      health: adsHealth(conn),
    };
  },

  /**
   * Asks Meta about the saved ads token right now and saves the answer.
   * A token Meta rejects, or a missing ads permission, switches the connection to "reconnect Ads".
   * If Meta cannot be asked, nothing is changed and the error says so (never assumed fine).
   */
  async check(organizationId: string) {
    assertAdsLoginAllowed();
    const conn = await MetaAdsConnection.findOne({ organizationId }).select('+accessToken');
    if (!conn?.accessToken) throw new AppError(422, 'AD_ACCOUNT_NOT_CONNECTED', 'The Meta Ads account is not connected.');
    let token: string;
    try {
      token = decryptTokenWithFallback(conn.accessToken);
    } catch {
      await MetaAdsConnection.updateOne({ organizationId }, { $set: { reconnectRequired: true, checkedAt: new Date() } });
      throw new AppError(422, 'ADS_RECONNECT_REQUIRED', 'The saved ads login cannot be read. Reconnect Ads.');
    }
    let info;
    try {
      info = await getMetaAdapter().inspectAdsToken(token);
    } catch (err) {
      // Meta's error is remembered for the person to see, but it never switches the connection off: only a definite
      // "token not valid" or a missing permission does. A failure to reach Meta changes nothing.
      if (err instanceof MetaAdsError) {
        await MetaAdsConnection.updateOne({ organizationId }, { $set: { lastError: { code: err.metaCode, message: err.message.slice(0, 300), at: new Date() } } });
      }
      throw metaFailure(502, 'ADS_TOKEN_CHECK_FAILED', 'Meta could not confirm the ads login right now. Nothing was changed', err, token);
    }
    const permissions = checkAdsPermissions(info.scopes);
    const ok = info.isValid && permissions.missing.length === 0;
    await MetaAdsConnection.updateOne(
      { organizationId },
      {
        $set: {
          grantedScopes: permissions.granted,
          // a token Meta rejects says nothing about permissions: it is simply "reconnect"
          missingScopes: info.isValid ? permissions.missing : [],
          reconnectRequired: !ok,
          checkedAt: new Date(),
          ...(info.expiresAt ? { tokenExpiresAt: info.expiresAt } : {}),
          ...(info.dataAccessExpiresAt ? { dataAccessExpiresAt: info.dataAccessExpiresAt } : {}),
          ...(info.isValid ? {} : { lastError: { message: 'Meta says the ads login token is no longer valid', at: new Date() } }),
        },
        $unset: { ...(info.expiresAt ? {} : { tokenExpiresAt: '' }), ...(ok ? { lastError: '' } : {}) },
      }
    );
    return this.status(organizationId);
  },

  /**
   * Read-only account summary (name, id, currency, timezone, status, spend cap, amount spent) straight from Meta, using the saved
   * ads login. Nothing is saved or changed. It uses the same checks as every other ads call (allowed account, no reconnect flag).
   */
  async summary(organizationId: string) {
    assertAdsLoginAllowed();
    const { accessToken, adAccountId } = await this.access(organizationId);
    try {
      return { summary: await getMetaAdapter().getAdAccountSummary(accessToken, adAccountId), fetchedAt: new Date() };
    } catch (err) {
      throw metaFailure(502, 'META_ADS_ACCOUNT_FAILED', 'Meta could not give the ad account details', err, accessToken);
    }
  },

  async connectUrl(organizationId: string) {
    assertAdsLoginAllowed();
    const state = signOAuthState(stateKey(organizationId));
    const url = await getMetaAdapter().getAdsAuthorizationUrl(state, adsRedirectUri());
    return { url, state, adapterMode: env.META_ADAPTER };
  },

  async callback(organizationId: string, userId: string, code: unknown, state: unknown) {
    assertAdsLoginAllowed();
    if (typeof code !== 'string' || !code) throw AppError.badRequest('Facebook did not send a login code');
    if (typeof state !== 'string' || !verifyOAuthState(state, stateKey(organizationId))) {
      throw new AppError(400, 'INVALID_OAUTH_STATE', 'The ads login could not be verified. Start the connection again.');
    }
    const adapter = getMetaAdapter();

    // 1. the code becomes a token (long-lived when Meta allows it); Meta's own error and code are kept
    let token: { accessToken: string; expiresAt?: Date; facebookUserId?: string; longLived?: boolean };
    try {
      token = await adapter.exchangeAdsCode(code, adsRedirectUri());
    } catch (err) {
      throw metaFailure(502, 'META_ADS_LOGIN_FAILED', 'Facebook did not complete the ads login', err);
    }

    // 2. Meta says what the token is and what it may do; nothing is saved unless it is valid and holds both ads permissions
    let info;
    try {
      info = await adapter.inspectAdsToken(token.accessToken);
    } catch (err) {
      throw metaFailure(502, 'META_ADS_TOKEN_CHECK_FAILED', 'Meta could not confirm the ads login', err, token.accessToken);
    }
    if (!info.isValid) throw new AppError(422, 'ADS_TOKEN_INVALID', 'Meta says the ads login token is not valid. Connect the ad account again.');
    const permissions = checkAdsPermissions(info.scopes);
    if (permissions.missing.length) {
      logger.warn({ organizationId, missing: permissions.missing }, 'The ads login is missing permissions');
      throw new AppError(422, 'ADS_PERMISSIONS_MISSING', missingAdsPermissionsMessage(permissions.missing), { missing: permissions.missing });
    }

    // 3. only allowed accounts are looked at; for any Meta refuses, its own reason is shown
    let lookup;
    try {
      lookup = await adapter.lookupAdAccounts(token.accessToken, allowedAccounts());
    } catch (err) {
      throw metaFailure(502, 'META_ADS_LOGIN_FAILED', 'Meta could not list the ad accounts', err, token.accessToken);
    }
    const accounts = lookup.found;
    if (!accounts.length) {
      const why = lookup.refused.map((r) => `${r.id}: ${r.message}${r.code !== undefined ? ` (Meta error code ${r.code})` : ''}`).join('; ');
      throw new AppError(
        422,
        'NO_AD_ACCOUNT',
        why
          ? `Meta did not give access to the allowed ad account. ${why}. Make sure the person who logs in can open this ad account in Ads Manager.`
          : 'This login was not given an allowed ad account',
        { refused: lookup.refused }
      );
    }

    const before = await MetaAdsConnection.findOne({ organizationId });
    await MetaAdsConnection.updateOne(
      { organizationId },
      {
        $set: {
          accessToken: encryptToken(token.accessToken),
          connectedBy: userId,
          choices: accounts,
          grantedScopes: permissions.granted,
          missingScopes: [],
          longLived: Boolean(token.longLived),
          reconnectRequired: false,
          checkedAt: new Date(),
          // the real dates come from Meta's own check of the token
          ...(info.expiresAt ? { tokenExpiresAt: info.expiresAt } : {}),
          ...(info.dataAccessExpiresAt ? { dataAccessExpiresAt: info.dataAccessExpiresAt } : {}),
          // ID only, so a Facebook deletion request can find this login later
          ...(token.facebookUserId ? { facebookUserId: token.facebookUserId } : {}),
        },
        $unset: {
          accountId: '',
          accountName: '',
          currency: '',
          lastError: '',
          ...(info.expiresAt ? {} : { tokenExpiresAt: '' }),
          ...(info.dataAccessExpiresAt ? {} : { dataAccessExpiresAt: '' }),
          ...(token.facebookUserId ? {} : { facebookUserId: '' }),
        },
      },
      { upsert: true }
    );
    // Connecting again keeps the ad account the campaigns belong to, when it is still available
    const keep = before?.accountId ? accounts.find((a) => a.id === before.accountId) : undefined;
    const toClaim = keep ?? (accounts.length === 1 ? accounts[0] : undefined);
    if (toClaim) {
      try {
        await claim(organizationId, toClaim);
      } catch (err) {
        if (!before) await MetaAdsConnection.deleteOne({ organizationId });
        throw err;
      }
    }
    return this.status(organizationId);
  },

  /**
   * Read-only: every ad account Meta lists for the connected person (GET /me/adaccounts), each marked as allowed or not.
   * Nothing is saved, and nothing is added to the allowlist. An account that is not on the allowlist can be seen but never used.
   */
  async discover(organizationId: string) {
    assertAdsLoginAllowed();
    const conn = await MetaAdsConnection.findOne({ organizationId }).select('+accessToken');
    if (!conn?.accessToken) throw new AppError(422, 'AD_ACCOUNT_NOT_CONNECTED', 'Connect your Meta Ads account first.');
    if (conn.reconnectRequired || (conn.tokenExpiresAt && conn.tokenExpiresAt < new Date())) {
      throw new AppError(422, 'ADS_RECONNECT_REQUIRED', 'Meta no longer accepts the saved ads login. Reconnect Ads, then list the accounts.');
    }
    let token: string;
    try {
      token = decryptTokenWithFallback(conn.accessToken);
    } catch {
      throw new AppError(422, 'ADS_RECONNECT_REQUIRED', 'The saved ads login cannot be read. Reconnect Ads.');
    }
    let found;
    try {
      found = await getMetaAdapter().discoverAdAccounts(token);
    } catch (err) {
      throw metaFailure(502, 'META_ADS_ACCOUNTS_FAILED', 'Meta could not list your ad accounts', err, token);
    }
    const allowed = new Set(allowedAccounts());
    const choices = new Set(conn.choices.map((c) => c.id));
    const accounts = found.map((a) => ({
      id: a.id,
      name: a.name,
      currency: a.currency,
      status: a.accountStatus,
      statusLabel: a.accountStatusLabel,
      authorized: allowed.has(a.id),
      selected: conn.accountId === a.id,
      // only an allowed account that Meta confirmed at login can be chosen, and only while none is chosen
      selectable: allowed.has(a.id) && choices.has(a.id) && !conn.accountId,
    }));
    return { accounts, fetchedAt: new Date(), allowlistSize: allowed.size };
  },

  async selectAccount(organizationId: string, accountId: unknown) {
    const list = allowedAccounts();
    // with real Meta the allowlist always decides; the simulated login has no list unless a test sets one
    const refused = typeof accountId !== 'string' || (live() ? !list.includes(accountId) : list.length > 0 && !list.includes(accountId));
    if (refused) {
      throw new AppError(403, 'AD_ACCOUNT_NOT_AUTHORIZED', 'That ad account is not authorized for RealCRM. Only allowlisted ad accounts can be selected.');
    }
    const conn = await MetaAdsConnection.findOne({ organizationId });
    const chosen = conn?.choices.find((c) => c.id === accountId);
    if (!chosen) throw new AppError(404, 'SELECTION_EXPIRED', 'That ad account is not one of the choices. Connect again.');
    await claim(organizationId, chosen);
    return this.status(organizationId);
  },

  async disconnect(organizationId: string) {
    if (await Campaign.exists({ organizationId, status: 'ACTIVE' })) {
      throw new AppError(409, 'CAMPAIGNS_ACTIVE', 'Pause the running campaigns first. Without this connection they cannot be stopped from here.');
    }
    await Campaign.updateMany({ organizationId }, { $set: { autoActivate: false } });
    await MetaAdsConnection.deleteOne({ organizationId });
    return this.status(organizationId);
  },

  /** The token and account for one client's ads calls */
  async access(organizationId: string) {
    const conn = await MetaAdsConnection.findOne({ organizationId }).select('+accessToken');
    if (!live()) return { accessToken: 'SIMULATED', adAccountId: conn?.accountId || 'act_mock_9001' };
    if (!conn?.accountId || (conn.tokenExpiresAt && conn.tokenExpiresAt < new Date())) {
      throw new AppError(422, 'AD_ACCOUNT_NOT_CONNECTED', 'Connect your Meta Ads account again');
    }
    if (conn.reconnectRequired) {
      throw new AppError(422, 'ADS_RECONNECT_REQUIRED', 'Meta no longer accepts the saved ads login, or an ads permission is missing. Reconnect Ads.');
    }
    if (!allowedAccounts().includes(conn.accountId)) {
      throw new AppError(403, 'META_ADS_DISABLED', 'This ad account is not allowed on this server');
    }
    return { accessToken: decryptTokenWithFallback(conn.accessToken), adAccountId: conn.accountId };
  },
};
