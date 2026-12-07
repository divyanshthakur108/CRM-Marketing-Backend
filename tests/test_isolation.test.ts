/**
 * Automated tests must never use real outside-service credentials or reach the internet,
 * so they cannot spend paid API credits.
 */
import net from 'net';
import { describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { aiOrchestrator } from '../src/modules/ai/providers/aiProviderOrchestrator.js';

const SECRET_SETTINGS = [
  'GEMINI_API_KEY',
  'FAL_KEY',
  'REPLICATE_API_TOKEN',
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_VOICE_ID',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
] as const;

const connectError = (host: string, port: number) =>
  new Promise<string>((resolve) => {
    const socket = net.connect({ host, port });
    const done = (message: string) => {
      socket.destroy();
      resolve(message);
    };
    socket.setTimeout(2000, () => done('timed out'));
    socket.once('connect', () => done('connected'));
    socket.once('error', (e) => done(e.message));
  });

describe('Test isolation', () => {
  it('gives tests no outside-service credentials', () => {
    // Names only: a failure must never print a secret
    expect(SECRET_SETTINGS.filter((name) => Boolean(env[name]))).toEqual([]);
    expect(SECRET_SETTINGS.filter((name) => Boolean(process.env[name]))).toEqual([]);
    expect(['SARVAM_API_KEY', 'KLING_API_KEY'].filter((name) => Boolean(process.env[name]))).toEqual([]);
  });

  it('uses test-only database, login and safety settings', () => {
    expect(env.MONGODB_URI.startsWith('mongodb://127.0.0.1')).toBe(true);
    expect(env.ADMIN_EMAIL).toBe('admin@realcrm.in');
    expect(env.ADMIN_PASSWORD).toBe('AdminPassword123!');
    expect(env.META_ADAPTER).toBe('mock');
    expect(env.CREATIVE_LAB_AI_CLEAN).toBe(false);
  });

  it('never routes images to a paid image service', () => {
    expect(['fal', 'replicate']).not.toContain(aiOrchestrator.getPrimaryImageProvider().name);
  });

  it('blocks connections that leave this machine', async () => {
    // 192.0.2.1 is reserved for documentation, so nothing real is contacted
    expect(await connectError('192.0.2.1', 443)).toMatch(/blocked in tests/i);
    await expect(fetch('https://service.invalid/x')).rejects.toMatchObject({ cause: { message: expect.stringMatching(/blocked in tests/i) } });
  });

  it('still allows local servers', async () => {
    const server = net.createServer((s) => s.end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    expect(await connectError('127.0.0.1', (server.address() as net.AddressInfo).port)).toBe('connected');
    server.close();
  });
});
