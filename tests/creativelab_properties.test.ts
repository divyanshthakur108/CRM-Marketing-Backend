import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { Organization } from '../src/models/Organization.js';
import { User } from '../src/models/User.js';
import { Membership } from '../src/models/Membership.js';
import { generateAccessToken } from '../src/utils/token.js';
import { CreativeLabAsset, CreativeLabProject } from '../src/modules/creativelab/model.js';
import { CreativeLabReel } from '../src/modules/creativelab/studio/model.js';
import { setAIProviderOverride } from '../src/modules/ai/providers/index.js';
import type { GenerateJsonOptions } from '../src/modules/ai/providers/provider.interface.js';
import { MockAIProvider } from './fakes/fakeAIProvider.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';

/**
 * Several properties inside one client workspace, and the walls between clients.
 * Every attempt goes through the real HTTP API, the way a changed URL or id would.
 */
const base = '/api/v1/admin/creative-lab';

/** Remembers exactly what is sent to the AI */
class Recorder extends MockAIProvider {
  public calls: Array<{ prompt: string; images: Buffer[]; feature?: string }> = [];
  public override async generateJson<T = unknown>(prompt: string, options: GenerateJsonOptions = {}): Promise<T> {
    this.calls.push({ prompt, images: (options.images || []).map((i) => i.data), feature: options.feature });
    // the facts of a property are its marker word, so what later reaches the AI can be traced back to it
    if (options.feature === 'Creative Lab project facts') return { projectName: prompt.match(/marker (\S+?)[,.]/)?.[1] ?? null } as T;
    return super.generateJson<T>(prompt, options);
  }
}

describe('Creative Lab: several properties per client', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const recorder = new Recorder();
  const keys: string[] = [];
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const picture = (color: string) => sharp({ create: { width: 320, height: 240, channels: 3, background: color } }).jpeg().toBuffer();
  const users: Record<string, { token: string; orgId: string }> = {};

  const makeClient = async (key: string) => {
    const org = await Organization.create({ name: `Client ${key} Realty`, slug: `props-${key.toLowerCase()}` });
    const user = await User.create({ email: `owner@props-${key.toLowerCase()}.test`, fullName: `Owner ${key}`, passwordHash: await bcrypt.hash('Password123!', 4) });
    await Membership.create({ organizationId: org._id, userId: user._id, role: 'org_owner', status: 'ACTIVE' });
    users[key] = { orgId: org._id.toString(), token: generateAccessToken({ userId: user._id.toString(), email: user.email, isPlatformAdmin: false, organizationId: org._id.toString(), role: 'org_owner' }) };
  };
  const property = async (key: string, name: string, info: string) => {
    const res = await request(app).post(`${base}/projects`).set(auth(users[key].token)).send({ name, infoText: info });
    expect(res.status).toBe(201);
    return res.body.data._id as string;
  };
  const upload = async (key: string, projectId: string, color: string) => {
    const res = await request(app).post(`${base}/projects/${projectId}/assets`).set(auth(users[key].token)).attach('file', await picture(color), { filename: `${color}.jpg`, contentType: 'image/jpeg' });
    expect(res.status).toBe(201);
    const asset = await CreativeLabAsset.findById(res.body.data._id);
    keys.push(asset!.key);
    return asset!;
  };
  const listed = async (key: string, status?: string) =>
    ((await request(app).get(`${base}/projects${status ? `?status=${status}` : ''}`).set(auth(users[key].token))).body.data as Array<{ _id: string; assetCount: number }>).map((p) => p._id);
  const finished = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const a = await CreativeLabAsset.findById(id);
      if (a && (a.status === 'DONE' || a.status === 'FAILED')) return a;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('analysis did not finish');
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    setAIProviderOverride(recorder);
    await makeClient('A');
    await makeClient('B');
  }, 120_000);

  afterAll(async () => {
    setAIProviderOverride(new MockAIProvider());
    for (const k of keys) await defaultStorage.delete(k).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });

  let one = '';
  let two = '';
  let foreign = '';

  it('keeps the files of two properties apart', async () => {
    one = await property('A', 'Tower One', 'Property marker ALPHA-ONE, 3 BHK in Mohali.');
    two = await property('A', 'Tower Two', 'Property marker BETA-TWO, 2 BHK in Zirakpur.');
    foreign = await property('B', 'Other client tower', 'Property marker GAMMA-OTHER.');
    await upload('A', one, '#c0392b');
    await upload('A', one, '#e67e22');
    await upload('A', two, '#2980b9');
    const get = async (id: string) => (await request(app).get(`${base}/projects/${id}`).set(auth(users.A.token))).body.data as { assets: Array<{ projectId: string }> };
    expect((await get(one)).assets).toHaveLength(2);
    expect((await get(two)).assets).toHaveLength(1);
    expect((await get(one)).assets.every((a) => a.projectId === one)).toBe(true);
    const counts = (await request(app).get(`${base}/projects`).set(auth(users.A.token))).body.data as Array<{ _id: string; assetCount: number }>;
    expect(counts.find((p) => p._id === one)?.assetCount).toBe(2);
    expect(counts.find((p) => p._id === two)?.assetCount).toBe(1);
  });

  it('sends the AI only the selected property: its details and its own picture', async () => {
    recorder.calls.length = 0;
    const a = await upload('A', one, '#8e44ad');
    const b = await upload('A', two, '#16a085');
    await finished(String(a._id));
    await finished(String(b._id));
    const photo = recorder.calls.filter((c) => c.feature === 'Creative Lab photo knowledge');
    expect(photo).toHaveLength(2);
    const sentFor = async (asset: typeof a) => {
      const mine = (await sharp(await defaultStorage.download(asset.key)).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer());
      return photo.filter((c) => c.images.some((img) => img.equals(mine)));
    };
    const forOne = await sentFor(a);
    const forTwo = await sentFor(b);
    expect(forOne).toHaveLength(1);
    expect(forTwo).toHaveLength(1);
    // one picture per request, and the details of its own property only
    expect(forOne[0].images).toHaveLength(1);
    expect(forTwo[0].images).toHaveLength(1);
    expect(forOne[0].prompt).toContain('ALPHA-ONE');
    expect(forOne[0].prompt).not.toMatch(/BETA-TWO|GAMMA-OTHER/);
    expect(forTwo[0].prompt).toContain('BETA-TWO');
    expect(forTwo[0].prompt).not.toMatch(/ALPHA-ONE|GAMMA-OTHER/);
  });

  describe('archive and restore', () => {
    it('hides an archived property from the list, shows it under "archived", and restores it', async () => {
      const res = await request(app).post(`${base}/projects/${two}/archive`).set(auth(users.A.token));
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('ARCHIVED');
      expect(await listed('A')).not.toContain(two);
      expect(await listed('A')).toContain(one);
      expect(await listed('A', 'archived')).toEqual([two]);
      expect(await listed('A', 'all')).toEqual(expect.arrayContaining([one, two]));
      expect(await request(app).post(`${base}/projects/${two}/restore`).set(auth(users.A.token))).toHaveProperty('status', 200);
      expect(await listed('A')).toContain(two);
    });

    it('deletes nothing when archiving', async () => {
      await request(app).post(`${base}/projects/${two}/archive`).set(auth(users.A.token));
      expect(await CreativeLabAsset.countDocuments({ projectId: two })).toBe(2);
      await request(app).post(`${base}/projects/${two}/restore`).set(auth(users.A.token));
    });

    it('lets an archived property be read but not changed', async () => {
      await request(app).post(`${base}/projects/${two}/archive`).set(auth(users.A.token));
      expect((await request(app).get(`${base}/projects/${two}`).set(auth(users.A.token))).status).toBe(200);
      const up = await request(app).post(`${base}/projects/${two}/assets`).set(auth(users.A.token)).attach('file', await picture('#000000'), { filename: 'x.jpg', contentType: 'image/jpeg' });
      expect(up.status).toBe(409);
      expect(up.body.error?.code ?? up.body.code).toBe('PROJECT_ARCHIVED');
      expect((await request(app).put(`${base}/projects/${two}/details`).set(auth(users.A.token)).send({ developer: 'X' })).status).toBe(409);
      expect((await request(app).post(`${base}/projects/${two}/studio/voice`).set(auth(users.A.token)).send({ lines: [{ text: 'a' }], pace: 'normal', confirmFreeRequest: true })).status).toBe(409);
      expect(await CreativeLabAsset.countDocuments({ projectId: two })).toBe(2);
      await request(app).post(`${base}/projects/${two}/restore`).set(auth(users.A.token));
    });

    it('refuses to archive a property while a video is being made for it', async () => {
      const reel = await CreativeLabReel.create({
        projectId: one, createdBy: new mongoose.Types.ObjectId(), title: 'Busy', template: 'dark-gold', status: 'RENDERING', scenes: [], captions: true, durationSeconds: 3,
      } as never);
      const res = await request(app).post(`${base}/projects/${one}/archive`).set(auth(users.A.token));
      expect(res.status).toBe(409);
      expect((await CreativeLabProject.findById(one))!.status).not.toBe('ARCHIVED');
      await reel.deleteOne();
    });
  });

  describe('details form', () => {
    it('saves typed fields with no AI request and keeps them when the text is read again', async () => {
      const before = recorder.calls.length;
      const res = await request(app).put(`${base}/projects/${one}/details`).set(auth(users.A.token)).send({
        name: 'Tower One Premium', developer: 'Acme Builders', locality: 'Sector 9', city: 'Mohali', propertyType: 'Apartments',
        configurations: ['3 BHK', ' 4 BHK ', '3 BHK'], highlights: ['Corner plots'], amenities: ['Pool', 'Gym'],
      });
      expect(res.status).toBe(200);
      expect(recorder.calls.length).toBe(before);
      const saved = (await CreativeLabProject.findById(one))!;
      expect(saved.name).toBe('Tower One Premium');
      expect(saved.brief).toMatchObject({ projectName: 'Tower One Premium', developer: 'Acme Builders', locality: 'Sector 9', city: 'Mohali', configurations: ['3 BHK', '4 BHK'], amenities: ['Pool', 'Gym'] });
      // typing the text again reads it with the AI, but what was entered by hand stays
      const again = await request(app).put(`${base}/projects/${one}`).set(auth(users.A.token)).send({ name: 'Tower One Premium', infoText: 'New text. Property marker ALPHA-ONE.' });
      expect(again.status).toBe(200);
      expect((await CreativeLabProject.findById(one))!.brief).toMatchObject({ developer: 'Acme Builders', amenities: ['Pool', 'Gym'] });
    });

    it('needs a property name', async () => {
      expect((await request(app).put(`${base}/projects/${one}/details`).set(auth(users.A.token)).send({ name: '   ' })).status).toBe(400);
    });
  });

  describe('last selected property', () => {
    it('is kept on the server, per user and client workspace', async () => {
      const put = await request(app).put(`${base}/preferences/last-property`).set(auth(users.A.token)).send({ projectId: two });
      expect(put.status).toBe(200);
      expect((await request(app).get(`${base}/preferences/last-property`).set(auth(users.A.token))).body.data.projectId).toBe(two);
      // another user of another client has their own, untouched
      expect((await request(app).get(`${base}/preferences/last-property`).set(auth(users.B.token))).body.data.projectId).toBeNull();
    });

    it('forgets a property that has been archived', async () => {
      await request(app).post(`${base}/projects/${two}/archive`).set(auth(users.A.token));
      expect((await request(app).get(`${base}/preferences/last-property`).set(auth(users.A.token))).body.data.projectId).toBeNull();
      await request(app).post(`${base}/projects/${two}/restore`).set(auth(users.A.token));
      expect((await request(app).get(`${base}/preferences/last-property`).set(auth(users.A.token))).body.data.projectId).toBe(two);
    });

    it('cannot be pointed at another client\'s property', async () => {
      const res = await request(app).put(`${base}/preferences/last-property`).set(auth(users.A.token)).send({ projectId: foreign });
      expect(res.status).toBe(404);
      expect((await request(app).get(`${base}/preferences/last-property`).set(auth(users.A.token))).body.data.projectId).toBe(two);
    });
  });

  describe('another client\'s property id', () => {
    it('is refused by every new route, and nothing changes', async () => {
      const t = users.A.token;
      const before = JSON.stringify((await CreativeLabProject.findById(foreign))!.toObject());
      const attempts = [
        request(app).put(`${base}/projects/${foreign}/details`).set(auth(t)).send({ developer: 'Hacked' }),
        request(app).post(`${base}/projects/${foreign}/archive`).set(auth(t)),
        request(app).post(`${base}/projects/${foreign}/restore`).set(auth(t)),
        request(app).get(`${base}/projects/${foreign}`).set(auth(t)),
        request(app).post(`${base}/projects/${foreign}/assets`).set(auth(t)).attach('file', await picture('#111111'), { filename: 'z.jpg', contentType: 'image/jpeg' }),
      ];
      for (const r of await Promise.all(attempts)) expect(r.status).toBe(404);
      expect(JSON.stringify((await CreativeLabProject.findById(foreign))!.toObject())).toBe(before);
      expect(await listed('A')).not.toContain(foreign);
      expect(await listed('A', 'all')).not.toContain(foreign);
    });
  });

  it('keeps a video tied to the property it was started for, whatever is selected later', async () => {
    const reel = await CreativeLabReel.create({
      projectId: one, createdBy: new mongoose.Types.ObjectId(), title: 'Started on one', template: 'dark-gold', status: 'RENDERING', scenes: [], captions: true, durationSeconds: 3,
    } as never);
    await request(app).put(`${base}/preferences/last-property`).set(auth(users.A.token)).send({ projectId: two });
    expect(String((await CreativeLabReel.findById(reel._id))!.projectId)).toBe(one);
    const mine = (await request(app).get(`${base}/projects/${two}/studio`).set(auth(users.A.token))).body.data as { reels: Array<{ _id: string }> };
    expect(mine.reels.map((r) => r._id)).not.toContain(String(reel._id));
    await reel.deleteOne();
  });
});
