import { env } from '../config/env.js';
import { AppError } from './AppError.js';

export interface VerifiedGoogleIdentity {
  email: string;
  name: string;
}

interface GoogleTokenInfo {
  aud?: string;
  iss?: string;
  exp?: string;
  email?: string;
  email_verified?: string | boolean;
  name?: string;
}

const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

/**
 * Verifies a Google Sign-In ID token with Google's tokeninfo endpoint and checks that it was
 * issued for THIS application (audience), is unexpired, and carries a verified email.
 * Never trust an email address supplied by the client without this check.
 */
export async function verifyGoogleIdToken(idToken: string): Promise<VerifiedGoogleIdentity> {
  if (!env.GOOGLE_CLIENT_ID) {
    throw new AppError(
      503,
      'GOOGLE_LOGIN_NOT_CONFIGURED',
      'Google sign-in is not configured on this server'
    );
  }

  let info: GoogleTokenInfo;
  try {
    const res = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
    );
    if (!res.ok) throw new Error(`tokeninfo responded ${res.status}`);
    info = (await res.json()) as GoogleTokenInfo;
  } catch {
    throw AppError.unauthorized('Invalid Google credential', 'INVALID_GOOGLE_TOKEN');
  }

  const emailVerified = info.email_verified === true || info.email_verified === 'true';
  const notExpired = Number(info.exp) * 1000 > Date.now();
  if (
    info.aud !== env.GOOGLE_CLIENT_ID ||
    !info.iss ||
    !GOOGLE_ISSUERS.has(info.iss) ||
    !info.email ||
    !emailVerified ||
    !notExpired
  ) {
    throw AppError.unauthorized('Invalid Google credential', 'INVALID_GOOGLE_TOKEN');
  }

  return { email: info.email.toLowerCase(), name: info.name || info.email.split('@')[0] };
}
