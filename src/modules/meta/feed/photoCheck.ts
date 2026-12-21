import sharp from 'sharp';
import { AppError } from '../../../utils/AppError.js';

/** Meta: "Files can not exceed 10MB" (Page Photos reference). */
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
/** Meta only advises PNGs stay under 1MB (pixelation); this is a warning, not a refusal. */
export const PNG_ADVISORY_BYTES = 1024 * 1024;

export interface PhotoCheckResult {
  mime: 'image/jpeg' | 'image/png';
  ext: 'jpg' | 'png';
  width?: number;
  height?: number;
  warnings: string[];
}

/**
 * The file's own bytes decide its type, not its name or what the browser claimed.
 * Only JPEG and PNG are accepted for feed photos. Checked before anything is sent to Facebook.
 */
export async function checkPhoto(buffer: Buffer): Promise<PhotoCheckResult> {
  if (!buffer || buffer.length === 0) throw new AppError(422, 'PHOTO_EMPTY', 'The image file is empty.');
  if (buffer.length > PHOTO_MAX_BYTES) {
    throw new AppError(422, 'PHOTO_TOO_LARGE', 'The image is larger than 10 MB, which is the most Facebook accepts for a photo.');
  }
  const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!isJpeg && !isPng) {
    throw new AppError(422, 'PHOTO_TYPE_NOT_ALLOWED', 'Only JPEG and PNG images can be posted as feed photos.');
  }
  let width: number | undefined;
  let height: number | undefined;
  try {
    const meta = await sharp(buffer).metadata();
    width = meta.width;
    height = meta.height;
    if (!width || !height) throw new Error('no size');
  } catch {
    throw new AppError(422, 'PHOTO_UNREADABLE', 'This image file could not be read. It may be damaged.');
  }
  const warnings: string[] = [];
  if (isPng && buffer.length > PNG_ADVISORY_BYTES) {
    warnings.push('This PNG is over 1 MB. Facebook advises smaller PNGs because large ones may look pixelated; a JPEG is usually better for photographs.');
  }
  return { mime: isJpeg ? 'image/jpeg' : 'image/png', ext: isJpeg ? 'jpg' : 'png', width, height, warnings };
}
