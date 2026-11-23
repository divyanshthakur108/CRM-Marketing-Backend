import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fal } from '@fal-ai/client';
import { logger } from '../../config/logger.js';
import { mockAiGenStorage } from './mockAiGenStorage.js';

export interface FalModelConfig {
  id: string;
  name: string;
  endpoint: string;
  imageField: 'image_url' | 'start_image_url';
  defaultDurationSec: number;
  costPerClipUsd: number;
  supportedAspectRatios: string[];
}

export const FAL_MODEL_REGISTRY: Record<string, FalModelConfig> = {
  kling_standard: {
    id: 'kling_standard',
    name: 'Kling 1.0 Standard (fal-ai)',
    endpoint: 'fal-ai/kling-video/v1/standard/image-to-video',
    imageField: 'image_url',
    defaultDurationSec: 5,
    costPerClipUsd: 0.05,
    supportedAspectRatios: ['9:16', '16:9', '1:1'],
  },
  seedance_2: {
    id: 'seedance_2',
    name: 'ByteDance Seedance (fal-ai)',
    endpoint: 'fal-ai/bytedance/seedance/image-to-video',
    imageField: 'image_url',
    defaultDurationSec: 5,
    costPerClipUsd: 0.06,
    supportedAspectRatios: ['9:16', '16:9'],
  },
  minimax_video01: {
    id: 'minimax_video01',
    name: 'MiniMax Video-01 (fal-ai)',
    endpoint: 'fal-ai/minimax/video-01/image-to-video',
    imageField: 'image_url',
    defaultDurationSec: 6,
    costPerClipUsd: 0.08,
    supportedAspectRatios: ['9:16', '16:9'],
  },
};

export interface FalGenerationRequest {
  sourceAssetId: string;
  sourceImagePath: string;
  modelId?: string;
  cameraMotion: 'slow_push_in' | 'gentle_pan_horizontal' | 'subtle_orbit' | 'vertical_rise';
  customMotionPrompt?: string;
  durationSeconds?: number;
  idempotencyKey?: string;
}

export interface FalGeneratedClipRecord {
  clipId: string;
  requestId: string;
  sourceAssetId: string;
  modelId: string;
  endpoint: string;
  cameraMotion: string;
  fullPrompt: string;
  negativePrompt: string;
  localVideoPath: string;
  localVideoUrl: string;
  remoteVideoUrl: string;
  durationSeconds: number;
  costUsd: number;
  provenance: {
    timestamp: string;
    label: 'AI-generated / Illustrative';
    sourceHash: string;
  };
  reviewStatus: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  rejectionReason?: string;
  createdAt: string;
}

export interface FalJobTrackingRecord {
  requestId: string;
  endpoint: string;
  status: 'SUBMITTED' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  sourceAssetId: string;
  modelId: string;
  fullPrompt: string;
  negativePrompt: string;
  submittedAt: string;
  updatedAt: string;
  error?: string;
}

export class FalClient {
  private cumulativeSpendUsd = 0;
  private jobsDir: string;
  private clipsDir: string;

  constructor() {
    this.jobsDir = path.join(mockAiGenStorage.getRoot(), 'fal_jobs');
    this.clipsDir = path.join(mockAiGenStorage.getRoot(), 'fal_clips');
    if (!fs.existsSync(this.jobsDir)) fs.mkdirSync(this.jobsDir, { recursive: true });
    if (!fs.existsSync(this.clipsDir)) fs.mkdirSync(this.clipsDir, { recursive: true });
  }

  private initFalConfig(): void {
    const key = process.env.FAL_KEY;
    if (!key || key.trim().length === 0) {
      throw new Error('FAL_KEY is not configured in environment. Please set FAL_KEY in your .env file.');
    }
    fal.config({
      credentials: key.trim(),
    });
  }

  public getCumulativeSpendUsd(): number {
    return this.cumulativeSpendUsd;
  }

  public getBudgetCapUsd(): number {
    const envCap = process.env.AI_BUDGET_CAP_USD;
    return envCap ? parseFloat(envCap) : 5.0;
  }

  /**
   * Computes camera-motion-only prompt strictly forbidding structural/architectural alterations.
   */
  public buildCinematicPrompt(motion: string, customDetails?: string): { prompt: string; negativePrompt: string } {
    const motionMap: Record<string, string> = {
      slow_push_in: 'Slow cinematic push-in toward the focal architectural lines, gentle subtle parallax, soft ambient light drift.',
      gentle_pan_horizontal: 'Gentle, perfectly smooth lateral slide from left to right, steady camera movement highlighting spacious layout.',
      subtle_orbit: 'Subtle slow-motion orbital drift around the architectural center, stable horizon, elegant daylight progression.',
      vertical_rise: 'Slow vertical crane-up revealing architectural vertical volume, perfectly stabilized framing.',
    };

    const baseMotion = motionMap[motion] || motionMap.slow_push_in;
    const prompt = customDetails ? `${baseMotion} ${customDetails}` : baseMotion;

    const negativePrompt =
      'Do not add, remove, or alter architecture, walls, windows, balconies, floors, ceiling fixtures, doors, furniture, appliances, people, text, signs, logos, or artificial UI elements. No morphing, no distortion, no unnatural warping.';

    return { prompt, negativePrompt };
  }

  /**
   * Estimates cost before executing paid generation.
   */
  public estimateCost(modelId?: string): { modelId: string; modelName: string; estimatedCostUsd: number } {
    const targetModelId = modelId || process.env.FAL_VIDEO_MODEL || 'kling_standard';
    const cfg = FAL_MODEL_REGISTRY[targetModelId] || FAL_MODEL_REGISTRY.kling_standard;
    return {
      modelId: cfg.id,
      modelName: cfg.name,
      estimatedCostUsd: cfg.costPerClipUsd,
    };
  }

  /**
   * Submits image-to-video generation job to FAL queue and stores request_id BEFORE polling.
   */
  public async submitImageToVideoJob(req: FalGenerationRequest): Promise<{ requestId: string; job: FalJobTrackingRecord }> {
    this.initFalConfig();

    const targetModelId = req.modelId || process.env.FAL_VIDEO_MODEL || 'kling_standard';
    const cfg = FAL_MODEL_REGISTRY[targetModelId];
    if (!cfg) {
      throw new Error(`Unknown FAL model candidate: ${targetModelId}. Available: ${Object.keys(FAL_MODEL_REGISTRY).join(', ')}`);
    }

    // Budget guard
    const budgetCap = this.getBudgetCapUsd();
    if (this.cumulativeSpendUsd + cfg.costPerClipUsd > budgetCap) {
      throw new Error(
        `FAL AI budget cap exceeded: Cumulative spend ($${this.cumulativeSpendUsd.toFixed(2)}) + this job ($${cfg.costPerClipUsd.toFixed(2)}) > cap ($${budgetCap.toFixed(2)}).`
      );
    }

    if (!fs.existsSync(req.sourceImagePath)) {
      throw new Error(`Source image not found: ${req.sourceImagePath}`);
    }

    const { prompt, negativePrompt } = this.buildCinematicPrompt(req.cameraMotion, req.customMotionPrompt);

    // Upload approved derivative to FAL storage
    const imageBytes = await fsPromises.readFile(req.sourceImagePath);
    const mime = req.sourceImagePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
    const blob = new Blob([imageBytes], { type: mime });
    const remoteImageUrl = await fal.storage.upload(blob);

    // Build payload according to model schema
    const payload: any = {
      prompt,
      negative_prompt: negativePrompt,
      aspect_ratio: '9:16',
      duration: String(req.durationSeconds || cfg.defaultDurationSec),
    };
    payload[cfg.imageField] = remoteImageUrl;

    // Submit to FAL queue
    logger.info({ endpoint: cfg.endpoint, modelId: cfg.id }, 'Submitting image-to-video job to FAL queue');
    const handle = await fal.queue.submit(cfg.endpoint, {
      input: payload,
    });

    const requestId = handle.request_id;

    // PERSISTENCE RULE: Save job record BEFORE polling
    const jobRecord: FalJobTrackingRecord = {
      requestId,
      endpoint: cfg.endpoint,
      status: 'SUBMITTED',
      sourceAssetId: req.sourceAssetId,
      modelId: cfg.id,
      fullPrompt: prompt,
      negativePrompt,
      submittedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const jobFilePath = path.join(this.jobsDir, `${requestId}.json`);
    await fsPromises.writeFile(jobFilePath, JSON.stringify(jobRecord, null, 2), 'utf-8');

    return { requestId, job: jobRecord };
  }

  /**
   * Polls an existing FAL queue job to completion and downloads the video file locally.
   */
  public async pollAndDownloadResult(requestId: string): Promise<FalGeneratedClipRecord> {
    this.initFalConfig();

    const jobFilePath = path.join(this.jobsDir, `${requestId}.json`);
    if (!fs.existsSync(jobFilePath)) {
      throw new Error(`FAL job tracking record not found for request: ${requestId}`);
    }

    const jobRecord: FalJobTrackingRecord = JSON.parse(await fsPromises.readFile(jobFilePath, 'utf-8'));
    const cfg = FAL_MODEL_REGISTRY[jobRecord.modelId] || FAL_MODEL_REGISTRY.kling_standard;

    // Poll until complete
    let pollCount = 0;
    const maxPolls = 60; // Up to 5 minutes with 5s delay
    let completed = false;

    while (!completed && pollCount < maxPolls) {
      pollCount++;
      try {
        const statusRes = await fal.queue.status(jobRecord.endpoint, {
          requestId,
          logs: false,
        });

        if (statusRes.status === 'COMPLETED') {
          completed = true;
          break;
        }
      } catch (err: any) {
        jobRecord.status = 'FAILED';
        jobRecord.updatedAt = new Date().toISOString();
        jobRecord.error = err.message;
        await fsPromises.writeFile(jobFilePath, JSON.stringify(jobRecord, null, 2), 'utf-8');
        throw new Error(`FAL queue status check failed on request ${requestId}: ${err.message}`);
      }

      await new Promise((resolve) => setTimeout(resolve, 5000));
    }

    if (!completed) {
      throw new Error(`FAL generation timed out while polling request ${requestId}`);
    }

    // Retrieve result
    const resultRes = await fal.queue.result(jobRecord.endpoint, {
      requestId,
    });

    const videoData = (resultRes.data as any)?.video;
    const remoteVideoUrl = videoData?.url || (resultRes.data as any)?.url;
    if (!remoteVideoUrl) {
      throw new Error(`No video URL returned in FAL result for request: ${requestId}`);
    }

    // Download video file immediately to local storage
    const clipId = `fal_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const localFilename = `${clipId}.mp4`;
    const localVideoPath = path.join(this.clipsDir, localFilename);

    const vidFetch = await fetch(remoteVideoUrl);
    if (!vidFetch.ok) {
      throw new Error(`Failed to download generated video from remote FAL URL: ${vidFetch.statusText}`);
    }
    const vidBuffer = Buffer.from(await vidFetch.arrayBuffer());
    await fsPromises.writeFile(localVideoPath, vidBuffer);

    this.cumulativeSpendUsd += cfg.costPerClipUsd;

    const clipRecord: FalGeneratedClipRecord = {
      clipId,
      requestId,
      sourceAssetId: jobRecord.sourceAssetId,
      modelId: cfg.id,
      endpoint: jobRecord.endpoint,
      cameraMotion: 'cinematic_camera_move',
      fullPrompt: jobRecord.fullPrompt,
      negativePrompt: jobRecord.negativePrompt,
      localVideoPath,
      localVideoUrl: `/api/v1/mock-ai-gen/files/fal_clips/${localFilename}`,
      remoteVideoUrl,
      durationSeconds: cfg.defaultDurationSec,
      costUsd: cfg.costPerClipUsd,
      provenance: {
        timestamp: new Date().toISOString(),
        label: 'AI-generated / Illustrative',
        sourceHash: crypto.createHash('sha256').update(vidBuffer).digest('hex'),
      },
      reviewStatus: 'PENDING_REVIEW',
      createdAt: new Date().toISOString(),
    };

    // Update job record to COMPLETED
    jobRecord.status = 'COMPLETED';
    jobRecord.updatedAt = new Date().toISOString();
    await fsPromises.writeFile(jobFilePath, JSON.stringify(jobRecord, null, 2), 'utf-8');

    // Save clip record
    const clipMetaPath = path.join(this.clipsDir, `${clipId}.json`);
    await fsPromises.writeFile(clipMetaPath, JSON.stringify(clipRecord, null, 2), 'utf-8');

    return clipRecord;
  }

  /**
   * Human review gate: Approves or rejects a generated clip.
   */
  public async reviewClip(clipId: string, review: { approved: boolean; rejectionReason?: string }): Promise<FalGeneratedClipRecord> {
    const clipMetaPath = path.join(this.clipsDir, `${clipId}.json`);
    if (!fs.existsSync(clipMetaPath)) {
      throw new Error(`Generated FAL clip metadata not found: ${clipId}`);
    }

    const clip: FalGeneratedClipRecord = JSON.parse(await fsPromises.readFile(clipMetaPath, 'utf-8'));
    clip.reviewStatus = review.approved ? 'APPROVED' : 'REJECTED';
    if (!review.approved && review.rejectionReason) {
      clip.rejectionReason = review.rejectionReason;
    }

    await fsPromises.writeFile(clipMetaPath, JSON.stringify(clip, null, 2), 'utf-8');
    return clip;
  }

  /**
   * High-level convenience method: Submits to FAL queue and polls to completion.
   */
  public async generateVideoClip(req: FalGenerationRequest): Promise<FalGeneratedClipRecord> {
    const { requestId } = await this.submitImageToVideoJob(req);
    return this.pollAndDownloadResult(requestId);
  }

  /**
   * Retrieves tracked FAL job record by request ID.
   */
  public async getJobRecord(requestId: string): Promise<FalJobTrackingRecord | null> {
    const jobFilePath = path.join(this.jobsDir, `${requestId}.json`);
    if (!fs.existsSync(jobFilePath)) return null;
    return JSON.parse(await fsPromises.readFile(jobFilePath, 'utf-8'));
  }
}

export const falClient = new FalClient();
