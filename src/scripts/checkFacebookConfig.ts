/**
 * Read-only readiness check for the real Facebook connection. Sends NO request to Facebook and touches NO database.
 *   npx tsx src/scripts/checkFacebookConfig.ts
 * It reports problems by NAME. Secrets are never printed (only "set" / "not set").
 */
import { INSECURE_DEFAULTS } from '../config/secretGuard.js';

export interface ConfigCheck {
  name: string;
  ok: boolean;
  note: string;
}

type Vars = Record<string, string | undefined>;

export function checkFacebookConfig(v: Vars): ConfigCheck[] {
  const out: ConfigCheck[] = [];
  const add = (name: string, ok: boolean, note: string) => out.push({ name, ok, note });

  add('META_ADAPTER', v.META_ADAPTER === 'meta', v.META_ADAPTER === 'meta' ? 'real Facebook mode' : 'must be "meta" for the real connection (now simulated)');

  const appId = (v.META_APP_ID || '').trim();
  add('META_APP_ID', /^\d{8,20}$/.test(appId), /^\d{8,20}$/.test(appId) ? `App ID ${appId}` : 'missing or not a number');

  const secret = (v.META_APP_SECRET || '').trim();
  add('META_APP_SECRET', secret.length >= 20, secret.length >= 20 ? 'set (value hidden)' : 'not set (type it into .env yourself; never paste it in chat)');

  const redirect = (v.META_REDIRECT_URI || '').trim();
  let redirectOk = false;
  let redirectNote = 'missing';
  if (redirect) {
    try {
      const u = new URL(redirect);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (u.protocol !== 'https:' && !local) redirectNote = 'must be https (http is allowed only for localhost)';
      else if (u.search || u.hash) redirectNote = 'must not contain ? or #';
      else if (u.pathname !== '/connections/callback') redirectNote = 'path must be exactly /connections/callback';
      else {
        redirectOk = true;
        redirectNote = `add this EXACT text to Valid OAuth Redirect URIs in the Meta app: ${redirect}`;
      }
    } catch {
      redirectNote = 'not a valid address';
    }
  }
  add('META_REDIRECT_URI', redirectOk, redirectNote);

  const cfg = (v.META_LOGIN_CONFIG_ID || '').trim();
  add('META_LOGIN_CONFIG_ID', /^\d{8,20}$/.test(cfg), /^\d{8,20}$/.test(cfg) ? `Configuration ID ${cfg}` : 'missing (Facebook Login for Business needs it)');

  const allowed = (v.META_REEL_ALLOWED_PAGE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  add('META_REEL_ALLOWED_PAGE_IDS', allowed.length > 0, allowed.length ? `allowed Pages: ${allowed.join(', ')}` : 'empty: no Page may receive Reels (safe, but set the test Page id)');

  // Link, text and photo posts: off is the safe state. If someone switches it on, the Page list must name the Page.
  const organicOn = /^(1|true|on)$/i.test(v.META_ORGANIC_PUBLISH_ENABLED || '');
  const organicPages = (v.META_ORGANIC_ALLOWED_PAGE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  add(
    'META_ORGANIC_PUBLISH_ENABLED',
    !organicOn || organicPages.length > 0,
    !organicOn ? 'off (safe: no link, text or photo post can reach a Page)' : organicPages.length ? `ON for Pages: ${organicPages.join(', ')}` : 'ON but no allowed Page is listed: every post is refused'
  );

  // Lead Ads: off is the safe state. When on, the webhook needs its handshake token and the app secret.
  const leadsOn = /^(1|true|on)$/i.test(v.META_LEADADS_ENABLED || '');
  const leadsReady = !!(v.META_WEBHOOK_VERIFY_TOKEN || '').trim() && !!(v.META_APP_SECRET || '').trim();
  add(
    'META_LEADADS_ENABLED',
    !leadsOn || leadsReady,
    !leadsOn ? 'off (safe: webhook deliveries are acknowledged but no lead is read or stored)' : leadsReady ? 'ON (webhook verify token and app secret are set)' : 'ON but META_WEBHOOK_VERIFY_TOKEN or META_APP_SECRET is missing'
  );

  const key = v.ENCRYPTION_KEY || '';
  const keyOk = key.length >= 32 && key !== INSECURE_DEFAULTS.ENCRYPTION_KEY;
  add('ENCRYPTION_KEY', keyOk, keyOk ? 'custom key (value hidden)' : 'still the public default or too short: real tokens will be refused until it is rotated');

  const jwtOk = (v.JWT_SECRET || '').length >= 32 && v.JWT_SECRET !== INSECURE_DEFAULTS.JWT_SECRET;
  add('JWT_SECRET', jwtOk, jwtOk ? 'custom (value hidden)' : 'public default or unset: the login state signature would not be safe');

  const sched = /^(1|true|on)$/i.test(v.META_REEL_SCHEDULER_ENABLED || '');
  add('META_REEL_SCHEDULER_ENABLED', !sched, sched ? 'ON: automatic publishing would run. Turn it off until Step 6' : 'off (required for now)');

  return out;
}

if (process.argv[1] && /checkFacebookConfig\.(ts|js)$/.test(process.argv[1])) {
  (async () => {
    (await import('dotenv')).config();
    const checks = checkFacebookConfig(process.env);
    for (const c of checks) console.log(`${c.ok ? 'OK  ' : 'FIX '} ${c.name}: ${c.note}`);
    process.exitCode = checks.every((c) => c.ok) ? 0 : 2;
  })();
}
