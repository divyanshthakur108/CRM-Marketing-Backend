/** What Facebook said when a photo upload failed. Never contains a token. */
export class MetaPhotoError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
    public readonly subcode?: number,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'MetaPhotoError';
  }
}

/**
 * Did Facebook clearly say no? Only then is it safe to treat the attempt as "not posted" and allow another.
 * A timeout, dropped connection, 5xx or Meta's "unknown error" (1, 2) could still have gone through, so those are never retried by themselves.
 */
export function isDefinitePhotoRejection(err: unknown): boolean {
  if (!(err instanceof MetaPhotoError)) return false;
  if ((err.httpStatus ?? 0) >= 500) return false;
  if (err.code === undefined) return false;
  return err.code !== 1 && err.code !== 2;
}

/** Token expired, permission removed or app revoked */
export function photoNeedsReconnect(err: unknown): boolean {
  if (!(err instanceof MetaPhotoError)) return false;
  return err.code === 190 || err.code === 10 || (err.code !== undefined && err.code >= 200 && err.code <= 299);
}
