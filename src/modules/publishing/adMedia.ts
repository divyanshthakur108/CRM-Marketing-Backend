/** Reads the approved creative's picture so it can be uploaded to Meta (real mode only). */
import fs from 'fs/promises';
import path from 'path';
import { defaultStorage } from '../../storage/localStorage.adapter.js';
import { AppError } from '../../utils/AppError.js';

const MAX_BYTES = 30 * 1024 * 1024;

const refuse = (message: string): never => {
  throw new AppError(422, 'AD_IMAGE_UNAVAILABLE', message);
};

export async function loadAdImage(url: string, organizationId: string): Promise<{ filename: string; bytes: Buffer }> {
  const clean = url.split('?')[0];
  const filename = path.posix.basename(clean);
  if (!/\.(png|jpe?g)$/i.test(filename)) refuse('Ads need a PNG or JPG picture (video ads are not supported yet)');
  // only this organization's own files: the key or address must carry its id
  if (!clean.split('/').some((part) => part === organizationId || part === `org_${organizationId}`)) {
    refuse('This picture does not belong to your organization');
  }

  let bytes: Buffer;
  if (clean.startsWith('/storage/')) {
    bytes = await fs.readFile(defaultStorage.getAbsolutePath(clean.slice('/storage/'.length)));
  } else if (clean.startsWith('https://res.cloudinary.com/')) {
    const res = await fetch(url, { redirect: 'error' });
    if (!res.ok) refuse('The picture could not be downloaded');
    bytes = Buffer.from(await res.arrayBuffer());
  } else {
    return refuse('The picture must be a file saved in RealCRM');
  }
  if (bytes.length > MAX_BYTES) refuse('The picture is too large');
  return { filename, bytes };
}
