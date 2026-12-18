import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, Invitation } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';
import { hashToken } from '../src/utils/token.js';

/** Regression tests: an invitation link must never give its holder access to an account that already exists */
describe('invitation security', () => {
  let mongo: MongoMemoryServer;
  const app = createApp();
  const PASSWORD = 'Password123!';
  let orgA: Types.ObjectId, orgB: Types.ObjectId;
  let ownerA = '', ownerB = '';

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await initAllIndexes();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const person = async (email: string, org: Types.ObjectId, role: string, extra: object = {}) => {
    const u = await User.create({ email, passwordHash: await bcrypt.hash(PASSWORD, 10), fullName: email, ...extra });
    await Membership.create({ organizationId: org, userId: u._id, role, status: 'ACTIVE' });
    return u;
  };
  const login = async (email: string, password = PASSWORD) => request(app).post('/api/v1/auth/login').send({ email, password });
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeEach(async () => {
    await Promise.all([Organization, User, Membership, Invitation].map((m) => (m as typeof User).deleteMany({})));
    orgA = (await Organization.create({ name: 'A', slug: 'a' }))._id as Types.ObjectId;
    orgB = (await Organization.create({ name: 'B', slug: 'b' }))._id as Types.ObjectId;
    await person('root@x.test', orgA, 'platform_admin', { isPlatformAdmin: true });
    await person('owner@a.test', orgA, 'org_owner');
    await person('owner@b.test', orgB, 'org_owner');
    ownerA = (await login('owner@a.test')).body.data.accessToken;
    ownerB = (await login('owner@b.test')).body.data.accessToken;
  });

  const invite = async (token: string, email: string, role = 'viewer') => {
    const res = await request(app).post('/api/v1/auth/invite').set(auth(token)).send({ email, role });
    expect(res.status).toBe(201);
    return { id: res.body.data.id as string, token: new URL(res.body.data.inviteLink).searchParams.get('inviteToken')! };
  };
  const accept = (body: object) => request(app).post('/api/v1/auth/accept-invite').send(body);
  const setPassword = (token: string, password = 'Attacker123!') => request(app).post(`/api/v1/auth/invitations/${token}/accept`).send({ password });
  const passwordStillWorks = async (email: string) => expect((await login(email)).status).toBe(200);
  const noSession = (res: request.Response) => {
    expect(res.body.data?.accessToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  };
  const memberOf = (email: string, org: Types.ObjectId) => User.findOne({ email }).then((u) => Membership.findOne({ userId: u!._id, organizationId: org }));

  describe('an existing account', () => {
    it('cannot be entered with the invite link alone, or with a wrong password', async () => {
      const { token } = await invite(ownerB, 'owner@a.test');
      for (const body of [{ token }, { token, password: 'Wrong-pass-1', name: 'Xy' }]) {
        const res = await accept(body);
        expect(res.status).toBe(401);
        noSession(res);
      }
      expect(await memberOf('owner@a.test', orgB)).toBeNull();
    });
    it('joins the inviting organization with its own password, once', async () => {
      const { token } = await invite(ownerB, 'owner@a.test', 'client_approver');
      expect((await accept({ token, password: PASSWORD })).status).toBe(200);
      expect((await memberOf('owner@a.test', orgB))!.role).toBe('client_approver');
      expect((await memberOf('owner@a.test', orgA))!.role).toBe('org_owner');
      expect((await accept({ token, password: PASSWORD })).status).toBe(400);
    });
    it('keeps its password: the set-password endpoint refuses a team invite', async () => {
      const { token } = await invite(ownerB, 'owner@a.test');
      const res = await setPassword(token);
      expect(res.status).toBe(400);
      noSession(res);
      await passwordStillWorks('owner@a.test');
    });
    it('keeps its password even if an admin-style invitation exists for an active account', async () => {
      const raw = crypto.randomBytes(32).toString('hex');
      await Invitation.create({ organizationId: orgA, email: 'owner@a.test', role: 'org_owner', token: hashToken(raw), tokenHash: hashToken(raw), status: 'PENDING', expiresAt: new Date(Date.now() + 3600000) });
      expect((await setPassword(raw)).status).toBe(400);
      await passwordStillWorks('owner@a.test');
    });
    it('a disabled account cannot accept', async () => {
      const { token } = await invite(ownerB, 'owner@a.test');
      await User.updateOne({ email: 'owner@a.test' }, { status: 'disabled' });
      const res = await accept({ token, password: PASSWORD });
      expect(res.status).toBe(403);
      noSession(res);
    });
  });

  describe('platform administrator', () => {
    it('can never be joined or signed into through an invitation, even with its password', async () => {
      const { token } = await invite(ownerB, 'root@x.test');
      for (const body of [{ token }, { token, password: PASSWORD }]) {
        const res = await accept(body);
        expect(res.status).toBeGreaterThanOrEqual(400);
        noSession(res);
      }
      expect((await setPassword(token)).status).toBe(400);
      expect(await memberOf('root@x.test', orgB)).toBeNull();
      await passwordStillWorks('root@x.test');
    });
  });

  describe('the token', () => {
    it('is stored only as a hash', async () => {
      const { token, id } = await invite(ownerA, 'new@a.test');
      const stored = (await Invitation.findById(id))!;
      expect(stored.token).not.toBe(token);
      expect(stored.token).toBe(hashToken(token));
    });
    it('expires', async () => {
      const { token, id } = await invite(ownerA, 'new@a.test');
      await Invitation.updateOne({ _id: id }, { expiresAt: new Date(Date.now() - 1000) });
      expect((await accept({ token, name: 'New', password: PASSWORD })).status).toBe(400);
    });
    it('works once even when used twice at the same moment', async () => {
      const { token } = await invite(ownerA, 'new@a.test');
      const results = await Promise.all([accept({ token, name: 'New', password: PASSWORD }), accept({ token, name: 'New', password: PASSWORD })]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    });
    it('joins only the organization that issued it', async () => {
      const { token } = await invite(ownerA, 'new@a.test');
      const res = await accept({ token, name: 'New', password: PASSWORD, organizationId: orgB.toString() }).set('x-organization-id', orgB.toString());
      expect(res.status).toBe(200);
      expect(await memberOf('new@a.test', orgA)).not.toBeNull();
      expect(await memberOf('new@a.test', orgB)).toBeNull();
    });
    it('is replaced by a newer invitation to the same person', async () => {
      const first = await invite(ownerA, 'new@a.test', 'org_owner');
      const second = await invite(ownerA, 'new@a.test', 'viewer');
      expect((await accept({ token: first.token, name: 'New', password: PASSWORD })).status).toBe(400);
      expect((await accept({ token: second.token, name: 'New', password: PASSWORD })).status).toBe(200);
    });
    it('cannot bring back a member who was switched off afterwards', async () => {
      const u = await person('staff@a.test', orgA, 'viewer');
      await Membership.updateOne({ userId: u._id }, { status: 'INACTIVE' });
      const { token } = await invite(ownerA, 'staff@a.test');
      expect((await request(app).patch(`/api/v1/team/members/${u._id}`).set(auth(ownerA)).send({ status: 'INACTIVE' })).status).toBe(200);
      expect((await accept({ token, password: PASSWORD })).status).toBe(400);
    });
    it('a new person still needs a strong password', async () => {
      const { token } = await invite(ownerA, 'new@a.test');
      expect((await accept({ token, name: 'New', password: 'weak' })).status).toBe(400);
      expect((await accept({ token, name: 'New', password: PASSWORD })).status).toBe(200);
    });
  });

  describe('roles and client isolation', () => {
    it('only an owner can invite; a manager cannot invite, change roles or make an owner', async () => {
      const manager = await person('manager@a.test', orgA, 'marketing_manager');
      const t = (await login('manager@a.test')).body.data.accessToken;
      expect((await request(app).post('/api/v1/auth/invite').set(auth(t)).send({ email: 'n@a.test', role: 'viewer' })).status).toBe(403);
      expect((await request(app).patch(`/api/v1/team/members/${manager._id}`).set(auth(t)).send({ role: 'org_owner' })).status).toBe(403);
    });
    it('an owner cannot invite into, list, or change another organization', async () => {
      const other = { ...auth(ownerB), 'x-organization-id': orgA.toString() };
      expect((await request(app).post('/api/v1/auth/invite').set(other).send({ email: 'n@a.test', role: 'org_owner' })).status).toBe(403);
      expect((await request(app).get('/api/v1/team').set(other)).status).toBe(403);
      const a = (await User.findOne({ email: 'owner@a.test' }))!;
      expect((await request(app).patch(`/api/v1/team/members/${a._id}`).set(auth(ownerB)).send({ role: 'viewer' })).status).toBe(404);
    });
  });
});
