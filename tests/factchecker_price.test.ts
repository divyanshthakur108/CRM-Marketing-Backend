/**
 * FactChecker price matching: "Rs" / "INR" are currency only as standalone markers.
 * Regression for "offers 4 BHK" being read as "Rs 4". Pure logic, no database.
 */
import { describe, it, expect } from 'vitest';
import { FactChecker, VerifiedProjectFacts } from '../src/modules/ai/factChecker.js';

const facts: VerifiedProjectFacts = {
  projectName: 'Green Heights',
  category: 'RESIDENTIAL',
  city: 'Noida',
  minPrice: 4_000_000, // 40 lakh
  maxPrice: 10_000_000, // 1 crore
  priceDisplay: '₹40 Lakh - ₹1 Cr',
  allowedBhk: [2, 3, 4],
  allowedAmenities: [],
};
const check = (text: string) => FactChecker.verifyText(text, facts);
const priceIssues = (text: string) => check(text).issues.filter((i) => /price/i.test(i));

describe('FactChecker: currency matching', () => {
  it('does not read the letters "rs" inside ordinary words as currency', () => {
    for (const text of [
      'Offers 4 BHK residences',
      'The tower offers 4 BHK homes.',
      'Our towers 3 BHK flats',
      'Both doors 2 BHK units',
      'Letters 5 of a name',
      'Owners 2 floors up',
      'Hours 9 to 5 sales office',
      'Winters 3 months',
      'RS',
      'Perks 4 you',
    ]) {
      expect(priceIssues(text), text).toEqual([]);
      expect(check(text).verifiedFacts.some((f) => /Price claim/.test(f)), text).toBe(false);
    }
  });
  it('still detects "Rs" as a standalone marker, in any case and with or without a full stop', () => {
    for (const text of ['Starting at Rs 2 Cr', 'starting at rs 2 cr', 'STARTING AT RS 2 CR', 'Starting at Rs. 2 Cr', 'Starting at rs.2 cr', 'Only (Rs 2 Cr)', 'Price:Rs 2 Cr', 'Starting at Rs2 Cr']) {
      expect(priceIssues(text).length, text).toBe(1); // 2 Cr is above the approved range
    }
  });
  it('accepts legitimate prices inside the approved range (lakh and crore formats)', () => {
    for (const text of ['Starting at Rs 45 lakh', 'Starting at Rs 45 Lakhs', 'Rs. 45 L onwards', 'From ₹45 Lakh', 'From INR 45 Lakh', 'Rs 0.9 Cr', 'Rs 1 crore', 'Rs 1 Crore only', 'Price Rs 45 Lac']) {
      const r = check(text);
      expect(r.issues.filter((i) => /price/i.test(i)), text).toEqual([]);
      expect(r.verifiedFacts.some((f) => /Price claim/.test(f)), text).toBe(true);
    }
  });
  it('reads INR amounts, including Indian digit grouping', () => {
    expect(priceIssues('Price: INR 75,00,000')).toEqual([]); // 75 lakh, inside the range
    expect(check('Price: INR 75,00,000').verifiedFacts.some((f) => /Price claim/.test(f))).toBe(true);
    expect(priceIssues('Price: INR 7500000')).toEqual([]);
    expect(priceIssues('Price: INR 1,00,00,000')).toEqual([]); // exactly 1 crore
    expect(priceIssues('Price: inr 75,00,000')).toEqual([]);
    // and an out-of-range grouped amount is still caught, as the whole number (not as "2")
    const high = priceIssues('Price: INR 2,00,00,000');
    expect(high).toHaveLength(1);
    expect(high[0]).toMatch(/2,00,00,000/);
    expect(priceIssues('Price: INR 4,50,000')).toHaveLength(1); // 4.5 lakh is far below the range
  });
  it('still flags wrong prices, including decimals', () => {
    expect(priceIssues('Starting at Rs 12 lakh')).toHaveLength(1);
    expect(priceIssues('Starting at ₹3.5 Cr')).toHaveLength(1);
    expect(priceIssues('Starting at Rs 1.1 Cr')).toHaveLength(0); // within the 15% tolerance of 1 Cr
    expect(priceIssues('Starting at Rs 1.2 Cr')).toHaveLength(1); // just above it
    expect(priceIssues('Starting at Rs 1.5 Cr')).toHaveLength(1);
  });
  it('the unit must be a whole word, so "L" inside another word does not change the amount', () => {
    // "Rs 45 Lovely homes": 45 rupees, not 45 lakh. It is flagged as a tiny price, not read as 45 lakh.
    expect(priceIssues('Rs 45 Lovely homes')).toHaveLength(1);
    expect(priceIssues('Rs 45 L homes')).toEqual([]);
  });
  it('picks several prices out of one text independently', () => {
    const r = check('Offers 4 BHK from Rs 45 lakh. Penthouses at Rs 9 Cr.');
    expect(r.issues.filter((i) => /price/i.test(i))).toHaveLength(1); // only the 9 Cr
    expect(r.issues.join(' ')).toMatch(/9 Cr/);
  });
  it('leaves the other checks as they were (BHK and RERA)', () => {
    expect(check('Spacious 7 BHK homes').issues.join(' ')).toMatch(/7 BHK/);
    expect(check('Spacious 3 BHK homes').passed).toBe(true);
    expect(check('RERA No: UPRERAPRJ99999').issues.join(' ')).toMatch(/RERA/);
  });
});
