import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError.js';
import { env } from '../../../config/env.js';
import { logger } from '../../../config/logger.js';
import { probeMedia } from '../../../utils/ffmpeg.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { getTodayGeminiUsage, recordGeminiUsage } from '../../videolab/cacheModel.js';
import { CreativeLabProject } from '../model.js';
import { tenantFolder } from '../tenantGuard.js';
import type { Language } from './synth.js';
import { CreativeLabVoice, ICreativeLabVoice, IVoiceLine, VoiceStatus } from './model.js';

/**
 * Punjabi narration with the approved presenter voice (Gemini TTS, voice "Puck").
 * Rules carried over from the Step 3/4 tests:
 *  - one request per take, no retry, no fallback model (a failure stops and says why);
 *  - runs only after the user confirms the free-tier request in the UI;
 *  - refuses when today's free Gemini requests are used up;
 *  - the take must be listened to and approved before a reel can use it.
 */
export const VOICE_NAME = 'Puck';
export const VOICE_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
export const MAX_LINES = 12;
export const MAX_CHARS = 1500;
/** Voice takes one client may start per day (each is one free Gemini request); keeps one client from using up the shared daily limit */
export const ORG_DAILY_VOICE_LIMIT = Number(process.env.CREATIVE_LAB_ORG_DAILY_VOICE_LIMIT || 6);

export type Pace = 'slow' | 'normal' | 'brisk';
const PACE_TEXT: Record<Pace, string> = {
  slow: 'A little slower than conversational speed, calm and clear.',
  normal: 'Comfortable conversational speed, the same tone throughout.',
  brisk: 'A little quicker than conversational speed, upbeat, still clear.',
};

const SPEAKER: Record<Language, [string, string]> = {
  pa: [
    'Read the Punjabi transcript below aloud as a young Punjabi Sikh man who presents real estate.',
    'Authentic Punjabi accent and pronunciation, warm, confident and energetic, with natural expression.',
  ],
  hi: [
    'Read the Hindi transcript below aloud as a young Indian man who presents real estate.',
    'Natural Hindi accent and pronunciation, warm, confident and energetic, with natural expression.',
  ],
  en: [
    'Read the English transcript below aloud as a young Indian man who presents real estate.',
    'Clear Indian English, warm, confident and energetic, with natural expression.',
  ],
};

export function buildVoicePrompt(lines: IVoiceLine[], pace: Pace, language: Language = 'pa'): string {
  return [
    ...SPEAKER[language],
    `${PACE_TEXT[pace]} A short breath of about half a second between paragraphs,`,
    'no long silences. Read only the transcript.',
    '',
    'Transcript:',
    lines.map((l) => l.text).join('\n\n'),
  ].join('\n');
}

export interface SpeechResult {
  audio: Buffer;
  mimeType: string;
}
export type SpeechSynthesizer = (args: { prompt: string; voiceName: string; model: string }) => Promise<SpeechResult>;

let synthOverride: SpeechSynthesizer | null = null;
/** Tests only: replaces the real Gemini request */
export const setSpeechSynthesizerOverride = (fn: SpeechSynthesizer | null) => {
  synthOverride = fn;
};

const geminiSynth: SpeechSynthesizer = async ({ prompt, voiceName, model }) => {
  if (!env.GEMINI_API_KEY) throw AppError.badRequest('The Gemini key is not set on the server, so a voice cannot be made.', 'VOICE_NO_KEY');
  const res = await new GoogleGenAI({ apiKey: env.GEMINI_API_KEY }).models.generateContent({
    model,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
  });
  const part = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part?.inlineData?.data) throw new Error(`The speech model returned no audio (${res.candidates?.[0]?.finishReason || 'no reason given'})`);
  return { audio: Buffer.from(part.inlineData.data, 'base64'), mimeType: part.inlineData.mimeType || 'audio/L16;rate=24000' };
};

export function wavFromPcm(pcm: Buffer, rate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Turns what the speech model sent into a playable file (raw PCM gets a WAV header) */
export function toPlayable(result: SpeechResult): { buffer: Buffer; ext: 'wav' | 'mp3' } {
  if (/mp3|mpeg/i.test(result.mimeType)) return { buffer: result.audio, ext: 'mp3' };
  if (/L16|pcm/i.test(result.mimeType)) {
    const rate = Number(/rate=(\d+)/.exec(result.mimeType)?.[1] || 24000);
    return { buffer: wavFromPcm(result.audio, rate), ext: 'wav' };
  }
  return { buffer: result.audio, ext: 'wav' };
}

/** Plain-language message for the usual speech-model failures (the key is never shown) */
export function voiceErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const clean = raw.replace(/AIza[\w-]+/g, '[key]').slice(0, 300);
  if (/429|quota|RESOURCE_EXHAUSTED|rate/i.test(raw)) return 'Gemini free requests are used up for now. Try again after the daily reset; nothing was charged.';
  if (/403|permission|API key|PERMISSION_DENIED/i.test(raw)) return 'Gemini refused the key for the speech model. Check the key and the project in Google AI Studio.';
  if (/404|not found|not supported/i.test(raw)) return `The speech model "${VOICE_MODEL}" is not available for this key. ${clean}`;
  return clean;
}

export interface VoiceRequest {
  lines: IVoiceLine[];
  pace?: Pace;
  language?: Language;
  /** The person confirmed that this uses one free-tier Gemini request */
  confirmFreeRequest?: boolean;
}

export interface VoiceEstimate {
  requests: 1;
  usd: 0;
  freeTierOnly: true;
  model: string;
  voice: string;
  requestsToday: number;
  dailyLimit: number;
  remainingToday: number;
  characters: number;
  note: string;
}

export function cleanLines(input: unknown): IVoiceLine[] {
  if (!Array.isArray(input) || !input.length) throw AppError.badRequest('Write the narration first: at least one line.', 'VOICE_NO_SCRIPT');
  if (input.length > MAX_LINES) throw AppError.badRequest(`Use at most ${MAX_LINES} lines for one take.`, 'VOICE_TOO_MANY_LINES');
  const lines = input
    .map((l) => ({ text: String((l as IVoiceLine)?.text ?? '').trim(), caption: String((l as IVoiceLine)?.caption ?? '').trim() || undefined }))
    .filter((l) => l.text);
  if (!lines.length) throw AppError.badRequest('Write the narration first: at least one line.', 'VOICE_NO_SCRIPT');
  const chars = lines.reduce((n, l) => n + l.text.length, 0);
  if (chars > MAX_CHARS) throw AppError.badRequest(`The narration is ${chars} characters; the limit for one take is ${MAX_CHARS}.`, 'VOICE_TOO_LONG');
  return lines;
}

export class VoiceService {
  private chain: Promise<void> = Promise.resolve();

  async estimate(lines: unknown): Promise<VoiceEstimate> {
    const clean = cleanLines(lines);
    const usage = await getTodayGeminiUsage();
    return {
      requests: 1,
      usd: 0,
      freeTierOnly: true,
      model: VOICE_MODEL,
      voice: VOICE_NAME,
      requestsToday: usage.totalCount,
      dailyLimit: usage.limit,
      remainingToday: Math.max(0, usage.limit - usage.totalCount),
      characters: clean.reduce((n, l) => n + l.text.length, 0),
      note: 'One request on the free Gemini tier, no money. It is only free if the key belongs to a project with no billing account.',
    };
  }

  async list(projectId: string) {
    return CreativeLabVoice.find({ projectId }).sort({ createdAt: -1 }).limit(30).lean();
  }

  /** Starts one take. Returns at once; the audio is made in the background and the page polls */
  async create(projectId: string, userId: string, req: VoiceRequest): Promise<ICreativeLabVoice> {
    const project = await CreativeLabProject.findById(projectId);
    if (!project) throw AppError.notFound('Project not found');
    const lines = cleanLines(req.lines);
    if (req.confirmFreeRequest !== true) {
      throw AppError.badRequest('Confirm the one free Gemini request before making a voice.', 'VOICE_NOT_CONFIRMED');
    }
    if (!synthOverride && !env.GEMINI_API_KEY) throw AppError.badRequest('The Gemini key is not set on the server, so a voice cannot be made.', 'VOICE_NO_KEY');
    const usage = await getTodayGeminiUsage();
    if (usage.totalCount >= usage.limit) {
      throw AppError.badRequest(`Today's ${usage.limit} free Gemini requests are used up. Try again after the daily reset.`, 'VOICE_LIMIT');
    }
    if (await CreativeLabVoice.exists({ projectId, status: 'WORKING' })) {
      throw AppError.badRequest('A voice is already being made for this project. Wait for it to finish.', 'VOICE_BUSY');
    }
    const pace: Pace = req.pace === 'slow' || req.pace === 'brisk' ? req.pace : 'normal';
    if (project.organizationId) {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const used = await CreativeLabVoice.countDocuments({ organizationId: project.organizationId, createdAt: { $gte: since } });
      if (used >= ORG_DAILY_VOICE_LIMIT) {
        throw AppError.badRequest(`This client has made ${used} voice takes in the last 24 hours (limit ${ORG_DAILY_VOICE_LIMIT}). Try again later or ask an administrator to raise the limit.`, 'VOICE_CLIENT_LIMIT');
      }
    }
    const doc = await CreativeLabVoice.create({
      organizationId: project.organizationId,
      projectId, createdBy: new Types.ObjectId(userId), voiceName: VOICE_NAME, ttsModel: VOICE_MODEL, pace, language: req.language || 'pa', lines, status: 'WORKING',
    });
    this.chain = this.chain.then(() => this.run(String(doc._id))).catch(() => undefined);
    return doc;
  }

  waitForIdle() {
    return this.chain;
  }

  private async run(id: string) {
    const doc = await CreativeLabVoice.findById(id);
    if (!doc || doc.status !== 'WORKING') return;
    const fail = async (message: string) => {
      doc.status = 'FAILED';
      doc.error = message;
      await doc.save();
    };
    try {
      doc.requests = 1; // counted before the call: a failed call may still have used a free request
      await doc.save();
      await recordGeminiUsage(`${doc.ttsModel} (voice)`);
      const synth = synthOverride || geminiSynth;
      const result = await synth({ prompt: buildVoicePrompt(doc.lines, doc.pace, doc.language || 'pa'), voiceName: doc.voiceName, model: doc.ttsModel });
      const { buffer, ext } = toPlayable(result);
      const tmp = path.join(os.tmpdir(), `lab-voice-${crypto.randomUUID()}.${ext}`);
      await fsp.writeFile(tmp, buffer);
      try {
        const probe = await probeMedia(tmp);
        doc.durationSeconds = Math.round(probe.durationSeconds * 100) / 100;
      } finally {
        await fsp.rm(tmp, { force: true });
      }
      if (!doc.durationSeconds || doc.durationSeconds < 0.5) throw new Error('The audio that came back is empty.');
      const stored = await defaultStorage.upload({ buffer, filename: `voice.${ext}`, mimetype: ext === 'mp3' ? 'audio/mpeg' : 'audio/wav' }, tenantFolder(doc.organizationId, 'studio/voice'));
      doc.key = stored.key;
      doc.url = stored.url;
      doc.status = 'READY';
      doc.error = undefined;
      await doc.save();
    } catch (err) {
      logger.warn({ err: voiceErrorMessage(err), id }, 'Creative Lab: voice take failed');
      await fail(voiceErrorMessage(err));
    }
  }

  async setStatus(voiceId: string, status: Extract<VoiceStatus, 'APPROVED' | 'REJECTED' | 'READY'>) {
    const doc = await CreativeLabVoice.findById(voiceId);
    if (!doc) throw AppError.notFound('Voice not found');
    if (!['READY', 'APPROVED', 'REJECTED'].includes(doc.status)) throw AppError.badRequest('Only a finished voice can be approved or rejected.');
    doc.status = status;
    await doc.save();
    return doc;
  }

  async remove(voiceId: string) {
    const doc = await CreativeLabVoice.findById(voiceId);
    if (!doc) throw AppError.notFound('Voice not found');
    if (doc.status === 'WORKING') throw AppError.badRequest('This voice is still being made.');
    await doc.deleteOne();
    return { deleted: true };
  }
}

export const voiceService = new VoiceService();
