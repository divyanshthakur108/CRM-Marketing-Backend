import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { generateAccessToken } from '../src/utils/token.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { runFfmpeg } from '../src/utils/ffmpeg.js';
import { assertLicence, licenceNeedsAttribution } from '../src/modules/videolab/musicLibrary.js';

const ID = new mongoose.Types.ObjectId().toString();
const KEY = 'video-lab/library/22222222-2222-4222-8222-222222222222.mp3';
const KEY2 = 'video-lab/library/22222222-2222-4222-8222-222222222223.mp3';
const base = '/api/v1/admin/video-lab/music-library';

describe('licence rules (pure)', () => {
  it('CC BY style licences need a credit line; CC0 and bought licences do not', () => {
    expect(licenceNeedsAttribution('CC BY 4.0')).toBe(true);
    expect(licenceNeedsAttribution('CC-BY-SA 3.0')).toBe(true);
    expect(licenceNeedsAttribution('cc by')).toBe(true);
    expect(licenceNeedsAttribution('CC0')).toBe(false);
    expect(licenceNeedsAttribution('Royalty-free (purchased)')).toBe(false);
    expect(licenceNeedsAttribution('Standard licence')).toBe(false);
  });
  it('refuses a CC BY licence with no credit line, accepts it with one', () => {
    expect(() => assertLicence({ source: 'S', type: 'CC BY 4.0' })).toThrow(/credit line/);
    expect(() => assertLicence({ source: 'S', type: 'CC BY 4.0', attribution: '  ' })).toThrow(/credit line/);
    expect(() => assertLicence({ source: 'S', type: 'CC BY 4.0', attribution: 'Music: X by Y' })).not.toThrow();
    expect(() => assertLicence({ source: 'S', type: 'CC0' })).not.toThrow();
  });
});

describe('music library: add, edit, delete (platform admin)', () => {
  let mongo: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const admin = () => `Bearer ${generateAccessToken({ userId: ID, email: 'a@x.in', isPlatformAdmin: true })}`;
  const clientUser = () => `Bearer ${generateAccessToken({ userId: ID, email: 'c@x.in', isPlatformAdmin: false, organizationId: ID, role: 'OWNER' })}`;

  async function makeTrack(key: string, seconds = 3) {
    const file = defaultStorage.getAbsolutePath(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=330:duration=${seconds}`, '-c:a', 'libmp3lame', file]);
  }

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    app = createApp();
    await makeTrack(KEY, 3);
    await makeTrack(KEY2, 5);
  });
  afterAll(async () => {
    for (const k of [KEY, KEY2]) fs.rmSync(defaultStorage.getAbsolutePath(k), { force: true });
    await mongoose.disconnect();
    await mongo.stop();
  });
  afterEach(async () => {
    await mongoose.connection.collection('videolabmusictracks').deleteMany({});
  });

  const add = (body: object, auth = admin()) => request(app).post(base).set('Authorization', auth).send(body);
  const track = { key: KEY, title: 'Calm Morning', mood: 'calm', licence: { source: 'Own purchase, invoice 123', type: 'Royalty-free (purchased)' } };

  it('adds a track: the length is read from the real file and the licence is stored', async () => {
    const res = await add(track);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ title: 'Calm Morning', mood: 'calm', key: KEY, licence: { type: 'Royalty-free (purchased)' } });
    expect(res.body.data.durationSec).toBeGreaterThan(2.5);
    expect(res.body.data.durationSec).toBeLessThan(3.6);
    const list = await request(app).get(base).set('Authorization', admin());
    expect(list.body.data).toHaveLength(1);
  });

  it('refuses a track with no licence, a duplicate file, and a file that is not in the Video Lab library', async () => {
    expect((await add({ key: KEY, title: 'T' })).status).toBe(400);
    expect((await add({ key: KEY, title: 'T', licence: { source: '', type: 'CC0' } })).status).toBe(400);
    expect((await add(track)).status).toBe(201);
    const dup = await add(track);
    expect(dup.status).toBe(400);
    expect(dup.body.error?.code ?? dup.body.code).toBe('MUSIC_DUPLICATE');
    expect((await add({ ...track, key: 'video-lab/library/not-a-real-key.mp3' })).status).toBe(400);
  });

  it('CC BY needs a credit line, and the credit line is kept and shown', async () => {
    const bad = await add({ ...track, licence: { source: 'Some site', type: 'CC BY 4.0' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.code ?? bad.body.code).toBe('MUSIC_ATTRIBUTION_REQUIRED');
    const ok = await add({ ...track, licence: { source: 'Some site', type: 'CC BY 4.0', url: 'https://example.com/track', attribution: 'Music: Calm Morning by A. Artist, CC BY 4.0' } });
    expect(ok.status).toBe(201);
    expect(ok.body.data.licence.attribution).toBe('Music: Calm Morning by A. Artist, CC BY 4.0');
  });

  it('edits title, mood and licence; the audio file and length stay the same', async () => {
    const id = (await add(track)).body.data.id;
    const res = await request(app).patch(`${base}/${id}`).set('Authorization', admin()).send({ title: 'Calm Morning (v2)', mood: 'upbeat' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ title: 'Calm Morning (v2)', mood: 'upbeat', key: KEY });
    const lic = await request(app).patch(`${base}/${id}`).set('Authorization', admin()).send({ licence: { source: 'New source', type: 'CC0' } });
    expect(lic.body.data.licence).toEqual({ source: 'New source', type: 'CC0' });
    const clear = await request(app).patch(`${base}/${id}`).set('Authorization', admin()).send({ mood: '' });
    expect(clear.body.data.mood).toBeUndefined();
  });

  it('an edit cannot switch to a CC BY licence without a credit line, and an empty edit is refused', async () => {
    const id = (await add(track)).body.data.id;
    const res = await request(app).patch(`${base}/${id}`).set('Authorization', admin()).send({ licence: { source: 'S', type: 'CC BY' } });
    expect(res.status).toBe(400);
    expect((await request(app).patch(`${base}/${id}`).set('Authorization', admin()).send({})).status).toBe(400);
    expect((await request(app).patch(`${base}/${new mongoose.Types.ObjectId()}`).set('Authorization', admin()).send({ title: 'x' })).status).toBe(404);
    expect((await request(app).patch(`${base}/not-an-id`).set('Authorization', admin()).send({ title: 'x' })).status).toBe(404);
  });

  it('lists tracks by title and deletes one', async () => {
    await add({ ...track, title: 'Zeta' });
    const second = await add({ ...track, key: KEY2, title: 'Alpha' });
    const list = await request(app).get(base).set('Authorization', admin());
    expect(list.body.data.map((t: { title: string }) => t.title)).toEqual(['Alpha', 'Zeta']);
    expect((await request(app).delete(`${base}/${second.body.data.id}`).set('Authorization', admin())).status).toBe(200);
    expect((await request(app).get(base).set('Authorization', admin())).body.data).toHaveLength(1);
  });

  it('PATCH is platform-admin only', async () => {
    const id = (await add(track)).body.data.id;
    expect((await request(app).patch(`${base}/${id}`).send({ title: 'x' })).status).toBe(401);
    const res = await request(app).patch(`${base}/${id}`).set('Authorization', clientUser()).send({ title: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.error?.code ?? res.body.code).toBe('PLATFORM_ADMIN_REQUIRED');
  });
});
