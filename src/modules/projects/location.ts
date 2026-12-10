/**
 * Finds city, state and PIN code from the address typed for a property, using a map service:
 * Google Geocoding when GOOGLE_MAPS_API_KEY is set, otherwise OpenStreetMap (free, no key).
 * It fills in only when the matches agree. Anything uncertain goes back to the user to choose.
 */
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/AppError.js';

export interface LocationCandidate {
  label: string;
  city: string;
  state: string;
  pincode: string;
}

export interface SearchAnswer {
  candidates: LocationCandidate[];
  /** The service matched only part of what was asked */
  approximate: boolean;
}

export type LocationSearch = (query: string) => Promise<SearchAnswer>;

export interface LocationResult {
  status: 'found' | 'choose' | 'not_found';
  candidates: LocationCandidate[];
}

interface OsmItem {
  address?: Record<string, string | undefined>;
}

const candidate = (area: string, city: string, state: string, pincode: string): LocationCandidate => ({
  label: `${[area, city, state].filter((x, i, all) => x && all.indexOf(x) === i).join(', ')}${pincode ? ` ${pincode}` : ''}`,
  city,
  state,
  pincode,
});

export function parseOpenStreetMap(items: OsmItem[]): SearchAnswer {
  const candidates = items.flatMap((item) => {
    const a = item.address || {};
    const city = a.city || a.town || a.village || a.municipality || a.city_district || a.state_district || '';
    if (!city || !a.state) return [];
    return [candidate(a.suburb || a.neighbourhood || a.road || '', city, a.state, a.postcode || '')];
  });
  return { candidates, approximate: false };
}

interface GoogleAnswer {
  status: string;
  results?: Array<{
    partial_match?: boolean;
    formatted_address?: string;
    address_components: Array<{ long_name: string; types: string[] }>;
  }>;
}

export function parseGoogle(answer: GoogleAnswer): SearchAnswer {
  if (answer.status !== 'OK' && answer.status !== 'ZERO_RESULTS') {
    throw new Error(`Google Geocoding answered ${answer.status}`);
  }
  const results = answer.results || [];
  const candidates = results.flatMap((r) => {
    const get = (type: string) => r.address_components.find((c) => c.types.includes(type))?.long_name || '';
    const city = get('locality') || get('administrative_area_level_3') || get('administrative_area_level_2');
    const state = get('administrative_area_level_1');
    if (!city || !state) return [];
    const found = candidate(get('sublocality_level_1'), city, state, get('postal_code'));
    return [{ ...found, label: r.formatted_address || found.label }];
  });
  return { candidates, approximate: results.some((r) => r.partial_match) };
}

const same = (a: string, b: string) => a.toLowerCase().includes(b.toLowerCase()) || b.toLowerCase().includes(a.toLowerCase());

export async function lookupLocation(input: { address: string; city?: string }, search: LocationSearch): Promise<LocationResult> {
  const address = input.address.trim().replace(/\s+/g, ' ');
  const city = (input.city || '').trim();
  if (address.length < 3) throw AppError.badRequest('Type at least 3 letters of the address.', 'LOCATION_TOO_SHORT');
  const query = city && !address.toLowerCase().includes(city.toLowerCase()) ? `${address}, ${city}` : address;

  let answer = await search(query);
  // Long Indian addresses often name a road the map does not know: try the first and last part only
  const parts = query.split(',').map((p) => p.trim()).filter(Boolean);
  if (!answer.candidates.length && parts.length > 2) {
    answer = { ...(await search(`${parts[0]}, ${parts[parts.length - 1]}`)), approximate: true };
  }

  const ofCity = city ? answer.candidates.filter((c) => same(c.city, city)) : [];
  const matches = ofCity.length ? ofCity : answer.candidates;
  // one entry per city + state
  const candidates = matches.filter((c, i) => matches.findIndex((o) => o.city === c.city && o.state === c.state) === i).slice(0, 4);

  if (!candidates.length) return { status: 'not_found', candidates: [] };
  const certain = candidates.length === 1 && !answer.approximate && (!city || ofCity.length > 0);
  return { status: certain ? 'found' : 'choose', candidates };
}

// ── The real services ───────────────────────────────────────────────────────

const cache = new Map<string, SearchAnswer>();
let osmQueue: Promise<unknown> = Promise.resolve();

async function fetchJson<T>(url: string, headers?: Record<string, string>): Promise<T> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

const googleSearch: LocationSearch = async (query) => {
  const params = new URLSearchParams({ address: query, components: 'country:IN', key: env.GOOGLE_MAPS_API_KEY });
  return parseGoogle(await fetchJson<GoogleAnswer>(`https://maps.googleapis.com/maps/api/geocode/json?${params}`));
};

const openStreetMapSearch: LocationSearch = (query) => {
  const params = new URLSearchParams({ q: query, format: 'jsonv2', addressdetails: '1', countrycodes: 'in', limit: '5' });
  // The free service allows one request per second: run them one after another
  const run = osmQueue.then(async () => {
    const items = await fetchJson<OsmItem[]>(`https://nominatim.openstreetmap.org/search?${params}`, {
      'User-Agent': 'property-location-lookup/1.0',
      'Accept-Language': 'en',
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    return parseOpenStreetMap(items);
  });
  osmQueue = run.catch(() => undefined);
  return run;
};

export const mapSearch: LocationSearch = async (query) => {
  const key = query.toLowerCase();
  const cached = cache.get(key);
  if (cached) return cached;
  try {
    const answer = await (env.GOOGLE_MAPS_API_KEY ? googleSearch(query) : openStreetMapSearch(query));
    if (cache.size >= 500) cache.clear();
    cache.set(key, answer);
    return answer;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'Location lookup failed');
    throw new AppError(502, 'LOCATION_SERVICE_DOWN', 'The map service did not answer. Type the city and state yourself, or try again.');
  }
};
