import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';
import { Types } from 'mongoose';
import { AppError } from '../../../utils/AppError.js';
import { env } from '../../../config/env.js';
import { logger } from '../../../config/logger.js';
import { probeVideoDetails, runFfmpeg } from '../../../utils/ffmpeg.js';
import { defaultStorage } from '../../../storage/localStorage.adapter.js';
import { getAIProvider } from '../../ai/providers/index.js';
import { getTodayGeminiUsage } from '../../videolab/cacheModel.js';
import { tenantFolder } from '../tenantGuard.js';
import { CreativeLabJob, CreativeLabSource, type ICreativeLabJob, type ICreativeLabSource } from './model.js';
import { buildMomentsPrompt, estimateAnalysis, validateMoments } from './analysis.js';
import { INTERRUPTED_MESSAGE, enqueueJob, registerFailHook, registerJobHandler, type JobContext } from './jobs.js';
import { MAX_ANALYZE_SECONDS, frameAt, runPrepass, scratchDir } from './prepass.js';

export const CHUNK_BYTES = 8 * 1024 * 1024;
const ALLOWED_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm']);
const ALLOWED_MIME = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v']);
/** Sent inline to Gemini: the small copy must stay under this size */
const MAX_PROXY_BYTES = 18 * 1024 * 1024;

const partsDir = (sourceId: unknown) => scratchDir('source-uploads', String(sourceId));
const partFile = (sourceId: unknown, index: number) => path.join(partsDir(sourceId), `part-${String(index).padStart(6, '0')}`);
const totalParts = (s: Pick<ICreativeLabSource, 'declaredSizeBytes' | 'chunkSize'>) => Math.max(1, Math.ceil(s.declaredSizeBytes / s.chunkSize));

// ── chunked upload ──────────────────────────────────────────────────────────────

export async function beginUpload(
  project: { _id: Types.ObjectId; organizationId?: Types.ObjectId | null },
  userId: string,
  input: { filename: string; sizeBytes: number; mimeType: string }
) {
  const ext = path.extname(input.filename).toLowerCase();
  if (!ALLOWED_EXT.has(ext) || !ALLOWED_MIME.has(input.mimeType.toLowerCase())) {
    throw AppError.badRequest(`"${input.filename}" is not supported. Use an MP4, MOV, M4V or WebM video.`, 'UNSUPPORTED_FORMAT');
  }
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) throw AppError.badRequest('The file is empty.');
  if (input.sizeBytes > env.SOURCE_VIDEO_MAX_MB * 1024 * 1024) {
    throw AppError.badRequest(`This video is larger than ${env.SOURCE_VIDEO_MAX_MB} MB.`, 'FILE_TOO_LARGE');
  }
  const source = await CreativeLabSource.create({
    organizationId: project.organizationId || undefined,
    projectId: project._id,
    createdBy: userId,
    filename: path.basename(input.filename).slice(0, 200),
    mimeType: input.mimeType.toLowerCase(),
    declaredSizeBytes: input.sizeBytes,
    chunkSize: CHUNK_BYTES,
    status: 'UPLOADING',
  });
  await fsp.mkdir(partsDir(source._id), { recursive: true });
  return source;
}

/** Stores one piece. Sending the same piece again is harmless (that is how a broken upload resumes) */
export async function savePart(source: ICreativeLabSource, index: number, data: Buffer) {
  if (source.status !== 'UPLOADING') throw AppError.conflict('This upload is already complete.', 'UPLOAD_CLOSED');
  const parts = totalParts(source);
  if (!Number.isInteger(index) || index < 0 || index >= parts) throw AppError.badRequest(`Part ${index} does not exist (this upload has ${parts}).`);
  const expected = index === parts - 1 ? source.declaredSizeBytes - source.chunkSize * (parts - 1) : source.chunkSize;
  if (data.length !== expected) throw AppError.badRequest(`Part ${index} should be ${expected} bytes but ${data.length} arrived.`, 'BAD_PART_SIZE');
  await fsp.mkdir(partsDir(source._id), { recursive: true });
  await fsp.writeFile(partFile(source._id, index), data);
  await CreativeLabSource.updateOne({ _id: source._id }, { $addToSet: { receivedParts: index } });
  return { received: new Set([...source.receivedParts, index]).size, total: parts };
}

export async function completeUpload(source: ICreativeLabSource) {
  if (source.status !== 'UPLOADING') throw AppError.conflict('This upload was already completed.', 'UPLOAD_CLOSED');
  const have = new Set(source.receivedParts);
  const missing = Array.from({ length: totalParts(source) }, (_, i) => i).filter((i) => !have.has(i));
  if (missing.length) throw AppError.badRequest(`${missing.length} part(s) are missing. Send them and try again.`, 'PARTS_MISSING', { missing: missing.slice(0, 50) });
  await CreativeLabSource.updateOne({ _id: source._id }, { $set: { status: 'PROCESSING' }, $unset: { error: 1 } });
  return enqueueJob({ type: 'ingest', sourceId: source._id as Types.ObjectId, projectId: source.projectId, organizationId: source.organizationId, createdBy: source.createdBy });
}

// ── ingest: join the parts, store the original once, read its details, run the free checks ──

async function ingest({ job, step, progress }: JobContext) {
  const source = await CreativeLabSource.findById(job.sourceId);
  if (!source) throw new Error('The source video record is gone.');
  if (source.status === 'READY' || source.status === 'ANALYZING' || source.status === 'ANALYZED') return; // an original is never rewritten
  const timed = async <T>(name: string, fn: () => Promise<T>, detail?: (r: T) => string): Promise<T> => {
    const t = Date.now();
    const r = await fn();
    await step(name, { ms: Date.now() - t, detail: detail?.(r) });
    return r;
  };

  const ext = path.extname(source.filename).toLowerCase();
  const key = source.key || `${tenantFolder(source.organizationId, 'sources')}/${crypto.randomUUID()}${ext}`;
  if (!source.key) await CreativeLabSource.updateOne({ _id: source._id }, { $set: { key } });
  const abs = defaultStorage.getAbsolutePath(key);

  await progress(5, 'Joining the uploaded parts');
  const sha256 = await timed('Join the uploaded parts', async () => {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(abs);
    try {
      for (let i = 0; i < totalParts(source); i++) {
        const file = partFile(source._id, i);
        if (!fs.existsSync(file)) throw new Error(`Part ${i} is missing on the server. Upload the video again.`);
        await pipeline(fs.createReadStream(file).on('data', (c) => hash.update(c)), out, { end: false });
      }
    } finally {
      out.end();
      await new Promise<void>((r) => out.once('close', () => r()));
    }
    return hash.digest('hex');
  });
  const size = (await fsp.stat(abs)).size;
  if (size !== source.declaredSizeBytes) throw new Error(`The joined file is ${size} bytes but ${source.declaredSizeBytes} were announced. Upload the video again.`);

  await progress(25, 'Reading the video details');
  const details = await timed('Read the video details (ffprobe)', () => probeVideoDetails(abs), (d) => `${d.width}x${d.height}, ${d.fps} fps, ${d.codec}, ${d.durationSeconds.toFixed(1)}s`);
  if (!(details.durationSeconds > 0)) throw new Error('The video has no readable length.');
  if (details.durationSeconds > env.SOURCE_VIDEO_MAX_MINUTES * 60) {
    throw new Error(`This video is ${(details.durationSeconds / 60).toFixed(1)} minutes long. The limit is ${env.SOURCE_VIDEO_MAX_MINUTES} minutes.`);
  }

  const warnings: string[] = [];
  const twin = await CreativeLabSource.findOne({ projectId: source.projectId, sha256, _id: { $ne: source._id }, status: { $in: ['READY', 'ANALYZING', 'ANALYZED'] } }).select('filename').lean();
  if (twin) warnings.push(`This is the same file as "${twin.filename}", which is already in this property.`);
  if (details.durationSeconds > MAX_ANALYZE_SECONDS) warnings.push(`Only the first ${MAX_ANALYZE_SECONDS / 60} minutes are checked and analysed.`);

  await progress(35, 'Free checks: shot cuts, blur, shake, light');
  const thumbnail = await frameAt(abs, Math.min(1, details.durationSeconds / 2));
  const prepass = await timed('Free checks for shot cuts, blur, shake and light', () => runPrepass(abs, sha256, details.durationSeconds), (p) => `${p.sceneCuts.length} cuts, ${p.weak.length} weak stretches`);

  await progress(90, 'Saving');
  await timed('Keep the original in storage', () => defaultStorage.persist(key));
  await CreativeLabSource.updateOne(
    { _id: source._id },
    {
      $set: {
        status: 'READY', sha256, url: defaultStorage.getUrl(key), sizeBytes: size,
        width: details.width, height: details.height, fps: details.fps, codec: details.codec, durationSeconds: Math.round(details.durationSeconds * 100) / 100,
        hasAudio: details.hasAudio, orientation: details.orientation, rotation: details.rotation, thumbnail, prepass, warnings,
      },
      $unset: { error: 1 },
    }
  );
  await fsp.rm(partsDir(source._id), { recursive: true, force: true }).catch(() => undefined);
}

// ── analysis (paid: 1 Gemini request, only after approval) ──────────────────────────────

export async function analysisEstimate(source: ICreativeLabSource) {
  if (!source.durationSeconds) throw AppError.conflict('This video is not ready yet.', 'NOT_READY');
  const usage = await getTodayGeminiUsage();
  return { estimate: estimateAnalysis(source.durationSeconds), usage: { used: usage.totalCount, limit: usage.limit, remaining: Math.max(0, usage.limit - usage.totalCount) } };
}

export async function requestAnalysis(source: ICreativeLabSource, approve: boolean) {
  if (source.status !== 'READY' && source.status !== 'ANALYZED') throw AppError.conflict('This video is not ready to be analysed.', 'NOT_READY');
  const { estimate, usage } = await analysisEstimate(source);
  if (!approve) {
    throw AppError.badRequest('Approve the estimate first. Analysing sends a small copy of the video to Gemini (1 request).', 'APPROVAL_REQUIRED', { estimate, usage });
  }
  if (usage.remaining < estimate.requests) throw AppError.conflict(`Today's Gemini limit (${usage.limit}) is used up. Try again tomorrow.`, 'DAILY_LIMIT');
  if (await CreativeLabJob.exists({ sourceId: source._id, status: { $in: ['QUEUED', 'RUNNING'] } })) throw AppError.conflict('This video is already being processed.', 'JOB_ACTIVE');
  await CreativeLabSource.updateOne({ _id: source._id }, { $set: { status: 'ANALYZING' }, $unset: { error: 1 } });
  return enqueueJob({ type: 'analyse', sourceId: source._id as Types.ObjectId, projectId: source.projectId, organizationId: source.organizationId, createdBy: source.createdBy });
}

async function makeProxy(original: string, seconds: number, dir: string): Promise<Buffer> {
  const out = path.join(dir, 'proxy.mp4');
  const encode = (side: number, crf: number, fps: number) =>
    runFfmpeg(
      ['-hide_banner', '-loglevel', 'error', '-y', '-t', String(seconds), '-i', original, '-an',
        '-vf', `scale='if(gte(iw,ih),${side},-2)':'if(gte(iw,ih),-2,${side})',fps=${fps},format=yuv420p`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-movflags', '+faststart', out],
      30 * 60 * 1000
    );
  await encode(640, 30, 5);
  if ((await fsp.stat(out)).size > MAX_PROXY_BYTES) await encode(480, 36, 4);
  const data = await fsp.readFile(out);
  if (data.length > MAX_PROXY_BYTES) throw new Error('The small copy of this video is still too large to send. Try a shorter video.');
  return data;
}

async function analyse({ job, step, progress }: JobContext) {
  // belt and braces: only the first run of an approved job may call Gemini; a second run needs a new approval
  if (job.attempts > 1) throw new Error(INTERRUPTED_MESSAGE);
  const source = await CreativeLabSource.findById(job.sourceId);
  if (!source || !source.key || !source.durationSeconds || !source.prepass) throw new Error('The video is not ready for analysis.');
  const original = await defaultStorage.ensureLocal(source.key);
  const seconds = Math.min(source.durationSeconds, MAX_ANALYZE_SECONDS);
  const dir = scratchDir(`analyse-${crypto.randomUUID()}`);
  await fsp.mkdir(dir, { recursive: true });
  try {
    await progress(10, 'Making a small copy to send');
    let t = Date.now();
    const proxy = await makeProxy(original, seconds, dir);
    await step('Make a small low-resolution copy without sound', { ms: Date.now() - t, detail: `${(proxy.length / 1024 / 1024).toFixed(1)} MB, ${seconds.toFixed(1)}s` });

    await progress(30, 'Gemini is watching the video');
    t = Date.now();
    const raw = await getAIProvider().generateJson<unknown>(
      buildMomentsPrompt({ seconds, sceneCuts: source.prepass.sceneCuts, weak: source.prepass.weak }),
      { images: [{ data: proxy, mimeType: 'video/mp4' }], feature: 'Creative Lab clip library analysis' }
    );
    const rawText = JSON.stringify(raw);
    await step('Gemini analysed the video', { ms: Date.now() - t, ai: { model: env.GEMINI_TEXT_MODEL, requests: 1, inputSeconds: seconds, outputChars: rawText.length } });

    await progress(70, 'Checking the answer');
    const { moments, warnings } = validateMoments(raw, { duration: source.durationSeconds, analyzedSeconds: seconds, sceneCuts: source.prepass.sceneCuts, weak: source.prepass.weak });
    await step('Check the times, categories and duplicates', { detail: `${moments.filter((m) => !m.dropped).length} kept, ${moments.filter((m) => m.dropped).length} left out` });

    await progress(80, 'Taking thumbnails');
    for (const m of moments) m.thumbnail = await frameAt(original, (m.start + m.end) / 2, 240);

    await CreativeLabSource.updateOne(
      { _id: source._id },
      {
        $set: {
          status: 'ANALYZED', moments, warnings: [...new Set([...(source.warnings || []).filter((w) => !/^(The AI|No usable|Times )/.test(w)), ...warnings])],
          rawAiResponse: rawText, aiModel: env.GEMINI_TEXT_MODEL, analyzedSeconds: seconds,
        },
        $unset: { error: 1 },
      }
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function onFail(job: ICreativeLabJob, message: string) {
  // an analysis that fails leaves the original and any earlier results untouched, and can be tried again
  const status = job.type === 'ingest' ? 'FAILED' : (await CreativeLabSource.findById(job.sourceId).select('moments').lean())?.moments?.length ? 'ANALYZED' : 'READY';
  await CreativeLabSource.updateOne({ _id: job.sourceId }, { $set: { status, error: message.slice(0, 600) } }).catch((err) => logger.error({ err }, 'Could not mark source as failed'));
}

registerJobHandler('ingest', ingest);
registerJobHandler('analyse', analyse, { paid: true });
registerFailHook('ingest', onFail);
registerFailHook('analyse', onFail);

/** Failed upload processing is tried again from the parts already on the server (free). A failed analysis needs approval again. */
export async function retrySource(source: ICreativeLabSource, approve: boolean) {
  if (await CreativeLabJob.exists({ sourceId: source._id, status: { $in: ['QUEUED', 'RUNNING'] } })) throw AppError.conflict('This video is already being processed.', 'JOB_ACTIVE');
  if (source.status === 'FAILED') {
    await CreativeLabSource.updateOne({ _id: source._id }, { $set: { status: 'PROCESSING' }, $unset: { error: 1 } });
    return enqueueJob({ type: 'ingest', sourceId: source._id as Types.ObjectId, projectId: source.projectId, organizationId: source.organizationId, createdBy: source.createdBy });
  }
  return requestAnalysis(source, approve);
}

export const isActive = (projectId: unknown) => CreativeLabJob.exists({ projectId, status: { $in: ['QUEUED', 'RUNNING'] } });
