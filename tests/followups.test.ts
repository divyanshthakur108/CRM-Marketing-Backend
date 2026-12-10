import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { generateAccessToken } from '../src/utils/token.js';
import { Organization, User, Membership, Lead, FollowUp } from '../src/models/index.js';

type Id = mongoose.Types.ObjectId;

describe('follow-ups', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let orgA: Id, orgB: Id, leadA: Id, leadB: Id;
  const ids: Record<string, Id> = {};
  const roles: Record<string, string> = { owner: 'org_owner', agent: 'sales_agent', other: 'sales_agent', viewer: 'viewer', creative: 'creative_contributor', boss: 'org_owner' };

  const as = (who: string) => {
    const org = who === 'boss' ? orgB : orgA;
    return `Bearer ${generateAccessToken({ userId: ids[who].toString(), email: `${who}@x.in`, isPlatformAdmin: false, organizationId: org.toString(), role: roles[who] })}`;
  };
  const create = (who: string, body: object = {}) =>
    request(app).post('/api/v1/follow-ups').set('Authorization', as(who)).send({ leadId: leadA.toString(), title: 'Call back', dueAt: '2027-01-05T10:00:00.000Z', ...body });
  const list = (who: string, query: object = {}) => request(app).get('/api/v1/follow-ups').query(query).set('Authorization', as(who));
  const patch = (who: string, id: string, body: object) => request(app).patch(`/api/v1/follow-ups/${id}`).set('Authorization', as(who)).send(body);

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
  }, 120000);
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  beforeEach(async () => {
    await Promise.all([Organization, User, Membership, Lead, FollowUp].map((m) => (m as typeof User).deleteMany({})));
    orgA = (await Organization.create({ name: 'A', slug: 'a', status: 'ACTIVE' }))._id as Id;
    orgB = (await Organization.create({ name: 'B', slug: 'b', status: 'ACTIVE' }))._id as Id;
    for (const who of Object.keys(roles)) {
      const u = await User.create({ email: `${who}@x.in`, passwordHash: 'x', fullName: who.toUpperCase() });
      ids[who] = u._id as Id;
      await Membership.create({ organizationId: who === 'boss' ? orgB : orgA, userId: u._id, role: roles[who], status: 'ACTIVE' });
    }
    leadA = (await Lead.create({ organizationId: orgA, dedupeKey: 'phone:1', name: 'Asha', phone: '1' }))._id as Id;
    leadB = (await Lead.create({ organizationId: orgB, dedupeKey: 'phone:2', name: 'Other', phone: '2' }))._id as Id;
  });

  it('creates a follow-up assigned to yourself, with the lead details', async () => {
    const res = await create('agent');
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ leadName: 'Asha', leadPhone: '1', title: 'Call back', status: 'OPEN', assignedName: 'AGENT' });
  });

  it('rejects an empty title, a bad date and a missing lead', async () => {
    expect((await create('agent', { title: '  ' })).status).toBe(400);
    expect((await create('agent', { dueAt: 'soon' })).status).toBe(400);
    expect((await create('agent', { leadId: new mongoose.Types.ObjectId().toString() })).status).toBe(404);
  });

  it('cannot use another organization\'s lead, and cannot see or change its follow-ups', async () => {
    expect((await create('owner', { leadId: leadB.toString() })).status).toBe(404);
    const mine = (await create('owner')).body.data.id;
    expect((await list('boss')).body.data).toEqual([]);
    expect((await patch('boss', mine, { status: 'DONE' })).status).toBe(404);
  });

  it('an owner can assign to a team member, but not to someone outside the team', async () => {
    expect((await create('owner', { assignedTo: ids.agent.toString() })).body.data.assignedName).toBe('AGENT');
    const outside = await create('owner', { assignedTo: ids.boss.toString() });
    expect(outside.status).toBe(400);
    expect(outside.body.error.code).toBe('ASSIGNEE_NOT_IN_TEAM');
  });

  it('a sales agent sees only their own and cannot give work to others', async () => {
    await create('owner', { title: 'for agent', assignedTo: ids.agent.toString() });
    const hidden = (await create('owner', { title: 'for other', assignedTo: ids.other.toString() })).body.data.id;
    expect((await list('agent')).body.data.map((f: { title: string }) => f.title)).toEqual(['for agent']);
    expect((await patch('agent', hidden, { status: 'DONE' })).status).toBe(404);
    expect((await create('agent', { assignedTo: ids.other.toString() })).status).toBe(403);
    expect((await list('owner')).body.data).toHaveLength(2);
  });

  it('lists open follow-ups soonest first', async () => {
    await create('owner', { title: 'later', dueAt: '2027-03-01T10:00:00Z' });
    await create('owner', { title: 'sooner', dueAt: '2027-01-01T10:00:00Z' });
    expect((await list('owner')).body.data.map((f: { title: string }) => f.title)).toEqual(['sooner', 'later']);
  });

  it('marking done records the outcome and the last contact date; reopening clears the completion', async () => {
    const id = (await create('agent')).body.data.id;
    const done = await patch('agent', id, { status: 'DONE', outcome: 'Wants a visit' });
    expect(done.body.data).toMatchObject({ status: 'DONE', outcome: 'Wants a visit' });
    expect(done.body.data.completedAt).toBeTruthy();
    expect((await Lead.findById(leadA))?.lastContactedAt).toBeInstanceOf(Date);
    expect((await list('agent')).body.data).toHaveLength(0);
    expect((await list('agent', { status: 'DONE' })).body.data).toHaveLength(1);
    expect((await patch('agent', id, { status: 'OPEN' })).body.data.completedAt).toBeUndefined();
  });

  it('can be filtered by lead', async () => {
    await create('owner');
    expect((await list('owner', { leadId: leadA.toString() })).body.data).toHaveLength(1);
    expect((await list('owner', { leadId: leadB.toString() })).body.data).toHaveLength(0);
  });

  it('viewers can read but not write; roles without leads access get nothing', async () => {
    const id = (await create('owner')).body.data.id;
    expect((await list('viewer')).body.data).toHaveLength(1);
    expect((await create('viewer')).status).toBe(403);
    expect((await patch('viewer', id, { status: 'DONE' })).status).toBe(403);
    expect((await list('creative')).status).toBe(403);
    expect((await request(app).get('/api/v1/follow-ups')).status).toBe(401);
  });
});
