import { describe, it, expect, vi } from 'vitest';

describe('GEMINI_DAILY_LIMIT setting', () => {
  it('is read from the environment, and is 20 when not set', async () => {
    const before = process.env.GEMINI_DAILY_LIMIT;
    const load = async (value?: string) => {
      if (value === undefined) delete process.env.GEMINI_DAILY_LIMIT;
      else process.env.GEMINI_DAILY_LIMIT = value;
      vi.resetModules();
      return (await import('../src/config/env.js')).env.GEMINI_DAILY_LIMIT;
    };
    expect(await load('100')).toBe(100);
    // an empty value in .env means "not set", and dotenv does not overwrite it
    expect(await load('')).toBe(20);
    if (before === undefined) delete process.env.GEMINI_DAILY_LIMIT;
    else process.env.GEMINI_DAILY_LIMIT = before;
  });
});
