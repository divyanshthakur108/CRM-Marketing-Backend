import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { generateAccessToken } from '../src/utils/token.js';
import { Organization, User, Membership, Invitation, AuditLog } from '../src/models/index.js';

describe('team management', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let orgA: mongoose.Types.ObjectId, orgB: mongoose.Types.ObjectId;
  const ids: Record<string, mongoose.Types.ObjectId> = {};
  const tokenFor = (userId: mongoose.Types.ObjectId, role: string, org = orgA, isPlatformAdmin = false) =>
    `Bearer ${generateAccessToken({ userId: userId.toString(), email: 'x@x.in', isPlatformAdmin, organizationId: org.toString(), role })}`;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  beforeEach(async () => {
    await Promise.all([Organization, User, Membership, Invitation, AuditLog].map((m) => (m as typeof User).deleteMany({})));
    orgA = (await Organization.create({ name: 'A', slug: 'a', status: 'ACTIVE' }))._id as mongoose.Types.ObjectId;
    orgB = (await Organization.create({ name: 'B', slug: 'b', status: 'ACTIVE' }))._id as mongoose.Types.ObjectId;
    const make = async (key: string, org: mongoose.Types.ObjectId, role: string, extra: object = {}) => {
      const u = await User.create({ email: `${key}@x.in`, passwordHash: 'x', fullName: key.toUpperCase(), ...extra });
      await Membership.create({ organizationId: org, userId: u._id, role, status: 'ACTIVE' });
      ids[key] = u._id as mongoose.Types.ObjectId;
    };
    await make('owner', orgA, 'OWNER'); // legacy upper-case role on purpose
    await make('manager', orgA, 'marketing_manager');
    await make('agent', orgA, 'sales_agent');
    await make('boss', orgB, 'org_owner');
    await make('root', orgA, 'platform_admin', { isPlatformAdmin: true });
  });

  const list = (auth: string) => request(app).get('/api/v1/team').set('Authorization', auth);

  describe('list', () => {
    it('shows real members with normalized roles, hides platform admins, and lists only waiting invitations', async () => {
      await Invitation.create({ organizationId: orgA, email: 'new@x.in', role: 'viewer', token: 't1', status: 'PENDING', expiresAt: new Date(Date.now() + 86400000) });
      await Invitation.create({ organizationId: orgA, email: 'old@x.in', role: 'viewer', token: 't2', status: 'PENDING', expiresAt: new Date(Date.now() - 1000) });
      await Invitation.create({ organizationId: orgA, email: 'gone@x.in', role: 'viewer', token: 't3', status: 'REVOKED', expiresAt: new Date(Date.now() + 86400000) });
      await Invitation.create({ organizationId: orgB, email: 'other@x.in', role: 'viewer', token: 't4', status: 'PENDING', expiresAt: new Date(Date.now() + 86400000) });
      const res = await list(tokenFor(ids.owner, 'org_owner'));
      expect(res.status).toBe(200);
      const { members, invitations } = res.body.data;
      expect(members.map((m: { email: string }) => m.email).sort()).toEqual(['agent@x.in', 'manager@x.in', 'owner@x.in']);
      expect(members.find((m: { email: string }) => m.email === 'owner@x.in').role).toBe('org_owner');
      expect(invitations.map((i: { email: string }) => i.email)).toEqual(['new@x.in']);
    });
    it('is for roles with members:read only; a sales agent is refused', async () => {
      expect((await list(tokenFor(ids.manager, 'marketing_manager'))).status).toBe(200);
      const res = await list(tokenFor(ids.agent, 'sales_agent'));
      expect(res.status).toBe(403);
      expect((await request(app).get('/api/v1/team')).status).toBe(401);
    });
  });

  describe('change role or access', () => {
    const patch = (auth: string, userId: mongoose.Types.ObjectId | string, body: object) =>
      request(app).patch(`/api/v1/team/members/${userId}`).set('Authorization', auth).send(body);

    it('an owner changes a role and it is recorded in the audit log', async () => {
      const res = await patch(tokenFor(ids.owner, 'org_owner'), ids.agent, { role: 'marketing_manager' });
      expect(res.status).toBe(200);
      expect(res.body.data.role).toBe('marketing_manager');
      expect((await Membership.findOne({ userId: ids.agent }))?.role).toBe('marketing_manager');
      const log = await AuditLog.findOne({ action: 'TEAM_MEMBER_UPDATED' });
      expect(log?.details).toMatchObject({ targetUserId: ids.agent.toString(), after: { role: 'marketing_manager' } });
    });
    it('refuses platform_admin and unknown roles', async () => {
      for (const role of ['platform_admin', 'god']) {
        expect((await patch(tokenFor(ids.owner, 'org_owner'), ids.agent, { role })).status).toBe(400);
      }
      expect((await patch(tokenFor(ids.owner, 'org_owner'), ids.agent, {})).status).toBe(400);
    });
    it('a manager (no members:manage) cannot change anyone', async () => {
      expect((await patch(tokenFor(ids.manager, 'marketing_manager'), ids.agent, { role: 'viewer' })).status).toBe(403);
    });
    it('nobody can change their own role or access', async () => {
      const res = await patch(tokenFor(ids.owner, 'org_owner'), ids.owner, { role: 'viewer' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('CANNOT_CHANGE_SELF');
    });
    it('cannot touch a member of another organization, or a platform admin', async () => {
      expect((await patch(tokenFor(ids.owner, 'org_owner'), ids.boss, { role: 'viewer' })).status).toBe(404);
      expect((await patch(tokenFor(ids.owner, 'org_owner'), ids.root, { status: 'INACTIVE' })).status).toBe(404);
      expect((await Membership.findOne({ userId: ids.boss }))?.role).toBe('org_owner');
    });
    it('the organization keeps its last active owner (a platform admin cannot strand it either)', async () => {
      const admin = `Bearer ${generateAccessToken({ userId: ids.root.toString(), email: 'root@x.in', isPlatformAdmin: true })}`;
      const call = (body: object) => request(app).patch(`/api/v1/team/members/${ids.owner}`).set('Authorization', admin).set('x-organization-id', orgA.toString()).send(body);
      for (const body of [{ role: 'viewer' }, { status: 'INACTIVE' }]) {
        const res = await call(body);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('LAST_OWNER');
      }
      // with a second owner the first can be demoted
      await Membership.updateOne({ userId: ids.manager }, { role: 'org_owner' });
      expect((await call({ role: 'viewer' })).status).toBe(200);
    });
    it('a deactivated member is locked out at once, and can be reactivated', async () => {
      const agentAuth = tokenFor(ids.agent, 'sales_agent');
      expect((await request(app).get('/api/v1/leads').set('Authorization', agentAuth)).status).toBe(200);
      expect((await patch(tokenFor(ids.owner, 'org_owner'), ids.agent, { status: 'INACTIVE' })).status).toBe(200);
      expect((await request(app).get('/api/v1/leads').set('Authorization', agentAuth)).status).toBe(403);
      expect((await patch(tokenFor(ids.owner, 'org_owner'), ids.agent, { status: 'ACTIVE' })).status).toBe(200);
      expect((await request(app).get('/api/v1/leads').set('Authorization', agentAuth)).status).toBe(200);
    });
  });

  describe('invitations', () => {
    it('platform_admin cannot be invited; a sales agent can, and the invitation then appears in the list', async () => {
      const auth = tokenFor(ids.owner, 'org_owner');
      expect((await request(app).post('/api/v1/auth/invite').set('Authorization', auth).send({ email: 'p@x.in', role: 'platform_admin' })).status).toBe(400);
      const ok = await request(app).post('/api/v1/auth/invite').set('Authorization', auth).send({ email: 'new.agent@x.in', role: 'sales_agent' });
      expect(ok.status).toBe(201);
      expect(ok.body.data.inviteLink).toContain('inviteToken=');
      const { invitations } = (await list(auth)).body.data;
      expect(invitations).toHaveLength(1);
      expect(invitations[0]).toMatchObject({ email: 'new.agent@x.in', role: 'sales_agent' });
    });
    it('the invited person accepts with the link token, joins with the invited role, and shows up as a member', async () => {
      const auth = tokenFor(ids.owner, 'org_owner');
      const invite = await request(app).post('/api/v1/auth/invite').set('Authorization', auth).send({ email: 'joiner@x.in', role: 'viewer' });
      const token = new URL(invite.body.data.inviteLink).searchParams.get('inviteToken')!;
      const accepted = await request(app).post('/api/v1/auth/accept-invite').send({ token, name: 'Joiner', password: 'Passw0rd-new' });
      expect(accepted.status).toBe(200);
      const { members, invitations } = (await list(auth)).body.data;
      expect(members.find((m: { email: string }) => m.email === 'joiner@x.in')).toMatchObject({ role: 'viewer', status: 'ACTIVE' });
      expect(invitations).toHaveLength(0);
    });
    it('revoking stops the invitation from being accepted', async () => {
      const auth = tokenFor(ids.owner, 'org_owner');
      const invite = await request(app).post('/api/v1/auth/invite').set('Authorization', auth).send({ email: 'late@x.in', role: 'viewer' });
      const token = new URL(invite.body.data.inviteLink).searchParams.get('inviteToken')!;
      const id = invite.body.data.id;
      expect((await request(app).delete(`/api/v1/team/invitations/${id}`).set('Authorization', auth)).status).toBe(200);
      expect((await list(auth)).body.data.invitations).toHaveLength(0);
      expect((await request(app).post('/api/v1/auth/accept-invite').send({ token, name: 'Late', password: 'Passw0rd-new' })).status).toBe(400);
    });
    it('cannot revoke another organization\'s invitation, and a manager cannot revoke at all', async () => {
      const inv = await Invitation.create({ organizationId: orgB, email: 'b@x.in', role: 'viewer', token: crypto.randomBytes(8).toString('hex'), status: 'PENDING', expiresAt: new Date(Date.now() + 86400000) });
      expect((await request(app).delete(`/api/v1/team/invitations/${inv._id}`).set('Authorization', tokenFor(ids.owner, 'org_owner'))).status).toBe(404);
      expect((await request(app).delete(`/api/v1/team/invitations/${inv._id}`).set('Authorization', tokenFor(ids.manager, 'marketing_manager'))).status).toBe(403);
      expect((await Invitation.findById(inv._id))?.status).toBe('PENDING');
    });
  });
});
