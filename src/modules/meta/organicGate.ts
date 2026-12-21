import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';

/**
 * Safety gate for organic (link / text) posts to a Facebook Page in REAL mode.
 *
 * Both settings are OFF / EMPTY by default, so switching META_ADAPTER=meta on never lets a post reach a live Page
 * by itself. They are separate from the Reel settings: enabling Reels does not enable these posts.
 *
 *   META_ORGANIC_PUBLISH_ENABLED=true          must be switched on deliberately
 *   META_ORGANIC_ALLOWED_PAGE_IDS=id1,id2      only these Pages may receive a post
 *
 * Read at call time (not at start-up) so a change in .env plus a restart is the only step, and tests can toggle them.
 */

export const ORGANIC_GATE_CODES = [
  'ORGANIC_PUBLISHING_DISABLED',
  'ORGANIC_PAGE_ALLOWLIST_MISSING',
  'ORGANIC_PAGE_NOT_ALLOWED',
] as const;

export type OrganicGateCode = (typeof ORGANIC_GATE_CODES)[number];

function organicEnabled(): boolean {
  return /^(1|true|on)$/i.test(process.env.META_ORGANIC_PUBLISH_ENABLED || '');
}

function allowedPageIds(): string[] {
  return (process.env.META_ORGANIC_ALLOWED_PAGE_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function refuse(status: number, code: OrganicGateCode, message: string, pageId: string): never {
  // A log line only: the Page id is not a secret, and no token or message text is logged
  logger.warn({ code, pageId }, 'Organic Facebook post refused by the safety gate');
  throw new AppError(status, code, message);
}

/** Throws when a real post to this Page is not allowed. Does nothing else, and never calls Facebook. */
export function assertOrganicPublishAllowed(pageId: string): void {
  if (!organicEnabled()) {
    refuse(
      403,
      'ORGANIC_PUBLISHING_DISABLED',
      'Posting to Facebook is switched off. Set META_ORGANIC_PUBLISH_ENABLED=true to allow it.',
      pageId
    );
  }
  const allowed = allowedPageIds();
  if (allowed.length === 0) {
    refuse(
      422,
      'ORGANIC_PAGE_ALLOWLIST_MISSING',
      'Set META_ORGANIC_ALLOWED_PAGE_IDS to the Page id before posting for real.',
      pageId
    );
  }
  if (!allowed.includes(pageId)) {
    refuse(403, 'ORGANIC_PAGE_NOT_ALLOWED', 'This Page is not on the allowed list for posting.', pageId);
  }
}

/** True when the error is this gate saying no: the same job would be refused again, so it must not be retried. */
export function isOrganicGateRefusal(err: unknown): err is AppError & { code: OrganicGateCode } {
  return err instanceof AppError && (ORGANIC_GATE_CODES as readonly string[]).includes(err.code);
}
