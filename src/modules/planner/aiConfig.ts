/**
 * Settings for the real AI provider, read from the SERVER ENVIRONMENT at the moment they are needed.
 * Nothing is cached in a module variable, and the API key is never put into a returned object other than the config the
 * provider uses for the request itself. A reason for "not configured" never contains the key.
 *
 * Real generation stays OFF unless ALL of these are set: PLANNER_AI_ENABLED=true, OPENAI_API_KEY, OPENAI_PLANNER_MODEL, and both
 * prices (so the daily cost cap can really be enforced).
 */

export interface PlannerAiConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxAttempts: number;
  maxOutputTokens: number;
  /** USD per 1,000,000 tokens */
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  dailyCostCapUsd: number;
  dailyMaxRuns: number;
}

export type PlannerAiConfigResult =
  | { ok: true; config: PlannerAiConfig }
  | { ok: false; reason: 'DISABLED' | 'TEST_ENVIRONMENT' | 'MISSING_KEY' | 'MISSING_MODEL' | 'MISSING_PRICING' | 'INVALID_SETTING' };

const num = (raw: string | undefined, fallback: number, min: number, max: number, integer = false): number | null => {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) return null;
  return n;
};
const price = (raw: string | undefined): number | null | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined; // not set
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100_000 ? n : null; // null = set but invalid
};

/**
 * @param source defaults to the real environment. Under automated tests that default is always "not configured", so a test
 *               can never reach the real provider by accident: only a test that passes its own settings can.
 */
export function readPlannerAiConfig(source: NodeJS.ProcessEnv = process.env): PlannerAiConfigResult {
  if (source === process.env && (process.env.NODE_ENV === 'test' || process.env.VITEST)) return { ok: false, reason: 'TEST_ENVIRONMENT' };
  if (!/^(1|true|on)$/i.test(source.PLANNER_AI_ENABLED || '')) return { ok: false, reason: 'DISABLED' };

  const apiKey = (source.OPENAI_API_KEY || '').trim();
  if (!apiKey) return { ok: false, reason: 'MISSING_KEY' };
  if (apiKey.length < 20 || /\s/.test(apiKey)) return { ok: false, reason: 'INVALID_SETTING' };

  const model = (source.OPENAI_PLANNER_MODEL || '').trim();
  if (!model) return { ok: false, reason: 'MISSING_MODEL' };
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(model)) return { ok: false, reason: 'INVALID_SETTING' };

  const inP = price(source.OPENAI_PLANNER_INPUT_USD_PER_1M);
  const outP = price(source.OPENAI_PLANNER_OUTPUT_USD_PER_1M);
  if (inP === null || outP === null) return { ok: false, reason: 'INVALID_SETTING' };
  if (inP === undefined || outP === undefined) return { ok: false, reason: 'MISSING_PRICING' };

  // Bounds keep one generation (all attempts) well inside the draft's 10-minute lease
  const timeoutMs = num(source.OPENAI_PLANNER_TIMEOUT_MS, 60_000, 5_000, 120_000, true);
  const maxAttempts = num(source.OPENAI_PLANNER_MAX_ATTEMPTS, 3, 1, 3, true);
  const maxOutputTokens = num(source.OPENAI_PLANNER_MAX_OUTPUT_TOKENS, 8_000, 500, 32_000, true);
  const dailyCostCapUsd = num(source.PLANNER_AI_DAILY_COST_CAP_USD, 5, 0, 100_000);
  const dailyMaxRuns = num(source.PLANNER_AI_DAILY_MAX_GENERATIONS, 20, 0, 10_000, true);
  if ([timeoutMs, maxAttempts, maxOutputTokens, dailyCostCapUsd, dailyMaxRuns].some((v) => v === null)) return { ok: false, reason: 'INVALID_SETTING' };

  return {
    ok: true,
    config: {
      apiKey,
      model,
      timeoutMs: timeoutMs as number,
      maxAttempts: maxAttempts as number,
      maxOutputTokens: maxOutputTokens as number,
      inputUsdPerMTok: inP,
      outputUsdPerMTok: outP,
      dailyCostCapUsd: dailyCostCapUsd as number,
      dailyMaxRuns: dailyMaxRuns as number,
    },
  };
}

/** Whole-number tokens as reported by the provider, or null. Never invented. */
export const reportedTokens = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/**
 * Estimated cost in USD from REPORTED tokens and the configured prices, rounded UP to a millionth of a dollar (so the estimate
 * errs high, and cached-token discounts are not assumed). Null when the provider reported no usage.
 */
export function estimateCostUsd(inputTokens: number | null, outputTokens: number | null, inputUsdPerMTok: number, outputUsdPerMTok: number): number | null {
  if (inputTokens === null || outputTokens === null) return null;
  const microUsd = inputTokens * inputUsdPerMTok + outputTokens * outputUsdPerMTok; // USD per 1M tokens = micro-USD per token
  return Math.max(0, Math.ceil(microUsd - 1e-9)) / 1e6;
}

/** The India calendar day (YYYY-MM-DD) a moment belongs to: the day the daily caps reset */
export function indiaDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
