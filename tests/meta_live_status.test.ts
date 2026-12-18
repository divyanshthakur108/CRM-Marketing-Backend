import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../src/config/env.js';
import { MetaConnection } from '../src/models/index.js';
import { metaConnectionService } from '../src/modules/meta/metaConnectionService.js';
import { RealMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { signOAuthState } from '../src/modules/meta/oauthState.js';

describe('Real Meta mode never shows made-up accounts', () => {
  let mongod: MongoMemoryServer;
  const before = { adapter: env.META_ADAPTER, enc: env.ENCRYPTION_KEY, jwt: env.JWT_SECRET };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await MetaConnection.deleteMany({});
    env.META_ADAPTER = 'meta';
    env.ENCRYPTION_KEY = 'test-only-encryption-key-0123456789abcdef';
    env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef0123';
  });
  afterEach(() => {
    env.META_ADAPTER = before.adapter;
    env.ENCRYPTION_KEY = before.enc;
    env.JWT_SECRET = before.jwt;
    vi.restoreAllMocks();
  });

  it('a connection with only a Page saves no Instagram or ad account', async () => {
    const org = new Types.ObjectId().toString();
    vi.spyOn(RealMetaAdapter.prototype, 'exchangeCodeForTokens').mockResolvedValue({
      accessToken: 'USER', pages: [{ id: '111', name: 'Real Page', accessToken: 'PAGE' }], adAccounts: [], instagramAccounts: [],
    } as never);
    vi.spyOn(RealMetaAdapter.prototype, 'inspectToken').mockResolvedValue({ isValid: true } as never);

    await metaConnectionService.handleCallback(org, 'CODE', signOAuthState(org));

    const saved = await MetaConnection.findOne({ organizationId: org });
    expect(saved!.instagramAccount.connected).toBe(false);
    expect(saved!.instagramAccount.accountId).toBe('');
    expect(saved!.adAccount.connected).toBe(false);
    expect(saved!.adAccount.accountId).toBe('');
    expect(saved!.facebookPage.connected).toBe(true);
  });

  it('placeholder accounts saved earlier are reported as not connected, a real Page stays connected', async () => {
    const org = new Types.ObjectId();
    await MetaConnection.create({
      organizationId: org,
      facebookPage: { pageId: '111', pageName: 'Real Page', connected: true },
      instagramAccount: { accountId: 'mock_ig_default', handle: '@realcrm_official', connected: true },
      adAccount: { accountId: 'act_mock_default', name: 'RealCRM Ad Manager', currency: 'INR', connected: true },
    });

    const s = await metaConnectionService.getConnectionStatus(org.toString());

    expect(s.instagramAccount).toEqual({ connected: false, accountId: '', handle: '' });
    expect(s.adAccount).toMatchObject({ connected: false, accountId: '', name: '' });
    expect(s.facebookPage.connected).toBe(true);
    expect(s.disclaimer).not.toMatch(/mock/i);
  });
});
