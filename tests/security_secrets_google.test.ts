import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { INSECURE_DEFAULTS, assertSecretsSafe, findInsecureSecrets } from '../src/config/secretGuard.js';
import { verifyGoogleIdToken } from '../src/modules/auth/googleVerify.js';
import { authService } from '../src/modules/auth/service.js';
import { User } from '../src/models/User.js';

const strong = { JWT_SECRET: 'a'.repeat(48), JWT_REFRESH_SECRET: 'b'.repeat(48), ENCRYPTION_KEY: 'c'.repeat(48), ADMIN_PASSWORD: 'Str0ng-Admin-Pass' };

describe('production refuses public default secrets', () => {
  it('flags every secret that is still a default, by name only', () => {
    const bad = findInsecureSecrets({ ...INSECURE_DEFAULTS });
    expect(bad).toHaveLength(4);
    expect(bad.join(' ')).not.toContain(INSECURE_DEFAULTS.JWT_SECRET);
  });
  it('flags missing and too-short secrets', () => {
    expect(findInsecureSecrets({ ...strong, JWT_SECRET: 'short' }).join()).toMatch(/JWT_SECRET.*shorter/);
    expect(findInsecureSecrets({ ...strong, ENCRYPTION_KEY: undefined }).join()).toMatch(/ENCRYPTION_KEY/);
  });
  it('throws in production when any secret is insecure, and names which', () => {
    expect(() => assertSecretsSafe('production', { ...strong, JWT_REFRESH_SECRET: INSECURE_DEFAULTS.JWT_REFRESH_SECRET })).toThrow(/JWT_REFRESH_SECRET/);
    expect(() => assertSecretsSafe('production', { ...INSECURE_DEFAULTS })).toThrow(/Refusing to start in production/);
  });
  it('accepts strong secrets in production, and only reports (not throws) outside production', () => {
    expect(assertSecretsSafe('production', strong)).toEqual([]);
    expect(assertSecretsSafe('development', { ...INSECURE_DEFAULTS })).toHaveLength(4);
    expect(assertSecretsSafe('test', { ...INSECURE_DEFAULTS })).toHaveLength(4);
  });
});

describe('verifyGoogleIdToken', () => {
  const CLIENT = 'client-123.apps.googleusercontent.com';
  const now = () => 1_800_000_000_000;
  const good = { aud: CLIENT, iss: 'https://accounts.google.com', email: 'Buyer@Example.com', email_verified: 'true', exp: String(1_800_000_000 + 600), name: 'Buyer One' };
  const fetchOf = (claims: object, ok = true) => async () => ({ ok, json: async () => claims });

  it('returns the identity from a valid token (email lower-cased)', async () => {
    await expect(verifyGoogleIdToken('tok', CLIENT, fetchOf(good), now)).resolves.toEqual({ email: 'buyer@example.com', name: 'Buyer One' });
  });
  it.each([
    ['wrong audience (token for another app)', { ...good, aud: 'other-client' }],
    ['unverified email', { ...good, email_verified: 'false' }],
    ['expired', { ...good, exp: String(1_800_000_000 - 5) }],
    ['wrong issuer', { ...good, iss: 'https://evil.example' }],
    ['no email', { ...good, email: undefined }],
    ['no expiry', { ...good, exp: undefined }],
  ])('rejects %s', async (_n, claims) => {
    await expect(verifyGoogleIdToken('tok', CLIENT, fetchOf(claims), now)).rejects.toMatchObject({ statusCode: 401, code: 'GOOGLE_TOKEN_INVALID' });
  });
  it('rejects when Google says the token is bad, when the call fails, and with no token or client id', async () => {
    await expect(verifyGoogleIdToken('tok', CLIENT, fetchOf({}, false), now)).rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
    await expect(verifyGoogleIdToken('tok', CLIENT, async () => { throw new Error('network'); }, now)).rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
    await expect(verifyGoogleIdToken('', CLIENT, fetchOf(good), now)).rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
    await expect(verifyGoogleIdToken('tok', '', fetchOf(good), now)).rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
  });
});

describe('POST /auth/google', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const savedClientId = env.GOOGLE_CLIENT_ID;
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
    await User.create({ email: 'admin@realcrm.in', passwordHash: 'x', fullName: 'Admin', isPlatformAdmin: true });
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  afterEach(() => {
    env.GOOGLE_CLIENT_ID = savedClientId;
  });

  it('the old exploit no longer works: an email in the body is refused and gives no session', async () => {
    const res = await request(app).post('/api/v1/auth/google').send({ email: 'admin@realcrm.in', name: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.data?.accessToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  });
  it('with a token but Google sign-in not configured: 503, no session, nothing created', async () => {
    env.GOOGLE_CLIENT_ID = '';
    const before = await User.countDocuments();
    const res = await request(app).post('/api/v1/auth/google').send({ idToken: 'anything' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('GOOGLE_LOGIN_NOT_CONFIGURED');
    expect(res.body.data?.accessToken).toBeUndefined();
    expect(await User.countDocuments()).toBe(before);
  });
  it('configured but the token is not valid for us: 401, no session, no user created', async () => {
    env.GOOGLE_CLIENT_ID = 'client-123';
    const before = await User.countDocuments();
    await expect(
      authService.googleLogin({ idToken: 'forged' }, undefined, async () => {
        throw new (await import('../src/utils/AppError.js')).AppError(401, 'GOOGLE_TOKEN_INVALID', 'x');
      })
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(await User.countDocuments()).toBe(before);
  });
  it('a verified identity gets a session for THAT email only; the body cannot change who it is', async () => {
    env.GOOGLE_CLIENT_ID = 'client-123';
    const session = await authService.googleLogin({ idToken: 'ok', ...( { email: 'admin@realcrm.in' } as object) } as never, undefined, async () => ({ email: 'new.buyer@example.com', name: 'New Buyer' }));
    expect(session.user.email).toBe('new.buyer@example.com');
    expect(session.user.isPlatformAdmin).toBe(false);
  });
  it('a disabled account cannot sign in through Google', async () => {
    env.GOOGLE_CLIENT_ID = 'client-123';
    await User.create({ email: 'gone@example.com', passwordHash: 'x', fullName: 'Gone', status: 'disabled' });
    await expect(authService.googleLogin({ idToken: 'ok' }, undefined, async () => ({ email: 'gone@example.com' }))).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' });
  });
});

describe('login secret fallback', () => {
  it('is random in development, never the public default, and different each time', async () => {
    const { loginSecretFallback } = await import('../src/config/secretGuard.js');
    const a = loginSecretFallback('JWT_SECRET', 'development');
    const b = loginSecretFallback('JWT_SECRET', 'development');
    expect(a.random).toBe(true);
    expect(a.value).not.toBe(INSECURE_DEFAULTS.JWT_SECRET);
    expect(a.value).not.toBe(b.value);
    expect(a.value.length).toBeGreaterThanOrEqual(64);
  });

  it('stays the public default outside development, so production still refuses to start', async () => {
    const { loginSecretFallback } = await import('../src/config/secretGuard.js');
    const prod = loginSecretFallback('JWT_REFRESH_SECRET', 'production');
    expect(prod).toEqual({ value: INSECURE_DEFAULTS.JWT_REFRESH_SECRET, random: false });
    expect(() => assertSecretsSafe('production', { ...strong, JWT_REFRESH_SECRET: prod.value })).toThrow(/JWT_REFRESH_SECRET/);
    expect(loginSecretFallback('JWT_SECRET', 'test').random).toBe(false);
  });
});
