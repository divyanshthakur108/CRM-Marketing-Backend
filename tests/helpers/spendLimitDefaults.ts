/**
 * Tests written before the spending limits existed use budgets far above the real defaults (₹500 a day per client).
 * They are about other things, so they run with higher DEFAULT limits, set the same way an operator would (environment).
 * The limits themselves stay switched on; tests/ads_spend_limits.test.ts covers them with the real default numbers.
 */
const NAMES = [
  'META_ADS_DEFAULT_CLIENT_DAILY_LIMIT',
  'META_ADS_DEFAULT_CLIENT_MONTHLY_LIMIT',
  'META_ADS_DEFAULT_PLATFORM_DAILY_LIMIT',
  'META_ADS_DEFAULT_PLATFORM_MONTHLY_LIMIT',
] as const;

export function raiseSpendDefaults(): () => void {
  const before = NAMES.map((n) => process.env[n]);
  process.env.META_ADS_DEFAULT_CLIENT_DAILY_LIMIT = '1000000';
  process.env.META_ADS_DEFAULT_CLIENT_MONTHLY_LIMIT = '100000000';
  process.env.META_ADS_DEFAULT_PLATFORM_DAILY_LIMIT = '1000000';
  process.env.META_ADS_DEFAULT_PLATFORM_MONTHLY_LIMIT = '100000000';
  return () => NAMES.forEach((n, i) => (before[i] === undefined ? delete process.env[n] : (process.env[n] = before[i])));
}
