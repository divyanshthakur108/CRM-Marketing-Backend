/** What a housing ad may ask for. Sources: Meta Marketing API docs for special ad categories and basic targeting. */
import { AppError } from '../../utils/AppError.js';
import { assertHousingPolicyCompliance, ITargetingInput } from '../meta/housingPolicy.js';

/** RealCRM goal -> what Meta is asked for. CONVERSIONS needs a Meta Pixel, which RealCRM does not set up yet. */
export const GOALS = {
  SITE_VISIT: { objective: 'OUTCOME_TRAFFIC', optimizationGoal: 'LINK_CLICKS', destinationType: 'WEBSITE', callToAction: 'LEARN_MORE' },
  AWARENESS: { objective: 'OUTCOME_AWARENESS', optimizationGoal: 'REACH', destinationType: undefined, callToAction: 'LEARN_MORE' },
  LEAD_GEN: { objective: 'OUTCOME_LEADS', optimizationGoal: 'LEAD_GENERATION', destinationType: 'ON_AD', callToAction: 'SIGN_UP' },
} as const;
export type Goal = keyof typeof GOALS;

const MAX_DAYS = 90;
// Meta allows 17-80 km around a city; housing ads need at least 25 km in the US and Canada
const MIN_RADIUS_KM = 25;
const MAX_RADIUS_KM = 80;

export interface AdSettings {
  name: string;
  objective: Goal;
  dailyBudget: number;
  startDate: string;
  endDate: string;
  destinationUrl?: string;
  leadFormId?: string;
  locations: { countries: string[]; cities: Array<{ key: string; name?: string; radiusKm: number }> };
}

export const maxDailyBudget = () => Number(process.env.META_ADS_MAX_DAILY_BUDGET) || 5000;
/** Today in India, as yyyy-mm-dd */
export const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;

const invalid = (message: string): never => {
  throw new AppError(422, 'INVALID_AD_SETTINGS', message);
};
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

/** Only location may narrow a housing audience. Anything else is refused, not silently dropped. */
export function assertLocationOnlyTargeting(targeting: unknown): void {
  if (targeting === undefined || targeting === null) return;
  assertHousingPolicyCompliance(targeting as ITargetingInput, ['HOUSING'], 'PAUSED');
  const extra = Object.entries(targeting as Record<string, unknown>).filter(
    ([key, value]) => !((key === 'minAge' && value === 18) || (key === 'maxAge' && value === 65))
  );
  if (extra.length) {
    throw new AppError(422, 'HOUSING_POLICY_VIOLATION', `Housing ads can only be targeted by location (not allowed: ${extra.map(([k]) => k).join(', ')})`);
  }
}

export function parseAdSettings(body: Record<string, unknown>): AdSettings {
  assertLocationOnlyTargeting(body.targeting);
  const name = String(body.name || '').trim();
  if (!name) invalid('Give the campaign a name');

  const objective = (body.objective || 'SITE_VISIT') as Goal;
  if (!Object.prototype.hasOwnProperty.call(GOALS, objective)) invalid('Choose website visits, awareness or lead form as the goal');

  const dailyBudget = Number(body.dailyBudget);
  if (!Number.isFinite(dailyBudget) || dailyBudget <= 0) invalid('Daily budget must be greater than zero');
  if (dailyBudget > maxDailyBudget()) invalid(`Daily budget cannot be more than ${maxDailyBudget()}`);

  const { startDate, endDate } = body;
  if (!isDate(startDate) || !isDate(endDate)) return invalid('Choose a start date and an end date');
  if (startDate < today()) invalid('The start date cannot be in the past');
  if (endDate < startDate) invalid('The end date cannot be before the start date');
  if (daysBetween(startDate, endDate) > MAX_DAYS) invalid(`A campaign can run for at most ${MAX_DAYS} days`);

  const raw = (body.locations || {}) as { countries?: unknown; cities?: unknown };
  const countries = Array.isArray(raw.countries) && raw.countries.length ? raw.countries.map(String) : ['IN'];
  if (countries.some((c) => !/^[A-Z]{2}$/.test(c))) invalid('Countries must be two-letter codes such as IN');
  const cities = (Array.isArray(raw.cities) ? raw.cities : []).map((city) => {
    const { key, name: cityName, radiusKm } = city as { key?: unknown; name?: unknown; radiusKm?: unknown };
    const radius = Number(radiusKm);
    if (!key || !(radius >= MIN_RADIUS_KM && radius <= MAX_RADIUS_KM)) invalid(`Each city needs a radius from ${MIN_RADIUS_KM} to ${MAX_RADIUS_KM} km`);
    return { key: String(key), name: cityName ? String(cityName) : undefined, radiusKm: radius };
  });

  const destinationUrl = body.destinationUrl ? String(body.destinationUrl).trim() : undefined;
  const leadFormId = body.leadFormId ? String(body.leadFormId).trim() : undefined;
  if (objective === 'LEAD_GEN') {
    if (!leadFormId || !/^\d+$/.test(leadFormId)) invalid('A lead campaign needs the ID of a lead form made in Meta');
  } else if (!destinationUrl || !/^https:\/\/[^\s]+$/.test(destinationUrl)) {
    invalid('Enter the https link people open from the ad');
  }

  return { name, objective, dailyBudget, startDate, endDate, destinationUrl, leadFormId, locations: { countries, cities } };
}
