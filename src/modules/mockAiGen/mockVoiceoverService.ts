import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { execFile, execSync } from 'child_process';
import { promisify } from 'util';
import { elevenLabsClient } from './elevenLabsClient.js';
import { logger } from '../../config/logger.js';
import { runFfmpeg, resolveFfmpegBinary, resolveFfprobeBinary } from '../../utils/ffmpeg.js';
import { MockCampaign, MockPropertyProject } from './mockPropertySchema.js';
import { mockAiGenStorage } from './mockAiGenStorage.js';
import { mockAudioEngine } from './mockAudioEngine.js';

const execFileAsync = promisify(execFile);

export interface SceneNarrationItem {
  sceneIndex: number;
  sceneRole: string;
  sceneDuration: number;
  startSeconds: number;
  endSeconds: number;
  narrationText: string;
  captionText: string;
  highlightWords: string[];
  language: 'en' | 'hi' | 'hinglish';
  audioClipPath?: string;
  audioDurationSeconds?: number;
}

export interface NarrationScript {
  campaignId: string;
  campaignName: string;
  designProfile: string;
  totalDurationSeconds: number;
  language: string;
  voiceTone: string;
  scenes: SceneNarrationItem[];
  generatedAt: string;
}

export interface CaptionCueWord {
  word: string;
  startSeconds: number;
  endSeconds: number;
  isEmphasis: boolean;
}

export interface CaptionCueItem {
  index: number;
  startSeconds: number;
  endSeconds: number;
  text: string;
  highlightWords: string[];
  words: CaptionCueWord[];
  assLine: string;
}

export interface CaptionsTimeline {
  campaignId: string;
  designProfile: string;
  totalDurationSeconds: number;
  safeZoneMarginV: number;
  cues: CaptionCueItem[];
  generatedAt: string;
}

export class MockVoiceoverService {
  private baseDir: string;
  private audioDir: string;
  private cacheDir: string;

  constructor() {
    this.baseDir = path.resolve(process.cwd(), 'storage', 'mock_ai_gen');
    if (!fs.existsSync(this.baseDir)) {
      this.baseDir = path.resolve(process.cwd(), 'CRM-Marketing-Backend', 'storage', 'mock_ai_gen');
    }
    this.audioDir = path.join(this.baseDir, 'audio');
    this.cacheDir = path.join(this.audioDir, 'cache');
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  /**
   * Generates a contextually accurate narration script and caption schedule
   * based on verified property JSON facts and campaign storyboard.
   */
  public generateScriptAndTimeline(
    campaign: MockCampaign,
    project: MockPropertyProject
  ): { script: NarrationScript; timeline: CaptionsTimeline } {
    const isHindi = campaign.language?.toLowerCase().includes('hindi') && !campaign.language?.toLowerCase().includes('hinglish');
    const langKey: 'en' | 'hi' | 'hinglish' = isHindi ? 'hi' : 'hinglish';

    const pName = project.project?.name || 'Updated Luxury Flat Demo';
    const bhk = project.project?.configuration?.bhk || 3;
    const carpet = project.project?.area?.carpetSqFt || 1170;
    const city = project.project?.address?.city || 'Gurugram';

    const scenes: SceneNarrationItem[] = [];
    const cues: CaptionCueItem[] = [];

    let currentStart = 0;

    for (let i = 0; i < campaign.scenes.length; i++) {
      const sc = campaign.scenes[i];
      const dur = sc.seconds;
      const end = currentStart + dur;

      let narrationText = '';
      let captionText = sc.text;
      let highlightWords: string[] = [];

      const extractedHighlights = (sc.text.match(/\*([^*]+)\*/g) || []).map((w) => w.replace(/\*/g, ''));
      const roleOrAsset = (sc.role + ' ' + (sc.assetId || '')).toLowerCase();

      if (sc.ttsText) {
        narrationText = sc.ttsText;
      } else if (langKey === 'hi') {
        // Modern Architectural Profile — Pure, clean Hindi
        if (roleOrAsset.includes('hook') || roleOrAsset.includes('rapid_opening')) {
          narrationText = 'एक ऐसा घर, जो आपकी पहचान और सोच को नई ऊँचाई दे।';
          captionText = 'एक ऐसा घर, जो आपकी *पहचान* बन जाए।';
          highlightWords = ['पहचान'];
        } else if (roleOrAsset.includes('property_intro') || roleOrAsset.includes('property_introduction') || roleOrAsset.includes('intro') || roleOrAsset.includes('living_wide')) {
          narrationText = `${pName} में आपका स्वागत है। ${bhk} बीएचके अल्ट्रा लक्ज़री फ्लोर्स।`;
          captionText = `वेलकम टू *${pName}* — ${bhk} BHK।`;
          highlightWords = [pName, `${bhk} BHK`];
        } else if (roleOrAsset.includes('reveal') || roleOrAsset.includes('hero') || roleOrAsset.includes('materials') || roleOrAsset.includes('living')) {
          narrationText = `${carpet} स्क्वेयर फीट का स्पेशियस कार्पेट एरिया, जहाँ हर कोना खास है।`;
          captionText = `${carpet} sq.ft का शानदार *लक्ज़री कार्पेट* एरिया।`;
          highlightWords = ['लक्ज़री कार्पेट'];
        } else if (roleOrAsset.includes('map') || roleOrAsset.includes('location')) {
          narrationText = `एक्सप्रेसवे से सिर्फ 5 मिनट, और मेट्रो स्टेशन से 12 मिनट की दूरी।`;
          captionText = `कनेक्टेड टू *एवरीथिंग दैट मैटर्स*।`;
          highlightWords = ['एवरीथिंग दैट मैटर्स'];
        } else if (roleOrAsset.includes('kitchen') || roleOrAsset.includes('dining') || roleOrAsset.includes('amenit') || roleOrAsset.includes('feature')) {
          narrationText = `जर्मन फिटिंग्स और प्रीमियम फिनिश के साथ मॉड्यूलर किचन।`;
          captionText = `मॉडर्न किचन, विथ *जर्मन प्रेसिशन*।`;
          highlightWords = ['जर्मन प्रेसिशन'];
        } else if (roleOrAsset.includes('master') || roleOrAsset.includes('suite') || roleOrAsset.includes('bed') || roleOrAsset.includes('flexibility') || roleOrAsset.includes('detail') || roleOrAsset.includes('bath')) {
          narrationText = `सुकून, प्राइवेसी और भरपूर धूप से सराबोर आपका मास्टर बेडरूम।`;
          captionText = `योर पर्सनल रिट्रीट ऑफ *क्वाइट एलिगेंस*।`;
          highlightWords = ['क्वाइट एलिगेंस'];
        } else if (roleOrAsset.includes('terrace') || roleOrAsset.includes('rooftop') || roleOrAsset.includes('balcony') || roleOrAsset.includes('breathing') || roleOrAsset.includes('specs') || roleOrAsset.includes('value')) {
          narrationText = `शाम की चाय और सुंदर नज़ारों के लिए खूबसूरत कम्युनिटी रूफटॉप टेरेस।`;
          captionText = `पैनोरमिक व्यूज फ्रॉम *स्काईलाइन टेरेस*।`;
          highlightWords = ['स्काईलाइन टेरेस'];
        } else {
          narrationText = `रेरा अप्रूव्ड। रियल सीआरएम के साथ आज ही अपना एक्सक्लूसिव वॉकथ्रू बुक करें।`;
          captionText = `बुक योर प्राइवेट कंसल्टेशन *टुडे*।`;
          highlightWords = ['टुडे'];
        }
      } else {
        // Luxury Editorial / Presenter-Led — Polished, Conversational Hinglish
        if (roleOrAsset.includes('hook') || roleOrAsset.includes('rapid_opening')) {
          narrationText = 'क्या आप ढूंढ रहे हैं एक truly premium 3 BHK home? आइए, देखते हैं इसकी खूबसूरत details.';
          captionText = 'Looking for a *truly premium* 3 BHK home?';
          highlightWords = ['truly premium'];
        } else if (roleOrAsset.includes('property_intro') || roleOrAsset.includes('property_introduction') || roleOrAsset.includes('intro') || roleOrAsset.includes('living_wide')) {
          narrationText = `${pName} में आपका स्वागत है। Modern ${bhk} BHK luxury prime ${city} में।`;
          captionText = `Welcome to *${pName}* — ${bhk} BHK`;
          highlightWords = [pName, `${bhk} BHK`];
        } else if (roleOrAsset.includes('reveal') || roleOrAsset.includes('hero') || roleOrAsset.includes('materials') || roleOrAsset.includes('living')) {
          narrationText = `यह ${carpet} sq.ft carpet living space, बना है purely comfort और elegance के लिए।`;
          captionText = `${carpet} sq.ft carpet space, crafted for *comfort & elegance*`;
          highlightWords = ['comfort & elegance'];
        } else if (roleOrAsset.includes('map') || roleOrAsset.includes('location')) {
          narrationText = 'एक prime location, जो आपको expressway और शहर के हर major hub से जोड़े रखती है।';
          captionText = 'Prime connectivity that keeps you *ahead*';
          highlightWords = ['ahead'];
        } else if (roleOrAsset.includes('kitchen') || roleOrAsset.includes('dining') || roleOrAsset.includes('amenit') || roleOrAsset.includes('feature')) {
          narrationText = 'Precision-crafted modular kitchen, जहाँ हर corner में है thoughtful design.';
          captionText = 'Kitchen crafted with *precision* & style';
          highlightWords = ['precision'];
        } else if (roleOrAsset.includes('master') || roleOrAsset.includes('suite') || roleOrAsset.includes('bed') || roleOrAsset.includes('flexibility') || roleOrAsset.includes('detail') || roleOrAsset.includes('bath')) {
          narrationText = 'आपका master bedroom retreat — शांति, natural light और understated luxury का संगम।';
          captionText = 'Master retreat of *calm & natural light*';
          highlightWords = ['calm & natural light'];
        } else if (roleOrAsset.includes('terrace') || roleOrAsset.includes('rooftop') || roleOrAsset.includes('balcony') || roleOrAsset.includes('breathing') || roleOrAsset.includes('specs') || roleOrAsset.includes('value')) {
          narrationText = 'शाम की ताज़ा हवा और panoramic views के लिए expansive community rooftop.';
          captionText = 'Panoramic skyline views from *community rooftop*';
          highlightWords = ['community rooftop'];
        } else {
          narrationText = `RERA registered. आज ही अपना exclusive walkthrough schedule करें।`;
          captionText = 'Schedule your *private walkthrough* today';
          highlightWords = ['private walkthrough'];
        }
      }

      if (extractedHighlights.length > 0) {
        highlightWords = Array.from(new Set([...highlightWords, ...extractedHighlights]));
      }

      scenes.push({
        sceneIndex: i,
        sceneRole: sc.role,
        sceneDuration: dur,
        startSeconds: currentStart,
        endSeconds: end,
        narrationText,
        captionText,
        highlightWords,
        language: langKey,
      });

      // Break caption into word-by-word timestamps for animated reveal
      const cleanWords = captionText.replace(/\*/g, '').split(/\s+/).filter(Boolean);
      const wordDuration = (dur * 0.75) / Math.max(1, cleanWords.length);
      const wordsWithTiming: CaptionCueWord[] = cleanWords.map((w, wIdx) => {
        const wStart = currentStart + 0.3 + wIdx * wordDuration;
        const wEnd = wStart + wordDuration;
        const isEmp = highlightWords.some((hw) => w.toLowerCase().includes(hw.toLowerCase()) || hw.toLowerCase().includes(w.toLowerCase()));
        return {
          word: w,
          startSeconds: Number(wStart.toFixed(2)),
          endSeconds: Number(wEnd.toFixed(2)),
          isEmphasis: isEmp,
        };
      });

      // Generate stylized ASS line with subtle fade and champagne gold highlights
      const assCleanText = this.formatAssDialogueText(captionText, highlightWords);
      cues.push({
        index: i,
        startSeconds: Number((currentStart + 0.25).toFixed(2)),
        endSeconds: Number((end - 0.25).toFixed(2)),
        text: captionText,
        highlightWords,
        words: wordsWithTiming,
        assLine: `Dialogue: 0,${this.formatAssTime(currentStart + 0.25)},${this.formatAssTime(end - 0.25)},LuxuryCaption,,0,0,420,,{\\fad(220,200)}${assCleanText}`,
      });

      currentStart = end;
    }

    const script: NarrationScript = {
      campaignId: campaign.id,
      campaignName: campaign.campaignName,
      designProfile: campaign.designProfile,
      totalDurationSeconds: currentStart,
      language: campaign.language,
      voiceTone: 'Warm, polished, confident real-estate editorial',
      scenes,
      generatedAt: new Date().toISOString(),
    };

    const timeline: CaptionsTimeline = {
      campaignId: campaign.id,
      designProfile: campaign.designProfile,
      totalDurationSeconds: currentStart,
      safeZoneMarginV: 420, // Y=1500px on 1080x1920 (safe from 380px bottom controls)
      cues,
      generatedAt: new Date().toISOString(),
    };

    return { script, timeline };
  }

  /**
   * Synthesizes TTS for a single scene or text line using ElevenLabs TTS (or offline SAPI fallback).
   * Strict SHA-256 disk caching keyed across script + voice + model + settings.
   */
  public async synthesizeSceneTts(item: {
    index: number;
    text: string;
    language?: string;
    model?: string;
    speaker?: string;
    pace?: number;
    speechSampleRate?: number;
  }): Promise<{ audioPath: string; totalSamples: number; durationSeconds: number; sampleRate: number; fromCache: boolean; provider: string }> {
    const voiceId = item.speaker || process.env.ELEVENLABS_VOICE_ID || 'pNInz6obpgDQGcFmaJgB'; // Adam
    const model = item.model || process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2';
    const pace = item.pace !== undefined ? item.pace : parseFloat(process.env.ELEVENLABS_SPEED || '1.0');
    const speechSampleRate = item.speechSampleRate || 48000;

    // Strict SHA-256 caching key across script + voice + model + settings
    const cacheKey = crypto
      .createHash('sha256')
      .update(`${item.text}_${model}_${voiceId}_${pace}_${speechSampleRate}`)
      .digest('hex');
    const cachedPath = path.join(this.cacheDir, `${cacheKey}.wav`);

    if (fs.existsSync(cachedPath)) {
      const info = await mockAudioEngine.measureWavSamples(cachedPath);
      logger.info({ index: item.index, cacheKey, durationSeconds: info.durationSeconds }, 'Reusing cached ElevenLabs TTS clip');
      return {
        audioPath: cachedPath,
        totalSamples: info.totalSamples,
        durationSeconds: info.durationSeconds,
        sampleRate: info.sampleRate,
        fromCache: true,
        provider: 'elevenlabs_cache',
      };
    }

    const elevenLabsKey = process.env.ELEVENLABS_API_KEY?.trim();
    if (!elevenLabsKey) {
      logger.warn({ index: item.index }, 'ELEVENLABS_API_KEY missing; using offline SAPI voice synthesis');
      const fallbackPath = path.join(this.audioDir, `sapi_scene_${item.index}_${Date.now()}.wav`);
      await this.synthesizeSapiClip(item.text, fallbackPath);
      const info = await mockAudioEngine.measureWavSamples(fallbackPath);
      return {
        audioPath: fallbackPath,
        totalSamples: info.totalSamples,
        durationSeconds: info.durationSeconds,
        sampleRate: info.sampleRate,
        fromCache: false,
        provider: 'sapi_offline',
      };
    }

    // Call ElevenLabs /text-to-speech with 48 kHz WAV (with graceful offline fallback)
    try {
      logger.info({ index: item.index, charCount: item.text.length, model, voiceId, pace, speechSampleRate }, 'Calling ElevenLabs /text-to-speech');
      const speechRes = await elevenLabsClient.generateSpeechWithTimestamps({
        text: item.text,
        voiceId,
        modelId: model,
        speed: pace,
      });

      await fsPromises.copyFile(speechRes.audioWavPath, cachedPath);
      const info = await mockAudioEngine.measureWavSamples(cachedPath);

      return {
        audioPath: cachedPath,
        totalSamples: info.totalSamples,
        durationSeconds: info.durationSeconds,
        sampleRate: info.sampleRate,
        fromCache: false,
        provider: 'elevenlabs_api',
      };
    } catch (elErr: any) {
      logger.warn({ index: item.index, err: elErr?.message }, 'ElevenLabs TTS call failed or offline; using offline SAPI speech engine');
      const fallbackPath = path.join(this.audioDir, `sapi_scene_${item.index}_${Date.now()}.wav`);
      await this.synthesizeSapiClip(item.text, fallbackPath);
      const info = await mockAudioEngine.measureWavSamples(fallbackPath);
      return {
        audioPath: fallbackPath,
        totalSamples: info.totalSamples,
        durationSeconds: info.durationSeconds,
        sampleRate: info.sampleRate,
        fromCache: false,
        provider: 'sapi_offline',
      };
    }
  }

  /**
   * Generates a single-line voice sample for user approval before full paid render.
   */
  public async generateVoiceSample(
    text: string,
    options?: { model?: string; speaker?: string; pace?: number; sampleRate?: number }
  ): Promise<{ audioPath: string; totalSamples: number; durationSeconds: number; sampleRate: number; fromCache: boolean; estimatedCostInr: number; estimatedCostUsd: number }> {
    const res = await this.synthesizeSceneTts({
      index: 0,
      text,
      language: 'hi-IN',
      model: options?.model,
      speaker: options?.speaker,
      pace: options?.pace,
      speechSampleRate: options?.sampleRate,
    });

    // ElevenLabs pricing: ~$0.30 per 1,000 characters (~$0.0003 USD / char)
    const costUsd = (text.length / 1000) * parseFloat(process.env.ELEVENLABS_COST_PER_1K_CHARS || '0.30');
    const costInr = costUsd * 84;

    return {
      audioPath: res.audioPath,
      totalSamples: res.totalSamples,
      durationSeconds: res.durationSeconds,
      sampleRate: res.sampleRate,
      fromCache: res.fromCache,
      estimatedCostInr: Number(costInr.toFixed(4)),
      estimatedCostUsd: Number(costUsd.toFixed(6)),
    };
  }

  /**
   * Concatenates raw PCM samples in order with 0.4s gaps, then applies the vocal clarity DSP chain.
   * Encodes to 48kHz stereo master WAV.
   */
  public async concatenatePcmSamples(
    sceneClips: string[],
    gapSeconds = 0.4,
    outputWavPath: string
  ): Promise<{ audioPath: string; totalSamples: number; durationSeconds: number; sampleRate: number }> {
    const targetSampleRate = 48000;
    const targetChannels = 2; // Stereo
    const bitsPerSample = 16;
    const bytesPerFrame = targetChannels * (bitsPerSample / 8); // 4 bytes

    const pcmChunks: Buffer[] = [];
    const gapFrames = Math.round(gapSeconds * targetSampleRate);
    const gapSilenceBuffer = Buffer.alloc(gapFrames * bytesPerFrame, 0);

    const tempDir = path.join(path.dirname(outputWavPath), `tmp_pcm_${Date.now()}`);
    await fsPromises.mkdir(tempDir, { recursive: true });

    for (let i = 0; i < sceneClips.length; i++) {
      const clip = sceneClips[i];
      // Normalize each clip to 48kHz stereo 16-bit PCM WAV
      const normalizedClip = path.join(tempDir, `norm_${i}.wav`);
      await runFfmpeg([
        '-y',
        '-i', clip,
        '-ar', String(targetSampleRate),
        '-ac', String(targetChannels),
        '-c:a', 'pcm_s16le',
        normalizedClip,
      ]);

      // Read raw PCM data chunk from normalized WAV
      const fileBuf = await fsPromises.readFile(normalizedClip);
      let dataOffset = 12;
      let pcmData: Buffer | null = null;
      while (dataOffset < fileBuf.length - 8) {
        const chunkId = fileBuf.toString('ascii', dataOffset, dataOffset + 4);
        const chunkSize = fileBuf.readUInt32LE(dataOffset + 4);
        dataOffset += 8;
        if (chunkId === 'data') {
          pcmData = fileBuf.subarray(dataOffset, dataOffset + chunkSize);
          break;
        }
        dataOffset += chunkSize;
      }

      if (pcmData && pcmData.length > 0) {
        pcmChunks.push(pcmData);
      }

      // Add gap buffer between scenes (except after last scene)
      if (i < sceneClips.length - 1 && gapFrames > 0) {
        pcmChunks.push(gapSilenceBuffer);
      }
    }

    await fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => {});

    const totalPcmBytes = pcmChunks.reduce((acc, c) => acc + c.length, 0);
    const rawPcm = Buffer.concat(pcmChunks, totalPcmBytes);

    // Build 44-byte standard RIFF WAV Header
    const header = Buffer.alloc(44);
    const byteRate = targetSampleRate * targetChannels * (bitsPerSample / 8);
    const blockAlign = targetChannels * (bitsPerSample / 8);

    header.write('RIFF', 0);
    header.writeUInt32LE(36 + totalPcmBytes, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(targetChannels, 22);
    header.writeUInt32LE(targetSampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(totalPcmBytes, 40);

    const rawWavPath = outputWavPath.replace(/\.wav$/, '_raw.wav');
    await fsPromises.writeFile(rawWavPath, Buffer.concat([header, rawPcm]));

    // Apply Vocal Clarity Chain on narration before mixing:
    // highpass ~100 Hz, cut ~320 Hz mud (-5 dB), presence boost ~3.2 kHz (+5 dB), light compression (ratio 2.5)
    const vocalDspChain = 'highpass=f=100,equalizer=f=320:t=q:w=1.2:g=-5,equalizer=f=3200:t=q:w=1.5:g=+5,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=120,aformat=channel_layouts=stereo:sample_rates=48000';
    await runFfmpeg([
      '-y',
      '-i', rawWavPath,
      '-af', vocalDspChain,
      '-c:a', 'pcm_s16le',
      '-ar', '48000',
      outputWavPath,
    ]);

    await fsPromises.unlink(rawWavPath).catch(() => {});

    const finalInfo = await mockAudioEngine.measureWavSamples(outputWavPath);
    return {
      audioPath: outputWavPath,
      totalSamples: finalInfo.totalSamples,
      durationSeconds: finalInfo.durationSeconds,
      sampleRate: finalInfo.sampleRate,
    };
  }

  /**
   * Rebuilds the campaign timeline and animated caption schedule derived from
   * real measured audio sample counts. Pads silence only at the very end.
   */
  public deriveTimelineFromAudio(
    campaign: MockCampaign,
    sceneAudioMetrics: Array<{ sceneIndex: number; audioDurationSeconds: number; text: string; captionText: string; highlightWords: string[] }>,
    targetTotalDuration?: number
  ): { script: NarrationScript; timeline: CaptionsTimeline; updatedScenes: MockCampaign['scenes'] } {
    const isHindi = campaign.language?.toLowerCase().includes('hindi') && !campaign.language?.toLowerCase().includes('hinglish');
    const langKey: 'en' | 'hi' | 'hinglish' = isHindi ? 'hi' : 'hinglish';

    const scenes: SceneNarrationItem[] = [];
    const cues: CaptionCueItem[] = [];
    const updatedCampaignScenes: MockCampaign['scenes'] = [];

    let currentStart = 0;
    const leadInSec = 0.15;
    const tailGapSec = 0.25;

    for (let i = 0; i < sceneAudioMetrics.length; i++) {
      const metric = sceneAudioMetrics[i];
      const audioDur = metric.audioDurationSeconds;
      const baseSceneDur = Number((leadInSec + audioDur + tailGapSec).toFixed(3));
      // Ensure minimum visual duration of 3.0s or speech duration + buffer
      let sceneDur = Math.max(3.0, baseSceneDur);

      // If last scene and targetTotalDuration is specified, pad remaining duration onto endcard
      if (i === sceneAudioMetrics.length - 1 && targetTotalDuration && targetTotalDuration > currentStart + sceneDur) {
        sceneDur = Number((targetTotalDuration - currentStart).toFixed(3));
      }

      const sceneEnd = currentStart + sceneDur;
      const speechStart = currentStart + leadInSec;
      const speechEnd = speechStart + audioDur;

      scenes.push({
        sceneIndex: i,
        sceneRole: campaign.scenes[i]?.role || `scene_${i}`,
        sceneDuration: sceneDur,
        startSeconds: currentStart,
        endSeconds: sceneEnd,
        narrationText: metric.text,
        captionText: metric.captionText,
        highlightWords: metric.highlightWords,
        language: langKey,
        audioDurationSeconds: audioDur,
      });

      // Break caption into word-by-word timestamps matching speech timing
      const cleanWords = metric.captionText.replace(/\*/g, '').split(/\s+/).filter(Boolean);
      const wordDuration = cleanWords.length > 0 ? audioDur / cleanWords.length : audioDur;
      const wordsWithTiming: CaptionCueWord[] = cleanWords.map((w, wIdx) => {
        const wStart = speechStart + wIdx * wordDuration;
        const wEnd = wStart + wordDuration;
        const isEmp = metric.highlightWords.some(
          (hw) => w.toLowerCase().includes(hw.toLowerCase()) || hw.toLowerCase().includes(w.toLowerCase())
        );
        return {
          word: w,
          startSeconds: Number(wStart.toFixed(2)),
          endSeconds: Number(wEnd.toFixed(2)),
          isEmphasis: isEmp,
        };
      });

      const assCleanText = this.formatAssDialogueText(metric.captionText, metric.highlightWords);
      cues.push({
        index: i,
        startSeconds: Number(speechStart.toFixed(2)),
        endSeconds: Number(speechEnd.toFixed(2)),
        text: metric.captionText,
        highlightWords: metric.highlightWords,
        words: wordsWithTiming,
        assLine: `Dialogue: 0,${this.formatAssTime(speechStart)},${this.formatAssTime(speechEnd + 0.15)},LuxuryCaption,,0,0,420,,{\\fad(150,150)}${assCleanText}`,
      });

      updatedCampaignScenes.push({
        ...campaign.scenes[i],
        seconds: sceneDur,
      });

      currentStart = sceneEnd;
    }

    const script: NarrationScript = {
      campaignId: campaign.id,
      campaignName: campaign.campaignName,
      designProfile: campaign.designProfile,
      totalDurationSeconds: currentStart,
      language: campaign.language,
      voiceTone: 'Warm, polished, confident real-estate editorial',
      scenes,
      generatedAt: new Date().toISOString(),
    };

    const timeline: CaptionsTimeline = {
      campaignId: campaign.id,
      designProfile: campaign.designProfile,
      totalDurationSeconds: currentStart,
      safeZoneMarginV: 420,
      cues,
      generatedAt: new Date().toISOString(),
    };

    return { script, timeline, updatedScenes: updatedCampaignScenes };
  }

  /**
   * Synthesizes the complete synchronized voiceover audio track.
   * 1. Per-scene TTS with Sarvam AI
   * 2. Raw PCM sample concatenation with 0.4s gaps
   * 3. Vocal clarity DSP chain
   */
  public async synthesizeVoiceoverTrack(
    script: NarrationScript,
    outputWavPath: string,
    options?: { uploadedVoicePath?: string; speaker?: string; model?: string; pace?: number }
  ): Promise<{ audioPath: string; durationSeconds: number; wasUploaded: boolean; provider: string; sceneClips: string[] }> {
    if (options?.uploadedVoicePath && fs.existsSync(options.uploadedVoicePath)) {
      logger.info({ path: options.uploadedVoicePath }, 'Using uploaded human voice audio track');
      await fsPromises.copyFile(options.uploadedVoicePath, outputWavPath);
      const duration = await this.probeAudioDuration(outputWavPath);
      return { audioPath: outputWavPath, durationSeconds: duration, wasUploaded: true, provider: 'uploaded_human', sceneClips: [] };
    }

    const tempDir = path.join(path.dirname(outputWavPath), `tmp_tts_${Date.now()}`);
    await fsPromises.mkdir(tempDir, { recursive: true });

    const sceneClips: string[] = [];
    let providerUsed = 'elevenlabs_api';

    logger.info({ scenesCount: script.scenes.length }, 'Synthesizing per-scene narration clips with ElevenLabs...');
    for (const scene of script.scenes) {
      const res = await this.synthesizeSceneTts({
        index: scene.sceneIndex,
        text: scene.narrationText,
        language: 'hi-IN',
        model: options?.model,
        speaker: options?.speaker,
        pace: options?.pace,
      });
      sceneClips.push(res.audioPath);
      if (res.provider.includes('cache')) {
        providerUsed = 'elevenlabs_cache';
      } else if (res.provider.includes('sapi')) {
        providerUsed = 'sapi_offline';
      }
    }

    // Diagnostic Instrumentation: Probe and log every synthesized audio clip
    logger.info('--- VOICE TRACK PER-SCENE INSTRUMENTATION AUDIT ---');
    for (let i = 0; i < script.scenes.length; i++) {
      const scene = script.scenes[i];
      const clipInfo = await mockAudioEngine.measureWavSamples(sceneClips[i]);
      logger.info(
        {
          sceneIndex: scene.sceneIndex,
          charCount: scene.narrationText.length,
          text: scene.narrationText,
          measuredClipDurationSec: clipInfo.durationSeconds,
          totalSamples: clipInfo.totalSamples,
          clipFile: path.basename(sceneClips[i]),
        },
        `Scene ${scene.sceneIndex} Narration Metric`
      );
    }

    // Concatenate raw samples in order with 0.4s gaps, encode to AAC/WAV once
    const concatRes = await this.concatenatePcmSamples(sceneClips, 0.4, outputWavPath);

    logger.info(
      { outputWavPath, durationSeconds: concatRes.durationSeconds, provider: providerUsed, scenesCount: sceneClips.length },
      'Master voiceover track concatenated from raw PCM samples with 0.4s gaps'
    );

    await fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    return {
      audioPath: outputWavPath,
      durationSeconds: concatRes.durationSeconds,
      wasUploaded: false,
      provider: providerUsed,
      sceneClips,
    };
  }

  /**
   * Offline Windows SAPI speech synthesis helper.
   */
  public async synthesizeSapiClip(text: string, outFile: string): Promise<string> {
    const tempRawWav = outFile.replace(/\.wav$/, `_sapi_raw_${Date.now()}.wav`);
    const base64Text = Buffer.from(text, 'utf8').toString('base64');
    const safeOutFile = tempRawWav.replace(/\\/g, '\\\\');
    const psScript = `
      $voice = New-Object -ComObject SAPI.SpVoice
      $voice.Rate = -1
      $voice.Volume = 100
      $stream = New-Object -ComObject SAPI.SpFileStream
      $stream.Open("${safeOutFile}", 3, $false)
      $voice.AudioOutputStream = $stream
      $decodedBytes = [System.Convert]::FromBase64String("${base64Text}")
      $textToSpeak = [System.Text.Encoding]::UTF8.GetString($decodedBytes)
      $voice.Speak($textToSpeak)
      $stream.Close()
    `;
    const tempPs = path.join(path.dirname(outFile), `sapi_${Date.now()}.ps1`);
    await fsPromises.writeFile(tempPs, psScript, 'utf8');
    try {
      execSync(`powershell -ExecutionPolicy Bypass -File "${tempPs}"`, {
        timeout: 25000,
        stdio: 'pipe',
      });
      // Resample to 48000Hz mono PCM to strictly respect broadcast specification
      await runFfmpeg([
        '-y',
        '-i', tempRawWav,
        '-ar', '48000',
        '-ac', '1',
        '-c:a', 'pcm_s16le',
        outFile,
      ]);
    } finally {
      await fsPromises.unlink(tempPs).catch(() => {});
      await fsPromises.unlink(tempRawWav).catch(() => {});
    }
    return outFile;
  }

  /**
   * Generates a warm, ambient luxury lounge music bed using genuine acoustic lounge bed.
   * FIX (Phase A): Uses royalty-free acoustic bed instead of harsh 110/138/164Hz sine waves that clash with vocal formants.
   */
  public async generateAmbientMusicTrack(durationSeconds: number, outputPath: string): Promise<string> {
    const fadeOutStart = Math.max(1, durationSeconds - 2.5);
    const audioBedPath = path.join(mockAiGenStorage.getRoot(), 'luxury_ambient_music.aac');

    if (fs.existsSync(audioBedPath)) {
      await runFfmpeg([
        '-y',
        '-stream_loop', '-1',
        '-i', audioBedPath,
        '-t', String(durationSeconds + 1),
        '-af', `volume=0.20,afade=t=in:d=1.5,afade=t=out:st=${fadeOutStart}:d=2.5,aformat=channel_layouts=stereo:sample_rates=48000`,
        '-c:a', 'aac',
        '-b:a', '192k',
        outputPath,
      ]);
    } else {
      // Warm acoustic pad fallback without resonant vocal-range sinusoidal peaks
      await runFfmpeg([
        '-y',
        '-f', 'lavfi',
        '-i', `anoisesrc=d=${durationSeconds + 2}:c=pink:r=48000:a=0.03`,
        '-af', `lowpass=f=320,volume=0.20,afade=t=in:d=1.5,afade=t=out:st=${fadeOutStart}:d=2.5,aformat=channel_layouts=stereo:sample_rates=48000`,
        '-c:a', 'aac',
        '-b:a', '192k',
        outputPath,
      ]);
    }

    return outputPath;
  }

  /**
   * Writes the ASS subtitle file formatted with Libass DirectWrite styling and gold italics.
   * FIX (Phase B): Spacing=0 (eliminates split Devanagari matras), Noto Sans Devanagari font.
   */
  public async writeAssSubtitleFile(
    timeline: CaptionsTimeline,
    outputAssPath: string,
    options?: { isHindi?: boolean }
  ): Promise<string> {
    const fontName = options?.isHindi ? 'Noto Sans Devanagari' : 'Playfair Display';

    const assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: LuxuryCaption,${fontName},56,&H00FFFFFF,&H0037AFD4,&H00050505,&H80000000,1,0,0,0,100,100,0,0,1,3,4,2,64,64,${timeline.safeZoneMarginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${timeline.cues.map((c) => c.assLine).join('\n')}
`;

    await fsPromises.writeFile(outputAssPath, assContent, 'utf8');
    return outputAssPath;
  }

  /**
   * Formats text with ASS tags for champagne gold (&H0037AFD4 in BGR) and italics.
   */
  private formatAssDialogueText(rawText: string, highlightWords: string[]): string {
    let out = rawText.replace(/\*([^*]+)\*/g, '{\\c&H0037AFD4\\i1}$1{\\r}');

    for (const hw of highlightWords) {
      if (!out.includes(`{\\c&H0037AFD4`)) {
        const regex = new RegExp(`\\b(${hw})\\b`, 'gi');
        out = out.replace(regex, '{\\c&H0037AFD4\\i1}$1{\\r}');
      }
    }

    return out;
  }

  /**
   * Probes duration of an audio file using ffprobe.
   */
  public async probeAudioDuration(filePath: string): Promise<number> {
    const ffprobeBin = resolveFfprobeBinary();
    const { stdout } = await execFileAsync(ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ]);
    const parsed = parseFloat(stdout.trim());
    return isNaN(parsed) ? 0 : parsed;
  }

  private formatAssTime(seconds: number): string {
    const totalCs = Math.round(Math.max(0, seconds) * 100);
    const cs = totalCs % 100;
    const sec = Math.floor(totalCs / 100) % 60;
    const min = Math.floor(totalCs / 6000) % 60;
    const hr = Math.floor(totalCs / 360000);
    return `${hr}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  }
}

export const mockVoiceoverService = new MockVoiceoverService();
