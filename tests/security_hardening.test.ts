import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { Types } from 'mongoose';
import { Request, Response } from 'express';
import { env } from '../src/config/env.js';
import { authenticate } from '../src/middleware/authenticate.js';
import { storageAuth, orgIdFromStorageKey } from '../src/middleware/storageAuth.js';
import { Membership } from '../src/models/Membership.js';
import { generateAccessToken } from '../src/utils/token.js';
import { verifyGoogleIdToken } from '../src/utils/googleAuth.js';
import { metaWebhookService } from '../src/modules/webhooks/metaWebhookService.js';

const mkReq = (over: Partial<Request> = {}) =>
  ({ headers: {}, query: {}, cookies: {}, path: '/', ...over }) as unknown as Request;
const tokenFor = (userId: string, isPlatformAdmin = false) =>
  generateAccessToken({ userId, email: 'u@example.com', isPlatformAdmin });
const run = (mw: typeof storageAuth, req: Request) =>
  new Promise<unknown>((resolve) => mw(req, {} as Response, (err?: unknown) => resolve(err)));

describe('authenticate: no tokens in the URL', () => {
  it('ignores ?token= and demands real credentials', () => {
    const req = mkReq({ query: { token: tokenFor(new Types.ObjectId().toString()) } as never });
    expect(() => authenticate(req, {} as Response, () => {})).toThrow(/Authentication required/);
  });
  it('still accepts the Authorization header', () => {
    const req = mkReq({ headers: { authorization: `Bearer ${tokenFor('u1')}` } });
    const next = vi.fn();
    authenticate(req, {} as Response, next);
    expect(next).toHaveBeenCalled();
  });
});

describe('storageAuth', () => {
  const orgId = new Types.ObjectId().toString();
  const userId = new Types.ObjectId().toString();
  beforeEach(() => vi.restoreAllMocks());

  it('extracts the org id from every key layout', () => {
    expect(orgIdFromStorageKey(`org_${orgId}/abc.png`)).toBe(orgId);
    expect(orgIdFromStorageKey(`creatives/${orgId}/${new Types.ObjectId()}/4x5.png`)).toBe(orgId);
    expect(orgIdFromStorageKey('ai-videos/veo-1.mp4')).toBeNull();
  });

  it('rejects unauthenticated requests', async () => {
    const err = (await run(storageAuth, mkReq({ path: `/org_${orgId}/a.png` }))) as { statusCode: number };
    expect(err.statusCode).toBe(401);
  });

  it('allows an active member via the cookie', async () => {
    vi.spyOn(Membership, 'exists').mockResolvedValue({ _id: new Types.ObjectId() } as never);
    const req = mkReq({ path: `/org_${orgId}/a.png`, cookies: { accessToken: tokenFor(userId) } as never });
    expect(await run(storageAuth, req)).toBeUndefined();
  });

  it('blocks a user from another organization', async () => {
    vi.spyOn(Membership, 'exists').mockResolvedValue(null as never);
    const req = mkReq({ path: `/org_${orgId}/a.png`, cookies: { accessToken: tokenFor(userId) } as never });
    expect(((await run(storageAuth, req)) as { statusCode: number }).statusCode).toBe(403);
  });

  it('keeps video-lab output admin-only', async () => {
    const req = mkReq({ path: '/video-lab/renders/x/reel.mp4', cookies: { accessToken: tokenFor(userId) } as never });
    expect(((await run(storageAuth, req)) as { statusCode: number }).statusCode).toBe(403);
    const admin = mkReq({ path: '/video-lab/renders/x/reel.mp4', cookies: { accessToken: tokenFor(userId, true) } as never });
    expect(await run(storageAuth, admin)).toBeUndefined();
  });
});

describe('verifyGoogleIdToken', () => {
  const good = () => ({
    aud: 'client-123',
    iss: 'https://accounts.google.com',
    exp: String(Math.floor(Date.now() / 1000) + 600),
    email: 'Owner@Example.com',
    email_verified: 'true',
    name: 'Owner',
  });
  const mockFetch = (body: unknown, ok = true) =>
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok, json: async () => body }));
  beforeEach(() => {
    (env as { GOOGLE_CLIENT_ID: string }).GOOGLE_CLIENT_ID = 'client-123';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    (env as { GOOGLE_CLIENT_ID: string }).GOOGLE_CLIENT_ID = '';
  });

  it('accepts a valid token and lower-cases the email', async () => {
    mockFetch(good());
    expect(await verifyGoogleIdToken('t')).toEqual({ email: 'owner@example.com', name: 'Owner' });
  });
  it.each([
    ['wrong audience', { aud: 'someone-else' }],
    ['unverified email', { email_verified: 'false' }],
    ['expired', { exp: '1' }],
    ['wrong issuer', { iss: 'https://evil.example' }],
  ])('rejects %s', async (_n, patch) => {
    mockFetch({ ...good(), ...patch });
    await expect(verifyGoogleIdToken('t')).rejects.toMatchObject({ statusCode: 401 });
  });
  it('rejects when Google says the token is bad', async () => {
    mockFetch({}, false);
    await expect(verifyGoogleIdToken('t')).rejects.toMatchObject({ statusCode: 401 });
  });
  it('is disabled (503) when GOOGLE_CLIENT_ID is not configured', async () => {
    (env as { GOOGLE_CLIENT_ID: string }).GOOGLE_CLIENT_ID = '';
    await expect(verifyGoogleIdToken('t')).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe('webhook signature uses the exact raw bytes', () => {
  it('verifies a signature computed over non-canonical JSON', () => {
    const raw = Buffer.from('{ "a":1,   "b": [1,2] }'); // re-serialising would change the bytes
    const secret = 's3cret';
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    expect(metaWebhookService.verifySignature(raw, sig, secret)).toBe(true);
    expect(metaWebhookService.verifySignature(JSON.stringify(JSON.parse(raw.toString())), sig, secret)).toBe(false);
  });
});

describe('production secret guard', () => {
  const runEnv = (extra: Record<string, string>) => {
    try {
      execFileSync('npx', ['tsx', '-e', "import('./src/config/env.ts').then(()=>console.log('BOOTED'))"], {
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', NODE_ENV: 'production', ...extra },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { ok: true, out: '' };
    } catch (e) {
      return { ok: false, out: String((e as { stderr?: string }).stderr) };
    }
  };
  const strong = {
    JWT_SECRET: 'a'.repeat(40),
    JWT_REFRESH_SECRET: 'b'.repeat(40),
    ENCRYPTION_KEY: 'c'.repeat(40),
    ADMIN_PASSWORD: 'Str0ng-admin-pass!',
  };
  it('refuses to start without explicit secrets', () => {
    const r = runEnv({});
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/JWT_SECRET must be set explicitly/);
  });
  it('refuses known default values', () => {
    const r = runEnv({ ...strong, JWT_SECRET: 'realcrm_enterprise_jwt_access_secret_key_2026_xyz' });
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/known default/);
  });
  it('starts with strong, distinct secrets', () => {
    expect(runEnv(strong).ok).toBe(true);
  });
}, );
