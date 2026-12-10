/**
 * Reads a property's address from a photo (signboard, hoarding, document) or a PDF brochure.
 * Only text written in the file counts: the AI must quote it. Nothing is guessed from how a place looks.
 */
import sharp from 'sharp';
import { getAIProvider } from '../ai/providers/index.js';
import { AppError } from '../../utils/AppError.js';

export type LocationReading =
  | { found: true; address: string; pincode: string; evidence: string }
  | { found: false };

type ReadFile = (prompt: string, file: { data: Buffer; mimeType: string }) => Promise<unknown>;

const PROMPT = `This file is about one real-estate property in India. Find the address of the PROPERTY or project site written in it.

Rules:
- Use only text you can actually read in the file. Never guess a place from buildings, landscape or style.
- Prefer the site / project address over a developer's head office or sales office address.
- "evidence" is the exact text you read the address from.
- If no address, locality or city is written, use null for everything.

Return only JSON:
{"address": string|null (plot/sector/street/locality), "city": string|null, "state": string|null, "pincode": string|null, "evidence": string|null}`;

export function cleanReading(raw: unknown): LocationReading {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '');
  const evidence = text(r.evidence);
  const parts: string[] = [];
  for (const part of [text(r.address), text(r.city), text(r.state)]) {
    if (part && !parts.join(', ').toLowerCase().includes(part.toLowerCase())) parts.push(part);
  }
  if (!evidence || !parts.length) return { found: false };
  const pin = text(r.pincode).replace(/\s/g, '');
  return { found: true, address: parts.join(', '), pincode: /^\d{6}$/.test(pin) ? pin : '', evidence };
}

const askAI: ReadFile = (prompt, file) => getAIProvider().generateJson(prompt, { images: [file], feature: 'Location from file' });

export async function readLocationFromFile(file: { buffer: Buffer; mimetype: string }, read: ReadFile = askAI): Promise<LocationReading> {
  const unsupported = () => AppError.badRequest('Choose a photo (JPG, PNG, WebP) or a PDF.', 'LOCATION_FILE_TYPE');
  let data = file.buffer;
  let mimeType = 'application/pdf';
  if (file.mimetype === 'application/pdf') {
    if (!file.buffer.subarray(0, 5).toString().startsWith('%PDF')) throw unsupported();
  } else if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) {
    try {
      data = await sharp(file.buffer).rotate().resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
    } catch {
      throw AppError.badRequest('That photo could not be opened. Try another one.', 'LOCATION_FILE_BROKEN');
    }
    mimeType = 'image/jpeg';
  } else {
    throw unsupported();
  }
  return cleanReading(await read(PROMPT, { data, mimeType }));
}
