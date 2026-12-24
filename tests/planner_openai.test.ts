/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AI Monthly Planner, Phase 3: the real OpenAI provider, usage tracking and the daily caps.
 * EVERY HTTP exchange here is a mocked function: the provider is handed a fake fetch, and the global fetch is replaced with one
 * that throws, so a real OpenAI (or Meta) call would fail the test. The key used is a fake string. No Calendar item is created.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { logger } from '../src/config/logger.js';
import { Organization, User, Membership, Project, PropertyUnit, MediaAsset, PlannerDraft, PlannerAiUsage, Plan, PlanItem, Campaign, MetaConnection } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { setPlanProviderOverride, getPlanProvider } from '../src/modules/planner/planProvider.js';
import { OpenAiPlanProvider, OPENAI_RESPONSES_URL, buildOpenAiRequest, toOpenAiSchema } from '../src/modules/planner/openAiProvider.js';
import { readPlannerAiConfig, estimateCostUsd, indiaDay, type PlannerAiConfig } from '../src/modules/planner/aiConfig.js';
import { plannerUsage } from '../src/modules/planner/usage.js';
import { monthlyPlanJsonSchema } from '../src/modules/planner/planSchema.js';

const KEY = 'sk-test-FAKE-KEY-MUST-NEVER-LEAK-0123456789';
const SECRET_PHONE = '+91 98765 22222';
const SECRET_NOTE = 'owner would sell far below the listed price';
const PROVIDER_ERROR_TEXT = 'PROVIDER-INTERNAL-ERROR-DETAIL-XYZ';

const item = (over: Record<string, unknown> = {}) => ({
  itemKey: 'fb-post-1', contentType: 'POST_4x5', channel: 'FACEBOOK', classification: 'ORGANIC', scheduledDate: '2027-03-05', scheduledTime: '18:00',
  topic: 'Meet the neighbourhood', contentIdea: 'A photo post about the location', creativeBrief: 'Use an exterior photo, calm tone', headline: 'Life at Green Heights',
  caption: 'Discover Green Heights in Sector 12, Noida.', hashtags: ['#GreenHeights'], suggestedMediaId: null, budgetSharePercent: 20,
  campaignObjective: null, dailyBudget: null, durationDays: null, totalSuggestedSpend: null, ...over,
});
const paidItem = (over: Record<string, unknown> = {}) => item({ itemKey: 'ad-1', contentType: 'PAID_AD', classification: 'PAID', campaignObjective: 'LEADS', dailyBudget: 500, durationDays: 10, totalSuggestedSpend: 5000, budgetSharePercent: 100, ...over });
const plan = (items: any[], over: Record<string, unknown> = {}) => ({ strategySummary: 'Build awareness, then capture leads.', paidSharePercent: 40, items, ...over });
const goodPlan = () => plan([item(), item({ itemKey: 'ig-1', channel: 'INSTAGRAM', contentType: 'INSTAGRAM_REEL', scheduledDate: '2027-03-09', budgetSharePercent: 30 }), paidItem()]);

const cfg = (over: Partial<PlannerAiConfig> = {}): PlannerAiConfig => ({
  apiKey: KEY, model: 'test-model-1', timeoutMs: 2000, maxAttempts: 3, maxOutputTokens: 4000, inputUsdPerMTok: 2.5, outputUsdPerMTok: 10, dailyCostCapUsd: 5, dailyMaxRuns: 20, ...over,
});
const USAGE = { input_tokens: 1000, output_tokens: 2000, total_tokens: 3000 }; // = 1000 x 2.5 + 2000 x 10 = 22,500 micro-USD = $0.0225
const COST = 0.0225;

type Step = { status?: number; body?: unknown; raw?: string; throw?: Error };
const apiOk = (planObj: unknown, usage: unknown = USAGE, extra: Record<string, unknown> = {}): Step => ({
  status: 200,
  body: { id: 'resp_1', status: 'completed', model: 'test-model-1-2027-01-01', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: typeof planObj === 'string' ? planObj : JSON.stringify(planObj) }] }], usage, ...extra },
});
const noUsage = (s: Step): Step => { delete (s.body as any).usage; return s; };
const apiErr = (status: number, code: string | null = null): Step => ({ status, body: { error: { message: `${PROVIDER_ERROR_TEXT} key ${KEY}`, code } } });

/** A fake fetch that plays the given steps in order (the last repeats) and remembers every request */
function mockFetch(steps: Array<Step | ((init: any) => Step | Promise<Step>)>) {
  const calls: Array<{ url: string; init: any; body: any }> = [];
  const f = vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    const raw = steps[Math.min(calls.length - 1, steps.length - 1)];
    const s = typeof raw === 'function' ? await raw(init) : raw;
    if (s.throw) throw s.throw;
    return new Response(s.raw ?? JSON.stringify(s.body), { status: s.status ?? 200 });
  });
  return { f: f as unknown as typeof fetch, calls, spy: f };
}

describe('AI Monthly Planner: Phase 3 OpenAI provider, usage and caps', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projA: any;
  const tokens: Record<string, string> = {};
  let globalFetch: ReturnType<typeof vi.fn>;
  const ctx = (over: Record<string, unknown> = {}) => ({ organizationId: String(orgA), draftId: String(new Types.ObjectId()), runId: `run-${new Types.ObjectId()}`, ...over });
  const req = (over: Record<string, unknown> = {}) => ({ systemPrompt: 'SYSTEM PROMPT TEXT', userPrompt: 'USER PROMPT TEXT', promptVersion: 'planner-v1', jsonSchema: monthlyPlanJsonSchema(), context: ctx(), ...over }) as any;
  const make = (steps: Parameters<typeof mockFetch>[0], c: Partial<PlannerAiConfig> = {}) => {
    const m = mockFetch(steps);
    const sleeps: number[] = [];
    const provider = new OpenAiPlanProvider({ readConfig: () => ({ ok: true, config: cfg(c) }), fetchImpl: m.f, sleep: async (ms) => void sleeps.push(ms) });
    return { provider, ...m, sleeps };
  };
  const callDocs = (runId?: string) => PlannerAiUsage.find({ kind: 'CALL', ...(runId ? { runId } : {}) }).sort({ attempt: 1 }).lean() as Promise<any[]>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'OpenAI A', slug: 'openai-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'OpenAI B', slug: 'openai-b' }))._id as Types.ObjectId;
    for (const [name, org] of [['owner', orgA], ['ownerB', orgB]] as const) {
      const user = await User.create({ email: `${name}@openai.test`, passwordHash, fullName: `Person ${name}` });
      await Membership.create({ organizationId: org, userId: user._id, role: 'org_owner', isDefault: true, status: 'ACTIVE' });
      tokens[name] = (await request(app).post('/api/v1/auth/login').send({ email: `${name}@openai.test`, password: 'Password123!' })).body.data.accessToken;
    }
  });
  afterAll(async () => {
    setPlanProviderOverride(null);
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    setPlanProviderOverride(null);
    globalFetch = vi.fn(async () => {
      throw new Error('LIVE NETWORK CALL ATTEMPTED IN A TEST');
    });
    vi.stubGlobal('fetch', globalFetch);
    await Promise.all([PlannerDraft, PlannerAiUsage, Project, PropertyUnit, MediaAsset, Plan, PlanItem, Campaign].map((m: any) => m.deleteMany({})));
    projA = await Project.create({
      organizationId: orgA, name: 'Green Heights', slug: 'green-heights-' + String(new Types.ObjectId()).slice(-4), category: 'RESIDENTIAL', subtype: 'Apartments', status: 'ACTIVE', reraNumber: 'UPRERAPRJ0001',
      location: { address: 'Sector 12', city: 'Noida', microMarket: 'Sector 12', state: 'Uttar Pradesh', pincode: '201301' }, priceRange: { min: 9000000, max: 15000000, display: '₹90 Lakh - ₹1.5 Cr' },
      amenities: ['Swimming pool'], details: { bhkConfigs: ['2 BHK', '3 BHK'] }, ownerContacts: [{ name: 'Owner', phone: SECRET_PHONE }], privateNotes: SECRET_NOTE,
    });
    await PropertyUnit.create({ organizationId: orgA, projectId: projA._id, unitNumber: 'A-1', unitType: '2 BHK', carpetAreaSqFt: 900, price: 9500000, status: 'AVAILABLE' });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setPlanProviderOverride(null);
  });

  // ------------------------------------------------------------------ request contract
  describe('request contract (mocked HTTP)', () => {
    it('calls the one fixed OpenAI address with a bearer key and a strict structured-output request', async () => {
      const { provider, calls } = make([apiOk(goodPlan())]);
      await provider.generatePlan(req());
      expect(calls).toHaveLength(1);
      const [c] = calls;
      expect(c.url).toBe('https://api.openai.com/v1/responses');
      expect(OPENAI_RESPONSES_URL).toBe(c.url);
      expect(c.init.method).toBe('POST');
      expect(c.init.headers.Authorization).toBe(`Bearer ${KEY}`);
      expect(c.init.headers['Content-Type']).toBe('application/json');
      expect(c.body).toMatchObject({ model: 'test-model-1', max_output_tokens: 4000, store: false });
      expect(c.body.input.map((m: any) => m.role)).toEqual(['system', 'user']);
      expect(c.body.input[0].content).toBe('SYSTEM PROMPT TEXT');
      expect(c.body.text.format).toMatchObject({ type: 'json_schema', name: 'monthly_marketing_plan', strict: true });
      expect(c.init.signal).toBeInstanceOf(AbortSignal);
      expect(JSON.stringify(c.body)).not.toContain(KEY); // the key is only in the header
      expect(globalFetch).not.toHaveBeenCalled();
    });
    it('sends a schema that satisfies OpenAI strict mode', () => {
      const s = toOpenAiSchema(monthlyPlanJsonSchema()) as any;
      expect(s.type).toBe('object'); // object at the root, not anyOf
      expect(s.$schema).toBeUndefined();
      const walk = (n: any, path = 'root') => {
        if (Array.isArray(n)) return n.forEach((x, i) => walk(x, `${path}[${i}]`));
        if (!n || typeof n !== 'object') return;
        if (n.type === 'object' && n.properties) {
          expect(n.additionalProperties, path).toBe(false);
          expect([...(n.required || [])].sort(), path).toEqual(Object.keys(n.properties).sort()); // every field required
        }
        if (typeof n.pattern === 'string') expect(n.pattern.includes('\\p{'), path).toBe(false);
        for (const k of ['allOf', 'not', 'if', 'then', 'else', 'dependentRequired']) expect(n[k], `${path}.${k}`).toBeUndefined();
        Object.entries(n).forEach(([k, v]) => walk(v, `${path}.${k}`));
      };
      walk(s);
      expect(JSON.stringify(s)).not.toContain('publishMode'); // the server decides delivery, not the AI
    });
    it('builds the body without sending anything, and adds a retry note only when asked', () => {
      const body = buildOpenAiRequest('m', req(), 1234, 'Please fix X') as any;
      expect(body.max_output_tokens).toBe(1234);
      expect(body.input[1].content).toBe('USER PROMPT TEXT\n\nPlease fix X');
      expect((buildOpenAiRequest('m', req()) as any).input[1].content).toBe('USER PROMPT TEXT');
      expect(globalFetch).not.toHaveBeenCalled();
    });
    it('returns the parsed JSON, provider name and the model the API reported', async () => {
      const { provider } = make([apiOk(goodPlan())]);
      const out = await provider.generatePlan(req());
      expect(out.provider).toBe('openai');
      expect(out.model).toBe('test-model-1-2027-01-01');
      expect((out.json as any).items).toHaveLength(3);
    });
    it('does not use an odd model string from the response', async () => {
      const { provider } = make([apiOk(goodPlan(), USAGE, { model: 'weird model <script>' })]);
      expect((await provider.generatePlan(req())).model).toBe('test-model-1');
    });
  });

  // ------------------------------------------------------------------ usage and cost
  describe('usage tracking and cost', () => {
    it('records provider, model, tokens, estimated cost, organization, draft and time for a call', async () => {
      const c = ctx();
      const { provider } = make([apiOk(goodPlan())]);
      await provider.generatePlan(req({ context: c }));
      const [doc] = await callDocs(c.runId);
      expect(doc).toMatchObject({ kind: 'CALL', provider: 'openai', aiModel: 'test-model-1', outcome: 'SUCCEEDED', attempt: 1, inputTokens: 1000, outputTokens: 2000, totalTokens: 3000, estimatedCostUsd: COST, priceInputPerMTok: 2.5, priceOutputPerMTok: 10, httpStatus: 200 });
      expect(String(doc.organizationId)).toBe(c.organizationId);
      expect(String(doc.draftId)).toBe(c.draftId);
      expect(doc.day).toBe(indiaDay());
      expect(doc.createdAt).toBeInstanceOf(Date);
    });
    it('does not invent tokens or cost when the provider reports none', async () => {
      for (const usage of ['absent', null, {}, { input_tokens: 'many' }, { input_tokens: 5 }, { input_tokens: -1, output_tokens: 3 }, { input_tokens: 1.5, output_tokens: 2 }]) {
        const c = ctx();
        const { provider } = make([usage === 'absent' ? noUsage(apiOk(goodPlan())) : apiOk(goodPlan(), usage)]);
        await provider.generatePlan(req({ context: c }));
        const [doc] = await callDocs(c.runId);
        expect(doc.estimatedCostUsd, JSON.stringify(usage)).toBeNull();
        expect(doc.priceInputPerMTok).toBeNull();
      }
      const c = ctx();
      await make([apiOk(goodPlan(), { input_tokens: 7, output_tokens: 3 })]).provider.generatePlan(req({ context: c }));
      const [d] = await callDocs(c.runId);
      expect([d.inputTokens, d.outputTokens, d.totalTokens]).toEqual([7, 3, null]); // total stays unknown rather than computed
      expect(d.estimatedCostUsd).toBe(0.000048); // 7 x 2.5 + 3 x 10 = 47.5 -> rounded up to 48 micro-USD
    });
    it('calculates cost from reported tokens and the configured prices, rounding up', () => {
      expect(estimateCostUsd(1000, 2000, 2.5, 10)).toBe(0.0225);
      expect(estimateCostUsd(0, 0, 2.5, 10)).toBe(0);
      expect(estimateCostUsd(1_000_000, 0, 2.5, 10)).toBe(2.5);
      expect(estimateCostUsd(1, 0, 0.1, 0)).toBe(0.000001); // never rounds down to nothing
      expect(estimateCostUsd(null, 5, 2.5, 10)).toBeNull();
      expect(estimateCostUsd(5, null, 2.5, 10)).toBeNull();
    });
    it('keeps a price snapshot so later price changes do not rewrite history', async () => {
      const c = ctx();
      await make([apiOk(goodPlan())], { inputUsdPerMTok: 1, outputUsdPerMTok: 2 }).provider.generatePlan(req({ context: c }));
      const [d] = await callDocs(c.runId);
      expect(d.estimatedCostUsd).toBe(0.005); // 1000 x 1 + 2000 x 2 = 5000 micro-USD
      expect([d.priceInputPerMTok, d.priceOutputPerMTok]).toEqual([1, 2]);
    });
    it('records failed calls too (outcome and status), with no tokens when none were reported', async () => {
      const c = ctx();
      await expect(make([apiErr(400)]).provider.generatePlan(req({ context: c }))).rejects.toThrow();
      const [d] = await callDocs(c.runId);
      expect(d).toMatchObject({ outcome: 'HTTP_ERROR', httpStatus: 400, inputTokens: null, estimatedCostUsd: null });
    });
    it('summarises the day, including calls whose cost is unknown', async () => {
      await make([apiOk(goodPlan())]).provider.generatePlan(req());
      await make([noUsage(apiOk(goodPlan()))]).provider.generatePlan(req());
      expect(await plannerUsage.summary(orgA)).toMatchObject({ day: indiaDay(), calls: 2, callsWithUnknownCost: 1, estimatedCostUsd: COST });
    });
  });

  // ------------------------------------------------------------------ invalid output
  describe('structured output validation and retries', () => {
    it('retries invalid JSON once, then succeeds, recording each attempt once', async () => {
      const c = ctx();
      const { provider, calls, sleeps } = make([apiOk('{"strategySummary": '), apiOk(goodPlan())]);
      const out = await provider.generatePlan(req({ context: c }));
      expect((out.json as any).items).toHaveLength(3);
      expect(calls).toHaveLength(2);
      expect(calls[1].body.input[1].content).toContain('not valid JSON'); // the retry tells the model what was wrong
      expect(sleeps).toEqual([500]);
      const docs = await callDocs(c.runId);
      expect(docs.map((d) => [d.attempt, d.outcome])).toEqual([[1, 'INVALID_OUTPUT'], [2, 'SUCCEEDED']]);
    });
    it('retries a schema failure, naming only our own field paths, never the answer', async () => {
      const bad = plan([item({ caption: 'Call us on [phone number] NOW', headline: 'SECRET-ANSWER-CONTENT' })]);
      const { provider, calls } = make([apiOk(bad), apiOk(goodPlan())]);
      await provider.generatePlan(req());
      const note: string = calls[1].body.input[1].content;
      expect(note).toContain('items.0.caption');
      expect(note).not.toContain('SECRET-ANSWER-CONTENT');
    });
    it('rejects an answer that adds fields or unsupported types, then gives up after the attempt limit with a 422', async () => {
      for (const bad of [plan([item({ contentType: 'LINKEDIN_POST' })]), plan([item({ publishMode: 'FACEBOOK_ORGANIC' })]), { ...goodPlan(), extra: 1 }, {}, [], 'plain words', plan([])]) {
        const c = ctx();
        const { provider, calls } = make([apiOk(bad as any)]);
        await expect(provider.generatePlan(req({ context: c })), JSON.stringify(bad)).rejects.toMatchObject({ statusCode: 422, code: 'PLANNER_INVALID_PLAN' });
        expect(calls).toHaveLength(3);
        expect((await callDocs(c.runId)).map((d) => d.outcome)).toEqual(['INVALID_OUTPUT', 'INVALID_OUTPUT', 'INVALID_OUTPUT']);
      }
    });
    it('treats a refusal as final: no retry, a clear 422, usage still recorded', async () => {
      const c = ctx();
      const refusal: Step = { status: 200, body: { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help with that RAW-REFUSAL-TEXT' }] }], usage: USAGE } };
      const { provider, calls } = make([refusal]);
      const err: any = await provider.generatePlan(req({ context: c })).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 422, code: 'PLANNER_AI_REFUSED' });
      expect(JSON.stringify([err.message, err.details])).not.toContain('RAW-REFUSAL-TEXT');
      expect(calls).toHaveLength(1);
      expect((await callDocs(c.runId))[0]).toMatchObject({ outcome: 'REFUSED', estimatedCostUsd: COST });
    });
    it('retries an incomplete (cut off) answer', async () => {
      const cut: Step = { status: 200, body: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: USAGE } };
      const c = ctx();
      const { provider, calls } = make([cut, apiOk(goodPlan())]);
      await provider.generatePlan(req({ context: c }));
      expect(calls).toHaveLength(2);
      expect(calls[1].body.input[1].content).toContain('cut off');
      expect((await callDocs(c.runId)).map((d) => d.outcome)).toEqual(['INCOMPLETE', 'SUCCEEDED']);
    });
    it('ignores output items that are not messages, and joins split text', async () => {
      const p = JSON.stringify(goodPlan());
      const half = Math.floor(p.length / 2);
      const body = { status: 'completed', output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text: p.slice(0, half) }, { type: 'output_text', text: p.slice(half) }] }], usage: USAGE };
      const { provider } = make([{ status: 200, body }]);
      expect(((await provider.generatePlan(req())).json as any).items).toHaveLength(3);
    });
  });

  // ------------------------------------------------------------------ provider errors and timeouts
  describe('timeouts and provider errors', () => {
    it('aborts a slow call at the timeout, retries, then reports a 504 without any provider detail', async () => {
      const c = ctx();
      const hang = (init: any): Promise<Step> => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error(`aborted ${PROVIDER_ERROR_TEXT}`), { name: 'AbortError' }))));
      const { provider, calls } = make([hang], { timeoutMs: 40 });
      const err: any = await provider.generatePlan(req({ context: c })).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 504, code: 'PLANNER_AI_TIMEOUT' });
      expect(JSON.stringify(err)).not.toContain(PROVIDER_ERROR_TEXT);
      expect(calls).toHaveLength(3);
      expect((await callDocs(c.runId)).map((d) => d.outcome)).toEqual(['TIMEOUT', 'TIMEOUT', 'TIMEOUT']);
    });
    it('recovers when a later attempt is fast enough', async () => {
      const hang = (init: any): Promise<Step> => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'AbortError' }))));
      const { provider, calls } = make([hang, apiOk(goodPlan())], { timeoutMs: 40 });
      expect((await provider.generatePlan(req())).provider).toBe('openai');
      expect(calls).toHaveLength(2);
    });
    it('retries transient HTTP errors (429, 5xx, 408) with backoff, then fails with a generic 502', async () => {
      for (const status of [429, 500, 502, 503, 504, 408]) {
        const { provider, calls, sleeps } = make([apiErr(status)]);
        const err: any = await provider.generatePlan(req()).catch((e) => e);
        expect(err, String(status)).toMatchObject({ statusCode: 502, code: 'PLANNER_AI_UNAVAILABLE' });
        expect(calls).toHaveLength(3);
        expect(sleeps).toEqual([500, 1000]);
        expect(JSON.stringify([err.message, err.details])).not.toContain(PROVIDER_ERROR_TEXT);
      }
    });
    it('recovers after a transient error', async () => {
      const { provider, calls } = make([apiErr(429, 'rate_limit_exceeded'), apiErr(503), apiOk(goodPlan())]);
      expect((await provider.generatePlan(req())).provider).toBe('openai');
      expect(calls).toHaveLength(3);
    });
    it('does not retry errors that will not change: bad credentials, no quota, a rejected request', async () => {
      const cases: Array<[Step, number, string]> = [[apiErr(401, 'invalid_api_key'), 502, 'PLANNER_AI_AUTH'], [apiErr(403), 502, 'PLANNER_AI_AUTH'], [apiErr(429, 'insufficient_quota'), 503, 'PLANNER_AI_QUOTA'], [apiErr(400, 'invalid_request_error'), 502, 'PLANNER_AI_REQUEST_REJECTED'], [apiErr(404, 'model_not_found'), 502, 'PLANNER_AI_REQUEST_REJECTED']];
      for (const [step, status, code] of cases) {
        const { provider, calls } = make([step]);
        const err: any = await provider.generatePlan(req()).catch((e) => e);
        expect(err, code).toMatchObject({ statusCode: status, code });
        expect(calls).toHaveLength(1);
        expect(JSON.stringify(err)).not.toContain(KEY);
        expect(JSON.stringify(err)).not.toContain(PROVIDER_ERROR_TEXT);
      }
    });
    it('retries network failures and unreadable bodies, then fails safely', async () => {
      const net = make([{ throw: new Error(`socket hang up ${PROVIDER_ERROR_TEXT} ${KEY}`) }]);
      const err: any = await net.provider.generatePlan(req()).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 502, code: 'PLANNER_AI_UNAVAILABLE' });
      expect(net.calls).toHaveLength(3);
      expect(JSON.stringify(err)).not.toContain(KEY);
      const junk = make([{ status: 200, raw: '<html>gateway</html>' }]);
      await expect(junk.provider.generatePlan(req())).rejects.toMatchObject({ code: 'PLANNER_AI_UNAVAILABLE' });
      const failed = make([{ status: 200, body: { status: 'failed', error: { message: PROVIDER_ERROR_TEXT } } }]);
      await expect(failed.provider.generatePlan(req())).rejects.toMatchObject({ code: 'PLANNER_AI_UNAVAILABLE' });
    });
    it('honours a smaller attempt limit', async () => {
      const { provider, calls } = make([apiErr(500)], { maxAttempts: 1 });
      await expect(provider.generatePlan(req())).rejects.toMatchObject({ code: 'PLANNER_AI_UNAVAILABLE' });
      expect(calls).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------ configuration and the missing key
  describe('configuration and missing key', () => {
    const full = { PLANNER_AI_ENABLED: 'true', OPENAI_API_KEY: KEY, OPENAI_PLANNER_MODEL: 'some-model', OPENAI_PLANNER_INPUT_USD_PER_1M: '2.5', OPENAI_PLANNER_OUTPUT_USD_PER_1M: '10' } as NodeJS.ProcessEnv;
    const without = (k: string) => ({ ...full, [k]: undefined }) as NodeJS.ProcessEnv;

    it('is off unless everything is set, and says why without ever including the key', () => {
      expect(readPlannerAiConfig(full).ok).toBe(true);
      const cases: Array<[NodeJS.ProcessEnv, string]> = [
        [without('PLANNER_AI_ENABLED'), 'DISABLED'], [{ ...full, PLANNER_AI_ENABLED: 'false' }, 'DISABLED'], [without('OPENAI_API_KEY'), 'MISSING_KEY'], [{ ...full, OPENAI_API_KEY: '   ' }, 'MISSING_KEY'],
        [{ ...full, OPENAI_API_KEY: 'short' }, 'INVALID_SETTING'], [{ ...full, OPENAI_API_KEY: 'sk-has a space-in-it-0123456789' }, 'INVALID_SETTING'],
        [without('OPENAI_PLANNER_MODEL'), 'MISSING_MODEL'], [{ ...full, OPENAI_PLANNER_MODEL: 'bad model!' }, 'INVALID_SETTING'],
        [without('OPENAI_PLANNER_INPUT_USD_PER_1M'), 'MISSING_PRICING'], [without('OPENAI_PLANNER_OUTPUT_USD_PER_1M'), 'MISSING_PRICING'],
        [{ ...full, OPENAI_PLANNER_INPUT_USD_PER_1M: '-1' }, 'INVALID_SETTING'], [{ ...full, OPENAI_PLANNER_OUTPUT_USD_PER_1M: 'abc' }, 'INVALID_SETTING'],
        [{ ...full, OPENAI_PLANNER_TIMEOUT_MS: '100' }, 'INVALID_SETTING'], [{ ...full, OPENAI_PLANNER_TIMEOUT_MS: '999999' }, 'INVALID_SETTING'], [{ ...full, OPENAI_PLANNER_MAX_ATTEMPTS: '9' }, 'INVALID_SETTING'],
        [{ ...full, OPENAI_PLANNER_MAX_ATTEMPTS: '1.5' }, 'INVALID_SETTING'], [{ ...full, PLANNER_AI_DAILY_COST_CAP_USD: '-3' }, 'INVALID_SETTING'], [{ ...full, PLANNER_AI_DAILY_MAX_GENERATIONS: 'lots' }, 'INVALID_SETTING'],
      ];
      for (const [env, reason] of cases) {
        const r = readPlannerAiConfig(env);
        expect(r, reason).toMatchObject({ ok: false, reason });
        expect(JSON.stringify(r)).not.toContain(KEY);
      }
    });
    it('reads sensible defaults and the optional settings', () => {
      const r: any = readPlannerAiConfig(full);
      expect(r.config).toMatchObject({ timeoutMs: 60000, maxAttempts: 3, maxOutputTokens: 8000, dailyCostCapUsd: 5, dailyMaxRuns: 20, inputUsdPerMTok: 2.5, outputUsdPerMTok: 10, model: 'some-model' });
      const o: any = readPlannerAiConfig({ ...full, OPENAI_PLANNER_TIMEOUT_MS: '30000', OPENAI_PLANNER_MAX_ATTEMPTS: '2', PLANNER_AI_DAILY_COST_CAP_USD: '1.5', PLANNER_AI_DAILY_MAX_GENERATIONS: '4', OPENAI_PLANNER_MAX_OUTPUT_TOKENS: '9000' });
      expect(o.config).toMatchObject({ timeoutMs: 30000, maxAttempts: 2, dailyCostCapUsd: 1.5, dailyMaxRuns: 4, maxOutputTokens: 9000 });
    });
    it('under automated tests the real environment is never "configured", whatever it holds', () => {
      expect(readPlannerAiConfig()).toMatchObject({ ok: false, reason: 'TEST_ENVIRONMENT' });
      expect(getPlanProvider().isConfigured()).toBe(false);
    });
    it('without a key the provider refuses before any network call, and records nothing', async () => {
      const m = mockFetch([apiOk(goodPlan())]);
      const provider = new OpenAiPlanProvider({ readConfig: () => readPlannerAiConfig(without('OPENAI_API_KEY')), fetchImpl: m.f });
      expect(provider.isConfigured()).toBe(false);
      expect(provider.usageLimits()).toBeNull();
      await expect(provider.generatePlan(req())).rejects.toMatchObject({ statusCode: 503, code: 'PLANNER_AI_NOT_CONFIGURED' });
      expect(m.calls).toHaveLength(0);
      expect(globalFetch).not.toHaveBeenCalled();
      expect(await PlannerAiUsage.countDocuments()).toBe(0);
    });
    it('the default provider fails safely through the API when nothing is configured', async () => {
      const draft = (await request(app).post('/api/v1/planner/drafts').set(as('owner')).send({ projectId: String(projA._id), month: 3, year: 2027, totalMonthlyBudget: 100000, paidPercent: 40 })).body.data;
      const r = await request(app).post(`/api/v1/planner/drafts/${draft.id}/generate`).set(as('owner')).send({});
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe('PLANNER_AI_NOT_CONFIGURED');
      expect(globalFetch).not.toHaveBeenCalled();
      expect(await PlannerAiUsage.countDocuments()).toBe(0);
    });
  });

  // ------------------------------------------------------------------ daily caps
  describe('daily caps and duplicate accounting', () => {
    const limits = (o: Partial<{ dailyCostCapUsd: number; dailyMaxRuns: number }> = {}) => ({ dailyCostCapUsd: 5, dailyMaxRuns: 20, ...o });
    const call = (org: Types.ObjectId, cost: number | null, over: Record<string, unknown> = {}) =>
      PlannerAiUsage.create({ kind: 'CALL', organizationId: org, draftId: new Types.ObjectId(), runId: `seed-${new Types.ObjectId()}`, attempt: 1, day: indiaDay(), provider: 'openai', aiModel: 'm', outcome: 'SUCCEEDED', estimatedCostUsd: cost, ...over });

    it('refuses new runs once the daily cost cap is reached, and allows them below it', async () => {
      await call(orgA, 4.99);
      await expect(plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: 'r1' }, limits())).resolves.toBeUndefined();
      await call(orgA, 0.01); // exactly the cap
      const err: any = await plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: 'r2' }, limits()).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 429, code: 'PLANNER_AI_DAILY_CAP_REACHED' });
      expect(await PlannerAiUsage.countDocuments({ kind: 'RUN', runId: 'r2' })).toBe(0); // a refused run leaves no record
    });
    it('counts only calls with a known cost toward the cost cap (unknown stays unknown)', async () => {
      await call(orgA, null);
      await call(orgA, null);
      expect(await plannerUsage.costToday(orgA)).toBe(0);
    });
    it('refuses runs beyond the daily run cap, which also covers calls of unknown cost', async () => {
      const ok = async (i: number) => plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: `run-${i}` }, limits({ dailyMaxRuns: 2 }));
      await ok(1);
      await ok(2);
      await expect(ok(3)).rejects.toMatchObject({ statusCode: 429, code: 'PLANNER_AI_DAILY_CAP_REACHED' });
      expect(await plannerUsage.runsToday(orgA)).toBe(2);
      await expect(plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: 'run-1' }, limits({ dailyMaxRuns: 2 }))).resolves.toBeUndefined(); // the same run again: no new place needed
      expect(await plannerUsage.runsToday(orgA)).toBe(2);
    });
    it('a cap of zero blocks every run', async () => {
      await expect(plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: 'z' }, limits({ dailyMaxRuns: 0 }))).rejects.toMatchObject({ statusCode: 429 });
      await expect(plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: 'z2' }, limits({ dailyCostCapUsd: 0 }))).rejects.toMatchObject({ statusCode: 429 });
    });
    it('simultaneous runs at the boundary: exactly the allowed number get in', async () => {
      const rs = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((i) => plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: `par-${i}` }, limits({ dailyMaxRuns: 2 }))));
      expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      expect(await plannerUsage.runsToday(orgA)).toBe(2);
    });
    it('resets each India day: yesterday\'s usage does not count', async () => {
      await call(orgA, 99, { day: '2020-01-01' });
      await PlannerAiUsage.create({ kind: 'RUN', organizationId: orgA, draftId: new Types.ObjectId(), runId: 'old', attempt: 0, day: '2020-01-01' });
      expect(await plannerUsage.costToday(orgA)).toBe(0);
      expect(await plannerUsage.runsToday(orgA)).toBe(0);
      await expect(plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: 'new' }, limits())).resolves.toBeUndefined();
      expect(indiaDay(new Date('2027-03-04T19:00:00Z'))).toBe('2027-03-05'); // 00:30 in India is already the next day
      expect(indiaDay(new Date('2027-03-04T18:00:00Z'))).toBe('2027-03-04');
    });
    it('isolates organizations: one organization\'s usage never counts against another', async () => {
      await call(orgA, 50);
      await plannerUsage.beginRun({ organizationId: orgA, draftId: new Types.ObjectId(), runId: 'a1' }, limits({ dailyCostCapUsd: 1000, dailyMaxRuns: 1 })).catch(() => undefined);
      await expect(plannerUsage.beginRun({ organizationId: orgB, draftId: new Types.ObjectId(), runId: 'b1' }, limits({ dailyMaxRuns: 1 }))).resolves.toBeUndefined();
      expect(await plannerUsage.costToday(orgB)).toBe(0);
      expect(await plannerUsage.runsToday(orgB)).toBe(1);
      expect((await plannerUsage.summary(orgB)).calls).toBe(0);
    });
    it('records one attempt only once, however many times it is recorded', async () => {
      const c = ctx();
      const rec = () => plannerUsage.recordCall({ ...c, attempt: 1, provider: 'openai', model: 'm', outcome: 'SUCCEEDED', usage: USAGE, inputUsdPerMTok: 2.5, outputUsdPerMTok: 10 });
      await Promise.all([rec(), rec(), rec()]);
      await rec();
      expect(await PlannerAiUsage.countDocuments({ kind: 'CALL', runId: c.runId })).toBe(1);
      expect(await plannerUsage.costToday(orgA)).toBe(COST);
    });
    it('retries are not extra runs: three attempts are one run, and each real attempt adds its own cost once', async () => {
      const c = ctx();
      await plannerUsage.beginRun({ organizationId: c.organizationId, draftId: c.draftId, runId: c.runId }, limits());
      const { provider } = make([apiErr(500), apiOk('not json', USAGE), apiOk(goodPlan())]);
      await provider.generatePlan(req({ context: c }));
      expect(await plannerUsage.runsToday(orgA)).toBe(1);
      const docs = await callDocs(c.runId);
      expect(docs.map((d) => [d.attempt, d.outcome])).toEqual([[1, 'HTTP_ERROR'], [2, 'INVALID_OUTPUT'], [3, 'SUCCEEDED']]);
      expect(await plannerUsage.costToday(orgA)).toBeCloseTo(COST * 2, 9); // the failed HTTP call reported nothing, the other two reported usage
    });
    it('stops a retry that would go past the cap', async () => {
      await call(orgA, 4.99);
      const c = ctx();
      const { provider, calls } = make([apiOk('not json', { input_tokens: 4_000_000, output_tokens: 0, total_tokens: 4_000_000 }), apiOk(goodPlan())], { inputUsdPerMTok: 2.5 }); // the first call alone costs $10
      const err: any = await provider.generatePlan(req({ context: c })).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 429, code: 'PLANNER_AI_DAILY_CAP_REACHED' });
      expect(calls).toHaveLength(1); // no second paid call
    });
  });

  // ------------------------------------------------------------------ through the API
  const as = (who: string, org: Types.ObjectId = who === 'ownerB' ? orgB : orgA) => ({ Authorization: `Bearer ${tokens[who]}`, 'X-Organization-Id': String(org) });
  const api = {
    create: (who: string, over: Record<string, unknown> = {}) => request(app).post('/api/v1/planner/drafts').set(as(who)).send({ projectId: String(projA._id), month: 3, year: 2027, totalMonthlyBudget: 100000, paidPercent: 40, ...over }),
    generate: (who: string, id: string) => request(app).post(`/api/v1/planner/drafts/${id}/generate`).set(as(who)).send({}),
    get: (who: string, id: string) => request(app).get(`/api/v1/planner/drafts/${id}`).set(as(who)),
    approve: (who: string, id: string) => request(app).post(`/api/v1/planner/drafts/${id}/approve`).set(as(who)).send({}),
  };
  const useOpenAi = (steps: Parameters<typeof mockFetch>[0], c: Partial<PlannerAiConfig> = {}) => {
    const m = make(steps, c);
    setPlanProviderOverride(m.provider);
    return m;
  };
  const noSideEffects = async () => {
    expect(await Plan.countDocuments()).toBe(0);
    expect(await PlanItem.countDocuments()).toBe(0);
    expect(await Campaign.countDocuments()).toBe(0);
    expect(await MetaConnection.countDocuments()).toBe(0);
    expect(globalFetch).not.toHaveBeenCalled();
  };

  describe('generation through the API with the OpenAI provider (mocked HTTP)', () => {
    it('generates a READY draft, records usage, and returns nothing secret', async () => {
      const m = useOpenAi([apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ status: 'READY', itemCount: 3, factCheckPassed: true, ai: { provider: 'openai', model: 'test-model-1-2027-01-01' } });
      expect(r.body.data.generatedPlan.items.find((i: any) => i.itemKey === 'ig-1').publishMode).toBe('PLANNED_MANUAL_ONLY');
      expect(r.body.data.generatedPlan.items.find((i: any) => i.itemKey === 'ad-1').publishMode).toBe('PAID_PLANNING_ONLY');
      expect(m.calls).toHaveLength(1);
      expect(await PlannerAiUsage.countDocuments({ kind: 'RUN' })).toBe(1);
      const [doc] = await callDocs();
      expect(String(doc.organizationId)).toBe(String(orgA));
      expect(String(doc.draftId)).toBe(d.id);
      expect(doc.estimatedCostUsd).toBe(COST);
      const everything = JSON.stringify([r.body, (await api.get('owner', d.id)).body]);
      for (const leak of [KEY, SECRET_PHONE, SECRET_NOTE, 'Bearer']) expect(everything).not.toContain(leak);
      await noSideEffects();
    });
    it('sends OpenAI only verified facts and approved media, never private property data', async () => {
      const m = useOpenAi([apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      await api.generate('owner', d.id);
      const sent = JSON.stringify(m.calls[0].body);
      expect(sent).toContain('Green Heights');
      expect(sent).toContain('Use ONLY the facts listed above'); // the existing no-invention rules travel with every request
      expect(sent).toContain('Instagram items are planned only');
      for (const leak of [SECRET_PHONE, SECRET_NOTE, 'ownerContacts', 'privateNotes', KEY]) expect(sent).not.toContain(leak);
    });
    it('uses a retry transparently: one run, two billed calls, READY', async () => {
      const m = useOpenAi([apiOk('{broken'), apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      expect((await api.generate('owner', d.id)).body.data.status).toBe('READY');
      expect(m.calls).toHaveLength(2);
      expect(await PlannerAiUsage.countDocuments({ kind: 'RUN' })).toBe(1);
      expect(await PlannerAiUsage.countDocuments({ kind: 'CALL' })).toBe(2);
    });
    it('the draft stays retryable after a provider failure, with a generic message and a recorded attempt', async () => {
      const m = useOpenAi([apiErr(500)]);
      const d = (await api.create('owner')).body.data;
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(502);
      expect(r.body.error.code).toBe('PLANNER_AI_UNAVAILABLE');
      expect(JSON.stringify(r.body)).not.toContain(PROVIDER_ERROR_TEXT);
      expect(JSON.stringify(r.body)).not.toContain(KEY);
      const cur = (await api.get('owner', d.id)).body.data;
      expect(cur.status).toBe('DRAFT');
      expect(JSON.stringify(cur)).not.toContain(PROVIDER_ERROR_TEXT);
      expect(m.calls).toHaveLength(3);
      setPlanProviderOverride(make([apiOk(goodPlan())]).provider);
      expect((await api.generate('owner', d.id)).status).toBe(200);
      expect(await PlannerAiUsage.countDocuments({ kind: 'RUN' })).toBe(2); // two separate clicks = two runs
    });
    it('a refusal is a clear 422 and the draft is unchanged', async () => {
      useOpenAi([{ status: 200, body: { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }], usage: USAGE } }]);
      const d = (await api.create('owner')).body.data;
      const r = await api.generate('owner', d.id);
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('PLANNER_AI_REFUSED');
      expect((await api.get('owner', d.id)).body.data).toMatchObject({ status: 'DRAFT', generatedPlan: null });
    });
    it('still validates what the AI says against the verified facts and the budget (its words are not trusted)', async () => {
      // over the paid budget: rejected, but the call that was paid for is still on the books
      useOpenAi([apiOk(plan([paidItem({ dailyBudget: 5000, durationDays: 10, totalSuggestedSpend: 50000 })]))]);
      const a = (await api.create('owner')).body.data;
      const over = await api.generate('owner', a.id);
      expect(over.status).toBe(422);
      expect(over.body.error.code).toBe('PLAN_EXCEEDS_BUDGET');
      expect(await PlannerAiUsage.countDocuments({ kind: 'CALL', draftId: a.id })).toBe(1);
      // an invented claim: stored, flagged, and cannot be approved
      useOpenAi([apiOk(plan([item({ caption: 'Exclusive 9 BHK mansions from Rs 12 lakh.' })]))]);
      const b = (await api.create('owner', { month: 4 })).body.data;
      useOpenAi([apiOk(plan([item({ scheduledDate: '2027-04-05', caption: 'Exclusive 9 BHK mansions from Rs 12 lakh.' })]))]);
      const g = await api.generate('owner', b.id);
      expect(g.body.data.factCheckPassed).toBe(false);
      expect((await api.approve('owner', b.id)).body.error.code).toBe('FACT_CHECK_FAILED');
      // media that is not approved for this property
      useOpenAi([apiOk(plan([item({ scheduledDate: '2027-05-05', suggestedMediaId: String(new Types.ObjectId()) })]))]);
      const c = (await api.create('owner', { month: 5 })).body.data;
      const bad = await api.generate('owner', c.id);
      expect(bad.status).toBe(422);
      expect(bad.body.error.code).toBe('PLANNER_INVALID_PLAN');
    });
    it('refuses over the daily run cap (429), leaves the draft alone and makes no paid call', async () => {
      const m = useOpenAi([apiOk(goodPlan())], { dailyMaxRuns: 1 });
      const a = (await api.create('owner')).body.data;
      const b = (await api.create('owner', { month: 4 })).body.data;
      expect((await api.generate('owner', a.id)).status).toBe(200);
      const r = await api.generate('owner', b.id);
      expect(r.status).toBe(429);
      expect(r.body.error.code).toBe('PLANNER_AI_DAILY_CAP_REACHED');
      expect(m.calls).toHaveLength(1);
      expect((await api.get('owner', b.id)).body.data.status).toBe('DRAFT');
      expect(await plannerUsage.runsToday(orgA)).toBe(1); // the refused run left no record
    });
    it('refuses over the daily cost cap, and organizations do not share the cap', async () => {
      const m = useOpenAi([apiOk(goodPlan())], { dailyCostCapUsd: 0.02 }); // one call costs 0.0225
      const a = (await api.create('owner')).body.data;
      expect((await api.generate('owner', a.id)).status).toBe(200);
      const b = (await api.create('owner', { month: 4 })).body.data;
      const r = await api.generate('owner', b.id);
      expect(r.status).toBe(429);
      expect(m.calls).toHaveLength(1);
      // another organization still has its own full allowance
      const projB = await Project.create({ organizationId: orgB, name: 'B Tower', slug: 'b-tower-x', category: 'RESIDENTIAL', subtype: 'x', status: 'ACTIVE', reraNumber: 'R', location: { city: 'Pune' }, priceRange: { min: 1, max: 2, display: 'x' }, amenities: [] });
      const bd = (await api.create('ownerB', { projectId: String(projB._id) })).body.data;
      setPlanProviderOverride(make([apiOk(plan([item({ headline: 'B Tower living', caption: 'Discover B Tower in Pune.' })]))], { dailyCostCapUsd: 0.02 }).provider);
      expect((await api.generate('ownerB', bd.id)).status).toBe(200);
      expect(await plannerUsage.costToday(orgB)).toBe(COST);
      expect(await plannerUsage.costToday(orgA)).toBe(COST);
      expect((await api.get('ownerB', a.id)).status).toBe(404); // and cannot see A's draft
    });
    it('simultaneous generations of one draft pay for one run', async () => {
      const m = useOpenAi([apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      const rs = await Promise.all([1, 2, 3].map(() => api.generate('owner', d.id)));
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      expect(m.calls).toHaveLength(1);
      expect(await PlannerAiUsage.countDocuments({ kind: 'RUN' })).toBe(1);
      expect(await PlannerAiUsage.countDocuments({ kind: 'CALL' })).toBe(1);
    });
    it('writes no log line containing the key, the prompt, the property secrets or the provider\'s error text', async () => {
      const lines: string[] = [];
      for (const level of ['info', 'warn', 'error', 'debug', 'trace', 'fatal'] as const) vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => void lines.push(JSON.stringify(a))) as any);
      useOpenAi([apiErr(429, 'rate_limit_exceeded'), apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      await api.generate('owner', d.id);
      useOpenAi([apiErr(401, 'invalid_api_key')]);
      const e = (await api.create('owner', { month: 4 })).body.data;
      await api.generate('owner', e.id);
      const all = lines.join('\n');
      expect(all).toContain('planner_ai_call'); // it does log, safely
      for (const leak of [KEY, 'sk-test', PROVIDER_ERROR_TEXT, 'SYSTEM PROMPT', SECRET_PHONE, SECRET_NOTE, 'Green Heights in Sector']) expect(all).not.toContain(leak);
    });
    it('makes no Calendar, campaign, Meta or other network activity across a full lifecycle', async () => {
      const m = useOpenAi([apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      await api.generate('owner', d.id);
      await api.approve('owner', d.id);
      expect(m.calls.every((c) => c.url === 'https://api.openai.com/v1/responses')).toBe(true); // only the mocked OpenAI address
      await noSideEffects();
    });
  });

  // ------------------------------------------------------------------ usage-recording failures
  describe('usage-recording failures fail safely', () => {
    const failing = (which: 'reserveCall' | 'recordCall') => ({ ...plannerUsage, [which]: async () => { throw new Error(`DB-INTERNAL-${PROVIDER_ERROR_TEXT}`); } }) as typeof plannerUsage;
    const withUsage = (usage: typeof plannerUsage, steps: Parameters<typeof mockFetch>[0]) => {
      const m = mockFetch(steps);
      const provider = new OpenAiPlanProvider({ readConfig: () => ({ ok: true, config: cfg() }), fetchImpl: m.f, usage, sleep: async () => undefined });
      return { provider, ...m };
    };

    it('makes no paid call when the call cannot be put on the books first', async () => {
      const { provider, calls } = withUsage(failing('reserveCall'), [apiOk(goodPlan())]);
      const err: any = await provider.generatePlan(req()).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 503, code: 'PLANNER_USAGE_RECORDING_FAILED' });
      expect(calls).toHaveLength(0);
      expect(JSON.stringify(err)).not.toMatch(/DB-INTERNAL|PROVIDER-INTERNAL|sk-test/);
    });
    it('does not return a plan from a call it could not record, and makes no further calls', async () => {
      const c = ctx();
      const { provider, calls } = withUsage({ ...plannerUsage, recordCall: async () => { throw new Error('DB-INTERNAL'); } } as typeof plannerUsage, [apiOk('{broken'), apiOk(goodPlan())]);
      const err: any = await provider.generatePlan(req({ context: c })).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 503, code: 'PLANNER_USAGE_RECORDING_FAILED' });
      expect(calls).toHaveLength(1); // no retry after an unrecorded call
      // the call stays on the books, as PENDING with unknown cost: it is counted, never silently dropped
      const docs = await callDocs(c.runId);
      expect(docs).toHaveLength(1);
      expect(docs[0]).toMatchObject({ outcome: 'PENDING', estimatedCostUsd: null, attempt: 1 });
      expect(await plannerUsage.pendingToday(orgA)).toBe(1);
      expect((await plannerUsage.summary(orgA)).callsWithUnknownCost).toBe(1);
    });
    it('a successful provider answer is also withheld when its usage cannot be recorded', async () => {
      const { provider, calls } = withUsage(failing('recordCall'), [apiOk(goodPlan())]);
      await expect(provider.generatePlan(req())).rejects.toMatchObject({ code: 'PLANNER_USAGE_RECORDING_FAILED' });
      expect(calls).toHaveLength(1);
    });
    it('reserves the call before it is made, and fills the same record in afterwards (never two records)', async () => {
      const c = ctx();
      let seenDuringCall: any[] = [];
      const { provider } = make([async () => { seenDuringCall = await callDocs(c.runId); return apiOk(goodPlan()); }]);
      await provider.generatePlan(req({ context: c }));
      expect(seenDuringCall.map((d) => d.outcome)).toEqual(['PENDING']);
      expect((await callDocs(c.runId)).map((d) => d.outcome)).toEqual(['SUCCEEDED']);
      expect(await plannerUsage.pendingToday(orgA)).toBe(0);
    });
    it('a retry after a recorded failure still works, each attempt reserved and recorded once', async () => {
      const c = ctx();
      await make([apiErr(500), apiOk(goodPlan())]).provider.generatePlan(req({ context: c }));
      expect((await callDocs(c.runId)).map((d) => [d.attempt, d.outcome])).toEqual([[1, 'HTTP_ERROR'], [2, 'SUCCEEDED']]);
    });
    it('recording the same attempt twice does not double-count after it was filled in', async () => {
      const c = ctx();
      await plannerUsage.reserveCall({ ...c, attempt: 1, provider: 'openai', model: 'm' });
      const rec = () => plannerUsage.recordCall({ ...c, attempt: 1, provider: 'openai', model: 'm', outcome: 'SUCCEEDED', usage: USAGE, inputUsdPerMTok: 2.5, outputUsdPerMTok: 10 });
      await rec();
      await rec();
      await plannerUsage.reserveCall({ ...c, attempt: 1, provider: 'openai', model: 'm' }); // a repeat reserve changes nothing
      expect(await PlannerAiUsage.countDocuments({ kind: 'CALL', runId: c.runId })).toBe(1);
      expect(await plannerUsage.costToday(orgA)).toBe(COST);
    });

    const breakWrites = (when: 'reserve' | 'record') => {
      const real = PlannerAiUsage.updateOne.bind(PlannerAiUsage);
      return vi.spyOn(PlannerAiUsage, 'updateOne').mockImplementation(((filter: any, update: any, opts: any) => {
        const isReserve = update?.$setOnInsert?.outcome === 'PENDING';
        const isRecord = !isReserve && filter?.kind === 'CALL';
        if ((when === 'reserve' && isReserve) || (when === 'record' && isRecord)) return Promise.reject(new Error(`DB-INTERNAL ${KEY}`)) as any;
        return real(filter, update, opts);
      }) as any);
    };
    it('API: a recording failure leaves the draft retryable, with a safe error and the run still counted', async () => {
      const m = useOpenAi([apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      const spy = breakWrites('record');
      const r = await api.generate('owner', d.id);
      spy.mockRestore();
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe('PLANNER_USAGE_RECORDING_FAILED');
      expect(JSON.stringify(r.body)).not.toMatch(/DB-INTERNAL|sk-test|PROVIDER-INTERNAL/);
      expect(m.calls).toHaveLength(1);
      const cur = (await api.get('owner', d.id)).body.data;
      expect(cur).toMatchObject({ status: 'DRAFT', generatedPlan: null });
      expect(JSON.stringify(cur)).not.toMatch(/DB-INTERNAL|sk-test/);
      // the paid call is still on the books and the run is counted, so it cannot be used to dodge the caps
      expect(await plannerUsage.runsToday(orgA)).toBe(1);
      expect(await plannerUsage.pendingToday(orgA)).toBe(1);
      // the user can try again once recording works
      expect((await api.generate('owner', d.id)).status).toBe(200);
      expect(await plannerUsage.runsToday(orgA)).toBe(2);
      await noSideEffects();
    });
    it('API: if the call cannot be reserved, nothing is sent to the provider and the draft is untouched', async () => {
      const m = useOpenAi([apiOk(goodPlan())]);
      const d = (await api.create('owner')).body.data;
      const spy = breakWrites('reserve');
      const r = await api.generate('owner', d.id);
      spy.mockRestore();
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe('PLANNER_USAGE_RECORDING_FAILED');
      expect(m.calls).toHaveLength(0);
      expect((await api.get('owner', d.id)).body.data.status).toBe('DRAFT');
    });
    it('API: unrecorded calls still count against the daily run cap, and other organizations are unaffected', async () => {
      useOpenAi([apiOk(goodPlan())], { dailyMaxRuns: 1 });
      const d = (await api.create('owner')).body.data;
      const spy = breakWrites('record');
      await api.generate('owner', d.id);
      spy.mockRestore();
      const again = await api.generate('owner', d.id);
      expect(again.status).toBe(429); // the failed-to-record run used the only place
      expect(await plannerUsage.runsToday(orgB)).toBe(0);
    });
  });
});
