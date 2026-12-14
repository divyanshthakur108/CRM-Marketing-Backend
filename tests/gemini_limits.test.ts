import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { geminiProvider } from '../src/modules/ai/providers/geminiProvider.js';
import { GeminiUsage, getTodayIST } from '../src/modules/videolab/cacheModel.js';
import { env } from '../src/config/env.js';
import { toAiError } from '../src/utils/aiErrors.js';

/** The Gemini client is faked: these tests never reach Google */
describe('Gemini request limits, retries and error messages', () => {
  const generateContent = vi.fn();
  const provider = geminiProvider as any;
  const ok = { text: '{"ok":true}' };
  const busy = () => new Error('{"error":{"code":503,"message":"high demand","status":"UNAVAILABLE"}}');
  const perMinute = () => new Error('{"error":{"code":429,"message":"quota per minute, retry in 30s","status":"RESOURCE_EXHAUSTED"}}');
  const perDay = () => new Error('{"error":{"code":429,"message":"quota GenerateRequestsPerDayPerProject","status":"RESOURCE_EXHAUSTED"}}');
  const used = async () => (await GeminiUsage.find({ date: getTodayIST() })).reduce((n, d) => n + d.count, 0);
  const ask = () => provider.generateJson('hello', { feature: 'Photo analysis' });

  let mongod: MongoMemoryServer;
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    generateContent.mockReset();
    await GeminiUsage.deleteMany({});
    provider.retryDelayMs = 0;
    provider.blockedUntil.clear();
    vi.spyOn(provider, 'isConfigured').mockReturnValue(true);
    vi.spyOn(provider, 'getClient').mockReturnValue({ models: { generateContent } });
  });

  it('sends nothing once the app daily limit is reached', async () => {
    await GeminiUsage.create({ date: getTodayIST(), model: 'any-model', count: env.GEMINI_DAILY_LIMIT });
    await expect(ask()).rejects.toMatchObject({ code: 'AI_DAILY_LIMIT', statusCode: 429 });
    expect(generateContent).not.toHaveBeenCalled();
    expect(await used()).toBe(env.GEMINI_DAILY_LIMIT);
  });

  it('tries a busy service once more, and counts both requests', async () => {
    generateContent.mockRejectedValue(busy());
    await expect(ask()).rejects.toMatchObject({ code: 'AI_BUSY' });
    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(await used()).toBe(2);
  });

  it('succeeds on the second try after one busy answer', async () => {
    generateContent.mockRejectedValueOnce(busy()).mockResolvedValue(ok);
    await expect(ask()).resolves.toEqual({ ok: true });
    expect(await used()).toBe(2);
  });

  it('does not retry a per-minute rate limit', async () => {
    generateContent.mockRejectedValue(perMinute());
    await expect(ask()).rejects.toMatchObject({ code: 'AI_RATE_LIMITED' });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('stops asking Google after its daily quota is used up', async () => {
    generateContent.mockRejectedValue(perDay());
    await expect(ask()).rejects.toMatchObject({ code: 'AI_DAILY_LIMIT' });
    await expect(ask()).rejects.toMatchObject({ code: 'AI_DAILY_LIMIT' });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it('explains network, server and unreadable-answer failures', () => {
    expect(toAiError(new TypeError('fetch failed'), 'Photo analysis').message).toMatch(/could not reach Gemini/i);
    expect(toAiError(new Error('{"error":{"code":500,"status":"INTERNAL"}}'), 'Photo analysis').message).toMatch(/problem on Google's side/i);
    expect(toAiError(new Error('Gemini returned text that is not valid JSON'), 'Photo analysis').message).toMatch(/could not be read/i);
    const other = toAiError(new Error('{"error":{"code":400,"message":"Unable to process input image.","status":"INVALID_ARGUMENT"}}'), 'Photo analysis');
    expect(other.message).toContain('Unable to process input image.');
    expect(other.message).not.toContain('Gemini returned an error.');
  });
});
