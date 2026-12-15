import { Request, Response, NextFunction } from 'express';
import { env } from '../config/env.js';
import { Membership } from '../models/Membership.js';
import { AppError } from '../utils/AppError.js';
import { verifyAccessToken } from '../utils/token.js';

/** Storage keys scope tenant files as `org_<id>/…` or `<area>/<orgId>/…`. */
const ORG_SEGMENT = /^(?:org_)?([0-9a-f]{24})$/i;

/** Returns the owning organization id embedded in a storage key, if any. */
export const orgIdFromStorageKey = (key: string): string | null => {
  for (const segment of key.split('/')) {
    const match = ORG_SEGMENT.exec(segment);
    if (match) return match[1];
  }
  return null;
};

/**
 * Guards GET /storage/*. Requires a valid access token (Authorization header or the httpOnly
 * accessToken cookie, which browsers send automatically for <img>/<video> tags) and, for
 * tenant-scoped files, an ACTIVE membership in the owning organization.
 * Set STORAGE_REQUIRE_AUTH=false to restore public access (not recommended).
 */
export const storageAuth = (req: Request, _res: Response, next: NextFunction): void => {
  if (env.STORAGE_REQUIRE_AUTH === 'false') return next();

  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7) : req.cookies?.accessToken;
  if (!token) {
    return next(AppError.unauthorized('Authentication required', 'AUTHENTICATION_REQUIRED'));
  }

  let user;
  try {
    user = verifyAccessToken(token);
  } catch (err) {
    return next(err);
  }

  if (user.isPlatformAdmin) return next();

  let key: string;
  try {
    key = decodeURIComponent(req.path.replace(/^\/+/, ''));
  } catch {
    return next(AppError.badRequest('Invalid storage path', 'INVALID_STORAGE_PATH'));
  }

  // Admin-only tooling output (Video Lab renders) is never tenant-visible.
  if (key.startsWith('video-lab/')) {
    return next(AppError.forbidden('Access denied', 'STORAGE_ACCESS_DENIED'));
  }

  const orgId = orgIdFromStorageKey(key);
  if (!orgId) return next(); // un-scoped files (e.g. random-named AI clips): any signed-in user

  Membership.exists({ organizationId: orgId, userId: user.userId, status: 'ACTIVE' })
    .then((member) =>
      member
        ? next()
        : next(AppError.forbidden('You do not have access to this file', 'STORAGE_ACCESS_DENIED'))
    )
    .catch(next);
};
