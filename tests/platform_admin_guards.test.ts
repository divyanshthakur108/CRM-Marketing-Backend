import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization } from '../src/models/Organization.js';
import { User } from '../src/models/User.js';
import { Membership } from '../src/models/Membership.js';
import { generateAccessToken } from '../src/utils/token.js';
import { initAllIndexes } from '../src/models/initIndexes.js';

describe('Platform-administrator-only routes', () => {
  let app: ReturnType<typeof createApp>;
  let mongod: MongoMemoryServer;
  let ownerToken: string;
  let viewerToken: string;
  let adminToken: string;

  const token = (user: { _id: unknown; email: string }, orgId: string | undefined, role: string | undefined, isPlatformAdmin: boolean) =>
    generateAccessToken({ userId: String(user._id), email: user.email, isPlatformAdmin, organizationId: orgId, role });

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
    const passwordHash = await bcrypt.hash('Password123!', 10);
    const org = await Organization.create({ name: 'Guard Test Realty', slug: 'guard-test' });
    const owner = await User.create({ email: 'owner@guard.test', fullName: 'Owner', passwordHash });
    const viewer = await User.create({ email: 'viewer@guard.test', fullName: 'Viewer', passwordHash });
    const admin = await User.create({ email: 'admin@guard.test', fullName: 'Admin', passwordHash, isPlatformAdmin: true });
    await Membership.create({ organizationId: org._id, userId: owner._id, role: 'org_owner', status: 'ACTIVE' });
    await Membership.create({ organizationId: org._id, userId: viewer._id, role: 'viewer', status: 'ACTIVE' });
    ownerToken = token(owner, String(org._id), 'org_owner', false);
    viewerToken = token(viewer, String(org._id), 'viewer', false);
    adminToken = token(admin, undefined, undefined, true);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  it('the scheduler that works for every client cannot be started by a client user or a viewer', async () => {
    for (const t of [ownerToken, viewerToken]) {
      const res = await request(app).post('/api/v1/ai/scheduler/trigger').set('Authorization', `Bearer ${t}`).send({});
      expect(res.status).toBe(403);
      expect(res.body.error?.code ?? res.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    }
    expect((await request(app).post('/api/v1/ai/scheduler/trigger').send({})).status).toBe(401);
  });

  it('a platform administrator can still start the scheduler', async () => {
    const res = await request(app).post('/api/v1/ai/scheduler/trigger').set('Authorization', `Bearer ${adminToken}`).send({});
    expect(res.status).toBe(200);
  });

  it('organization admin routes answer 403 before looking at the input', async () => {
    // an empty body would be a 400 validation error if the role were checked second
    const create = await request(app).post('/api/v1/admin/organizations').set('Authorization', `Bearer ${ownerToken}`).send({});
    expect(create.status).toBe(403);
    const status = await request(app)
      .patch('/api/v1/admin/organizations/000000000000000000000001/status')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({});
    expect(status.status).toBe(403);
    const list = await request(app).get('/api/v1/admin/organizations').set('Authorization', `Bearer ${ownerToken}`);
    expect(list.status).toBe(403);
  });

  it('a client user with a valid request still cannot create an organization', async () => {
    const res = await request(app)
      .post('/api/v1/admin/organizations')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Sneaky Realty', slug: 'sneaky', ownerEmail: 'sneaky@example.test', ownerName: 'Sneaky' });
    expect(res.status).toBe(403);
    expect(await Organization.countDocuments({ slug: 'sneaky' })).toBe(0);
  });
});
