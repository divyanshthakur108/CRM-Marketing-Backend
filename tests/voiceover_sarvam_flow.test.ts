import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';

// ffmpeg is not needed here: the "conversion" just writes a placeholder MP3
vi.mock('../src/utils/ffmpeg.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/ffmpeg.js')>();
  return {
    ...actual,
    runFfmpeg: vi.fn(async (args: string[]) => {
      await fs.writeFile(args[args.length - 1], Buffer.from('FAKE-MP3'));
      return { ms: 1 } as never;
    }),
  };
});

import { env } from '../src/config/env.js';
import { voiceoverService } from '../src/modules/ai/voiceoverService.js';
import { estimateSarvamCost, sarvamCacheKey, sarvamSettings } from '../src/modules/ai/sarvamTts.js';

const CACHE_DIR = path.resolve(process.cwd(), 'storage', 'cache', 'voiceover');
const fetchSpy = vi.fn();
const saved = { key: env.SARVAM_API_KEY, provider: env.TTS_PROVIDER };
let cacheFile = '';

beforeEach(() => {
  fetchSpy.mockReset();
  fetchSpy.mockResolvedValue({
    ok: true,
    json: async () => ({ audios: [Buffer.from('RIFFWAVE').toString('base64')] }),
  });
  vi.stubGlobal('fetch', fetchSpy);
  vi.spyOn(voiceoverService, 'getAudioDuration').mockResolvedValue(6);
  env.SARVAM_API_KEY = 'test-key';
  env.TTS_PROVIDER = 'google';
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  env.SARVAM_API_KEY = saved.key;
  env.TTS_PROVIDER = saved.provider;
  if (cacheFile) await fs.rm(cacheFile, { force: true });
  cacheFile = '';
});

describe('presenter voiceover in Punjabi through Sarvam', () => {
  const text = `ਸਤ ਸ੍ਰੀ ਅਕਾਲ, ਸਾਡੇ ਨਵੇਂ ਪ੍ਰੋਜੈਕਟ ਵਿੱਚ ਤੁਹਾਡਾ ਸਵਾਗਤ ਹੈ ${Date.now()}`;

  it('asks for approval first and calls nothing', async () => {
    await expect(voiceoverService.synthesizeSpeech(text, { language: 'Punjabi' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'VOICE_COST_APPROVAL_REQUIRED',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends one pa-IN request with the configured model and speaker once approved, then reuses the cache', async () => {
    cacheFile = path.join(CACHE_DIR, `${sarvamCacheKey(text.replace(/\s+/g, ' ').trim(), 'pa', sarvamSettings())}.mp3`);

    const first = await voiceoverService.synthesizeSpeech(text, { language: 'pa', approvedCost: true });
    expect(first.buffer.toString()).toBe('FAKE-MP3');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.sarvam.ai/text-to-speech');
    expect(init.headers['api-subscription-key']).toBe('test-key');
    expect(JSON.parse(init.body)).toMatchObject({ target_language_code: 'pa-IN', model: env.SARVAM_TTS_MODEL, speaker: env.SARVAM_TTS_SPEAKER });

    // the same text again: no request, and no approval needed because it costs nothing
    const second = await voiceoverService.synthesizeSpeech(text, { language: 'Punjabi' });
    expect(second.buffer.toString()).toBe('FAKE-MP3');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('Punjabi without a Sarvam key is a clear error and never reaches Google, English or Sarvam', async () => {
    env.SARVAM_API_KEY = '';
    const google = await import('google-tts-api');
    const spy = vi.spyOn(google, 'getAllAudioBase64');
    for (const language of ['Punjabi', 'pa']) {
      await expect(voiceoverService.synthesizeSpeech('ਸਤ ਸ੍ਰੀ ਅਕਾਲ', { language, approvedCost: true })).rejects.toMatchObject({
        code: 'VOICE_LANGUAGE_UNAVAILABLE',
        message: expect.stringContaining('Punjabi voice needs Sarvam'),
      });
    }
    expect(() => voiceoverService.assertLanguageAvailable('Punjabi')).toThrowError(/SARVAM_API_KEY/);
    expect(spy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Hindi and English still work without a Sarvam key', () => {
    env.SARVAM_API_KEY = '';
    expect(() => voiceoverService.assertLanguageAvailable('Hindi')).not.toThrow();
    expect(() => voiceoverService.assertLanguageAvailable('English')).not.toThrow();
    expect(() => voiceoverService.assertLanguageAvailable('Hinglish')).not.toThrow();
  });

  it('the price per 10,000 characters comes from SARVAM_TTS_PRICE_PER_10K_INR', () => {
    const before = env.SARVAM_TTS_PRICE_PER_10K_INR;
    env.SARVAM_TTS_PRICE_PER_10K_INR = 20;
    try {
      expect(sarvamSettings().pricePer10kChars).toBe(20);
      expect(estimateSarvamCost('a'.repeat(10000)).estimatedInr).toBe(20);
    } finally {
      env.SARVAM_TTS_PRICE_PER_10K_INR = before;
    }
  });

  it('Hindi and English keep using the old Google path when Sarvam is not chosen', async () => {
    // no Sarvam request is ever made for them: with the key set but TTS_PROVIDER=google, only Punjabi goes to Sarvam
    const google = await import('google-tts-api');
    const spy = vi.spyOn(google, 'getAllAudioBase64').mockResolvedValue([{ base64: Buffer.from('G').toString('base64'), shortText: 'x' }] as never);
    await voiceoverService.synthesizeSpeech('Namaste', { language: 'Hindi' });
    await voiceoverService.synthesizeSpeech('Hello', { language: 'English' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(spy.mock.calls[0][1]).toMatchObject({ lang: 'hi' });
    expect(spy.mock.calls[1][1]).toMatchObject({ lang: 'en' });
  });
});
