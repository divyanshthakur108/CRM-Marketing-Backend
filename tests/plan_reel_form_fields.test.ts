/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaConnection, Project } from '../src/models/index.js';
import { PlanItem } from '../src/models/PlanItem.js';
import { Plan } from '../src/models/Plan.js';
import { Approval } from '../src/models/Approval.js';
import { ReelPublication } from '../src/models/ReelPublication.js';
import { CreativeLabProject, CreativeLabResult } from '../src/modules/creativelab/model.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';
import { mockReelClient } from '../src/modules/meta/reels/mockReelClient.js';

describe('Add Reel form: landing link, call to action and assigned agent are saved as planning notes (simulated Facebook)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let editor = '', viewer = '';
  let mediaA = '', projA = '';
  const day = (n = 5) => new Date(Date.now() + n * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });
  afterEach(() => {
    delete process.env.APPROVAL_REQUIRE_SEPARATE_APPROVER;
  });

  const mkProject = async (org: Types.ObjectId, name: string, extra: Record<string, unknown> = {}) =>
    String(
      (
        await Project.create({
          organizationId: org, name, slug: name.toLowerCase().replace(/\W+/g, '-'), category: 'RESIDENTIAL', subtype: 'APARTMENT', status: 'DRAFT', version: 1, reraNumber: 'PBRERA-TEST-001',
          location: { address: 'a', city: 'Mohali', microMarket: 'm', state: 'Punjab', pincode: '160055' }, priceRange: { min: 1, max: 2, display: '₹1.2 Cr onwards' }, amenities: ['Clubhouse', 'Pool'], details: { bhk: 3 }, ...extra,
        })
      )._id
    );

  beforeEach(async () => {
    mockReelClient.reset();
    await Promise.all([User, Organization, Membership, MetaConnection, PlanItem, Plan, Approval, Project, ReelPublication, CreativeLabProject, CreativeLabResult].map((m) => (m as any).deleteMany({})));
    orgA = (await Organization.create({ name: 'Royal Green Developers', slug: 'rc-a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Other Builders', slug: 'rc-b' }))._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgA, facebookPage: { pageId: 'PAGE_A', pageName: 'Royal Green Page', accessToken: encryptToken('FAKE'), connected: true } });
    projA = await mkProject(orgA, 'Royal Green Heights');
    const p = await CreativeLabProject.create({ name: 't', organizationId: orgA, createdBy: new Types.ObjectId() });
    mediaA = String((await CreativeLabResult.create({ projectId: p._id, title: 'tour-a', key: `org_${orgA}/creative-lab/results/tour-a.mp4`, url: '/x', filename: 'a.mp4', sizeBytes: 9, sha256: 'tour-a' }))._id);
    const hash = await bcrypt.hash('Password123!', 10);
    const mkUser = async (email: string, org: Types.ObjectId, role: string) => {
      const u = await User.create({ email, passwordHash: hash, fullName: email, isEmailVerified: true });
      await Membership.create({ organizationId: org, userId: u._id, role, isDefault: true });
      return (await request(app).post('/api/v1/auth/login').send({ email, password: 'Password123!' })).body.data.accessToken as string;
    };
    editor = await mkUser('e@a.test', orgA, 'org_owner');
    viewer = await mkUser('v@a.test', orgA, 'viewer');
  });

  let agentId = '', agentB = '';
  beforeEach(async () => {
    const hash = await bcrypt.hash('Password123!', 10);
    const a = await User.create({ email: 'agent@a.test', passwordHash: hash, fullName: 'Asha Agent', isEmailVerified: true });
    await Membership.create({ organizationId: orgA, userId: a._id, role: 'sales_agent', isDefault: true, status: 'ACTIVE' });
    agentId = String(a._id);
    const b = await User.create({ email: 'agent@b.test', passwordHash: hash, fullName: 'Other Agent', isEmailVerified: true });
    await Membership.create({ organizationId: orgB, userId: b._id, role: 'sales_agent', isDefault: true, status: 'ACTIVE' });
    agentB = String(b._id);
  });

  const post = (over: Record<string, unknown> = {}, t = editor) =>
    request(app).post('/api/v1/plan-items/schedule-reel').set(auth(t)).send({ mediaId: mediaA, projectId: projA, title: 'Tour', caption: 'Tour', hashtags: [], aiGenerated: true, scheduledDate: day(), scheduledTime: '18:00', timezone: 'Asia/Kolkata', ...over });

  it('without the new fields everything works exactly as before', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    const it = await PlanItem.findById(res.body.data._id);
    expect(it!.landingUrl).toBeUndefined();
    expect(it!.assignedTo).toBeUndefined();
    expect(it!.ctaText).toBe('');
  });

  it('saves the call to action, link and assigned agent (name from the account, not from the request)', async () => {
    const res = await post({ ctaText: ' Book a visit ', landingUrl: 'https://example.com/royal-green?x=1', assignedAgentId: agentId });
    expect(res.status).toBe(201);
    const it = await PlanItem.findById(res.body.data._id);
    expect(it!.ctaText).toBe('Book a visit');
    expect(it!.landingUrl).toBe('https://example.com/royal-green?x=1');
    expect(String(it!.assignedTo!.userId)).toBe(agentId);
    expect(it!.assignedTo!.name).toBe('Asha Agent');
  });

  it('they are planning notes: they create no Facebook call and no approval', async () => {
    const res = await post({ ctaText: 'Call now', landingUrl: 'https://example.com', assignedAgentId: agentId });
    expect(res.status).toBe(201);
    expect(mockReelClient.calls.start).toBe(0);
    const it = await PlanItem.findById(res.body.data._id);
    expect(it!.approvalStatus).toBe('DRAFT');
    expect(it!.publishStatus).toBe('UNSCHEDULED');
    expect(await Approval.countDocuments({})).toBe(0);
  });

  it('changing them does not change what an approver signs off (the content fingerprint of the same item)', async () => {
    const { reelContentHash } = await import('../src/modules/plans/reelPlanning.js');
    const id = (await post({ title: 'Same' })).body.data._id as string;
    const hash = async () => reelContentHash((await PlanItem.findById(id).select('+reel.mediaKey'))!);
    const before = await hash();
    await PlanItem.updateOne({ _id: id }, { ctaText: 'Call now', landingUrl: 'https://example.com', assignedTo: { userId: new Types.ObjectId(agentId), name: 'Asha Agent' } });
    expect(await hash()).toBe(before);
    await PlanItem.updateOne({ _id: id }, { 'reel.caption': 'A different caption' });
    expect(await hash()).not.toBe(before); // the check itself can fail
  });

  it.each([
    ['a link without http or https', { landingUrl: 'example.com/page' }],
    ['a link with spaces', { landingUrl: 'https://exa mple.com' }],
    ['a javascript link', { landingUrl: 'javascript:alert(1)' }],
    ['a link over 500 characters', { landingUrl: 'https://example.com/' + 'a'.repeat(500) }],
    ['a call to action over 60 characters', { ctaText: 'x'.repeat(61) }],
    ['an agent id that is not an id', { assignedAgentId: 'abc' }],
  ])('refuses %s and creates nothing', async (_n, over) => {
    const res = await post(over);
    expect(res.status).toBe(400);
    expect(await PlanItem.countDocuments({})).toBe(0);
  });

  it('an empty link is the same as no link', async () => {
    const res = await post({ landingUrl: '' });
    expect(res.status).toBe(201);
    expect((await PlanItem.findById(res.body.data._id))!.landingUrl).toBeUndefined();
  });

  it('an agent from another organization, an unknown one, or an inactive one is refused and nothing is created', async () => {
    for (const id of [agentB, String(new Types.ObjectId())]) {
      const res = await post({ assignedAgentId: id });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('AGENT_NOT_FOUND');
    }
    await Membership.updateOne({ organizationId: orgA, userId: agentId }, { status: 'INACTIVE' });
    expect((await post({ assignedAgentId: agentId })).status).toBe(422);
    expect(await PlanItem.countDocuments({})).toBe(0);
  });

  it('viewers still cannot add anything', async () => {
    expect((await post({ ctaText: 'x' }, viewer)).status).toBe(403);
  });
});
