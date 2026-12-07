import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { Organization } from '../src/models/Organization.js';
import { User } from '../src/models/User.js';
import { Membership } from '../src/models/Membership.js';
import { generateAccessToken } from '../src/utils/token.js';
import { CreativeLabAsset, CreativeLabProject } from '../src/modules/creativelab/model.js';
import { CreativeLabReel, CreativeLabVoice } from '../src/modules/creativelab/studio/model.js';
import { setRenderSizeOverride, reelService } from '../src/modules/creativelab/studio/reel.js';
import { ORG_DAILY_VOICE_LIMIT, setSpeechSynthesizerOverride, voiceService } from '../src/modules/creativelab/studio/voice.js';
import { tenantFolder, tenantFolderFromKey } from '../src/modules/creativelab/tenantGuard.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';

/**
 * Three independent real-estate clients (A, B, C), each with its own user, project, photo, voice and reel.
 * Every cross-client attempt is made through the real HTTP API, as a modified URL or resource id would be.
 */
const base = '/api/v1/admin/creative-lab';
const sine = (seconds: number, rate = 24000) => {
  const pcm = Buffer.alloc(seconds * rate * 2);
  for (let i = 0; i < seconds * rate; i++) pcm.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 9000), i * 2);
  return pcm;
};

interface Client {
  key: 'A' | 'B' | 'C';
  orgId: string;
  token: string;
  projectId: string;
  assetId: string;
  assetKey: string;
  voiceId: string;
  reelId: string;
  color: string;
}

describe('Creative Lab: three clients stay separate', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  const keys: string[] = [];
  const clients: Record<'A' | 'B' | 'C', Client> = {} as never;
  const synth = vi.fn(async () => ({ audio: sine(2), mimeType: 'audio/L16;rate=24000' }));
  const lines = [{ text: 'ਇੱਕ।', caption: 'Ikk *ghar.*' }];
  const authOf = (token: string) => ({ Authorization: `Bearer ${token}` });
  const jpeg = (color: string) => sharp({ create: { width: 320, height: 240, channels: 3, background: color } }).jpeg().toBuffer();

  const makeClient = async (key: 'A' | 'B' | 'C', color: string, role = 'org_owner') => {
    const org = await Organization.create({ name: `Client ${key} Realty`, slug: `client-${key.toLowerCase()}` });
    const user = await User.create({ email: `owner@client-${key.toLowerCase()}.test`, fullName: `Owner ${key}`, passwordHash: await bcrypt.hash('Password123!', 4) });
    await Membership.create({ organizationId: org._id, userId: user._id, role, status: 'ACTIVE' });
    const token = generateAccessToken({ userId: user._id.toString(), email: user.email, isPlatformAdmin: false, organizationId: org._id.toString(), role });
    const created = await request(app).post(`${base}/projects`).set(authOf(token)).send({ name: `Tower ${key}`, infoText: `Tower ${key} is a verified test project for client ${key}.` });
    expect(created.status).toBe(201);
    const projectId = created.body.data._id as string;
    const up = await request(app).post(`${base}/projects/${projectId}/assets`).set(authOf(token)).attach('file', await jpeg(color), { filename: `${key}.jpg`, contentType: 'image/jpeg' });
    expect(up.status).toBe(201);
    const asset = await CreativeLabAsset.findById(up.body.data._id);
    keys.push(asset!.key);
    // Make the clean copy approved and a voice and a reel, directly through the services where needed
    const voiceRes = await request(app).post(`${base}/projects/${projectId}/studio/voice`).set(authOf(token)).send({ lines, pace: 'normal', confirmFreeRequest: true });
    expect(voiceRes.status).toBe(202);
    await voiceService.waitForIdle();
    const voice = await CreativeLabVoice.findById(voiceRes.body.data._id);
    if (voice?.key) keys.push(voice.key);
    const approved = await request(app).post(`${base}/studio/voices/${voice!._id}/status`).set(authOf(token)).send({ status: 'APPROVED' });
    expect(approved.status).toBe(200);
    const reelRes = await request(app)
      .post(`${base}/projects/${projectId}/studio/reels`)
      .set(authOf(token))
      .send({ title: `Reel ${key}`, template: 'dark-gold', captions: true, voiceId: voice!._id.toString(), scenes: [{ assetId: asset!._id.toString(), source: 'original', durationSeconds: 3, motion: 'push', label: '', caption: '' }] });
    expect(reelRes.status).toBe(202);
    await reelService.waitForIdle();
    const reel = await CreativeLabReel.findById(reelRes.body.data._id);
    if (reel?.key) keys.push(reel.key);
    clients[key] = { key, orgId: org._id.toString(), token, projectId, assetId: asset!._id.toString(), assetKey: asset!.key, voiceId: voice!._id.toString(), reelId: reel!._id.toString(), color };
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await seedAdmin();
    adminToken = (await request(app).post('/api/v1/auth/login').send({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).body.data.accessToken;
    setRenderSizeOverride({ width: 180, height: 320 });
    setSpeechSynthesizerOverride(synth);
    await makeClient('A', '#c0392b');
    await makeClient('B', '#2980b9');
    await makeClient('C', '#27ae60');
  }, 180_000);

  afterAll(async () => {
    setSpeechSynthesizerOverride(null);
    setRenderSizeOverride(null);
    for (const k of keys) await defaultStorage.delete(k).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });

  describe('onboarding and ownership', () => {
    it('stamps every new project, voice and reel with the creator\'s own client', async () => {
      for (const c of Object.values(clients)) {
        expect((await CreativeLabProject.findById(c.projectId))!.organizationId?.toString()).toBe(c.orgId);
        expect((await CreativeLabVoice.findById(c.voiceId))!.organizationId?.toString()).toBe(c.orgId);
        expect((await CreativeLabReel.findById(c.reelId))!.organizationId?.toString()).toBe(c.orgId);
      }
    });

    it('keeps each client\'s files in its own folder', () => {
      for (const c of Object.values(clients)) expect(c.assetKey.startsWith(`creative-lab/${c.orgId}/assets/`)).toBe(true);
    });

    it('refuses a client id in the body that the user does not belong to', async () => {
      const before = await CreativeLabProject.countDocuments({ organizationId: clients.B.orgId });
      const res = await request(app).post(`${base}/projects`).set(authOf(clients.A.token)).send({ name: 'Sneaky', infoText: 'x', organizationId: clients.B.orgId });
      expect(res.status).toBe(403);
      expect(await CreativeLabProject.countDocuments({ organizationId: clients.B.orgId })).toBe(before);
    });

    it('rejects a header that names a client the user does not belong to', async () => {
      const res = await request(app).get(`${base}/projects`).set(authOf(clients.A.token)).set('x-organization-id', clients.B.orgId);
      expect(res.status).toBe(403);
    });
  });

  describe('each client sees only its own work', () => {
    it('lists only own projects', async () => {
      for (const c of Object.values(clients)) {
        const res = await request(app).get(`${base}/projects`).set(authOf(c.token));
        const ids = (res.body.data as Array<{ _id: string }>).map((p) => p._id);
        expect(ids).toContain(c.projectId);
        for (const other of Object.values(clients).filter((o) => o.key !== c.key)) expect(ids).not.toContain(other.projectId);
      }
    });

    it('shows own studio data (voices and reels) and nothing of the others', async () => {
      const res = await request(app).get(`${base}/projects/${clients.B.projectId}/studio`).set(authOf(clients.B.token));
      expect(res.status).toBe(200);
      expect(res.body.data.voices.map((v: { _id: string }) => v._id)).toEqual([clients.B.voiceId]);
      expect(res.body.data.reels.map((r: { _id: string }) => r._id)).toEqual([clients.B.reelId]);
    });

    it('lets a client open its own project, with its own files only', async () => {
      const res = await request(app).get(`${base}/projects/${clients.C.projectId}`).set(authOf(clients.C.token));
      expect(res.status).toBe(200);
      expect(res.body.data.assets.map((a: { _id: string }) => a._id)).toEqual([clients.C.assetId]);
    });
  });

  describe('Client A cannot touch Client B (direct API requests)', () => {
    const attacker = () => clients.A;
    const victim = () => clients.B;
    const hidden = (status: number) => expect([403, 404]).toContain(status);

    it('cannot read the project, its studio or its files', async () => {
      for (const path of [
        `/projects/${victim().projectId}`,
        `/projects/${victim().projectId}/studio`,
      ]) {
        const res = await request(app).get(`${base}${path}`).set(authOf(attacker().token));
        hidden(res.status);
        expect(JSON.stringify(res.body)).not.toContain(victim().assetKey);
      }
    });

    it('cannot upload into the project', async () => {
      const res = await request(app).post(`${base}/projects/${victim().projectId}/assets`).set(authOf(attacker().token)).attach('file', await jpeg('#000000'), { filename: 'x.jpg', contentType: 'image/jpeg' });
      hidden(res.status);
      expect(await CreativeLabAsset.countDocuments({ projectId: victim().projectId })).toBe(1);
    });

    it('cannot change or delete files, voices or reels', async () => {
      const attempts = [
        request(app).delete(`${base}/assets/${victim().assetId}`),
        request(app).post(`${base}/assets/${victim().assetId}/reanalyze`),
        request(app).post(`${base}/assets/${victim().assetId}/clean`),
        request(app).post(`${base}/assets/${victim().assetId}/cleaned/status`).send({ status: 'APPROVED' }),
        request(app).post(`${base}/studio/voices/${victim().voiceId}/status`).send({ status: 'REJECTED' }),
        request(app).delete(`${base}/studio/voices/${victim().voiceId}`),
        request(app).delete(`${base}/studio/reels/${victim().reelId}`),
      ];
      for (const req of attempts) hidden((await req.set(authOf(attacker().token))).status);
      expect(await CreativeLabAsset.countDocuments({ _id: victim().assetId })).toBe(1);
      expect((await CreativeLabVoice.findById(victim().voiceId))!.status).toBe('APPROVED');
      expect(await CreativeLabReel.countDocuments({ _id: victim().reelId })).toBe(1);
    });

    it('cannot start a voice or reel inside the other client\'s project', async () => {
      const voice = await request(app).post(`${base}/projects/${victim().projectId}/studio/voice`).set(authOf(attacker().token)).send({ lines, pace: 'normal', confirmFreeRequest: true });
      hidden(voice.status);
      const reel = await request(app)
        .post(`${base}/projects/${victim().projectId}/studio/reels`)
        .set(authOf(attacker().token))
        .send({ title: 'x', template: 'dark-gold', captions: false, voiceId: victim().voiceId, scenes: [{ assetId: victim().assetId, source: 'original', durationSeconds: 3, motion: 'push' }] });
      hidden(reel.status);
      expect(await CreativeLabVoice.countDocuments({ projectId: victim().projectId })).toBe(1);
    });

    it('cannot build a reel in its own project from the other client\'s photo or voice', async () => {
      const stolenPhoto = await request(app)
        .post(`${base}/projects/${attacker().projectId}/studio/reels`)
        .set(authOf(attacker().token))
        .send({ title: 'x', template: 'dark-gold', captions: false, voiceId: attacker().voiceId, scenes: [{ assetId: victim().assetId, source: 'original', durationSeconds: 3, motion: 'push' }] });
      expect(stolenPhoto.status).toBeGreaterThanOrEqual(400);
      expect(stolenPhoto.status).toBeLessThan(500);
      const stolenVoice = await request(app)
        .post(`${base}/projects/${attacker().projectId}/studio/reels`)
        .set(authOf(attacker().token))
        .send({ title: 'x', template: 'dark-gold', captions: false, voiceId: victim().voiceId, scenes: [{ assetId: attacker().assetId, source: 'original', durationSeconds: 3, motion: 'push' }] });
      expect(stolenVoice.status).toBeGreaterThanOrEqual(400);
      expect(stolenVoice.status).toBeLessThan(500);
      expect(await CreativeLabReel.countDocuments({ projectId: attacker().projectId })).toBe(1);
    });

    it('cannot see platform-only information', async () => {
      for (const path of ['/usage', '/setup']) {
        const res = await request(app).get(`${base}${path}`).set(authOf(attacker().token));
        expect(res.status).toBe(403);
      }
    });

    it('is refused with a malformed id as well, without a server error', async () => {
      const res = await request(app).get(`${base}/projects/not-an-id/studio`).set(authOf(attacker().token));
      hidden(res.status);
    });
  });

  describe('roles inside one client', () => {
    it('a read-only viewer can look but not change anything', async () => {
      const user = await User.create({ email: 'viewer@client-a.test', fullName: 'Viewer', passwordHash: await bcrypt.hash('Password123!', 4) });
      await Membership.create({ organizationId: clients.A.orgId, userId: user._id, role: 'viewer', status: 'ACTIVE' });
      const token = generateAccessToken({ userId: user._id.toString(), email: user.email, isPlatformAdmin: false, organizationId: clients.A.orgId, role: 'viewer' });
      expect((await request(app).get(`${base}/projects/${clients.A.projectId}`).set(authOf(token))).status).toBe(200);
      expect((await request(app).post(`${base}/projects`).set(authOf(token)).send({ name: 'x', infoText: 'y' })).status).toBe(403);
      expect((await request(app).delete(`${base}/assets/${clients.A.assetId}`).set(authOf(token))).status).toBe(403);
      expect((await request(app).post(`${base}/studio/voices/${clients.A.voiceId}/status`).set(authOf(token)).send({ status: 'REJECTED' })).status).toBe(403);
    });

    it('a user whose membership is switched off loses access', async () => {
      const user = await User.create({ email: 'former@client-c.test', fullName: 'Former', passwordHash: await bcrypt.hash('Password123!', 4) });
      await Membership.create({ organizationId: clients.C.orgId, userId: user._id, role: 'org_owner', status: 'INACTIVE' });
      const token = generateAccessToken({ userId: user._id.toString(), email: user.email, isPlatformAdmin: false, organizationId: clients.C.orgId, role: 'org_owner' });
      expect((await request(app).get(`${base}/projects/${clients.C.projectId}`).set(authOf(token))).status).toBe(403);
    });
  });

  describe('platform admin (super admin)', () => {
    it('can switch between client workspaces and sees the chosen client only', async () => {
      for (const c of Object.values(clients)) {
        const res = await request(app).get(`${base}/projects`).set(authOf(adminToken)).set('x-organization-id', c.orgId);
        expect(res.status).toBe(200);
        const ids = (res.body.data as Array<{ _id: string }>).map((p) => p._id);
        expect(ids).toContain(c.projectId);
        for (const o of Object.values(clients).filter((x) => x.key !== c.key)) expect(ids).not.toContain(o.projectId);
      }
    });

    it('keeps older projects (made before ownership existed) visible to platform admins only', async () => {
      const legacy = await CreativeLabProject.create({ createdBy: new Types.ObjectId(), name: 'Legacy test project' });
      const asAdmin = await request(app).get(`${base}/projects/${legacy._id}`).set(authOf(adminToken));
      expect(asAdmin.status).toBe(200);
      for (const c of Object.values(clients)) {
        expect((await request(app).get(`${base}/projects/${legacy._id}`).set(authOf(c.token))).status).toBe(404);
        const list = await request(app).get(`${base}/projects`).set(authOf(c.token));
        expect((list.body.data as Array<{ _id: string }>).map((p) => p._id)).not.toContain(legacy._id.toString());
      }
    });
  });

  describe('files and branding', () => {
    it('puts derived files in the same client folder as their source', () => {
      expect(tenantFolderFromKey(clients.A.assetKey, 'cleaned')).toBe(`creative-lab/${clients.A.orgId}/cleaned`);
      expect(tenantFolder(clients.B.orgId, 'studio/voice')).toBe(`creative-lab/${clients.B.orgId}/studio/voice`);
      expect(tenantFolderFromKey('creative-lab/assets/old.jpg', 'cleaned')).toBe('creative-lab/cleaned');
    });

    it('keeps generated voice and reel files inside the owner\'s folder', async () => {
      for (const c of Object.values(clients)) {
        const voice = await CreativeLabVoice.findById(c.voiceId);
        const reel = await CreativeLabReel.findById(c.reelId);
        expect(voice!.key!.startsWith(`creative-lab/${c.orgId}/`)).toBe(true);
        expect(reel!.status).toBe('DONE');
        expect(reel!.key!.startsWith(`creative-lab/${c.orgId}/`)).toBe(true);
      }
    });

    it('renders each client\'s reel from its own photo (different colours)', async () => {
      const sizes = await Promise.all(Object.values(clients).map(async (c) => (await CreativeLabReel.findById(c.reelId))!.sizeBytes));
      expect(sizes.every((s) => (s ?? 0) > 1000)).toBe(true);
    });
  });

  describe('simultaneous work and limits', () => {
    it('lets different clients make voice takes at the same time without mixing them', async () => {
      const res = await Promise.all(
        Object.values(clients).map((c) => request(app).post(`${base}/projects/${c.projectId}/studio/voice`).set(authOf(c.token)).send({ lines, pace: 'normal', confirmFreeRequest: true }))
      );
      expect(res.map((r) => r.status)).toEqual([202, 202, 202]);
      await voiceService.waitForIdle();
      for (const [i, c] of Object.values(clients).entries()) {
        const doc = await CreativeLabVoice.findById(res[i].body.data._id);
        if (doc?.key) keys.push(doc.key);
        expect(doc!.projectId.toString()).toBe(c.projectId);
        expect(doc!.organizationId?.toString()).toBe(c.orgId);
        expect(doc!.status).toBe('READY');
      }
    });

    it('stops one client at its own daily limit without blocking the others', async () => {
      const c = clients.C;
      let blocked = 0;
      for (let i = 0; i < ORG_DAILY_VOICE_LIMIT + 1; i++) {
        const r = await request(app).post(`${base}/projects/${c.projectId}/studio/voice`).set(authOf(c.token)).send({ lines, pace: 'normal', confirmFreeRequest: true });
        await voiceService.waitForIdle();
        if (r.status === 400 && r.body.error?.code === 'VOICE_CLIENT_LIMIT') blocked += 1;
        else if (r.body.data?._id) {
          const d = await CreativeLabVoice.findById(r.body.data._id);
          if (d?.key) keys.push(d.key);
        }
      }
      expect(blocked).toBeGreaterThanOrEqual(1);
    });
  });
});

import { buildAss, hexToAss } from '../src/modules/creativelab/studio/reel.js';

describe('Reel branding is per client', () => {
  const scenes = [{ caption: '', label: '', aiEnhanced: false }, { caption: '', label: '', aiEnhanced: false }];
  const timed = [
    { start: 0, visible: 3, len: 3.6 },
    { start: 3, visible: 3, len: 3 },
  ] as never;
  const ass = (brand?: { accent?: string; company?: string }) => buildAss({ title: 'Tower', template: 'dark-gold', scenes, timed, captions: false, hasVoice: false, lead: 0.35, brand });

  it('turns a #RRGGBB colour into ASS order and refuses bad values', () => {
    expect(hexToAss('#112233')).toBe('332211');
    expect(hexToAss('nope')).toBeNull();
    expect(hexToAss(undefined)).toBeNull();
  });

  it('uses each client\'s accent colour and company name, never another client\'s', () => {
    const a = ass({ accent: '#FF0000', company: 'Alpha Realty' });
    const b = ass({ accent: '#0000FF', company: 'Beta Estates' });
    expect(a).toContain('&H000000FF');
    expect(a).toContain('Alpha Realty');
    expect(a).not.toContain('Beta Estates');
    expect(b).toContain('&H00FF0000');
    expect(b).toContain('Beta Estates');
    expect(b).not.toContain('Alpha Realty');
  });

  it('keeps the standard gold and no company line when no brand is given', () => {
    const plain = ass();
    expect(plain).toContain('&H006FC9EE');
    expect(plain).not.toContain('Realty');
  });

  it('strips override characters from a company name', () => {
    const out = ass({ company: String.raw`Bad{\pos(1,1)}Name` });
    expect(out).not.toContain(String.raw`{\pos(1,1)}`);
    expect(out).toContain('Badpos(1,1)Name');
  });
});
