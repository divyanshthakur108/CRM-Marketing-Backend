export interface IMetaPostParams {
  pageId: string;
  pageAccessToken: string;
  message: string;
  mediaUrl?: string;
  mediaType?: 'IMAGE' | 'VIDEO' | 'CAROUSEL';
  headline?: string;
}

/** One photo for a Page feed post. The file bytes are sent directly; Facebook never fetches a URL of ours. */
export interface IMetaPhotoParams {
  pageId: string;
  pageAccessToken: string;
  /** The exact text that is posted (already includes any image-label note) */
  caption: string;
  file: Buffer;
  filename: string;
  mimeType: 'image/jpeg' | 'image/png';
  altText?: string;
}

export interface IMetaPhotoResult {
  photoId: string;
  /** The feed post's id (Meta's `post_id`; falls back to the photo id if Facebook sends none) */
  postId: string;
  permalinkUrl: string;
}

export interface IMetaPostResult {
  postId: string;
  permalinkUrl: string;
}

/** Every ads call carries the client's own token; it is never logged */
export interface IMetaAdsAuth {
  accessToken: string;
  adAccountId: string;
}

export interface IMetaCampaignParams extends IMetaAdsAuth {
  name: string;
  objective: string;
  specialAdCategories: string[];
  countries: string[];
  status: 'PAUSED';
  idempotencyKey: string;
}

export interface IMetaAdSetParams extends IMetaAdsAuth {
  campaignId: string;
  name: string;
  /** In whole currency units; the adapter converts to the minor unit */
  dailyBudget: number;
  startTime?: string;
  endTime: string;
  billingEvent: string;
  optimizationGoal: string;
  destinationType?: string;
  pageId: string;
  countries: string[];
  cities: Array<{ key: string; radiusKm: number }>;
  status: 'PAUSED';
}

export interface IMetaAdImageParams extends IMetaAdsAuth {
  filename: string;
  /** Empty in simulated mode */
  bytes?: Buffer;
}

export interface IMetaAdCreativeParams extends IMetaAdsAuth {
  name: string;
  pageId: string;
  message: string;
  /** Picture ads */
  imageHash?: string;
  /** Video ads: the uploaded video and its thumbnail */
  videoId?: string;
  imageUrl?: string;
  headline?: string;
  link: string;
  callToAction: string;
  leadFormId?: string;
}

export interface IMetaAdParams extends IMetaAdsAuth {
  adSetId: string;
  creativeId: string;
  name: string;
  status: 'PAUSED';
}

export interface IMetaAdAccount {
  id: string;
  name: string;
  currency: string;
}

export interface IMetaInsights {
  spend: number;
  impressions: number;
  clicks: number;
  leads: number;
}

export interface IMetaObjectStatus {
  status: string;
  effectiveStatus: string;
}

export interface IMetaExchangeResult {
  accessToken: string;
  tokenExpiry?: Date;
  pages: Array<{ id: string; name: string; accessToken: string }>;
  adAccounts: Array<{ id: string; name: string; currency: string }>;
  instagramAccounts: Array<{ id: string; handle: string }>;
  /** App-scoped Facebook user ID of the person who logged in (ID only). Undefined if Facebook did not return it. */
  facebookUserId?: string;
}

/** What Facebook says about one token (never contains the token itself) */
export interface IMetaTokenInfo {
  isValid: boolean;
  /** Undefined when Facebook reports no expiry date (long-lived Page tokens) */
  expiresAt?: Date;
  scopes: string[];
}

export interface IMetaAdapter {
  /** Asks Facebook whether a token is valid and when it expires (Graph debug_token) */
  inspectToken(token: string): Promise<IMetaTokenInfo>;
  getAuthorizationUrl(state: string): Promise<string>;
  exchangeCodeForTokens(code: string): Promise<IMetaExchangeResult>;
  publishOrganicPost(params: IMetaPostParams): Promise<IMetaPostResult>;
  /** Uploads one photo to the Page with its caption (multipart, token in a header). Real mode is gated like every organic post. */
  publishPhotoPost(params: IMetaPhotoParams): Promise<IMetaPhotoResult>;
  createCampaign(params: IMetaCampaignParams): Promise<{ campaignId: string }>;
  createAdSet(params: IMetaAdSetParams): Promise<{ adSetId: string }>;
  getAdsAuthorizationUrl(state: string, redirectUri: string): Promise<string>;
  exchangeAdsCode(code: string, redirectUri: string): Promise<{ accessToken: string; expiresAt?: Date; facebookUserId?: string }>;
  /** `allowed` lists the only ad accounts this server may use */
  listAdAccounts(accessToken: string, allowed: string[]): Promise<IMetaAdAccount[]>;
  uploadAdImage(params: IMetaAdImageParams): Promise<{ imageHash: string; url: string }>;
  uploadAdVideo(params: IMetaAdImageParams): Promise<{ videoId: string }>;
  getInsights(accessToken: string, objectId: string): Promise<IMetaInsights>;
  createAdCreative(params: IMetaAdCreativeParams): Promise<{ creativeId: string }>;
  createAd(params: IMetaAdParams): Promise<{ adId: string }>;
  setObjectStatus(accessToken: string, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void>;
  getObjectStatus(accessToken: string, objectId: string): Promise<IMetaObjectStatus>;
  searchCities(accessToken: string, query: string): Promise<Array<{ key: string; name: string; region?: string; countryCode: string }>>;
}
