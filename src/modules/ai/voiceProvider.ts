import type { Language } from './languages.js';

/** 'unavailable' = no voice can speak this language with the current settings (never replaced by another language) */
export type VoiceProviderName = 'sarvam' | 'elevenlabs' | 'google' | 'unavailable';

export interface VoiceConfig {
  ttsProvider: 'elevenlabs' | 'google' | 'sarvam';
  sarvamKey: string;
  elevenLabsReady: boolean;
}

/**
 * Picks ONE provider for a whole voiceover (never per sentence, so a reel never changes voice halfway).
 *
 * 1. TTS_PROVIDER=sarvam: Sarvam for every language (a missing key is reported when it is used).
 * 2. Punjabi: Sarvam when a key exists, whatever TTS_PROVIDER says (the fixed ElevenLabs voice and the generic
 *    Google voice do not speak Punjabi well). Without a key it is 'unavailable': never the Google or English
 *    voice instead.
 * 3. TTS_PROVIDER=elevenlabs and fully configured: ElevenLabs (the fixed voice).
 * 4. Otherwise: Google (free, generic).
 */
export function pickVoiceProvider(language: Language, config: VoiceConfig): VoiceProviderName {
  if (config.ttsProvider === 'sarvam') return 'sarvam';
  if (language === 'pa') return config.sarvamKey ? 'sarvam' : 'unavailable';
  if (config.ttsProvider === 'elevenlabs' && config.elevenLabsReady) return 'elevenlabs';
  return 'google';
}
