import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import sharp from 'sharp';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { CreativeLabAsset, CreativeLabProject } from '../src/modules/creativelab/model.js';
import { CreativeLabReel, CreativeLabVoice } from '../src/modules/creativelab/studio/model.js';
import { buildAss, planTiming, reelService, setRenderSizeOverride } from '../src/modules/creativelab/studio/reel.js';
import { factSet, factsFrameSvg, mapFrameSvg, markerSpots, narrationDraft, parseKm, placeOptions } from '../src/modules/creativelab/studio/synth.js';
import { setSpeechSynthesizerOverride, voiceService } from '../src/modules/creativelab/studio/voice.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { runFfmpeg } from '../src/utils/ffmpeg.js';

const brief = {
  projectName: 'Test Towers',
  locality: 'Sector 9',
  city: 'Testville',
  configurations: ['2 BHK', '3 BHK'],
  sizes: ['900 sq. ft.', 'approximately 1,400 sq. ft.'],
  floors: '12 per tower',
  towersOrBlocks: '2',
  totalUnits: '64',
  reraNumber: 'RERA-TEST-1',
  contact: '+91 99999 00000',
  amenities: ['Pool', 'Gym', 'Garden'],
  nearbyPlaces: [
    { name: 'Test Airport', distance: '13 km' },
    { name: 'Test Hospital', distance: '800 m' },
    { name: 'No distance place', distance: null },
  ],
};

describe('Cinematic scenes: pure helpers', () => {
  it('reads distances and refuses what is not a distance', () => {
    expect(parseKm('13 km')).toBe(13);
    expect(parseKm('800 m')).toBeCloseTo(0.8);
    expect(parseKm({ value: 2, unit: 'km' })).toBe(2);
    expect(parseKm('15 min')).toBeNull();
    expect(parseKm('near the highway')).toBeNull();
    expect(parseKm(null)).toBeNull();
  });

  it('uses only places with a readable distance, and the written details win over the typed list', () => {
    const typed = [{ name: 'airport', distance: { value: 2, unit: 'km' } }];
    const both = placeOptions({ brief, places: typed });
    expect(both.map((p) => p.name)).toEqual(['Test Airport', 'Test Hospital']);
    expect(both.every((p) => p.source === 'details')).toBe(true);
    expect(placeOptions({ brief: {}, places: typed }).map((p) => p.name)).toEqual(['airport']);
    expect(placeOptions({ brief: {}, places: [] })).toEqual([]);
  });

  it('animates only plain numbers and never invents facts', () => {
    const f = factSet({ brief });
    expect(f.counters).toEqual([
      { value: 2, label: 'Towers' },
      { value: 12, label: 'Floors per tower' },
      { value: 64, label: 'Residences' },
    ]);
    expect(f.chips).toEqual(['2 BHK · 900 sq ft', '3 BHK · ≈ 1,400 sq ft']);
    const empty = factSet({ brief: { totalUnits: 'about a hundred', floors: null } });
    expect(empty.counters).toEqual([]);
    expect(empty.chips).toEqual([]);
  });

  it('drafts Punjabi lines from the facts only, and leaves a line empty when there is nothing verified to say', () => {
    const roles = [{ kind: 'media' as const }, { kind: 'facts' as const }, { kind: 'map' as const }, { kind: 'media' as const }];
    const lines = narrationDraft({ brief }, roles);
    expect(lines[0].text).toContain('Test Towers');
    expect(lines[1].text).toContain('2 ਟਾਵਰ');
    expect(lines[1].text).toContain('64');
    expect(lines[2].text).toContain('Test Hospital');
    expect(lines[2].text).toContain('800 ਮੀਟਰ');
    expect(lines[3].text).toMatch(/ਡਿਵੈਲਪਰ/);
    const none = narrationDraft({ brief: {} }, roles);
    expect(none[0].text).toBe('');
    expect(none[1].text).toBe('');
    expect(none[2].text).toBe('');
  });

  it('draws the map frame by frame: pin and markers appear over time, with honesty labels', () => {
    const places = [{ name: 'Test Airport', label: '13 km', km: 13 }, { name: 'Test Hospital', label: '800 m', km: 0.8 }];
    const early = mapFrameSvg({ t: 0.1, len: 8, name: 'Test Towers', accent: '#E0B44D', places });
    const late = mapFrameSvg({ t: 6, len: 8, name: 'Test Towers', accent: '#E0B44D', places });
    expect(early).not.toContain('13 km');
    expect(late).toContain('13 km');
    expect(late).toContain('800 m');
    expect(late).toContain('not to scale');
    expect(late).toContain('Lines are not routes');
    expect(late).toContain('Test Towers');
  });

  it('counts numbers up and ends on the real value', () => {
    const facts = { counters: [{ value: 64, label: 'Residences' }], chips: [], amenities: [], rera: 'RERA-TEST-1' };
    const mid = factsFrameSvg({ t: 0.9, len: 6, name: 'T', accent: '#E0B44D', facts });
    const end = factsFrameSvg({ t: 5, len: 6, name: 'T', accent: '#E0B44D', facts });
    expect(mid).not.toContain('>64<');
    expect(end).toContain('>64<');
    expect(end).toContain('RERA No: RERA-TEST-1');
  });

  it('keeps map labels apart', () => {
    const spots = markerSpots([{ km: 1 }, { km: 5 }, { km: 8 }, { km: 9 }, { km: 12 }, { km: 13 }]);
    for (let i = 0; i < spots.length; i++)
      for (let j = i + 1; j < spots.length; j++) expect(Math.abs(spots[i].x - spots[j].x) > 400 || Math.abs(spots[i].y - spots[j].y) > 200).toBe(true);
  });

  it('gives drawn scenes room to play and puts contact and RERA on the closing card', () => {
    const { timed } = planTiming([{ durationSeconds: 3 }, { durationSeconds: 2, kind: 'map' }, { durationSeconds: 2, kind: 'facts' }, { durationSeconds: 3 }]);
    expect(timed[1].visible).toBe(6);
    expect(timed[2].visible).toBe(4);
    const scenes = [{ caption: '', label: '' }, { caption: '', label: '' }, { caption: '', label: '' }, { caption: '', label: '' }];
    const ass = buildAss({ title: 'T', template: 'dark-gold', scenes, timed, captions: false, hasVoice: false, lead: 0.35, endCard: { contact: '+91 99999 00000', rera: 'RERA-TEST-1' }, hasMap: true });
    expect(ass).toContain('+91 99999 00000');
    expect(ass).toContain('RERA No: RERA-TEST-1');
    expect(ass).toContain('Schematic map, not to scale');
  });
});

describe('Cinematic reel (API, real render)', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  let token: string;
  const admin = new Types.ObjectId();
  const keys: string[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const base = '/api/v1/admin/creative-lab';
  const project = (extra: Record<string, unknown> = { brief }) => CreativeLabProject.create({ createdBy: admin, name: 'Test Towers', ...extra });
  const photo = async (projectId: unknown, color: string) => {
    const buf = await sharp({ create: { width: 640, height: 480, channels: 3, background: color } }).jpeg().toBuffer();
    const stored = await defaultStorage.upload({ buffer: buf, filename: 'p.jpg', mimetype: 'image/jpeg' }, 'test-cinematic');
    keys.push(stored.key);
    return CreativeLabAsset.create({ projectId, createdBy: admin, kind: 'image', key: stored.key, url: stored.url, filename: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: buf.length, sha256: stored.key, width: 640, height: 480, status: 'DONE' });
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await seedAdmin();
    token = (await request(app).post('/api/v1/auth/login').send({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).body.data.accessToken;
    setRenderSizeOverride({ width: 270, height: 480 });
  });
  afterAll(async () => {
    setRenderSizeOverride(null);
    setSpeechSynthesizerOverride(null);
    for (const k of keys) await defaultStorage.delete(k).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([CreativeLabProject.deleteMany({}), CreativeLabAsset.deleteMany({}), CreativeLabVoice.deleteMany({}), CreativeLabReel.deleteMany({})]);
  });

  it('offers only what the project itself says', async () => {
    const p = await project();
    const res = await request(app).get(`${base}/projects/${p._id}/studio/sources`).set(auth());
    expect(res.status).toBe(200);
    expect(res.body.data.places.map((x: { name: string }) => x.name)).toEqual(['Test Airport', 'Test Hospital']);
    expect(res.body.data.facts.counters).toHaveLength(3);
    expect(res.body.data.endCard).toMatchObject({ contact: '+91 99999 00000', rera: 'RERA-TEST-1', logo: false });
    const bare = await project({});
    const none = await request(app).get(`${base}/projects/${bare._id}/studio/sources`).set(auth());
    expect(none.body.data.places).toEqual([]);
    expect(none.body.data.facts.counters).toEqual([]);
  });

  it('builds a narration draft per scene', async () => {
    const p = await project();
    const res = await request(app).post(`${base}/projects/${p._id}/studio/narration-draft`).set(auth()).send({ scenes: [{ kind: 'media' }, { kind: 'facts' }, { kind: 'media' }] });
    expect(res.status).toBe(200);
    expect(res.body.data.lines).toHaveLength(3);
    expect(res.body.data.lines[1].text).toContain('2 ਟਾਵਰ');
  });

  it('refuses a map without a real place, a facts card without numbers, and a reel that opens on a drawn scene', async () => {
    const p = await project();
    const a = await photo(p._id, '#336699');
    const b = await photo(p._id, '#993366');
    const post = (scenes: unknown[]) => request(app).post(`${base}/projects/${p._id}/studio/reels`).set(auth()).send({ title: 'T', scenes });
    const code = (r: request.Response) => r.body.error?.code || r.body.code;
    const m1 = await post([{ assetId: String(a._id) }, { kind: 'map', placeIds: ['details:99', 'typed:0'] }, { assetId: String(b._id) }]);
    expect(m1.status).toBe(400);
    expect(code(m1)).toBe('REEL_NO_PLACES');
    const bare = await project({});
    const c = await photo(bare._id, '#111111');
    const d = await photo(bare._id, '#222222');
    const f1 = await request(app).post(`${base}/projects/${bare._id}/studio/reels`).set(auth()).send({ title: 'T', scenes: [{ assetId: String(c._id) }, { kind: 'facts' }, { assetId: String(d._id) }] });
    expect(code(f1)).toBe('REEL_NO_FACTS');
    const edge = await post([{ kind: 'facts' }, { assetId: String(a._id) }]);
    expect(code(edge)).toBe('REEL_EDGE_SCENES');
    expect(await CreativeLabReel.countDocuments()).toBe(0);
  });

  it('renders facts + map + closing card into one playable, non-black vertical video', async () => {
    const p = await project();
    const a = await photo(p._id, '#4477aa');
    const b = await photo(p._id, '#aa7744');
    const res = await request(app)
      .post(`${base}/projects/${p._id}/studio/reels`)
      .set(auth())
      .send({
        title: 'Test Towers',
        transition: 'reveal',
        scenes: [
          { assetId: String(a._id), durationSeconds: 3, caption: 'Test *Towers*' },
          { kind: 'facts', durationSeconds: 4 },
          { kind: 'map', placeIds: ['details:0', 'details:1', 'typed:0'], durationSeconds: 6 },
          { assetId: String(b._id), durationSeconds: 3 },
        ],
      });
    expect(res.status).toBe(202);
    await reelService.waitForIdle();
    const reel = await CreativeLabReel.findById(res.body.data._id);
    expect(reel?.status, reel?.error).toBe('DONE');
    if (reel?.key) keys.push(reel.key);
    expect(reel!.transition).toBe('reveal');
    expect(reel!.endCard).toMatchObject({ contact: '+91 99999 00000', rera: 'RERA-TEST-1' });
    // the map scene holds only the two real places (the typed id was refused, not guessed)
    expect(reel!.scenes[2].places?.map((x) => x.name)).toEqual(['Test Airport', 'Test Hospital']);
    expect(reel!.durationSeconds).toBeGreaterThan(14);
    expect(reel!.notes.join(' ')).toMatch(/not to scale/);

    // look at real frames: not black, not frozen between the map's start and end
    const file = await defaultStorage.getAbsolutePath(reel!.key!);
    const grab = async (t: number) => {
      const out = path.join(os.tmpdir(), `cin-${Date.now()}-${t}.png`);
      await runFfmpeg(['-y', '-ss', String(t), '-i', file, '-frames:v', '1', out]);
      const buf = await fsp.readFile(out);
      await fsp.rm(out, { force: true });
      return { buf, mean: (await sharp(buf).stats()).channels.reduce((s, c) => s + c.mean, 0) / 3 };
    };
    const mapEarly = await grab(8.2);
    const mapLate = await grab(11.8);
    expect(mapEarly.mean).toBeGreaterThan(12);
    expect(mapLate.mean).toBeGreaterThan(12);
    expect(mapEarly.buf.equals(mapLate.buf)).toBe(false);
  }, 120_000);
});
