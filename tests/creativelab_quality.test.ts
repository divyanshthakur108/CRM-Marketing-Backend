import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { checkPhoto, hashDistance, findSimilar } from '../src/modules/creativelab/quality.js';

/** Free local checks: no AI call is involved */
const W = 1200;
const H = 900;

/** A "room": sharp edges, with the layout moved by `shift` */
const scene = (shift = 0, mirror = false) => {
  const bars = Array.from({ length: 12 }, (_, i) => `<rect x="${i * 100 + shift}" y="${(i % 3) * 150}" width="${20 + i * 5}" height="${300 + i * 30}" fill="${i % 2 ? '#222' : '#eee'}"/>`).join('');
  const s = sharp(Buffer.from(`<svg width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#888"/>${bars}</svg>`));
  return (mirror ? s.flop() : s).jpeg({ quality: 92 }).toBuffer();
};

describe('local photo checks (OpenCV)', () => {
  it('passes a sharp, well lit photo', async () => {
    const r = await checkPhoto(await scene());
    expect(r.issues).toEqual([]);
    expect(r.dhash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('flags a blurry photo', async () => {
    const r = await checkPhoto(await sharp(await scene()).blur(12).jpeg().toBuffer());
    expect(r.issues).toContain('blurry');
  });

  it('flags a dark and a washed-out photo', async () => {
    expect((await checkPhoto(await sharp(await scene()).linear(0.15, 0).jpeg().toBuffer())).issues).toContain('too_dark');
    expect((await checkPhoto(await sharp(await scene()).linear(0.3, 200).jpeg().toBuffer())).issues).toContain('overexposed');
  });

  it('flags a small photo', async () => {
    expect((await checkPhoto(await sharp(await scene()).resize(400, 300).jpeg().toBuffer())).issues).toContain('low_resolution');
  });

  it('recognises the same photo saved smaller, and tells a different one apart', async () => {
    const a = await checkPhoto(await scene());
    const copy = await checkPhoto(await sharp(await scene()).resize(600, 450).jpeg({ quality: 50 }).toBuffer());
    const other = await checkPhoto(await scene(0, true));
    expect(hashDistance(a.dhash, copy.dhash)).toBeLessThanOrEqual(5);
    expect(hashDistance(a.dhash, other.dhash)).toBeGreaterThan(5);
    expect(findSimilar(copy.dhash, [{ name: 'other.jpg', dhash: other.dhash }, { name: 'hall.jpg', dhash: a.dhash }])).toBe('hall.jpg');
    expect(findSimilar(other.dhash, [{ name: 'hall.jpg', dhash: a.dhash }])).toBeUndefined();
  });
});
