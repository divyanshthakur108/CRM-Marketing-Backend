import { createHmac } from 'crypto';

/**
 * Lead Ads settings, read at call time (not at start-up) so a change in .env plus a restart is the only step,
 * and tests can switch them.
 *
 *   META_LEADADS_ENABLED=true                     off by default. Off: the webhook still checks the signature and answers 200,
 *                                                 but reads no lead from Facebook and stores nothing.
 *   META_LEADADS_CONSENT_CHECKBOX_KEYS=k1,k2      optional. The form's custom-disclaimer checkbox keys that mean "may contact me".
 *                                                 When empty, any ticked (non-WhatsApp) disclaimer checkbox counts.
 *   META_LEADADS_WHATSAPP_CHECKBOX_KEY=key        optional. The checkbox key that means "may contact me on WhatsApp".
 *                                                 When empty, WhatsApp opt-in is never assumed.
 */
export function isLeadAdsEnabled(): boolean {
  return /^(1|true|on)$/i.test(process.env.META_LEADADS_ENABLED || '');
}

/** Same version the rest of the Meta code uses (META_GRAPH_VERSION, default v27.0) */
export function graphBaseUrl(): string {
  return `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v27.0'}`;
}

export function consentCheckboxKeys(): string[] {
  return (process.env.META_LEADADS_CONSENT_CHECKBOX_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function whatsappCheckboxKey(): string {
  return (process.env.META_LEADADS_WHATSAPP_CHECKBOX_KEY || '').trim();
}

/**
 * Meta's "appsecret_proof" (an HMAC of the token, not the token). Empty when no app secret is configured.
 * The token itself only ever travels in an Authorization header.
 */
export function appSecretProof(accessToken: string): Record<string, string> {
  const secret = process.env.META_APP_SECRET;
  return secret ? { appsecret_proof: createHmac('sha256', secret).update(accessToken).digest('hex') } : {};
}
