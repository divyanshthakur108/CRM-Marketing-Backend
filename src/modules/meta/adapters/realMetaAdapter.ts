import {
  IMetaAdapter,
  IMetaPostParams,
  IMetaPostResult,
  IMetaCampaignParams,
  IMetaAdSetParams,
  IMetaAdCreativeParams,
  IMetaAdParams,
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

  async createCampaign(params: IMetaCampaignParams): Promise<{ campaignId: string }> {
    const url = `${this.baseUrl}/${params.adAccountId}/campaigns`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: params.name,
        objective: params.objective,
        special_ad_categories: params.specialAdCategories,
        status: params.status,
      }),
    });

    const data = (await res.json()) as MetaEntityResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error?.message || 'Meta API create campaign failed');
    }

    return { campaignId: data.id || '' };
  }

  async createAdSet(params: IMetaAdSetParams): Promise<{ adSetId: string }> {
    const url = `${this.baseUrl}/${params.adAccountId}/adsets`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: params.name,
        campaign_id: params.campaignId,
        daily_budget: params.dailyBudget * 100, // Meta requires budget in subunits (paise / cents)
        billing_event: params.billingEvent || 'IMPRESSIONS',
        optimization_goal: params.optimizationGoal || 'LEAD_GENERATION',
        targeting: params.targeting,
        status: params.status,
      }),
    });

    const data = (await res.json()) as MetaEntityResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error?.message || 'Meta API create ad set failed');
    }

    return { adSetId: data.id || '' };
  }

  async createAdCreative(params: IMetaAdCreativeParams): Promise<{ creativeId: string }> {
    const url = `${this.baseUrl}/${params.adAccountId}/adcreatives`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: params.name,
        object_story_spec: {
          page_id: params.pageId,
          link_data: {
            message: params.message,
            link: params.imageUrl || 'https://realcrm.in',
            image_hash: params.imageUrl,
            name: params.headline || params.name,
            call_to_action: {
              type: params.callToAction || 'LEARN_MORE',
            },
          },
        },
      }),
    });

    const data = (await res.json()) as MetaEntityResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error?.message || 'Meta API create ad creative failed');
    }

    return { creativeId: data.id || '' };
  }

  async createAd(params: IMetaAdParams): Promise<{ adId: string }> {
    const url = `${this.baseUrl}/${params.adAccountId}/ads`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: params.name,
        adset_id: params.adSetId,
        creative: { creative_id: params.creativeId },
        status: params.status,
      }),
    });

    const data = (await res.json()) as MetaEntityResponse;
    if (!res.ok || data.error) {
      throw new Error(data.error?.message || 'Meta API create ad failed');
    }

    return { adId: data.id || '' };
  }
}

export const realMetaAdapter = new RealMetaAdapter();
