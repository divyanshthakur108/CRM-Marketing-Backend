/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, MetaConnection, AuditLog } from '../src/models/index.js';
import { PlanItem } from '../src/models/PlanItem.js';
import { Plan } from '../src/models/Plan.js';
import { Approval } from '../src/models/Approval.js';
import { CreativeLabProject, CreativeLabResult } from '../src/modules/creativelab/model.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { encryptToken } from '../src/utils/crypto.js';

describe('who may connect, publish and approve (Facebook)', () => {
  let mongod: MongoMemoryServer;
  const app = createApp();
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  const t: Record<string, string> = {};
  let media = '', item = '';
  const auth = (who: string) => ({ Authorization: `Bearer ${t[who]}` });
  const day = () => new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const na = ['priceVerified', 'bedroomsVerified', 'amenitiesVerified', 'ctaVerified', 'reraDisclaimerVerified'].map((check) => ({ check, reason: 'The post does not mention this at all' }));

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await Promise.all([User, Organization, Membership, MetaConnection, PlanItem, Plan, Approval, AuditLog, CreativeLabProject, CreativeLabResult].map((m) => (m as any).deleteMany({})));
    orgA = (await Organization.create({ name: 'Client A', slug: 'a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'Client B', slug: 'b' }))._id as Types.ObjectId;
    await MetaConnection.create({ organizationId: orgA, facebookPage: { pageId: 'PAGE_A', pageName: 'Page A', accessToken: encryptToken('FAKE_A'), connected: true } });
    const hash = await bcrypt.hash('Password123!', 10);
    const people: Array<[string, Types.ObjectId, string, boolean?]> = [
      ['admin', orgA, 'platform_admin', true],
      ['owner', orgA, 'org_owner'],
      ['manager', orgA, 'marketing_manager'],
      ['manager2', orgA, 'marketing_manager'],
      ['creator', orgA, 'creative_contributor'],
      ['approver', orgA, 'client_approver'],
      ['viewer', orgA, 'viewer'],
      ['ownerB', orgB, 'org_owner'],
      ['managerB', orgB, 'marketing_manager'],
    ];
    for (const [who, org, role, isPlatformAdmin] of people) {
      const u = await User.create({ email: `${who}@x.test`, passwordHash: hash, fullName: `Name ${who}`, isPlatformAdmin: !!isPlatformAdmin });
      await Membership.create({ organizationId: org, userId: u._id, role, status: 'ACTIVE' });
      t[who] = (await request(app).post('/api/v1/auth/login').send({ email: u.email, password: 'Password123!' })).body.data.accessToken;
    }
    const proj = await CreativeLabProject.create({ name: 'P', organizationId: orgA, createdBy: new Types.ObjectId() });
    media = String((await CreativeLabResult.create({ projectId: proj._id, title: 'tour', key: `creative-lab/${orgA}/studio/reels/tour.mp4`, url: '/x', filename: 'a.mp4', sizeBytes: 4096, sha256: 'h' }))._id);
    const projectId = new Types.ObjectId();
    const plan = await Plan.create({ organizationId: orgA, projectId, cycleName: 'Dec', month: 12, year: 2026, status: 'DRAFT', version: 1 });
    item = String((await PlanItem.create({ organizationId: orgA, planId: plan._id, projectId, projectName: 'P', title: 'Reel day', type: 'REEL_9x16', channel: 'FACEBOOK', scheduledDate: new Date(`${day()}T00:00:00.000Z`), scheduledTime: '18:00', timezone: 'Asia/Kolkata', topic: 't', creativeBrief: 'b' }))._id);
  });

  const attach = (who: string) => request(app).put(`/api/v1/plan-items/${item}/reel`).set(auth(who)).send({ mediaId: media, caption: 'A short walk through the home', hashtags: ['hometour'], aiGenerated: false });
  const submit = (who: string) => request(app).post(`/api/v1/plan-items/${item}/reel/request-approval`).set(auth(who));
  const decide = async (who: string) => {
    const a = await Approval.findOne({ organizationId: orgA, planItemId: item, status: 'PENDING' });
    return request(app).post(`/api/v1/approvals/${a!._id}/decide`).set(auth(who)).send({ decision: 'APPROVED', notApplicable: na });
  };
  const blockedByRole = (res: request.Response) => res.status === 403 && res.body.error.code === 'INSUFFICIENT_PERMISSIONS';

  const restricted: Array<[string, 'get' | 'post', string, object?]> = [
    ['start a Facebook connection', 'get', '/api/v1/meta/connect-url'],
    ['finish a Facebook connection', 'post', '/api/v1/meta/callback', { code: 'x', state: 'y' }],
    ['choose a Page', 'post', '/api/v1/meta/select-page', { pageId: 'PAGE_A' }],
    ['disconnect Facebook', 'post', '/api/v1/meta/disconnect'],
    ['publish a Reel directly', 'post', '/api/v1/meta/reels', { mediaId: 'x', caption: 'c', confirmPublish: true }],
    ['retry a Reel', 'post', '/api/v1/meta/reels/000000000000000000000000/retry'],
    ['publish a post directly', 'post', '/api/v1/publishing/organic', { planItemId: '000000000000000000000000' }],
    ['retry a post', 'post', '/api/v1/publishing/logs/000000000000000000000000/retry'],
  ];

  it.each(restricted)('only the owner and platform admin can %s, even by calling the API directly', async (_name, method, url, body) => {
    for (const who of ['manager', 'creator', 'approver', 'viewer']) {
      const res = await request(app)[method](url).set(auth(who)).send(body);
      expect(blockedByRole(res), `${who} got ${res.status} ${res.body.error?.code}`).toBe(true);
    }
    for (const who of ['owner', 'admin']) {
      // disconnect changes state, so it is only checked for the role gate
      const res = await request(app)[method](url).set(auth(who)).set('x-organization-id', orgA.toString()).send(body);
      expect(blockedByRole(res), `${who} was blocked`).toBe(false);
    }
  });

  it('a manager still sees the connection status, prepares, schedules and submits', async () => {
    expect((await request(app).get('/api/v1/meta/status').set(auth('manager'))).status).toBe(200);
    expect((await attach('manager')).status).toBe(200);
    expect((await request(app).patch(`/api/v1/plan-items/${item}`).set(auth('manager')).send({ scheduledTime: '19:00' })).status).toBe(200);
    expect((await submit('manager')).status).toBe(200);
  });

  it('a manager cannot approve their own submission; another manager, a client approver or the owner can', async () => {
    for (const other of ['manager2', 'approver', 'owner']) {
      await attach('manager');
      await submit('manager');
      const own = await decide('manager');
      expect(own.status).toBe(403);
      expect(own.body.error.code).toBe('SELF_APPROVAL');
      const list = await request(app).get('/api/v1/approvals').set(auth('manager'));
      expect(list.body.data.find((a: any) => a.status === 'PENDING').selfApprovalBlocked).toBe(true);
      expect((await decide(other)).status).toBe(200);
    }
  });

  it('the owner may approve their own submission', async () => {
    await attach('owner');
    await submit('owner');
    expect((await decide('owner')).status).toBe(200);
  });

  it('records who created, submitted, approved and scheduled a Reel', async () => {
    await attach('creator');
    await request(app).patch(`/api/v1/plan-items/${item}`).set(auth('manager2')).send({ scheduledTime: '19:00' });
    await submit('manager');
    await decide('approver');
    const res = await request(app).get('/api/v1/plan-items?month=12&year=2026').set(auth('owner'));
    const saved: any = await PlanItem.findById(item);
    expect(res.status).toBe(200);
    const people = saved.reel.people;
    expect([people.createdBy.name, people.scheduledBy.name, people.submittedBy.name, people.approvedBy.name]).toEqual(['Name creator', 'Name manager2', 'Name manager', 'Name approver']);
    const actions = (await AuditLog.find({ organizationId: orgA, resourceId: item })).map((a) => a.action).sort();
    expect(actions).toEqual(['REEL_APPROVED', 'REEL_CREATED', 'REEL_SCHEDULED', 'REEL_SUBMITTED']);
    // changing the content takes the approval, and the name on it, away
    await request(app).patch(`/api/v1/plan-items/${item}`).set(auth('manager')).send({ scheduledTime: '20:00' });
    const after: any = await PlanItem.findById(item);
    expect(after.reel.people.approvedBy).toBeUndefined();
    expect(after.reel.people.createdBy.name).toBe('Name creator');
  });

  it('another client gets nothing: not the item, not the approval, not a forged organization header', async () => {
    await attach('manager');
    await submit('manager');
    const a = await Approval.findOne({ organizationId: orgA, planItemId: item });
    for (const who of ['ownerB', 'managerB']) {
      expect((await attach(who)).status).toBe(404);
      expect((await submit(who)).status).toBe(404);
      expect((await request(app).post(`/api/v1/approvals/${a!._id}/decide`).set(auth(who)).send({ decision: 'APPROVED', notApplicable: na })).status).toBe(404);
      expect((await request(app).post('/api/v1/meta/disconnect').set(auth(who)).set('x-organization-id', orgA.toString())).status).toBe(403);
    }
    expect((await MetaConnection.findOne({ organizationId: orgA }))!.facebookPage.connected).toBe(true);
  });
});
