import { createHmac } from 'crypto';
import {
  IMetaAdapter,
  IMetaPostParams,
  IMetaPostResult,
  IMetaPhotoParams,
  IMetaPhotoResult,
  IMetaCampaignParams,
  IMetaAdSetParams,
  IMetaAdCreativeParams,
  IMetaAdParams,
  IMetaAdImageParams,
  IMetaObjectStatus,
  IMetaAdAccount,
  IMetaAdsTokenInfo,
  IMetaAdAccountLookup,
  IMetaDiscoveredAdAccount,
  IMetaAdCampaignInfo,
  IMetaAdSetInfo,
  IMetaAdInfo,
  IMetaInsights,
  IMetaExchangeResult,
  IMetaTokenInfo,
  IMetaLinkedInstagram,
  IMetaAdAccountSummary,
} from './meta.adapter.interface.js';
import { logger } from '../../../config/logger.js';
import { assertOrganicPublishAllowed } from '../organicGate.js';
import { assertPublicMediaLink } from '../feed/localLink.js';
import { MetaPhotoError } from '../feed/feedErrors.js';
import { MetaAdsError } from './metaAdsError.js';
import { MetaGraphReadError } from './graphReadError.js';
import { adAccountStatusLabel } from '../adAccountStatus.js';

interface MetaApiError {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
}

interface MetaOAuthTokenResponse {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  error?: MetaApiError;
}

interface MetaPageItem {
  id: string;
  name: string;
  access_token: string;
}

interface MetaAccountsResponse {
  data?: MetaPageItem[];
  error?: MetaApiError;
}

interface MetaAdAccountItem {
  id?: string;
  account_id?: string;
  name?: string;
  currency?: string;
}

interface MetaAdAccountsResponse {
  data?: MetaAdAccountItem[];
  error?: MetaApiError;
}

interface MetaEntityResponse {
  id?: string;
  error?: MetaApiError;
}

/**
 * Real Meta Graph API Adapter.
 *
 * IMPORTANT & HONEST NOTICE:
 * Live Meta Marketing API publishing requires:
 * 1. Meta Developer App in "Live" mode.
 * 2. Passed Meta App Review for: pages_manage_posts, pages_read_engagement, ads_management, ads_read, leads_retrieval.
 * 3. Verified Meta Business Manager (Tier 1/2).
 * 4. System User Access Token with assigned Ad Account and Page assets.
 *
 * For development, simulation, and CI testing without approved Meta credentials,
 * use MockMetaAdapter (META_ADAPTER=mock).
 */
/** Meta's money fields are in the currency's smallest unit. Currencies with no decimals are not divided. (Assumption from Meta's currency table.) */
const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'PYG', 'UGX', 'XAF', 'XOF', 'XPF']);
export const minorUnitDivisor = (currency?: string): number => (currency && ZERO_DECIMAL.has(currency.toUpperCase()) ? 1 : 100);

export class RealMetaAdapter implements IMetaAdapter {
  private apiVersion = process.env.META_GRAPH_VERSION || 'v27.0';
  private baseUrl = `https://graph.facebook.com/${this.apiVersion}`;

  async getAuthorizationUrl(state: string): Promise<string> {
    const appId = process.env.META_APP_ID || '';
    const redirectUri = encodeURIComponent(
      process.env.META_REDIRECT_URI || 'http://localhost:5173/connections/callback'
    );
    const base = `https://www.facebook.com/${this.apiVersion}/dialog/oauth?client_id=${appId}&redirect_uri=${redirectUri}&state=${encodeURIComponent(
      state
    )}`;
    // Facebook Login for Business: a Configuration ID replaces the scope list (the permissions live in the configuration)
    const configId = (process.env.META_LOGIN_CONFIG_ID || '').trim();
    if (configId) {
      const systemUser = /^(1|true|on)$/i.test(process.env.META_LOGIN_CONFIG_SYSTEM_USER || '');
      return `${base}&config_id=${encodeURIComponent(configId)}&response_type=code${systemUser ? '&override_default_response_type=true' : ''}`;
    }
    const scope = encodeURIComponent(
      'pages_show_list,pages_manage_posts,pages_read_engagement,ads_management,leads_retrieval'
    );
    return `${base}&scope=${scope}`;
  }

  async inspectToken(token: string): Promise<IMetaTokenInfo> {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) throw new Error('Meta App ID and App Secret must be configured to check a token.');
    // The app access token is "appId|appSecret"; it goes in a header, never in the address
    const res = await fetch(`${this.baseUrl.replace(/\/v[\d.]+$/, '')}/debug_token?${new URLSearchParams({ input_token: token }).toString()}`, {
      headers: { Authorization: `Bearer ${appId}|${appSecret}` },
    });
    const body = (await res.json()) as { data?: { is_valid?: boolean; expires_at?: number; scopes?: string[]; profile_id?: string }; error?: MetaApiError };
    if (!res.ok || body.error || !body.data) throw new Error(body.error?.message || 'Facebook could not check the token');
    const exp = body.data.expires_at;
    return {
      profileId: body.data.profile_id ? String(body.data.profile_id) : undefined,
      isValid: Boolean(body.data.is_valid),
      // Meta's reference does not say what 0 means; treat it as "no expiry date reported"
      expiresAt: typeof exp === 'number' && exp > 0 ? new Date(exp * 1000) : undefined,
      scopes: body.data.scopes ?? [],
    };
  }

  /** GET /{page-id}?fields=instagram_business_account{id,username}. Read-only; the token goes in a header, never in the address. */
  async getLinkedInstagram(pageId: string, pageAccessToken: string): Promise<IMetaLinkedInstagram | null> {
    if (!/^\d{5,25}$/.test(pageId)) throw new MetaGraphReadError('The Page id is not a valid Facebook Page id');
    const query = new URLSearchParams({ fields: 'instagram_business_account{id,username}', ...this.proof(pageAccessToken) });
    const res = await fetch(`${this.baseUrl}/${pageId}?${query.toString()}`, { headers: { Authorization: `Bearer ${pageAccessToken}` } });
    const body = (await res.json()) as { instagram_business_account?: { id?: string; username?: string }; error?: MetaApiError };
    if (!res.ok || body.error) throw new MetaGraphReadError(body.error?.message || `Facebook answered ${res.status}`, body.error?.code, body.error?.error_subcode);
    const ig = body.instagram_business_account;
    if (!ig?.id) return null;
    return { id: String(ig.id), username: String(ig.username || '') };
  }

  async exchangeCodeForTokens(code: string): Promise<IMetaExchangeResult> {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    const redirectUri = process.env.META_REDIRECT_URI || 'http://localhost:5173/connections/callback';

    if (!appId || !appSecret) {
      throw new Error(
        'Meta App ID and App Secret must be configured in environment for live OAuth exchange. Set META_ADAPTER=mock for development/simulation.'
      );
    }

    try {
      // The app secret goes in the POST body, never in a URL (URLs end up in logs)
      const res = await fetch(`${this.baseUrl}/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }).toString(),
      });
      const data = (await res.json()) as MetaOAuthTokenResponse;

      if (!res.ok || data.error) {
        throw new Error(data.error?.message || 'Meta OAuth token exchange failed');
      }

      let userAccessToken = data.access_token;
      if (!userAccessToken) {
        throw new Error('Meta OAuth exchange did not return an access token');
      }

      // Long-lived exchange (Meta: grant_type=fb_exchange_token). Page tokens fetched with a long-lived user token
      // have no expiry date. A system-user (business) token cannot be exchanged, so a refusal keeps the original.
      try {
        const longRes = await fetch(`${this.baseUrl}/oauth/access_token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'fb_exchange_token',
            client_id: appId,
            client_secret: appSecret,
            fb_exchange_token: userAccessToken,
          }).toString(),
        });
        const longData = (await longRes.json()) as MetaOAuthTokenResponse;
        if (longRes.ok && !longData.error && longData.access_token) {
          userAccessToken = longData.access_token;
        } else {
          logger.warn({ code: longData.error?.code }, 'Long-lived token exchange was not accepted; using the original token');
        }
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : 'unknown' }, 'Long-lived token exchange failed; using the original token');
      }

      // Remember only WHO connected (the app-scoped user ID), so a deletion request from Facebook can find this connection
      const facebookUserId = await this.fetchUserId(userAccessToken);

      // Fetch accounts (Pages)
      const accountsRes = await fetch(`${this.baseUrl}/me/accounts`, {
        headers: { Authorization: `Bearer ${userAccessToken}` },
      });
      const accountsData = (await accountsRes.json()) as MetaAccountsResponse;
      const pages = (accountsData.data || []).map((p: MetaPageItem) => ({
        id: p.id,
        name: p.name,
        accessToken: p.access_token,
      }));

      // Fetch Ad Accounts
      const adAccountsRes = await fetch(`${this.baseUrl}/me/adaccounts?fields=name,account_id,currency`, {
        headers: { Authorization: `Bearer ${userAccessToken}` },
      });
      const adAccountsData = (await adAccountsRes.json()) as MetaAdAccountsResponse;
      const adAccounts = (adAccountsData.data || []).map((a: MetaAdAccountItem) => ({
        id: a.id || `act_${a.account_id}`,
        name: a.name || 'Meta Ad Account',
        currency: a.currency || 'INR',
      }));

      return {
        accessToken: userAccessToken,
        // No guessed expiry: the real one is read from Facebook for the chosen Page token (inspectToken)
        tokenExpiry: undefined,
        pages,
        adAccounts,
        instagramAccounts: [],
        facebookUserId,
      };
    } catch (err: unknown) {
      logger.error({ err }, 'RealMetaAdapter OAuth exchange error');
      throw err;
    }
  }

  /**
   * The app-scoped ID of the person behind a user token (GET /me?fields=id). ID only: no name or email is requested.
   * The token goes in a header. A failure is not fatal (the connection still works) but the person could not be
   * matched to a later deletion request, so it is logged without any token.
   */
  private async fetchUserId(userToken: string): Promise<string | undefined> {
    try {
      const res = await fetch(`${this.baseUrl}/me?fields=id`, { headers: { Authorization: `Bearer ${userToken}` } });
      const body = (await res.json()) as { id?: unknown; error?: MetaApiError };
      if (res.ok && !body.error && typeof body.id === 'string' && body.id) return body.id;
      logger.warn({ httpStatus: res.status, metaCode: body.error?.code }, 'Could not read the Facebook user ID of the person who connected');
    } catch (err) {
      logger.warn({ reason: err instanceof Error ? err.name : 'unknown' }, 'Could not read the Facebook user ID of the person who connected');
    }
    return undefined;
  }

  async publishOrganicPost(params: IMetaPostParams): Promise<IMetaPostResult> {
    // Last line of defence: even a caller that skips the service cannot post to a Page that is not allowed
    assertOrganicPublishAllowed(params.pageId);
    // Facebook cannot open an address on this server: refuse instead of posting a broken picture
    assertPublicMediaLink(params.mediaUrl);
    const url = `${this.baseUrl}/${params.pageId}/feed`;
    const body: Record<string, string> = {
      message: params.message,
      access_token: params.pageAccessToken,
    };
    if (params.mediaUrl) {
      body.link = params.mediaUrl;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const data = (await res.json()) as MetaEntityResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error?.message || 'Failed to publish organic post to Facebook Page');
    }

    return {
      postId: data.id || '',
      permalinkUrl: `https://www.facebook.com/${params.pageId}/posts/${data.id}`,
    };
  }

  /**
   * One photo with its caption: POST /{page-id}/photos as multipart (`source` = the file, `caption`, `published=true`).
   * The Page token goes in the Authorization header, never in the address. Facebook never fetches a URL of ours.
   * A clear Facebook rejection throws MetaPhotoError (with Meta's code); anything else (timeout, dropped connection, 5xx)
   * is an UNCERTAIN result that the caller must not retry by itself.
   */
  async publishPhotoPost(params: IMetaPhotoParams): Promise<IMetaPhotoResult> {
    // Last line of defence: even a caller that skips the service cannot post to a Page that is not allowed
    assertOrganicPublishAllowed(params.pageId);
    const form = new FormData();
    form.append('source', new Blob([new Uint8Array(params.file)], { type: params.mimeType }), params.filename);
    form.append('caption', params.caption);
    form.append('published', 'true');
    if (params.altText) form.append('alt_text_custom', params.altText);
    for (const [k, v] of Object.entries(this.proof(params.pageAccessToken))) form.append(k, v);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/${params.pageId}/photos`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${params.pageAccessToken}` },
        body: form,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    let data: { id?: string; post_id?: string; error?: MetaApiError } = {};
    try {
      data = (await res.json()) as typeof data;
    } catch {
      // an unreadable answer: the post may or may not exist
      throw new Error(`Facebook answered ${res.status} with a body that could not be read`);
    }
    if (!res.ok || data.error) {
      throw new MetaPhotoError(data.error?.message || 'Facebook did not accept the photo', data.error?.code, data.error?.error_subcode, res.status);
    }
    if (!data.id && !data.post_id) throw new Error('Facebook accepted the request but returned no id');
    const photoId = String(data.id || data.post_id);
    const postId = String(data.post_id || data.id);
    return { photoId, postId, permalinkUrl: `https://www.facebook.com/${postId}` };
  }

  /** Meta's "appsecret_proof": shows the call comes from this app (Graph API, secure requests) */
  private proof(accessToken: string): Record<string, string> {
    const secret = process.env.META_APP_SECRET;
    return secret ? { appsecret_proof: createHmac('sha256', secret).update(accessToken).digest('hex') } : {};
  }

  /** Ads writes: form fields in the body, so the token never appears in an address */
  /** Everything that creates, changes or starts an ad passes here. Off unless switched on by itself. */
  private assertAdsWritesAllowed() {
    if (!/^(1|true|on)$/i.test(process.env.META_ADS_WRITES_ENABLED || '')) {
      throw new Error('Advertising writes are blocked on this server (META_ADS_WRITES_ENABLED is not true)');
    }
  }

  private async adsPost<T>(path: string, accessToken: string, fields: Record<string, unknown>, headers: Record<string, string> = {}): Promise<T> {
    // pausing only ever stops spending, so it is let through
    if (fields.status !== 'PAUSED' || Object.keys(fields).length > 1) this.assertAdsWritesAllowed();
    const form = new URLSearchParams({ access_token: accessToken, ...this.proof(accessToken) });
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) form.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    const res = await fetch(`${this.baseUrl}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: form.toString(),
    });
    const data = (await res.json()) as T & { error?: MetaApiError };
    if (!res.ok || data.error) throw new MetaAdsError(data.error?.message || `Meta rejected the request (${res.status})`, data.error?.code, data.error?.error_subcode);
    return data;
  }

  private async adsGet<T>(path: string, accessToken: string, query: Record<string, string>): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${path}?${new URLSearchParams({ ...query, ...this.proof(accessToken) }).toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = (await res.json()) as T & { error?: MetaApiError };
    if (!res.ok || data.error) throw new MetaAdsError(data.error?.message || `Meta rejected the request (${res.status})`, data.error?.code, data.error?.error_subcode);
    return data;
  }

  private requireId(data: { id?: string }, what: string): string {
    if (!data.id) throw new Error(`Meta did not return an id for the ${what}`);
    return data.id;
  }

  async createCampaign(params: IMetaCampaignParams): Promise<{ campaignId: string }> {
    const data = await this.adsPost<{ id?: string }>(
      `${params.adAccountId}/campaigns`,
      params.accessToken,
      {
        name: params.name,
        objective: params.objective,
        status: params.status,
        buying_type: 'AUCTION',
        special_ad_categories: params.specialAdCategories,
        special_ad_category_country: params.countries,
        // the budget sits on the ad set, so Meta requires this to be stated
        is_adset_budget_sharing_enabled: 'false',
      },
      { 'X-Client-Idempotent-Key': params.idempotencyKey }
    );
    return { campaignId: this.requireId(data, 'campaign') };
  }

  async createAdSet(params: IMetaAdSetParams): Promise<{ adSetId: string }> {
    const geo = params.cities.length
      ? { cities: params.cities.map((c) => ({ key: c.key, radius: c.radiusKm, distance_unit: 'kilometer' })) }
      : { countries: params.countries };
    const data = await this.adsPost<{ id?: string }>(`${params.adAccountId}/adsets`, params.accessToken, {
      name: params.name,
      campaign_id: params.campaignId,
      daily_budget: String(Math.round(params.dailyBudget * 100)), // minor unit (paise / cents)
      start_time: params.startTime,
      end_time: params.endTime,
      billing_event: params.billingEvent,
      optimization_goal: params.optimizationGoal,
      destination_type: params.destinationType,
      promoted_object: params.destinationType === 'WEBSITE' ? undefined : { page_id: params.pageId },
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      // housing ads: location only; no age, gender, interest or automatic audience widening
      targeting: { geo_locations: geo, targeting_automation: { advantage_audience: 0 } },
      status: params.status,
    });
    return { adSetId: this.requireId(data, 'ad set') };
  }

  /** The ads login has its own Facebook Login for Business configuration; the Page login is not touched */
  async getAdsAuthorizationUrl(state: string, redirectUri: string): Promise<string> {
    const appId = process.env.META_APP_ID;
    const configId = (process.env.META_ADS_LOGIN_CONFIG_ID || '').trim();
    if (!appId || !configId) throw new Error('META_APP_ID and META_ADS_LOGIN_CONFIG_ID must be set for the ads login');
    const systemUser = /^(1|true|on)$/i.test(process.env.META_ADS_LOGIN_CONFIG_SYSTEM_USER || '');
    const query = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, config_id: configId, response_type: 'code' });
    if (systemUser) query.set('override_default_response_type', 'true');
    return `https://www.facebook.com/${this.apiVersion}/dialog/oauth?${query.toString()}`;
  }

  async exchangeAdsCode(code: string, redirectUri: string): Promise<{ accessToken: string; expiresAt?: Date; facebookUserId?: string; longLived?: boolean }> {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) throw new Error('Meta App ID and App Secret must be configured');
    const res = await fetch(`${this.baseUrl}/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }).toString(),
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: number; error?: MetaApiError };
    if (!res.ok || data.error || !data.access_token) {
      throw new MetaAdsError(data.error?.message || 'Meta ads login failed', data.error?.code, data.error?.error_subcode);
    }
    let accessToken = data.access_token;
    let expiresIn = data.expires_in;
    let longLived = false;
    // Long-lived exchange (Meta: grant_type=fb_exchange_token), so the connection lasts about 60 days instead of about 2 hours.
    // A refusal is not fatal (a system-user token cannot be exchanged): the original token is kept and `longLived` says so.
    try {
      const longRes = await fetch(`${this.baseUrl}/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: accessToken }).toString(),
      });
      const longData = (await longRes.json()) as MetaOAuthTokenResponse & { error?: MetaApiError };
      if (longRes.ok && !longData.error && longData.access_token) {
        accessToken = longData.access_token;
        expiresIn = longData.expires_in;
        longLived = true;
      } else {
        logger.warn({ code: longData.error?.code, subcode: longData.error?.error_subcode }, 'Ads long-lived token exchange was not accepted; using the original token');
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : 'unknown' }, 'Ads long-lived token exchange failed; using the original token');
    }
    return {
      accessToken,
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : undefined,
      facebookUserId: await this.fetchUserId(accessToken),
      longLived,
    };
  }

  /** Meta's own answer about the ads token (debug_token). The app secret goes in a header, never in the address. */
  async inspectAdsToken(accessToken: string): Promise<IMetaAdsTokenInfo> {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) throw new Error('Meta App ID and App Secret must be configured to check a token.');
    const res = await fetch(`${this.baseUrl.replace(/\/v[\d.]+$/, '')}/debug_token?${new URLSearchParams({ input_token: accessToken }).toString()}`, {
      headers: { Authorization: `Bearer ${appId}|${appSecret}` },
    });
    const body = (await res.json()) as {
      data?: { is_valid?: boolean; expires_at?: number; data_access_expires_at?: number; scopes?: string[]; error?: MetaApiError };
      error?: MetaApiError;
    };
    if (body.error || !body.data) {
      throw new MetaAdsError(body.error?.message || `Meta could not check the token (${res.status})`, body.error?.code, body.error?.error_subcode);
    }
    const seconds = (n: unknown) => (typeof n === 'number' && n > 0 ? new Date(n * 1000) : undefined);
    return {
      isValid: Boolean(body.data.is_valid),
      // Meta's reference does not say what 0 means; it is treated as "no date reported"
      expiresAt: seconds(body.data.expires_at),
      dataAccessExpiresAt: seconds(body.data.data_access_expires_at),
      scopes: body.data.scopes ?? [],
    };
  }

  /** Asks for each allowed account by its id; one the login was not granted is left out */
  async listAdAccounts(accessToken: string, allowed: string[]): Promise<IMetaAdAccount[]> {
    const found: IMetaAdAccount[] = [];
    for (const id of allowed) {
      try {
        const data = await this.adsGet<{ name?: string; currency?: string }>(id, accessToken, { fields: 'name,currency' });
        found.push({ id, name: data.name || id, currency: data.currency || 'INR' });
      } catch {
        // not granted to this login
      }
    }
    return found;
  }

  /** GET /me/adaccounts: a read-only list of every ad account this person can reach. Follows Meta's paging, up to 500 accounts. */
  /** Reads every page of an edge (up to 1,000 objects); only reads, so it can not change or spend anything */
  private async readAll<T>(path: string, accessToken: string, fields: string): Promise<T[]> {
    type Page = { data?: T[]; paging?: { cursors?: { after?: string }; next?: string } };
    const out: T[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const body = await this.adsGet<Page>(path, accessToken, { fields, limit: '100', ...(after ? { after } : {}) });
      out.push(...(body.data ?? []));
      after = body.paging?.next ? body.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return out;
  }

  /** Meta sends budgets as text in the smallest currency unit (paise, cents) */
  private major(v: unknown): number | undefined {
    const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n / 100 : undefined;
  }

  async listAdCampaigns(accessToken: string, adAccountId: string): Promise<IMetaAdCampaignInfo[]> {
    const rows = await this.readAll<Record<string, string | undefined>>(`${adAccountId}/campaigns`, accessToken, 'name,objective,status,effective_status,daily_budget,lifetime_budget,start_time,stop_time');
    return rows.filter((c) => c.id).map((c) => ({
      id: c.id as string,
      name: c.name || (c.id as string),
      objective: c.objective,
      status: c.status,
      effectiveStatus: c.effective_status,
      dailyBudget: this.major(c.daily_budget),
      lifetimeBudget: this.major(c.lifetime_budget),
      startTime: c.start_time,
      stopTime: c.stop_time,
    }));
  }

  async listAdSets(accessToken: string, campaignId: string): Promise<IMetaAdSetInfo[]> {
    type Targeting = {
      geo_locations?: { countries?: string[]; cities?: Array<{ name?: string }> };
      age_min?: number;
      age_max?: number;
      genders?: number[];
      interests?: Array<{ name?: string }>;
      custom_audiences?: unknown[];
      publisher_platforms?: string[];
      facebook_positions?: string[];
      instagram_positions?: string[];
    };
    const rows = await this.readAll<Record<string, unknown> & { id?: string; targeting?: Targeting }>(
      `${campaignId}/adsets`,
      accessToken,
      'name,campaign_id,status,effective_status,optimization_goal,billing_event,daily_budget,lifetime_budget,start_time,end_time,targeting'
    );
    const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
    return rows.filter((a) => a.id).map((a) => {
      const t = a.targeting ?? {};
      const platforms = t.publisher_platforms ?? [];
      const gender = (g: number) => (g === 1 ? 'Men' : g === 2 ? 'Women' : 'All');
      return {
        id: a.id as string,
        campaignId: text(a.campaign_id) || campaignId,
        name: text(a.name) || (a.id as string),
        status: text(a.status),
        effectiveStatus: text(a.effective_status),
        optimizationGoal: text(a.optimization_goal),
        billingEvent: text(a.billing_event),
        dailyBudget: this.major(a.daily_budget),
        lifetimeBudget: this.major(a.lifetime_budget),
        startTime: text(a.start_time),
        endTime: text(a.end_time),
        // with no platforms listed Meta chooses placements itself ("Advantage+ placements")
        placements: { automatic: platforms.length === 0, platforms, facebookPositions: t.facebook_positions ?? [], instagramPositions: t.instagram_positions ?? [] },
        audience: {
          countries: t.geo_locations?.countries ?? [],
          cities: (t.geo_locations?.cities ?? []).map((c) => c.name || '').filter(Boolean),
          ageMin: t.age_min,
          ageMax: t.age_max,
          genders: (t.genders ?? []).map(gender),
          interests: (t.interests ?? []).map((i) => i.name || '').filter(Boolean),
          customAudiences: t.custom_audiences?.length ?? 0,
        },
      };
    });
  }

  async listAds(accessToken: string, adSetId: string): Promise<IMetaAdInfo[]> {
    const rows = await this.readAll<Record<string, unknown> & { id?: string; creative?: { name?: string } }>(`${adSetId}/ads`, accessToken, 'name,status,effective_status,adset_id,campaign_id,creative{name}');
    const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
    return rows.filter((a) => a.id).map((a) => ({
      id: a.id as string,
      adSetId: text(a.adset_id) || adSetId,
      campaignId: text(a.campaign_id) || '',
      name: text(a.name) || (a.id as string),
      status: text(a.status),
      effectiveStatus: text(a.effective_status),
      creativeName: a.creative?.name,
    }));
  }

  /**
   * GET /act_{id}?fields=name,account_id,currency,timezone_name,timezone_offset_hours_utc,account_status,disable_reason,spend_cap,amount_spent
   * Assumptions from Meta's AdAccount reference (not verified against a live account): spend_cap and amount_spent are strings in
   * the currency's minor unit (paise, cents); spend_cap "0" means no cap is set. If Meta refuses the full field list, the basic
   * fields are read instead and the rest are reported as unavailable, with Meta's own error.
   */
  async getAdAccountSummary(accessToken: string, adAccountId: string): Promise<IMetaAdAccountSummary> {
    if (!/^act_\d{5,25}$/.test(adAccountId)) throw new MetaAdsError('The ad account id is not a valid Meta ad account id');
    type Raw = {
      name?: string; account_id?: string; currency?: string; timezone_name?: string; timezone_offset_hours_utc?: number;
      account_status?: number; disable_reason?: number; spend_cap?: string | number; amount_spent?: string | number;
    };
    const FULL = 'name,account_id,currency,timezone_name,timezone_offset_hours_utc,account_status,disable_reason,spend_cap,amount_spent';
    const BASIC = 'name,account_id,currency,account_status';
    let raw: Raw;
    let partial: IMetaAdAccountSummary['partial'];
    try {
      raw = await this.adsGet<Raw>(adAccountId, accessToken, { fields: FULL });
    } catch (err) {
      if (!(err instanceof MetaAdsError)) throw err;
      // Meta refused the full list: read the basic fields so the person still sees the account, and say why the rest is missing
      partial = { code: err.metaCode, message: err.message.split(accessToken).join('[token]').replace(/EA[A-Za-z0-9]{20,}/g, '[token]').slice(0, 300) };
      raw = await this.adsGet<Raw>(adAccountId, accessToken, { fields: BASIC });
    }
    const divisor = minorUnitDivisor(raw.currency);
    const money = (v: unknown): number | undefined => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? Math.round((n / divisor) * 100) / 100 : undefined;
    };
    const cap = money(raw.spend_cap);
    const tz = typeof raw.timezone_offset_hours_utc === 'number' ? raw.timezone_offset_hours_utc : undefined;
    const summary: IMetaAdAccountSummary = {
      id: adAccountId,
      name: raw.name || undefined,
      currency: raw.currency || undefined,
      timezoneName: raw.timezone_name || undefined,
      timezoneOffsetHoursUtc: tz,
      accountStatus: typeof raw.account_status === 'number' ? raw.account_status : undefined,
      accountStatusLabel: adAccountStatusLabel(typeof raw.account_status === 'number' ? raw.account_status : undefined),
      disableReason: typeof raw.disable_reason === 'number' ? raw.disable_reason : undefined,
      // Meta reports "0" when there is no cap
      spendCap: cap === undefined ? undefined : cap === 0 ? null : cap,
      amountSpent: money(raw.amount_spent),
      unavailable: [],
      partial,
    };
    const asked: Array<[keyof IMetaAdAccountSummary, unknown]> = [
      ['name', summary.name], ['currency', summary.currency], ['timezoneName', summary.timezoneName],
      ['accountStatus', summary.accountStatus], ['spendCap', summary.spendCap], ['amountSpent', summary.amountSpent],
    ];
    summary.unavailable = asked.filter(([, v]) => v === undefined).map(([k]) => String(k));
    return summary;
  }

  async discoverAdAccounts(accessToken: string): Promise<IMetaDiscoveredAdAccount[]> {
    type Page = {
      data?: Array<{ id?: string; account_id?: string; name?: string; currency?: string; account_status?: number }>;
      paging?: { cursors?: { after?: string }; next?: string };
    };
    const out: IMetaDiscoveredAdAccount[] = [];
    let after: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const body = await this.adsGet<Page>('me/adaccounts', accessToken, {
        fields: 'name,currency,account_status,account_id',
        limit: '100',
        ...(after ? { after } : {}),
      });
      for (const a of body.data ?? []) {
        const id = a.id || (a.account_id ? `act_${a.account_id}` : '');
        if (!id) continue;
        out.push({ id, name: a.name || id, currency: a.currency || '', accountStatus: a.account_status, accountStatusLabel: adAccountStatusLabel(a.account_status) });
      }
      after = body.paging?.next ? body.paging.cursors?.after : undefined;
      if (!after) break;
    }
    return out;
  }

  /**
   * Asks for each allowed account by its id and keeps Meta's reason for any it refuses (its message and code).
   * Only an answer from Meta counts as a refusal; a network failure is thrown, not mistaken for "no access".
   */
  async lookupAdAccounts(accessToken: string, allowed: string[]): Promise<IMetaAdAccountLookup> {
    const result: IMetaAdAccountLookup = { found: [], refused: [] };
    for (const id of allowed) {
      try {
        const data = await this.adsGet<{ name?: string; currency?: string }>(id, accessToken, { fields: 'name,currency' });
        result.found.push({ id, name: data.name || id, currency: data.currency || 'INR' });
      } catch (err) {
        if (!(err instanceof MetaAdsError)) throw err;
        result.refused.push({ id, code: err.metaCode, message: err.message });
      }
    }
    return result;
  }

  async uploadAdVideo(params: IMetaAdImageParams): Promise<{ videoId: string }> {
    this.assertAdsWritesAllowed();
    if (!params.bytes?.length) throw new Error('There is no video file to upload');
    const form = new FormData();
    const fields = { access_token: params.accessToken, ...this.proof(params.accessToken), name: params.filename };
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    form.set('source', new Blob([new Uint8Array(params.bytes)]), params.filename);
    const res = await fetch(`${this.baseUrl}/${params.adAccountId}/advideos`, { method: 'POST', body: form });
    const data = (await res.json()) as { id?: string; video_id?: string; error?: MetaApiError };
    if (!res.ok || data.error) throw new Error(data.error?.message || 'Meta rejected the video');
    const videoId = data.video_id || data.id;
    if (!videoId) throw new Error('Meta did not return a video id');
    return { videoId };
  }

  async getInsights(accessToken: string, objectId: string): Promise<IMetaInsights> {
    const data = await this.adsGet<{
      data?: Array<{ spend?: string; impressions?: string; clicks?: string; actions?: Array<{ action_type: string; value: string }> }>;
    }>(`${objectId}/insights`, accessToken, { fields: 'spend,impressions,clicks,actions', date_preset: 'maximum' });
    const row = data.data?.[0];
    return {
      spend: Number(row?.spend || 0),
      impressions: Number(row?.impressions || 0),
      clicks: Number(row?.clicks || 0),
      // "lead" is Meta's combined lead action; compare with Ads Manager on the first real campaign
      leads: Number(row?.actions?.find((x) => x.action_type === 'lead')?.value || 0),
    };
  }

  async uploadAdImage(params: IMetaAdImageParams): Promise<{ imageHash: string; url: string }> {
    if (!params.bytes?.length) throw new Error('There is no image file to upload');
    const data = await this.adsPost<{ images?: Record<string, { hash?: string; url?: string }> }>(`${params.adAccountId}/adimages`, params.accessToken, {
      bytes: params.bytes.toString('base64'),
      name: params.filename,
    });
    const image = Object.values(data.images || {})[0];
    if (!image?.hash) throw new Error('Meta did not return an image hash');
    return { imageHash: image.hash, url: image.url || '' };
  }

  async createAdCreative(params: IMetaAdCreativeParams): Promise<{ creativeId: string }> {
    const callToAction = {
      type: params.callToAction,
      value: { link: params.link, ...(params.leadFormId ? { lead_gen_form_id: params.leadFormId } : {}) },
    };
    const title = params.headline || params.name;
    const story = params.videoId
      ? {
          video_data: { video_id: params.videoId, image_url: params.imageUrl, message: params.message, title, call_to_action: callToAction },
        }
      : {
          link_data: { message: params.message, link: params.link, name: title, image_hash: params.imageHash, call_to_action: callToAction },
        };
    const data = await this.adsPost<{ id?: string }>(`${params.adAccountId}/adcreatives`, params.accessToken, {
      name: params.name,
      object_story_spec: { page_id: params.pageId, ...story },
    });
    return { creativeId: this.requireId(data, 'ad creative') };
  }

  async createAd(params: IMetaAdParams): Promise<{ adId: string }> {
    const data = await this.adsPost<{ id?: string }>(`${params.adAccountId}/ads`, params.accessToken, {
      name: params.name,
      adset_id: params.adSetId,
      creative: { creative_id: params.creativeId },
      status: params.status,
    });
    return { adId: this.requireId(data, 'ad') };
  }

  async setObjectStatus(accessToken: string, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void> {
    await this.adsPost(objectId, accessToken, { status });
  }

  async getObjectStatus(accessToken: string, objectId: string): Promise<IMetaObjectStatus> {
    const data = await this.adsGet<{ status?: string; effective_status?: string }>(objectId, accessToken, { fields: 'status,effective_status' });
    if (!data.status) throw new Error('Meta did not report a status');
    return { status: data.status, effectiveStatus: data.effective_status || data.status };
  }

  async searchCities(accessToken: string, query: string) {
    const data = await this.adsGet<{ data?: Array<{ key: string; name: string; region?: string; country_code: string }> }>('search', accessToken, {
      type: 'adgeolocation',
      location_types: '["city"]',
      q: query,
    });
    return (data.data || []).map((c) => ({ key: String(c.key), name: c.name, region: c.region, countryCode: c.country_code }));
  }
}

export const realMetaAdapter = new RealMetaAdapter();
