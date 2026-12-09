import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { generateAccessToken } from '../src/utils/token.js';

const ID = new mongoose.Types.ObjectId().toString();
const KEY = 'video-lab/library/11111111-1111-1111-1111-111111111111.mp3';

describe('music library endpoints are for platform admins only', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const admin = () => `Bearer ${generateAccessToken({ userId: ID, email: 'a@x.in', isPlatformAdmin: true })}`;
  const clientUser = () => `Bearer ${generateAccessToken({ userId: ID, email: 'c@x.in', isPlatformAdmin: false, organizationId: ID, role: 'OWNER' })}`;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const body = { key: KEY, title: 'T', licence: { source: 'S', type: 'CC0' } };

  it('refuses requests with no sign-in (401)', async () => {
    expect((await request(app).get('/api/v1/admin/video-lab/music-library')).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/video-lab/music-library').send(body)).status).toBe(401);
    expect((await request(app).delete(`/api/v1/admin/video-lab/music-library/${ID}`)).status).toBe(401);
  });

  it('refuses a signed-in client user on GET, POST and DELETE (403 PLATFORM_ADMIN_REQUIRED)', async () => {
    const calls = [
      request(app).get('/api/v1/admin/video-lab/music-library'),
      request(app).post('/api/v1/admin/video-lab/music-library').send(body),
      request(app).delete(`/api/v1/admin/video-lab/music-library/${ID}`),
    ];
    for (const call of calls) {
      const res = await call.set('Authorization', clientUser());
      expect(res.status).toBe(403);
      expect(res.body.error?.code ?? res.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    }
  });

  it('lets a platform admin in: the library starts empty, and unknown ids are 404', async () => {
    const list = await request(app).get('/api/v1/admin/video-lab/music-library').set('Authorization', admin());
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([]);
    expect((await request(app).delete(`/api/v1/admin/video-lab/music-library/${ID}`).set('Authorization', admin())).status).toBe(404);
  });

  it('requires a licence when registering (400)', async () => {
    const res = await request(app)
      .post('/api/v1/admin/video-lab/music-library')
      .set('Authorization', admin())
      .send({ key: KEY, title: 'T' });
    expect(res.status).toBe(400);
  });
});
