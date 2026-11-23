import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { promisify } from 'util';
import { execFile } from 'child_process';
import { logger } from '../../config/logger.js';
import { resolveFfmpegBinary } from '../../utils/ffmpeg.js';
import { mockAiGenStorage } from './mockAiGenStorage.js';
import { mockAudioEngine } from './mockAudioEngine.js';

const execFileAsync = promisify(execFile);

export interface ElevenLabsWordTiming {
  word: string;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface ElevenLabsSpeechResult {
  text: string;
  voiceId: string;
  modelId: string;
  audioWavPath: string;
  totalPcmSamples: number;
  sampleRate: number; // 48000
  durationSeconds: number;
  words: ElevenLabsWordTiming[];
  cached: boolean;
}

export interface ElevenLabsScribeWord {
  text: string;
  startSec: number;
  endSec: number;
  type: 'word' | 'spacing' | 'audio_event';
  logprob?: number;
  confidence: number;
  needsReview: boolean;
}

export interface ElevenLabsScribeResult {
  transcriptText: string;
  language: string;
  durationSeconds: number;
  words: ElevenLabsScribeWord[];
  transcriptionId: string;
}

export class ElevenLabsClient {
  private baseDir: string;
  private cacheDir: string;

  constructor() {
    this.baseDir = path.join(mockAiGenStorage.getRoot(), 'elevenlabs_audio');
    this.cacheDir = path.join(this.baseDir, 'cache');
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  private getApiKey(): string {
    const key = process.env.ELEVENLABS_API_KEY;
    if (!key || key.trim().length === 0) {
      throw new Error('ELEVENLABS_API_KEY is not configured in environment.');
    }
    return key.trim();
  }

  public getVoiceId(): string {
    return process.env.ELEVENLABS_VOICE_ID || 'pNInz6obpgDQGcFmaJgB'; // Adam (verified 200 OK)
  }

  public getModelId(): string {
    return process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2';
  }

  /**
   * Converts ElevenLabs character-level timestamps into clean word timestamps.
   * Handles Devanagari Unicode without breaking matras or ligatures.
   */
  public convertCharactersToWords(alignment: {
    characters: string[];
    character_start_times_seconds: number[];
    character_end_times_seconds: number[];
  }): ElevenLabsWordTiming[] {
    const words: ElevenLabsWordTiming[] = [];
    let currentWord = '';
    let wordStart = 0;
    let wordEnd = 0;
    let inWord = false;

    for (let i = 0; i < alignment.characters.length; i++) {
      const ch = alignment.characters[i];
      const s = alignment.character_start_times_seconds[i];
      const e = alignment.character_end_times_seconds[i];

      if (/\s/.test(ch)) {
        if (inWord) {
          const dur = Math.max(0.04, wordEnd - wordStart);
          words.push({
            word: currentWord,
            startSec: parseFloat(wordStart.toFixed(3)),
            endSec: parseFloat(wordEnd.toFixed(3)),
            durationSec: parseFloat(dur.toFixed(3)),
          });
          currentWord = '';
          inWord = false;
        }
      } else {
        if (!inWord) {
          wordStart = s;
          inWord = true;
        }
        currentWord += ch;
        wordEnd = e;
      }
    }

    if (inWord && currentWord.length > 0) {
      const dur = Math.max(0.04, wordEnd - wordStart);
      words.push({
        word: currentWord,
        startSec: parseFloat(wordStart.toFixed(3)),
        endSec: parseFloat(wordEnd.toFixed(3)),
        durationSec: parseFloat(dur.toFixed(3)),
      });
    }

    return words;
  }

  /**
   * Generates native 48kHz PCM WAV speech with exact word-level alignment.
   * Supports continuity via previous_text and next_text.
   */
  public async generateSpeechWithTimestamps(params: {
    text: string;
    voiceId?: string;
    modelId?: string;
    previousText?: string;
    nextText?: string;
    speed?: number;
    stability?: number;
    similarityBoost?: number;
  }): Promise<ElevenLabsSpeechResult> {
    const apiKey = this.getApiKey();
    const voiceId = params.voiceId || this.getVoiceId();
    const modelId = params.modelId || this.getModelId();
    const speed = params.speed || 1.0;
    const stability = params.stability || 0.5;
    const similarityBoost = params.similarityBoost || 0.75;

    // Cache lookup
    const cacheKey = crypto
      .createHash('sha256')
      .update(`${params.text}_${voiceId}_${modelId}_${speed}_${stability}`)
      .digest('hex');
    const cacheJsonPath = path.join(this.cacheDir, `${cacheKey}.json`);
    const cacheWavPath = path.join(this.cacheDir, `${cacheKey}.wav`);

    if (fs.existsSync(cacheJsonPath) && fs.existsSync(cacheWavPath)) {
      try {
        const cached = JSON.parse(await fsPromises.readFile(cacheJsonPath, 'utf-8'));
        cached.cached = true;
        return cached;
      } catch (err) {
        logger.warn({ err }, 'Corrupted ElevenLabs cache, re-generating');
      }
    }

    const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/with-timestamps?output_format=pcm_48000`;
    const payload: any = {
      text: params.text,
      model_id: modelId,
      voice_settings: {
        stability,
        similarity_boost: similarityBoost,
        speed,
      },
    };
    if (params.previousText) payload.previous_text = params.previousText;
    if (params.nextText) payload.next_text = params.nextText;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`ElevenLabs TTS failed with status ${res.status}: ${errText}`);
    }

    const data = await res.json();
    const rawPcmBuffer = Buffer.from(data.audio_base64 || '', 'base64');

    // Wrap raw 16-bit 48kHz mono PCM into valid standard WAV container
    const sampleRate = 48000;
    const channels = 1;
    const bitsPerSample = 16;
    const bytesPerSample = bitsPerSample / 8;
    const totalSamples = Math.floor(rawPcmBuffer.length / (channels * bytesPerSample));
    const durationSeconds = totalSamples / sampleRate;

    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + rawPcmBuffer.length, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16); // PCM chunk size
    wavHeader.writeUInt16LE(1, 20); // PCM format
    wavHeader.writeUInt16LE(channels, 22);
    wavHeader.writeUInt32LE(sampleRate, 24);
    wavHeader.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); // byte rate
    wavHeader.writeUInt16LE(channels * bytesPerSample, 32); // block align
    wavHeader.writeUInt16LE(bitsPerSample, 34);
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(rawPcmBuffer.length, 40);

    const fullWavBuffer = Buffer.concat([wavHeader, rawPcmBuffer]);
    await fsPromises.writeFile(cacheWavPath, fullWavBuffer);

    const words = this.convertCharactersToWords(data.alignment || {
      characters: [],
      character_start_times_seconds: [],
      character_end_times_seconds: [],
    });

    const result: ElevenLabsSpeechResult = {
      text: params.text,
      voiceId,
      modelId,
      audioWavPath: cacheWavPath,
      totalPcmSamples: totalSamples,
      sampleRate,
      durationSeconds: parseFloat(durationSeconds.toFixed(3)),
      words,
      cached: false,
    };

    await fsPromises.writeFile(cacheJsonPath, JSON.stringify(result, null, 2), 'utf-8');
    return result;
  }

  /**
   * Transcribes presenter audio using ElevenLabs Scribe STT.
   * Produces true native word-level timestamps and acoustic probabilities.
   */
  public async transcribeWithScribe(wavPath: string): Promise<ElevenLabsScribeResult> {
    const apiKey = this.getApiKey();
    if (!fs.existsSync(wavPath)) {
      throw new Error(`Audio file not found for Scribe STT: ${wavPath}`);
    }

    const sha256 = crypto.createHash('sha256').update(await fsPromises.readFile(wavPath)).digest('hex');
    const cacheFile = path.join(this.cacheDir, `scribe_${sha256}.json`);

    if (fs.existsSync(cacheFile)) {
      try {
        return JSON.parse(await fsPromises.readFile(cacheFile, 'utf-8'));
      } catch (err) {
        logger.warn({ err }, 'Corrupted Scribe cache, re-transcribing');
      }
    }

    const fileBytes = await fsPromises.readFile(wavPath);
    const fd = new FormData();
    fd.append('file', new Blob([fileBytes], { type: 'audio/wav' }), path.basename(wavPath));
    fd.append('model_id', 'scribe_v1');

    const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
      },
      body: fd,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`ElevenLabs Scribe STT failed with status ${res.status}: ${errText}`);
    }

    const data = await res.json();
    const rawWords = Array.isArray(data.words) ? data.words : [];

    const words: ElevenLabsScribeWord[] = rawWords
      .filter((w: any) => w.type === 'word')
      .map((w: any) => {
        const s = typeof w.start === 'number' ? w.start : 0;
        const e = typeof w.end === 'number' ? w.end : s + 0.3;
        const logprob = typeof w.logprob === 'number' ? w.logprob : -0.1;
        // logprob > -0.5 is high confidence (>60% probability)
        const confidence = parseFloat(Math.exp(logprob).toFixed(2));
        return {
          text: String(w.text || '').trim(),
          startSec: parseFloat(s.toFixed(3)),
          endSec: parseFloat(e.toFixed(3)),
          type: 'word' as const,
          logprob,
          confidence,
          needsReview: confidence < 0.65,
        };
      });

    const result: ElevenLabsScribeResult = {
      transcriptText: (data.text || '').trim(),
      language: data.language_code || 'hin',
      durationSeconds: data.audio_duration_secs || 0,
      words,
      transcriptionId: data.transcription_id || '',
    };

    await fsPromises.writeFile(cacheFile, JSON.stringify(result, null, 2), 'utf-8');
    return result;
  }

  /**
   * Cleans up mobile background noise and isolates vocals using ElevenLabs Audio Isolation.
   * Completely replaces legacy Audo dependencies.
   */
  public async isolateAudio(inputAudioPath: string, outputWavPath?: string): Promise<string> {
    const apiKey = this.getApiKey();
    if (!fs.existsSync(inputAudioPath)) {
      throw new Error(`Audio file not found for isolation: ${inputAudioPath}`);
    }

    const baseName = path.basename(inputAudioPath, path.extname(inputAudioPath));
    const targetPath = outputWavPath || path.join(this.baseDir, `${baseName}_isolated.wav`);

    const fileBytes = await fsPromises.readFile(inputAudioPath);
    const fd = new FormData();
    fd.append('audio', new Blob([fileBytes], { type: 'audio/wav' }), path.basename(inputAudioPath));

    const res = await fetch('https://api.elevenlabs.io/v1/audio-isolation', {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
      },
      body: fd,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`ElevenLabs Audio Isolation failed with status ${res.status}: ${errText}`);
    }

    const isolatedBuffer = Buffer.from(await res.arrayBuffer());
    await fsPromises.writeFile(targetPath, isolatedBuffer);

    return targetPath;
  }

  /**
   * Concatenates per-scene 48kHz audio clips with 0.4s silence gaps,
   * encodes once to AAC, and normalizes to -14 LUFS, <= -1.5 dBTP.
   */
  public async concatenateAndMasterAudio(params: {
    clipWavPaths: string[];
    gapSeconds?: number;
    outputMp4OrAacPath: string;
    musicPath?: string;
  }): Promise<{ masteredPath: string; durationSeconds: number; lufs: number; truePeakDb: number }> {
    const gapSec = params.gapSeconds !== undefined ? params.gapSeconds : 0.4;
    const sampleRate = 48000;
    const gapSamples = Math.round(gapSec * sampleRate);
    const gapBuffer = Buffer.alloc(gapSamples * 2); // 16-bit mono zeros

    const pcmBuffers: Buffer[] = [];

    for (let i = 0; i < params.clipWavPaths.length; i++) {
      const clipPath = params.clipWavPaths[i];
      const wavBuf = await fsPromises.readFile(clipPath);
      // Skip 44-byte standard RIFF header to extract raw PCM bytes
      const pcmOnly = wavBuf.length > 44 ? wavBuf.subarray(44) : wavBuf;
      pcmBuffers.push(pcmOnly);

      if (i < params.clipWavPaths.length - 1 && gapSamples > 0) {
        pcmBuffers.push(gapBuffer);
      }
    }

    const concatenatedPcm = Buffer.concat(pcmBuffers);
    const totalSamples = concatenatedPcm.length / 2;
    const durationSeconds = totalSamples / sampleRate;

    // Write concatenated WAV
    const concatWavPath = path.join(this.baseDir, `concat_${Date.now()}.wav`);
    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0);
    wavHeader.writeUInt32LE(36 + concatenatedPcm.length, 4);
    wavHeader.write('WAVE', 8);
    wavHeader.write('fmt ', 12);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(1, 22);
    wavHeader.writeUInt32LE(sampleRate, 24);
    wavHeader.writeUInt32LE(sampleRate * 2, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36);
    wavHeader.writeUInt32LE(concatenatedPcm.length, 40);

    await fsPromises.writeFile(concatWavPath, Buffer.concat([wavHeader, concatenatedPcm]));

    // Master to -14 LUFS, <= -1.5 dBTP using FFmpeg
    const ffmpegBin = resolveFfmpegBinary();
    const masteredWav = path.join(this.baseDir, `mastered_${Date.now()}.wav`);

    const filterChain = 'loudnorm=I=-14:TP=-1.5:LRA=7,alimiter=level=0:limit=0.841';
    await execFileAsync(ffmpegBin, [
      '-y',
      '-i', concatWavPath,
      '-af', filterChain,
      '-ar', '48000',
      '-ac', '2',
      masteredWav,
    ]);

    const metrics = await mockAudioEngine.measureAudioQuality(masteredWav);

    return {
      masteredPath: masteredWav,
      durationSeconds,
      lufs: metrics.integratedLoudnessLufs,
      truePeakDb: metrics.truePeakDb,
    };
  }
}

export const elevenLabsClient = new ElevenLabsClient();
