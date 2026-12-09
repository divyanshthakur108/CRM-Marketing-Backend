import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';
import { runFfmpeg } from '../../utils/ffmpeg.js';
import { sarvamLanguageCode, type Language } from './languages.js';

/**
 * Sarvam text-to-speech over plain HTTP (no extra package).
 * POST https://api.sarvam.ai/text-to-speech, header api-subscription-key, body
 * { text, target_language_code: hi-IN | en-IN | pa-IN, speaker, model }, answer { audios: [base64 wav] }.
 * The same speaker is used for every language and every piece of one voiceover.
 */
const SARVAM_URL = 'https://api.sarvam.ai/text-to-speech';
/** bulbul:v3 accepts up to 2500 characters per request */
const MAX_CHARS_PER_REQUEST = 2400;
const CACHE_DIR = path.resolve(process.cwd(), 'storage', 'cache', 'voiceover');
const SCRATCH_DIR = path.resolve(process.cwd(), 'storage', 'scratch');

export interface SarvamSettings {
  apiKey: string;
  model: string;
  speaker: string;
  pricePer10kChars: number;
}

export function sarvamSettings(): SarvamSettings {
  return {
    apiKey: env.SARVAM_API_KEY,
    model: env.SARVAM_TTS_MODEL,
    speaker: env.SARVAM_TTS_SPEAKER,
    pricePer10kChars: env.SARVAM_TTS_PRICE_PER_10K_INR,
  };
}

/** Splits on sentence ends (including the Hindi/Punjabi danda) into pieces of at most maxLen characters. */
export function splitForSarvam(text: string, maxLen = MAX_CHARS_PER_REQUEST): string[] {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean ? [clean] : [];
  const sentences = clean.match(/[^.!?।]+[.!?।]*\s*/g) || [clean];
  const chunks: string[] = [];
  let current = '';
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  for (const sentence of sentences) {
    if (sentence.length > maxLen) {
      // one very long sentence: cut it at word boundaries
      push();
      let rest = sentence;
      while (rest.length > maxLen) {
        const cut = rest.lastIndexOf(' ', maxLen);
        const at = cut > maxLen * 0.5 ? cut : maxLen;
        chunks.push(rest.slice(0, at).trim());
        rest = rest.slice(at);
      }
      current = rest;
      continue;
    }
    if ((current + sentence).length > maxLen) push();
    current += sentence;
  }
  push();
  return chunks;
}

/** The JSON body for one request */
export function buildSarvamRequest(text: string, language: Language, settings: Pick<SarvamSettings, 'model' | 'speaker'>) {
  return {
    text,
    target_language_code: sarvamLanguageCode(language),
    speaker: settings.speaker,
    model: settings.model,
  };
}

/** Same text, language, model and speaker always give the same key, so a repeat never costs anything. */
export function sarvamCacheKey(text: string, language: Language, settings: Pick<SarvamSettings, 'model' | 'speaker'>): string {
  return crypto
    .createHash('sha256')
    .update([settings.model, settings.speaker, sarvamLanguageCode(language), text].join('\u0000'))
    .digest('hex');
}

export interface SarvamCostEstimate {
  provider: 'sarvam';
  model: string;
  characters: number;
  requests: number;
  estimatedInr: number;
  note: string;
}

/** What a voiceover would cost. An estimate from the price in env, not a bill. */
export function estimateSarvamCost(text: string, settings: Pick<SarvamSettings, 'model' | 'pricePer10kChars'> = sarvamSettings()): SarvamCostEstimate {
  const chunks = splitForSarvam(text);
  const characters = chunks.reduce((n, c) => n + c.length, 0);
  return {
    provider: 'sarvam',
    model: settings.model,
    characters,
    requests: chunks.length,
    estimatedInr: Math.round((characters / 10000) * settings.pricePer10kChars * 100) / 100,
    note: `About ₹${settings.pricePer10kChars} per 10,000 characters (SARVAM_TTS_PRICE_PER_10K_INR). An estimate, not a bill.`,
  };
}

async function readCache(key: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(path.join(CACHE_DIR, `${key}.mp3`));
  } catch {
    return null;
  }
}

/** True when this exact text/language/voice was already synthesized, so repeating it is free */
export async function isSarvamCached(text: string, language: Language, settings: SarvamSettings = sarvamSettings()): Promise<boolean> {
  return (await readCache(sarvamCacheKey(text, language, settings))) !== null;
}

async function requestPiece(text: string, language: Language, settings: SarvamSettings): Promise<Buffer> {
  const res = await fetch(SARVAM_URL, {
    method: 'POST',
    headers: { 'api-subscription-key': settings.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildSarvamRequest(text, language, settings)),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`Sarvam HTTP ${res.status}: ${detail}`);
  }
  const data = (await res.json()) as { audios?: string[] };
  const audio = data.audios?.[0];
  if (!audio) throw new Error('Sarvam returned no audio');
  return Buffer.from(audio, 'base64');
}

/** Joins the WAV pieces and writes one MP3 (the format the rest of the pipeline expects). */
async function toMp3(pieces: Buffer[]): Promise<Buffer> {
  await fs.mkdir(SCRATCH_DIR, { recursive: true });
  const id = `sarvam_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inputs = pieces.map((_, i) => path.join(SCRATCH_DIR, `${id}_${i}.wav`));
  const output = path.join(SCRATCH_DIR, `${id}.mp3`);
  try {
    await Promise.all(pieces.map((p, i) => fs.writeFile(inputs[i], p)));
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    inputs.forEach((f) => args.push('-i', f));
    if (inputs.length > 1) {
      args.push('-filter_complex', `${inputs.map((_, i) => `[${i}:a]`).join('')}concat=n=${inputs.length}:v=0:a=1[a]`, '-map', '[a]');
    }
    args.push('-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', output);
    await runFfmpeg(args);
    return await fs.readFile(output);
  } finally {
    await Promise.all([...inputs, output].map((f) => fs.rm(f, { force: true }).catch(() => {})));
  }
}

/**
 * Synthesizes the narration with Sarvam. A repeat of the same text/language/voice is served from disk and costs
 * nothing. A new request is paid, so it only runs when `approved` is true; otherwise it stops with the estimate.
 */
export async function synthesizeWithSarvam(
  text: string,
  language: Language,
  options: { approved?: boolean; settings?: SarvamSettings } = {}
): Promise<{ buffer: Buffer; fromCache: boolean; estimate: SarvamCostEstimate }> {
  const settings = options.settings ?? sarvamSettings();
  const estimate = estimateSarvamCost(text, settings);
  if (!settings.apiKey) {
    throw new AppError(503, 'SARVAM_NOT_CONFIGURED', 'Sarvam voiceover is not set up: SARVAM_API_KEY is missing in the backend .env.');
  }
  if (!estimate.characters) throw AppError.badRequest('There is no text to read aloud.', 'VOICEOVER_EMPTY');

  const key = sarvamCacheKey(text, language, settings);
  const cached = await readCache(key);
  if (cached) {
    logger.info({ key: key.slice(0, 12) }, '[VOICEOVER] Reusing cached Sarvam voiceover (no cost)');
    return { buffer: cached, fromCache: true, estimate };
  }

  if (!options.approved) {
    throw new AppError(
      409,
      'VOICE_COST_APPROVAL_REQUIRED',
      `This voiceover uses Sarvam (paid): about ${estimate.characters} characters, roughly ₹${estimate.estimatedInr}. Approve the cost to continue.`,
      estimate
    );
  }

  logger.info({ characters: estimate.characters, model: settings.model, language }, '[VOICEOVER] Synthesizing speech via Sarvam');
  const pieces: Buffer[] = [];
  for (const chunk of splitForSarvam(text)) pieces.push(await requestPiece(chunk, language, settings));
  const buffer = await toMp3(pieces);

  await fs.mkdir(CACHE_DIR, { recursive: true });
  await fs.writeFile(path.join(CACHE_DIR, `${key}.mp3`), buffer);
  return { buffer, fromCache: false, estimate };
}
