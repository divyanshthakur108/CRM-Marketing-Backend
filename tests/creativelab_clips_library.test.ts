import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization } from '../src/models/Organization.js';
import { User } from '../src/models/User.js';
import { Membership } from '../src/models/Membership.js';
import { generateAccessToken } from '../src/utils/token.js';
import { probeVideoDetails, runFfmpeg } from '../src/utils/ffmpeg.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { CreativeLabClip, CreativeLabJob, CreativeLabSource, type ISourceMoment } from '../src/modules/creativelab/clips/model.js';
import { resumeJobs } from '../src/modules/creativelab/clips/jobs.js';
import { CHUNK_BYTES } from '../src/modules/creativelab/clips/service.js';
import { bestFrameTime, extractArgs, momentsToCut } from '../src/modules/creativelab/clips/extract.js';

const base = '/api/v1/admin/creative-lab';

describe('clip cutting: unit rules', () => {
  it('re-encodes with a low CRF and never stream-copies (a copy can only start on a keyframe)', () => {
    const args = extractArgs({ input: 'in.mp4', output: 'out.mp4', start: 1.37, duration: 5, fps: 30, hasAudio: true, width: 1920, height: 1080 });
    expect(args).toContain('libx264');
    expect(args).not.toContain('copy');
    expect(Number(args[args.indexOf('-crf') + 1])).toBeLessThanOrEqual(18);
    expect(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 3)).toEqual(['-ss', '1.370', '-i']); // seek before the input, decode to the exact frame
    expect(args).not.toContain('-vf'); // no resizing: same size as the original
    expect(args).toContain('-r');
    expect(args[args.indexOf('-r') + 1]).toBe('30');
    expect(args).toContain('aac');
  });

  it('only rounds an odd size to an even one (x264 needs it), and drops audio when there is none', () => {
    const args = extractArgs({ input: 'in.mp4', output: 'out.mp4', start: 0, duration: 4, hasAudio: false, width: 1079, height: 1919 });
    expect(args.join(' ')).toContain('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    expect(args).toContain('-an');
  });

  it('picks the sharpest, well-lit second for the thumbnail, not the first frame', () => {
    const secs = [
      { t: 0, sharp: 10, bright: 120, jerk: 0 },
      { t: 1, sharp: 90, bright: 20, jerk: 0 }, // sharp but far too dark
      { t: 2, sharp: 60, bright: 130, jerk: 0 },
      { t: 3, sharp: 80, bright: 140, jerk: 6 }, // sharp but shaky
      { t: 4, sharp: 55, bright: 128, jerk: 0 },
    ];
    expect(bestFrameTime({ sceneCuts: [], seconds: secs, weak: [], fingerprint: [] }, 0, 5)).toBeCloseTo(2.5, 1);
    expect(bestFrameTime(undefined, 2, 8)).toBe(5);
  });

  it('cuts only kept moments that do not already have a clip', () => {
    const m = (start: number, end: number, dropped = false) => ({ start, end, duration: end - start, dropped, description: '', category: 'other', tags: [], quality: 1, usefulness: 1 }) as ISourceMoment;
    const todo = momentsToCut([m(0, 8), m(10, 18), m(20, 28, true), m(30, 38)], [{ start: 9, end: 17 }]);
    expect(todo.map((x) => x.start)).toEqual([0, 30]);
  });
});

describe('clip library', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const users: Record<string, { token: string; orgId: string }> = {};
  const auth = (k: string) => ({ Authorization: `Bearer ${users[k].token}` });
  const storedKeys: string[] = [];
  const work = path.resolve(process.cwd(), 'storage', 'scratch', `clips-lib-test-${process.pid}`);
  let video: Buffer;
  let videoSha: string;
  let propA = '';
  let propA2 = '';
  let propB = '';
  let sourceId = '';

  const makeClient = async (key: string) => {
    const org = await Organization.create({ name: `Lib ${key} Realty`, slug: `lib-${key.toLowerCase()}` });
    const user = await User.create({ email: `owner@lib-${key.toLowerCase()}.test`, fullName: `Owner ${key}`, passwordHash: await bcrypt.hash('Password123!', 4) });
    await Membership.create({ organizationId: org._id, userId: user._id, role: 'org_owner', status: 'ACTIVE' });
    users[key] = { orgId: org._id.toString(), token: generateAccessToken({ userId: user._id.toString(), email: user.email, isPlatformAdmin: false, organizationId: org._id.toString(), role: 'org_owner' }) };
  };
  const property = async (k: string, name: string) => (await request(app).post(`${base}/projects`).set(auth(k)).send({ name, infoText: `${name} facts` })).body.data._id as string;
  const idle = async (id: string) => {
    for (let i = 0; i < 600; i++) {
      if (!(await CreativeLabJob.exists({ sourceId: id, status: { $in: ['QUEUED', 'RUNNING'] } }))) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('jobs never finished');
  };
  const readySource = async (k: string, project: string) => {
    const init = await request(app).post(`${base}/projects/${project}/sources`).set(auth(k)).send({ filename: 'walk.mp4', sizeBytes: video.length, mimeType: 'video/mp4' });
    const id = init.body.data._id as string;
    for (let i = 0; i < Math.ceil(video.length / CHUNK_BYTES); i++) {
      await request(app).put(`${base}/projects/${project}/sources/${id}/parts/${i}`).set(auth(k)).set('Content-Type', 'application/octet-stream').send(video.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
    }
    await request(app).post(`${base}/projects/${project}/sources/${id}/complete`).set(auth(k));
    await idle(id);
    const s = (await CreativeLabSource.findById(id))!;
    expect(s.status).toBe('READY');
    storedKeys.push(s.key!);
    return id;
  };
  const moment = (start: number, end: number, extra: Partial<ISourceMoment> = {}): ISourceMoment =>
    ({ start, end, duration: end - start, description: `Moment ${start}`, category: 'kitchen', tags: ['kitchen'], quality: 0.8, usefulness: 0.7, ...extra }) as ISourceMoment;
  const clipsOf = async (k: string, project: string, query = '') => (await request(app).get(`${base}/projects/${project}/clips${query}`).set(auth(k))).body.data as { clips: Array<Record<string, any>>; facets: { tags: string[]; categories: string[] } };
  /** mean absolute difference between two small gray pictures */
  const grayDiff = async (a: string, b: string) => {
    const read = async (f: string) => (await sharp(f).resize(64, 36).greyscale().raw().toBuffer());
    const [x, y] = await Promise.all([read(a), read(b)]);
    let d = 0;
    for (let i = 0; i < x.length; i++) d += Math.abs(x[i] - y[i]);
    return d / x.length;
  };
  const still = async (file: string, at: number, out: string) => {
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(at), '-i', file, '-frames:v', '1', out]);
    return out;
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await makeClient('A');
    await makeClient('B');
    propA = await property('A', 'Library One');
    propA2 = await property('A', 'Library Two');
    propB = await property('B', 'Other client');
    // 14 s picture with a moving timer (so the exact start frame can be checked) and a tone for sound; one keyframe near the start only
    await fs.mkdir(work, { recursive: true });
    const file = path.join(work, 'walk.mp4');
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=14', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=14',
      '-c:v', 'libx264', '-crf', '20', '-g', '250', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
    ]);
    video = await fs.readFile(file);
    videoSha = crypto.createHash('sha256').update(video).digest('hex');
    sourceId = await readySource('A', propA);
    // moments are set directly, so these tests are about cutting, not about what an AI says
    await CreativeLabSource.updateOne(
      { _id: sourceId },
      { $set: { status: 'ANALYZED', moments: [moment(1.37, 6.37, { category: 'kitchen', tags: ['kitchen', 'modern'] }), moment(7.2, 12.2, { category: 'bedroom', tags: ['bedroom'] }), moment(100, 108, { category: 'bathroom', tags: ['bathroom'] })] } }
    );
  }, 180_000);

  afterAll(async () => {
    for (const c of await CreativeLabClip.find({})) if (c.key) storedKeys.push(c.key);
    for (const k of storedKeys) await defaultStorage.delete(k).catch(() => undefined);
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });

  describe('cutting', () => {
    it('cuts every kept moment into its own file; one that cannot be cut does not stop the others', async () => {
      const go = await request(app).post(`${base}/projects/${propA}/sources/${sourceId}/extract`).set(auth('A'));
      expect(go.status).toBe(202);
      expect(go.body.data).toMatchObject({ created: 3, alreadyCut: 0 });
      await idle(sourceId);
      const { clips } = await clipsOf('A', propA);
      expect(clips).toHaveLength(3);
      const byName = (n: string) => clips.find((c) => c.start === n)!;
      const kitchen = byName('1.37' as never) ?? clips.find((c) => c.start === 1.37)!;
      const bedroom = clips.find((c) => c.start === 7.2)!;
      const bath = clips.find((c) => c.start === 100)!;
      expect(kitchen.status).toBe('READY');
      expect(bedroom.status).toBe('READY');
      expect(bath.status).toBe('FAILED');
      expect(bath.error).toBeTruthy();
      const job = (await CreativeLabJob.findOne({ sourceId, type: 'extract' }))!;
      expect(job.status).toBe('DONE'); // partial results are kept
      expect(job.steps.length).toBeGreaterThanOrEqual(3); // every clip is in the log, also the failed one
      expect(job.steps.some((s) => s.error)).toBe(true);
    }, 180_000);

    it('gives clips the same size, frame rate and shape as the original, with sound, a thumbnail and its own folder', async () => {
      const { clips } = await clipsOf('A', propA, '?category=kitchen');
      const c = clips[0];
      const doc = (await CreativeLabClip.findById(c._id))!;
      const d = await probeVideoDetails(defaultStorage.getAbsolutePath(doc.key!));
      expect(d).toMatchObject({ width: 640, height: 360, fps: 25, codec: 'h264', orientation: 'landscape', hasAudio: true });
      expect(Math.abs(d.durationSeconds - 5)).toBeLessThan(0.25);
      expect(doc.key).toContain(`creative-lab/${users.A.orgId}/clips/`);
      expect(doc.key).not.toContain('/sources/');
      expect(c.thumbnail).toMatch(/^data:image\/jpeg/);
      expect(c).not.toHaveProperty('key'); // the storage path is not sent to the browser
      expect(c.url).toMatch(/\/clips\//);
    });

    it('starts on the exact frame asked for, even in the middle of a keyframe interval', async () => {
      const doc = (await CreativeLabClip.findOne({ sourceId, start: 1.37 }))!;
      const clipFile = defaultStorage.getAbsolutePath(doc.key!);
      const original = defaultStorage.getAbsolutePath((await CreativeLabSource.findById(sourceId))!.key!);
      const first = await still(clipFile, 0, path.join(work, 'clip0.png'));
      const near = await grayDiff(first, await still(original, 1.37, path.join(work, 'o137.png')));
      const early = await grayDiff(first, await still(original, 0.37, path.join(work, 'o037.png')));
      const late = await grayDiff(first, await still(original, 2.37, path.join(work, 'o237.png')));
      expect(near).toBeLessThan(early);
      expect(near).toBeLessThan(late);
    });

    it('leaves the original untouched', async () => {
      const s = (await CreativeLabSource.findById(sourceId))!;
      const bytes = await fs.readFile(defaultStorage.getAbsolutePath(s.key!));
      expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(videoSha);
    });

    it('does not make the same clips twice', async () => {
      const again = await request(app).post(`${base}/projects/${propA}/sources/${sourceId}/extract`).set(auth('A'));
      expect(again.status).toBe(202);
      expect(again.body.data).toMatchObject({ created: 0, alreadyCut: 3 });
      expect(await CreativeLabClip.countDocuments({ sourceId })).toBe(3);
    });

    it('retries only the clip that failed, and keeps the good ones as they were', async () => {
      const before = (await CreativeLabClip.findOne({ sourceId, start: 1.37 }))!.key;
      const r = await request(app).post(`${base}/projects/${propA}/sources/${sourceId}/extract/retry`).set(auth('A'));
      expect(r.status).toBe(202);
      await idle(sourceId);
      expect((await CreativeLabJob.findOne({ sourceId, type: 'extract' }).sort({ createdAt: -1 }))!.status).toBe('FAILED'); // nothing could be cut
      expect((await CreativeLabClip.findOne({ sourceId, start: 100 }))!.status).toBe('FAILED');
      expect((await CreativeLabClip.findOne({ sourceId, start: 1.37 }))!.key).toBe(before);
    }, 120_000);
  });

  describe('trim and re-extract', () => {
    it('rejects times that make no sense', async () => {
      const c = (await CreativeLabClip.findOne({ sourceId, start: 7.2 }))!;
      const put = (b: object) => request(app).put(`${base}/projects/${propA}/clips/${c._id}/trim`).set(auth('A')).send(b);
      expect((await put({ start: 5, end: 5 })).status).toBe(400);
      expect((await put({ start: 6, end: 3 })).status).toBe(400);
      expect((await put({ start: -1, end: 4 })).status).toBe(400);
      expect((await put({ start: 10, end: 20 })).status).toBe(400); // past the end of the 14 s video
      expect((await put({ start: 1, end: 1.4 })).status).toBe(400); // too short
      expect((await CreativeLabClip.findById(c._id))!.start).toBe(7.2);
    });

    it('cuts again with the new times, replaces the old file, and marks the clip as trimmed', async () => {
      const c = (await CreativeLabClip.findOne({ sourceId, start: 7.2 }))!;
      const oldKey = c.key!;
      const r = await request(app).put(`${base}/projects/${propA}/clips/${c._id}/trim`).set(auth('A')).send({ start: 8.1, end: 11.1 });
      expect(r.status).toBe(202);
      expect(r.body.data.status).toBe('QUEUED');
      await idle(sourceId);
      const after = (await CreativeLabClip.findById(c._id))!;
      expect(after).toMatchObject({ status: 'READY', start: 8.1, end: 11.1, duration: 3, trimmed: true });
      expect(after.key).not.toBe(oldKey);
      const d = await probeVideoDetails(defaultStorage.getAbsolutePath(after.key!));
      expect(Math.abs(d.durationSeconds - 3)).toBeLessThan(0.25);
      await expect(fs.access(defaultStorage.getAbsolutePath(oldKey))).rejects.toThrow(); // the file this cut replaced is gone
    }, 120_000);

    it('a failed clip can be fixed by giving it good times', async () => {
      const c = (await CreativeLabClip.findOne({ sourceId, start: 100 }))!;
      await request(app).put(`${base}/projects/${propA}/clips/${c._id}/trim`).set(auth('A')).send({ start: 2, end: 6 });
      await idle(sourceId);
      expect(await CreativeLabClip.findById(c._id)).toMatchObject({ status: 'READY', start: 2, end: 6 });
    }, 120_000);
  });

  describe('library: rename, tags, archive, filters, bulk', () => {
    it('renames, re-tags and re-categorises, and checks the input', async () => {
      const c = (await CreativeLabClip.findOne({ sourceId, start: 1.37 }))!;
      const patch = (b: object) => request(app).patch(`${base}/projects/${propA}/clips/${c._id}`).set(auth('A')).send(b);
      const ok = await patch({ name: 'Kitchen island', tags: ['  Island ', '#Granite', 'island'], category: 'kitchen' });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ name: 'Kitchen island', tags: ['island', 'granite'] });
      expect((await patch({ name: '   ' })).status).toBe(400);
      expect((await patch({ category: 'swimming_pool' })).status).toBe(400);
      expect((await CreativeLabClip.findById(c._id))!.name).toBe('Kitchen island');
    });

    it('filters by category, tag, source video and name, and offers the tags that exist', async () => {
      expect((await clipsOf('A', propA, '?category=bedroom')).clips.every((c) => c.category === 'bedroom')).toBe(true);
      expect((await clipsOf('A', propA, '?tag=granite')).clips.map((c) => c.name)).toEqual(['Kitchen island']);
      expect((await clipsOf('A', propA, `?sourceId=${sourceId}`)).clips.length).toBe(3);
      expect((await clipsOf('A', propA, '?sourceId=' + new mongoose.Types.ObjectId())).clips).toHaveLength(0);
      expect((await clipsOf('A', propA, '?q=island')).clips).toHaveLength(1);
      expect((await clipsOf('A', propA, '?q=%5B(')).clips).toHaveLength(0); // special characters in a search are harmless
      expect((await clipsOf('A', propA)).facets.tags).toEqual(expect.arrayContaining(['granite', 'island', 'bedroom']));
      expect((await request(app).get(`${base}/projects/${propA}/clips?category=nonsense`).set(auth('A'))).status).toBe(400);
    });

    it('shows clips only under their own property', async () => {
      expect((await clipsOf('A', propA2)).clips).toHaveLength(0);
    });

    it('archives and restores one clip without deleting anything', async () => {
      const c = (await CreativeLabClip.findOne({ sourceId, start: 1.37 }))!;
      await request(app).post(`${base}/projects/${propA}/clips/${c._id}/archive`).set(auth('A'));
      expect((await clipsOf('A', propA)).clips.map((x) => x._id)).not.toContain(String(c._id));
      expect((await clipsOf('A', propA, '?status=archived')).clips.map((x) => x._id)).toEqual([String(c._id)]);
      await fs.access(defaultStorage.getAbsolutePath((await CreativeLabClip.findById(c._id))!.key!)); // the file is still there
      await request(app).post(`${base}/projects/${propA}/clips/${c._id}/restore`).set(auth('A'));
      expect((await clipsOf('A', propA)).clips.map((x) => x._id)).toContain(String(c._id));
    });

    it('applies a bulk action to several clips at once', async () => {
      const ids = (await clipsOf('A', propA)).clips.map((c) => c._id as string);
      const bulk = (b: object) => request(app).post(`${base}/projects/${propA}/clips/bulk`).set(auth('A')).send({ ids, ...b });
      expect((await bulk({ action: 'addTags', tags: ['Show-flat'] })).body.data.changed).toBe(3);
      expect((await clipsOf('A', propA, '?tag=show-flat')).clips).toHaveLength(3);
      expect((await bulk({ action: 'setCategory', category: 'interior' })).status).toBe(200);
      expect((await clipsOf('A', propA, '?category=interior')).clips).toHaveLength(3);
      expect((await bulk({ action: 'archive' })).status).toBe(200);
      expect((await clipsOf('A', propA)).clips).toHaveLength(0);
      expect((await bulk({ action: 'restore' })).status).toBe(200);
      expect((await clipsOf('A', propA)).clips).toHaveLength(3);
      expect((await bulk({ action: 'addTags', tags: [] })).status).toBe(400);
    });
  });

  describe('isolation', () => {
    it('another client gets "not found" everywhere, and nothing changes', async () => {
      const c = (await CreativeLabClip.findOne({ sourceId, start: 1.37 }))!;
      const before = JSON.stringify((await CreativeLabClip.findById(c._id))!.toObject());
      const b = auth('B');
      const results = await Promise.all([
        request(app).get(`${base}/projects/${propA}/clips`).set(b),
        request(app).get(`${base}/projects/${propA}/clips/${c._id}`).set(b),
        request(app).get(`${base}/projects/${propB}/clips/${c._id}`).set(b), // their own property, our clip
        request(app).patch(`${base}/projects/${propA}/clips/${c._id}`).set(b).send({ name: 'Hacked' }),
        request(app).put(`${base}/projects/${propA}/clips/${c._id}/trim`).set(b).send({ start: 1, end: 4 }),
        request(app).post(`${base}/projects/${propA}/clips/${c._id}/archive`).set(b),
        request(app).post(`${base}/projects/${propA}/sources/${sourceId}/extract`).set(b),
        request(app).post(`${base}/projects/${propB}/clips/bulk`).set(b).send({ ids: [String(c._id)], action: 'archive' }),
      ]);
      for (const r of results) expect(r.status).toBe(404);
      expect(JSON.stringify((await CreativeLabClip.findById(c._id))!.toObject())).toBe(before);
    });

    it('a clip of one property is not reachable through another property of the same client', async () => {
      const c = (await CreativeLabClip.findOne({ sourceId, start: 1.37 }))!;
      expect((await request(app).get(`${base}/projects/${propA2}/clips/${c._id}`).set(auth('A'))).status).toBe(404);
      expect((await request(app).patch(`${base}/projects/${propA2}/clips/${c._id}`).set(auth('A')).send({ name: 'x' })).status).toBe(404);
      const res = await request(app).post(`${base}/projects/${propA2}/clips/bulk`).set(auth('A')).send({ ids: [String(c._id)], action: 'archive' });
      expect(res.status).toBe(404);
      expect((await CreativeLabClip.findById(c._id))!.archived).toBe(false);
    });

    it('a bulk action with one foreign id changes nothing at all', async () => {
      const mine = (await clipsOf('A', propA)).clips.map((c) => c._id as string);
      const foreign = new mongoose.Types.ObjectId().toString();
      const res = await request(app).post(`${base}/projects/${propA}/clips/bulk`).set(auth('A')).send({ ids: [...mine, foreign], action: 'archive' });
      expect(res.status).toBe(404);
      expect((await clipsOf('A', propA)).clips).toHaveLength(mine.length);
    });

    it('an archived property takes no cutting or editing, but its clips can still be read', async () => {
      const p = await property('A', 'Archived lib');
      const sid = await readySource('A', p);
      await CreativeLabSource.updateOne({ _id: sid }, { $set: { status: 'ANALYZED', moments: [moment(1, 5)] } });
      await request(app).post(`${base}/projects/${p}/clips/bulk`).set(auth('A')).send({ ids: [new mongoose.Types.ObjectId().toString()], action: 'archive' }); // no-op 404
      await request(app).post(`${base}/projects/${p}/archive`).set(auth('A'));
      expect((await request(app).post(`${base}/projects/${p}/sources/${sid}/extract`).set(auth('A'))).status).toBe(409);
      expect((await request(app).get(`${base}/projects/${p}/clips`).set(auth('A'))).status).toBe(200);
    }, 120_000);
  });

  describe('restart', () => {
    it('cutting is free, so a cut that was interrupted simply continues after a restart', async () => {
      const s = (await CreativeLabSource.findById(sourceId))!;
      const clip = await CreativeLabClip.create({
        organizationId: s.organizationId, projectId: s.projectId, sourceId, createdBy: s.createdBy, name: 'Interrupted', start: 3, end: 7, duration: 4, category: 'other', status: 'PROCESSING',
      });
      await CreativeLabJob.create({ projectId: s.projectId, sourceId, createdBy: s.createdBy, type: 'extract', status: 'RUNNING', attempts: 1, clipIds: [clip._id] });
      expect(await resumeJobs()).toBe(1);
      await idle(sourceId);
      expect(await CreativeLabClip.findById(clip._id)).toMatchObject({ status: 'READY' });
    }, 120_000);
  });
});
