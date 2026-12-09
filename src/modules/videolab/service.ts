import crypto from 'crypto';
import fsp from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { Types } from 'mongoose';
import { VideoLabRender, IVideoLabRender } from './model.js';
import { buildVariants, buildVariantsWithDirector, LabInput, VariantInput } from './recipe.js';
import { renderRecipeWithFfmpeg } from './ffmpegRenderer.js';
import { runQualityCheck } from './qualityCheck.js';
import { recordRenderContentMemory } from './memoryModel.js';
import { defaultStorage } from '../../storage/localStorage.adapter.js';
import { validateFileSignature } from '../../utils/fileSignature.js';
import { probeMedia } from '../../utils/ffmpeg.js';
import { assertMusicStartOffset } from './musicLibrary.js';
import { BACKGROUND_KEY, BACKGROUND_MAX_BYTES } from './background.js';
import { assertNarrationFits, estimateReelSeconds, normalizeNarration, prepareNarration, type RecipeNarration } from './narration.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';

export type LabAssetKind = 'video' | 'image' | 'audio';

export interface LabAsset {
  key: string;
  url: string;
  kind: LabAssetKind;
  filename: string;
  sizeBytes: number;
  durationSeconds?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
}

/** Only files uploaded through the Lab can be used as Lab inputs */
export const LAB_ASSET_KEY = /^video-lab\/(assets|library)\/[a-f0-9-]{36}\.(mp4|mov|webm|png|jpg|jpeg|webp|mp3|m4a|wav|aac)$/;

const AUDIO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
};

/** Magic-byte check for audio files (fileSignature.ts covers images and video only) */
function detectAudio(buffer: Buffer, mime: string): string | null {
  const ext = AUDIO_EXT[mime.toLowerCase()];
  if (!ext) return null;
  const head = buffer.subarray(0, 12);
  const isMp3 = head.subarray(0, 3).toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  const isWav = head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WAVE';
  const isMp4 = head.subarray(4, 8).toString('latin1') === 'ftyp';
  if ((ext === 'mp3' || ext === 'aac') && (isMp3 || ext === 'aac')) return ext;
  if (ext === 'wav' && isWav) return 'wav';
  if (ext === 'm4a' && isMp4) return 'm4a';
  return null;
}

// Renders run one at a time in the background
let renderChain: Promise<void> = Promise.resolve();

export class VideoLabService {
  public async uploadAsset(
    file: Express.Multer.File,
    folder: 'assets' | 'library' = 'assets',
    purpose?: 'background' | 'shot'
  ): Promise<LabAsset> {
    const mime = file.mimetype.toLowerCase();
    if (purpose === 'shot' && mime.startsWith('image/')) {
      // A photo shot: PNG, JPG or WebP by its real bytes (SVG and everything else refused)
      const sig = validateFileSignature(file.buffer, file.originalname, file.mimetype);
      if (!sig.valid || sig.type !== 'IMAGE' || !/^(png|jpe?g|webp)$/.test(sig.ext || '')) {
        throw AppError.badRequest('Use a PNG, JPG or WebP photo (SVG is not accepted)');
      }
    }
    if (purpose === 'background') {
      // A background is a picture only: PNG, JPG or WebP by its real bytes (SVG and everything else refused)
      if (!/^image\/(png|jpe?g|webp)$/.test(mime)) throw AppError.badRequest('Use a PNG, JPG or WebP image (SVG is not accepted)');
      if (file.size > BACKGROUND_MAX_BYTES) throw AppError.badRequest('The background image is larger than 10 MB');
      const sig = validateFileSignature(file.buffer, file.originalname, file.mimetype);
      if (!sig.valid || sig.type !== 'IMAGE' || !/^(png|jpe?g|webp)$/.test(sig.ext || '')) {
        throw AppError.badRequest('Use a PNG, JPG or WebP image (SVG is not accepted)');
      }
    }
    let kind: LabAssetKind;
    let ext: string;

    if (mime.startsWith('audio/')) {
      const audioExt = detectAudio(file.buffer, mime);
      if (!audioExt) throw AppError.badRequest('Unsupported or invalid audio file. Use MP3, M4A, AAC or WAV.');
      kind = 'audio';
      ext = audioExt;
    } else {
      const detection = validateFileSignature(file.buffer, file.originalname, file.mimetype);
      if (!detection.valid || (detection.type !== 'IMAGE' && detection.type !== 'VIDEO')) {
        throw AppError.badRequest(detection.error || 'Only videos (MP4, MOV, WebM), images and audio are allowed');
      }
      kind = detection.type === 'VIDEO' ? 'video' : 'image';
      ext = (path.extname(file.originalname).slice(1) || detection.ext || 'bin').toLowerCase();
      if (ext === 'jpeg') ext = 'jpg';
    }

    const targetFolder = folder === 'library' ? 'library' : 'assets';
    const key = `video-lab/${targetFolder}/${crypto.randomUUID()}.${ext}`;
    if (!LAB_ASSET_KEY.test(key)) throw AppError.badRequest(`Unsupported file extension: .${ext}`);

    const upload = await defaultStorage.upload(
      { buffer: file.buffer, filename: file.originalname, mimetype: file.mimetype },
      `video-lab/${targetFolder}`,
      key
    );

    const asset: LabAsset = { key, url: upload.url, kind, filename: file.originalname, sizeBytes: file.size };
    try {
      if (kind === 'image') {
        const meta = await sharp(file.buffer).metadata();
        asset.width = meta.width;
        asset.height = meta.height;
      } else {
        const probe = await probeMedia(defaultStorage.getAbsolutePath(key));
        asset.durationSeconds = Math.round(probe.durationSeconds * 10) / 10;
        asset.width = probe.width;
        asset.height = probe.height;
        asset.hasAudio = probe.hasAudio;
        if (kind === 'video' && !probe.hasVideo) throw AppError.badRequest('This file has no video track');
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      logger.warn({ err, key }, 'Video Lab: could not read media details');
    }
    return asset;
  }

  public async createRenders(input: LabInput, variants: VariantInput, adminUserId: string): Promise<IVideoLabRender[]> {
    const keys = [...input.clips.map((c) => c.key), input.logoKey, input.musicKey, input.background?.key].filter(Boolean) as string[];
    for (const key of keys) {
      if (!LAB_ASSET_KEY.test(key)) throw AppError.badRequest(`Not a Video Lab file: ${key}`);
    }

    if (input.background?.key && !BACKGROUND_KEY.test(input.background.key)) {
      throw AppError.badRequest('The background must be an uploaded PNG, JPG or WebP image');
    }

    // The start point must lie inside the track: check the real length before anything is queued
    if (input.musicKey && (input.musicStartOffset ?? 0) > 0) {
      let trackSeconds: number | undefined;
      try {
        const local = await defaultStorage.ensureLocal(input.musicKey);
        trackSeconds = (await probeMedia(local)).durationSeconds;
      } catch (err) {
        logger.warn({ err, key: input.musicKey }, 'Video Lab: could not read the music track length');
      }
      assertMusicStartOffset(input.musicStartOffset!, trackSeconds);
    }

    const recipes = await buildVariantsWithDirector(input, variants);
    if (recipes.some((r) => !r.cuts.length)) {
      throw AppError.badRequest('No usable shots: every shot is marked "cut". Keep at least one shot, or use whole clips.');
    }

    // Narration: made (and paid for) before anything is queued, so a refused approval never starts a render.
    // 409 VOICE_COST_APPROVAL_REQUIRED carries the estimate until the person approves it.
    let narration: RecipeNarration | undefined;
    const narrationRequest = normalizeNarration(input.narration);
    if (narrationRequest) {
      narration = await prepareNarration(narrationRequest, input.narration?.approved === true);
      const clipSeconds = Object.fromEntries(input.clips.map((c) => [c.key, c.durationSeconds]));
      const first = recipes[0];
      assertNarrationFits(
        narration.seconds,
        narration.startOffset,
        estimateReelSeconds(first.cuts, clipSeconds, first.transitionSeconds, first.output.maxSecondsPerClip)
      );
      for (const r of recipes) r.narration = narration;
    }

    const batchId = crypto.randomUUID();
    // the approval is a one-time request flag, not something to keep with the render
    const storedInput = input.narration ? { ...input, narration: { ...input.narration, approved: undefined } } : input;
    const docs = await VideoLabRender.insertMany(
      recipes.map((recipe) => ({
        createdBy: new Types.ObjectId(adminUserId),
        batchId,
        engine: 'ffmpeg',
        status: 'QUEUED',
        input: storedInput,
        recipe,
      }))
    );

    for (const doc of docs) {
      const id = doc._id.toString();
      renderChain = renderChain.then(() => this.renderOne(id)).catch(() => undefined);
    }
    return docs as unknown as IVideoLabRender[];
  }

  public async listRenders(limit = 30): Promise<IVideoLabRender[]> {
    // Renders interrupted by a server restart would otherwise stay "rendering" forever
    await VideoLabRender.updateMany(
      { status: { $in: ['QUEUED', 'RENDERING'] }, updatedAt: { $lt: new Date(Date.now() - 20 * 60 * 1000) } },
      { $set: { status: 'FAILED', error: 'Interrupted (the server restarted). Please generate again.' } }
    );
    return VideoLabRender.find().sort({ createdAt: -1 }).limit(limit);
  }

  public async getRender(id: string): Promise<IVideoLabRender> {
    if (!Types.ObjectId.isValid(id)) throw AppError.notFound('Render not found');
    const doc = await VideoLabRender.findById(id);
    if (!doc) throw AppError.notFound('Render not found');
    return doc;
  }

  private async renderOne(id: string): Promise<void> {
    const doc = await VideoLabRender.findById(id);
    if (!doc || doc.status !== 'QUEUED') return;

    const started = Date.now();
    doc.status = 'RENDERING';
    doc.startedAt = new Date();
    doc.steps = [];
    await doc.save();

    const workDir = path.resolve(process.cwd(), 'storage', 'scratch', `video-lab-${id}`);
    const outputKey = `video-lab/renders/${id}/reel.mp4`;
    const posterKey = `video-lab/renders/${id}/poster.jpg`;
    const outputPath = defaultStorage.getAbsolutePath(outputKey);
    const posterPath = defaultStorage.getAbsolutePath(posterKey);

    try {
      await fsp.mkdir(path.dirname(outputPath), { recursive: true });
      const result = await renderRecipeWithFfmpeg(doc.recipe, {
        workDir,
        outputVideoPath: outputPath,
        outputPosterPath: posterPath,
        onStep: (step) => {
          // Live progress for the Lab page
          VideoLabRender.updateOne({ _id: id }, { $push: { steps: step } }).catch(() => undefined);
        },
      });

      const qcStarted = Date.now();
      const qualityCheck = await runQualityCheck(outputPath, doc.recipe);
      const qcStep = {
        name: `Automated Quality Check: ${qualityCheck.passed ? 'PASSED' : 'NEEDS REVIEW'} (${qualityCheck.checks.map((c) => `${c.name}: ${c.status}`).join(', ')})`,
        ms: Date.now() - qcStarted,
      };
      await VideoLabRender.updateOne({ _id: id }, { $push: { steps: qcStep } }).catch(() => undefined);

      const uploadStarted = Date.now();
      await defaultStorage.persist(outputKey);
      await defaultStorage.persist(posterKey);

      recordRenderContentMemory({
        renderId: id,
        recipe: doc.recipe,
        input: doc.input,
        outputKey,
      }).catch((err) => logger.warn({ err, renderId: id }, 'Content memory record render error'));

      await VideoLabRender.updateOne(
        { _id: id },
        {
          $set: {
            status: 'DONE',
            outputKey,
            outputUrl: defaultStorage.getUrl(outputKey),
            posterUrl: defaultStorage.getUrl(posterKey),
            durationSeconds: Math.round(result.durationSeconds * 10) / 10,
            qualityCheck,
            renderMs: Date.now() - started,
            finishedAt: new Date(),
          },
          $push: { steps: { name: 'Upload result to storage', ms: Date.now() - uploadStarted } },
        }
      );
    } catch (err) {
      logger.error({ err, renderId: id }, 'Video Lab render failed');
      await VideoLabRender.updateOne(
        { _id: id },
        {
          $set: {
            status: 'FAILED',
            error: err instanceof Error ? err.message.slice(0, 1500) : String(err),
            renderMs: Date.now() - started,
            finishedAt: new Date(),
          },
        }
      );
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export const videoLabService = new VideoLabService();
