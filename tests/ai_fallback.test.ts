import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AppError } from '../src/utils/AppError.js';
import { FallbackRouter, type VisionProvider } from '../src/modules/ai/fallback/router.js';
import { AiProviderUsage } from '../src/modules/ai/fallback/usage.js';
import { chatVision, redactContacts } from '../src/modules/ai/fallback/providers.js';

/** No test here reaches any real AI service: providers are fakes and fetch is faked */
const fail = (code: string, details?: unknown) => new AppError(503, code, code, details);
const card = { title: 'Front elevation', description: 'A house.' };

function fake(id: string, over: Partial<VisionProvider> = {}): VisionProvider & { call: ReturnType<typeof vi.fn> } {
  return {
    id,
    label: id,
    model: () => `${id}-model`,
    configured: () => true,
    dailyLimit: () => null,
    call: vi.fn().mockResolvedValue(card),
    ...over,
  } as VisionProvider & { call: ReturnType<typeof vi.fn> };
}

const req = { prompt: 'describe', images: [{ data: Buffer.from('x'), mimeType: 'image/jpeg' }], feature: 'Photo analysis' };

describe('AI provider fallback', () => {
  let mongod: MongoMemoryServer;
  let clock = 0;
  const router = (list: VisionProvider[]) => new FallbackRouter(list, { now: () => clock, sleep: async () => {}, timeoutMs: 50 });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await AiProviderUsage.init();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    clock = 1_000_000;
    await AiProviderUsage.deleteMany({});
  });

  it('uses the first provider when it works', async () => {
    const a = fake('gemini');
    const b = fake('groq');
    const out = await router([a, b]).run(req);
    expect(out).toMatchObject({ data: card, provider: 'gemini', model: 'gemini-model' });
    expect(b.call).not.toHaveBeenCalled();
  });

  it.each(['AI_BUSY', 'AI_RATE_LIMITED', 'AI_DAILY_LIMIT', 'AI_TIMEOUT', 'AI_SERVER_ERROR', 'AI_NETWORK'])('moves to the next provider on %s', async (code) => {
    const a = fake('gemini', { call: vi.fn().mockRejectedValue(fail(code)) });
    const b = fake('groq');
    expect((await router([a, b]).run(req)).provider).toBe('groq');
  });

  it('does not send a photo elsewhere when the first provider blocked it for safety', async () => {
    const a = fake('gemini', { call: vi.fn().mockRejectedValue(fail('AI_SAFETY_BLOCKED')) });
    const b = fake('groq');
    await expect(router([a, b]).run(req)).rejects.toMatchObject({ code: 'AI_SAFETY_BLOCKED' });
    expect(b.call).not.toHaveBeenCalled();
  });

  it('gives up on a provider that hangs', async () => {
    const a = fake('gemini', { call: vi.fn().mockReturnValue(new Promise(() => {})) });
    expect((await router([a, fake('groq')]).run(req)).provider).toBe('groq');
  });

  it('treats an answer with the wrong shape as a failure', async () => {
    const a = fake('gemini', { call: vi.fn().mockResolvedValue({ nothing: true }) });
    const out = await router([a, fake('groq')]).run({ ...req, validate: (d) => Boolean((d as typeof card).title) });
    expect(out.provider).toBe('groq');
  });

  it('retries a busy fallback once, but not a rate limit', async () => {
    const busy = fake('groq', { call: vi.fn().mockRejectedValue(fail('AI_BUSY')) });
    const limited = fake('openrouter', { call: vi.fn().mockRejectedValue(fail('AI_RATE_LIMITED')) });
    await expect(router([fake('gemini', { call: vi.fn().mockRejectedValue(fail('AI_BUSY')) }), busy, limited]).run(req)).rejects.toMatchObject({
      code: 'AI_ALL_BUSY',
    });
    expect(busy.call).toHaveBeenCalledTimes(2);
    expect(limited.call).toHaveBeenCalledTimes(1);
  });

  it('skips providers without a key', async () => {
    const a = fake('gemini', { call: vi.fn().mockRejectedValue(fail('AI_BUSY')) });
    const b = fake('groq', { configured: () => false });
    expect((await router([a, b, fake('openrouter')]).run(req)).provider).toBe('openrouter');
    expect(b.call).not.toHaveBeenCalled();
  });

  it('keeps the original error when there is no fallback at all', async () => {
    const a = fake('gemini', { call: vi.fn().mockRejectedValue(fail('AI_BUSY')) });
    await expect(router([a, fake('groq', { configured: () => false })]).run(req)).rejects.toMatchObject({ code: 'AI_BUSY' });
  });

  it('stops calling a failing provider for a while, then tries it again', async () => {
    const a = fake('gemini', { call: vi.fn().mockRejectedValue(fail('AI_BUSY')) });
    const r = router([a, fake('groq')]);
    for (let i = 0; i < 5; i++) await r.run(req);
    expect(a.call).toHaveBeenCalledTimes(3);
    clock += 3 * 60 * 1000;
    await r.run(req);
    expect(a.call).toHaveBeenCalledTimes(4);
  });

  it('never sends more than a provider’s daily limit, even when asked at the same time', async () => {
    const a = fake('gemini', { call: vi.fn().mockRejectedValue(fail('AI_BUSY')) });
    const b = fake('groq', { dailyLimit: () => 2 });
    const r = router([a, b]);
    const results = await Promise.allSettled([r.run(req), r.run(req), r.run(req), r.run(req)]);
    expect(b.call).toHaveBeenCalledTimes(2);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(2);
  });

  it('reports status and usage without any key', async () => {
    const r = router([fake('gemini', { call: vi.fn().mockRejectedValue(fail('AI_BUSY')) }), fake('groq', { dailyLimit: () => 9 }), fake('openrouter', { configured: () => false })]);
    await r.run(req);
    const s = await r.status();
    expect(s.map((p) => [p.id, p.state])).toEqual([['gemini', 'ok'], ['groq', 'ok'], ['openrouter', 'off']]);
    expect(s[1]).toMatchObject({ used: 1, limit: 9 });
    expect(s[0].lastError).toBe('AI_BUSY');
  });
});

describe('OpenAI-style vision call (Groq, OpenRouter)', () => {
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status, headers }));
  const base = { url: 'https://example.invalid/v1/chat/completions', key: 'k-secret', model: 'm', prompt: 'p', images: req.images };

  it('reads JSON out of an answer with thinking and code fences', async () => {
    const http = answer(200, { choices: [{ message: { content: '<think>hm {x}</think>```json\n{"title":"T"}\n```' } }] });
    await expect(chatVision({ ...base, fetcher: http })).resolves.toEqual({ title: 'T' });
    const sent = JSON.parse(http.mock.calls[0][1].body);
    expect(sent.messages[0].content[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
  });

  it.each([
    [503, {}, 'AI_BUSY'],
    [429, {}, 'AI_RATE_LIMITED'],
    [429, { error: { message: 'Rate limit: free-models-per-day' } }, 'AI_DAILY_LIMIT'],
    [500, {}, 'AI_SERVER_ERROR'],
    [401, {}, 'AI_KEY_INVALID'],
    [200, { error: { code: 503, message: 'no upstream' } }, 'AI_BUSY'],
    [200, { choices: [{ message: { content: 'not json' } }] }, 'AI_BAD_ANSWER'],
  ])('turns HTTP %s into a clear code', async (status, body, code) => {
    await expect(chatVision({ ...base, fetcher: answer(status, body) })).rejects.toMatchObject({ code });
  });

  it('never puts the key in an error', async () => {
    const err = await chatVision({ ...base, fetcher: answer(400, { error: { message: 'bad key k-secret' } }) }).catch((e) => e);
    expect(JSON.stringify([err.message, err.details])).not.toContain('k-secret');
  });

  it('removes phone numbers and email addresses before text leaves for a fallback', () => {
    const out = redactContacts('Call +91 98765 43210 or sales@example.com. 3 BHK, 1450 sq ft, price 85 lakh, RERA PBRERA-SAS80-PR0123');
    expect(out).not.toMatch(/98765|sales@example/);
    expect(out).toContain('1450 sq ft');
    expect(out).toContain('PBRERA-SAS80-PR0123');
  });
});
