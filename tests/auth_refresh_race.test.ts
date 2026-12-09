import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { Express } from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization, User, Membership, RefreshToken } from '../src/models/index.js';
import { initAllIndexes } from '../src/models/initIndexes.js';

describe('refresh: parallel requests are not a reuse attack', () => {
  let app: Express;
  let mongod: MongoMemoryServer;
  let cookie: string;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await initAllIndexes();
    app = createApp();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Organization.deleteMany({}), Membership.deleteMany({}), RefreshToken.deleteMany({})]);
    const org = await Organization.create({ name: 'Apex', slug: 'apex' });
    const user = await User.create({ email: 'o@apex.in', fullName: 'Owner', passwordHash: await bcrypt.hash('Password123!', 10) });
    await Membership.create({ organizationId: org._id, userId: user._id, role: 'org_owner', status: 'ACTIVE' });
    const login = await request(app).post('/api/v1/auth/login').send({ email: 'o@apex.in', password: 'Password123!' });
    cookie = (login.headers['set-cookie'][0] as string).split(';')[0];
  });

  const refresh = (c = cookie) => request(app).post('/api/v1/auth/refresh').set('Cookie', [c]);

  it('two refreshes sent at the same time with the same token both succeed and the user stays signed in', async () => {
    const [a, b] = await Promise.all([refresh(), refresh()]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    // nothing was revoked beyond the replaced token: the newest session still refreshes
    const newest = (b.headers['set-cookie'][0] as string).split(';')[0];
    expect((await refresh(newest)).status).toBe(200);
    expect(await RefreshToken.countDocuments({ isRevoked: false })).toBeGreaterThan(0);
  });

  it('a second use a few seconds later (still inside the window) is accepted and revokes nothing', async () => {
    expect((await refresh()).status).toBe(200);
    expect((await refresh()).status).toBe(200);
    expect(await RefreshToken.countDocuments({ isRevoked: false })).toBeGreaterThan(0);
  });

  it('reuse after the window is still an attack: 401 and every session is revoked', async () => {
    const first = await refresh();
    expect(first.status).toBe(200);
    const live = (first.headers['set-cookie'][0] as string).split(';')[0];

    await RefreshToken.updateMany({ isRevoked: true }, { $set: { rotatedAt: new Date(Date.now() - 31_000) } });
    const replay = await refresh();
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('INVALID_REFRESH_TOKEN');

    expect(await RefreshToken.countDocuments({ isRevoked: false })).toBe(0);
    expect((await refresh(live)).status).toBe(401);
  });

  it('a token revoked by logout (not by rotation) never gets the grace window', async () => {
    await request(app).post('/api/v1/auth/logout').set('Cookie', [cookie]);
    const res = await refresh();
    expect(res.status).toBe(401);
  });
});
