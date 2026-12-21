import sharp from 'sharp';
import type { BadgeText } from './feedLabels.js';

/**
 * Draws a small badge in the bottom-right corner of a COPY of an image ("AI-enhanced" or "Illustrative").
 * The input buffer is never modified and the original file is kept by the caller. The output keeps the input format.
 */
export async function renderBadgedCopy(input: Buffer, badge: BadgeText, mime: 'image/jpeg' | 'image/png'): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new Error('Image has no size');

  const fontSize = Math.max(14, Math.round(Math.min(width, height) * 0.032));
  const padX = Math.round(fontSize * 0.7);
  const padY = Math.round(fontSize * 0.45);
  const margin = Math.max(8, Math.round(Math.min(width, height) * 0.025));
  const textWidth = Math.round(badge.length * fontSize * 0.6);
  const boxW = Math.min(width - margin * 2, textWidth + padX * 2);
  const boxH = fontSize + padY * 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${boxW}" height="${boxH}">
  <rect x="0" y="0" width="${boxW}" height="${boxH}" rx="${Math.round(boxH / 4)}" fill="#111111" fill-opacity="0.72"/>
  <text x="${boxW / 2}" y="${Math.round(boxH / 2 + fontSize * 0.35)}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="${fontSize}" font-weight="600" fill="#FFFFFF">${badge}</text>
</svg>`;

  const pipeline = sharp(input).rotate().composite([{ input: Buffer.from(svg), left: Math.max(0, width - boxW - margin), top: Math.max(0, height - boxH - margin) }]);
  return mime === 'image/png' ? pipeline.png().toBuffer() : pipeline.jpeg({ quality: 92 }).toBuffer();
}
