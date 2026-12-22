/**
 * Phase 1.2: Facebook permission validation for Reel publishing.
 * Facebook is simulated here (its token check is replaced); nothing goes to Meta.
 * A connection counts as ready for Reels only when pages_show_list, pages_read_engagement and pages_manage_posts are all
 * granted. pages_manage_metadata and business_management are neither required nor touched.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../src/config/env.js';
import { MetaConnection } from '../src/models/index.js';
import { ReelPublication } from '../src/models/ReelPublication.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { metaConnectionService } from '../src/modules/meta/metaConnectionService.js';
import { RealMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';
import { signOAuthState } from '../src/modules/meta/oauthState.js';
import { REEL_REQUIRED_PERMISSIONS, checkReelPermissions, missingPermissionsMessage } from '../src/modules/meta/permissionCheck.js';
import { reelPublishingService } from '../src/modules/meta/reels/reelPublishingService.js';
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';
import { decryptTokenWithFallback, encryptToken } from '../src/utils/crypto.js';

const PAGE_TOKEN = 'FAKE_TEST_PAGE_TOKEN_do_not_use';
/** what Facebook reported for the real connection on 22 Dec 2026 */
const FULL = ['pages_show_list', 'business_management', 'pages_read_engagement', 'pages_manage_metadata', 'pages_manage_posts', 'public_profile'];
const without = (...names: string[]) => FULL.filter((s) => !names.includes(s));

describe('Phase 1.2: Reel permission validation', () => {
  let mongod: MongoMemoryServer;
  const before = { adapter: env.META_ADAPTER, enc: env.ENCRYPTION_KEY, jwt: env.JWT_SECRET };
  const dir = path.resolve(process.cwd(), 'storage', 'zz-reel-perm-test');
  const KEY = 'zz-reel-perm-test/clip.mp4';

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'clip.mp4'), Buffer.alloc(4096, 7));
  });
  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    await Promise.all([MetaConnection.deleteMany({}), ReelPublication.deleteMany({})]);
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

  // ---------- helpers ----------
  const facebookSays = (info: { isValid: boolean; scopes?: string[] } | Error) =>
    vi.spyOn(RealMetaAdapter.prototype, 'inspectToken').mockImplementation(async () => {
      if (info instanceof Error) throw info;
      return info as never;
    });
  const login = (pages = [{ id: '111', name: 'Real Page', accessToken: PAGE_TOKEN }]) =>
    vi.spyOn(RealMetaAdapter.prototype, 'exchangeCodeForTokens').mockResolvedValue({ accessToken: 'USER', pages, adAccounts: [], instagramAccounts: [] } as never);
  const connect = async (org: string) => metaConnectionService.handleCallback(org, 'CODE', signOAuthState(org));
  const newOrg = () => new Types.ObjectId().toString();
  const rawRecord = (org: string) => MetaConnection.findOne({ organizationId: org }).select('+facebookPage.accessToken');
  /** a connection saved by the earlier version, before permissions were recorded */
  const legacy = async (org: string) =>
    MetaConnection.create({ organizationId: org, facebookPage: { pageId: '111', pageName: 'Real Page', accessToken: encryptToken(PAGE_TOKEN), connected: true } });

  // ---------- the rule itself ----------
  describe('the required permissions', () => {
    it('are exactly pages_show_list, pages_read_engagement and pages_manage_posts', () => {
      expect([...REEL_REQUIRED_PERMISSIONS].sort()).toEqual(['pages_manage_posts', 'pages_read_engagement', 'pages_show_list']);
    });

    it('nothing is missing when all three are granted, whatever else is granted', () => {
      expect(checkReelPermissions(FULL).missing).toEqual([]);
      expect(checkReelPermissions(['pages_show_list', 'pages_read_engagement', 'pages_manage_posts']).missing).toEqual([]);
    });

    it.each(['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'])('reports %s when it alone is missing', (name) => {
      expect(checkReelPermissions(without(name)).missing).toEqual([name]);
    });

    it('reports all three when none are granted, or when Facebook reports nothing', () => {
      expect(checkReelPermissions(['public_profile']).missing).toHaveLength(3);
      expect(checkReelPermissions([]).missing).toHaveLength(3);
      expect(checkReelPermissions(undefined).missing).toHaveLength(3);
    });

    it('does not require or react to pages_manage_metadata or business_management', () => {
      expect(checkReelPermissions(without('pages_manage_metadata', 'business_management')).missing).toEqual([]);
      expect(checkReelPermissions(['pages_manage_metadata', 'business_management']).missing).toHaveLength(3);
    });

    it('is not fooled by spaces or repeats', () => {
      expect(checkReelPermissions([' pages_show_list ', 'pages_show_list', 'pages_read_engagement', 'pages_manage_posts']).missing).toEqual([]);
    });

    it('explains in plain words which permission is missing and what it is for', () => {
      const message = missingPermissionsMessage(['pages_manage_posts']);
      expect(message).toContain('pages_manage_posts');
      expect(message).toContain('publish the Reel');
      expect(message).toContain('Reconnect Facebook');
      expect(message).not.toContain('pages_show_list');
      expect(missingPermissionsMessage(['pages_show_list', 'pages_read_engagement'])).toMatch(/pages_show_list.*pages_read_engagement/);
    });
  });

  // ---------- connecting ----------
  describe('when Facebook is connected', () => {
    it('with every permission, it is saved as ready for Reels and keeps the other granted permissions', async () => {
      const org = newOrg();
      login();
      facebookSays({ isValid: true, scopes: FULL });
      const outcome = await connect(org);
      expect(outcome).toEqual({ kind: 'connected', missingPermissions: [] });

      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reelPermissions).toMatchObject({ checked: true, ready: true, missing: [] });
      expect(status.reelPermissions.message).toBeUndefined();
      // nothing is removed: the extra permissions stay recorded as granted
      expect(status.reelPermissions.granted).toEqual(expect.arrayContaining(['pages_manage_metadata', 'business_management']));
    });

    it.each(['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'])(
      'without %s it is saved but NOT ready, and the message names it',
      async (name) => {
        const org = newOrg();
        login();
        facebookSays({ isValid: true, scopes: without(name) });
        const outcome = await connect(org);
        expect(outcome).toEqual({ kind: 'connected', missingPermissions: [name] });

        const status = await metaConnectionService.getConnectionStatus(org);
        expect(status.facebookPage.connected).toBe(true);
        expect(status.reelPermissions.ready).toBe(false);
        expect(status.reelPermissions.missing).toEqual([name]);
        expect(status.reelPermissions.message).toContain(name);
      }
    );

    it('with none of the three it lists all three', async () => {
      const org = newOrg();
      login();
      facebookSays({ isValid: true, scopes: ['public_profile'] });
      await connect(org);
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reelPermissions.missing).toHaveLength(3);
      expect(status.reelPermissions.ready).toBe(false);
    });

    it('a token Facebook says is invalid is refused and nothing is saved', async () => {
      const org = newOrg();
      login();
      facebookSays({ isValid: false, scopes: FULL });
      await expect(connect(org)).rejects.toMatchObject({ code: 'TOKEN_INVALID', statusCode: 422 });
      expect(await MetaConnection.countDocuments({})).toBe(0);
    });

    it('when Facebook cannot be asked, it is refused with a clear message and nothing is saved (never assumed fine)', async () => {
      const org = newOrg();
      login();
      facebookSays(new Error('network down'));
      await expect(connect(org)).rejects.toMatchObject({ code: 'TOKEN_CHECK_FAILED', statusCode: 502 });
      expect(await MetaConnection.countDocuments({})).toBe(0);
    });

    it('choosing one of several Pages records the permissions too', async () => {
      const org = newOrg();
      login([
        { id: '111', name: 'Page One', accessToken: PAGE_TOKEN },
        { id: '222', name: 'Page Two', accessToken: PAGE_TOKEN },
      ]);
      facebookSays({ isValid: true, scopes: without('pages_manage_posts') });
      const outcome = await connect(org);
      expect(outcome.kind).toBe('select_page');
      if (outcome.kind !== 'select_page') return;
      await metaConnectionService.selectPage(org, outcome.selectionId, '222');
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.facebookPage.pageId).toBe('222');
      expect(status.reelPermissions.missing).toEqual(['pages_manage_posts']);
    });

    it('connecting again with every permission clears an earlier incomplete result', async () => {
      const org = newOrg();
      login();
      facebookSays({ isValid: true, scopes: without('pages_manage_posts') });
      await connect(org);
      expect((await metaConnectionService.getConnectionStatus(org)).reelPermissions.ready).toBe(false);
      vi.restoreAllMocks();
      login();
      facebookSays({ isValid: true, scopes: FULL });
      await connect(org);
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reelPermissions).toMatchObject({ ready: true, missing: [] });
    });

    it('keeps the Page token encrypted: stored unreadable, never in the status, still decryptable by the server', async () => {
      const org = newOrg();
      login();
      facebookSays({ isValid: true, scopes: FULL });
      await connect(org);
      const saved = await rawRecord(org);
      expect(saved!.facebookPage.accessToken).not.toContain(PAGE_TOKEN);
      expect(decryptTokenWithFallback(saved!.facebookPage.accessToken!)).toBe(PAGE_TOKEN);
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(JSON.stringify(status)).not.toContain(PAGE_TOKEN);
      expect(JSON.stringify(status)).not.toContain(saved!.facebookPage.accessToken!);
    });
  });

  // ---------- checking again later: missing or revoked ----------
  describe('detecting permissions that went missing or were revoked', () => {
    const connected = async (scopes = FULL) => {
      const org = newOrg();
      login();
      facebookSays({ isValid: true, scopes });
      await connect(org);
      vi.restoreAllMocks();
      return org;
    };

    it('notices a permission that was removed after connecting', async () => {
      const org = await connected();
      facebookSays({ isValid: true, scopes: without('pages_manage_posts') });
      expect(await metaConnectionService.verifyPermissions(org)).toMatchObject({ missing: ['pages_manage_posts'] });
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reelPermissions.ready).toBe(false);
      expect(status.reelPermissions.message).toContain('pages_manage_posts');
    });

    it('notices when they are all back', async () => {
      const org = await connected(without('pages_read_engagement'));
      facebookSays({ isValid: true, scopes: FULL });
      expect(await metaConnectionService.verifyPermissions(org)).toMatchObject({ missing: [] });
      expect((await metaConnectionService.getConnectionStatus(org)).reelPermissions.ready).toBe(true);
    });

    it('a revoked token switches the connection to "reconnect Facebook" and never reports ready', async () => {
      const org = await connected();
      facebookSays({ isValid: false });
      await expect(metaConnectionService.verifyPermissions(org)).rejects.toMatchObject({ code: 'TOKEN_INVALID' });
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reconnectRequired).toBe(true);
      expect(status.reelPermissions.ready).toBe(false);
      expect(status.reelPermissions.missing).toHaveLength(3);
    });

    it('when Facebook cannot be asked, the last known answer is left as it was and the error says so', async () => {
      const org = await connected();
      facebookSays(new Error('timeout'));
      await expect(metaConnectionService.verifyPermissions(org)).rejects.toMatchObject({ code: 'TOKEN_CHECK_FAILED', statusCode: 502 });
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reelPermissions.ready).toBe(true);
      expect(status.reconnectRequired).toBe(false);
    });

    it('a saved token that cannot be read is a reconnect, not a guess', async () => {
      const org = await connected();
      await MetaConnection.updateOne({ organizationId: org }, { $set: { 'facebookPage.accessToken': 'not-a-real-ciphertext' } });
      await expect(metaConnectionService.verifyPermissions(org)).rejects.toMatchObject({ code: 'META_RECONNECT_REQUIRED' });
      expect((await metaConnectionService.getConnectionStatus(org)).reconnectRequired).toBe(true);
    });

    it('refuses to check a client with no connected Page', async () => {
      await expect(metaConnectionService.verifyPermissions(newOrg())).rejects.toMatchObject({ code: 'META_PAGE_NOT_CONNECTED' });
    });
  });

  // ---------- connections saved before this check existed ----------
  describe('a connection saved before permissions were recorded', () => {
    it('is checked with Facebook once, and the real answer is shown', async () => {
      const org = newOrg();
      await legacy(org);
      const spy = facebookSays({ isValid: true, scopes: FULL });
      const first = await metaConnectionService.getConnectionStatus(org);
      expect(first.reelPermissions).toMatchObject({ checked: true, ready: true });
      await metaConnectionService.getConnectionStatus(org);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('shows what is missing when the check finds something missing', async () => {
      const org = newOrg();
      await legacy(org);
      facebookSays({ isValid: true, scopes: without('pages_manage_posts') });
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reelPermissions).toMatchObject({ checked: true, ready: false, missing: ['pages_manage_posts'] });
    });

    it('is NOT reported as ready while Facebook cannot be reached, and says why', async () => {
      const org = newOrg();
      await legacy(org);
      facebookSays(new Error('offline'));
      const status = await metaConnectionService.getConnectionStatus(org);
      expect(status.reelPermissions.checked).toBe(false);
      expect(status.reelPermissions.ready).toBe(false);
      expect(status.reelPermissions.message).toContain('Facebook could not confirm');
      expect(status.facebookPage.connected).toBe(true);
    });
  });

  // ---------- the Reel publishing gate ----------
  describe('Reel publishing refuses an incomplete connection', () => {
    beforeEach(() => {
      env.META_ADAPTER = 'mock';
      process.env.META_REEL_PUBLISH_ENABLED = 'true';
      delete process.env.META_REEL_ALLOWED_PAGE_IDS;
      mockReelClient.reset();
    });
    const incomplete = (org: string, missing: string[]) =>
      MetaConnection.create({
        organizationId: org,
        facebookPage: { pageId: 'PAGE_TEST_1', pageName: 'Test Page', accessToken: encryptToken(PAGE_TOKEN), connected: true },
        permissionCheck: { granted: without(...missing), missing, checkedAt: new Date() },
      });
    const publish = async (org: string) => {
      const r = await reelPublishingService.publishReel(org, undefined, { sourceKey: KEY, caption: 'Test reel', confirmPublish: true });
      await r.done;
      return r.record;
    };

    it('does not start an upload, and names the missing permission', async () => {
      const org = newOrg();
      await incomplete(org, ['pages_manage_posts']);
      await expect(publish(org)).rejects.toMatchObject({ code: 'META_PERMISSIONS_MISSING', statusCode: 422, message: expect.stringContaining('pages_manage_posts') });
      expect(mockReelClient.calls.start).toBe(0);
      expect(await ReelPublication.countDocuments({})).toBe(0);
    });

    it('names every missing permission', async () => {
      const org = newOrg();
      await incomplete(org, ['pages_show_list', 'pages_read_engagement']);
      await expect(publish(org)).rejects.toMatchObject({ message: expect.stringMatching(/pages_show_list.*pages_read_engagement/) });
    });

    it('also refuses a retry of an earlier failed Reel', async () => {
      const org = newOrg();
      await incomplete(org, ['pages_manage_posts']);
      const failed = await ReelPublication.create({
        organizationId: org,
        pageId: 'PAGE_TEST_1',
        sourceKey: KEY,
        sizeBytes: 4096,
        sha256: 'a'.repeat(64),
        mode: 'mock',
        state: 'FAILED',
        approvedAt: new Date(),
      });
      await expect(reelPublishingService.retry(org, String(failed._id))).rejects.toMatchObject({ code: 'META_PERMISSIONS_MISSING' });
      expect(mockReelClient.calls.start).toBe(0);
    });

    it('publishes normally when every required permission is recorded', async () => {
      const org = newOrg();
      await incomplete(org, []);
      const record = await publish(org);
      // the upload went to Facebook (simulated); Facebook still has to finish processing it
      expect(record.state).toBe('PROCESSING');
      expect(mockReelClient.calls).toMatchObject({ start: 1, upload: 1, finish: 1 });
    });

    it('a connection from before permissions were recorded is checked first, then allowed or refused on the real answer', async () => {
      env.META_ADAPTER = 'mock';
      const org = newOrg();
      await MetaConnection.create({ organizationId: org, facebookPage: { pageId: 'PAGE_TEST_1', pageName: 'Test Page', accessToken: encryptToken(PAGE_TOKEN), connected: true } });
      // the simulated Facebook grants every permission: allowed, and the answer is now saved
      expect((await publish(org)).state).toBe('PROCESSING');
      expect(mockReelClient.calls.start).toBe(1);
      expect((await MetaConnection.findOne({ organizationId: org }))!.permissionCheck!.missing).toEqual([]);
    });
  });
});
