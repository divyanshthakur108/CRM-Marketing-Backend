/** The Meta Ads login: its own configuration, its own token, one ad account per client. */
import { MetaAdsConnection } from '../../models/MetaAdsConnection.js';
import { Campaign } from '../../models/Campaign.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';
import { encryptToken, decryptTokenWithFallback } from '../../utils/crypto.js';
import { getMetaAdapter } from '../meta/adapters/index.js';
import { signOAuthState, verifyOAuthState } from '../meta/oauthState.js';
import { assertSafeToStoreRealTokens } from '../meta/tokenSafety.js';

const live = () => env.META_ADAPTER === 'meta';
const enabled = () => /^(1|true|on)$/i.test(process.env.META_ADS_ENABLED || '');
const allowedAccounts = () =>
  (process.env.META_ADS_ALLOWED_ACCOUNT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
/** Ties the login to this client AND to ads, so a Page login cannot be finished here */
const stateKey = (organizationId: string) => `${organizationId}:ads`;

export const adsRedirectUri = () =>
  process.env.META_ADS_REDIRECT_URI ||
  (process.env.META_REDIRECT_URI || 'http://localhost:5173/connections/callback').replace(/\/callback$/, '/ads-callback');

function assertAdsLoginAllowed() {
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

export const adAccountService = {
  async status(organizationId: string) {
    const conn = await MetaAdsConnection.findOne({ organizationId });
    return {
      adapterMode: env.META_ADAPTER,
      connected: Boolean(conn?.accountId),
      account: conn?.accountId ? { id: conn.accountId, name: conn.accountName, currency: conn.currency } : null,
      choices: conn && !conn.accountId ? conn.choices.map((c) => ({ id: c.id, name: c.name, currency: c.currency })) : [],
      expiresAt: conn?.tokenExpiresAt,
    };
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
    let token: { accessToken: string; expiresAt?: Date; facebookUserId?: string };
    let accounts: Awaited<ReturnType<typeof adapter.listAdAccounts>>;
    try {
      token = await adapter.exchangeAdsCode(code, adsRedirectUri());
      accounts = await adapter.listAdAccounts(token.accessToken, allowedAccounts());
    } catch (err) {
      logger.warn({ organizationId, message: err instanceof Error ? err.message : 'unknown' }, 'Ads login failed');
      throw new AppError(502, 'META_ADS_LOGIN_FAILED', 'Facebook did not complete the ads login. Try again.');
    }
    if (!accounts.length) throw new AppError(422, 'NO_AD_ACCOUNT', 'This login was not given an allowed ad account');

    const before = await MetaAdsConnection.findOne({ organizationId });
    await MetaAdsConnection.updateOne(
      { organizationId },
      {
        $set: {
          accessToken: encryptToken(token.accessToken),
          connectedBy: userId,
          choices: accounts,
          ...(token.expiresAt ? { tokenExpiresAt: token.expiresAt } : {}),
          // ID only, so a Facebook deletion request can find this login later
          ...(token.facebookUserId ? { facebookUserId: token.facebookUserId } : {}),
        },
        $unset: { accountId: '', accountName: '', currency: '', ...(token.expiresAt ? {} : { tokenExpiresAt: '' }), ...(token.facebookUserId ? {} : { facebookUserId: '' }) },
      },
      { upsert: true }
    );
    if (accounts.length === 1) {
      try {
        await claim(organizationId, accounts[0]);
      } catch (err) {
        if (!before) await MetaAdsConnection.deleteOne({ organizationId });
        throw err;
      }
    }
    return this.status(organizationId);
  },

  async selectAccount(organizationId: string, accountId: unknown) {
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
    if (!allowedAccounts().includes(conn.accountId)) {
      throw new AppError(403, 'META_ADS_DISABLED', 'This ad account is not allowed on this server');
    }
    return { accessToken: decryptTokenWithFallback(conn.accessToken), adAccountId: conn.accountId };
  },
};
