import path from 'path';
import fs from 'fs';
import fsPromises from 'fs/promises';
import crypto from 'crypto';
import sharp from 'sharp';
import { runFfmpeg } from '../../utils/ffmpeg.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { mockAiGenStorage } from './mockAiGenStorage.js';

export type ModelArkSupportedModel =
  | 'dreamina-seedance-2-5-flash-261115'
  | 'dreamina-seedance-2-5-260628'
  | 'dreamina-seedance-2-0-mini-260615'
  | 'dreamina-seedance-2-0-fast-260128'
  | 'dreamina-seedance-2-0-260128';

export interface ModelArkTaskOptions {
  promptImageUrl: string;
  sourceImageBuffer?: Buffer;
  model?: ModelArkSupportedModel | string;
  promptText: string;
  ratio?: '9:16' | '16:9' | '1:1';
  resolution?: '720p' | '1080p' | '480p';
  durationSeconds?: number;
  hasHumanCostApproval: boolean; // MANDATORY GATE
}

export interface ModelArkTaskResult {
  taskId: string;
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'BLOCKED';
  model: string;
  outputVideoUrl?: string;
  localStorageKey?: string;
  posterUrl?: string;
  elapsedSeconds?: number;
  estimatedCostCredits: number;
  estimatedCostUsd: number;
  error?: string;
  fromCache?: boolean;
}

export class MockModelArkClient {
  private getBaseUrl(): string {
    return (env.MODELARK_BASE_URL || 'https://ark.ap-southeast.bytepluses.com/api/v3').replace(/\/+$/, '');
  }

  public getApiKey(): string {
    return env.MODELARK_API_KEY || '';
  }

  public isConfigured(): boolean {
    const key = this.getApiKey();
    return Boolean(key && key.startsWith('ark-'));
  }

  /**
   * Validates account key shape and permissions without creating chargeable jobs
   */
  public async validateAccountPermissions(): Promise<{
    configured: boolean;
    validKeyFormat: boolean;
    maskedKey: string;
    baseUrl: string;
  }> {
    const key = this.getApiKey();
    if (!key) {
      return { configured: false, validKeyFormat: false, maskedKey: 'NOT_SET', baseUrl: this.getBaseUrl() };
    }
    const masked = `${key.slice(0, 6)}...${key.slice(-4)}`;
    return {
      configured: true,
      validKeyFormat: key.startsWith('ark-') && key.length > 25,
      maskedKey: masked,
      baseUrl: this.getBaseUrl(),
    };
  }

  /**
   * Retrieves active video generation models available to this account
   */
  public async getAvailableModels(): Promise<string[]> {
    const defaultModels: string[] = [
      'dreamina-seedance-2-5-flash-261115',
      'dreamina-seedance-2-5-260628',
      'dreamina-seedance-2-0-mini-260615',
      'dreamina-seedance-2-0-fast-260128',
    ];

    const apiKey = this.getApiKey();
    if (!apiKey) return defaultModels;

    try {
      const res = await fetch(`${this.getBaseUrl()}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
      });

      if (!res.ok) return defaultModels;

      const data = (await res.json()) as { data?: Array<{ id: string }> };
      if (data?.data && Array.isArray(data.data)) {
        const seedanceModels = data.data
          .map((m) => m.id)
          .filter((id) => id.includes('seedance') || id.includes('dreamina') || id.includes('seedream'));
        return seedanceModels.length > 0 ? seedanceModels : defaultModels;
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to query live ModelArk models list, using verified defaults');
    }

    return defaultModels;
  }

  /**
   * Dispatches a video generation task to ModelArk with strict cost gating and disk caching
   */
  public async createImageToVideoTask(options: ModelArkTaskOptions): Promise<ModelArkTaskResult> {
    const targetModel = (options.model || env.MODELARK_VIDEO_MODEL || 'dreamina-seedance-2-5-flash-261115') as string;
    const isFlash = targetModel.includes('flash') || targetModel.includes('mini') || targetModel.includes('fast');
    const estimatedCostUsd = isFlash ? 0.05 : 0.15;
    const estimatedCostCredits = isFlash ? 1 : 3;

    // 1. HARD GATE: Mandatory Human Budget Approval
    if (!options.hasHumanCostApproval) {
      logger.warn('ModelArk paid generation blocked: human budget approval not granted');
      return {
        taskId: 'none',
        status: 'BLOCKED',
        model: targetModel,
        estimatedCostCredits,
        estimatedCostUsd,
        error: 'BLOCKED: Human budget approval required before initiating chargeable ModelArk task.',
      };
    }

    // 2. Validate API Key
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        taskId: 'none',
        status: 'BLOCKED',
        model: targetModel,
        estimatedCostCredits,
        estimatedCostUsd,
        error: 'BLOCKED: MODELARK_API_KEY is not configured in backend environment.',
      };
    }

    // 3. Prepare Image (Base64 data URI or public URL) & Compute Idempotency Cache Key
    const promptImageDataUri = await this.preparePromptImage(options.promptImageUrl, options.sourceImageBuffer);
    const cacheKey = crypto
      .createHash('sha256')
      .update(`${promptImageDataUri.slice(0, 500)}_${options.promptText}_${targetModel}_${options.durationSeconds || 5}`)
      .digest('hex');

    // Check disk cache for existing completed task to avoid duplicate paid API calls
    const cachedResult = await this.checkCachedTask(cacheKey, targetModel, estimatedCostCredits, estimatedCostUsd);
    if (cachedResult) {
      logger.info({ cacheKey, taskId: cachedResult.taskId }, 'Reusing cached ModelArk video animation');
      return cachedResult;
    }

    logger.info(
      { model: targetModel, ratio: options.ratio || '9:16', duration: options.durationSeconds || 5 },
      'Submitting ModelArk Dreamina Seedance video task'
    );

    const startTime = Date.now();

    try {
      const requestBody = {
        model: targetModel,
        content: [
          {
            type: 'text',
            text: options.promptText,
          },
          {
            type: 'image_url',
            image_url: {
              url: promptImageDataUri,
            },
            role: 'reference_image',
          },
        ],
        ratio: options.ratio || '9:16',
        resolution: options.resolution || '720p',
        duration: options.durationSeconds || 5,
        generate_audio: false,
      };

      const response = await fetch(`${this.getBaseUrl()}/contents/generations/tasks`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errorText = await response.text();
        logger.error({ status: response.status, errorText }, 'ModelArk API task creation failed');
        return {
          taskId: 'error',
          status: 'FAILED',
          model: targetModel,
          estimatedCostCredits,
          estimatedCostUsd,
          error: `ModelArk API error (${response.status}): ${errorText}`,
        };
      }

      const data = (await response.json()) as { id?: string; task_id?: string };
      const taskId = data.id || data.task_id;
      if (!taskId) {
        return {
          taskId: 'error',
          status: 'FAILED',
          model: targetModel,
          estimatedCostCredits,
          estimatedCostUsd,
          error: 'ModelArk API response did not contain a task ID.',
        };
      }

      logger.info({ taskId }, 'ModelArk task created, starting polling loop...');

      // Poll task status until complete or timeout (max 120 seconds)
      const pollResult = await this.pollTaskUntilComplete(taskId, apiKey, startTime, cacheKey);
      return {
        ...pollResult,
        model: targetModel,
        estimatedCostCredits,
        estimatedCostUsd,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown network failure';
      logger.error({ err }, 'Exception while calling ModelArk API');
      return {
        taskId: 'error',
        status: 'FAILED',
        model: targetModel,
        estimatedCostCredits,
        estimatedCostUsd,
        error: `ModelArk connection error: ${msg}`,
      };
    }
  }

  /**
   * Prepares a prompt image for ModelArk Seedance:
   * 1. If HTTPS URL or Data URI, returns as is.
   * 2. If video file, extracts a keyframe at 1s via FFmpeg.
   * 3. Normalizes & auto-orients with Sharp to 720x1280 portrait JPEG (<= 5MB).
   * 4. Returns base64 data:image/jpeg;base64,... string.
   */
  private async preparePromptImage(inputPathOrUrl: string, buffer?: Buffer): Promise<string> {
    if (
      inputPathOrUrl.startsWith('data:') ||
      inputPathOrUrl.startsWith('https://') ||
      inputPathOrUrl.startsWith('http://')
    ) {
      return inputPathOrUrl;
    }

    let imageBuffer: Buffer | null = buffer || null;

    if (!imageBuffer) {
      let absPath = inputPathOrUrl;
      if (!path.isAbsolute(absPath)) {
        if (absPath.startsWith('/storage/')) {
          absPath = path.join(mockAiGenStorage.getStorageDir(), absPath.replace(/^\/storage\//, ''));
        } else if (absPath.startsWith('storage/')) {
          absPath = path.join(mockAiGenStorage.getStorageDir(), absPath.replace(/^storage\//, ''));
        } else {
          absPath = path.join(mockAiGenStorage.getRoot(), absPath);
        }
      }

      if (!fs.existsSync(absPath)) {
        throw new Error(`ModelArk prompt image source file not found at: ${absPath}`);
      }

      const isVideo = /\.(mp4|mov|webm|m4v|avi)$/i.test(absPath);
      if (isVideo) {
        // Extract 1-second keyframe from video
        const tempKeyframe = path.join(
          mockAiGenStorage.getRoot(),
          'thumbnails',
          `keyframe_modelark_${Date.now()}.jpg`
        );
        await fsPromises.mkdir(path.dirname(tempKeyframe), { recursive: true });

        await runFfmpeg([
          '-y',
          '-ss', '00:00:01',
          '-i', absPath,
          '-vframes', '1',
          '-q:v', '2',
          tempKeyframe,
        ]);

        if (fs.existsSync(tempKeyframe)) {
          imageBuffer = await fsPromises.readFile(tempKeyframe);
          await fsPromises.unlink(tempKeyframe).catch(() => {});
        } else {
          throw new Error('Failed to extract keyframe from reference video for ModelArk animation.');
        }
      } else {
        imageBuffer = await fsPromises.readFile(absPath);
      }
    }

    // Auto-orient and normalize to 720x1280 (portrait 9:16), high quality JPEG
    const optimizedBuffer = await sharp(imageBuffer)
      .rotate()
      .resize({
        width: 720,
        height: 1280,
        fit: 'cover',
        position: 'center',
      })
      .jpeg({ quality: 90 })
      .toBuffer();

    return `data:image/jpeg;base64,${optimizedBuffer.toString('base64')}`;
  }

  /**
   * Polls task until complete, downloading the MP4 asset immediately upon success
   */
  private async pollTaskUntilComplete(
    taskId: string,
    apiKey: string,
    startTime: number,
    cacheKey?: string
  ): Promise<Pick<ModelArkTaskResult, 'taskId' | 'status' | 'outputVideoUrl' | 'localStorageKey' | 'posterUrl' | 'elapsedSeconds' | 'error'>> {
    const maxAttempts = 40; // 40 * 3s = 120s timeout
    let attempts = 0;

    while (attempts < maxAttempts) {
      attempts++;
      await new Promise((r) => setTimeout(r, 3000));

      try {
        const res = await fetch(`${this.getBaseUrl()}/contents/generations/tasks/${taskId}`, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
        });

        if (!res.ok) {
          logger.warn({ taskId, status: res.status }, 'ModelArk polling status check returned non-200');
          continue;
        }

        const taskData = (await res.json()) as any;
        const status = (taskData.status || taskData.task_status || '').toLowerCase();

        if (status === 'succeeded' || status === 'completed') {
          // Extract remote video URL
          const remoteUrl =
            taskData.content?.video_url ||
            taskData.result?.video_url ||
            taskData.output?.video_url ||
            taskData.data?.content?.video_url;

          if (!remoteUrl) {
            return {
              taskId,
              status: 'FAILED',
              elapsedSeconds: Math.round((Date.now() - startTime) / 1000),
              error: 'ModelArk task succeeded but no video_url was found in payload.',
            };
          }

          const elapsedSeconds = Math.round((Date.now() - startTime) / 1000);

          // Download remote video to isolated RealCRM storage before link expires (24h)
          const { localKey, posterKey } = await this.downloadClipLocally(taskId, remoteUrl);

          // Save cache record
          if (cacheKey) {
            await this.saveCacheRecord(cacheKey, {
              taskId,
              localKey,
              posterKey,
              elapsedSeconds,
            });
          }

          logger.info({ taskId, localKey, elapsedSeconds }, 'ModelArk video generation succeeded and persisted locally');

          return {
            taskId,
            status: 'SUCCEEDED',
            outputVideoUrl: `/storage/${localKey}`,
            localStorageKey: localKey,
            posterUrl: posterKey ? `/storage/${posterKey}` : undefined,
            elapsedSeconds,
          };
        }

        if (status === 'failed' || status === 'expired' || status === 'cancelled') {
          const errMsg =
            taskData.error?.message ||
            taskData.message ||
            taskData.failure_reason ||
            `Task ended with status ${status}`;

          return {
            taskId,
            status: 'FAILED',
            elapsedSeconds: Math.round((Date.now() - startTime) / 1000),
            error: errMsg,
          };
        }
      } catch (err) {
        logger.warn({ taskId, err }, 'Transient error while polling ModelArk task');
      }
    }

    return {
      taskId,
      status: 'FAILED',
      elapsedSeconds: Math.round((Date.now() - startTime) / 1000),
      error: 'Task timed out after 120 seconds while polling ModelArk.',
    };
  }

  /**
   * Downloads remote generated MP4 to RealCRM local storage and creates a poster frame
   */
  private async downloadClipLocally(taskId: string, remoteUrl: string): Promise<{ localKey: string; posterKey?: string }> {
    await mockAiGenStorage.init();
    const cleanFilename = `modelark_${taskId}.mp4`;
    const posterFilename = `modelark_${taskId}_poster.jpg`;

    const dir = path.join(mockAiGenStorage.getRoot(), 'modelark_clips');
    await fsPromises.mkdir(dir, { recursive: true });

    const absVideoPath = path.join(dir, cleanFilename);
    const absPosterPath = path.join(dir, posterFilename);
    const localRelKey = `mock_ai_gen/modelark_clips/${cleanFilename}`;
    const posterRelKey = `mock_ai_gen/modelark_clips/${posterFilename}`;

    try {
      const res = await fetch(remoteUrl);
      if (!res.ok) {
        throw new Error(`Failed to download ModelArk generated MP4 from remote URL (HTTP ${res.status})`);
      }

      const arrayBuffer = await res.arrayBuffer();
      await fsPromises.writeFile(absVideoPath, Buffer.from(arrayBuffer));

      // Extract 1-second poster preview frame
      await runFfmpeg([
        '-y',
        '-ss', '00:00:01',
        '-i', absVideoPath,
        '-vframes', '1',
        '-q:v', '2',
        absPosterPath,
      ]).catch(() => {});

      return {
        localKey: localRelKey,
        posterKey: fs.existsSync(absPosterPath) ? posterRelKey : undefined,
      };
    } catch (err: any) {
      logger.error({ taskId, err: err.message }, 'Failed to persist ModelArk clip locally');
      throw err;
    }
  }

  private async checkCachedTask(
    cacheKey: string,
    model: string,
    credits: number,
    costUsd: number
  ): Promise<ModelArkTaskResult | null> {
    try {
      const cacheDir = path.join(mockAiGenStorage.getRoot(), 'cache', 'modelark');
      const cacheFile = path.join(cacheDir, `${cacheKey}.json`);
      if (fs.existsSync(cacheFile)) {
        const raw = await fsPromises.readFile(cacheFile, 'utf8');
        const data = JSON.parse(raw);
        const absVideo = path.join(mockAiGenStorage.getRoot(), 'modelark_clips', `modelark_${data.taskId}.mp4`);
        if (fs.existsSync(absVideo)) {
          return {
            taskId: data.taskId,
            status: 'SUCCEEDED',
            model,
            outputVideoUrl: `/storage/${data.localKey}`,
            localStorageKey: data.localKey,
            posterUrl: data.posterKey ? `/storage/${data.posterKey}` : undefined,
            elapsedSeconds: data.elapsedSeconds || 0,
            estimatedCostCredits: credits,
            estimatedCostUsd: costUsd,
            fromCache: true,
          };
        }
      }
    } catch {
      // Ignore cache read failures
    }
    return null;
  }

  private async saveCacheRecord(cacheKey: string, data: any): Promise<void> {
    try {
      const cacheDir = path.join(mockAiGenStorage.getRoot(), 'cache', 'modelark');
      await fsPromises.mkdir(cacheDir, { recursive: true });
      await fsPromises.writeFile(path.join(cacheDir, `${cacheKey}.json`), JSON.stringify(data, null, 2), 'utf8');
    } catch {
      // Ignore cache write failures
    }
  }
}

export const mockModelArkClient = new MockModelArkClient();
