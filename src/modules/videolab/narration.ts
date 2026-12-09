/**
 * Video Lab narration: a typed script, spoken by Sarvam, mixed into the reel.
 * The pure parts (settings, filter text, length checks) are separate from the paid synthesis so they can be tested.
 * The narration is mixed into the voice track BEFORE the music step, so the music ducks under it like under speech.
 */
import crypto from 'crypto';
import { AppError } from '../../utils/AppError.js';
import { defaultStorage } from '../../storage/localStorage.adapter.js';
import { probeMedia } from '../../utils/ffmpeg.js';
import { synthesizeWithSarvam, estimateSarvamCost, isSarvamCached, sarvamCacheKey, sarvamSettings } from '../ai/sarvamTts.js';
import type { Language } from '../ai/languages.js';

export const NARRATION_LANGUAGES = ['hi', 'en', 'pa', 'hinglish'] as const;
export const CLIP_AUDIO_MODES = ['keep', 'duck', 'mute'] as const;
export type ClipAudioMode = (typeof CLIP_AUDIO_MODES)[number];

/** About 1.5 minutes of speech, about ₹4.50 at ₹30 per 10,000 characters */
export const NARRATION_MAX_CHARS = 1500;
/** How far past the end of the reel (before the end card) the narration may run, to allow for rounding */
const OVERRUN_TOLERANCE_SECONDS = 0.3;

/** What the page sends */
export interface NarrationRequest {
  text: string;
  language: Language;
  /** Seconds into the reel where the voice starts */
  startOffset?: number;
  clipAudio?: ClipAudioMode;
  /** The person has seen the estimate and accepted the cost */
  approved?: boolean;
}

/** What the recipe keeps: the finished audio, not the text */
export interface RecipeNarration {
  key: string;
  language: Language;
  startOffset: number;
  clipAudio: ClipAudioMode;
  characters: number;
  seconds: number;
}

export const DEFAULT_CLIP_AUDIO: ClipAudioMode = 'duck';

/** Tidies the typed script: same spacing the voice engine will get */
export function cleanNarrationText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function normalizeNarration(raw: NarrationRequest | null | undefined): (Required<Omit<NarrationRequest, 'approved'>>) | null {
  if (!raw) return null;
  const text = cleanNarrationText(raw.text || '');
  if (!text) return null;
  return {
    text,
    language: raw.language,
    startOffset: Math.max(0, raw.startOffset ?? 0),
    clipAudio: raw.clipAudio ?? DEFAULT_CLIP_AUDIO,
  };
}

/**
 * Filter graph that puts the narration (input 1) into the voice track (input 0).
 *  keep: the clip sound stays as it is.
 *  duck: the clip sound is lowered while the narration speaks.
 *  mute: the clip sound is removed.
 */
export function narrationMixFilter(mode: ClipAudioMode, startOffsetSeconds: number): string {
  const ms = Math.round(Math.max(0, startOffsetSeconds) * 1000);
  const voice = `[1:a]aresample=48000,aformat=channel_layouts=stereo${ms > 0 ? `,adelay=${ms}|${ms}` : ''}`;
  const mix = 'amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]';
  if (mode === 'mute') return [`${voice}[n]`, `[0:a]volume=0[z]`, `[z][n]${mix}`].join(';');
  if (mode === 'duck') {
    return [
      `${voice},asplit=2[n][sc0]`,
      // padded with silence: otherwise the clip sound would stop when the (shorter) narration ends
      `[sc0]apad[sc]`,
      `[0:a][sc]sidechaincompress=threshold=0.02:ratio=6:attack=20:release=300[low]`,
      `[low][n]${mix}`,
    ].join(';');
  }
  return [`${voice}[n]`, `[0:a][n]${mix}`].join(';');
}

/**
 * Length of the reel before the end card, when it can be worked out from the request alone.
 * null = not known yet (the renderer checks again with the real length).
 */
export function estimateReelSeconds(
  cuts: Array<{ key: string; start: number; end?: number }>,
  clipSeconds: Record<string, number | undefined>,
  transitionSeconds: number,
  maxSecondsPerClip: number
): number | null {
  if (!cuts.length) return null;
  let total = 0;
  for (const cut of cuts) {
    const clipLen = clipSeconds[cut.key];
    const end = cut.end ?? (clipLen !== undefined ? Math.min(clipLen, cut.start + maxSecondsPerClip) : undefined);
    if (end === undefined) return null;
    total += Math.max(0, end - cut.start);
  }
  return Math.max(0, total - transitionSeconds * Math.max(0, cuts.length - 1));
}

/** The voice has to finish before the end card. Refuses with both lengths instead of cutting it off. */
export function assertNarrationFits(narrationSeconds: number, startOffset: number, reelSeconds: number | null): void {
  if (reelSeconds === null) return;
  const end = startOffset + narrationSeconds;
  if (end > reelSeconds + OVERRUN_TOLERANCE_SECONDS) {
    throw AppError.badRequest(
      `The narration (${round1(narrationSeconds)}s${startOffset > 0 ? `, starting at ${round1(startOffset)}s` : ''}) is longer than the reel before the end card (${round1(reelSeconds)}s). Shorten the script, start it earlier, or use longer clips.`,
      'NARRATION_TOO_LONG'
    );
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** A storage key shaped like every other Video Lab asset, the same for the same text/language/voice */
export function narrationAssetKey(text: string, language: Language): string {
  const hex = sarvamCacheKey(text, language, sarvamSettings());
  const h = crypto.createHash('sha1').update(hex).digest('hex');
  return `video-lab/assets/${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}.mp3`;
}

/** Free: how many characters, what it would cost, and whether it is already made (then it costs nothing) */
export async function estimateNarration(text: string, language: Language) {
  const clean = cleanNarrationText(text);
  const estimate = estimateSarvamCost(clean);
  const cached = clean ? await isSarvamCached(clean, language) : false;
  return {
    characters: estimate.characters,
    estimatedInr: cached ? 0 : estimate.estimatedInr,
    cached,
    maxCharacters: NARRATION_MAX_CHARS,
    note: cached ? 'This exact narration was made before, so it costs nothing now.' : estimate.note,
  };
}

/**
 * Makes the voice (paid unless it was made before) and stores it like any other Video Lab file.
 * Throws 409 VOICE_COST_APPROVAL_REQUIRED with the estimate until `approved` is true.
 */
export async function prepareNarration(req: NormalizedNarration, approved: boolean): Promise<RecipeNarration> {
  if (req.text.length > NARRATION_MAX_CHARS) {
    throw AppError.badRequest(`The narration is ${req.text.length} characters; the limit is ${NARRATION_MAX_CHARS}.`, 'NARRATION_TOO_LONG_TEXT');
  }
  const { buffer, estimate } = await synthesizeWithSarvam(req.text, req.language, { approved });
  const key = narrationAssetKey(req.text, req.language);
  await defaultStorage.upload({ buffer, filename: 'narration.mp3', mimetype: 'audio/mpeg' }, 'video-lab/assets', key);
  const seconds = Math.round((await probeMedia(await defaultStorage.ensureLocal(key))).durationSeconds * 10) / 10;
  return { key, language: req.language, startOffset: req.startOffset, clipAudio: req.clipAudio, characters: estimate.characters, seconds };
}

export type NormalizedNarration = NonNullable<ReturnType<typeof normalizeNarration>>;
