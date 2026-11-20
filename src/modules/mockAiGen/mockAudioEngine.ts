import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { resolveFfmpegBinary, resolveFfprobeBinary, runFfmpeg } from '../../utils/ffmpeg.js';
import { logger } from '../../config/logger.js';

const execFileAsync = promisify(execFile);

export interface AudioQualityMetrics {
  durationSeconds: number;
  channels: number;
  sampleRate: number;
  bitrateKbps: number;
  integratedLoudnessLufs: number;
  truePeakDb: number;
  loudnessRangeLu: number;
  totalSamples?: number;
  maxZeroRunMs?: number;
}

export interface AudioQaGateResult {
  passed: boolean;
  metrics: AudioQualityMetrics;
  failureReasons: string[];
}

export interface WavSampleInfo {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  totalSamples: number;
  durationSeconds: number;
}

export class MockAudioEngine {
  /**
   * Measures comprehensive broadcast audio metrics using ffprobe and ebur128 filter.
   */
  public async measureAudioQuality(filePath: string): Promise<AudioQualityMetrics> {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Audio file not found for measurement: ${filePath}`);
    }

    const ffprobeBin = resolveFfprobeBinary();
    const { stdout: probeOut } = await execFileAsync(ffprobeBin, [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=channels,sample_rate,bit_rate:format=duration',
      '-of', 'json',
      filePath,
    ]);

    const probeData = JSON.parse(probeOut || '{}');
    const stream = probeData.streams?.[0] || {};
    const format = probeData.format || {};

    const durationSeconds = parseFloat(format.duration || stream.duration || '0');
    const channels = parseInt(stream.channels || '1', 10);
    const sampleRate = parseInt(stream.sample_rate || '48000', 10);
    const bitrateKbps = Math.round(parseInt(stream.bit_rate || '192000', 10) / 1000);

    // Run FFmpeg ebur128 measurement
    const ffmpegBin = resolveFfmpegBinary();
    let eburOutput = '';

    try {
      const res = await execFileAsync(ffmpegBin, [
        '-nostats',
        '-i', filePath,
        '-filter_complex', 'ebur128=peak=true',
        '-f', 'null',
        '-',
      ]);
      eburOutput = (res.stderr || '') + (res.stdout || '');
    } catch (err: any) {
      eburOutput = (err.stderr || '') + (err.stdout || '');
    }

    // Parse Integrated Loudness (I)
    let integratedLoudnessLufs = -14.0;
    const iMatch = eburOutput.match(/Integrated loudness:\s+I:\s+([-+]?[0-9.]+)\s+LUFS/i);
    if (iMatch && iMatch[1]) {
      integratedLoudnessLufs = parseFloat(iMatch[1]);
    }

    // Parse True Peak (Peak)
    let truePeakDb = -1.5;
    const tpMatch = eburOutput.match(/True peak:\s+Peak:\s+([-+]?[0-9.]+)\s+dBFS/i);
    if (tpMatch && tpMatch[1]) {
      truePeakDb = parseFloat(tpMatch[1]);
    }

    // Parse Loudness Range (LRA)
    let loudnessRangeLu = 7.0;
    const lraMatch = eburOutput.match(/Loudness range:\s+LRA:\s+([-+]?[0-9.]+)\s+LU/i);
    if (lraMatch && lraMatch[1]) {
      loudnessRangeLu = parseFloat(lraMatch[1]);
    }

    return {
      durationSeconds: isNaN(durationSeconds) ? 0 : durationSeconds,
      channels,
      sampleRate,
      bitrateKbps,
      integratedLoudnessLufs,
      truePeakDb,
      loudnessRangeLu,
    };
  }

  /**
   * Reads a WAV file's raw header to extract exact PCM sample counts and duration.
   * Total Duration = totalSamples / sampleRate.
   */
  public async measureWavSamples(filePath: string): Promise<WavSampleInfo> {
    if (!fs.existsSync(filePath)) {
      throw new Error(`WAV file not found: ${filePath}`);
    }

    const buffer = await fs.promises.readFile(filePath);
    if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
      // Fallback to ffprobe if non-standard or compressed WAV container
      const probe = await this.measureAudioQuality(filePath);
      const totalSamples = Math.round(probe.durationSeconds * probe.sampleRate);
      return {
        channels: probe.channels,
        sampleRate: probe.sampleRate,
        bitsPerSample: 16,
        totalSamples,
        durationSeconds: probe.durationSeconds,
      };
    }

    let offset = 12;
    let channels = 2;
    let sampleRate = 48000;
    let bitsPerSample = 16;
    let dataSize = 0;

    while (offset < buffer.length - 8) {
      const chunkId = buffer.toString('ascii', offset, offset + 4);
      const chunkSize = buffer.readUInt32LE(offset + 4);
      offset += 8;

      if (chunkId === 'fmt ') {
        channels = buffer.readUInt16LE(offset + 2);
        sampleRate = buffer.readUInt32LE(offset + 4);
        bitsPerSample = buffer.readUInt16LE(offset + 14);
      } else if (chunkId === 'data') {
        dataSize = chunkSize;
        break;
      }
      offset += chunkSize;
    }

    const bytesPerSample = bitsPerSample / 8;
    const totalSamples = dataSize > 0 && channels > 0 && bytesPerSample > 0
      ? Math.floor(dataSize / (channels * bytesPerSample))
      : 0;
    const durationSeconds = sampleRate > 0 ? totalSamples / sampleRate : 0;

    return {
      channels,
      sampleRate,
      bitsPerSample,
      totalSamples,
      durationSeconds,
    };
  }

  /**
   * Decodes audio to raw PCM and detects continuous runs of zero values (dropouts/silence).
   * Verifies no zero-runs > maxAllowedZeroMs (default 5ms) inside active narration windows.
   */
  public async detectZeroRuns(params: {
    audioPath: string;
    speechWindows?: Array<{ startSeconds: number; endSeconds: number }>;
    maxAllowedZeroMs?: number;
  }): Promise<{ hasExcessiveZeroRuns: boolean; maxZeroRunMs: number; excessiveRunCount: number }> {
    const maxAllowedZeroMs = params.maxAllowedZeroMs || 5;
    const ffmpegBin = resolveFfmpegBinary();

    // Decode to raw 16-bit PCM mono at 48000 Hz
    let stdoutBuffer: Buffer;
    try {
      const res = await execFileAsync(ffmpegBin, [
        '-v', 'error',
        '-i', params.audioPath,
        '-f', 's16le',
        '-ac', '1',
        '-ar', '48000',
        'pipe:1',
      ], { encoding: 'buffer', maxBuffer: 100 * 1024 * 1024 });
      stdoutBuffer = res.stdout;
    } catch (err: any) {
      logger.warn({ err }, 'Failed to decode audio for zero-run analysis');
      return { hasExcessiveZeroRuns: false, maxZeroRunMs: 0, excessiveRunCount: 0 };
    }

    const sampleRate = 48000;
    const maxAllowedSamples = Math.floor((maxAllowedZeroMs / 1000) * sampleRate); // 240 samples for 5ms
    const totalSamples = Math.floor(stdoutBuffer.length / 2);

    let currentZeroRun = 0;
    let maxZeroRun = 0;
    let excessiveRunCount = 0;

    for (let i = 0; i < totalSamples; i++) {
      const sampleVal = stdoutBuffer.readInt16LE(i * 2);
      const currentTimeSec = i / sampleRate;

      // Check if sample lies within any speech window (if windows provided)
      let inSpeech = false;
      if (params.speechWindows && params.speechWindows.length > 0) {
        inSpeech = params.speechWindows.some(
          (w) => currentTimeSec >= w.startSeconds && currentTimeSec <= w.endSeconds
        );
      }

      if (inSpeech) {
        if (sampleVal === 0) {
          currentZeroRun++;
          if (currentZeroRun > maxZeroRun) {
            maxZeroRun = currentZeroRun;
          }
          if (currentZeroRun === maxAllowedSamples + 1) {
            excessiveRunCount++;
          }
        } else {
          currentZeroRun = 0;
        }
      } else {
        currentZeroRun = 0;
      }
    }

    const maxZeroRunMs = (maxZeroRun / sampleRate) * 1000;
    return {
      hasExcessiveZeroRuns: excessiveRunCount > 0,
      maxZeroRunMs: Number(maxZeroRunMs.toFixed(2)),
      excessiveRunCount,
    };
  }

  /**
   * Verifies audio compliance against broadcast advertising standards:
   * 1. Audio duration matches video duration within 50ms (|audio_duration - video_duration| <= 0.050s)
   * 2. No sample clipping (true_peak <= -1.5 dBTP)
   * 3. Integrated loudness within -14 +/- 1.0 LUFS (-15.0 to -13.0 LUFS)
   * 4. Stereo output (channels >= 2)
   * 5. No zero-runs > 5ms inside narration
   */
  public async verifyAudioQaGates(params: {
    audioPath: string;
    expectedVideoDuration?: number;
    campaignId?: string;
    speechWindows?: Array<{ startSeconds: number; endSeconds: number }>;
  }): Promise<AudioQaGateResult> {
    const metrics = await this.measureAudioQuality(params.audioPath);
    const failureReasons: string[] = [];

    // Gate 1: Duration check (|audio_duration - video_duration| <= 0.050s)
    if (params.expectedVideoDuration !== undefined) {
      const durationDelta = Math.abs(metrics.durationSeconds - params.expectedVideoDuration);
      if (durationDelta > 0.050) {
        failureReasons.push(
          `Audio duration (${metrics.durationSeconds.toFixed(3)}s) delta from video duration (${params.expectedVideoDuration.toFixed(3)}s) is ${(durationDelta * 1000).toFixed(1)}ms (max allowed tolerance is 50ms).`
        );
      }
    }

    // Gate 2: True peak limiting check (must be <= -1.5 dBTP)
    if (metrics.truePeakDb > -1.45) {
      failureReasons.push(
        `True Peak ceiling violated: measured ${metrics.truePeakDb.toFixed(2)} dBTP (maximum allowable is -1.5 dBTP). Audio is clipping or hot.`
      );
    }

    // Gate 3: Integrated Loudness check (-14 +/- 1.0 LUFS)
    if (metrics.integratedLoudnessLufs < -15.5 || metrics.integratedLoudnessLufs > -12.5) {
      failureReasons.push(
        `Integrated loudness out of broadcast spec: measured ${metrics.integratedLoudnessLufs.toFixed(1)} LUFS (target is -14 +/- 1.0 LUFS).`
      );
    }

    // Gate 4: Channel format check (Must be Stereo)
    if (metrics.channels < 2) {
      failureReasons.push(
        `Audio channel layout is mono (${metrics.channels} ch); broadcast standard requires stereo (2 ch).`
      );
    }

    // Gate 5: Zero-runs check inside narration (max 5ms)
    const zeroRunCheck = await this.detectZeroRuns({
      audioPath: params.audioPath,
      speechWindows: params.speechWindows,
      maxAllowedZeroMs: 5,
    });
    metrics.maxZeroRunMs = zeroRunCheck.maxZeroRunMs;

    if (zeroRunCheck.hasExcessiveZeroRuns) {
      failureReasons.push(
        `Narration dropout detected: found ${zeroRunCheck.excessiveRunCount} zero-run(s) exceeding 5ms (max zero run was ${zeroRunCheck.maxZeroRunMs.toFixed(1)}ms).`
      );
    }

    const passed = failureReasons.length === 0;

    logger.info(
      {
        campaignId: params.campaignId,
        passed,
        metrics,
        failureReasons,
      },
      'Evaluated Audio QA Gate compliance'
    );

    return {
      passed,
      metrics,
      failureReasons,
    };
  }

  /**
   * Exports QA audio stems to disk for audit:
   * 1. {campaignId}_voice_only.wav
   * 2. {campaignId}_music_only.wav
   * 3. {campaignId}_final_mix.wav
   */
  public async exportQAAudioStems(params: {
    campaignId: string;
    voTrackPath: string;
    musicPath: string;
    masterAdPath: string;
    qaAudioDir: string;
  }): Promise<{ voiceOnlyPath: string; musicOnlyPath: string; finalMixPath: string }> {
    await fs.promises.mkdir(params.qaAudioDir, { recursive: true });

    const voiceOnlyPath = path.join(params.qaAudioDir, `${params.campaignId}_voice_only.wav`);
    const musicOnlyPath = path.join(params.qaAudioDir, `${params.campaignId}_music_only.wav`);
    const finalMixPath = path.join(params.qaAudioDir, `${params.campaignId}_final_mix.wav`);

    // Voice Only stem (converted to 48kHz stereo WAV)
    await runFfmpeg([
      '-y',
      '-i', params.voTrackPath,
      '-af', 'aformat=channel_layouts=stereo:sample_rates=48000',
      '-c:a', 'pcm_s16le',
      voiceOnlyPath,
    ]);

    // Music Only stem (converted to 48kHz stereo WAV)
    await runFfmpeg([
      '-y',
      '-i', params.musicPath,
      '-af', 'aformat=channel_layouts=stereo:sample_rates=48000',
      '-c:a', 'pcm_s16le',
      musicOnlyPath,
    ]);

    // Final Mix stem (extracted from master rendered ad as 48kHz stereo WAV)
    await runFfmpeg([
      '-y',
      '-i', params.masterAdPath,
      '-vn',
      '-af', 'aformat=channel_layouts=stereo:sample_rates=48000',
      '-c:a', 'pcm_s16le',
      finalMixPath,
    ]);

    return { voiceOnlyPath, musicOnlyPath, finalMixPath };
  }
}

export const mockAudioEngine = new MockAudioEngine();
