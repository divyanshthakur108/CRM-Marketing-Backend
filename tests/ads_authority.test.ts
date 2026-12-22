/**
 * S1: who may decide about ad spend, checked INSIDE the service (not only in routes).
 * Calls the service directly, so a job, script or future automation cannot go around the owner. Simulated Meta only.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization, User, Membership, Project, Creative, Campaign, Budget, MetaConnection, AuditLog } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { mockMetaAdapter } from '../src/modules/meta/adapters/mockMetaAdapter.js';
import { adCampaignService } from '../src/modules/publishing/adCampaignService.js';
import { Actor, mayAuthorizeSpend } from '../src/modules/publishing/adAuthority.js';
import { runAdTick } from '../src/modules/publishing/adScheduler.js';

const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe('S1: ad spend authority is enforced in the service', () => {
  let mongod: MongoMemoryServer;
  let orgA: Types.ObjectId;
  let orgB: Types.ObjectId;
  let projectA: string;
  let creativeA: string;
  const who: Record<string, Actor> = {};
  const ids: Record<string, string> = {};

  const metaCalls = () => Object.values(mockMetaAdapter.calls).reduce((a, b) => a + b, 0);

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    orgA = (await Organization.create({ name: 'Client A', slug: 'client-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'client-b' }))._id as Types.ObjectId;
    const people: Array<[string, Types.ObjectId | null, string, { platform?: boolean; status?: 'active' | 'disabled' }?]> = [
      ['owner', orgA, 'org_owner'],
      ['manager', orgA, 'marketing_manager'],
      ['viewer', orgA, 'viewer'],
      ['approver', orgA, 'client_approver'],
      ['sales', orgA, 'sales_agent'],
      ['ownerB', orgB, 'org_owner'],
      ['disabledOwner', orgA, 'org_owner', { status: 'disabled' }],
      ['demoted', orgA, 'org_owner'],
      ['platform', null, 'platform_admin', { platform: true }],
    ];
    for (const [name, organizationId, role, opts] of people) {
      const user = await User.create({
        email: `${name}@example.test`,
        passwordHash: 'x',
        fullName: `Person ${name}`,
        isPlatformAdmin: Boolean(opts?.platform),
        status: opts?.status ?? 'active',
      });
      if (organizationId) await Membership.create({ organizationId, userId: user._id, role, isDefault: true, status: 'ACTIVE' });
      ids[name] = String(user._id);
      who[name] = { userId: String(user._id), email: `${name}@example.test` };
    }
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    mockMetaAdapter.resetCallCounts();
    await Promise.all([Campaign.deleteMany({}), Creative.deleteMany({}), Project.deleteMany({}), MetaConnection.deleteMany({}), AuditLog.deleteMany({}), Budget.deleteMany({})]);
    await Membership.updateOne({ userId: ids.demoted }, { role: 'org_owner' });
    projectA = String(
      (
        await Project.create({
          organizationId: orgA,
          name: 'Project A',
          slug: `a-${new Types.ObjectId()}`,
          category: 'RESIDENTIAL',
          subtype: 'Apartments',
          status: 'ACTIVE',
          location: { address: 'Lake Road', city: 'Chandigarh', state: 'Chandigarh', pincode: '160001' },
          priceRange: { min: 1, max: 2, display: '-' },
        })
      )._id
    );
    creativeA = String(
      (
        await Creative.create({
          organizationId: orgA,
          projectId: projectA,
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
    for (const offset of [0, 1, 2]) {
      const d = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + offset, 1));
      await Budget.create({
        organizationId: orgA,
        month: d.getUTCMonth() + 1,
        year: d.getUTCFullYear(),
        overallCap: 100000,
        projectAllocations: [{ projectId: projectA, projectName: 'A', amount: 100000, metaAds: 100000 }],
      });
    }
  });

  const body = (extra: Record<string, unknown> = {}) => ({
    projectId: projectA,
    creativeId: creativeA,
    name: 'Weekend visits',
    objective: 'SITE_VISIT',
    dailyBudget: 500,
    startDate: day(1),
    endDate: day(5),
    destinationUrl: `https://example.test/visit/${new Types.ObjectId()}`,
    locations: { countries: ['IN'] },
    ...extra,
  });
  const org = () => String(orgA);
  const pending = async () => {
    const c = await adCampaignService.prepare(org(), body(), who.manager);
    return adCampaignService.submit(org(), String(c._id), who.manager);
  };
  const approvedBy = async (name = 'owner', autoActivate = false) => {
    const c = await pending();
    return adCampaignService.approve(org(), String(c._id), c.revision, who[name], autoActivate);
  };

  // everyone who must be refused, with the reason they are refused
  const refused: Array<[string, Actor | undefined]> = [
    ['a marketing manager', undefined],
    ['a viewer', undefined],
    ['a client approver', undefined],
    ['a sales agent', undefined],
    ['an owner of another client', undefined],
    ['a disabled owner', undefined],
    ['an automation actor using an owner id', undefined],
    ['an unknown id', { userId: String(new Types.ObjectId()) }],
    ['a malformed id', { userId: 'not-an-id' }],
    ['no actor at all', undefined],
  ];
  const actorFor = (label: string, given: Actor | undefined): Actor | undefined => {
    if (given) return given;
    switch (label) {
      case 'a marketing manager': return who.manager;
      case 'a viewer': return who.viewer;
      case 'a client approver': return who.approver;
      case 'a sales agent': return who.sales;
      case 'an owner of another client': return who.ownerB;
      case 'a disabled owner': return who.disabledOwner;
      case 'an automation actor using an owner id': return { ...who.owner, automation: true };
      default: return undefined;
    }
  };

  describe('approve, reject, resume and activate refuse everyone except an authorized person', () => {
    for (const [label, given] of refused) {
      it(`refuses ${label}`, async () => {
        const actor = actorFor(label, given) as Actor;
        const c = await pending();
        await expect(adCampaignService.approve(org(), String(c._id), c.revision, actor)).rejects.toMatchObject({ statusCode: 403 });
        await expect(adCampaignService.reject(org(), String(c._id), 'no', actor)).rejects.toMatchObject({ statusCode: 403 });
        const fresh = await Campaign.findById(c._id);
        expect(fresh!.approvalStatus).toBe('PENDING');
        expect(metaCalls()).toBe(0);

        const done = await approvedBy('owner');
        mockMetaAdapter.resetCallCounts();
        await expect(adCampaignService.resume(org(), String(done._id), actor)).rejects.toMatchObject({ statusCode: 403 });
        await expect(adCampaignService.activate(org(), String(done._id), actor)).rejects.toMatchObject({ statusCode: 403 });
        expect((await Campaign.findById(done._id))!.status).toBe('PAUSED');
        expect(metaCalls()).toBe(0);
      });
    }
  });

  it('refuses an automation actor with a clear code', async () => {
    const c = await pending();
    await expect(adCampaignService.approve(org(), String(c._id), c.revision, { ...who.owner, automation: true })).rejects.toMatchObject({
      statusCode: 403,
      code: 'HUMAN_ACTOR_REQUIRED',
    });
  });

  it('lets the owner approve and activate, and records who', async () => {
    const approved = await approvedBy('owner');
    expect(approved.approvalStatus).toBe('APPROVED');
    expect(String(approved.approvedBy)).toBe(ids.owner);
    expect(approved.status).toBe('PAUSED');
    const live = await adCampaignService.activate(org(), String(approved._id), who.owner);
    expect(live.status).toBe('ACTIVE');
  });

  it('lets a platform admin approve and activate a client campaign', async () => {
    const approved = await approvedBy('platform');
    expect(String(approved.approvedBy)).toBe(ids.platform);
    expect((await adCampaignService.activate(org(), String(approved._id), who.platform)).status).toBe('ACTIVE');
  });

  it('lets an automation actor prepare a DRAFT only: it cannot submit or edit it', async () => {
    const draft = await adCampaignService.prepare(org(), body(), { ...who.manager, automation: true });
    expect(draft.approvalStatus).toBe('DRAFT');
    expect(draft.status).toBe('PAUSED');
    await expect(adCampaignService.submit(org(), String(draft._id), { ...who.manager, automation: true })).rejects.toMatchObject({ statusCode: 403 });
    await expect(adCampaignService.edit(org(), String(draft._id), { name: 'Changed' }, { ...who.manager, automation: true })).rejects.toMatchObject({ statusCode: 403 });
    expect((await Campaign.findById(draft._id))!.approvalStatus).toBe('DRAFT');
    expect(metaCalls()).toBe(0);
  });

  it('lets an automation actor stop spending (pausing is never blocked)', async () => {
    const approved = await approvedBy('owner');
    await adCampaignService.activate(org(), String(approved._id), who.owner);
    const stopped = await adCampaignService.pause(org(), String(approved._id), { ...who.owner, automation: true });
    expect(stopped.status).toBe('PAUSED');
  });

  it('lets a manager pause even though a manager cannot activate', async () => {
    const approved = await approvedBy('owner');
    await adCampaignService.activate(org(), String(approved._id), who.owner);
    expect((await adCampaignService.pause(org(), String(approved._id), who.manager)).status).toBe('PAUSED');
  });

  describe('the permission is checked when it matters, not only when it was given', () => {
    it('refuses an approver who was demoted after approving', async () => {
      const approved = await approvedBy('demoted');
      expect(await mayAuthorizeSpend(ids.demoted, orgA)).toBe(true);
      await Membership.updateOne({ userId: ids.demoted }, { role: 'viewer' });
      expect(await mayAuthorizeSpend(ids.demoted, orgA)).toBe(false);
      await expect(adCampaignService.activate(org(), String(approved._id), who.demoted)).rejects.toMatchObject({ statusCode: 403 });
      expect((await Campaign.findById(approved._id))!.status).toBe('PAUSED');
    });

    it('does not let the automatic start run for an approver who was demoted', async () => {
      const approved = await approvedBy('demoted', true);
      await Campaign.updateOne({ _id: approved._id }, { $set: { startDate: day(0) } });
      await Membership.updateOne({ userId: ids.demoted }, { role: 'viewer' });
      await runAdTick();
      const after = await Campaign.findById(approved._id);
      expect(after!.status).toBe('PAUSED');
      expect(after!.activatedAt).toBeFalsy();
      expect(after!.lastErrorMessage).toMatch(/can no longer authorize/i);
    });

    it('still starts by itself when the approver may still authorize', async () => {
      const approved = await approvedBy('owner', true);
      await Campaign.updateOne({ _id: approved._id }, { $set: { startDate: day(0) } });
      await runAdTick();
      expect((await Campaign.findById(approved._id))!.status).toBe('ACTIVE');
    });

    it('does not start by itself for a campaign nobody approved', async () => {
      const c = await pending();
      await Campaign.updateOne({ _id: c._id }, { $set: { autoActivate: true, startDate: day(0) } });
      await runAdTick();
      expect((await Campaign.findById(c._id))!.status).toBe('PAUSED');
    });
  });
});
