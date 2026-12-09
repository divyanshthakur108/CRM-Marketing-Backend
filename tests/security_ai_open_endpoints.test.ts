import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { generateAccessToken } from '../src/utils/token.js';
import { Organization, User, Membership } from '../src/models/index.js';
import { aiModuleService } from '../src/modules/ai/service.js';
import { vi } from 'vitest';

describe('paid AI preview endpoints are no longer public', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let viewerAuth = '';
  let ownerAuth = '';
  const imageBody = { prompt: 'Sea-facing balcony at sunset', aspectRatio: '4:5', projectName: 'The Palm' };
  const copyBody = { projectName: 'The Palm', category: 'Apartment', location: 'Mumbai', language: 'English' };

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
    const org = await Organization.create({ name: 'Org', slug: 'org', status: 'ACTIVE' });
    const make = async (email: string, role: string) => {
      const u = await User.create({ email, passwordHash: 'x', fullName: email });
      await Membership.create({ organizationId: org._id, userId: u._id, role, status: 'ACTIVE' });
      return `Bearer ${generateAccessToken({ userId: u._id.toString(), email, isPlatformAdmin: false, organizationId: org._id.toString(), role })}`;
    };
    viewerAuth = await make('v@x.in', 'viewer');
    ownerAuth = await make('o@x.in', 'org_owner');
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await mongoose.disconnect();
    await mongo.stop();
  });

  it('refuses anonymous callers (401) and never reaches the AI provider', async () => {
    const image = vi.spyOn(aiModuleService, 'generateImage');
    const copy = vi.spyOn(aiModuleService, 'generateCopy');
    expect((await request(app).post('/api/v1/ai/generate-image').send(imageBody)).status).toBe(401);
    expect((await request(app).post('/api/v1/ai/generate-copy').send(copyBody)).status).toBe(401);
    // a body that names an organization does not help an anonymous caller either
    expect((await request(app).post('/api/v1/ai/generate-image').send({ ...imageBody, organizationId: new mongoose.Types.ObjectId().toString() })).status).toBe(401);
    expect(image).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
  });

  it('refuses a signed-in viewer, who lacks creatives:create (403)', async () => {
    const spy = vi.spyOn(aiModuleService, 'generateImage');
    const res = await request(app).post('/api/v1/ai/generate-image').set('Authorization', viewerAuth).send(imageBody);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');
    expect((await request(app).post('/api/v1/ai/generate-copy').set('Authorization', viewerAuth).send(copyBody)).status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it('lets an owner through, and the organization comes from their membership', async () => {
    const spy = vi.spyOn(aiModuleService, 'generateImage').mockResolvedValue({ url: 'u', key: 'k', prompt: imageBody.prompt } as never);
    const res = await request(app).post('/api/v1/ai/generate-image').set('Authorization', ownerAuth).send(imageBody);
    expect(res.status).toBe(200);
    const used = spy.mock.calls[0][0] as { organizationId?: string };
    const owner = await Membership.findOne({ role: 'org_owner' });
    expect(used.organizationId).toBe(owner!.organizationId.toString());
  });

  it('an owner who names ANOTHER organization in the body is denied, and nothing is generated', async () => {
    const spy = vi.spyOn(aiModuleService, 'generateImage');
    spy.mockClear();
    const res = await request(app)
      .post('/api/v1/ai/generate-image')
      .set('Authorization', ownerAuth)
      .send({ ...imageBody, organizationId: new mongoose.Types.ObjectId().toString() });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('TENANT_ACCESS_DENIED');
    expect(spy).not.toHaveBeenCalled();
  });
});
