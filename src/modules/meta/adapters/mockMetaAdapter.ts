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
import { MetaAdsError } from './metaAdsError.js';
import { adAccountStatusLabel } from '../adAccountStatus.js';

export class MockMetaAdapter implements IMetaAdapter {
  private idCounter = 1000;
  public simulateFailureOnStep: 'CAMPAIGN' | 'AD_SET' | 'CREATIVE' | 'AD' | 'ORGANIC' | 'STATUS' | null = null;
  public simulatedErrorMessage: string = 'Simulated Meta API 504 Gateway Timeout';

  // Call tracking for assertions in tests
  public calls = {
    campaign: 0,
    adSet: 0,
    creative: 0,
    ad: 0,
    organic: 0,
  };

  public resetCallCounts(): void {
    this.sent = [];
    this.statuses.clear();
    this.insights.clear();
    this.calls = {
      campaign: 0,
      adSet: 0,
      creative: 0,
      ad: 0,
      organic: 0,
    };
    this.simulateFailureOnStep = null;
    this.resetAds();
    this.browseCalls = [];
    this.photoPosts = [];
    this.simulatePhotoFailure = null;
  }

  public setSimulatedFailure(
    step: 'CAMPAIGN' | 'AD_SET' | 'CREATIVE' | 'AD' | 'ORGANIC' | 'STATUS' | null,
    errorMessage: string = 'Simulated Meta API 504 Gateway Timeout'
  ): void {
    this.simulateFailureOnStep = step;
    this.simulatedErrorMessage = errorMessage;
  }

  /** Test hook: how many Pages the simulated login returns (default 1) */
  simulatedPageCount = 1;

  /** Simulated: the same made-up Instagram account every simulated login shows. Nothing goes to Facebook. */
  async getLinkedInstagram(_pageId: string, _pageAccessToken: string): Promise<IMetaLinkedInstagram | null> {
    return { id: 'mock_ig_501', username: 'apex_developments' };
  }

  async inspectToken(_token: string): Promise<IMetaTokenInfo> {
    return { isValid: true, scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'] };
  }

  async getAuthorizationUrl(state: string): Promise<string> {
    return `https://www.facebook.com/v19.0/dialog/oauth?client_id=mock_meta_app_id&redirect_uri=http%3A%2F%2Flocalhost%3A5173%2Fconnections%2Fcallback&state=${encodeURIComponent(
      state
    )}&scope=pages_manage_posts,pages_read_engagement,ads_management,leads_retrieval`;
  }

  async exchangeCodeForTokens(code: string): Promise<IMetaExchangeResult> {
    if (!code) {
      throw new Error('OAuth authorization code is required for token exchange');
    }

    const tokenSuffix = Math.random().toString(36).substring(2, 10);
    return {
      accessToken: `EAAB_MOCK_USER_TOKEN_${tokenSuffix}`,
      tokenExpiry: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000), // 60 days
      pages: Array.from({ length: Math.max(1, this.simulatedPageCount) }, (_v, i) => ({
        id: `mock_page_${101 + i}`,
        name: i === 0 ? 'Apex Imperial Tower Official' : `Apex Second Page ${i + 1}`,
        accessToken: `EAAB_MOCK_PAGE_TOKEN_${tokenSuffix}_${i}`,
      })),
      adAccounts: [
        {
          id: 'act_mock_9001',
          name: 'Apex Developments Ad Manager',
          currency: 'INR',
        },
      ],
      instagramAccounts: [
        {
          id: 'mock_ig_501',
          handle: '@apex_developments',
        },
      ],
      facebookUserId: 'mock_fb_user_1',
    };
  }

  async publishOrganicPost(params: IMetaPostParams): Promise<IMetaPostResult> {
    this.calls.organic++;

    if (this.simulateFailureOnStep === 'ORGANIC') {
      throw new Error(this.simulatedErrorMessage);
    }

    const postId = `mock_post_${++this.idCounter}`;
    return {
      postId,
      permalinkUrl: `https://www.facebook.com/${params.pageId}/posts/${postId}`,
    };
  }

  /** Test hook: every photo post "sent" (the token is never kept) */
  photoPosts: Array<{ pageId: string; caption: string; filename: string; mimeType: string; bytes: number; sha256: string; altText?: string; tokenPresent: boolean }> = [];
  /** Test hook: make the next photo post fail. 'definite' = Facebook said no; 'uncertain' = no answer (timeout) */
  simulatePhotoFailure: 'definite' | 'uncertain' | null = null;

  async publishPhotoPost(params: IMetaPhotoParams): Promise<IMetaPhotoResult> {
    const { createHash } = await import('crypto');
    this.photoPosts.push({
      pageId: params.pageId,
      caption: params.caption,
      filename: params.filename,
      mimeType: params.mimeType,
      bytes: params.file.length,
      sha256: createHash('sha256').update(params.file).digest('hex'),
      altText: params.altText,
      tokenPresent: Boolean(params.pageAccessToken),
    });
    if (this.simulatePhotoFailure === 'definite') {
      const { MetaPhotoError } = await import('../feed/feedErrors.js');
      throw new MetaPhotoError('Simulated Meta rejection (the photo was not accepted)', 100, undefined, 400);
    }
    if (this.simulatePhotoFailure === 'uncertain') {
      throw new Error('Simulated network timeout while uploading');
    }
    const photoId = `mock_photo_${++this.idCounter}`;
    const postId = `${params.pageId}_${photoId}`;
    return { photoId, postId, permalinkUrl: `https://www.facebook.com/${postId}` };
  }

  /** Test hook: what was sent for each step, and the state each simulated object is in */
  sent: Array<{ step: string; params: Record<string, unknown> }> = [];
  statuses = new Map<string, string>();
  insights = new Map<string, IMetaInsights>();

  async getAdsAuthorizationUrl(state: string, redirectUri: string): Promise<string> {
    return `${redirectUri}?code=mock-code&state=${encodeURIComponent(state)}`;
  }

  /**
   * Test hooks for the simulated ads login. Everything is normal (valid token, both permissions, one account) unless a test
   * changes it; resetAds() puts it back.
   */
  ads: {
    scopes: string[];
    isValid: boolean;
    longLived: boolean;
    expiresInDays: number | undefined;
    dataAccessDays: number | undefined;
    accounts: IMetaAdAccount[];
    refused: Array<{ id: string; code?: number; message: string }>;
    /** What /me/adaccounts returns; null means the connected accounts, all active */
    discovered: IMetaDiscoveredAdAccount[] | null;
    failAt: 'exchange' | 'inspect' | 'lookup' | 'discover' | 'browse' | null;
    campaigns: IMetaAdCampaignInfo[];
    adSets: IMetaAdSetInfo[];
    adList: IMetaAdInfo[];
    failMessage: string;
    failCode: number | undefined;
    failNetwork: boolean;
  } = MockMetaAdapter.freshAds();
  inspectAdsCalls = 0;

  private static freshAds() {
    return {
      scopes: ['ads_management', 'ads_read', 'public_profile'],
      isValid: true,
      longLived: true,
      expiresInDays: 60 as number | undefined,
      dataAccessDays: 90 as number | undefined,
      accounts: [{ id: 'act_mock_9001', name: 'Simulated ad account', currency: 'INR' }],
      refused: [] as Array<{ id: string; code?: number; message: string }>,
      discovered: null as IMetaDiscoveredAdAccount[] | null,
      /** What the simulated ad account already contains. Empty unless a test fills it: nothing is invented. */
      campaigns: [] as IMetaAdCampaignInfo[],
      adSets: [] as IMetaAdSetInfo[],
      adList: [] as IMetaAdInfo[],
      failAt: null as 'exchange' | 'inspect' | 'lookup' | 'discover' | 'browse' | null,
      failMessage: 'Simulated Meta ads error',
      failCode: 190 as number | undefined,
      failNetwork: false,
    };
  }

  resetAds(): void {
    this.ads = MockMetaAdapter.freshAds();
    this.inspectAdsCalls = 0;
  }

  private maybeFail(step: 'exchange' | 'inspect' | 'lookup' | 'discover' | 'browse'): void {
    if (this.ads.failAt !== step) return;
    if (this.ads.failNetwork) throw new Error('Simulated network failure');
    throw new MetaAdsError(this.ads.failMessage, this.ads.failCode);
  }

  async exchangeAdsCode(code: string): Promise<{ accessToken: string; expiresAt?: Date; facebookUserId?: string; longLived?: boolean }> {
    if (!code) throw new Error('OAuth authorization code is required');
    this.maybeFail('exchange');
    return {
      accessToken: `MOCK_ADS_TOKEN_${++this.idCounter}`,
      facebookUserId: 'mock_fb_user_1',
      longLived: this.ads.longLived,
      expiresAt: this.ads.expiresInDays === undefined ? undefined : new Date(Date.now() + this.ads.expiresInDays * 86400000),
    };
  }

  async inspectAdsToken(): Promise<IMetaAdsTokenInfo> {
    this.inspectAdsCalls += 1;
    this.maybeFail('inspect');
    return {
      isValid: this.ads.isValid,
      scopes: [...this.ads.scopes],
      expiresAt: this.ads.expiresInDays === undefined ? undefined : new Date(Date.now() + this.ads.expiresInDays * 86400000),
      dataAccessExpiresAt: this.ads.dataAccessDays === undefined ? undefined : new Date(Date.now() + this.ads.dataAccessDays * 86400000),
    };
  }

  async listAdAccounts(): Promise<IMetaAdAccount[]> {
    return [...this.ads.accounts];
  }

  /** Simulated account summary. Nothing goes to Meta. */
  async getAdAccountSummary(_accessToken: string, adAccountId: string): Promise<IMetaAdAccountSummary> {
    return {
      id: adAccountId,
      name: 'RealCRM Ad Manager',
      currency: 'INR',
      timezoneName: 'Asia/Kolkata',
      timezoneOffsetHoursUtc: 5.5,
      accountStatus: 1,
      accountStatusLabel: adAccountStatusLabel(1),
      spendCap: null,
      amountSpent: 0,
      unavailable: [],
    };
  }

  async discoverAdAccounts(): Promise<IMetaDiscoveredAdAccount[]> {
    this.maybeFail('discover');
    return (
      this.ads.discovered ??
      this.ads.accounts.map((a) => ({ ...a, accountStatus: 1, accountStatusLabel: adAccountStatusLabel(1) }))
    ).map((a) => ({ ...a }));
  }

  /** The simulated browse reads made, so tests can prove nothing else was touched */
  browseCalls: string[] = [];

  async listAdCampaigns(_token: string, adAccountId: string): Promise<IMetaAdCampaignInfo[]> {
    this.browseCalls.push(`campaigns:${adAccountId}`);
    this.maybeFail('browse');
    return this.ads.campaigns.map((c) => ({ ...c }));
  }

  async listAdSets(_token: string, campaignId: string): Promise<IMetaAdSetInfo[]> {
    this.browseCalls.push(`adsets:${campaignId}`);
    this.maybeFail('browse');
    return this.ads.adSets.filter((a) => a.campaignId === campaignId).map((a) => ({ ...a }));
  }

  async listAds(_token: string, adSetId: string): Promise<IMetaAdInfo[]> {
    this.browseCalls.push(`ads:${adSetId}`);
    this.maybeFail('browse');
    return this.ads.adList.filter((a) => a.adSetId === adSetId).map((a) => ({ ...a }));
  }

  async lookupAdAccounts(): Promise<IMetaAdAccountLookup> {
    this.maybeFail('lookup');
    return { found: [...this.ads.accounts], refused: [...this.ads.refused] };
  }

  async uploadAdVideo(): Promise<{ videoId: string }> {
    return { videoId: `mock_video_${++this.idCounter}` };
  }

  async getInsights(_accessToken: string, objectId: string): Promise<IMetaInsights> {
    return this.insights.get(objectId) || { spend: 0, impressions: 0, clicks: 0, leads: 0 };
  }

  private record(step: 'CAMPAIGN' | 'AD_SET' | 'CREATIVE' | 'AD', params: object): void {
    if (this.simulateFailureOnStep === step) {
      throw new Error(this.simulatedErrorMessage);
    }
    const rest: Record<string, unknown> = { ...(params as Record<string, unknown>) };
    delete rest.accessToken;
    this.sent.push({ step, params: rest });
  }

  private newObject(prefix: string): string {
    const id = `${prefix}_${++this.idCounter}_${Date.now().toString(36)}`;
    this.statuses.set(id, 'PAUSED');
    return id;
  }

  async createCampaign(params: IMetaCampaignParams): Promise<{ campaignId: string }> {
    this.calls.campaign++;
    this.record('CAMPAIGN', params);
    return { campaignId: this.newObject('mock_camp') };
  }

  async createAdSet(params: IMetaAdSetParams): Promise<{ adSetId: string }> {
    this.calls.adSet++;
    this.record('AD_SET', params);
    return { adSetId: this.newObject('mock_adset') };
  }

  async uploadAdImage(_params: IMetaAdImageParams): Promise<{ imageHash: string; url: string }> {
    const imageHash = `mock_hash_${++this.idCounter}`;
    return { imageHash, url: `https://example.test/${imageHash}.jpg` };
  }

  async createAdCreative(params: IMetaAdCreativeParams): Promise<{ creativeId: string }> {
    this.calls.creative++;
    this.record('CREATIVE', params);
    return { creativeId: `mock_crea_${++this.idCounter}` };
  }

  async createAd(params: IMetaAdParams): Promise<{ adId: string }> {
    this.calls.ad++;
    this.record('AD', params);
    return { adId: this.newObject('mock_ad') };
  }

  async setObjectStatus(_accessToken: string, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void> {
    if (this.simulateFailureOnStep === 'STATUS') {
      throw new Error(this.simulatedErrorMessage);
    }
    this.statuses.set(objectId, status);
  }

  async getObjectStatus(_accessToken: string, objectId: string): Promise<IMetaObjectStatus> {
    const status = this.statuses.get(objectId) || 'PAUSED';
    return { status, effectiveStatus: status };
  }

  async searchCities(_accessToken: string, query: string) {
    return [{ key: '1017', name: query, region: 'Simulated', countryCode: 'IN' }];
  }
}

export const mockMetaAdapter = new MockMetaAdapter();
