import { AppError } from '../../utils/AppError.js';

export interface GoogleIdentity {
  email: string;
  name?: string;
}

type FetchLike = (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo?id_token=';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

/**
 * Proves who the caller is: asks Google to validate the ID token, then checks it was issued for OUR
 * client id, is not expired, and belongs to a verified email. The identity comes only from the token,
 * never from the request body.
 */
export async function verifyGoogleIdToken(
  idToken: string,
  clientId: string,
  fetchImpl: FetchLike = (url) => fetch(url) as unknown as ReturnType<FetchLike>,
  now: () => number = Date.now
): Promise<GoogleIdentity> {
  const invalid = () => AppError.unauthorized('Google sign-in could not be verified', 'GOOGLE_TOKEN_INVALID');
  if (!idToken || !clientId) throw invalid();

  let claims: Record<string, unknown>;
  try {
    const res = await fetchImpl(TOKENINFO_URL + encodeURIComponent(idToken));
    if (!res.ok) throw invalid();
    claims = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw invalid();
  }

  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  const exp = Number(claims.exp);
  if (
    claims.aud !== clientId ||
    !GOOGLE_ISSUERS.has(String(claims.iss)) ||
    !email ||
    !verified ||
    !Number.isFinite(exp) ||
    exp * 1000 <= now()
  ) {
    throw invalid();
  }
  return { email, ...(typeof claims.name === 'string' && claims.name ? { name: claims.name } : {}) };
}
