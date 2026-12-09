import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, RefreshToken } from '../src/models/index.js';
import { isOrganizationBlocked, isUserBlocked } from '../src/utils/accountStatus.js';

describe('status rules', () => {
  it('blocks suspended/disabled organizations in any casing, and only disabled users', () => {
    for (const s of ['DISABLED', 'disabled', 'SUSPENDED', 'Suspended']) expect(isOrganizationBlocked(s)).toBe(true);
    for (const s of ['ACTIVE', 'active', 'TRIAL', undefined, null]) expect(isOrganizationBlocked(s)).toBe(false);
    expect(isUserBlocked('disabled')).toBe(true);
    for (const s of ['active', 'invited', undefined]) expect(isUserBlocked(s)).toBe(false);
  });
});

describe('a disabled user or suspended organization loses access immediately', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let org: mongoose.Types.ObjectId;
  let userId: mongoose.Types.ObjectId;
  const EMAIL = 'agent@org.in';
  const PASSWORD = 'Passw0rd-ok';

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
    await Promise.all([Organization.deleteMany({}), User.deleteMany({}), Membership.deleteMany({}), RefreshToken.deleteMany({})]);
    org = (await Organization.create({ name: 'Org', slug: 'org', status: 'ACTIVE' }))._id as mongoose.Types.ObjectId;
    const u = await User.create({ email: EMAIL, passwordHash: await bcrypt.hash(PASSWORD, 10), fullName: 'Agent', status: 'active' });
    userId = u._id as mongoose.Types.ObjectId;
    await Membership.create({ organizationId: org, userId, role: 'org_owner', status: 'ACTIVE' });
  });

  const login = async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: EMAIL, password: PASSWORD });
    expect(res.status).toBe(200);
    return { auth: `Bearer ${res.body.data.accessToken}`, cookie: res.headers['set-cookie'] as unknown as string[] };
  };
  const leads = (auth: string) => request(app).get('/api/v1/leads').set('Authorization', auth);

  it('works while the account and organization are active', async () => {
    const { auth } = await login();
    expect((await leads(auth)).status).toBe(200);
  });

  it('an already-issued access token stops working the moment the organization is suspended', async () => {
    const { auth } = await login();
    await Organization.updateOne({ _id: org }, { status: 'SUSPENDED' });
    const res = await leads(auth);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ORGANIZATION_DISABLED');
  });

  it('an already-issued access token stops working the moment the user is disabled', async () => {
    const { auth } = await login();
    await User.updateOne({ _id: userId }, { status: 'disabled' });
    const res = await leads(auth);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('works again when the organization is reactivated', async () => {
    const { auth } = await login();
    await Organization.updateOne({ _id: org }, { status: 'SUSPENDED' });
    expect((await leads(auth)).status).toBe(403);
    await Organization.updateOne({ _id: org }, { status: 'ACTIVE' });
    expect((await leads(auth)).status).toBe(200);
  });

  it('refresh is refused for a suspended organization and ends all of that user\'s sessions', async () => {
    const { cookie } = await login();
    await Organization.updateOne({ _id: org }, { status: 'SUSPENDED' });
    const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie).send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ORGANIZATION_DISABLED');
    expect(await RefreshToken.countDocuments({ userId, isRevoked: false })).toBe(0);
  });

  it('refresh is refused for a disabled user', async () => {
    const { cookie } = await login();
    await User.updateOne({ _id: userId }, { status: 'disabled' });
    const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie).send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('a platform admin can still use a suspended organization (support access)', async () => {
    const admin = await User.create({ email: 'root@realcrm.in', passwordHash: await bcrypt.hash(PASSWORD, 10), fullName: 'Root', isPlatformAdmin: true });
    await Membership.create({ organizationId: org, userId: admin._id, role: 'platform_admin', status: 'ACTIVE' });
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'root@realcrm.in', password: PASSWORD });
    expect(res.status).toBe(200);
    await Organization.updateOne({ _id: org }, { status: 'SUSPENDED' });
    const call = await request(app).get('/api/v1/leads').set('Authorization', `Bearer ${res.body.data.accessToken}`).set('x-organization-id', org.toString());
    expect(call.status).toBe(200);
  });
});
