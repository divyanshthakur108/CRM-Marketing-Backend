import type { Language } from './languages.js';

export type VoiceProviderName = 'sarvam' | 'elevenlabs' | 'google';

export interface VoiceConfig {
  ttsProvider: 'elevenlabs' | 'google' | 'sarvam';
  sarvamKey: string;
  elevenLabsReady: boolean;
}

/**
 * Picks ONE provider for a whole voiceover (never per sentence, so a reel never changes voice halfway).
 *
 * 1. TTS_PROVIDER=sarvam: Sarvam for every language (a missing key is reported when it is used).
 * 2. Punjabi with a Sarvam key: Sarvam, even if another provider is configured. The fixed ElevenLabs voice and
 *    the generic Google voice do not speak Punjabi well, and a clear paid option beats a bad free one.
 * 3. TTS_PROVIDER=elevenlabs and fully configured: ElevenLabs (the fixed voice).
 * 4. Otherwise: Google (free, generic).
 */
export function pickVoiceProvider(language: Language, config: VoiceConfig): VoiceProviderName {
  if (config.ttsProvider === 'sarvam') return 'sarvam';
  if (language === 'pa' && config.sarvamKey) return 'sarvam';
  if (config.ttsProvider === 'elevenlabs' && config.elevenLabsReady) return 'elevenlabs';
  return 'google';
}
