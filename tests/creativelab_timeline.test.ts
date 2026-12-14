import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { Organization } from '../src/models/Organization.js';
import { User } from '../src/models/User.js';
import { Membership } from '../src/models/Membership.js';
import { generateAccessToken } from '../src/utils/token.js';
import { probeVideoDetails, runFfmpeg } from '../src/utils/ffmpeg.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { CreativeLabClip, type ICreativeLabClip } from '../src/modules/creativelab/clips/model.js';
import sharp from 'sharp';
import { buildCaptionAss, coverFilter, fitGraph, renderEndCard, smartFocus } from '../src/modules/creativelab/clips/framing.js';
import { CreativeLabTimeline, END_CARD_SECONDS, FADE, autoArrange, buildVideoGraph, markStaleRenders, parseStoryboard, setTimelineSizeOverride, totalSeconds, waitForRenders } from '../src/modules/creativelab/clips/timeline.js';
import { MockAIProvider } from './fakes/fakeAIProvider.js';

const base = '/api/v1/admin/creative-lab';

const fake = (o: Partial<ICreativeLabClip>) => ({ _id: new Types.ObjectId(), sourceId: new Types.ObjectId(), name: 'c', duration: 8, quality: 0.8, usefulness: 0.7, category: 'other', status: 'READY', archived: false, ...o }) as unknown as ICreativeLabClip;

describe('timeline: unit rules', () => {
  it('works out the length with fades overlapping the clips', () => {
    expect(totalSeconds([{ inSec: 0, outSec: 5 }, { inSec: 0, outSec: 4 }, { inSec: 1, outSec: 4 }])).toBeCloseTo(12 - 2 * FADE, 2);
    expect(totalSeconds([{ inSec: 0, outSec: 5 }, { inSec: 0, outSec: 4 }], 'cut')).toBe(9);
  });

  it('builds a 9:16 graph: every clip cropped to fill, fades start where the earlier clip ends', () => {
    const { graph, label, total } = buildVideoGraph([{ inSec: 0, outSec: 5 }, { inSec: 1, outSec: 5 }, { inSec: 0, outSec: 3 }], { width: 1080, height: 1920, transition: 'fade' });
    expect(graph[0]).toContain('scale=1080:1920:force_original_aspect_ratio=increase');
    expect(graph[0]).toContain('crop=1080:1920');
    expect(graph[0]).toContain('trim=start=0.000:end=5.000');
    expect(graph[1]).toContain('trim=start=1.000:end=5.000');
    expect(graph.filter((g) => g.includes('xfade')).map((g) => /offset=([\d.]+)/.exec(g)![1])).toEqual(['4.600', '8.200']);
    expect(label).toBe('vout');
    expect(total).toBeCloseTo(12 - 2 * FADE, 2);
    expect(buildVideoGraph([{ inSec: 0, outSec: 5 }, { inSec: 0, outSec: 4 }], { width: 10, height: 20, transition: 'cut' }).graph.at(-1)).toContain('concat=n=2');
  });

  it('crops a wide clip at the chosen spot, and only trims top and bottom of a clip that is already tall', () => {
    const f = coverFilter({ srcW: 1280, srcH: 720, W: 1080, H: 1920, framing: 'smart', focusX: 0.8 });
    expect(f).toContain('scale=-2:1920');
    expect(f).toContain("crop=1080:1920:'(iw-1080)*0.8':0");
    expect(coverFilter({ srcW: 1280, srcH: 720, W: 1080, H: 1920, framing: 'center' })).toContain('force_original_aspect_ratio=increase');
    expect(coverFilter({ srcW: 720, srcH: 1280, W: 1080, H: 1920, framing: 'smart', focusX: 0.9 })).toContain('force_original_aspect_ratio=increase');
    expect(fitGraph('a', 'b', 1920, 1080).join(';')).toMatch(/boxblur.*overlay=\(W-w\)\/2:\(H-h\)\/2/);
  });

  it('keeps captions above the bottom zone (380 px of 1920) and inside the side margins, scaled to the real size', () => {
    const big = buildCaptionAss({ aspect: '9:16', width: 1080, height: 1920, lines: [{ text: 'Spacious {living} room', start: 1, end: 4 }] });
    expect(big).toMatch(/Style: Cap,Noto Sans,64,.*,2,64,64,400,1/);
    expect(big).toContain('Spacious living room'); // braces are removed so text cannot be read as a style command
    const small = buildCaptionAss({ aspect: '9:16', width: 270, height: 480, lines: [] });
    expect(small).toMatch(/,2,16,16,100,1/);
    expect(buildCaptionAss({ aspect: '16:9', width: 1920, height: 1080, lines: [] })).toMatch(/,2,160,160,110,1/);
  });

  it('puts a closing card at the end of the graph, after the last fade', () => {
    const g = buildVideoGraph([{ inSec: 0, outSec: 5 }, { inSec: 0, outSec: 4 }, { inSec: 0, outSec: END_CARD_SECONDS, card: true }], { width: 108, height: 192, transition: 'fade' });
    expect(g.graph.some((l) => l.includes('trim=duration=3.500'))).toBe(true);
    expect(g.total).toBeCloseTo(9 + END_CARD_SECONDS - 2 * FADE, 2);
    expect(g.starts).toEqual([0, 4.6, 8.2]);
  });

  it('arranges clips in story order, never twice, close to the target', () => {
    const clips = [
      fake({ category: 'bedroom' }), fake({ category: 'exterior' }), fake({ category: 'kitchen' }), fake({ category: 'kitchen', usefulness: 0.2, quality: 0.2 }),
      fake({ category: 'living_room' }), fake({ category: 'balcony_view' }), fake({ category: 'other', status: 'FAILED' } as never), fake({ category: 'amenities', archived: true }),
    ];
    const items = autoArrange(clips, 14);
    const cats = items.map((i) => clips.find((c) => String(c._id) === i.clipId)!.category);
    expect([...new Set(cats)]).toEqual(['exterior', 'living_room', 'kitchen', 'bedroom', 'balcony_view']); // story order
    expect(new Set(items.map((i) => i.clipId)).size).toBe(items.length);
    expect(items.map((i) => i.clipId)).not.toContain(String(clips[6]._id)); // not cut
    expect(items.map((i) => i.clipId)).not.toContain(String(clips[7]._id)); // archived
    expect(totalSeconds(items.map((i) => ({ inSec: i.inSec!, outSec: i.outSec! })))).toBeGreaterThanOrEqual(12);
  });

  it('keeps from the AI answer only clips that were offered, once each, with seconds inside the clip', () => {
    const a = fake({ duration: 6 });
    const b = fake({ duration: 9 });
    const out = parseStoryboard({ order: [{ id: String(b._id), seconds: 99 }, { id: 'made-up', seconds: 3 }, { id: String(b._id), seconds: 2 }, { id: String(a._id), seconds: 0.2 }] }, [a, b]);
    expect(out.items).toEqual([{ clipId: String(b._id), inSec: 0, outSec: 9 }, { clipId: String(a._id), inSec: 0, outSec: 1 }]);
    expect(out.problems).toHaveLength(2);
    expect(parseStoryboard({ nope: 1 }, [a]).items).toEqual([]);
  });
});

describe('timeline composer', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const users: Record<string, { token: string; orgId: string }> = {};
  const auth = (k: string) => ({ Authorization: `Bearer ${users[k].token}` });
  const work = path.resolve(process.cwd(), 'storage', 'scratch', `timeline-test-${process.pid}`);
  const keys: string[] = [];
  let propA = '';
  let propA2 = '';
  let propB = '';
  const clipIds: Record<string, string> = {};
  const shas: Record<string, string> = {};

  const makeClient = async (key: string) => {
    const org = await Organization.create({ name: `TL ${key} Realty`, slug: `tl-${key.toLowerCase()}` });
    const user = await User.create({ email: `owner@tl-${key.toLowerCase()}.test`, fullName: `Owner ${key}`, passwordHash: await bcrypt.hash('Password123!', 4) });
    await Membership.create({ organizationId: org._id, userId: user._id, role: 'org_owner', status: 'ACTIVE' });
    users[key] = { orgId: org._id.toString(), token: generateAccessToken({ userId: user._id.toString(), email: user.email, isPlatformAdmin: false, organizationId: org._id.toString(), role: 'org_owner' }) };
  };
  const property = async (k: string, name: string) => (await request(app).post(`${base}/projects`).set(auth(k)).send({ name, infoText: `${name} facts` })).body.data._id as string;
  /** a READY clip: a real small mp4 stored where the library keeps clips */
  const makeClip = async (k: string, project: string, name: string, category: string, seconds: number, size = '640x360') => {
    const key = `creative-lab/${users[k].orgId}/clips/${crypto.randomUUID()}.mp4`;
    const abs = defaultStorage.getAbsolutePath(key);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25:duration=${seconds}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', abs]);
    keys.push(key);
    const c = await CreativeLabClip.create({
      organizationId: users[k].orgId, projectId: project, createdBy: new Types.ObjectId(), sourceId: new Types.ObjectId(), name, start: 0, end: seconds, duration: seconds, description: `${name} shot`, category, tags: [],
      quality: 0.8, usefulness: 0.7, key, url: defaultStorage.getUrl(key), sizeBytes: 1, status: 'READY',
    });
    return String(c._id);
  };
  const waitDone = async (k: string, project: string, id: string) => {
    for (let i = 0; i < 600; i++) {
      const t = (await request(app).get(`${base}/projects/${project}/timelines/${id}`).set(auth(k))).body.data;
      if (t.status === 'DONE' || t.status === 'FAILED') return t;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('render never finished');
  };
  const create = (k: string, project: string, body: unknown) => request(app).post(`${base}/projects/${project}/timelines`).set(auth(k)).send(body as object);

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    setTimelineSizeOverride({ width: 270, height: 480 }); // small, so tests are quick; the shape is what is checked
    await makeClient('A');
    await makeClient('B');
    propA = await property('A', 'Timeline One');
    propA2 = await property('A', 'Timeline Two');
    propB = await property('B', 'Other client');
    await fs.mkdir(work, { recursive: true });
    clipIds.ext = await makeClip('A', propA, 'Front', 'exterior', 5);
    clipIds.liv = await makeClip('A', propA, 'Living', 'living_room', 6);
    clipIds.kit = await makeClip('A', propA, 'Kitchen', 'kitchen', 4);
    clipIds.other2 = await makeClip('A', propA2, 'Other property clip', 'exterior', 5);
    clipIds.foreign = await makeClip('B', propB, 'Other client clip', 'exterior', 5);
    for (const [n, id] of Object.entries(clipIds)) shas[n] = crypto.createHash('sha256').update(await fs.readFile(defaultStorage.getAbsolutePath((await CreativeLabClip.findById(id))!.key!))).digest('hex');
  }, 180_000);

  afterAll(async () => {
    await waitForRenders();
    for (const t of await CreativeLabTimeline.find({})) if (t.output?.key) keys.push(t.output.key);
    for (const k of keys) await defaultStorage.delete(k).catch(() => undefined);
    setTimelineSizeOverride(null);
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });

  describe('edit list', () => {
    it('saves a valid list and shows it as plain JSON', async () => {
      const r = await create('A', propA, { name: 'Tour', items: [{ clipId: clipIds.ext, inSec: 0.5, outSec: 4 }, { clipId: clipIds.liv }] });
      expect(r.status).toBe(201);
      expect(r.body.data).toMatchObject({ name: 'Tour', origin: 'manual', status: 'DRAFT', aspect: '9:16' });
      expect(r.body.data.seconds).toBeCloseTo(3.5 + 6 - FADE, 2);
      const j = await request(app).get(`${base}/projects/${propA}/timelines/${r.body.data._id}/edit-list`).set(auth('A'));
      expect(j.body.data.items).toEqual([{ clipId: clipIds.ext, inSec: 0.5, outSec: 4, framing: 'smart' }, { clipId: clipIds.liv, inSec: 0, outSec: 6, framing: 'smart' }]);
    });

    it('refuses lists that do not make sense, in plain words', async () => {
      const bad = async (items: unknown[], code: string) => {
        const r = await create('A', propA, { name: 'x', items });
        expect(r.status).toBe(400);
        expect(r.body.error.code).toBe(code);
      };
      await bad([{ clipId: clipIds.ext, inSec: 3, outSec: 99 }], 'TIMELINE_BAD_RANGE');
      await bad([{ clipId: clipIds.ext, inSec: 2, outSec: 2.4 }], 'TIMELINE_BAD_RANGE');
      await bad([{ clipId: clipIds.ext, inSec: 0, outSec: 2 }], 'TIMELINE_TOO_SHORT');
      await bad([{ clipId: 'nope' }], 'TIMELINE_BAD_CLIP');
      await bad([{ clipId: clipIds.other2 }], 'TIMELINE_BAD_CLIP'); // another property of the same client
      await bad([{ clipId: clipIds.foreign }], 'TIMELINE_BAD_CLIP'); // another client
      expect((await create('A', propA, { name: 'x', items: [] })).status).toBe(400);
    });

    it('does not accept an archived clip or one that is not cut', async () => {
      const arch = await makeClip('A', propA, 'Archived', 'bedroom', 4);
      await CreativeLabClip.updateOne({ _id: arch }, { archived: true });
      const failed = await makeClip('A', propA, 'Failed', 'bedroom', 4);
      await CreativeLabClip.updateOne({ _id: failed }, { status: 'FAILED' });
      expect((await create('A', propA, { name: 'x', items: [{ clipId: arch }] })).body.error.code).toBe('TIMELINE_CLIP_ARCHIVED');
      expect((await create('A', propA, { name: 'x', items: [{ clipId: failed }] })).body.error.code).toBe('TIMELINE_CLIP_NOT_READY');
    });

    it('can be changed, and a change after a finished video makes it a draft again', async () => {
      const t = (await create('A', propA, { name: 'Edit me', items: [{ clipId: clipIds.ext }, { clipId: clipIds.kit }] })).body.data;
      await CreativeLabTimeline.updateOne({ _id: t._id }, { status: 'DONE' });
      const put = await request(app).put(`${base}/projects/${propA}/timelines/${t._id}`).set(auth('A')).send({ name: 'Edited', items: [{ clipId: clipIds.kit }, { clipId: clipIds.ext }] });
      expect(put.status).toBe(200);
      expect(put.body.data).toMatchObject({ name: 'Edited', status: 'DRAFT' });
      expect(put.body.data.items.map((i: any) => i.clipId)).toEqual([clipIds.kit, clipIds.ext]);
    });
  });

  describe('storyboard', () => {
    it('arranges clips for free, with no AI request', async () => {
      MockAIProvider.storyboardCalls = 0;
      const r = await request(app).post(`${base}/projects/${propA}/timelines/auto`).set(auth('A')).send({ targetSeconds: 12 });
      expect(r.status).toBe(201);
      expect(r.body.data.origin).toBe('auto');
      const cats = r.body.data.items.map((i: any) => i.clip.category);
      expect(cats.slice(0, 3)).toEqual(['exterior', 'living_room', 'kitchen']);
      expect(r.body.data.items.every((i: any) => i.clip.status === 'READY')).toBe(true);
      expect(MockAIProvider.storyboardCalls).toBe(0);
    });

    it('says there is nothing to arrange when a property has no cut clips', async () => {
      const empty = await property('A', 'Empty');
      const r = await request(app).post(`${base}/projects/${empty}/timelines/auto`).set(auth('A')).send({});
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('NO_CLIPS');
    });

    it('shows a dollar estimate and calls Gemini only after approval', async () => {
      MockAIProvider.storyboardCalls = 0;
      const est = await request(app).get(`${base}/projects/${propA}/timelines/ai/estimate?targetSeconds=20`).set(auth('A'));
      expect(est.body.data.estimate).toMatchObject({ requests: 1, clips: 3 });
      expect(est.body.data.estimate.price.totalMaxUsd).toBeGreaterThan(0);
      expect(est.body.data.estimate.price.totalMaxUsd).toBeLessThan(0.01);
      expect(est.body.data.estimate.note).toMatch(/no video/i);
      const no = await request(app).post(`${base}/projects/${propA}/timelines/ai`).set(auth('A')).send({ targetSeconds: 20 });
      expect(no.status).toBe(400);
      expect(no.body.error.code).toBe('APPROVAL_REQUIRED');
      expect(MockAIProvider.storyboardCalls).toBe(0);
      const yes = await request(app).post(`${base}/projects/${propA}/timelines/ai`).set(auth('A')).send({ targetSeconds: 20, approve: true });
      expect(yes.status).toBe(201);
      expect(yes.body.data.origin).toBe('ai');
      expect(MockAIProvider.storyboardCalls).toBe(1);
      expect(MockAIProvider.lastStoryboardPrompt).toContain(clipIds.ext);
      expect(MockAIProvider.lastStoryboardPrompt).not.toContain(clipIds.foreign); // only this property's clips are sent
      expect(MockAIProvider.lastStoryboardPrompt).not.toMatch(/Timeline One facts/);
    });

    it('drops invented or repeated clips from the AI answer, and falls back to the free arrangement when nothing usable is left', async () => {
      MockAIProvider.storyboardAnswer = { order: [{ id: clipIds.kit, seconds: 3 }, { id: 'invented', seconds: 3 }, { id: clipIds.kit, seconds: 3 }, { id: clipIds.ext, seconds: 4 }] };
      const some = await request(app).post(`${base}/projects/${propA}/timelines/ai`).set(auth('A')).send({ approve: true });
      expect(some.body.data.items.map((i: any) => i.clipId)).toEqual([clipIds.kit, clipIds.ext]);
      expect(some.body.data.notes.join(' ')).toMatch(/does not exist/);
      MockAIProvider.storyboardAnswer = { order: [{ id: clipIds.foreign, seconds: 3 }] };
      const none = await request(app).post(`${base}/projects/${propA}/timelines/ai`).set(auth('A')).send({ approve: true });
      expect(none.status).toBe(201);
      expect(none.body.data.origin).toBe('auto');
      expect(none.body.data.notes.join(' ')).toMatch(/free automatic arrangement/);
      MockAIProvider.storyboardAnswer = new Error('model overloaded');
      const broke = await request(app).post(`${base}/projects/${propA}/timelines/ai`).set(auth('A')).send({ approve: true });
      expect(broke.status).toBe(201);
      expect(broke.body.data.origin).toBe('auto');
      MockAIProvider.storyboardAnswer = null;
    });
  });

  describe('render', () => {
    it('makes a 9:16 video of the right length from landscape clips, and leaves the clips untouched', async () => {
      const t = (await create('A', propA, { name: 'Render me', endCard: false, items: [{ clipId: clipIds.ext, inSec: 0, outSec: 4 }, { clipId: clipIds.liv, inSec: 1, outSec: 5 }, { clipId: clipIds.kit, inSec: 0, outSec: 3 }] })).body.data;
      const go = await request(app).post(`${base}/projects/${propA}/timelines/${t._id}/render`).set(auth('A'));
      expect(go.status).toBe(202);
      const done = await waitDone('A', propA, t._id);
      expect(done.status).toBe('DONE');
      expect(done.progress).toBe(100);
      expect(done.output).toMatchObject({ width: 270, height: 480 });
      expect(done.output).not.toHaveProperty('key');
      expect(done.output.durationSeconds).toBeCloseTo(11 - 2 * FADE, 0);
      const doc = (await CreativeLabTimeline.findById(t._id))!;
      const d = await probeVideoDetails(defaultStorage.getAbsolutePath(doc.output!.key));
      expect(d).toMatchObject({ width: 270, height: 480, orientation: 'portrait', codec: 'h264' });
      expect(doc.output!.key).toContain(`creative-lab/${users.A.orgId}/timelines/`);
      expect(doc.steps.length).toBeGreaterThanOrEqual(3);
      for (const n of ['ext', 'liv', 'kit']) {
        expect(crypto.createHash('sha256').update(await fs.readFile(defaultStorage.getAbsolutePath((await CreativeLabClip.findById(clipIds[n]))!.key!))).digest('hex')).toBe(shas[n]);
      }
    }, 180_000);

    it('fails with a clear reason when a clip was archived after the list was saved, and works again once it is back', async () => {
      const c = await makeClip('A', propA, 'Soon archived', 'bathroom', 5);
      const t = (await create('A', propA, { name: 'Will fail', endCard: false, items: [{ clipId: clipIds.ext }, { clipId: c }] })).body.data;
      await CreativeLabClip.updateOne({ _id: c }, { archived: true });
      const no = await request(app).post(`${base}/projects/${propA}/timelines/${t._id}/render`).set(auth('A'));
      expect(no.status).toBe(400);
      expect(no.body.error.code).toBe('TIMELINE_CLIP_ARCHIVED');
      await CreativeLabClip.updateOne({ _id: c }, { archived: false });
      await request(app).post(`${base}/projects/${propA}/timelines/${t._id}/render`).set(auth('A'));
      expect((await waitDone('A', propA, t._id)).status).toBe('DONE');
    }, 180_000);

    it('marks a render left running by a restart as failed, and it can be run again', async () => {
      const t = (await create('A', propA, { name: 'Interrupted', endCard: false, items: [{ clipId: clipIds.ext }, { clipId: clipIds.kit }] })).body.data;
      await CreativeLabTimeline.updateOne({ _id: t._id }, { status: 'RENDERING' });
      expect(await markStaleRenders()).toBeGreaterThanOrEqual(1);
      const after = (await request(app).get(`${base}/projects/${propA}/timelines/${t._id}`).set(auth('A'))).body.data;
      expect(after.status).toBe('FAILED');
      expect(after.error).toMatch(/restarted/);
      await request(app).post(`${base}/projects/${propA}/timelines/${t._id}/render`).set(auth('A'));
      expect((await waitDone('A', propA, t._id)).status).toBe('DONE');
    }, 180_000);

    it('keeps a property from being archived while a video is being made', async () => {
      const p = await property('A', 'Busy');
      const c = await makeClip('A', p, 'Busy clip', 'exterior', 4);
      const t = (await create('A', p, { name: 'x', items: [{ clipId: c }] })).body.data;
      await CreativeLabTimeline.updateOne({ _id: t._id }, { status: 'RENDERING' });
      const r = await request(app).post(`${base}/projects/${p}/archive`).set(auth('A'));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('PROPERTY_BUSY');
      await CreativeLabTimeline.updateOne({ _id: t._id }, { status: 'DONE' });
    });
  });

  describe('smart crop, 16:9, captions and closing card', () => {
    /** a 1280x720 clip where one half is flat grey and the other has detail */
    const splitClip = async (detail: 'left' | 'right') => {
      const key = `creative-lab/${users.A.orgId}/clips/${crypto.randomUUID()}.mp4`;
      const abs = defaultStorage.getAbsolutePath(key);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const [l, r] = detail === 'right' ? ['color=gray:s=640x720:r=25:d=4', 'testsrc2=s=640x720:r=25:d=4'] : ['testsrc2=s=640x720:r=25:d=4', 'color=gray:s=640x720:r=25:d=4'];
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', l, '-f', 'lavfi', '-i', r, '-filter_complex', 'hstack', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', abs]);
      keys.push(key);
      return { abs, key };
    };

    it('crops towards the detail, not always the middle', async () => {
      const right = await splitClip('right');
      const left = await splitClip('left');
      expect(await smartFocus(right.abs, 0, 4, 1280, 720, 1080, 1920, work)).toBeGreaterThan(0.65);
      expect(await smartFocus(left.abs, 0, 4, 1280, 720, 1080, 1920, work)).toBeLessThan(0.35);
      expect(await smartFocus(right.abs, 0, 4, 720, 1280, 1080, 1920, work)).toBe(0.5); // already tall: nothing to choose
    });

    it('draws only the details that were given on the closing card', async () => {
      const a = path.join(work, 'cardA.png');
      const b = path.join(work, 'cardB.png');
      const base = { aspect: '9:16' as const, width: 270, height: 480, title: 'Green Heights', accent: '#E0B44D', notes: ['Real property footage'] };
      const none = await renderEndCard(base, a);
      const full = await renderEndCard({ ...base, rera: 'PBRERA-TEST-1', contact: '+91 90000 00000', developer: 'Test Developers' }, b);
      expect(await sharp(a).metadata()).toMatchObject({ width: 270, height: 480 });
      expect(none.map((t) => t.text)).toEqual(['Green Heights', 'Real property footage']); // no contact, developer or RERA is made up
      expect(full.map((t) => t.text)).toEqual(['Green Heights', 'By Test Developers', '+91 90000 00000', 'RERA: PBRERA-TEST-1', 'Real property footage']);
      const wide = await renderEndCard({ ...base, width: 1080, height: 1920, title: 'An Extremely Long Property Name Of Phase Two' }, a);
      expect(wide[0].size * 0.52 * wide[0].text.length).toBeLessThanOrEqual(1080 - 128 + 1); // fits inside the side margins
      expect(wide.every((t) => t.y < 1920 - 380 || t.size < 30)).toBe(true); // main text is above the bottom zone; only small notes sit lower
    });

    it('makes a 16:9 video with a closing card, from landscape and portrait clips', async () => {
      const portrait = await makeClip('A', propA, 'Portrait clip', 'balcony_view', 4, '360x640');
      const t = (await create('A', propA, { name: 'Wide', aspect: '16:9', items: [{ clipId: clipIds.ext, inSec: 0, outSec: 4 }, { clipId: portrait, framing: 'fit' }, { clipId: clipIds.liv, inSec: 0, outSec: 4, framing: 'center' }] })).body.data;
      expect(t.aspect).toBe('16:9');
      expect(t.endCard).toBe(true);
      await request(app).post(`${base}/projects/${propA}/timelines/${t._id}/render`).set(auth('A'));
      const done = await waitDone('A', propA, t._id);
      expect(done.error).toBeUndefined();
      expect(done.status).toBe('DONE');
      expect(done.output).toMatchObject({ width: 480, height: 270 });
      expect(done.output.durationSeconds).toBeCloseTo(12 - 2 * FADE + END_CARD_SECONDS - FADE, 0);
      expect(done.notes.join(' ')).toMatch(/blurred copy/);
      expect(done.notes.join(' ')).toMatch(/closing card/);
    }, 180_000);

    it('mixes a chosen music file under the video, and refuses a file that is not a music file', async () => {
      const key = `video-lab/library/${crypto.randomUUID()}.wav`;
      const abs = defaultStorage.getAbsolutePath(key);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', abs]); // shorter than the video: it is looped
      keys.push(key);
      const bad = await create('A', propA, { name: 'x', music: { key: 'creative-lab/x/clips/a.mp4' }, items: [{ clipId: clipIds.ext }, { clipId: clipIds.kit }] });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('REEL_BAD_MUSIC');
      const t = (await create('A', propA, { name: 'With music', endCard: false, music: { key, volume: 0.5 }, items: [{ clipId: clipIds.ext, inSec: 0, outSec: 4 }, { clipId: clipIds.kit, inSec: 0, outSec: 4 }] })).body.data;
      expect(t.music).toMatchObject({ volume: 0.5 });
      expect(t.music).not.toHaveProperty('key');
      await request(app).post(`${base}/projects/${propA}/timelines/${t._id}/render`).set(auth('A'));
      const done = await waitDone('A', propA, t._id);
      expect(done.status).toBe('DONE');
      const d = await probeVideoDetails(defaultStorage.getAbsolutePath((await CreativeLabTimeline.findById(t._id))!.output!.key));
      expect(d.hasAudio).toBe(true);
      expect(Math.abs(d.durationSeconds - (8 - FADE))).toBeLessThan(0.5);
    }, 180_000);

    it('burns captions in above the bottom zone, and not when captions are switched off', async () => {
      const frame = async (t: any, at: number, out: string) => {
        const doc = (await CreativeLabTimeline.findById(t._id))!;
        await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(at), '-i', defaultStorage.getAbsolutePath(doc.output!.key), '-frames:v', '1', out]);
        return out;
      };
      const make = async (name: string, captions: boolean, caption?: string) => {
        const t = (await create('A', propA, { name, endCard: false, captions, items: [{ clipId: clipIds.liv, inSec: 0, outSec: 6, caption }, { clipId: clipIds.ext, inSec: 0, outSec: 4 }] })).body.data;
        await request(app).post(`${base}/projects/${propA}/timelines/${t._id}/render`).set(auth('A'));
        expect((await waitDone('A', propA, t._id)).status).toBe('DONE');
        return t;
      };
      const plain = await make('No captions', true);
      const withCap = await make('With caption', true, 'Bright living room with garden view');
      const off = await make('Captions off', false, 'Bright living room with garden view');
      const rows = async (f: string, from: number, to: number) => sharp(f).extract({ left: 0, top: from, width: 270, height: to - from }).raw().toBuffer();
      const d = async (a: string, b: string, from: number, to: number) => { const [x, y] = await Promise.all([rows(a, from, to), rows(b, from, to)]); let s = 0; for (let i = 0; i < x.length; i++) s += Math.abs(x[i] - y[i]); return s; };
      const A = await frame(plain, 2, path.join(work, 'capA.png'));
      const B = await frame(withCap, 2, path.join(work, 'capB.png'));
      const C = await frame(off, 2, path.join(work, 'capC.png'));
      // two separate encodes always differ a little; a caption makes the band where it sits differ far more than the top
      const band = await d(A, B, 300, 400); // text sits at about 80 % of the height, above the bottom 20 %
      expect(band).toBeGreaterThan(3 * (await d(A, B, 0, 100)));
      expect(await d(A, C, 300, 400)).toBeLessThan(band / 2); // switched off: no caption
    }, 240_000);
  });

  describe('isolation', () => {
    it('hides timelines from other clients and from other properties', async () => {
      const t = (await create('A', propA, { name: 'Private', items: [{ clipId: clipIds.ext }, { clipId: clipIds.kit }] })).body.data;
      for (const [method, suffix] of [['get', ''], ['get', '/edit-list'], ['post', '/render'], ['post', '/archive']] as const) {
        expect((await request(app)[method](`${base}/projects/${propA}/timelines/${t._id}${suffix}`).set(auth('B'))).status).toBe(404);
        expect((await request(app)[method](`${base}/projects/${propA2}/timelines/${t._id}${suffix}`).set(auth('A'))).status).toBe(404);
      }
      expect((await request(app).put(`${base}/projects/${propA}/timelines/${t._id}`).set(auth('B')).send({ name: 'x', items: [{ clipId: clipIds.foreign }] })).status).toBe(404);
      const listA = await request(app).get(`${base}/projects/${propA}/timelines`).set(auth('A'));
      expect(listA.body.data[0].items[0].clip).toMatchObject({ name: expect.any(String), status: 'READY' }); // the list carries clip names and pictures
      const listB = await request(app).get(`${base}/projects/${propB}/timelines`).set(auth('B'));
      expect(listB.body.data).toEqual([]);
      expect((await request(app).get(`${base}/projects/${propA}/timelines`).set(auth('B'))).status).toBe(404);
      expect((await request(app).post(`${base}/projects/${propA}/timelines/auto`).set(auth('B')).send({})).status).toBe(404);
    });

    it('refuses changes on an archived property', async () => {
      const p = await property('A', 'Soon archived property');
      const c = await makeClip('A', p, 'A clip', 'exterior', 4);
      expect((await request(app).post(`${base}/projects/${p}/archive`).set(auth('A'))).status).toBe(200);
      const r = await create('A', p, { name: 'x', items: [{ clipId: c }] });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('PROJECT_ARCHIVED');
    });
  });
});
