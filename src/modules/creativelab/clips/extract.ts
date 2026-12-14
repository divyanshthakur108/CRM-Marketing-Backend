import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError.js';
import { probeVideoDetails, runFfmpeg } from '../../../utils/ffmpeg.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { tenantFolder } from '../tenantGuard.js';
import {
  CreativeLabClip, CreativeLabJob, CreativeLabSource,
  type ICreativeLabClip, type ICreativeLabSource, type ISourceMoment, type PrepassReport,
} from './model.js';
import { enqueueJob, registerJobHandler, type JobContext } from './jobs.js';
import { frameAt } from './prepass.js';

/**
 * Cutting clips out of an original. Free (no AI). The original is only READ: every clip is a new file
 * in its own folder (`creative-lab/<org>/clips/`), so one original can give many clips and a clip can be
 * cut again without touching anything else.
 */

export const CLIP_MIN_SECONDS = 1;
export const CLIP_MAX_SECONDS = 30;
const CATEGORY_LABEL: Record<string, string> = {
  exterior: 'Exterior', interior: 'Interior', living_room: 'Living room', bedroom: 'Bedroom', kitchen: 'Kitchen', bathroom: 'Bathroom',
  balcony_view: 'Balcony view', amenities: 'Amenities', construction_progress: 'Construction', location: 'Location', aerial_drone: 'Aerial', other: 'Clip',
};

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
export const clipTitle = (m: Pick<ISourceMoment, 'category' | 'start'>) => `${CATEGORY_LABEL[m.category] || 'Clip'} ${clock(m.start)}`;

/**
 * Frame-accurate cut: the video is decoded and encoded again (never stream copy, which can only start on a keyframe),
 * with a low CRF so the picture stays as it was. Size, frame rate and shape are those of the original.
 */
export function extractArgs(o: { input: string; output: string; start: number; duration: number; fps?: number; hasAudio?: boolean; width?: number; height?: number }): string[] {
  const odd = Boolean(o.width && o.height && (o.width % 2 || o.height % 2)); // x264 needs even sizes
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', o.start.toFixed(3), '-i', o.input, '-t', o.duration.toFixed(3),
    '-map', '0:v:0', ...(o.hasAudio ? ['-map', '0:a:0?'] : []),
    ...(odd ? ['-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'] : []),
    '-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-pix_fmt', 'yuv420p',
    ...(o.fps ? ['-fps_mode', 'cfr', '-r', String(o.fps)] : []),
    ...(o.hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
    '-movflags', '+faststart', o.output,
  ];
}

/** The sharpest, well-lit second inside the clip (not simply the first frame). Falls back to the middle. */
export function bestFrameTime(prepass: PrepassReport | undefined, start: number, end: number): number {
  const mid = (start + end) / 2;
  const secs = (prepass?.seconds || []).filter((s) => s.t >= Math.floor(start) && s.t + 1 <= Math.ceil(end) + 0.001);
  if (!secs.length) return mid;
  // prefer seconds that are well lit AND steady; relax one rule at a time only if nothing qualifies
  const lit = secs.filter((s) => s.bright >= 45 && s.bright <= 215);
  const steady = lit.filter((s) => s.jerk <= 3.2);
  const pool = steady.length ? steady : lit.length ? lit : secs;
  const best = pool.reduce((a, b) => (b.sharp > a.sharp ? b : a));
  return Math.min(end - 0.1, Math.max(start + 0.1, best.t + 0.5));
}

const overlapShare = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start)) / Math.min(a.end - a.start, b.end - b.start);

/** Kept moments that do not already have a clip (archived and failed clips count, so nothing is made twice) */
export function momentsToCut(moments: ISourceMoment[], existing: Array<{ start: number; end: number }>): ISourceMoment[] {
  return moments.filter((m) => !m.dropped && !existing.some((c) => overlapShare(c, m) > 0.5));
}

export async function startExtraction(source: ICreativeLabSource): Promise<{ created: number; skipped: number; job: unknown | null }> {
  if (source.status !== 'ANALYZED' && source.status !== 'READY') throw AppError.conflict('This video is not ready to be cut.', 'NOT_READY');
  const kept = source.moments.filter((m) => !m.dropped);
  if (!kept.length) throw AppError.badRequest('There are no kept moments to cut. Analyse the video first.', 'NO_MOMENTS');
  if (await CreativeLabJob.exists({ sourceId: source._id, status: { $in: ['QUEUED', 'RUNNING'] } })) throw AppError.conflict('This video is already being processed.', 'JOB_ACTIVE');
  const existing = await CreativeLabClip.find({ sourceId: source._id }).select('start end').lean();
  const todo = momentsToCut(source.moments, existing);
  if (!todo.length) return { created: 0, skipped: kept.length, job: null };
  const docs = await CreativeLabClip.insertMany(
    todo.map((m) => ({
      organizationId: source.organizationId, projectId: source.projectId, sourceId: source._id, createdBy: source.createdBy,
      name: clipTitle(m), start: m.start, end: m.end, duration: m.duration, description: m.description, category: m.category,
      tags: m.tags, quality: m.quality, usefulness: m.usefulness, status: 'QUEUED',
    }))
  );
  const job = await enqueueJob({ type: 'extract', sourceId: source._id as Types.ObjectId, projectId: source.projectId, organizationId: source.organizationId, createdBy: source.createdBy, clipIds: docs.map((d) => d._id) });
  return { created: docs.length, skipped: kept.length - docs.length, job };
}

/** New start and end for a clip (by hand). The clip is cut again; the old file stays until the new one is ready */
export async function retrim(clip: ICreativeLabClip, start: number, end: number) {
  const source = await CreativeLabSource.findById(clip.sourceId).select('durationSeconds status').lean();
  if (!source?.durationSeconds) throw AppError.notFound('Source video not found');
  if (!(Number.isFinite(start) && Number.isFinite(end)) || start < 0 || end > source.durationSeconds + 0.01) throw AppError.badRequest(`The times must be inside the video (0 to ${source.durationSeconds.toFixed(1)} s).`, 'BAD_TIMES');
  if (!(start < end)) throw AppError.badRequest('The start must be before the end.', 'BAD_TIMES');
  const length = end - start;
  if (length < CLIP_MIN_SECONDS || length > CLIP_MAX_SECONDS) throw AppError.badRequest(`A clip must be between ${CLIP_MIN_SECONDS} and ${CLIP_MAX_SECONDS} seconds long.`, 'BAD_TIMES');
  if (await CreativeLabJob.exists({ sourceId: clip.sourceId, status: { $in: ['QUEUED', 'RUNNING'] } })) throw AppError.conflict('This video is being processed. Try again in a moment.', 'JOB_ACTIVE');
  await CreativeLabClip.updateOne(
    { _id: clip._id },
    { $set: { start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100, duration: Math.round(length * 100) / 100, status: 'QUEUED', trimmed: true }, $unset: { error: 1 } }
  );
  return enqueueJob({ type: 'extract', sourceId: clip.sourceId, projectId: clip.projectId, organizationId: clip.organizationId, createdBy: clip.createdBy, clipIds: [clip._id as Types.ObjectId] });
}

/** Retry the clips of a source that failed */
export async function retryFailed(sourceId: string | Types.ObjectId) {
  const failed = await CreativeLabClip.find({ sourceId, status: 'FAILED' });
  if (!failed.length) throw AppError.badRequest('No clip failed.', 'NOTHING_TO_RETRY');
  if (await CreativeLabJob.exists({ sourceId, status: { $in: ['QUEUED', 'RUNNING'] } })) throw AppError.conflict('This video is already being processed.', 'JOB_ACTIVE');
  await CreativeLabClip.updateMany({ _id: { $in: failed.map((c) => c._id) } }, { $set: { status: 'QUEUED' }, $unset: { error: 1 } });
  return enqueueJob({ type: 'extract', sourceId, projectId: failed[0].projectId, organizationId: failed[0].organizationId, createdBy: failed[0].createdBy, clipIds: failed.map((c) => c._id as Types.ObjectId) });
}

async function cutOne(clip: ICreativeLabClip, source: ICreativeLabSource, original: string) {
  const key = `${tenantFolder(clip.organizationId, 'clips')}/${crypto.randomUUID()}.mp4`;
  const abs = defaultStorage.getAbsolutePath(key);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  try {
    await runFfmpeg(extractArgs({ input: original, output: abs, start: clip.start, duration: clip.duration, fps: source.fps, hasAudio: source.hasAudio, width: source.width, height: source.height }), 15 * 60 * 1000);
    const d = await probeVideoDetails(abs);
    const tolerance = Math.max(0.25, 3 / (source.fps || 25));
    if (Math.abs(d.durationSeconds - clip.duration) > tolerance) throw new Error(`The cut is ${d.durationSeconds.toFixed(2)} s long but ${clip.duration.toFixed(2)} s was asked for.`);
    const thumbnail = await frameAt(abs, bestFrameTime(source.prepass, clip.start, clip.end) - clip.start, 320);
    await defaultStorage.persist(key);
    return { key, url: defaultStorage.getUrl(key), sizeBytes: (await fsp.stat(abs)).size, width: d.width, height: d.height, fps: d.fps, orientation: d.orientation, hasAudio: d.hasAudio, thumbnail };
  } catch (err) {
    await fsp.rm(abs, { force: true }).catch(() => undefined); // never leave a half-written clip file
    throw err;
  }
}

async function extract({ job, step, progress }: JobContext) {
  const source = await CreativeLabSource.findById(job.sourceId);
  if (!source?.key) throw new Error('The original video is not available.');
  const filter = job.clipIds?.length ? { _id: { $in: job.clipIds } } : { sourceId: source._id };
  const clips = await CreativeLabClip.find({ ...filter, status: { $in: ['QUEUED', 'PROCESSING'] } }).sort({ start: 1 });
  if (!clips.length) return;
  const original = await defaultStorage.ensureLocal(source.key);
  let done = 0;
  let failed = 0;
  for (const [i, clip] of clips.entries()) {
    await progress((i / clips.length) * 100, `Cutting clip ${i + 1} of ${clips.length}`);
    await CreativeLabClip.updateOne({ _id: clip._id }, { $set: { status: 'PROCESSING' } });
    const t = Date.now();
    try {
      const out = await cutOne(clip, source, original);
      const old = clip.key;
      await CreativeLabClip.updateOne({ _id: clip._id }, { $set: { ...out, status: 'READY' }, $unset: { error: 1 } });
      if (old && old !== out.key) await defaultStorage.delete(old).catch(() => undefined); // the file this cut replaces
      done++;
      await step(`Cut "${clip.name}" (${clock(clip.start)}-${clock(clip.end)})`, { ms: Date.now() - t, detail: `${(out.sizeBytes / 1024 / 1024).toFixed(1)} MB, ${out.width}x${out.height}` });
    } catch (err) {
      failed++;
      const message = (err as Error).message.slice(0, 400);
      await CreativeLabClip.updateOne({ _id: clip._id }, { $set: { status: 'FAILED', error: message } });
      await step(`Could not cut "${clip.name}"`, { ms: Date.now() - t, error: message });
    }
  }
  // the other clips are kept even when some fail; only a total failure fails the job
  if (!done) throw new Error(`None of the ${failed} clip(s) could be cut. See the clips for the reason.`);
}

registerJobHandler('extract', extract);
