import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  normalizeLanguage,
  toLegacyLanguage,
  sarvamLanguageCode,
  googleTtsLanguage,
  scriptInstruction,
  LANGUAGE_INPUTS,
} from '../src/modules/ai/languages.js';
import { generateCopySchema, generateCreativeSchema } from '../src/modules/ai/validation.js';
import { pickVoiceProvider, type VoiceConfig } from '../src/modules/ai/voiceProvider.js';
import {
  splitForSarvam,
  buildSarvamRequest,
  sarvamCacheKey,
  estimateSarvamCost,
  synthesizeWithSarvam,
  type SarvamSettings,
} from '../src/modules/ai/sarvamTts.js';

const settings: SarvamSettings = { apiKey: 'test-key', model: 'bulbul:v3', speaker: 'shubh', pricePer10kChars: 30 };

describe('language mapping', () => {
  it('maps the old API names and the new codes to one code', () => {
    expect(normalizeLanguage('Hindi')).toBe('hi');
    expect(normalizeLanguage('English')).toBe('en');
    expect(normalizeLanguage('Hinglish')).toBe('hinglish');
    expect(normalizeLanguage('Punjabi')).toBe('pa');
    expect(normalizeLanguage('pa')).toBe('pa');
    expect(normalizeLanguage('hi-IN')).toBe('hi');
    expect(normalizeLanguage(' PA-IN ')).toBe('pa');
  });

  it('returns undefined for anything else', () => {
    expect(normalizeLanguage('French')).toBeUndefined();
    expect(normalizeLanguage(undefined)).toBeUndefined();
    expect(normalizeLanguage(42)).toBeUndefined();
  });

  it('goes back to the long names used in the database', () => {
    expect(toLegacyLanguage('hi')).toBe('Hindi');
    expect(toLegacyLanguage('en')).toBe('English');
    expect(toLegacyLanguage('pa')).toBe('Punjabi');
    expect(toLegacyLanguage('hinglish')).toBe('Hinglish');
  });

  it('every accepted spelling round-trips', () => {
    for (const input of LANGUAGE_INPUTS) {
      expect(normalizeLanguage(input)).toBeDefined();
    }
  });

  it('gives Sarvam and Google the right language codes', () => {
    expect(sarvamLanguageCode('hi')).toBe('hi-IN');
    expect(sarvamLanguageCode('en')).toBe('en-IN');
    expect(sarvamLanguageCode('pa')).toBe('pa-IN');
    expect(sarvamLanguageCode('hinglish')).toBe('hi-IN');
    // old behaviour kept: only Hindi used the Hindi Google voice, Hinglish and English used 'en'
    expect(googleTtsLanguage('hi')).toBe('hi');
    expect(googleTtsLanguage('hinglish')).toBe('en');
    expect(googleTtsLanguage('en')).toBe('en');
    expect(googleTtsLanguage('pa')).toBe('pa');
  });

  it('asks for Gurmukhi script for Punjabi scripts', () => {
    expect(scriptInstruction('pa')).toContain('Gurmukhi');
    expect(scriptInstruction('hi')).toContain('Devanagari');
  });
});

describe('API validation keeps old values working and adds Punjabi', () => {
  it('copy: old names still pass and stay as the long name', () => {
    expect(generateCopySchema.parse({ projectName: 'Skyline', language: 'Hindi' }).language).toBe('Hindi');
    expect(generateCopySchema.parse({ projectName: 'Skyline', language: 'Hinglish' }).language).toBe('Hinglish');
    expect(generateCopySchema.parse({ projectName: 'Skyline' }).language).toBe('English');
  });

  it('copy: Punjabi and short codes are accepted', () => {
    expect(generateCopySchema.parse({ projectName: 'Skyline', language: 'Punjabi' }).language).toBe('Punjabi');
    expect(generateCopySchema.parse({ projectName: 'Skyline', language: 'pa' }).language).toBe('Punjabi');
    expect(generateCopySchema.parse({ projectName: 'Skyline', language: 'en' }).language).toBe('English');
  });

  it('creative: optional, and rejects unknown languages', () => {
    expect(generateCreativeSchema.parse({ planItemId: 'x' }).language).toBeUndefined();
    expect(generateCreativeSchema.parse({ planItemId: 'x', language: 'hi' }).language).toBe('Hindi');
    expect(generateCreativeSchema.safeParse({ planItemId: 'x', language: 'French' }).success).toBe(false);
  });
});

describe('voice provider selection', () => {
  const base: VoiceConfig = { ttsProvider: 'google', sarvamKey: '', elevenLabsReady: false };

  it('defaults to Google', () => {
    for (const l of ['hi', 'en', 'hinglish'] as const) expect(pickVoiceProvider(l, base)).toBe('google');
  });

  it('uses ElevenLabs only when it is chosen and fully set up', () => {
    expect(pickVoiceProvider('hi', { ...base, ttsProvider: 'elevenlabs', elevenLabsReady: true })).toBe('elevenlabs');
    expect(pickVoiceProvider('hi', { ...base, ttsProvider: 'elevenlabs', elevenLabsReady: false })).toBe('google');
  });

  it('TTS_PROVIDER=sarvam uses Sarvam for every language', () => {
    for (const l of ['hi', 'en', 'pa', 'hinglish'] as const) {
      expect(pickVoiceProvider(l, { ...base, ttsProvider: 'sarvam', sarvamKey: 'k' })).toBe('sarvam');
    }
  });

  it('Punjabi goes to Sarvam when a key exists, even if ElevenLabs is the default', () => {
    const cfg: VoiceConfig = { ttsProvider: 'elevenlabs', sarvamKey: 'k', elevenLabsReady: true };
    expect(pickVoiceProvider('pa', cfg)).toBe('sarvam');
    expect(pickVoiceProvider('hi', cfg)).toBe('elevenlabs');
  });

  it('Punjabi without a Sarvam key is unavailable, never Google or ElevenLabs', () => {
    expect(pickVoiceProvider('pa', base)).toBe('unavailable');
    expect(pickVoiceProvider('pa', { ...base, ttsProvider: 'elevenlabs', elevenLabsReady: true })).toBe('unavailable');
  });

  it('gives the same provider for every call in one configuration (one voice per reel)', () => {
    const cfg: VoiceConfig = { ttsProvider: 'sarvam', sarvamKey: 'k', elevenLabsReady: true };
    const picks = new Set(Array.from({ length: 10 }, () => pickVoiceProvider('hi', cfg)));
    expect(picks.size).toBe(1);
  });
});

describe('Sarvam request building', () => {
  it('builds the request body with the language code, speaker and model', () => {
    expect(buildSarvamRequest('ਸਤ ਸ੍ਰੀ ਅਕਾਲ', 'pa', settings)).toEqual({
      text: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ',
      target_language_code: 'pa-IN',
      speaker: 'shubh',
      model: 'bulbul:v3',
    });
    expect(buildSarvamRequest('Hello', 'en', settings).target_language_code).toBe('en-IN');
  });

  it('keeps short text in one piece and splits long text on sentence ends', () => {
    expect(splitForSarvam('Namaste.')).toEqual(['Namaste.']);
    expect(splitForSarvam('   ')).toEqual([]);
    const long = Array.from({ length: 40 }, (_, i) => `यह वाक्य संख्या ${i} है।`).join(' ');
    const parts = splitForSarvam(long, 200);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 200)).toBe(true);
    expect(parts.join(' ').replace(/\s+/g, ' ')).toBe(long.replace(/\s+/g, ' '));
  });

  it('cuts one endless sentence at word boundaries', () => {
    const parts = splitForSarvam(Array.from({ length: 100 }, () => 'word').join(' '), 100);
    expect(parts.every((p) => p.length <= 100)).toBe(true);
  });

  it('cache key changes with text, language, model and speaker, and is stable otherwise', () => {
    const a = sarvamCacheKey('Namaste', 'hi', settings);
    expect(sarvamCacheKey('Namaste', 'hi', settings)).toBe(a);
    expect(sarvamCacheKey('Namaste!', 'hi', settings)).not.toBe(a);
    expect(sarvamCacheKey('Namaste', 'pa', settings)).not.toBe(a);
    expect(sarvamCacheKey('Namaste', 'hi', { ...settings, speaker: 'other' })).not.toBe(a);
    expect(sarvamCacheKey('Namaste', 'hi', { ...settings, model: 'bulbul:v4-flash' })).not.toBe(a);
  });

  it('estimates the cost from characters and the configured price', () => {
    const est = estimateSarvamCost('a'.repeat(5000), settings);
    expect(est.characters).toBe(5000);
    expect(est.requests).toBe(3);
    expect(est.estimatedInr).toBe(15);
    expect(estimateSarvamCost('', settings).estimatedInr).toBe(0);
  });
});

describe('Sarvam synthesis gate', () => {
  const fetchSpy = vi.fn();
  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('stops with the estimate and makes no request when the cost is not approved', async () => {
    const text = `Unique text for the approval gate ${Date.now()}`;
    await expect(synthesizeWithSarvam(text, 'en', { settings })).rejects.toMatchObject({
      statusCode: 409,
      code: 'VOICE_COST_APPROVAL_REQUIRED',
      details: expect.objectContaining({ characters: text.length, provider: 'sarvam' }),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports a missing key clearly and makes no request', async () => {
    await expect(synthesizeWithSarvam('Hello', 'en', { approved: true, settings: { ...settings, apiKey: '' } })).rejects.toMatchObject({
      code: 'SARVAM_NOT_CONFIGURED',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses empty text', async () => {
    await expect(synthesizeWithSarvam('   ', 'en', { approved: true, settings })).rejects.toMatchObject({ code: 'VOICEOVER_EMPTY' });
  });
});
