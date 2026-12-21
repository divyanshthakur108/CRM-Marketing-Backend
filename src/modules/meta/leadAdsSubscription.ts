import { MetaConnection } from '../../models/MetaConnection.js';
import { decryptTokenWithFallback } from '../../utils/crypto.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { appSecretProof, graphBaseUrl, isLeadAdsEnabled } from './leadAdsConfig.js';

/** What the owner is shown: the app's name and the fields it receives. Never a token. */
export interface LeadAdsSubscription {
  pageId: string;
  /** true when THIS app receives the `leadgen` field for the Page */
  subscribed: boolean;
  /** true when nothing was sent to Facebook (simulated mode) */
  simulated: boolean;
  apps: Array<{ appId?: string; appName?: string; fields: string[] }>;
}

interface PageContext {
  pageId: string;
  token: string;
}

function assertEnabled(): void {
  if (!isLeadAdsEnabled()) {
    throw new AppError(403, 'LEADADS_DISABLED', 'Lead Ads is switched off. Set META_LEADADS_ENABLED=true to allow subscribing the Page.');
  }
}

async function pageContext(organizationId: string): Promise<PageContext> {
  const conn = await MetaConnection.findOne({ organizationId });
  if (!conn || !conn.facebookPage.connected || !conn.facebookPage.pageId) {
    throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'Connect the Facebook Page first.');
  }
  if (conn.reconnectRequired) {
    throw new AppError(422, 'META_RECONNECT_REQUIRED', 'Facebook needs to be reconnected before the Page can be subscribed.');
  }
  if (!conn.facebookPage.accessToken) {
    throw new AppError(422, 'META_PAGE_NOT_CONNECTED', 'The Page has no saved access token. Reconnect Facebook.');
  }
  return { pageId: conn.facebookPage.pageId, token: decryptTokenWithFallback(conn.facebookPage.accessToken) };
}

/** Meta's reason, without anything that could carry a token */
async function metaFailure(res: { status?: number; json: () => Promise<unknown> }): Promise<string> {
  let code: number | undefined;
  let message = '';
  try {
    const body = (await res.json()) as { error?: { code?: number; message?: string } };
    code = body?.error?.code;
    message = typeof body?.error?.message === 'string' ? body.error.message.slice(0, 200) : '';
  } catch {
    /* not JSON */
  }
  return `Meta error${code ? ` ${code}` : ''}${res.status ? ` (HTTP ${res.status})` : ''}${message ? `: ${message}` : ''}`;
}

export class LeadAdsSubscriptionService {
  /** Reads which apps receive which fields for the Page (a GET; changes nothing) */
  async status(organizationId: string): Promise<LeadAdsSubscription> {
    assertEnabled();
    const { pageId, token } = await pageContext(organizationId);

    if (env.META_ADAPTER !== 'meta') {
      return { pageId, subscribed: false, simulated: true, apps: [] };
    }

    const query = new URLSearchParams({ fields: 'id,name,subscribed_fields', ...appSecretProof(token) });
    const res = await fetch(`${graphBaseUrl()}/${encodeURIComponent(pageId)}/subscribed_apps?${query.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const why = await metaFailure(res);
      logger.warn({ pageId, httpStatus: res.status }, 'Could not read the Page subscriptions from Meta');
      throw new AppError(502, 'LEADADS_STATUS_FAILED', `Could not read the Page subscriptions. ${why}`);
    }
    const body = (await res.json()) as { data?: Array<{ id?: string; name?: string; subscribed_fields?: string[] }> };
    const apps = (body.data || []).map((a) => ({ appId: a.id, appName: a.name, fields: Array.isArray(a.subscribed_fields) ? a.subscribed_fields : [] }));
    const mine = process.env.META_APP_ID;
    const subscribed = apps.some((a) => (!mine || a.appId === mine) && a.fields.includes('leadgen'));
    return { pageId, subscribed, simulated: false, apps };
  }

  /** Subscribes the connected Page to `leadgen` for this app, then reads it back to confirm */
  async subscribe(organizationId: string): Promise<LeadAdsSubscription> {
    assertEnabled();
    const { pageId, token } = await pageContext(organizationId);

    if (env.META_ADAPTER !== 'meta') {
      logger.info({ pageId }, 'Lead Ads subscription simulated (META_ADAPTER is not meta); nothing sent to Facebook');
      return { pageId, subscribed: true, simulated: true, apps: [{ appName: 'Simulated app', fields: ['leadgen'] }] };
    }

    // Token in a header; the form body carries only the field name (and Meta's secure-request proof)
    const res = await fetch(`${graphBaseUrl()}/${encodeURIComponent(pageId)}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ subscribed_fields: 'leadgen', ...appSecretProof(token) }),
    });
    if (!res.ok) {
      const why = await metaFailure(res);
      logger.warn({ pageId, httpStatus: res.status }, 'Meta refused the Lead Ads subscription');
      throw new AppError(502, 'LEADADS_SUBSCRIBE_FAILED', `Facebook did not accept the subscription. ${why}`);
    }
    logger.info({ pageId }, 'Page subscribed to leadgen');
    return this.status(organizationId);
  }
}

export const leadAdsSubscriptionService = new LeadAdsSubscriptionService();
