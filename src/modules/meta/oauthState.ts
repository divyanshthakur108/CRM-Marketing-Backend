import crypto from 'crypto';
import { env } from '../../config/env.js';

const MAX_AGE_MS = 10 * 60 * 1000;

function key(): Buffer {
  return crypto.createHash('sha256').update(`${env.JWT_SECRET}:realcrm-meta-oauth-state-v1`).digest();
}

function mac(payload: string): string {
  return crypto.createHmac('sha256', key()).update(payload).digest('base64url');
}

/** "orgId.timestamp.nonce.signature" — proves this server started the login for this client */
export function signOAuthState(organizationId: string, now = Date.now()): string {
  const payload = `${organizationId}.${now}.${crypto.randomBytes(8).toString('hex')}`;
  return `${payload}.${mac(payload)}`;
}

export function verifyOAuthState(state: string, organizationId: string, now = Date.now()): boolean {
  const parts = state.split('.');
  if (parts.length !== 4) return false;
  const [org, ts, nonce, sig] = parts;
  const expected = mac(`${org}.${ts}.${nonce}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  if (org !== organizationId) return false;
  const age = now - Number(ts);
  return Number.isFinite(age) && age >= 0 && age <= MAX_AGE_MS;
}
