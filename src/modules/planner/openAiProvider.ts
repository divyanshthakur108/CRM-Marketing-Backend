/**
 * The real AI provider for the Monthly Planner: OpenAI's Responses API with strict structured JSON output.
 *
 * Safety rules built in:
 *  - the API key comes from the server environment at call time (aiConfig.ts) and goes only into the Authorization header;
 *  - the request goes to one fixed OpenAI address, never one taken from settings or from a request;
 *  - nothing from the provider's error bodies, the prompt or the key is logged or returned: callers get our own short messages;
 *  - transient failures and invalid structured output are retried a limited number of times, each attempt reserved before the call and recorded once (if recording fails, the generation fails);
 *  - the answer is only ever returned as unvalidated JSON for the planner to check (schema, facts, budget); nothing is invented
 *    or repaired here, and when every attempt fails the call fails.
 */
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';
import { monthlyPlanSchema } from './planSchema.js';
import { readPlannerAiConfig, PlannerAiConfig, PlannerAiConfigResult } from './aiConfig.js';
import { plannerUsage, usageFailure } from './usage.js';
import type { IPlanProvider, PlanGenerationRequest, PlanGenerationResult } from './planProvider.js';
import type { PlannerAiOutcome } from '../../models/PlannerAiUsage.js';

/** The only address this provider ever calls */
export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const MAX_BODY_CHARS = 2_000_000;

/**
 * OpenAI strict mode takes a subset of JSON Schema. The planner's own schema (planSchema.ts) is a valid subset except for
 * the Unicode-property hashtag pattern, which is left out here (our Zod schema still enforces it on the answer).
 */
export function toOpenAiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === '$schema') continue;
        if (k === 'pattern' && typeof v === 'string' && v.includes('\\p{')) continue;
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(schema) as Record<string, unknown>;
}

/** The request body for the Responses API. Plain data: building it sends nothing. */
export function buildOpenAiRequest(model: string, req: PlanGenerationRequest, maxOutputTokens = 8000, extraUserNote = ''): Record<string, unknown> {
  return {
    model,
    input: [
      { role: 'system', content: req.systemPrompt },
      { role: 'user', content: extraUserNote ? `${req.userPrompt}\n\n${extraUserNote}` : req.userPrompt },
    ],
    text: { format: { type: 'json_schema', name: 'monthly_marketing_plan', strict: true, schema: toOpenAiSchema(req.jsonSchema) } },
    max_output_tokens: maxOutputTokens,
    // The property facts in the prompt are not kept by OpenAI for later retrieval
    store: false,
  };
}

type CallResult =
  | { kind: 'ok'; text: string; usage: unknown; model: string | null }
  | { kind: 'refusal'; usage: unknown }
  | { kind: 'incomplete'; usage: unknown }
  | { kind: 'http'; status: number; code: string | null }
  | { kind: 'timeout' }
  | { kind: 'network' };

export interface OpenAiProviderDeps {
  readConfig?: () => PlannerAiConfigResult;
  fetchImpl?: typeof fetch;
  usage?: typeof plannerUsage;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isTransientStatus = (s: number) => s === 408 || s === 409 || s === 429 || (s >= 500 && s <= 599);

export class OpenAiPlanProvider implements IPlanProvider {
  readonly name = 'openai';
  readonly tracksUsage = true;
  private readonly readConfig: () => PlannerAiConfigResult;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly usage: typeof plannerUsage;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(deps: OpenAiProviderDeps = {}) {
    this.readConfig = deps.readConfig ?? (() => readPlannerAiConfig());
    this.fetchImpl = deps.fetchImpl;
    this.usage = deps.usage ?? plannerUsage;
    this.sleep = deps.sleep ?? wait;
  }

  isConfigured(): boolean {
    return this.readConfig().ok;
  }

  usageLimits(): { dailyCostCapUsd: number; dailyMaxRuns: number } | null {
    const c = this.readConfig();
    return c.ok ? { dailyCostCapUsd: c.config.dailyCostCapUsd, dailyMaxRuns: c.config.dailyMaxRuns } : null;
  }

  async generatePlan(req: PlanGenerationRequest): Promise<PlanGenerationResult> {
    const cfgResult = this.readConfig();
    if (!cfgResult.ok) throw new AppError(503, 'PLANNER_AI_NOT_CONFIGURED', 'No AI provider is set up for the Monthly Planner yet.');
    const cfg = cfgResult.config;
    const ctx = req.context;
    const limits = { dailyCostCapUsd: cfg.dailyCostCapUsd, dailyMaxRuns: cfg.dailyMaxRuns };

    let note = '';
    let last: 'timeout' | 'network' | 'transient' | 'invalid' | 'incomplete' = 'network';
    let invalidHint = '';

    for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
      if (attempt > 1) {
        // A retry must still fit under today's cost cap
        if (ctx) await this.usage.assertCostBelowCap(ctx.organizationId, limits);
        await this.sleep(Math.min(4000, 500 * 2 ** (attempt - 2)));
      }
      // The call goes on the books first. If that cannot be written, no paid call is made.
      if (ctx) {
        await this.usage.reserveCall({ organizationId: ctx.organizationId, draftId: ctx.draftId, runId: ctx.runId, attempt, provider: this.name, model: cfg.model }).catch(() => {
          throw usageFailure();
        });
      }
      const result = await this.callOnce(cfg, buildOpenAiRequest(cfg.model, req, cfg.maxOutputTokens, note), ctx?.runId ?? 'no-run', attempt);

      const record = async (outcome: PlannerAiOutcome, httpStatus?: number, usage?: unknown) => {
        logger.info({ event: 'planner_ai_call', runId: ctx?.runId, attempt, outcome, httpStatus }, 'Planner AI call');
        if (!ctx) return;
        // A call whose result cannot be recorded fails the whole generation (visible, safe), and no further call is made.
        // The reserved record stays on the books with unknown cost, so the call is still counted.
        await this.usage
          .recordCall({
            organizationId: ctx.organizationId, draftId: ctx.draftId, runId: ctx.runId, attempt, provider: this.name, model: cfg.model, outcome, httpStatus,
            usage: usage as { input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown } | null,
            inputUsdPerMTok: cfg.inputUsdPerMTok, outputUsdPerMTok: cfg.outputUsdPerMTok,
          })
          .catch(() => {
            logger.error({ event: 'planner_usage_record_failed', runId: ctx.runId, attempt, outcome }, 'Planner AI usage could not be recorded');
            throw usageFailure();
          });
      };

      if (result.kind === 'timeout') { await record('TIMEOUT'); last = 'timeout'; continue; }
      if (result.kind === 'network') { await record('NETWORK_ERROR'); last = 'network'; continue; }

      if (result.kind === 'http') {
        await record('HTTP_ERROR', result.status);
        if (result.status === 401 || result.status === 403) throw new AppError(502, 'PLANNER_AI_AUTH', "The AI provider did not accept the server's credentials.");
        if (result.status === 429 && result.code === 'insufficient_quota') throw new AppError(503, 'PLANNER_AI_QUOTA', 'The AI provider account has no remaining quota.');
        if (isTransientStatus(result.status)) { last = 'transient'; continue; }
        throw new AppError(502, 'PLANNER_AI_REQUEST_REJECTED', 'The AI provider rejected the request.');
      }

      if (result.kind === 'refusal') {
        await record('REFUSED', 200, result.usage);
        throw new AppError(422, 'PLANNER_AI_REFUSED', 'The AI declined to produce a plan for this request.');
      }
      if (result.kind === 'incomplete') {
        await record('INCOMPLETE', 200, result.usage);
        last = 'incomplete';
        note = 'Your previous answer was cut off. Return a complete plan, with fewer and shorter items if needed.';
        continue;
      }

      // 200 with text: it must be JSON that matches the plan schema
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.text);
      } catch {
        await record('INVALID_OUTPUT', 200, result.usage);
        last = 'invalid';
        invalidHint = 'it was not valid JSON';
        note = `Your previous answer was not usable: ${invalidHint}. Return only the JSON plan.`;
        continue;
      }
      const check = monthlyPlanSchema.safeParse(parsed);
      if (!check.success) {
        await record('INVALID_OUTPUT', 200, result.usage);
        last = 'invalid';
        // Only our own schema's field paths and messages are repeated back, never the answer's content
        invalidHint = check.error.issues.slice(0, 6).map((i) => `${i.path.join('.') || 'plan'}: ${i.message}`).join('; ').slice(0, 600);
        note = `Your previous answer did not match the required format (${invalidHint}). Return a corrected plan.`;
        continue;
      }
      await record('SUCCEEDED', 200, result.usage);
      return { json: parsed, provider: this.name, model: result.model ?? cfg.model };
    }

    if (last === 'timeout') throw new AppError(504, 'PLANNER_AI_TIMEOUT', 'The AI provider took too long to answer. Try again.');
    if (last === 'invalid' || last === 'incomplete') throw new AppError(422, 'PLANNER_INVALID_PLAN', 'The AI did not return a valid plan after several attempts. Try again.');
    throw new AppError(502, 'PLANNER_AI_UNAVAILABLE', 'The AI provider is not available right now. Try again.');
  }

  /** One HTTP call. Never throws and never leaks: every failure becomes a small tagged result. */
  private async callOnce(cfg: PlannerAiConfig, body: Record<string, unknown>, runId: string, attempt: number): Promise<CallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    try {
      const doFetch = this.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
      let res: Response;
      try {
        res = await doFetch(OPENAI_RESPONSES_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json', 'X-Client-Request-Id': `${runId}-${attempt}`.slice(0, 512) },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        return (err as { name?: string })?.name === 'AbortError' ? { kind: 'timeout' } : { kind: 'network' };
      }

      let raw = '';
      try {
        raw = await res.text();
      } catch (err) {
        return (err as { name?: string })?.name === 'AbortError' ? { kind: 'timeout' } : { kind: 'network' };
      }
      let json: Record<string, any> | null = null; // eslint-disable-line @typescript-eslint/no-explicit-any
      if (raw.length <= MAX_BODY_CHARS) {
        try {
          const p = JSON.parse(raw);
          json = p && typeof p === 'object' ? p : null;
        } catch {
          json = null;
        }
      }

      if (!res.ok) {
        const code = json?.error && typeof json.error.code === 'string' ? json.error.code : null;
        return { kind: 'http', status: res.status, code };
      }
      if (!json) return { kind: 'http', status: 502, code: null }; // 200 with an unreadable body: treat as a transient provider fault

      if (json.status === 'incomplete') return { kind: 'incomplete', usage: json.usage };
      if (json.status === 'failed') return { kind: 'http', status: 502, code: null };

      let text = '';
      for (const out of Array.isArray(json.output) ? json.output : []) {
        if (out?.type !== 'message' || !Array.isArray(out.content)) continue;
        for (const c of out.content) {
          if (c?.type === 'refusal') return { kind: 'refusal', usage: json.usage };
          if (c?.type === 'output_text' && typeof c.text === 'string') text += c.text;
        }
      }
      const model = typeof json.model === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(json.model) ? json.model : null;
      return { kind: 'ok', text, usage: json.usage, model };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The provider the app uses by default. It stays "not configured" (and refuses) until the server environment turns it on. */
export const openAiPlanProvider = new OpenAiPlanProvider();
