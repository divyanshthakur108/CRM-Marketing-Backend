/**
 * One shared language type for voiceover, captions and AI copy.
 *
 * - 'hi' Hindi, 'en' English, 'pa' Punjabi, 'hinglish' Hindi/Punjabi words in Roman letters (captions and
 *   scripts only; the voice for it is Hindi).
 * - The API and the database already use the long names ('English', 'Hindi', 'Hinglish'), so those keep
 *   working everywhere. `normalizeLanguage` accepts both forms, `toLegacyLanguage` goes back for storage.
 */
export type Language = 'hi' | 'en' | 'pa' | 'hinglish';

/** The names older API callers and stored documents use (Punjabi is new) */
export type LegacyLanguage = 'English' | 'Hindi' | 'Hinglish' | 'Punjabi';

/** Every spelling the API accepts for a language */
export const LANGUAGE_INPUTS = [
  'English',
  'Hindi',
  'Hinglish',
  'Punjabi',
  'en',
  'hi',
  'pa',
  'hinglish',
] as const;
export type LanguageInput = (typeof LANGUAGE_INPUTS)[number];

const FROM_INPUT: Record<string, Language> = {
  english: 'en',
  en: 'en',
  'en-in': 'en',
  hindi: 'hi',
  hi: 'hi',
  'hi-in': 'hi',
  punjabi: 'pa',
  panjabi: 'pa',
  pa: 'pa',
  'pa-in': 'pa',
  hinglish: 'hinglish',
};

const TO_LEGACY: Record<Language, LegacyLanguage> = {
  en: 'English',
  hi: 'Hindi',
  pa: 'Punjabi',
  hinglish: 'Hinglish',
};

/** Maps any accepted spelling to the shared code; undefined when it is not a supported language. */
export function normalizeLanguage(value: unknown): Language | undefined {
  if (typeof value !== 'string') return undefined;
  return FROM_INPUT[value.trim().toLowerCase()];
}

export function toLegacyLanguage(language: Language): LegacyLanguage {
  return TO_LEGACY[language];
}

/** BCP-47 code the Sarvam text-to-speech API expects. Hinglish is read by the Hindi voice. */
export function sarvamLanguageCode(language: Language): 'hi-IN' | 'en-IN' | 'pa-IN' {
  if (language === 'en') return 'en-IN';
  if (language === 'pa') return 'pa-IN';
  return 'hi-IN';
}

/** Language code for the generic Google voice. It cannot read Roman Hindi, so Hinglish stays 'en' as before. */
export function googleTtsLanguage(language: Language): 'hi' | 'en' | 'pa' {
  if (language === 'hi') return 'hi';
  if (language === 'pa') return 'pa';
  return 'en';
}

/** How to name the language and its script when asking an AI model to write text */
export function scriptInstruction(language: Language): string {
  switch (language) {
    case 'hi':
      return 'Hindi in Devanagari script (English words like BHK, RERA and site visit may stay in English)';
    case 'pa':
      return 'Punjabi in Gurmukhi script (English words like BHK, RERA and site visit may stay in English)';
    case 'en':
      return 'English';
    default:
      return 'Hinglish (Hindi words written in Roman letters, English words as they are)';
  }
}
