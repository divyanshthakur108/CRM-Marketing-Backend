import { MetaAdsConnection } from '../../models/MetaAdsConnection.js';
import { AppError } from '../../utils/AppError.js';
import { decryptTokenWithFallback } from '../../utils/crypto.js';
import { getMetaAdapter } from '../meta/adapters/index.js';
import { allowedAccounts, assertAdsLoginAllowed, live, metaFailure } from './adAccountService.js';

/**
 * READ-ONLY view of what already exists in the connected ad account: campaigns, ad sets and ads.
 * Nothing here creates, changes, activates or pauses anything, and nothing costs money.
 * Every list comes from Meta (or, in simulated mode, from what a test put there): nothing is made up.
 */

/** Meta ids are digits only. Checking this keeps anything else out of the address that is asked for. */
const META_ID = /^\d{5,25}$/;
export const isMetaId = (v: unknown): v is string => typeof v === 'string' && META_ID.test(v);

async function context(organizationId: string) {
  assertAdsLoginAllowed();
  const conn = await MetaAdsConnection.findOne({ organizationId }).select('+accessToken');
  if (!conn?.accessToken) throw new AppError(422, 'AD_ACCOUNT_NOT_CONNECTED', 'Connect your Meta Ads account first.');
  if (conn.reconnectRequired || (conn.tokenExpiresAt && conn.tokenExpiresAt < new Date())) {
    throw new AppError(422, 'ADS_RECONNECT_REQUIRED', 'Meta no longer accepts the saved ads login. Reconnect Ads first.');
  }
  if (!conn.accountId) throw new AppError(422, 'AD_ACCOUNT_NOT_SELECTED', 'Choose an ad account on the Connections page first.');
  // with real Meta the allowlist always decides; the simulated login has no list unless a test sets one
  const list = allowedAccounts();
  if (live() ? !list.includes(conn.accountId) : list.length > 0 && !list.includes(conn.accountId)) {
    throw new AppError(403, 'AD_ACCOUNT_NOT_AUTHORIZED', 'The selected ad account is not authorized for RealCRM.');
  }
  let token: string;
  try {
    token = decryptTokenWithFallback(conn.accessToken);
  } catch {
    throw new AppError(422, 'ADS_RECONNECT_REQUIRED', 'The saved ads login cannot be read. Reconnect Ads.');
  }
  return { token, account: { id: conn.accountId, name: conn.accountName || conn.accountId, currency: conn.currency || 'INR' } };
}

async function read<T>(token: string, what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw metaFailure(502, 'META_ADS_BROWSE_FAILED', `Meta could not list your ${what}`, err, token);
  }
}

export const adBrowseService = {
  async campaigns(organizationId: string) {
    const { token, account } = await context(organizationId);
    const campaigns = await read(token, 'campaigns', () => getMetaAdapter().listAdCampaigns(token, account.id));
    return { account, campaigns, fetchedAt: new Date() };
  },

  async adSets(organizationId: string, campaignId: unknown) {
    if (!isMetaId(campaignId)) throw new AppError(400, 'BAD_CAMPAIGN_ID', 'Choose a campaign first.');
    const { token, account } = await context(organizationId);
    const adSets = await read(token, 'ad sets', () => getMetaAdapter().listAdSets(token, campaignId));
    return { account, campaignId, adSets, fetchedAt: new Date() };
  },

  async ads(organizationId: string, adSetId: unknown) {
    if (!isMetaId(adSetId)) throw new AppError(400, 'BAD_AD_SET_ID', 'Choose an ad set first.');
    const { token, account } = await context(organizationId);
    const ads = await read(token, 'ads', () => getMetaAdapter().listAds(token, adSetId));
    return { account, adSetId, ads, fetchedAt: new Date() };
  },

  /**
   * Asks Meta again, at the moment of saving, whether this exact ad exists inside this exact ad set
   * inside this exact campaign of the connected account, and returns the facts to store.
   * The facts come from Meta, never from the browser, so a stored link can not be forged or stale at save time.
   */
  async verifyChain(organizationId: string, ids: { campaignId: unknown; adSetId: unknown; adId: unknown }) {
    if (!isMetaId(ids.campaignId) || !isMetaId(ids.adSetId) || !isMetaId(ids.adId)) {
      throw new AppError(400, 'BAD_AD_LINK', 'Choose a campaign, an ad set and an ad.');
    }
    const { token, account } = await context(organizationId);
    const adapter = getMetaAdapter();
    const campaign = (await read(token, 'campaigns', () => adapter.listAdCampaigns(token, account.id))).find((c) => c.id === ids.campaignId);
    if (!campaign) throw new AppError(422, 'AD_CAMPAIGN_NOT_FOUND', 'That campaign is not in the connected ad account any more. Choose again.');
    const adSet = (await read(token, 'ad sets', () => adapter.listAdSets(token, campaign.id))).find((a) => a.id === ids.adSetId);
    if (!adSet) throw new AppError(422, 'AD_SET_NOT_IN_CAMPAIGN', 'That ad set does not belong to the chosen campaign. Choose again.');
    const ad = (await read(token, 'ads', () => adapter.listAds(token, adSet.id))).find((a) => a.id === ids.adId);
    if (!ad) throw new AppError(422, 'AD_NOT_IN_AD_SET', 'That ad does not belong to the chosen ad set. Choose again.');
    return { account, campaign, adSet, ad };
  },
};
