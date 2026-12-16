import { createHmac, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { verifyAccessToken } from '../utils/token.js';

/**
 * Who may read files under /storage.
 *
 * Before this, every file was public to anyone who knew (or leaked) the address.
 * Now a request needs one of:
 *   1. a valid signed link (?exp=...&sig=...), for outside services that cannot log in, such as Meta fetching a video;
 *   2. a valid login (cookie or Bearer header). Files in an org_<id> folder are limited to that organisation
 *      (and platform administrators).
 * Set STORAGE_REQUIRE_AUTH=false to switch the check off (not recommended).
 */

const SIGN_LABEL = 'realcrm-storage-url-v1';

function signingKey(): Buffer {
  // A separate key derived from the login secret, so a link signature can never double as a login token.
  return createHmac('sha256', env.JWT_SECRET).update(SIGN_LABEL).digest();
}

function signature(key: string, exp: number): string {
  return createHmac('sha256', signingKey()).update(`${key}\n${exp}`).digest('hex');
}

/** Normalised storage key from a request path (no leading slash, no dot segments), or null if unsafe. */
export function storageKeyFromPath(reqPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const parts = decoded.split('/').filter((p) => p.length > 0);
  if (parts.some((p) => p === '..' || p === '.')) return null;
  return parts.join('/');
}

/** Builds a time-limited link to a stored file that works without a login. ttlSeconds defaults to 1 hour. */
export function signStorageUrl(key: string, ttlSeconds = 3600, now = Date.now()): string {
  const clean = storageKeyFromPath(key);
  if (!clean) throw new Error('Invalid storage key');
  const exp = Math.floor(now / 1000) + ttlSeconds;
  return `/storage/${clean.split('/').map(encodeURIComponent).join('/')}?exp=${exp}&sig=${signature(clean, exp)}`;
}

export function hasValidSignature(key: string, expRaw: unknown, sigRaw: unknown, now = Date.now()): boolean {
  if (typeof expRaw !== 'string' || typeof sigRaw !== 'string' || !/^\d{1,12}$/.test(expRaw)) return false;
  const exp = Number(expRaw);
  if (exp < Math.floor(now / 1000)) return false;
  const expected = Buffer.from(signature(key, exp), 'hex');
  let given: Buffer;
  try {
    given = Buffer.from(sigRaw, 'hex');
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function storageAccess(req: Request, res: Response, next: NextFunction): void {
  if (/^(0|false|off)$/i.test(process.env.STORAGE_REQUIRE_AUTH || '')) {
    next();
    return;
  }
  const key = storageKeyFromPath(req.path);
  if (!key) {
    res.status(400).json({ success: false, error: { code: 'BAD_STORAGE_PATH', message: 'Invalid file path' } });
    return;
  }
  if (hasValidSignature(key, req.query.exp, req.query.sig)) {
    next();
    return;
  }

  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : (req.cookies?.accessToken as string | undefined);
  if (!token) {
    res.status(401).json({ success: false, error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in to view this file' } });
    return;
  }
  let user;
  try {
    user = verifyAccessToken(token);
  } catch {
    res.status(401).json({ success: false, error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in to view this file' } });
    return;
  }

  const folder = /^org_([a-f0-9]{24})(\/|$)/i.exec(key);
  if (folder && !user.isPlatformAdmin && user.organizationId !== folder[1]) {
    res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'This file belongs to another organization' } });
    return;
  }
  next();
}
