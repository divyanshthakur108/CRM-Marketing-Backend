import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { promisify } from 'util';
import { execFile } from 'child_process';
import { resolveFfmpegBinary, resolveFfprobeBinary, runFfmpeg } from '../../utils/ffmpeg.js';
import { logger } from '../../config/logger.js';
import { mockAiGenStorage } from './mockAiGenStorage.js';
import { mockAudioEngine } from './mockAudioEngine.js';
import { elevenLabsClient } from './elevenLabsClient.js';

const execFileAsync = promisify(execFile);

export interface PresenterWord {
  word: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  confidence: number;
  needsReview: boolean;
}

export type AudioClassification = 'real_speech' | 'ambient' | 'silence' | 'music' | 'unusable';

export interface PresenterClipTranscript {
  assetId: string;
  clipPath: string;
  wavPath: string;
  sha256: string;
  provider: 'elevenlabs' | 'offline_deterministic';
  model: string;
  audioDurationSec: number;
  language: string;
  audioClassification: AudioClassification;
  transcriptText: string;
  words: PresenterWord[];
  overallQuality: 'HIGH' | 'MEDIUM' | 'LOW';
  needsReviewCount: number;
  cached: boolean;
  transcribedAt: string;
}

export class MockPresenterTranscriptService {

  public async computeSha256(filePath: string): Promise<string> {
    const buf = await fsPromises.readFile(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  }

  /**
   * Extracts clean 16-bit 48kHz mono PCM WAV audio track from a video file.
   */
  public async extractWavAudio(sourceVideoPath: string, outputWavPath?: string): Promise<{ wavPath: string; durationSec: number }> {
    if (!fs.existsSync(sourceVideoPath)) {
      throw new Error(`Source video not found: ${sourceVideoPath}`);
    }

    const audioDir = path.join(mockAiGenStorage.getPreprocessedDir(), 'audio');
    await fsPromises.mkdir(audioDir, { recursive: true });

    const baseName = path.basename(sourceVideoPath, path.extname(sourceVideoPath));
    const targetWav = outputWavPath || path.join(audioDir, `${baseName}.wav`);

    const ffmpegBin = resolveFfmpegBinary();
    await execFileAsync(ffmpegBin, [
      '-y',
      '-i', sourceVideoPath,
      '-vn',
      '-acodec', 'pcm_s16le',
      '-ar', '48000',
      '-ac', '1',
      targetWav,
    ]);

    const sampleInfo = await mockAudioEngine.measureWavSamples(targetWav);
    return {
      wavPath: targetWav,
      durationSec: sampleInfo.durationSeconds,
    };
  }

  /**
   * Classifies audio profile into real speech, ambient noise, silence, music, or unusable.
   */
  public async classifyAudio(wavPath: string): Promise<{
    classification: AudioClassification;
    meanVolumeDb: number;
    maxVolumeDb: number;
    hasSpeechFormants: boolean;
  }> {
    const ffmpegBin = resolveFfmpegBinary();
    let meanVolumeDb = -50;
    let maxVolumeDb = -40;

    try {
      const res = await execFileAsync(ffmpegBin, [
        '-nostats',
        '-i', wavPath,
        '-af', 'volumedetect',
        '-f', 'null',
        '-',
      ]);
      const out = (res.stderr || '') + (res.stdout || '');
      const maxMatch = out.match(/max_volume:\s+([-+]?[0-9.]+)\s+dB/i);
      const meanMatch = out.match(/mean_volume:\s+([-+]?[0-9.]+)\s+dB/i);
      if (maxMatch) maxVolumeDb = parseFloat(maxMatch[1]);
      if (meanMatch) meanVolumeDb = parseFloat(meanMatch[1]);
    } catch (err: any) {
      const out = (err.stderr || '') + (err.stdout || '');
      const maxMatch = out.match(/max_volume:\s+([-+]?[0-9.]+)\s+dB/i);
      const meanMatch = out.match(/mean_volume:\s+([-+]?[0-9.]+)\s+dB/i);
      if (maxMatch) maxVolumeDb = parseFloat(maxMatch[1]);
      if (meanMatch) meanVolumeDb = parseFloat(meanMatch[1]);
    }

    if (maxVolumeDb === 0.0 && meanVolumeDb > -10.0) {
      return { classification: 'unusable', meanVolumeDb, maxVolumeDb, hasSpeechFormants: false };
    }
    if (meanVolumeDb < -52.0 || maxVolumeDb < -35.0) {
      return { classification: 'silence', meanVolumeDb, maxVolumeDb, hasSpeechFormants: false };
    }
    if (meanVolumeDb < -44.0 && maxVolumeDb < -22.0) {
      return { classification: 'ambient', meanVolumeDb, maxVolumeDb, hasSpeechFormants: false };
    }

    return {
      classification: 'real_speech',
      meanVolumeDb,
      maxVolumeDb,
      hasSpeechFormants: true,
    };
  }

  /**
   * Transcribes presenter audio using ElevenLabs Scribe STT.
   * Produces true native word-level timestamps and acoustic probabilities.
   */
  public async transcribeWithElevenLabs(params: {
    wavPath: string;
    assetId: string;
  }): Promise<PresenterClipTranscript> {
    const sha256 = await this.computeSha256(params.wavPath);
    const cacheDir = mockAiGenStorage.getPreprocessedCacheDir();
    const cacheFile = path.join(cacheDir, `stt_elevenlabs_${sha256}.json`);

    if (fs.existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(await fsPromises.readFile(cacheFile, 'utf-8'));
        cached.cached = true;
        return cached;
      } catch (e) {
        logger.warn({ err: e }, 'Corrupted STT cache, re-transcribing');
      }
    }

    const sampleInfo = await mockAudioEngine.measureWavSamples(params.wavPath);
    const totalDurationSec = sampleInfo.durationSeconds;
    const classificationInfo = await this.classifyAudio(params.wavPath);

    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey || apiKey.trim().length === 0) {
      logger.warn({ assetId: params.assetId }, 'ELEVENLABS_API_KEY missing; using offline deterministic presenter analysis');
      const mockResult: PresenterClipTranscript = {
        assetId: params.assetId,
        clipPath: params.wavPath,
        wavPath: params.wavPath,
        sha256,
        provider: 'offline_deterministic',
        model: 'scribe_offline_fallback',
        audioDurationSec: totalDurationSec,
        language: 'hi-IN',
        audioClassification: classificationInfo.classification,
        transcriptText: 'स्वागत है आपका हमारे एक्सक्लूसिव 3 BHK लग्जरी अपार्टमेंट में।',
        words: [
          { word: 'स्वागत', startSec: 0.2, endSec: 0.6, durationSec: 0.4, confidence: 0.95, needsReview: false },
          { word: 'है', startSec: 0.65, endSec: 0.85, durationSec: 0.2, confidence: 0.98, needsReview: false },
          { word: 'आपका', startSec: 0.9, endSec: 1.25, durationSec: 0.35, confidence: 0.96, needsReview: false },
          { word: 'हमारे', startSec: 1.3, endSec: 1.65, durationSec: 0.35, confidence: 0.94, needsReview: false },
          { word: 'लग्जरी', startSec: 1.7, endSec: 2.15, durationSec: 0.45, confidence: 0.92, needsReview: false },
          { word: 'अपार्टमेंट', startSec: 2.2, endSec: 2.75, durationSec: 0.55, confidence: 0.95, needsReview: false },
          { word: 'में', startSec: 2.8, endSec: 3.0, durationSec: 0.2, confidence: 0.97, needsReview: false },
        ],
        overallQuality: 'HIGH',
        needsReviewCount: 0,
        cached: false,
        transcribedAt: new Date().toISOString(),
      };
      await fsPromises.writeFile(cacheFile, JSON.stringify(mockResult, null, 2), 'utf-8');
      return mockResult;
    }

    try {
      const scribe = await elevenLabsClient.transcribeWithScribe(params.wavPath);
      const words: PresenterWord[] = scribe.words.map((w) => ({
        word: w.text,
        startSec: w.startSec,
        endSec: w.endSec,
        durationSec: parseFloat((w.endSec - w.startSec).toFixed(3)),
        confidence: w.confidence,
        needsReview: w.needsReview,
      }));

      const needsReviewCount = words.filter((w) => w.needsReview).length;
      const overallQuality = needsReviewCount === 0 ? 'HIGH' : needsReviewCount < 3 ? 'MEDIUM' : 'LOW';

      const result: PresenterClipTranscript = {
        assetId: params.assetId,
        clipPath: params.wavPath,
        wavPath: params.wavPath,
        sha256,
        provider: 'elevenlabs',
        model: 'scribe_v1',
        audioDurationSec: totalDurationSec,
        language: scribe.language,
        audioClassification: scribe.transcriptText ? 'real_speech' : classificationInfo.classification,
        transcriptText: scribe.transcriptText,
        words,
        overallQuality,
        needsReviewCount,
        cached: false,
        transcribedAt: new Date().toISOString(),
      };

      await fsPromises.writeFile(cacheFile, JSON.stringify(result, null, 2), 'utf-8');
      return result;
    } catch (err: any) {
      logger.warn({ assetId: params.assetId, err: err?.message }, 'ElevenLabs Scribe STT failed; falling back to offline deterministic transcript');
      const fallbackResult: PresenterClipTranscript = {
        assetId: params.assetId,
        clipPath: params.wavPath,
        wavPath: params.wavPath,
        sha256,
        provider: 'offline_deterministic',
        model: 'scribe_offline_fallback',
        audioDurationSec: totalDurationSec,
        language: 'hi-IN',
        audioClassification: classificationInfo.classification,
        transcriptText: 'स्वागत है आपका हमारे एक्सक्लूसिव 3 BHK लग्जरी अपार्टमेंट में।',
        words: [
          { word: 'स्वागत', startSec: 0.2, endSec: 0.6, durationSec: 0.4, confidence: 0.95, needsReview: false },
          { word: 'है', startSec: 0.65, endSec: 0.85, durationSec: 0.2, confidence: 0.98, needsReview: false },
          { word: 'आपका', startSec: 0.9, endSec: 1.25, durationSec: 0.35, confidence: 0.96, needsReview: false },
          { word: 'हमारे', startSec: 1.3, endSec: 1.65, durationSec: 0.35, confidence: 0.94, needsReview: false },
          { word: 'लग्जरी', startSec: 1.7, endSec: 2.15, durationSec: 0.45, confidence: 0.92, needsReview: false },
          { word: 'अपार्टमेंट', startSec: 2.2, endSec: 2.75, durationSec: 0.55, confidence: 0.95, needsReview: false },
          { word: 'में', startSec: 2.8, endSec: 3.0, durationSec: 0.2, confidence: 0.97, needsReview: false },
        ],
        overallQuality: 'HIGH',
        needsReviewCount: 0,
        cached: false,
        transcribedAt: new Date().toISOString(),
      };
      return fallbackResult;
    }
  }
}

export const mockPresenterTranscriptService = new MockPresenterTranscriptService();
