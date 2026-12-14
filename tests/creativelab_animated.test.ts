import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { seedAdmin } from '../src/scripts/seedAdmin.js';
import { CreativeLabAsset, CreativeLabProject } from '../src/modules/creativelab/model.js';
import { reelService } from '../src/modules/creativelab/studio/reel.js';
import { buildProps, captionWords, setAnimatedAvailableOverride } from '../src/modules/creativelab/studio/animated.js';
import { sfxCues, writeSfxTrack } from '../src/modules/creativelab/studio/sfx.js';
import { autoPlan } from '../src/modules/creativelab/studio/autoPlan.js';
import { placeNames } from '../src/modules/creativelab/studio/synth.js';
import { probeMedia } from '../src/utils/ffmpeg.js';

const brief = {
  city: 'Mohali',
  locality: 'Sector 117',
  amenities: ['Clubhouse', 'Gymnasium'],
  highlights: ['Spacious living rooms', 'Modern modular kitchens'],
  nearbyPlaces: [{ name: 'Airport', distance: null }, { name: 'VR Mall', distance: '4 km' }],
};

describe('animated template input', () => {
  it('times caption words to the spoken line', () => {
    const words = captionWords('Modern *kitchen*', { start: 10, visible: 5 }, { from: 11, to: 13 });
    // "kitchen" is the longer word, so it starts a little before halfway
    expect(words).toEqual([{ text: 'Modern', key: false, at: 30 }, { text: 'kitchen', key: true, at: 58 }]);
  });

  it('colours every word between the stars gold', () => {
    const words = captionWords('*3 & 4 BHK* homes', { start: 0, visible: 4 });
    expect(words.map((w) => [w.text, w.key])).toEqual([['3', true], ['&', true], ['4', true], ['BHK', true], ['homes', false]]);
  });

  it('turns seconds into frames and keeps only the file names of this job', () => {
    const props = buildProps(
      {
        template: 'dark-gold', accent: '#E0B44D', title: 'T', captions: true, total: 6,
        scenes: [{ media: { file: 'C:/secret/place/a.mp4', kind: 'video', startSeconds: 0 }, caption: 'Hi' }, { kind: 'amenities', items: ['Gym'] }],
        timed: [{ start: 0, visible: 3, len: 3.6 }, { start: 3, visible: 3, len: 3 }],
        closing: { notes: [] },
      },
      [{ file: 'm0.mp4', video: true }, undefined]
    );
    expect(props.durationInFrames).toBe(180);
    expect(props.scenes.map((s) => [s.type, s.from, s.frames, s.file])).toEqual([['media', 0, 108, 'm0.mp4'], ['amenities', 90, 90, undefined]]);
    expect(JSON.stringify(props)).not.toContain('secret');
  });

  it('names places even without distances, showing a distance only when given', () => {
    expect(placeNames({ brief }).map((p) => [p.name, p.label])).toEqual([['Airport', ''], ['VR Mall', '4 km']]);
  });
});

describe('sound effects', () => {
  it('puts a whoosh on each cut, a pop per list item and a chime on the closing', () => {
    const cues = sfxCues([{}, { kind: 'amenities', items: ['a', 'b'] }, {}], [{ start: 0, visible: 3 }, { start: 3, visible: 5 }, { start: 8, visible: 4 }]);
    expect(cues.filter((c) => c.kind === 'whoosh')).toHaveLength(2);
    expect(cues.filter((c) => c.kind === 'pop')).toHaveLength(2);
    expect(cues.filter((c) => c.kind === 'chime')).toHaveLength(1);
  });

  it('writes a track as long as the reel', async () => {
    const out = path.join(os.tmpdir(), `sfx-${Date.now()}.wav`);
    await writeSfxTrack([{ kind: 'whoosh', at: 1 }, { kind: 'pop', at: 2 }, { kind: 'chime', at: 3 }], 6, out);
    expect((await probeMedia(out)).durationSeconds).toBeCloseTo(6, 1);
    await fsp.rm(out, { force: true });
  }, 60000);
});

describe('automatic scene order', () => {
  const video = (id: string, space: string, title: string) => ({
    _id: id, kind: 'video' as const, status: 'DONE', sha256: id,
    knowledge: { title, sourceType: 'REAL_FOOTAGE', shots: [{ space, keep: true, bestStart: 1, bestEnd: 5, quality: { score: 4 } }] },
  });
  const assets = [
    video('bath', 'BATHROOM', 'Bathroom'),
    video('kitchen', 'KITCHEN', 'Kitchen'),
    video('front', 'EXTERIOR_ELEVATION', 'Front'),
    video('living', 'LIVING', 'Living'),
    video('street', 'EXTERIOR_ELEVATION', 'Street'),
    { _id: 'logo', kind: 'image' as const, status: 'DONE', sha256: 'logo', knowledge: { space: 'BROCHURE_GRAPHIC', sourceType: 'GRAPHIC_OR_BROCHURE' } },
  ];

  it('opens outside, tours the rooms in order and ends outside', () => {
    const { scenes, notes } = autoPlan({ brief }, assets, true);
    expect(scenes.map((s) => s.assetId || s.kind)).toEqual(['front', 'map', 'living', 'kitchen', 'bath', 'amenities', 'street']);
    expect(scenes[2].caption).toBe('Spacious living *rooms*');
    expect(notes[0]).toContain('bedroom');
  });

  it('adds no amenities screen in the classic style, and only maps places with a distance', () => {
    const { scenes } = autoPlan({ brief }, assets, false);
    expect(scenes.some((s) => s.kind === 'amenities')).toBe(false);
    expect(scenes.find((s) => s.kind === 'map')?.placeIds).toEqual(['details:1']);
  });

  it('does not call a room furnished as an office a bedroom', () => {
    const room = (id: string, description: string, score: number) => ({
      _id: id, kind: 'video' as const, status: 'DONE', sha256: id,
      knowledge: { title: id, sourceType: 'REAL_FOOTAGE', shots: [{ space: 'BEDROOM', description, keep: true, bestStart: 0, bestEnd: 5, quality: { score } }] },
    });
    const picked = autoPlan({ brief }, [...assets, room('office', 'A room configured as an office space with a desk.', 5), room('bed', 'A bedroom with a wardrobe.', 3)], true).scenes;
    expect(picked.find((s) => s.label === 'Bedroom')?.assetId).toBe('bed');
    expect(picked.map((s) => s.assetId)).not.toContain('office');
  });

  it('uses each file once and says so when there is nothing to use', () => {
    const ids = autoPlan({ brief }, [...assets, { ...assets[2], _id: 'copy' }], true).scenes.map((s) => s.assetId).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain('copy');
    expect(autoPlan({ brief }, [], true).scenes).toEqual([]);
  });
});

describe('price and amenities rules', () => {
  let mongod: MongoMemoryServer;
  let token = '';
  let app: ReturnType<typeof createApp>;
  const user = new Types.ObjectId();

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await seedAdmin();
    token = (await request(app).post('/api/v1/auth/login').send({ email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD })).body.data.accessToken;
  });
  afterAll(async () => {
    setAnimatedAvailableOverride(null);
    await mongoose.disconnect();
    await mongod.stop();
  });

  const makeProject = async (extra: Record<string, unknown> = {}) => {
    const project = await CreativeLabProject.create({ createdBy: user, name: 'P', brief: { ...brief, ...extra } });
    const asset = await CreativeLabAsset.create({ projectId: project._id, createdBy: user, kind: 'image', key: 'x/a.jpg', url: '/x/a.jpg', filename: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 1, sha256: String(project._id), status: 'DONE' });
    return { id: String(project._id), media: { assetId: String(asset._id) } };
  };
  const make = (id: string, media: { assetId: string }, middle: Record<string, unknown>, engine = 'animated') =>
    reelService.create(id, String(user), { title: 'T', engine, scenes: [media, middle, media] });

  it('never shows a price that is missing or not confirmed', async () => {
    setAnimatedAvailableOverride(true);
    const none = await makeProject();
    await expect(make(none.id, none.media, { kind: 'price', priceConfirmed: true })).rejects.toThrow(/no price/);
    const priced = await makeProject({ price: '₹85 Lakh' });
    await expect(make(priced.id, priced.media, { kind: 'price' })).rejects.toThrow(/Confirm that the price/);
  });

  it('keeps the new screens to the animated style, and refuses it when switched off', async () => {
    setAnimatedAvailableOverride(true);
    const p = await makeProject();
    await expect(make(p.id, p.media, { kind: 'amenities' }, 'classic')).rejects.toThrow(/animated style/);
    setAnimatedAvailableOverride(false);
    await expect(make(p.id, p.media, { kind: 'amenities' })).rejects.toThrow(/not switched on/);
  });

  it('closes with the developer named in the property details, not the workspace account', async () => {
    const closingFor = async (developer?: string) => {
      const p = await makeProject(developer ? { developer } : {});
      const reel = { projectId: p.id, scenes: [], template: 'dark-gold', title: 'T', captions: true };
      const input = await (reelService as unknown as { animatedInput: (d: unknown, o: unknown) => Promise<{ closing: { company?: string } }> })
        .animatedInput(reel, { timed: [], total: 1, hasVoice: false, brand: { company: 'Platform Administration' } });
      return input.closing.company;
    };
    expect(await closingFor('Royal Green Developers')).toBe('Royal Green Developers');
    expect(await closingFor()).toBe('Platform Administration');
  });

  it('offers an arrangement through the API, only from this project', async () => {
    const mine = await makeProject();
    await makeProject();
    await CreativeLabAsset.updateOne({ _id: mine.media.assetId }, { knowledge: { space: 'EXTERIOR_ELEVATION', sourceType: 'REAL_PHOTO', title: 'Front' } });
    const res = await request(app).post(`/api/v1/admin/creative-lab/projects/${mine.id}/studio/auto-plan`).set('Authorization', `Bearer ${token}`).send({ engine: 'classic' });
    expect(res.status).toBe(200);
    expect(res.body.data.scenes.filter((s: { assetId?: string }) => s.assetId).map((s: { assetId: string }) => s.assetId)).toEqual([mine.media.assetId]);
  });
});
