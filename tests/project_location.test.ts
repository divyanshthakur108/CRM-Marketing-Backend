import { describe, expect, it } from 'vitest';
import { LocationCandidate, lookupLocation, parseGoogle, parseOpenStreetMap } from '../src/modules/projects/location.js';

const mohali: LocationCandidate = { label: 'Sector 117, Mohali, Punjab 160057', city: 'Mohali', state: 'Punjab', pincode: '160057' };
const otherMohali: LocationCandidate = { label: 'Mohali, Sagar, Madhya Pradesh', city: 'Sagar', state: 'Madhya Pradesh', pincode: '' };

/** Answers from a table of query → results, and records what was asked */
const fakeSearch = (table: Record<string, LocationCandidate[]>) => {
  const asked: string[] = [];
  const search = async (q: string) => {
    asked.push(q);
    return { candidates: table[q] || [], approximate: false };
  };
  return { search, asked };
};

describe('lookupLocation', () => {
  it('fills in the location when every match agrees on city and state', async () => {
    const { search } = fakeSearch({ 'Sector 117, Mohali': [mohali] });
    const r = await lookupLocation({ address: 'Sector 117, Mohali' }, search);
    expect(r.status).toBe('found');
    expect(r.candidates).toEqual([mohali]);
  });

  it('asks the user to choose when the name matches places in different states', async () => {
    const { search } = fakeSearch({ mohali: [mohali, otherMohali] });
    const r = await lookupLocation({ address: 'mohali' }, search);
    expect(r.status).toBe('choose');
    expect(r.candidates).toHaveLength(2);
  });

  it('uses the city the user typed to settle between matches', async () => {
    const { search } = fakeSearch({ 'Sector 117, Mohali': [otherMohali, mohali] });
    const r = await lookupLocation({ address: 'Sector 117', city: 'Mohali' }, search);
    expect(r.status).toBe('found');
    expect(r.candidates[0].state).toBe('Punjab');
  });

  it('never fills automatically from a shortened address: it asks first', async () => {
    const { search, asked } = fakeSearch({ 'Sector 63, Gurugram': [{ label: 'Sector 63, Gurugram, Haryana', city: 'Gurugram', state: 'Haryana', pincode: '122101' }] });
    const r = await lookupLocation({ address: 'Sector 63, Golf Course Extension Road, Gurugram' }, search);
    expect(asked).toEqual(['Sector 63, Golf Course Extension Road, Gurugram', 'Sector 63, Gurugram']);
    expect(r.status).toBe('choose');
  });

  it('says it could not find the place instead of guessing', async () => {
    const { search } = fakeSearch({});
    const r = await lookupLocation({ address: 'jai laxmi talwara' }, search);
    expect(r.status).toBe('not_found');
    expect(r.candidates).toEqual([]);
  });

  it('refuses an address too short to look up', async () => {
    const { search, asked } = fakeSearch({});
    await expect(lookupLocation({ address: ' a ' }, search)).rejects.toThrow(/at least 3/);
    expect(asked).toEqual([]);
  });
});

describe('reading map service answers', () => {
  it('reads an OpenStreetMap result', () => {
    const r = parseOpenStreetMap([{ address: { suburb: 'Sector 117', city: 'Mohali', state: 'Punjab', postcode: '160057' } }]);
    expect(r.candidates).toEqual([mohali]);
  });

  it('drops results without a state or city', () => {
    expect(parseOpenStreetMap([{ address: { country: 'India' } }]).candidates).toEqual([]);
  });

  it('reads a Google result and marks a partial match as approximate', () => {
    const r = parseGoogle({
      status: 'OK',
      results: [
        {
          partial_match: true,
          formatted_address: 'Sector 117, Mohali, Punjab 160057, India',
          address_components: [
            { long_name: 'Mohali', types: ['locality'] },
            { long_name: 'Punjab', types: ['administrative_area_level_1'] },
            { long_name: '160057', types: ['postal_code'] },
          ],
        },
      ],
    });
    expect(r.approximate).toBe(true);
    expect(r.candidates[0]).toMatchObject({ city: 'Mohali', state: 'Punjab', pincode: '160057' });
  });

  it('reports a rejected Google key as an error, not as "no such place"', () => {
    expect(() => parseGoogle({ status: 'REQUEST_DENIED' })).toThrow(/REQUEST_DENIED/);
  });
});
