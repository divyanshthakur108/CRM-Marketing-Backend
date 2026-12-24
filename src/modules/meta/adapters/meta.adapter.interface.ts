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

/** Read-only views of what already exists in the ad account. Budgets are in whole currency units. */
export interface IMetaAdCampaignInfo {
  id: string;
  name: string;
  objective?: string;
  status?: string;
  effectiveStatus?: string;
  dailyBudget?: number;
  lifetimeBudget?: number;
  startTime?: string;
  stopTime?: string;
}
export interface IMetaAdSetInfo {
  id: string;
  campaignId: string;
  name: string;
  status?: string;
  effectiveStatus?: string;
  optimizationGoal?: string;
  billingEvent?: string;
  dailyBudget?: number;
  lifetimeBudget?: number;
  startTime?: string;
  endTime?: string;
  placements: { automatic: boolean; platforms: string[]; facebookPositions: string[]; instagramPositions: string[] };
  audience: { countries: string[]; cities: string[]; ageMin?: number; ageMax?: number; genders: string[]; interests: string[]; customAudiences: number };
}
export interface IMetaAdInfo {
  id: string;
  adSetId: string;
  campaignId: string;
  name: string;
  status?: string;
  effectiveStatus?: string;
  creativeName?: string;
}

export interface IMetaAdAccount {
  id: string;
  name: string;
  currency: string;
}

/** An ad account Meta lists for the logged-in person (read-only; says nothing about whether RealCRM may use it) */
export interface IMetaDiscoveredAdAccount {
  id: string;
  name: string;
  currency: string;
  accountStatus?: number;
  accountStatusLabel: string;
}

/** What Meta says about an ads access token (its debug_token answer) */
export interface IMetaAdsTokenInfo {
  isValid: boolean;
  /** Undefined when Meta reports no expiry date */
  expiresAt?: Date;
  /** When Meta stops letting the app read this person's data unless they log in again */
  dataAccessExpiresAt?: Date;
  scopes: string[];
}

/** Allowed ad accounts split into those Meta gave access to and those it refused (with Meta's own reason) */
export interface IMetaAdAccountLookup {
  found: IMetaAdAccount[];
  refused: Array<{ id: string; code?: number; message: string }>;
}

/**
 * Read-only summary of ONE ad account (GET /act_{id}?fields=...). Every field except id is optional: Meta may leave one
 * out, and an account that Meta refuses the full request for is read again with only the basic fields.
 */
export interface IMetaAdAccountSummary {
  id: string;
  name?: string;
  currency?: string;
  timezoneName?: string;
  timezoneOffsetHoursUtc?: number;
  /** Meta's numeric account_status (1 = active, 2 = disabled, ...) */
  accountStatus?: number;
  accountStatusLabel: string;
  disableReason?: number;
  /** In whole currency units. `null` = Meta reports no spend cap (spend_cap 0). `undefined` = Meta did not report it. */
  spendCap?: number | null;
  /** Lifetime amount spent, in whole currency units */
  amountSpent?: number;
  /** Fields Meta did not return, by our own names */
  unavailable: string[];
  /** Set when only the basic fields could be read: Meta's own reason */
  partial?: { code?: number; message: string };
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
  /** The Page (or person) the token belongs to, from debug_token `profile_id`. Undefined when Facebook does not report it. */
  profileId?: string;
}

/** The Instagram Business account linked to a Page. `null` means Facebook says none is linked. */
export interface IMetaLinkedInstagram {
  id: string;
  username: string;
}

export interface IMetaAdapter {
  /** Asks Facebook whether a token is valid and when it expires (Graph debug_token) */
  inspectToken(token: string): Promise<IMetaTokenInfo>;
  /** Read-only: which Instagram Business account is linked to this Page (null when none). Throws when Facebook refuses. */
  getLinkedInstagram(pageId: string, pageAccessToken: string): Promise<IMetaLinkedInstagram | null>;
  getAuthorizationUrl(state: string): Promise<string>;
  exchangeCodeForTokens(code: string): Promise<IMetaExchangeResult>;
  publishOrganicPost(params: IMetaPostParams): Promise<IMetaPostResult>;
  /** Uploads one photo to the Page with its caption (multipart, token in a header). Real mode is gated like every organic post. */
  publishPhotoPost(params: IMetaPhotoParams): Promise<IMetaPhotoResult>;
  createCampaign(params: IMetaCampaignParams): Promise<{ campaignId: string }>;
  createAdSet(params: IMetaAdSetParams): Promise<{ adSetId: string }>;
  getAdsAuthorizationUrl(state: string, redirectUri: string): Promise<string>;
  /** `longLived` is true when Meta accepted the long-lived exchange (about 60 days instead of about 2 hours) */
  exchangeAdsCode(code: string, redirectUri: string): Promise<{ accessToken: string; expiresAt?: Date; facebookUserId?: string; longLived?: boolean }>;
  /** Asks Meta (debug_token) what this ads token is and what it may do. Throws MetaAdsError when Meta answers with an error. */
  inspectAdsToken(accessToken: string): Promise<IMetaAdsTokenInfo>;
  /** `allowed` lists the only ad accounts this server may use */
  listAdAccounts(accessToken: string, allowed: string[]): Promise<IMetaAdAccount[]>;
  /** Read-only: name, currency, timezone, status, spend cap and amount spent of one ad account. Writes nothing. */
  getAdAccountSummary(accessToken: string, adAccountId: string): Promise<IMetaAdAccountSummary>;
  /** Every ad account Meta lists for this person (GET /me/adaccounts). Read-only. Throws MetaAdsError on a Meta error. */
  /** Read-only: existing campaigns of the ad account (creates and changes nothing) */
  listAdCampaigns(accessToken: string, adAccountId: string): Promise<IMetaAdCampaignInfo[]>;
  /** Read-only: ad sets of one campaign */
  listAdSets(accessToken: string, campaignId: string): Promise<IMetaAdSetInfo[]>;
  /** Read-only: ads of one ad set */
  listAds(accessToken: string, adSetId: string): Promise<IMetaAdInfo[]>;
  discoverAdAccounts(accessToken: string): Promise<IMetaDiscoveredAdAccount[]>;
  /** Like listAdAccounts, but says why Meta refused an account instead of leaving it out silently */
  lookupAdAccounts(accessToken: string, allowed: string[]): Promise<IMetaAdAccountLookup>;
  uploadAdImage(params: IMetaAdImageParams): Promise<{ imageHash: string; url: string }>;
  uploadAdVideo(params: IMetaAdImageParams): Promise<{ videoId: string }>;
  getInsights(accessToken: string, objectId: string): Promise<IMetaInsights>;
  createAdCreative(params: IMetaAdCreativeParams): Promise<{ creativeId: string }>;
  createAd(params: IMetaAdParams): Promise<{ adId: string }>;
  setObjectStatus(accessToken: string, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void>;
  getObjectStatus(accessToken: string, objectId: string): Promise<IMetaObjectStatus>;
  searchCities(accessToken: string, query: string): Promise<Array<{ key: string; name: string; region?: string; countryCode: string }>>;
}
