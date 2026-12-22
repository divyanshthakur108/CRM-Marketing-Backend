/**
 * S3: client and platform spending limits. Simulated Meta only: no real ad is created, no money moves.
 * Uses the REAL default numbers (client ₹500 a day / ₹10,000 a month, platform ₹2,000 / ₹30,000).
 * Covers who may change limits, that approve, resume, activate and the automatic start all obey them, that campaigns
 * decided at the same moment cannot share the same room, that unreadable limits stop everything, and the audit trail.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { Express } from 'express';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Project, Creative, Campaign, Budget, MetaConnection, MetaAdsConnection, AuditLog, AdsKillSwitch, AdSpendLimit, AdSpendLock } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { adCampaignService } from '../src/modules/publishing/adCampaignService.js';
import { adStopService } from '../src/modules/publishing/adStopService.js';
import { adSpendLimitService, withSpendLock } from '../src/modules/publishing/adSpendLimits.js';
import { Actor } from '../src/modules/publishing/adAuthority.js';
import { runAdTick } from '../src/modules/publishing/adScheduler.js';

const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
/** first day of next month, so monthly tests never straddle a month change while they run */
const nextMonth = () => {
  const d = new Date(Date.now() + 5.5 * 3600000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
};
const nm = (dayOfMonth: number) => new Date(nextMonth().getTime() + (dayOfMonth - 1) * 86400000).toISOString().slice(0, 10);

const ENV_NAMES = [
  'META_ADS_DEFAULT_CLIENT_DAILY_LIMIT',
  'META_ADS_DEFAULT_CLIENT_MONTHLY_LIMIT',
  'META_ADS_DEFAULT_PLATFORM_DAILY_LIMIT',
  'META_ADS_DEFAULT_PLATFORM_MONTHLY_LIMIT',
];

describe('S3: client and platform spending limits', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  const world: Record<string, { projectId: string; creativeId: string }> = {};
  const tokens: Record<string, string> = {};
  const actors: Record<string, Actor> = {};
  const ids: Record<string, string> = {};
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    // the real defaults apply: anything set in the shell or .env is put aside for this file
    for (const name of ENV_NAMES) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    orgA = (await Organization.create({ name: 'Client A', slug: 'client-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'client-b' }))._id as Types.ObjectId;
    const home = (await Organization.create({ name: 'Platform Administration', slug: 'platform-administration' }))._id as Types.ObjectId;
    const people: Array<[string, Types.ObjectId, string, boolean?]> = [
      ['owner', orgA, 'org_owner'],
      ['manager', orgA, 'marketing_manager'],
      ['viewer', orgA, 'viewer'],
      ['approver', orgA, 'client_approver'],
      ['sales', orgA, 'sales_agent'],
      ['demoted', orgA, 'org_owner'],
      ['ownerB', orgB, 'org_owner'],
      ['managerB', orgB, 'marketing_manager'],
      ['platform', home, 'platform_admin', true],
    ];
    for (const [name, organizationId, role, platform] of people) {
      const user = await User.create({ email: `${name}@example.test`, passwordHash, fullName: `Person ${name}`, isPlatformAdmin: Boolean(platform) });
      await Membership.create({ organizationId, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      const login = await request(app).post('/api/v1/auth/login').send({ email: `${name}@example.test`, password: 'Password123!' });
      tokens[name] = login.body.data.accessToken;
      ids[name] = String(user._id);
      actors[name] = { userId: ids[name], email: `${name}@example.test` };
    }
  });

  afterAll(async () => {
    for (const name of ENV_NAMES) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    mockMetaAdapter.resetCallCounts();
    await Promise.all([
      Campaign.deleteMany({}),
      Creative.deleteMany({}),
      Project.deleteMany({}),
      MetaConnection.deleteMany({}),
      MetaAdsConnection.deleteMany({}),
      AuditLog.deleteMany({}),
      Budget.deleteMany({}),
      AdsKillSwitch.deleteMany({}),
      AdSpendLimit.deleteMany({}),
      AdSpendLock.deleteMany({}),
    ]);
    await Membership.updateOne({ userId: ids.demoted }, { $set: { role: 'org_owner', status: 'ACTIVE' } });
    for (const [key, organizationId] of [['A', orgA], ['B', orgB]] as Array<[string, Types.ObjectId]>) {
      const projectId = String(
        (
          await Project.create({
            organizationId,
            name: `Project ${key}`,
            slug: `p-${key}-${new Types.ObjectId()}`,
            category: 'RESIDENTIAL',
            subtype: 'Apartments',
            status: 'ACTIVE',
            location: { address: 'Lake Road', city: 'Chandigarh', state: 'Chandigarh', pincode: '160001' },
            priceRange: { min: 1, max: 2, display: '-' },
          })
        )._id
      );
      const creativeId = String(
        (
          await Creative.create({
            organizationId,
            projectId,
            planItemId: new Types.ObjectId(),
            version: 1,
            format: '4:5',
            headline: 'Homes by the lake',
            caption: 'Visit the show flat this weekend.',
            renderedAssetUrl: 'https://cdn.example.test/ad.jpg',
            language: 'English',
            status: 'GENERATED',
            approvalStatus: 'APPROVED',
            factCheckPassed: true,
          })
        )._id
      );
      world[key] = { projectId, creativeId };
      for (const offset of [0, 1, 2]) {
        const d = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + offset, 1));
        await Budget.create({
          organizationId,
          month: d.getUTCMonth() + 1,
          year: d.getUTCFullYear(),
          overallCap: 10000000,
          projectAllocations: [{ projectId, projectName: key, amount: 10000000, metaAds: 10000000 }],
        });
      }
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockMetaAdapter.setSimulatedFailure(null);
  });

  // ---------- helpers ----------
  const as = (name: string, org?: Types.ObjectId) => ({ Authorization: `Bearer ${tokens[name]}`, ...(org ? { 'X-Organization-Id': String(org) } : {}) });
  const orgOf = (key: 'A' | 'B') => String(key === 'A' ? orgA : orgB);
  const metaCalls = () => Object.values(mockMetaAdapter.calls).reduce((a, b) => a + b, 0);
  const owners = { A: 'owner', B: 'ownerB' } as const;
  const managers = { A: 'manager', B: 'managerB' } as const;

  interface Opts {
    budget?: number;
    from?: string;
    to?: string;
    key?: 'A' | 'B';
  }
  /** a campaign waiting for approval (created and submitted through the real service) */
  const pending = async ({ budget = 100, from = day(1), to = day(3), key = 'A' }: Opts = {}) => {
    const c = await adCampaignService.prepare(
      orgOf(key),
      {
        projectId: world[key].projectId,
        creativeId: world[key].creativeId,
        name: `Campaign ${new Types.ObjectId()}`,
        objective: 'SITE_VISIT',
        dailyBudget: budget,
        startDate: from,
        endDate: to,
        destinationUrl: `https://example.test/${new Types.ObjectId()}`,
        locations: { countries: ['IN'] },
      },
      actors[managers[key]]
    );
    const submitted = await adCampaignService.submit(orgOf(key), String(c._id), actors[managers[key]]);
    return { id: String(c._id), revision: submitted.revision, key };
  };
  const approveIt = (p: { id: string; revision: number; key: 'A' | 'B' }, autoActivate = false) =>
    adCampaignService.approve(orgOf(p.key), p.id, p.revision, actors[owners[p.key]], autoActivate);
  const approved = async (opts: Opts = {}) => {
    const p = await pending(opts);
    await approveIt(p);
    return p;
  };
  const live = async (opts: Opts = {}) => {
    const p = await approved(opts);
    await adCampaignService.activate(orgOf(p.key), p.id, actors[owners[p.key]]);
    return p;
  };
  const rejection = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (err) {
      return err as { statusCode?: number; status?: number; code?: string; message: string };
    }
    throw new Error('expected a refusal, but it went through');
  };
  const statusOf = async (id: string) => (await Campaign.findById(id))!.status;
  const approvalOf = async (id: string) => (await Campaign.findById(id))!.approvalStatus;
  const setClient = (who: string, body: object, org: Types.ObjectId = orgA) => request(app).put('/api/v1/campaigns/spend-limits').set(as(who, org)).send(body);
  const getClient = (who: string, org: Types.ObjectId = orgA) => request(app).get('/api/v1/campaigns/spend-limits').set(as(who, org));
  const adminSetPlatform = (who: string, body: object) => request(app).put('/api/v1/admin/ads/spend-limits').set(as(who)).send(body);
  const adminSetClient = (who: string, org: Types.ObjectId, body: object) =>
    request(app).put(`/api/v1/admin/ads/spend-limits/clients/${org}`).set(as(who)).send(body);
  /** the Platform Admin raises a client's limits so a scenario with several campaigns fits */
  const raiseClient = async (daily: number, monthly: number, org: Types.ObjectId = orgA) => {
    const res = await adminSetClient('platform', org, { dailyLimit: daily, monthlyLimit: monthly });
    expect(res.status).toBe(200);
  };

  // ---------- defaults and reading ----------
  describe('defaults and reading', () => {
    it('starts with the decided limits: client 500 a day and 10,000 a month, platform 2,000 and 30,000, in rupees', async () => {
      const client = await getClient('owner');
      expect(client.status).toBe(200);
      expect(client.body.data).toMatchObject({ currency: 'INR', dailyLimit: 500, monthlyLimit: 10000, isDefault: true });
      const platform = await request(app).get('/api/v1/admin/ads/spend-limits').set(as('platform'));
      expect(platform.status).toBe(200);
      expect(platform.body.data).toMatchObject({ currency: 'INR', dailyLimit: 2000, monthlyLimit: 30000, isDefault: true });
    });

    it('the defaults are configurable through the environment', async () => {
      process.env.META_ADS_DEFAULT_CLIENT_DAILY_LIMIT = '750';
      process.env.META_ADS_DEFAULT_CLIENT_MONTHLY_LIMIT = '12000';
      try {
        const res = await getClient('owner');
        expect(res.body.data).toMatchObject({ dailyLimit: 750, monthlyLimit: 12000, isDefault: true });
        // nonsense in the environment falls back to the built-in number instead of switching the limit off
        process.env.META_ADS_DEFAULT_CLIENT_DAILY_LIMIT = 'lots';
        expect((await getClient('owner')).body.data.dailyLimit).toBe(500);
      } finally {
        delete process.env.META_ADS_DEFAULT_CLIENT_DAILY_LIMIT;
        delete process.env.META_ADS_DEFAULT_CLIENT_MONTHLY_LIMIT;
      }
    });

    it('anyone who can see campaigns can read the limits and how much is committed', async () => {
      await approved({ budget: 300, from: day(0), to: day(2) });
      for (const who of ['owner', 'manager', 'viewer']) {
        const res = await getClient(who);
        expect(res.status).toBe(200);
        expect(res.body.data.committed.today).toBe(300);
        expect(res.body.data.remaining.today).toBe(200);
      }
      expect((await request(app).get('/api/v1/campaigns/spend-limits')).status).toBe(401);
    });

    it('the platform limits and totals are for the Platform Admin only', async () => {
      for (const who of ['owner', 'manager', 'viewer']) {
        expect((await request(app).get('/api/v1/admin/ads/spend-limits').set(as(who))).status).toBe(403);
      }
    });
  });

  // ---------- who may change ----------
  describe('who may change limits', () => {
    it('marketing managers cannot change a limit, lower or higher, and nothing changes', async () => {
      expect((await setClient('manager', { dailyLimit: 100 })).status).toBe(403);
      expect((await setClient('manager', { dailyLimit: 5000 })).status).toBe(403);
      expect(await AdSpendLimit.countDocuments({})).toBe(0);
      const err = await rejection(adSpendLimitService.setOrganization(orgOf('A'), actors.manager, { dailyLimit: 100 }));
      expect(err.code).toBe('INSUFFICIENT_PERMISSIONS');
      expect(await AdSpendLimit.countDocuments({})).toBe(0);
    });

    it('viewers, approvers, sales agents and signed-out callers cannot change a limit', async () => {
      for (const who of ['viewer', 'approver', 'sales']) expect((await setClient(who, { dailyLimit: 100 })).status).toBe(403);
      expect((await request(app).put('/api/v1/campaigns/spend-limits').send({ dailyLimit: 100 })).status).toBe(401);
      expect(await AdSpendLimit.countDocuments({})).toBe(0);
    });

    it('an owner can lower their own limits', async () => {
      const res = await setClient('owner', { dailyLimit: 300, monthlyLimit: 6000, reason: 'Quiet season' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ dailyLimit: 300, monthlyLimit: 6000, isDefault: false, changed: true });
      expect((await getClient('manager')).body.data).toMatchObject({ dailyLimit: 300, monthlyLimit: 6000 });
    });

    it('an owner cannot raise a limit: not the daily, not the monthly, not back after lowering', async () => {
      const up = await setClient('owner', { dailyLimit: 600 });
      expect(up.status).toBe(403);
      expect(up.body.error.code).toBe('LIMIT_INCREASE_NOT_ALLOWED');
      expect((await setClient('owner', { monthlyLimit: 10001 })).status).toBe(403);
      expect((await setClient('owner', { dailyLimit: 300 })).status).toBe(200);
      expect((await setClient('owner', { dailyLimit: 400 })).status).toBe(403);
      expect((await getClient('owner')).body.data.dailyLimit).toBe(300);
    });

    it('an owner cannot raise a limit by mixing a raise with a reduction', async () => {
      const res = await setClient('owner', { dailyLimit: 100, monthlyLimit: 20000 });
      expect(res.status).toBe(403);
      expect((await getClient('owner')).body.data).toMatchObject({ dailyLimit: 500, monthlyLimit: 10000, isDefault: true });
    });

    it("another client's owner cannot change this client's limits", async () => {
      expect((await setClient('ownerB', { dailyLimit: 100 }, orgA)).status).toBe(403);
      expect(await AdSpendLimit.countDocuments({})).toBe(0);
    });

    it('a demoted owner can no longer change limits', async () => {
      await Membership.updateOne({ userId: ids.demoted }, { $set: { role: 'viewer' } });
      expect((await setClient('demoted', { dailyLimit: 100 })).status).toBe(403);
    });

    it('the Platform Admin can raise and lower any client, by the admin route or by naming the client', async () => {
      const up = await adminSetClient('platform', orgA, { dailyLimit: 800, monthlyLimit: 15000 });
      expect(up.status).toBe(200);
      expect(up.body.data).toMatchObject({ dailyLimit: 800, monthlyLimit: 15000, changed: true });
      const viaCampaigns = await setClient('platform', { dailyLimit: 900 }, orgA);
      expect(viaCampaigns.status).toBe(200);
      expect((await getClient('owner')).body.data.dailyLimit).toBe(900);
      // one client's change never touches another
      expect((await getClient('ownerB', orgB)).body.data).toMatchObject({ dailyLimit: 500, isDefault: true });
    });

    it('the admin route refuses a client that does not exist', async () => {
      expect((await adminSetClient('platform', new Types.ObjectId() as unknown as Types.ObjectId, { dailyLimit: 100 })).status).toBe(404);
      expect((await request(app).put('/api/v1/admin/ads/spend-limits/clients/not-an-id').set(as('platform')).send({ dailyLimit: 1 })).status).toBe(404);
    });

    it('only the Platform Admin can change the platform limits (owners and managers cannot)', async () => {
      for (const who of ['owner', 'manager', 'ownerB']) expect((await adminSetPlatform(who, { dailyLimit: 100 })).status).toBe(403);
      const ok = await adminSetPlatform('platform', { dailyLimit: 3000, monthlyLimit: 40000 });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ dailyLimit: 3000, monthlyLimit: 40000, changed: true });
      expect((await adminSetPlatform('platform', { dailyLimit: 1000 })).status).toBe(200);
    });

    it('a client limit cannot be raised above the platform limit, but can always be lowered', async () => {
      const res = await adminSetClient('platform', orgA, { dailyLimit: 2500, monthlyLimit: 2600 });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('LIMIT_ABOVE_PLATFORM');
      await adminSetPlatform('platform', { dailyLimit: 300, monthlyLimit: 5000 });
      // the platform is now lower than the client's default: the client can still go lower, not higher
      expect((await setClient('owner', { dailyLimit: 200 })).status).toBe(200);
      expect((await adminSetClient('platform', orgA, { dailyLimit: 400 })).status).toBe(422);
    });
  });

  // ---------- automation ----------
  describe('automation and AI can never change or get around limits', () => {
    it('an automatic process cannot change a client limit or the platform limits, even in the Platform Admin name', async () => {
      const bot: Actor = { userId: ids.platform, automation: true };
      expect((await rejection(adSpendLimitService.setOrganization(orgOf('A'), bot, { dailyLimit: 5000 }))).code).toBe('HUMAN_ACTOR_REQUIRED');
      expect((await rejection(adSpendLimitService.setPlatform(bot, { dailyLimit: 999999 }))).code).toBe('HUMAN_ACTOR_REQUIRED');
      expect((await rejection(adSpendLimitService.setOrganization(orgOf('A'), { userId: 'system' }, { dailyLimit: 1 }))).code).toBe('HUMAN_ACTOR_REQUIRED');
      expect(await AdSpendLimit.countDocuments({})).toBe(0);
    });

    it('an automatic process cannot approve or start a campaign, so it cannot spend at all', async () => {
      const p = await pending({ budget: 100 });
      const bot: Actor = { userId: ids.owner, automation: true };
      expect((await rejection(adCampaignService.approve(orgOf('A'), p.id, p.revision, bot))).code).toBe('HUMAN_ACTOR_REQUIRED');
      await approveIt(p);
      expect((await rejection(adCampaignService.activate(orgOf('A'), p.id, bot))).code).toBe('HUMAN_ACTOR_REQUIRED');
    });

    it('limits can only be written by the spending limit service (nothing else in the code touches them)', () => {
      const root = path.resolve(process.cwd(), 'src');
      const hits: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.ts$/.test(entry.name) && /AdSpendLimit\.(updateOne|updateMany|create|insertMany|findOneAndUpdate|findByIdAndUpdate|replaceOne|deleteOne|deleteMany|bulkWrite|findOneAndReplace)/.test(fs.readFileSync(full, 'utf8'))) {
            hits.push(path.relative(root, full).replace(/\\/g, '/'));
          }
        }
      };
      walk(root);
      expect(hits).toEqual(['modules/publishing/adSpendLimits.ts']);
    });
  });

  // ---------- validation ----------
  describe('validation', () => {
    it.each([
      ['negative', { dailyLimit: -1 }],
      ['not a number', { dailyLimit: 'lots' }],
      ['empty text', { dailyLimit: '  ' }],
      ['a boolean', { dailyLimit: true }],
      ['infinite', { dailyLimit: 'Infinity' }],
      ['too many decimals', { dailyLimit: 100.123 }],
      ['absurdly large', { monthlyLimit: 1e9 }],
      ['nothing given', {}],
      ['only a reason', { reason: 'hello' }],
    ])('refuses %s', async (_name, body) => {
      const res = await adminSetClient('platform', orgA, body);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('INVALID_SPEND_LIMIT');
      expect(await AdSpendLimit.countDocuments({})).toBe(0);
    });

    it('refuses a daily limit above the monthly limit', async () => {
      const res = await setClient('owner', { dailyLimit: 400, monthlyLimit: 300 });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('INVALID_SPEND_LIMIT');
      // also when only one of the two is given
      expect((await setClient('owner', { monthlyLimit: 300 })).status).toBe(422);
    });

    it('refuses a currency other than rupees for now', async () => {
      const res = await adminSetClient('platform', orgA, { dailyLimit: 100, currency: 'USD' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('CURRENCY_NOT_SUPPORTED_YET');
      expect((await adminSetClient('platform', orgA, { dailyLimit: 100, currency: 'inr' })).status).toBe(200);
    });

    it('accepts decimals up to 2 places and text numbers, and zero (which stops all new ads)', async () => {
      expect((await adminSetClient('platform', orgA, { dailyLimit: '250.50', monthlyLimit: 4000.25 })).body.data).toMatchObject({ dailyLimit: 250.5, monthlyLimit: 4000.25 });
      expect((await setClient('owner', { dailyLimit: 0 })).body.data.dailyLimit).toBe(0);
      const p = await pending({ budget: 1 });
      expect((await rejection(approveIt(p))).code).toBe('SPEND_LIMIT_EXCEEDED');
    });

    it('keeps the reason to 300 characters and ignores an unchanged value without writing anything', async () => {
      await setClient('owner', { dailyLimit: 400, reason: 'x'.repeat(500) });
      const doc = await AdSpendLimit.findOne({ organizationId: orgA }).lean();
      expect(doc!.history[0].reason).toHaveLength(300);
      const again = await setClient('owner', { dailyLimit: 400 });
      expect(again.body.data.changed).toBe(false);
      expect((await AdSpendLimit.findOne({ organizationId: orgA }).lean())!.history).toHaveLength(1);
      expect(await AuditLog.countDocuments({ action: 'AD_SPEND_LIMIT_CHANGED' })).toBe(1);
    });
  });

  // ---------- enforcement ----------
  describe('approve', () => {
    it('allows a campaign exactly at the daily limit and refuses one rupee more, creating nothing on Meta', async () => {
      const exact = await pending({ budget: 500 });
      await approveIt(exact);
      expect(await approvalOf(exact.id)).toBe('APPROVED');

      mockMetaAdapter.resetCallCounts();
      const over = await pending({ budget: 501, from: day(10), to: day(12) });
      const err = await rejection(approveIt(over));
      expect(err.code).toBe('SPEND_LIMIT_EXCEEDED');
      expect(err.message).toContain('₹501');
      expect(err.message).toContain('₹500');
      expect(await approvalOf(over.id)).toBe('PENDING');
      expect(metaCalls()).toBe(0);
    });

    it('adds up campaigns that run on the same days, and only those days', async () => {
      await approved({ budget: 300, from: day(1), to: day(3) });
      const clash = await pending({ budget: 300, from: day(3), to: day(5) });
      const err = await rejection(approveIt(clash));
      expect(err.code).toBe('SPEND_LIMIT_EXCEEDED');
      expect(err.message).toContain(day(3));
      expect(await approvalOf(clash.id)).toBe('PENDING');
      // the day after the first one ends is free
      const free = await pending({ budget: 500, from: day(4), to: day(6) });
      await approveIt(free);
      expect(await approvalOf(free.id)).toBe('APPROVED');
    });

    it('enforces the monthly limit even when no single day is over', async () => {
      await approved({ budget: 400, from: nm(1), to: nm(25) }); // 25 days x 400 = exactly 10,000
      const extra = await pending({ budget: 100, from: nm(26), to: nm(26) });
      const err = await rejection(approveIt(extra));
      expect(err.code).toBe('SPEND_LIMIT_EXCEEDED');
      expect(err.message).toContain('₹10,100');
      expect(err.message).toContain('monthly');
      expect(await approvalOf(extra.id)).toBe('PENDING');
    });

    it('splits a campaign that crosses a month change across both months', async () => {
      // 5 days at the end of next month and 5 at the start of the one after: 400 a day is fine in each month
      const monthAfter = new Date(Date.UTC(nextMonth().getUTCFullYear(), nextMonth().getUTCMonth() + 1, 1));
      const lastDay = new Date(monthAfter.getTime() - 86400000).toISOString().slice(0, 10);
      const firstDay = monthAfter.toISOString().slice(0, 10);
      const both = await pending({ budget: 400, from: new Date(monthAfter.getTime() - 5 * 86400000).toISOString().slice(0, 10), to: new Date(monthAfter.getTime() + 4 * 86400000).toISOString().slice(0, 10) });
      await approveIt(both);
      // the earlier month now holds 2,000 of its 10,000; a 8,001 request on top is refused, 8,000 is not
      const tooMuch = await pending({ budget: 400, from: nm(1), to: nm(20) }); // 8,000 in the earlier month
      await approveIt(tooMuch);
      const oneMore = await pending({ budget: 100, from: lastDay, to: lastDay });
      expect((await rejection(approveIt(oneMore))).code).toBe('SPEND_LIMIT_EXCEEDED');
      // ... while the later month is untouched by that
      const later = await pending({ budget: 100, from: firstDay, to: firstDay });
      await approveIt(later);
      expect(await approvalOf(later.id)).toBe('APPROVED');
    });

    it('enforces the platform daily limit across clients and does not reveal other clients\' amounts', async () => {
      await adminSetPlatform('platform', { dailyLimit: 800, monthlyLimit: 30000 });
      await approved({ key: 'A', budget: 500 });
      const b = await pending({ key: 'B', budget: 500 });
      const err = await rejection(approveIt(b));
      expect(err.code).toBe('PLATFORM_SPEND_LIMIT_EXCEEDED');
      expect(err.message).not.toMatch(/₹/);
      expect(err.message).not.toContain('500');
      expect(await approvalOf(b.id)).toBe('PENDING');
      const entry = await AuditLog.findOne({ action: 'AD_SPEND_LIMIT_BLOCKED', organizationId: orgB }).lean();
      expect(entry!.details).toMatchObject({ scope: 'platform', period: 'daily', operation: 'approve', limit: 800 });
      expect(entry!.details).not.toHaveProperty('wouldCommit');
    });

    it('enforces the platform monthly limit across clients', async () => {
      await adminSetPlatform('platform', { dailyLimit: 2000, monthlyLimit: 12000 });
      await raiseClient(500, 10000, orgB);
      await approved({ key: 'A', budget: 400, from: nm(1), to: nm(25) });
      const b = await pending({ key: 'B', budget: 400, from: nm(1), to: nm(25) });
      expect((await rejection(approveIt(b))).code).toBe('PLATFORM_SPEND_LIMIT_EXCEEDED');
      const smaller = await pending({ key: 'B', budget: 80, from: nm(1), to: nm(25) }); // 2,000 more = exactly 12,000
      await approveIt(smaller);
      expect(await approvalOf(smaller.id)).toBe('APPROVED');
    });

    it("one client's campaigns never use up another client's own limit", async () => {
      await approved({ key: 'A', budget: 500 });
      const b = await pending({ key: 'B', budget: 500 });
      await approveIt(b);
      expect(await approvalOf(b.id)).toBe('APPROVED');
    });

    it('writes an audit entry for every refusal, with the numbers for the client', async () => {
      const p = await pending({ budget: 900, from: day(1), to: day(1) });
      await rejection(approveIt(p));
      const entry = await AuditLog.findOne({ action: 'AD_SPEND_LIMIT_BLOCKED', organizationId: orgA }).lean();
      expect(String(entry!.resourceId)).toBe(p.id);
      expect(entry!.details).toMatchObject({ scope: 'client', period: 'daily', operation: 'approve', limit: 500, wouldCommit: 900, when: day(1) });
    });

    it('still refuses with the old project budget check when that is the smaller room (nothing else changed)', async () => {
      await Budget.deleteMany({ organizationId: orgA });
      const p = await pending({ budget: 100 });
      expect((await rejection(approveIt(p))).code).toBe('BUDGET_REQUIRED');
    });
  });

  describe('resume, activate and the automatic start', () => {
    it('refuses to activate an approved campaign after the limit was lowered, and nothing starts on Meta', async () => {
      const p = await approved({ budget: 500 });
      expect((await setClient('owner', { dailyLimit: 300 })).status).toBe(200);
      mockMetaAdapter.resetCallCounts();
      const err = await rejection(adCampaignService.activate(orgOf('A'), p.id, actors.owner));
      expect(err.code).toBe('SPEND_LIMIT_EXCEEDED');
      expect(await statusOf(p.id)).not.toBe('ACTIVE');
      expect(mockMetaAdapter.calls.setObjectStatus ?? 0).toBe(0);
      expect((await Campaign.findById(p.id))!.spendHold).toBeFalsy();
    });

    it('refuses to resume (retry) an approved campaign over the limit', async () => {
      const p = await approved({ budget: 500 });
      await setClient('owner', { dailyLimit: 200 });
      expect((await rejection(adCampaignService.resume(orgOf('A'), p.id, actors.owner))).code).toBe('SPEND_LIMIT_EXCEEDED');
    });

    it('lets resume and activate through while inside the limits', async () => {
      const p = await approved({ budget: 400 });
      await adCampaignService.resume(orgOf('A'), p.id, actors.owner);
      await adCampaignService.activate(orgOf('A'), p.id, actors.owner);
      expect(await statusOf(p.id)).toBe('ACTIVE');
    });

    it('the automatic start obeys the limits: it does not start, and the owner is told why', async () => {
      const p = await pending({ budget: 500, from: day(1), to: day(4) });
      await approveIt(p, true);
      await Campaign.updateOne({ _id: p.id }, { $set: { startDate: day(0) } });
      await setClient('owner', { dailyLimit: 300 });
      await runAdTick();
      const after = await Campaign.findById(p.id);
      expect(after!.status).not.toBe('ACTIVE');
      expect(after!.activatedAt).toBeFalsy();
      expect(after!.lastErrorMessage).toContain('Automatic start did not happen');
      expect(after!.lastErrorMessage).toContain('limit');
    });

    it('the automatic start still works inside the limits', async () => {
      const p = await pending({ budget: 300, from: day(1), to: day(4) });
      await approveIt(p, true);
      await Campaign.updateOne({ _id: p.id }, { $set: { startDate: day(0) } });
      await runAdTick();
      expect(await statusOf(p.id)).toBe('ACTIVE');
    });

    it('lowering a limit never stops a campaign that is already running, but nothing new fits', async () => {
      const running = await live({ budget: 500 });
      expect((await setClient('owner', { dailyLimit: 100 })).status).toBe(200);
      expect(await statusOf(running.id)).toBe('ACTIVE');
      const next = await pending({ budget: 50, from: day(20), to: day(21) });
      await approveIt(next);
      const clash = await pending({ budget: 60, from: day(1), to: day(2) });
      expect((await rejection(approveIt(clash))).code).toBe('SPEND_LIMIT_EXCEEDED');
    });
  });

  describe('together with Stop All Ads', () => {
    it("a stopped campaign's future days are released, and restarting it needs room again", async () => {
      const first = await live({ budget: 500, from: day(1), to: day(5) });
      expect((await adStopService.stopOrganization(orgOf('A'), actors.manager, 'test')).partial).toBe(false);
      expect(await statusOf(first.id)).toBe('PAUSED');

      // releasing restarts nothing; the room the stopped campaign held is free, so another campaign can take it
      await adStopService.releaseOrganization(orgOf('A'), actors.owner);
      const second = await approved({ budget: 500, from: day(1), to: day(5) });

      const err = await rejection(adCampaignService.activate(orgOf('A'), first.id, actors.owner));
      expect(err.code).toBe('SPEND_LIMIT_EXCEEDED');
      expect(await statusOf(first.id)).toBe('PAUSED');
      expect(await approvalOf(second.id)).toBe('APPROVED');
    });

    it('a restarted campaign counts in full again, so nothing else can take its room', async () => {
      const first = await live({ budget: 500, from: day(1), to: day(5) });
      await adStopService.stopOrganization(orgOf('A'), actors.manager, 'test');
      await adStopService.releaseOrganization(orgOf('A'), actors.owner);
      await adCampaignService.activate(orgOf('A'), first.id, actors.owner);
      expect(await statusOf(first.id)).toBe('ACTIVE');
      const other = await pending({ budget: 100, from: day(2), to: day(3) });
      expect((await rejection(approveIt(other))).code).toBe('SPEND_LIMIT_EXCEEDED');
    });

    it('a pause by the owner releases the room again', async () => {
      const first = await live({ budget: 500, from: day(1), to: day(5) });
      await adCampaignService.pause(orgOf('A'), first.id, actors.owner);
      const other = await approved({ budget: 500, from: day(1), to: day(5) });
      expect(await approvalOf(other.id)).toBe('APPROVED');
    });
  });

  // ---------- concurrency ----------
  describe('campaigns decided at the same moment', () => {
    it('only as many of 6 simultaneous approvals succeed as fit in the daily limit', async () => {
      const all = await Promise.all(Array.from({ length: 6 }, () => pending({ budget: 200, from: day(1), to: day(2) })));
      const results = await Promise.allSettled(all.map((p) => approveIt(p)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2); // 2 x 200 = 400 fits, a third = 600 does not
      for (const r of results) {
        if (r.status === 'rejected') expect((r.reason as { code: string }).code).toBe('SPEND_LIMIT_EXCEEDED');
      }
      const count = await Campaign.countDocuments({ approvalStatus: 'APPROVED' });
      expect(count).toBe(2);
      const day1 = await getClient('owner');
      expect(day1.body.data.committed.thisMonth).toBeLessThanOrEqual(10000);
    });

    it('two clients approved at the same moment cannot both use the last of the platform limit', async () => {
      await adminSetPlatform('platform', { dailyLimit: 800, monthlyLimit: 30000 });
      const [a, b] = await Promise.all([pending({ key: 'A', budget: 500 }), pending({ key: 'B', budget: 500 })]);
      const results = await Promise.allSettled([approveIt(a), approveIt(b)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect((failed.reason as { code: string }).code).toBe('PLATFORM_SPEND_LIMIT_EXCEEDED');
    });

    it('two paused campaigns restarted at the same moment cannot both fit a lowered limit', async () => {
      await raiseClient(1000, 20000);
      const one = await live({ budget: 300, from: day(1), to: day(3) });
      const two = await live({ budget: 300, from: day(1), to: day(3) });
      await adStopService.stopOrganization(orgOf('A'), actors.manager, 'test');
      await adStopService.releaseOrganization(orgOf('A'), actors.owner);
      expect((await setClient('owner', { dailyLimit: 500 })).status).toBe(200);
      // Meta is slow to answer, so the two restarts really overlap: the first is not ACTIVE yet when the second checks
      const original = mockMetaAdapter.setObjectStatus.bind(mockMetaAdapter);
      vi.spyOn(mockMetaAdapter, 'setObjectStatus').mockImplementation(async (...args: Parameters<typeof original>) => {
        await new Promise((r) => setTimeout(r, 400));
        return original(...args);
      });
      const results = await Promise.allSettled([
        adCampaignService.activate(orgOf('A'), one.id, actors.owner),
        adCampaignService.activate(orgOf('A'), two.id, actors.owner),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const active = await Campaign.countDocuments({ status: 'ACTIVE' });
      expect(active).toBe(1);
    });

    it('decisions take turns: the second does not start until the first has finished', async () => {
      const order: string[] = [];
      const slow = withSpendLock(async () => {
        order.push('first starts');
        await new Promise((r) => setTimeout(r, 150));
        order.push('first ends');
      });
      await new Promise((r) => setTimeout(r, 20));
      const quick = withSpendLock(async () => {
        order.push('second starts');
      });
      await Promise.all([slow, quick]);
      expect(order).toEqual(['first starts', 'first ends', 'second starts']);
    });

    it('a lock left by a crashed server runs out by itself, and a lock is released after a failure', async () => {
      await AdSpendLock.create({ key: 'SPEND', holder: 'crashed', expiresAt: new Date(Date.now() - 1000) });
      expect(await withSpendLock(async () => 'ran')).toBe('ran');
      await expect(withSpendLock(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
      expect(await withSpendLock(async () => 'again')).toBe('again');
    });

    it('a live lock makes the next decision wait for it instead of skipping the check', async () => {
      await AdSpendLock.create({ key: 'SPEND', holder: 'busy', expiresAt: new Date(Date.now() + 700) });
      const started = Date.now();
      let ran = false;
      await withSpendLock(async () => {
        ran = true;
      });
      expect(ran).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    });
  });

  // ---------- failing closed ----------
  describe('when the limits cannot be read or understood', () => {
    it('nothing is approved, and nothing is created on Meta', async () => {
      const p = await pending({ budget: 100 });
      mockMetaAdapter.resetCallCounts();
      vi.spyOn(AdSpendLimit, 'find').mockImplementation((() => {
        throw new Error('database unavailable');
      }) as never);
      const err = await rejection(approveIt(p));
      expect(err.code).toBe('SPEND_LIMITS_UNKNOWN');
      expect(await approvalOf(p.id)).toBe('PENDING');
      expect(metaCalls()).toBe(0);
    });

    it('a damaged limit record (negative or not a number) stops everything for that client', async () => {
      const p = await pending({ budget: 100 });
      await AdSpendLimit.collection.insertOne({ key: `ORG:${orgA}`, scope: 'ORGANIZATION', organizationId: orgA, currency: 'INR', dailyLimit: -5, monthlyLimit: 100, history: [] });
      expect((await rejection(approveIt(p))).code).toBe('SPEND_LIMITS_UNKNOWN');
      await AdSpendLimit.collection.updateOne({ key: `ORG:${orgA}` }, { $set: { dailyLimit: 'free', monthlyLimit: 100 } });
      expect((await rejection(approveIt(p))).code).toBe('SPEND_LIMITS_UNKNOWN');
      await AdSpendLimit.collection.updateOne({ key: `ORG:${orgA}` }, { $set: { dailyLimit: 100, monthlyLimit: 100, currency: 'USD' } });
      expect((await rejection(approveIt(p))).code).toBe('SPEND_LIMITS_UNKNOWN');
      expect(await approvalOf(p.id)).toBe('PENDING');
    });

    it('a damaged platform record stops every client', async () => {
      await AdSpendLimit.collection.insertOne({ key: 'PLATFORM', scope: 'PLATFORM', currency: 'INR', dailyLimit: Number.NaN, monthlyLimit: 5, history: [] });
      const a = await pending({ key: 'A', budget: 100 });
      const b = await pending({ key: 'B', budget: 100 });
      expect((await rejection(approveIt(a))).code).toBe('SPEND_LIMITS_UNKNOWN');
      expect((await rejection(approveIt(b))).code).toBe('SPEND_LIMITS_UNKNOWN');
    });

    it('an ad account in another currency is refused instead of read as rupees', async () => {
      await MetaAdsConnection.create({ organizationId: orgA, accessToken: 'x', accountId: 'act_usd_1', accountName: 'US account', currency: 'USD' });
      const p = await pending({ budget: 100 });
      const err = await rejection(approveIt(p));
      expect(err.code).toBe('SPEND_CURRENCY_UNSUPPORTED');
      expect(await approvalOf(p.id)).toBe('PENDING');
      await MetaAdsConnection.updateOne({ organizationId: orgA }, { $set: { currency: 'INR' } });
      await approveIt(p);
      expect(await approvalOf(p.id)).toBe('APPROVED');
    });

    it('pausing and Stop All Ads keep working when the limits cannot be read', async () => {
      const running = await live({ budget: 300 });
      vi.spyOn(AdSpendLimit, 'find').mockImplementation((() => {
        throw new Error('database unavailable');
      }) as never);
      const stop = await request(app).post('/api/v1/campaigns/stop-all').set(as('manager', orgA)).send({});
      expect(stop.status).toBe(200);
      expect(await statusOf(running.id)).toBe('PAUSED');
      await adCampaignService.pause(orgOf('A'), running.id, actors.owner);
    });

    it('drafts, edits and submitting do not need the limits (only spending does)', async () => {
      vi.spyOn(AdSpendLimit, 'find').mockImplementation((() => {
        throw new Error('database unavailable');
      }) as never);
      const p = await pending({ budget: 100 });
      expect(await approvalOf(p.id)).toBe('PENDING');
    });
  });

  // ---------- audit ----------
  describe('audit trail', () => {
    it('records who changed a client limit, from what to what, and why', async () => {
      await setClient('owner', { dailyLimit: 350, reason: 'Slow month' });
      const entry = await AuditLog.findOne({ action: 'AD_SPEND_LIMIT_CHANGED', organizationId: orgA }).lean();
      expect(String(entry!.userId)).toBe(ids.owner);
      expect(entry!.details).toMatchObject({ scope: 'client', previous: { daily: 500, monthly: 10000 }, next: { daily: 350, monthly: 10000 }, reason: 'Slow month' });
      const doc = await AdSpendLimit.findOne({ organizationId: orgA }).lean();
      expect(doc!.history).toHaveLength(1);
      expect(String(doc!.history[0].byUserId)).toBe(ids.owner);
    });

    it('records a refused increase, and the Platform Admin changing it later', async () => {
      await setClient('owner', { dailyLimit: 900 });
      const refused = await AuditLog.findOne({ action: 'AD_SPEND_LIMIT_CHANGE_REFUSED', organizationId: orgA }).lean();
      expect(String(refused!.userId)).toBe(ids.owner);
      expect(refused!.details).toMatchObject({ requested: { daily: 900 } });
      await adminSetClient('platform', orgA, { dailyLimit: 450 });
      const changed = await AuditLog.findOne({ action: 'AD_SPEND_LIMIT_CHANGED', organizationId: orgA }).lean();
      expect(String(changed!.userId)).toBe(ids.platform);
    });

    it('keeps the platform trail on the platform record, newest last, at most 50 entries', async () => {
      await adminSetPlatform('platform', { dailyLimit: 2500, reason: 'Launch week' });
      const history = (await request(app).get('/api/v1/admin/ads/spend-limits').set(as('platform'))).body.data.history;
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ previousDailyLimit: 2000, dailyLimit: 2500, monthlyLimit: 30000, reason: 'Launch week' });
      expect(String(history[0].byUserId)).toBe(ids.platform);
      for (let i = 0; i < 55; i += 1) await adSpendLimitService.setPlatform(actors.platform, { dailyLimit: 1000 + i });
      expect((await adSpendLimitService.platformHistory()).length).toBe(50);
    });
  });
});
