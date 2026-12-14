import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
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
import { runFfmpeg } from '../src/utils/ffmpeg.js';
import { defaultStorage } from '../src/storage/localStorage.adapter.js';
import { CreativeLabProject } from '../src/modules/creativelab/model.js';
import { CreativeLabJob, CreativeLabSource } from '../src/modules/creativelab/clips/model.js';
import { resumeJobs } from '../src/modules/creativelab/clips/jobs.js';
import { CHUNK_BYTES } from '../src/modules/creativelab/clips/service.js';
import { estimateAnalysis, validateMoments } from '../src/modules/creativelab/clips/analysis.js';
import { weakStretches } from '../src/modules/creativelab/clips/prepass.js';
import { MockAIProvider } from './fakes/fakeAIProvider.js';

const base = '/api/v1/admin/creative-lab';

describe('clip library: unit rules (no server)', () => {
  const ctx = { duration: 60, analyzedSeconds: 60, sceneCuts: [10, 25.2], weak: [] as Array<{ start: number; end: number; reason: 'blurry' | 'shaky' | 'dark' }> };
  const m = (o: Record<string, unknown>) => ({ start: 0, end: 8, description: 'x', category: 'kitchen', tags: ['a'], quality: 0.8, usefulness: 0.8, ...o });

  it('keeps times inside the video and drops a start that is not before the end', () => {
    const r = validateMoments({ moments: [m({ start: 55, end: 90, description: 'late' }), m({ start: 20, end: 20, description: 'zero' }), m({ start: 30, end: 25, description: 'backwards' })] }, ctx);
    const late = r.moments.find((x) => x.description === 'late')!;
    expect(late.end).toBeLessThanOrEqual(60);
    expect(r.moments.find((x) => x.description === 'zero')!.dropped).toBe(true);
    expect(r.moments.find((x) => x.description === 'backwards')!.dropped).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/outside the video/);
  });

  it('moves a boundary onto a nearby shot cut, but not a far one', () => {
    const r = validateMoments({ moments: [m({ start: 9.7, end: 18 }), m({ start: 40, end: 48, description: 'far' })] }, ctx);
    expect(r.moments[0]).toMatchObject({ start: 10, snapped: true });
    expect(r.moments.find((x) => x.description === 'far')).toMatchObject({ start: 40, end: 48, snapped: false });
  });

  it('turns an unknown category into "other", cleans tags and clamps scores', () => {
    const r = validateMoments({ moments: [m({ category: 'swimming_pool', tags: ['  Pool ', 'pool', 7], quality: 9, usefulness: -2 })] }, ctx);
    expect(r.moments[0]).toMatchObject({ category: 'other', tags: ['pool'], quality: 0.9, usefulness: 0 });
  });

  it('cuts a moment longer than 15 s to 15 s and drops one shorter than 2 s', () => {
    const r = validateMoments({ moments: [m({ start: 30, end: 55, description: 'long' }), m({ start: 2, end: 3, description: 'tiny' })] }, ctx);
    expect(r.moments.find((x) => x.description === 'long')!.duration).toBe(15);
    expect(r.moments.find((x) => x.description === 'tiny')!.dropped).toBe(true);
  });

  it('drops the weaker of two overlapping moments', () => {
    const r = validateMoments({ moments: [m({ start: 30, end: 38, description: 'a', usefulness: 0.9 }), m({ start: 31, end: 39, description: 'b', usefulness: 0.4 })] }, ctx);
    expect(r.moments.filter((x) => !x.dropped).map((x) => x.description)).toEqual(['a']);
    expect(r.moments.find((x) => x.description === 'b')!.note).toMatch(/Same view/);
  });

  it('drops moments that sit mostly in blurry, shaky or dark footage', () => {
    const r = validateMoments({ moments: [m({ start: 40, end: 48, description: 'blur' }), m({ start: 50, end: 58, description: 'fine' })] }, { ...ctx, weak: [{ start: 38, end: 49, reason: 'blurry' }] });
    expect(r.moments.find((x) => x.description === 'blur')).toMatchObject({ dropped: true });
    expect(r.moments.find((x) => x.description === 'fine')!.dropped).toBeFalsy();
  });

  it('says so when the answer has no moments', () => {
    expect(validateMoments({ nothing: true }, ctx).warnings.length).toBeGreaterThan(0);
  });

  it('joins weak seconds into stretches and ignores a single odd second', () => {
    const sec = (t: number, sharp: number) => ({ t, sharp, bright: 120, jerk: 0 });
    const secs = [sec(0, 80), sec(1, 10), sec(2, 10), sec(3, 10), sec(4, 80), sec(5, 10), sec(6, 80)];
    expect(weakStretches(secs)).toEqual([{ start: 1, end: 4, reason: 'blurry' }]);
  });

  it('estimates exactly one request and shows the tokens and the money', () => {
    const e = estimateAnalysis(120);
    expect(e.requests).toBe(1);
    expect(e.videoTokens).toBe(120 * 263);
    // $0.30 per million input tokens and $2.50 per million output tokens
    expect(e.price!.inputUsd).toBeCloseTo(((120 * 263 + 900) * 0.3) / 1e6, 4);
    expect(e.price!.outputMaxUsd).toBeCloseTo(0.0075, 4);
    expect(e.price!.totalMaxUsd).toBeCloseTo(e.price!.inputUsd + e.price!.outputMaxUsd, 3);
    expect(estimateAnalysis(1800).secondsSent).toBe(600);
  });
});

describe('clip library: original videos', () => {
  let mongod: MongoMemoryServer;
  let app: ReturnType<typeof createApp>;
  const users: Record<string, { token: string; orgId: string }> = {};
  const auth = (k: string) => ({ Authorization: `Bearer ${users[k].token}` });
  const storedKeys: string[] = [];
  const work = path.resolve(process.cwd(), 'storage', 'scratch', `clips-test-${process.pid}`);
  let video: Buffer;
  let videoSha: string;
  let propA = '';
  let propA2 = '';
  let propB = '';

  const makeClient = async (key: string) => {
    const org = await Organization.create({ name: `Clips ${key} Realty`, slug: `clips-${key.toLowerCase()}` });
    const user = await User.create({ email: `owner@clips-${key.toLowerCase()}.test`, fullName: `Owner ${key}`, passwordHash: await bcrypt.hash('Password123!', 4) });
    await Membership.create({ organizationId: org._id, userId: user._id, role: 'org_owner', status: 'ACTIVE' });
    users[key] = { orgId: org._id.toString(), token: generateAccessToken({ userId: user._id.toString(), email: user.email, isPlatformAdmin: false, organizationId: org._id.toString(), role: 'org_owner' }) };
  };
  const property = async (k: string, name: string) => (await request(app).post(`${base}/projects`).set(auth(k)).send({ name, infoText: `${name} facts` })).body.data._id as string;

  /** Sends a file the way the browser does: announce, send parts, complete */
  const upload = async (k: string, project: string, data: Buffer, filename = 'walk.mp4', mimeType = 'video/mp4') => {
    const init = await request(app).post(`${base}/projects/${project}/sources`).set(auth(k)).send({ filename, sizeBytes: data.length, mimeType });
    expect(init.status).toBe(201);
    const id = init.body.data._id as string;
    const parts = Math.ceil(data.length / CHUNK_BYTES);
    for (let i = 0; i < parts; i++) {
      const r = await request(app).put(`${base}/projects/${project}/sources/${id}/parts/${i}`).set(auth(k)).set('Content-Type', 'application/octet-stream').send(data.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
      expect(r.status).toBe(200);
    }
    const done = await request(app).post(`${base}/projects/${project}/sources/${id}/complete`).set(auth(k));
    return { id, init, done };
  };
  const waitFor = async (id: string, statuses: string[]) => {
    for (let i = 0; i < 600; i++) {
      const s = await CreativeLabSource.findById(id);
      if (s && statuses.includes(s.status)) {
        const job = await CreativeLabJob.findOne({ sourceId: id }).sort({ createdAt: -1 });
        if (!job || job.status === 'DONE' || job.status === 'FAILED') return s;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`source ${id} never reached ${statuses.join('/')}`);
  };
  const ready = async (k: string, project: string) => {
    const { id } = await upload(k, project, video);
    const s = await waitFor(id, ['READY']);
    if (s.key) storedKeys.push(s.key);
    return id;
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();
    await makeClient('A');
    await makeClient('B');
    propA = await property('A', 'Walkthrough One');
    propA2 = await property('A', 'Walkthrough Two');
    propB = await property('B', 'Other client');
    // 12 s test video, three different pictures (cuts near 4 s and 8 s), noisy enough to be bigger than one 8 MB part
    await fs.mkdir(work, { recursive: true });
    const file = path.join(work, 'walk.mp4');
    const src = (name: string) => ['-f', 'lavfi', '-i', `${name}=size=640x360:rate=25:duration=4`];
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y', ...src('testsrc2'), ...src('smptebars'), ...src('rgbtestsrc'),
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,noise=alls=70:allf=t,format=yuv420p[v]', '-map', '[v]',
      '-c:v', 'libx264', '-crf', '6', '-preset', 'veryfast', file,
    ]);
    video = await fs.readFile(file);
    videoSha = crypto.createHash('sha256').update(video).digest('hex');
  }, 180_000);

  afterAll(async () => {
    MockAIProvider.clipAnswer = null;
    for (const k of storedKeys) await defaultStorage.delete(k).catch(() => undefined);
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    await mongoose.disconnect();
    await mongod.stop();
  });

  beforeEach(() => {
    MockAIProvider.clipAnswer = null;
  });

  it('accepts a large video in several parts, keeps the original byte for byte, and reads its details', async () => {
    expect(video.length).toBeGreaterThan(CHUNK_BYTES); // the test really needs more than one part
    const { id, done } = await upload('A', propA, video);
    expect(done.status).toBe(202);
    const s = await waitFor(id, ['READY']);
    storedKeys.push(s.key!);
    expect(s.sha256).toBe(videoSha);
    const stored = await fs.readFile(defaultStorage.getAbsolutePath(s.key!));
    expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(videoSha);
    expect(s).toMatchObject({ width: 640, height: 360, fps: 25, codec: 'h264', orientation: 'landscape', hasAudio: false });
    expect(s.durationSeconds).toBeGreaterThan(11.5);
    expect(s.durationSeconds).toBeLessThan(12.5);
    expect(s.thumbnail).toMatch(/^data:image\/jpeg/);
    expect(s.key).toContain(`creative-lab/${users.A.orgId}/sources/`);
    // the free checks found the two picture changes
    const cuts = s.prepass!.sceneCuts;
    expect(cuts.some((t) => Math.abs(t - 4) < 0.6)).toBe(true);
    expect(cuts.some((t) => Math.abs(t - 8) < 0.6)).toBe(true);
    // the upload's leftover parts are gone
    await expect(fs.access(path.resolve(process.cwd(), 'storage', 'scratch', 'source-uploads', id))).rejects.toThrow();
  }, 120_000);

  it('lists the video with its progress, and only under its own property', async () => {
    const id = await ready('A', propA);
    const list = (await request(app).get(`${base}/projects/${propA}/sources`).set(auth('A'))).body.data as Array<{ _id: string; status: string; job: { status: string } }>;
    expect(list.find((x) => x._id === id)).toMatchObject({ status: 'READY', job: { status: 'DONE' } });
    const other = (await request(app).get(`${base}/projects/${propA2}/sources`).set(auth('A'))).body.data as Array<{ _id: string }>;
    expect(other.map((x) => x._id)).not.toContain(id);
  }, 120_000);

  it('refuses unsupported types and over-limit sizes before anything is sent', async () => {
    const bad = await request(app).post(`${base}/projects/${propA}/sources`).set(auth('A')).send({ filename: 'a.exe', sizeBytes: 100, mimeType: 'application/octet-stream' });
    expect(bad.status).toBe(400);
    const huge = await request(app).post(`${base}/projects/${propA}/sources`).set(auth('A')).send({ filename: 'a.mp4', sizeBytes: 50 * 1024 * 1024 * 1024, mimeType: 'video/mp4' });
    expect(huge.status).toBe(400);
    expect(huge.body.error?.code ?? huge.body.code).toBe('FILE_TOO_LARGE');
  });

  it('will not complete while parts are missing, and a part of the wrong size is refused', async () => {
    const init = await request(app).post(`${base}/projects/${propA}/sources`).set(auth('A')).send({ filename: 'x.mp4', sizeBytes: CHUNK_BYTES + 10, mimeType: 'video/mp4' });
    const id = init.body.data._id as string;
    const wrong = await request(app).put(`${base}/projects/${propA}/sources/${id}/parts/0`).set(auth('A')).set('Content-Type', 'application/octet-stream').send(Buffer.alloc(5));
    expect(wrong.status).toBe(400);
    await request(app).put(`${base}/projects/${propA}/sources/${id}/parts/0`).set(auth('A')).set('Content-Type', 'application/octet-stream').send(Buffer.alloc(CHUNK_BYTES));
    const status = (await request(app).get(`${base}/projects/${propA}/sources/${id}/upload-status`).set(auth('A'))).body.data;
    expect(status.receivedParts).toEqual([0]);
    expect(status.totalParts).toBe(2);
    const early = await request(app).post(`${base}/projects/${propA}/sources/${id}/complete`).set(auth('A'));
    expect(early.status).toBe(400);
    expect(early.body.error?.code ?? early.body.code).toBe('PARTS_MISSING');
  });

  it('shows a clear error for a file that is not a video, and can be tried again', async () => {
    const junk = crypto.randomBytes(5000);
    const { id } = await upload('A', propA, junk, 'junk.mp4');
    const s = await waitFor(id, ['FAILED']);
    expect(s.error).toBeTruthy();
    const job = await CreativeLabJob.findOne({ sourceId: id });
    expect(job).toMatchObject({ status: 'FAILED' });
    expect(job!.steps.length).toBeGreaterThan(0);
    const again = await request(app).post(`${base}/projects/${propA}/sources/${id}/retry`).set(auth('A')).send({});
    expect(again.status).toBe(202);
    await waitFor(id, ['FAILED']);
  }, 60_000);

  describe('analysis needs approval and costs one request', () => {
    let id = '';
    beforeAll(async () => {
      id = await ready('A', propA);
    }, 120_000);

    it('shows an estimate and refuses to start without approval', async () => {
      MockAIProvider.lastClipPrompt = '';
      const est = (await request(app).get(`${base}/projects/${propA}/sources/${id}/analyse/estimate`).set(auth('A'))).body.data;
      expect(est.estimate).toMatchObject({ requests: 1, secondsSent: expect.any(Number) });
      expect(est.usage.limit).toBeGreaterThan(0);
      const no = await request(app).post(`${base}/projects/${propA}/sources/${id}/analyse`).set(auth('A')).send({});
      expect(no.status).toBe(400);
      expect(no.body.error?.code ?? no.body.code).toBe('APPROVAL_REQUIRED');
      expect(MockAIProvider.lastClipPrompt).toBe(''); // the AI was never called
      expect((await CreativeLabSource.findById(id))!.status).toBe('READY');
    });

    it('sends the AI the checks, keeps the raw answer, and leaves the original untouched', async () => {
      const go = await request(app).post(`${base}/projects/${propA}/sources/${id}/analyse`).set(auth('A')).send({ approve: true });
      expect(go.status).toBe(202);
      const s = await waitFor(id, ['ANALYZED']);
      expect(MockAIProvider.lastClipPrompt).toMatch(/no sound/);
      expect(MockAIProvider.lastClipPrompt).toMatch(/Hard shot cuts found by software/);
      expect(MockAIProvider.lastClipPrompt).not.toMatch(/Walkthrough One facts/); // nothing about the property is sent
      // the AI named 3 moments; the free checks found the first stretch of this test picture shaky, so it is left out WITH a reason
      expect(s.moments).toHaveLength(3);
      const kept = s.moments.filter((m) => !m.dropped);
      expect(kept.length).toBeGreaterThanOrEqual(2);
      for (const m of s.moments.filter((x) => x.dropped)) expect(m.note).toMatch(/shaky|blurry|dark/);
      expect(kept[0]).toMatchObject({ start: 4, end: 8, snapped: true });
      expect(s.moments.every((m) => m.thumbnail?.startsWith('data:image/jpeg'))).toBe(true);
      expect(JSON.parse(s.rawAiResponse!).moments).toHaveLength(3);
      const raw = (await request(app).get(`${base}/projects/${propA}/sources/${id}/raw-ai`).set(auth('A'))).body.data;
      expect(raw.response.moments).toHaveLength(3);
      const job = await CreativeLabJob.findOne({ sourceId: id, type: 'analyse' });
      expect(job!.steps.some((x) => x.ai?.requests === 1)).toBe(true);
      const stored = await fs.readFile(defaultStorage.getAbsolutePath(s.key!));
      expect(crypto.createHash('sha256').update(stored).digest('hex')).toBe(videoSha);
    }, 120_000);

    it('keeps moments the AI got wrong visible but marked, with the reason', async () => {
      MockAIProvider.clipAnswer = { moments: [{ start: 1, end: 9, description: 'ok', category: 'kitchen', tags: [], quality: 0.9, usefulness: 0.9 }, { start: 70, end: 90, description: 'beyond', category: 'bedroom' }, { start: 5, end: 5, description: 'flat', category: 'bedroom' }] };
      await request(app).post(`${base}/projects/${propA}/sources/${id}/analyse`).set(auth('A')).send({ approve: true });
      const s = await waitFor(id, ['ANALYZED']);
      expect(s.moments.find((m) => m.description === 'ok')!.dropped).toBeFalsy();
      expect(s.moments.find((m) => m.description === 'flat')).toMatchObject({ dropped: true });
      expect(s.warnings.join(' ')).toMatch(/outside the video|trimmed/);
    }, 120_000);

    it('keeps earlier results when a later analysis fails, and a retry needs approval again', async () => {
      const before = (await CreativeLabSource.findById(id))!.moments.length;
      MockAIProvider.clipAnswer = new Error('Gemini is down');
      await request(app).post(`${base}/projects/${propA}/sources/${id}/analyse`).set(auth('A')).send({ approve: true });
      const s = await waitFor(id, ['ANALYZED', 'READY']);
      expect(s.error).toMatch(/Gemini is down/);
      expect(s.moments).toHaveLength(before);
      MockAIProvider.lastClipPrompt = '';
      const noApproval = await request(app).post(`${base}/projects/${propA}/sources/${id}/retry`).set(auth('A')).send({});
      expect(noApproval.status).toBe(400);
      expect(MockAIProvider.lastClipPrompt).toBe('');
      MockAIProvider.clipAnswer = null;
      const ok = await request(app).post(`${base}/projects/${propA}/sources/${id}/retry`).set(auth('A')).send({ approve: true });
      expect(ok.status).toBe(202);
      const done = await waitFor(id, ['ANALYZED']);
      expect(done.error).toBeUndefined();
    }, 120_000);
  });

  describe('isolation', () => {
    let id = '';
    beforeAll(async () => {
      id = await ready('A', propA);
    }, 120_000);

    it('another client gets "not found" on every route, and nothing changes', async () => {
      const before = JSON.stringify((await CreativeLabSource.findById(id))!.toObject());
      const b = auth('B');
      const results = await Promise.all([
        request(app).get(`${base}/projects/${propA}/sources`).set(b),
        request(app).get(`${base}/projects/${propA}/sources/${id}`).set(b),
        request(app).get(`${base}/projects/${propB}/sources/${id}`).set(b), // their own property, our video
        request(app).put(`${base}/projects/${propA}/sources/${id}/parts/0`).set(b).set('Content-Type', 'application/octet-stream').send(Buffer.alloc(3)),
        request(app).post(`${base}/projects/${propA}/sources/${id}/complete`).set(b),
        request(app).post(`${base}/projects/${propA}/sources/${id}/analyse`).set(b).send({ approve: true }),
        request(app).post(`${base}/projects/${propA}/sources`).set(b).send({ filename: 'a.mp4', sizeBytes: 10, mimeType: 'video/mp4' }),
      ]);
      for (const r of results) expect(r.status).toBe(404);
      expect(JSON.stringify((await CreativeLabSource.findById(id))!.toObject())).toBe(before);
      expect(await CreativeLabJob.countDocuments({ sourceId: id, type: 'analyse' })).toBe(0);
    });

    it('a video of one property is not reachable through another property of the same client', async () => {
      expect((await request(app).get(`${base}/projects/${propA2}/sources/${id}`).set(auth('A'))).status).toBe(404);
      expect((await request(app).post(`${base}/projects/${propA2}/sources/${id}/analyse`).set(auth('A')).send({ approve: true })).status).toBe(404);
    });

    it('an archived property takes no new uploads', async () => {
      const p = await property('A', 'To archive');
      await request(app).post(`${base}/projects/${p}/archive`).set(auth('A'));
      const r = await request(app).post(`${base}/projects/${p}/sources`).set(auth('A')).send({ filename: 'a.mp4', sizeBytes: 10, mimeType: 'video/mp4' });
      expect(r.status).toBe(409);
    });

    it('a property cannot be archived while a clip job is running for it', async () => {
      const p = await property('A', 'Busy one');
      const src = await CreativeLabSource.create({ projectId: p, createdBy: new mongoose.Types.ObjectId(), filename: 'x.mp4', mimeType: 'video/mp4', declaredSizeBytes: 1, chunkSize: 1, status: 'PROCESSING' });
      await CreativeLabJob.create({ projectId: p, sourceId: src._id, createdBy: new mongoose.Types.ObjectId(), type: 'ingest', status: 'RUNNING', attempts: 1 });
      const r = await request(app).post(`${base}/projects/${p}/archive`).set(auth('A'));
      expect(r.status).toBe(409);
      expect((await CreativeLabProject.findById(p))!.status).not.toBe('ARCHIVED');
      await CreativeLabJob.deleteMany({ projectId: p });
    });
  });

  describe('background jobs and restarts', () => {
    it('a free job (reading the upload) goes back in the queue after a restart', async () => {
      const src = await CreativeLabSource.create({ projectId: propA, createdBy: new mongoose.Types.ObjectId(), filename: 'x.mp4', mimeType: 'video/mp4', declaredSizeBytes: 1, chunkSize: 1, status: 'PROCESSING' });
      const job = await CreativeLabJob.create({ projectId: propA, sourceId: src._id, createdBy: src.createdBy, type: 'ingest', status: 'RUNNING', attempts: 1 });
      expect(await resumeJobs()).toBe(1);
      for (let i = 0; i < 100 && (await CreativeLabJob.findById(job._id))!.status === 'QUEUED'; i++) await new Promise((r) => setTimeout(r, 50));
      expect((await CreativeLabJob.findById(job._id))!.attempts).toBe(2); // it was picked up again (and fails: there are no parts, which is fine here)
    });

    it('a paid analysis is NEVER re-run by a restart: it waits for a new approval, and Gemini is not called', async () => {
      const id = await ready('A', propA);
      const src = (await CreativeLabSource.findById(id))!;
      await CreativeLabSource.updateOne({ _id: id }, { $set: { status: 'ANALYZING' } });
      const stuck = await CreativeLabJob.create({ projectId: src.projectId, sourceId: id, createdBy: src.createdBy, type: 'analyse', status: 'RUNNING', attempts: 1 });
      MockAIProvider.lastClipPrompt = '';
      await resumeJobs();
      await new Promise((r) => setTimeout(r, 600));
      const job = (await CreativeLabJob.findById(stuck._id))!;
      expect(job.status).toBe('FAILED');
      expect(job.error).toMatch(/Approve it to run it again/);
      expect(MockAIProvider.lastClipPrompt).toBe(''); // no request went to the AI
      const after = (await CreativeLabSource.findById(id))!;
      expect(after.status).toBe('READY');
      expect(after.error).toMatch(/restarted/);
      // approving again works
      const again = await request(app).post(`${base}/projects/${propA}/sources/${id}/analyse`).set(auth('A')).send({ approve: true });
      expect(again.status).toBe(202);
      await waitFor(id, ['ANALYZED']);
      expect(MockAIProvider.lastClipPrompt).not.toBe('');
    }, 120_000);

    it('an analysis job that somehow runs a second time refuses to call the AI', async () => {
      const id = await ready('A', propA);
      const src = (await CreativeLabSource.findById(id))!;
      MockAIProvider.lastClipPrompt = '';
      await CreativeLabJob.create({ projectId: src.projectId, sourceId: id, createdBy: src.createdBy, type: 'analyse', status: 'QUEUED', attempts: 1 }); // the worker makes this attempt 2
      await resumeJobs();
      for (let i = 0; i < 100 && (await CreativeLabJob.findOne({ sourceId: id, type: 'analyse' }))!.status !== 'FAILED'; i++) await new Promise((r) => setTimeout(r, 50));
      expect((await CreativeLabJob.findOne({ sourceId: id, type: 'analyse' }))!.status).toBe('FAILED');
      expect(MockAIProvider.lastClipPrompt).toBe('');
    }, 120_000);
  });
});
