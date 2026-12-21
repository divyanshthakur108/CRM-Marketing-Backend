import { AppError } from '../../../utils/AppError.js';

/**
 * True for an address Facebook can never open: a relative path, localhost, a private network address, or this app's own
 * /storage and media paths. A feed post that links to one would show a broken picture, so it is refused in real mode.
 */
export function isLocalMediaLink(link: string): boolean {
  const value = (link || '').trim();
  if (!value) return false;
  if (value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return true; // not a full web address
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return true;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1' || host === '[::1]') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '0.0.0.0') return true;
  if (/^\/(storage|api\/v1\/media)\//.test(url.pathname)) return true;
  return false;
}

export function assertPublicMediaLink(link: string | undefined): void {
  if (link && isLocalMediaLink(link)) {
    throw new AppError(
      422,
      'LOCAL_MEDIA_LINK_REFUSED',
      "This post points at an image on this app's own server, which Facebook cannot open. Post the photo itself (feed photo post) instead of a link."
    );
  }
}
