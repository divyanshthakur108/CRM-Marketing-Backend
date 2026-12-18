import { createHmac } from 'crypto';
import {
  IMetaAdapter,
  IMetaPostParams,
  IMetaPostResult,
  IMetaCampaignParams,
  IMetaAdSetParams,
  IMetaAdCreativeParams,
  IMetaAdParams,
  IMetaAdImageParams,
  IMetaObjectStatus,
  IMetaExchangeResult,
  IMetaTokenInfo,
} from './meta.adapter.interface.js';
import { logger } from '../../../config/logger.js';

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
      'pages_show_list,pages_manage_posts,pages_read_engagement,ads_management,ads_read,leads_retrieval'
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
    const body = (await res.json()) as { data?: { is_valid?: boolean; expires_at?: number; scopes?: string[] }; error?: MetaApiError };
    if (!res.ok || body.error || !body.data) throw new Error(body.error?.message || 'Facebook could not check the token');
    const exp = body.data.expires_at;
    return {
      isValid: Boolean(body.data.is_valid),
      // Meta's reference does not say what 0 means; treat it as "no expiry date reported"
      expiresAt: typeof exp === 'number' && exp > 0 ? new Date(exp * 1000) : undefined,
      scopes: body.data.scopes ?? [],
    };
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
      };
    } catch (err: unknown) {
      logger.error({ err }, 'RealMetaAdapter OAuth exchange error');
      throw err;
    }
  }

  async publishOrganicPost(params: IMetaPostParams): Promise<IMetaPostResult> {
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

  /** Meta's "appsecret_proof": shows the call comes from this app (Graph API, secure requests) */
  private proof(accessToken: string): Record<string, string> {
    const secret = process.env.META_APP_SECRET;
    return secret ? { appsecret_proof: createHmac('sha256', secret).update(accessToken).digest('hex') } : {};
  }

  /** Ads writes: form fields in the body, so the token never appears in an address */
  private async adsPost<T>(path: string, accessToken: string, fields: Record<string, unknown>, headers: Record<string, string> = {}): Promise<T> {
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
    if (!res.ok || data.error) throw new Error(data.error?.message || `Meta rejected the request (${res.status})`);
    return data;
  }

  private async adsGet<T>(path: string, accessToken: string, query: Record<string, string>): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${path}?${new URLSearchParams({ ...query, ...this.proof(accessToken) }).toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = (await res.json()) as T & { error?: MetaApiError };
    if (!res.ok || data.error) throw new Error(data.error?.message || `Meta rejected the request (${res.status})`);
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

  async uploadAdImage(params: IMetaAdImageParams): Promise<{ imageHash: string }> {
    if (!params.bytes?.length) throw new Error('There is no image file to upload');
    const data = await this.adsPost<{ images?: Record<string, { hash?: string }> }>(`${params.adAccountId}/adimages`, params.accessToken, {
      bytes: params.bytes.toString('base64'),
      name: params.filename,
    });
    const hash = Object.values(data.images || {})[0]?.hash;
    if (!hash) throw new Error('Meta did not return an image hash');
    return { imageHash: hash };
  }

  async createAdCreative(params: IMetaAdCreativeParams): Promise<{ creativeId: string }> {
    const data = await this.adsPost<{ id?: string }>(`${params.adAccountId}/adcreatives`, params.accessToken, {
      name: params.name,
      object_story_spec: {
        page_id: params.pageId,
        link_data: {
          message: params.message,
          link: params.link,
          name: params.headline || params.name,
          image_hash: params.imageHash,
          call_to_action: {
            type: params.callToAction,
            ...(params.leadFormId ? { value: { lead_gen_form_id: params.leadFormId } } : {}),
          },
        },
      },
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
