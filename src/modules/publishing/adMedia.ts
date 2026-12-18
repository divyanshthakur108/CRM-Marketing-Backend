/** Reads the approved creative's picture so it can be uploaded to Meta (real mode only). */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { runFfmpeg } from '../../utils/ffmpeg.js';
import { defaultStorage } from '../../storage/localStorage.adapter.js';
import { AppError } from '../../utils/AppError.js';

const refuse = (message: string): never => {
  throw new AppError(422, 'AD_IMAGE_UNAVAILABLE', message);
};

export const isVideo = (url: string) => /\.(mp4|mov)$/i.test(url.split('?')[0]);

/** Only this organization's own files: the key or address must carry its id */
async function readOwnFile(url: string, organizationId: string, maxBytes: number): Promise<Buffer> {
  const clean = url.split('?')[0];
  if (!clean.split('/').some((part) => part === organizationId || part === `org_${organizationId}`)) {
    refuse('This file does not belong to your organization');
  }
  let bytes: Buffer;
  if (clean.startsWith('/storage/')) {
    bytes = await fs.readFile(defaultStorage.getAbsolutePath(clean.slice('/storage/'.length)));
  } else if (clean.startsWith('https://res.cloudinary.com/')) {
    const res = await fetch(url, { redirect: 'error' });
    if (!res.ok) refuse('The file could not be downloaded');
    bytes = Buffer.from(await res.arrayBuffer());
  } else {
    return refuse('The file must be saved in RealCRM');
  }
  if (bytes.length > maxBytes) refuse('The file is too large for an ad');
  return bytes;
}

export async function loadAdImage(url: string, organizationId: string): Promise<{ filename: string; bytes: Buffer }> {
  const filename = path.posix.basename(url.split('?')[0]);
  if (!/\.(png|jpe?g)$/i.test(filename)) refuse('Ads need a PNG or JPG picture, or an MP4 video');
  return { filename, bytes: await readOwnFile(url, organizationId, 30 * 1024 * 1024) };
}

/** The video and one frame of it, which Meta needs as the thumbnail */
export async function loadAdVideo(url: string, organizationId: string) {
  const filename = path.posix.basename(url.split('?')[0]);
  const bytes = await readOwnFile(url, organizationId, 200 * 1024 * 1024);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-video-'));
  try {
    const video = path.join(dir, 'video.mp4');
    const frame = path.join(dir, 'frame.jpg');
    await fs.writeFile(video, bytes);
    await runFfmpeg(['-y', '-i', video, '-frames:v', '1', frame]);
    return { video: { filename, bytes }, thumbnail: { filename: 'thumbnail.jpg', bytes: await fs.readFile(frame) } };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
