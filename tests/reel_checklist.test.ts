import { describe, it, expect } from 'vitest';
import { reelCheckRules, reelChecklistProblem, CHECK_KEYS } from '../src/modules/approvals/reelChecklist.js';

const facts = { projectName: 'Royal Green Heights', reraNumber: 'PBRERA-SAS81-PR0123', amenities: ['Clubhouse', 'Swimming Pool'] };
const plain = 'Short home tour: entrance, kitchen, bathroom and balcony. Real property footage. #hometour #realestate';
const none = { priceVerified: false, bedroomsVerified: false, amenitiesVerified: false, ctaVerified: false, reraDisclaimerVerified: false };
const all = { priceVerified: true, bedroomsVerified: true, amenitiesVerified: true, ctaVerified: true, reraDisclaimerVerified: true };
const na = (keys: readonly string[], reason = 'The post does not mention this at all') => keys.map((check) => ({ check, reason }));
const claimed = (text: string) => CHECK_KEYS.filter((k) => reelCheckRules(text, facts)[k].claimed);

describe('content-aware Reel checklist', () => {
  it('a plain room tour claims nothing, so every check may be marked not applicable with a reason', () => {
    expect(claimed(plain)).toEqual([]);
    expect(reelChecklistProblem(reelCheckRules(plain, facts), none, na(CHECK_KEYS))).toBeNull();
  });

  it('finds what the text claims', () => {
    expect(claimed('Homes from ₹1.5 Cr')).toEqual(['priceVerified', 'reraDisclaimerVerified']);
    expect(claimed('Spacious 3 BHK, 1800 sq ft')).toEqual(['bedroomsVerified', 'reraDisclaimerVerified']);
    expect(claimed('Enjoy the swimming pool and gym')).toEqual(['amenitiesVerified']);
    expect(claimed('Call us on +91 98765 43210')).toEqual(['ctaVerified']);
    expect(claimed('Welcome to Royal Green Heights')).toEqual(['reraDisclaimerVerified']);
  });

  it('a claimed topic cannot be marked not applicable', () => {
    const problem = reelChecklistProblem(reelCheckRules('3 BHK homes', facts), none, na(CHECK_KEYS));
    expect(problem).toMatch(/cannot be marked not applicable/i);
  });

  it('every check must be verified or not applicable with a real reason', () => {
    const rules = reelCheckRules(plain, facts);
    expect(reelChecklistProblem(rules, none, [])).toMatch(/verified or marked not applicable/i);
    expect(reelChecklistProblem(rules, undefined, na(CHECK_KEYS))).toBeNull();
    expect(reelChecklistProblem(rules, none, na(CHECK_KEYS, 'n/a'))).toMatch(/reason/i);
    expect(reelChecklistProblem(rules, all, [])).toBeNull();
    expect(reelChecklistProblem(rules, { ...all, ctaVerified: false }, na(['ctaVerified']))).toBeNull();
  });

  it('a RERA number that is not the project record one blocks approval, even when ticked', () => {
    expect(reelChecklistProblem(reelCheckRules('RERA: PBRERA-FAKE-999', facts), all, [])).toMatch(/RERA number/i);
    expect(reelChecklistProblem(reelCheckRules('RERA No. PBRERA-SAS81-PR0123', facts), all, [])).toBeNull();
  });
});
