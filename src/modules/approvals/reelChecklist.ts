/**
 * Content-aware approval checks for scheduled Reels.
 *
 * A check is "claimed" when the post's text (title, caption, hashtags) talks about that topic: it then has to be
 * verified. A topic the text does not mention may instead be marked Not Applicable, with a written reason that is
 * stored with the decision. Only the TEXT is read automatically; what the video itself shows is the approver's job.
 */
export const CHECK_KEYS = ['priceVerified', 'bedroomsVerified', 'amenitiesVerified', 'ctaVerified', 'reraDisclaimerVerified'] as const;
export type CheckKey = (typeof CHECK_KEYS)[number];

export const MIN_REASON_LENGTH = 10;

const LABELS: Record<CheckKey, string> = {
  priceVerified: 'Price & payment',
  bedroomsVerified: 'Configuration & carpet area',
  amenitiesVerified: 'Amenities',
  ctaVerified: 'Call to action',
  reraDisclaimerVerified: 'RERA registration',
};

const PRICE = /₹|\brs\.?\s*\d|\binr\b|\blakhs?\b|\bcrores?\b|\d\s*cr\b|\bpric(e|es|ing)\b|\bemi\b|\bdiscount|\boffer\b|%\s*off|booking amount/i;
const CONFIGURATION = /bhk|sq\.?\s*(ft|feet|yd|yards?|m\b)|square (feet|foot|yards?)|carpet|super area|\bgaj\b|\b\d\s*bed(room)?s?\b/i;
const AMENITY = /amenit|club ?house|swimming|\bpool\b|\bgym\b|fitness|\bgarden|play area|parking|24\s*\/?\s*7 security|gated|\b(lift|elevator)s?\b|solar|power backup|cafeteria|lounge|jogging|ev charging|rainwater|fire safety|wi-?fi/i;
const CTA = /\b(call|contact|whatsapp|dm|book|visit us|enquir\w*|inquir\w*|register|message us|click|link in bio)\b|https?:|www\.|\+?\d[\d\s-]{8,}\d/i;
const RERA_NUMBER = /\brera\b(?:\s*(?:registration|reg\.?|no\.?|number|id))*\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{5,})/gi;

export interface ReelFacts {
  projectName?: string;
  reraNumber?: string;
  amenities?: string[];
}
export type CheckRules = Record<CheckKey, { claimed: boolean; problem?: string }>;
export type NotApplicable = Array<{ check: string; reason: string }>;

export function reelCheckRules(text: string, facts: ReelFacts = {}): CheckRules {
  const lower = text.toLowerCase();
  const price = PRICE.test(text);
  const configuration = CONFIGURATION.test(text);
  const amenities = AMENITY.test(text) || (facts.amenities || []).some((a) => a.trim().length > 3 && lower.includes(a.trim().toLowerCase()));
  const name = (facts.projectName || '').trim().toLowerCase();
  const advertisesProject = name.length > 3 && lower.includes(name);

  const known = (facts.reraNumber || '').trim().toLowerCase();
  const wrongNumber = [...text.matchAll(RERA_NUMBER)].map((m) => m[1]).find((n) => /\d/.test(n) && n.toLowerCase() !== known);

  return {
    priceVerified: { claimed: price },
    bedroomsVerified: { claimed: configuration },
    amenitiesVerified: { claimed: amenities },
    ctaVerified: { claimed: CTA.test(text) },
    reraDisclaimerVerified: {
      // a post that names the project, a price, a layout or a RERA number is an advertisement for it
      claimed: price || configuration || advertisesProject || /\brera\b/i.test(text),
      ...(wrongNumber ? { problem: `The RERA number "${wrongNumber}" in the text is not the one on the project record.` } : {}),
    },
  };
}

/** Why this Reel cannot be approved yet, or null when every check is settled */
export function reelChecklistProblem(rules: CheckRules, checklist: Partial<Record<CheckKey, boolean>> | undefined, notApplicable: NotApplicable = []): string | null {
  for (const key of CHECK_KEYS) {
    const rule = rules[key];
    if (rule.problem) return rule.problem;
    const skipped = notApplicable.find((n) => n.check === key);
    if (skipped) {
      if (rule.claimed) return `"${LABELS[key]}" cannot be marked not applicable: the text of this post mentions it.`;
      if (skipped.reason.trim().length < MIN_REASON_LENGTH) return `Write a reason (at least ${MIN_REASON_LENGTH} characters) why "${LABELS[key]}" does not apply.`;
    } else if (!checklist?.[key]) {
      return `"${LABELS[key]}" must be verified or marked not applicable.`;
    }
  }
  return null;
}

export const describeNotApplicable = (list: NotApplicable): string =>
  list.map((n) => `${LABELS[n.check as CheckKey] ?? n.check}: ${n.reason.trim()}`).join('; ');
