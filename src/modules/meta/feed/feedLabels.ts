/**
 * Asset labels for Facebook feed photos (AGENTS.md): ACTUAL, ENHANCED, ILLUSTRATIVE.
 *
 * - The caption note is added by the server, inside the approved text, so an editor cannot strip it.
 * - A corner badge is drawn only for ILLUSTRATIVE and AI-ENHANCED images, on a COPY. ACTUAL photos and
 *   non-AI ENHANCED photos are never changed.
 * - Captions may not carry an invented RERA number: any RERA-like number must equal the project's own.
 */
import { AppError } from '../../../utils/AppError.js';

export const ASSET_LABELS = ['ACTUAL', 'ENHANCED', 'ILLUSTRATIVE'] as const;
export type AssetLabel = (typeof ASSET_LABELS)[number];
export type BadgeText = 'AI-enhanced' | 'Illustrative';

/** OUR product limit. Meta's Page Photos reference states no caption limit. */
export const CAPTION_MAX_CHARS = 2000;

export interface LabelChoice {
  label: AssetLabel;
  /** For ENHANCED: was the improvement made with AI? */
  aiAssisted?: boolean;
}

export function isAssetLabel(v: unknown): v is AssetLabel {
  return typeof v === 'string' && (ASSET_LABELS as readonly string[]).includes(v);
}

export function labelNote(c: LabelChoice): string {
  if (c.label === 'ENHANCED') return c.aiAssisted ? 'AI-enhanced image.' : 'Image enhanced.';
  if (c.label === 'ILLUSTRATIVE') return "Illustrative image. Artist's impression.";
  return '';
}

/** Which badge is drawn on the image copy (none for ACTUAL and non-AI ENHANCED) */
export function badgeFor(c: LabelChoice): BadgeText | null {
  if (c.label === 'ILLUSTRATIVE') return 'Illustrative';
  if (c.label === 'ENHANCED' && c.aiAssisted) return 'AI-enhanced';
  return null;
}

const countChars = (s: string) => [...s].length;

/** The exact text that is posted: the person's caption plus the label note */
export function composeCaption(caption: string, c: LabelChoice): string {
  const base = caption.trim();
  const note = labelNote(c);
  if (!note) return base;
  if (base.endsWith(note)) return base;
  return base ? `${base}\n\n${note}` : note;
}

const normalise = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * RERA-like numbers found in a text:
 *  - PRM/... style numbers,
 *  - any token that contains "RERA" and a digit (e.g. PBRERA-SAS81-PR0123),
 *  - a 6+ character token containing a digit within 40 characters after the word RERA ("RERA No: P52100012345").
 * Plain words such as "RERA registered" are not numbers and are left alone.
 */
export function findReraClaims(text: string): string[] {
  const found = new Set<string>();
  const token = /[A-Z0-9][A-Z0-9/-]{5,}/gi;
  const hasDigit = (s: string) => /\d/.test(s);

  for (const m of text.matchAll(/\bPRM\/[A-Z0-9/-]+/gi)) found.add(m[0]);
  for (const m of text.matchAll(token)) {
    if (/RERA/i.test(m[0]) && hasDigit(m[0])) found.add(m[0]);
  }
  for (const m of text.matchAll(/\bRERA\b/gi)) {
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 40);
    for (const t of after.matchAll(token)) {
      if (hasDigit(t[0])) {
        found.add(t[0]);
        break;
      }
    }
  }
  return [...found];
}

/** Refuses a caption that cannot be posted. `reraNumber` is the project's stored number ('' if none). */
export function assertCaptionUsable(finalCaption: string, reraNumber: string | undefined): void {
  if (!finalCaption.trim()) throw new AppError(422, 'CAPTION_EMPTY', 'Write a caption for the photo.');
  if (countChars(finalCaption) > CAPTION_MAX_CHARS) {
    throw new AppError(422, 'CAPTION_TOO_LONG', `The caption (with its image note) is longer than ${CAPTION_MAX_CHARS} characters, which is this app's limit for photo posts.`);
  }
  const claims = findReraClaims(finalCaption);
  if (!claims.length) return;
  const official = normalise(reraNumber || '');
  if (!official) {
    throw new AppError(422, 'RERA_NOT_ON_FILE', 'The caption contains a RERA registration number, but this project has none on file. Remove it, or add the real number to the project.');
  }
  for (const claim of claims) {
    if (normalise(claim) !== official) {
      throw new AppError(422, 'RERA_MISMATCH', "The caption contains a RERA number that does not match the project's registered number. Use the exact number on file or remove it.");
    }
  }
}
