/**
 * S2: Stop All Ads and the emergency kill switch. Simulated Meta only: no real ad is created, no money moves.
 * Covers who may stop and release, what stopping does, that nothing can go around it, failure reporting, and the audit trail.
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
import { Organization, User, Membership, Project, Creative, Campaign, Budget, MetaConnection, AuditLog, AdsKillSwitch } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { raiseSpendDefaults } from './helpers/spendLimitDefaults.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { adCampaignService } from '../src/modules/publishing/adCampaignService.js';
import { adStopService } from '../src/modules/publishing/adStopService.js';
import { Actor } from '../src/modules/publishing/adAuthority.js';
import { runAdTick } from '../src/modules/publishing/adScheduler.js';

const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe('S2: Stop All Ads and the emergency kill switch', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  const world: Record<string, { projectId: string; creativeId: string }> = {};
  const tokens: Record<string, string> = {};
  const actors: Record<string, Actor> = {};
  const ids: Record<string, string> = {};

  let restoreSpendDefaults: () => void;
  beforeAll(async () => {
    restoreSpendDefaults = raiseSpendDefaults();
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
    restoreSpendDefaults?.();
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    mockMetaAdapter.resetCallCounts();
    await Promise.all([Campaign.deleteMany({}), Creative.deleteMany({}), Project.deleteMany({}), MetaConnection.deleteMany({}), AuditLog.deleteMany({}), Budget.deleteMany({}), AdsKillSwitch.deleteMany({})]);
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
          overallCap: 1000000,
          projectAllocations: [{ projectId, projectName: key, amount: 1000000, metaAds: 1000000 }],
        });
      }
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockMetaAdapter.setSimulatedFailure(null);
  });

  const as = (name: string, org?: Types.ObjectId) => ({ Authorization: `Bearer ${tokens[name]}`, ...(org ? { 'X-Organization-Id': String(org) } : {}) });
  const orgOf = (key: 'A' | 'B') => String(key === 'A' ? orgA : orgB);

  /** a campaign created, approved and started through the real service, for a client */
  const live = async (key: 'A' | 'B' = 'A', opts: { activate?: boolean; autoActivate?: boolean } = {}) => {
    const creator = key === 'A' ? 'manager' : 'managerB';
    const owner = key === 'A' ? 'owner' : 'ownerB';
    const c = await adCampaignService.prepare(
      orgOf(key),
      {
        projectId: world[key].projectId,
        creativeId: world[key].creativeId,
        name: `Campaign ${new Types.ObjectId()}`,
        objective: 'SITE_VISIT',
        dailyBudget: 500,
        startDate: day(1),
        endDate: day(5),
        destinationUrl: `https://example.test/${new Types.ObjectId()}`,
        locations: { countries: ['IN'] },
      },
      actors[creator]
    );
    const submitted = await adCampaignService.submit(orgOf(key), String(c._id), actors[creator]);
    let done = await adCampaignService.approve(orgOf(key), String(c._id), submitted.revision, actors[owner], opts.autoActivate === true);
    if (opts.activate !== false) done = await adCampaignService.activate(orgOf(key), String(c._id), actors[owner]);
    return done;
  };
  const statusOf = async (id: unknown) => (await Campaign.findById(id))!.status;
  const metaCalls = () => Object.values(mockMetaAdapter.calls).reduce((a, b) => a + b, 0);
  const stopAll = (who: string, org: Types.ObjectId = orgA, body: object = {}) => request(app).post('/api/v1/campaigns/stop-all').set(as(who, org)).send(body);
  const release = (who: string, org: Types.ObjectId = orgA) => request(app).post('/api/v1/campaigns/stop-all/release').set(as(who, org)).send({});
  const platformStop = (who: string, body: object = {}) => request(app).post('/api/v1/admin/ads/stop-all').set(as(who)).send(body);
  const platformRelease = (who: string) => request(app).post('/api/v1/admin/ads/stop-all/release').set(as(who)).send({});

  describe('who may stop a client', () => {
    it('lets a marketing manager stop all ads for their client', async () => {
      const c = await live();
      const res = await stopAll('manager');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ scope: 'ORGANIZATION', engaged: true, pausedCount: 1, failedCount: 0, partial: false });
      expect(await statusOf(c._id)).toBe('PAUSED');
      expect(mockMetaAdapter.statuses.get(c.metaCampaignId!)).toBe('PAUSED');
    });

    it('lets the owner and the platform admin stop a client too', async () => {
      await live();
      expect((await stopAll('owner')).status).toBe(200);
      await release('owner');
      expect((await stopAll('platform')).status).toBe(200);
    });

    it('refuses a viewer, a client approver, a sales agent and a stranger', async () => {
      const c = await live();
      for (const who of ['viewer', 'approver', 'sales']) {
        const res = await stopAll(who);
        expect(res.status, who).toBe(403);
      }
      expect((await request(app).post('/api/v1/campaigns/stop-all').send({})).status).toBe(401);
      expect(await statusOf(c._id)).toBe('ACTIVE');
      expect(await AdsKillSwitch.countDocuments({ engaged: true })).toBe(0);
    });

    it("never lets another client's manager stop this client's ads", async () => {
      const a = await live('A');
      const b = await live('B');
      // managerB points at client A: refused, and nothing of either client changes
      const res = await stopAll('managerB', orgA);
      expect(res.status).toBe(403);
      expect(await statusOf(a._id)).toBe('ACTIVE');
      expect(await statusOf(b._id)).toBe('ACTIVE');
      expect(await AdsKillSwitch.countDocuments({ engaged: true })).toBe(0);
      // the same person can still stop their own client
      expect((await stopAll('managerB', orgB)).status).toBe(200);
      expect(await statusOf(a._id)).toBe('ACTIVE');
      expect(await statusOf(b._id)).toBe('PAUSED');
      expect(await AdsKillSwitch.exists({ key: `ORG:${orgA}`, engaged: true })).toBeNull();
    });

    it('refuses a demoted or disabled person at the service, even with a valid id', async () => {
      await live();
      await Membership.updateOne({ userId: ids.manager }, { role: 'viewer' });
      await expect(adStopService.stopOrganization(orgOf('A'), actors.manager)).rejects.toMatchObject({ statusCode: 403 });
      await Membership.updateOne({ userId: ids.manager }, { role: 'marketing_manager' });
      await User.updateOne({ _id: ids.manager }, { status: 'disabled' });
      await expect(adStopService.stopOrganization(orgOf('A'), actors.manager)).rejects.toMatchObject({ statusCode: 403 });
      await User.updateOne({ _id: ids.manager }, { status: 'active' });
    });
  });

  describe('who may restart', () => {
    it('lets only the owner or the platform admin release a stop', async () => {
      await live();
      await stopAll('manager');
      for (const who of ['manager', 'viewer', 'approver', 'sales']) expect((await release(who)).status, who).toBe(403);
      expect(await AdsKillSwitch.exists({ key: `ORG:${orgA}`, engaged: true })).not.toBeNull();
      expect((await release('owner')).status).toBe(200);
      expect(await AdsKillSwitch.exists({ key: `ORG:${orgA}`, engaged: true })).toBeNull();
    });

    it('lets the platform admin release a client stop', async () => {
      await stopAll('manager');
      const res = await release('platform');
      expect(res.status).toBe(200);
      expect(res.body.data.released).toBe(true);
    });

    it('does not restart anything by itself: campaigns stay paused until an owner starts them', async () => {
      const c = await live();
      await stopAll('manager');
      await release('owner');
      expect(await statusOf(c._id)).toBe('PAUSED');
      await runAdTick();
      expect(await statusOf(c._id)).toBe('PAUSED');
      await expect(adCampaignService.activate(orgOf('A'), String(c._id), actors.manager)).rejects.toMatchObject({ statusCode: 403 });
      expect((await adCampaignService.activate(orgOf('A'), String(c._id), actors.owner)).status).toBe('ACTIVE');
    });

    it('says so when there was nothing to release', async () => {
      const res = await release('owner');
      expect(res.status).toBe(200);
      expect(res.body.data.released).toBe(false);
    });
  });

  describe('what stopping does', () => {
    it("pauses every running campaign of the client and leaves other clients alone", async () => {
      const a1 = await live('A');
      const a2 = await live('A');
      const b = await live('B');
      const res = await stopAll('manager', orgA, { reason: 'Wrong budget entered' });
      expect(res.body.data.pausedCount).toBe(2);
      expect(await statusOf(a1._id)).toBe('PAUSED');
      expect(await statusOf(a2._id)).toBe('PAUSED');
      expect(await statusOf(b._id)).toBe('ACTIVE');
      const status = await request(app).get('/api/v1/campaigns/stop-all/status').set(as('viewer'));
      expect(status.status).toBe(200);
      expect(status.body.data.organization).toMatchObject({ engaged: true, reason: 'Wrong budget entered' });
    });

    it('sets the switch before pausing, so nothing can start while it is running', async () => {
      await live();
      const seen: boolean[] = [];
      const original = mockMetaAdapter.setObjectStatus.bind(mockMetaAdapter);
      vi.spyOn(mockMetaAdapter, 'setObjectStatus').mockImplementation(async (t, id, st) => {
        seen.push(Boolean(await AdsKillSwitch.exists({ key: `ORG:${orgA}`, engaged: true })));
        return original(t, id, st);
      });
      await stopAll('manager');
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(Boolean)).toBe(true);
    });

    it('removes the automatic-start flag, so a due campaign cannot start later by itself', async () => {
      const waiting = await live('A', { activate: false, autoActivate: true });
      await Campaign.updateOne({ _id: waiting._id }, { $set: { startDate: day(0) } });
      const res = await stopAll('manager');
      expect(res.body.data.organizations[0].autoStartCleared).toBe(1);
      await release('owner');
      await runAdTick();
      const after = await Campaign.findById(waiting._id);
      expect(after!.autoActivate).toBe(false);
      expect(after!.status).toBe('PAUSED');
    });

    it('works again if pressed twice, and remembers both', async () => {
      await live();
      expect((await stopAll('manager')).body.data.alreadyEngaged).toBe(false);
      const again = await stopAll('manager');
      expect(again.status).toBe(200);
      expect(again.body.data.alreadyEngaged).toBe(true);
      const doc = await AdsKillSwitch.findOne({ key: `ORG:${orgA}` });
      expect(doc!.history.map((h) => h.action)).toEqual(['ENGAGED', 'RERUN']);
    });

    it('stops a client with no ads at all, and keeps the switch on', async () => {
      const res = await stopAll('manager');
      expect(res.status).toBe(200);
      expect(res.body.data.pausedCount).toBe(0);
      expect(await AdsKillSwitch.exists({ key: `ORG:${orgA}`, engaged: true })).not.toBeNull();
    });

    it('cuts the reason to a sensible length and accepts none', async () => {
      await stopAll('manager', orgA, { reason: 'x'.repeat(1000) });
      expect((await AdsKillSwitch.findOne({ key: `ORG:${orgA}` }))!.reason!.length).toBe(300);
      await release('owner');
      await stopAll('manager');
      expect((await AdsKillSwitch.findOne({ key: `ORG:${orgA}` }))!.reason).toBe('Stop All Ads');
    });
  });

  describe('when Meta does not confirm', () => {
    it('reports the ads that may still be spending, still pauses the others, and keeps the stop on', async () => {
      const good = await live();
      const bad = await live();
      const original = mockMetaAdapter.setObjectStatus.bind(mockMetaAdapter);
      vi.spyOn(mockMetaAdapter, 'setObjectStatus').mockImplementation(async (t, id, st) => {
        if (id === bad.metaCampaignId) throw new Error('Simulated Meta timeout');
        return original(t, id, st);
      });
      const res = await stopAll('manager');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ pausedCount: 1, failedCount: 1, partial: true });
      expect(res.body.data.organizations[0].failed[0]).toMatchObject({ campaignId: String(bad._id) });
      expect(res.body.meta.message).toMatch(/may still be spending/i);
      expect(res.body.data.message).toMatch(/pause them in Meta Ads Manager/i);
      expect(await statusOf(good._id)).toBe('PAUSED');
      // never claims paused when Meta did not confirm
      expect(await statusOf(bad._id)).toBe('ACTIVE');
      const flagged = await Campaign.findById(bad._id);
      expect(flagged!.needsAction).toBe(true);
      expect(flagged!.lastErrorMessage).toMatch(/Ads Manager/);
      expect(await AdsKillSwitch.exists({ key: `ORG:${orgA}`, engaged: true })).not.toBeNull();
    });

    it('can be pressed again to retry the failed ones', async () => {
      const bad = await live();
      mockMetaAdapter.setSimulatedFailure('STATUS');
      expect((await stopAll('manager')).body.data.partial).toBe(true);
      mockMetaAdapter.setSimulatedFailure(null);
      const retry = await stopAll('manager');
      expect(retry.body.data).toMatchObject({ partial: false, pausedCount: 1, alreadyEngaged: true });
      expect(await statusOf(bad._id)).toBe('PAUSED');
    });
  });

  describe('nothing can go around the stop', () => {
    const blocked = async (organizationId: string, campaignId: string, revision: number | undefined, owner: Actor) => {
      await expect(adCampaignService.approve(organizationId, campaignId, revision, owner)).rejects.toMatchObject({ statusCode: 423, code: 'ADS_STOPPED' });
      await expect(adCampaignService.activate(organizationId, campaignId, owner)).rejects.toMatchObject({ statusCode: 423, code: 'ADS_STOPPED' });
      await expect(adCampaignService.resume(organizationId, campaignId, owner)).rejects.toMatchObject({ statusCode: 423, code: 'ADS_STOPPED' });
    };

    it('refuses approve, activate and resume for the owner while a client is stopped', async () => {
      const pendingDraft = await adCampaignService.prepare(
        orgOf('A'),
        { projectId: world.A.projectId, creativeId: world.A.creativeId, name: 'Next', objective: 'SITE_VISIT', dailyBudget: 500, startDate: day(1), endDate: day(5), destinationUrl: 'https://example.test/next', locations: { countries: ['IN'] } },
        actors.manager
      );
      const submitted = await adCampaignService.submit(orgOf('A'), String(pendingDraft._id), actors.manager);
      const running = await live('A', { activate: false });
      await stopAll('manager');
      mockMetaAdapter.resetCallCounts();
      await blocked(orgOf('A'), String(submitted._id), submitted.revision, actors.owner);
      await blocked(orgOf('A'), String(running._id), running.revision, actors.owner);
      expect((await Campaign.findById(submitted._id))!.approvalStatus).toBe('PENDING');
      expect(await statusOf(running._id)).toBe('PAUSED');
      expect(metaCalls()).toBe(0);
    });

    it('refuses over HTTP with a clear message, and the platform admin cannot go around it either', async () => {
      const c = await live('A', { activate: false });
      await stopAll('manager');
      for (const who of ['owner', 'platform']) {
        const res = await request(app).patch(`/api/v1/campaigns/${c._id}/status`).set(as(who, orgA)).send({ status: 'ACTIVE' });
        expect(res.status, who).toBe(423);
        expect(res.body.error.code).toBe('ADS_STOPPED');
        expect(res.body.error.message).toMatch(/release the stop/i);
      }
      expect(await statusOf(c._id)).toBe('PAUSED');
    });

    it('refuses an automation actor, before and after the release', async () => {
      const c = await live('A', { activate: false });
      const robot: Actor = { ...actors.owner, automation: true };
      await stopAll('manager');
      await expect(adCampaignService.activate(orgOf('A'), String(c._id), robot)).rejects.toMatchObject({ statusCode: 403 });
      await release('owner');
      await expect(adCampaignService.activate(orgOf('A'), String(c._id), robot)).rejects.toMatchObject({ code: 'HUMAN_ACTOR_REQUIRED' });
      expect(await statusOf(c._id)).toBe('PAUSED');
    });

    it('does not let the start timer override a stop, and claims nothing', async () => {
      const waiting = await live('A', { activate: false, autoActivate: true });
      await Campaign.updateOne({ _id: waiting._id }, { $set: { startDate: day(0) } });
      // a stop that arrives without the flag being cleared (for example set directly): the timer must still obey
      await AdsKillSwitch.create({ key: `ORG:${orgA}`, scope: 'ORGANIZATION', organizationId: orgA, engaged: true, reason: 'direct' });
      await runAdTick();
      const after = await Campaign.findById(waiting._id);
      expect(after!.status).toBe('PAUSED');
      expect(after!.autoActivate).toBe(true);
      expect(after!.activatedAt).toBeFalsy();
    });

    it('wins over an activation that is already half done', async () => {
      const c = await live('A', { activate: false });
      const original = mockMetaAdapter.setObjectStatus.bind(mockMetaAdapter);
      let armed = true;
      vi.spyOn(mockMetaAdapter, 'setObjectStatus').mockImplementation(async (t, id, st) => {
        await original(t, id, st);
        if (armed && st === 'ACTIVE') {
          armed = false;
          // the emergency stop lands right now, in the middle of the activation
          await AdsKillSwitch.create({ key: `ORG:${orgA}`, scope: 'ORGANIZATION', organizationId: orgA, engaged: true, reason: 'race' });
        }
      });
      await expect(adCampaignService.activate(orgOf('A'), String(c._id), actors.owner)).rejects.toMatchObject({ statusCode: 423, code: 'ADS_STOPPED' });
      const after = await Campaign.findById(c._id);
      expect(after!.status).toBe('PAUSED');
      expect(after!.activatedAt).toBeFalsy();
      expect(mockMetaAdapter.statuses.get(c.metaCampaignId!)).toBe('PAUSED');
    });

    it('fails closed: if the stop state cannot be read, nothing starts', async () => {
      const c = await live('A', { activate: false });
      vi.spyOn(AdsKillSwitch, 'find').mockImplementation((() => {
        throw new Error('database unavailable');
      }) as never);
      await expect(adCampaignService.activate(orgOf('A'), String(c._id), actors.owner)).rejects.toMatchObject({ statusCode: 503, code: 'ADS_STOP_STATE_UNKNOWN' });
      vi.restoreAllMocks();
      expect(await statusOf(c._id)).toBe('PAUSED');
    });

    it('still lets people prepare drafts, pause, and read results during a stop', async () => {
      const c = await live();
      await stopAll('manager');
      const draft = await adCampaignService.prepare(
        orgOf('A'),
        { projectId: world.A.projectId, creativeId: world.A.creativeId, name: 'During stop', objective: 'SITE_VISIT', dailyBudget: 500, startDate: day(1), endDate: day(5), destinationUrl: 'https://example.test/during', locations: { countries: ['IN'] } },
        actors.manager
      );
      expect(draft.approvalStatus).toBe('DRAFT');
      expect((await adCampaignService.pause(orgOf('A'), String(c._id), actors.manager)).status).toBe('PAUSED');
      expect((await adCampaignService.sync(orgOf('A'), String(c._id))).status).toBe('PAUSED');
    });

    it('is not gated by the Meta ad switches, and only the campaign service can reach Meta', () => {
      const src = (file: string) => fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8');
      const stop = src('modules/publishing/adStopService.ts');
      expect(stop).not.toMatch(/assertLiveAllowed|META_ADS_(ENABLED|WRITES|ACTIVATION|SCHEDULER)/);
      expect(stop).not.toMatch(/setObjectStatus\([^)]*'ACTIVE'/);
      // every Meta write call lives in the one service that has the guard
      const writers: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.ts$/.test(entry.name) && /\.(createCampaign|createAdSet|createAdCreative|createAd|uploadAdVideo|uploadAdImage|setObjectStatus)\(/.test(fs.readFileSync(full, 'utf8'))) {
            writers.push(path.relative(path.resolve(__dirname, '../src'), full).replace(/\\/g, '/'));
          }
        }
      };
      walk(path.resolve(__dirname, '../src'));
      expect(writers.filter((f) => !f.startsWith('modules/meta/adapters/'))).toEqual(['modules/publishing/adCampaignService.ts']);
    });
  });

  describe('platform-wide emergency stop', () => {
    it('is for the platform admin only', async () => {
      await live('A');
      for (const who of ['owner', 'manager', 'viewer', 'ownerB']) {
        const res = await platformStop(who);
        expect(res.status, who).toBe(403);
        expect(res.body.error.code).toBe('PLATFORM_ADMIN_REQUIRED');
      }
      expect((await request(app).post('/api/v1/admin/ads/stop-all').send({})).status).toBe(401);
      expect(await AdsKillSwitch.countDocuments({ engaged: true })).toBe(0);
    });

    it('stops every client at once', async () => {
      const a = await live('A');
      const b = await live('B');
      const res = await platformStop('platform', { reason: 'Billing alert' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ scope: 'PLATFORM', pausedCount: 2, failedCount: 0, partial: false });
      expect(await statusOf(a._id)).toBe('PAUSED');
      expect(await statusOf(b._id)).toBe('PAUSED');
    });

    it('blocks every client from starting anything until the platform admin releases it', async () => {
      const a = await live('A', { activate: false });
      const b = await live('B', { activate: false });
      await platformStop('platform');
      await expect(adCampaignService.activate(orgOf('A'), String(a._id), actors.owner)).rejects.toMatchObject({ code: 'ADS_STOPPED' });
      await expect(adCampaignService.activate(orgOf('B'), String(b._id), actors.ownerB)).rejects.toMatchObject({ code: 'ADS_STOPPED' });
      // an owner cannot lift a platform stop, and a client release does not lift it
      expect((await platformRelease('owner')).status).toBe(403);
      expect((await platformRelease('manager')).status).toBe(403);
      const clientRelease = await release('owner');
      expect(clientRelease.body.data.platformStillEngaged).toBe(true);
      await expect(adCampaignService.activate(orgOf('A'), String(a._id), actors.owner)).rejects.toMatchObject({ code: 'ADS_STOPPED' });
      expect((await platformRelease('platform')).status).toBe(200);
      expect((await adCampaignService.activate(orgOf('A'), String(a._id), actors.owner)).status).toBe('ACTIVE');
    });

    it('keeps a client stop on after the platform stop is released', async () => {
      const a = await live('A', { activate: false });
      await stopAll('manager');
      await platformStop('platform');
      await platformRelease('platform');
      await expect(adCampaignService.activate(orgOf('A'), String(a._id), actors.owner)).rejects.toMatchObject({ code: 'ADS_STOPPED' });
      await release('owner');
      expect((await adCampaignService.activate(orgOf('A'), String(a._id), actors.owner)).status).toBe('ACTIVE');
    });

    it('does not let one client failure stop the others', async () => {
      const a = await live('A');
      const b = await live('B');
      const original = mockMetaAdapter.setObjectStatus.bind(mockMetaAdapter);
      vi.spyOn(mockMetaAdapter, 'setObjectStatus').mockImplementation(async (t, id, st) => {
        if (id === a.metaCampaignId) throw new Error('Simulated Meta timeout');
        return original(t, id, st);
      });
      const res = await platformStop('platform');
      expect(res.body.data).toMatchObject({ pausedCount: 1, failedCount: 1, partial: true });
      expect(await statusOf(b._id)).toBe('PAUSED');
      expect(await statusOf(a._id)).toBe('ACTIVE');
      expect(await AdsKillSwitch.exists({ key: 'PLATFORM', engaged: true })).not.toBeNull();
    });

    it('a safety process may stop but never release', async () => {
      const a = await live('A');
      const robot: Actor = { userId: 'system', automation: true };
      const res = await adStopService.stopPlatform(robot, 'Spend alarm');
      expect(res.pausedCount).toBe(1);
      expect(await statusOf(a._id)).toBe('PAUSED');
      await expect(adStopService.releasePlatform(robot)).rejects.toMatchObject({ code: 'HUMAN_ACTOR_REQUIRED' });
      await expect(adStopService.releaseOrganization(orgOf('A'), robot)).rejects.toMatchObject({ code: 'HUMAN_ACTOR_REQUIRED' });
      expect(await AdsKillSwitch.exists({ key: 'PLATFORM', engaged: true })).not.toBeNull();
    });
  });

  describe('audit trail', () => {
    it('records who stopped, what was paused, and who released', async () => {
      const c = await live();
      await stopAll('manager', orgA, { reason: 'Test stop' });
      await release('owner');
      const log = await AuditLog.find({ organizationId: orgA, action: { $in: ['AD_STOP_ALL', 'AD_STOP_RELEASED', 'AD_PAUSED'] } }).lean();
      const stopEntry = log.find((l) => l.action === 'AD_STOP_ALL')!;
      expect(String(stopEntry.userId)).toBe(ids.manager);
      expect(stopEntry.details).toMatchObject({ scope: 'ORGANIZATION', reason: 'Test stop', paused: 1 });
      expect(String(log.find((l) => l.action === 'AD_STOP_RELEASED')!.userId)).toBe(ids.owner);
      expect(log.some((l) => l.action === 'AD_PAUSED' && l.resourceId === String(c._id))).toBe(true);
      const doc = await AdsKillSwitch.findOne({ key: `ORG:${orgA}` });
      expect(doc!.history.map((h) => h.action)).toEqual(['ENGAGED', 'RELEASED']);
      expect(String(doc!.history[0].byUserId)).toBe(ids.manager);
    });

    it('marks a stop made by a safety process as automatic, and keeps the platform trail on the switch itself', async () => {
      await live('A');
      await adStopService.stopPlatform({ userId: 'system', automation: true }, 'Spend alarm');
      const entry = (await AuditLog.findOne({ organizationId: orgA, action: 'AD_STOP_ALL' }).lean())!;
      expect(entry.details).toMatchObject({ scope: 'PLATFORM', automation: true });
      expect(entry.userId).toBeUndefined();
      const doc = await AdsKillSwitch.findOne({ key: 'PLATFORM' });
      expect(doc!.history[0]).toMatchObject({ action: 'ENGAGED', byAutomation: true, reason: 'Spend alarm' });
    });

    it('does not fail the stop when the audit entry cannot be written', async () => {
      const c = await live();
      vi.spyOn(AuditLog, 'create').mockRejectedValue(new Error('audit store down') as never);
      const res = await adStopService.stopOrganization(orgOf('A'), actors.manager);
      expect(res.engaged).toBe(true);
      vi.restoreAllMocks();
      expect(await statusOf(c._id)).toBe('PAUSED');
    });
  });

  describe('errors', () => {
    it('answers 500 with a clear instruction when the switch itself cannot be saved', async () => {
      await live();
      vi.spyOn(AdsKillSwitch, 'findOneAndUpdate').mockRejectedValue(new Error('database unavailable') as never);
      const res = await stopAll('manager');
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('ADS_STOP_FAILED');
      expect(res.body.error.message).toMatch(/Meta Ads Manager/);
    });

    it('does not read "stop-all" as a campaign id', async () => {
      const res = await request(app).get('/api/v1/campaigns/stop-all/status').set(as('manager'));
      expect(res.status).toBe(200);
      expect(res.body.data.organization.engaged).toBe(false);
    });
  });
});
