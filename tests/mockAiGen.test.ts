import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import {
  MockPropertyProjectSchema,
  MockPropertyProject,
} from '../src/modules/mockAiGen/mockPropertySchema.js';
import { mockAiGenStorage } from '../src/modules/mockAiGen/mockAiGenStorage.js';
import { mockAiGenService } from '../src/modules/mockAiGen/mockAiGenService.js';
import { mockRunwayClient } from '../src/modules/mockAiGen/mockRunwayClient.js';
import { mockModelArkClient } from '../src/modules/mockAiGen/mockModelArkClient.js';
import { falClient, FAL_MODEL_REGISTRY } from '../src/modules/mockAiGen/falClient.js';
import { elevenLabsClient } from '../src/modules/mockAiGen/elevenLabsClient.js';
import { mockAdComposer } from '../src/modules/mockAiGen/mockAdComposer.js';
import { mockVoiceoverService } from '../src/modules/mockAiGen/mockVoiceoverService.js';
import { mockAudioEngine } from '../src/modules/mockAiGen/mockAudioEngine.js';
import { mockReelTimelineBuilder, DEFAULT_INSTAGRAM_REEL_TEMPLATE } from '../src/modules/mockAiGen/mockReelTimelineBuilder.js';

describe('Mock AI Gen Module — Isolated Sandbox Proof-of-Concept', () => {
  let projectFixture: MockPropertyProject;

  beforeAll(async () => {
    await mockAiGenStorage.init();
    projectFixture = await mockAiGenService.init();
  });

  describe('1. Test-Property JSON Loader & Zod Validation', () => {
    it('should successfully parse and strictly validate mock_property_project.json', () => {
      expect(projectFixture).toBeDefined();
      expect(projectFixture.schemaVersion).toBe('1.0.0');
      expect(projectFixture.datasetType).toBe('SYNTHETIC_DEMO_DO_NOT_PUBLISH');
    });

    it('should reflect accurate residential facts and shared rooftop status', () => {
      const config = projectFixture.project.configuration;
      expect(config.bhk).toBe(3);
      expect(config.bedrooms).toBe(3);
      expect(config.bathrooms).toBe(2);
      expect(config.rooftopAccess).toBe('shared_common_area'); // NOT private!
    });

    it('should confirm unverified commercial facts are strictly null or empty', () => {
      const comm = projectFixture.project.commercialFacts;
      expect(comm.priceInr).toBeNull();
      expect(comm.reraNumber).toBeNull();
      expect(comm.contactPhone).toBeNull();
    });

    it('should list all 11 required areas and media asset slots', () => {
      expect(projectFixture.areas.length).toBe(11);
      const livingArea = projectFixture.areas.find((a) => a.id === 'living');
      expect(livingArea).toBeDefined();
      expect(livingArea?.name).toBe('Living & Dining');

      const terraceArea = projectFixture.areas.find((a) => a.id === 'terrace');
      expect(terraceArea?.name).toBe('Shared Rooftop Terrace');

      expect(projectFixture.media.assets.length).toBe(13);
    });
  });

  describe('2. Mapping UI & EXIF GPS Stripping Storage', () => {
    it('should strip EXIF GPS metadata while preserving high quality image bytes', async () => {
      // Create a test image with Sharp
      const sampleBuffer = await sharp({
        create: {
          width: 800,
          height: 600,
          channels: 3,
          background: { r: 30, g: 41, b: 59 },
        },
      })
        .jpeg()
        .toBuffer();

      const stored = await mockAiGenStorage.saveUploadedFile({
        buffer: sampleBuffer,
        originalname: 'test_living_room.jpg',
        mimetype: 'image/jpeg',
      });

      expect(stored.assetId).toContain('mock_asset_');
      expect(stored.hasExifGpsRemoved).toBe(true);
      expect(stored.sizeBytes).toBeGreaterThan(0);
      expect(fs.existsSync(stored.absolutePath)).toBe(true);
    });

    it('should map an uploaded asset to a specific media slot', async () => {
      const sampleBuffer = await sharp({
        create: {
          width: 1080,
          height: 1920,
          channels: 3,
          background: { r: 208, g: 177, b: 125 },
        },
      })
        .jpeg()
        .toBuffer();

      const uploaded = await mockAiGenService.uploadAsset(
        sampleBuffer,
        'master_bed_photo.jpg',
        'image/jpeg'
      );

      const mapping = await mockAiGenService.mapAssetToSlot('master_wide', uploaded.assetId);

      expect(mapping.slotId).toBe('master_wide');
      expect(mapping.areaId).toBe('master');
      expect(mapping.assetId).toBe(uploaded.assetId);

      const state = await mockAiGenService.getState();
      expect(state.slotMappings['master_wide']).toBeDefined();
    });

    it('should support auto-mapping all uploaded media to slots', async () => {
      const mappings = await mockAiGenService.autoMapSlots();
      expect(Object.keys(mappings).length).toBe(13);
      expect(mappings['living_wide']).toBeDefined();
    });
  });

  describe('3. Property JSON Validation & Update', () => {
    it('should allow valid updates to property configuration', async () => {
      const current = await mockAiGenService.getProject();
      const updated = await mockAiGenService.updateProjectJson({
        ...current,
        project: {
          ...current.project,
          name: 'Updated Luxury Flat Demo',
        },
      });
      expect(updated.project.name).toBe('Updated Luxury Flat Demo');
    });

    it('should reject invalid property updates violating Zod schema', async () => {
      const current = await mockAiGenService.getProject();
      await expect(
        mockAiGenService.updateProjectJson({
          ...current,
          datasetType: 'INVALID_TYPE_SHOULD_FAIL', // Must be SYNTHETIC_DEMO_DO_NOT_PUBLISH
        })
      ).rejects.toThrow();
    });
  });

  describe('3. Creative Direction & Runway Budget Gate', () => {
    it('should load two distinct campaigns with different profiles and languages', async () => {
      const campaigns = await mockAiGenService.getCampaigns();
      expect(campaigns.length).toBe(2);

      const camp1 = campaigns.find((c) => c.id === 'fb-2026-12-04');
      const camp2 = campaigns.find((c) => c.id === 'fb-2026-12-15');

      expect(camp1?.designProfile).toBe('LUXURY_EDITORIAL');
      expect(camp1?.language).toMatch(/Hinglish/);
      expect(camp1?.durationSeconds).toBeGreaterThan(20);

      expect(camp2?.designProfile).toBe('MODERN_ARCHITECTURAL');
      expect(camp2?.language).toBe('Hindi');
      expect(camp2?.durationSeconds).toBeGreaterThan(20);
    });

    it('STRICT BUDGET GATE: should block Runway API call when human cost approval is false', async () => {
      const result = await mockRunwayClient.createImageToVideoTask({
        promptImageUrl: 'dummy.jpg',
        promptText: 'Cinematic push',
        model: 'seedance2_5',
        ratio: '720:1280',
        durationSeconds: 5,
        hasHumanCostApproval: false, // HARD GATE
      });

      expect(result.status).toBe('BLOCKED');
      expect(result.error).toContain('Human budget approval required');
      expect(result.estimatedCostCredits).toBe(5);
      expect(result.estimatedCostUsd).toBe(0.25);
    });
  });

  describe('4. Safe Zones & Vector Typography Composer', () => {
    it('should render a valid 1080x1920 overlay plate respecting safe zones', async () => {
      const overlayPng = await mockAdComposer.renderSceneOverlaySvg({
        sceneText: 'Space jo har din special banaye',
        sublabel: 'Skyline Demo Residence',
        profile: 'LUXURY_EDITORIAL',
        accentColor: '#D0B17D',
        hasLogo: false,
      });

      expect(overlayPng).toBeDefined();
      const meta = await sharp(overlayPng).metadata();
      expect(meta.width).toBe(1080);
      expect(meta.height).toBe(1920);
      expect(meta.format).toBe('png');
    });
  });

  describe('5. BytePlus ModelArk Integration & Architectural Guard', () => {
    it('STRICT BUDGET GATE: should block ModelArk task when human cost approval is false', async () => {
      const result = await mockModelArkClient.createImageToVideoTask({
        promptImageUrl: 'dummy.jpg',
        promptText: 'Cinematic slow push-in',
        model: 'dreamina-seedance-2-5-flash-261115',
        ratio: '9:16',
        durationSeconds: 5,
        hasHumanCostApproval: false, // HARD GATE
      });

      expect(result.status).toBe('BLOCKED');
      expect(result.error).toContain('Human budget approval required');
      expect(result.estimatedCostUsd).toBe(0.05);
    });

    it('should construct conservative architectural prompts with strict non-morphing constraints', () => {
      const prompt = mockAiGenService.buildModelArkPrompt(
        {
          assetId: 'living_wide',
          seconds: 5.0,
          role: 'living (cove_ceiling)',
          text: 'Spacious living room',
          language: 'Hinglish',
          motion: 'gentle_dolly_in',
        },
        'Lotus Valley'
      );

      expect(prompt).toContain('Preserve the original room layout');
      expect(prompt).toContain('No distorted geometry, no invented objects');
      expect(prompt).toContain('Produce a premium real-estate cinematography effect');
    });

    it('should list activated Seedance models with verified candidate definitions', async () => {
      const models = await mockAiGenService.getModelArkModels();
      expect(models.length).toBeGreaterThanOrEqual(4);
      expect(models).toContain('dreamina-seedance-2-5-flash-261115');
      expect(models).toContain('dreamina-seedance-2-5-260628');
    });
  });

  describe('6. FAL AI Consolidated Image-to-Video Engine & Budget Guard', () => {
    it('should verify registered FAL AI models with pricing and aspect ratios', () => {
      expect(FAL_MODEL_REGISTRY.kling_standard).toBeDefined();
      expect(FAL_MODEL_REGISTRY.seedance_2).toBeDefined();
      expect(FAL_MODEL_REGISTRY.minimax_video01).toBeDefined();

      expect(FAL_MODEL_REGISTRY.kling_standard.costPerClipUsd).toBe(0.05);
      expect(FAL_MODEL_REGISTRY.seedance_2.costPerClipUsd).toBe(0.06);
      expect(FAL_MODEL_REGISTRY.minimax_video01.costPerClipUsd).toBe(0.08);

      expect(FAL_MODEL_REGISTRY.kling_standard.supportedAspectRatios).toContain('9:16');
    });

    it('should construct camera-motion-only prompts and strict architectural negative prompts', () => {
      const { prompt, negativePrompt } = falClient.buildCinematicPrompt(
        'slow_push_in',
        'toward the marble kitchen island'
      );

      expect(prompt).toContain('Slow cinematic push-in toward the focal architectural lines');
      expect(prompt).toContain('toward the marble kitchen island');
      expect(negativePrompt).toContain('Do not add, remove, or alter architecture');
      expect(negativePrompt).toContain('No morphing, no distortion');
    });

    it('STRICT BUDGET GATE: should block FAL AI task when human cost approval is false', async () => {
      const result = await mockAiGenService.triggerFalPilot({
        campaignId: 'fb-2026-12-04',
        sceneIndex: 0,
        modelId: 'kling_standard',
        hasHumanCostApproval: false, // HARD GATE
      });

      expect(result.task.status).toBe('BLOCKED');
      expect(result.task.error).toContain('CRITICAL BUDGET GATE');
      expect(result.task.estimatedCostUsd).toBe(0.05);
    });

    it('should list all available FAL models via service method', async () => {
      const models = await mockAiGenService.getFalModels();
      expect(models.length).toBeGreaterThanOrEqual(3);
      expect(models.some((m) => m.id === 'kling_standard')).toBe(true);
      expect(models.some((m) => m.id === 'seedance_2')).toBe(true);
    });
  });

  describe('7. ElevenLabs Consolidated Audio Engine & Alignment Handling', () => {
    it('should convert character-level alignments into clean Devanagari Hindi word timestamps', () => {
      // "यहाँ सनराइज़ व्यू" test string (consonant 'ज' followed by nukta '़')
      const testChars = ['य', 'ह', 'ा', 'ँ', ' ', 'स', 'न', 'र', 'ा', 'इ', 'ज', '़', ' ', 'व', '्', 'य', 'ू'];
      const startTimes = [
        0.0, 0.05, 0.1, 0.15, 0.2, // यहाँ
        0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, // सनराइज़
        0.65, 0.7, 0.75, 0.8, // व्यू
      ];
      const endTimes = [
        0.05, 0.1, 0.15, 0.2, 0.25,
        0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65,
        0.7, 0.75, 0.8, 0.85,
      ];

      const words = elevenLabsClient.convertCharactersToWords({
        characters: testChars,
        character_start_times_seconds: startTimes,
        character_end_times_seconds: endTimes,
      });

      expect(words.length).toBe(3);
      expect(words[0].word).toBe('यहाँ');
      expect(words[0].startSec).toBe(0.0);
      expect(words[0].endSec).toBe(0.2);

      expect(words[1].word).toBe('सनराइज़');
      expect(words[1].startSec).toBe(0.25);
      expect(words[1].endSec).toBe(0.6);

      expect(words[2].word).toBe('व्यू');
      expect(words[2].startSec).toBe(0.65);
      expect(words[2].endSec).toBe(0.85);
    });

    it('should calculate accurate character-based cost estimate for ElevenLabs voiceover', async () => {
      const sampleText = 'Welcome to Lotus Valley luxury residence.';
      const sample = await mockVoiceoverService.generateVoiceSample(sampleText);
      expect(sample.estimatedCostUsd).toBeGreaterThan(0);
      expect(sample.estimatedCostInr).toBeGreaterThan(0);
      expect(sample.sampleRate).toBe(48000);
    });
  });

  describe('8. AI Narration & Audio Mastering Engine (ElevenLabs Voiceover & Broadcast Audio Mastering QA)', () => {
    const testAudioDir = path.resolve(process.cwd(), 'storage/mock_ai_gen/test_audio');

    beforeAll(async () => {
      await fs.promises.mkdir(testAudioDir, { recursive: true });
    });

    it('should accurately measure PCM sample counts and duration from 48kHz WAV header', async () => {
      const sampleRate = 48000;
      const channels = 2;
      const bitsPerSample = 16;
      const testDurationSec = 1.5;
      const numFrames = Math.round(sampleRate * testDurationSec); // 72,000 frames
      const dataBytes = numFrames * channels * (bitsPerSample / 8); // 288,000 bytes

      const header = Buffer.alloc(44);
      header.write('RIFF', 0);
      header.writeUInt32LE(36 + dataBytes, 4);
      header.write('WAVE', 8);
      header.write('fmt ', 12);
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20); // PCM
      header.writeUInt16LE(channels, 22);
      header.writeUInt32LE(sampleRate, 24);
      header.writeUInt32LE(sampleRate * channels * 2, 28);
      header.writeUInt16LE(channels * 2, 32);
      header.writeUInt16LE(bitsPerSample, 34);
      header.write('data', 36);
      header.writeUInt32LE(dataBytes, 40);

      // Fill with non-zero dummy sine/tri data
      const pcmBody = Buffer.alloc(dataBytes);
      for (let i = 0; i < numFrames * channels; i++) {
        pcmBody.writeInt16LE(Math.round(Math.sin(i / 10) * 10000), i * 2);
      }

      const testWavPath = path.join(testAudioDir, 'test_pcm_measure.wav');
      await fs.promises.writeFile(testWavPath, Buffer.concat([header, pcmBody]));

      const measured = await mockAudioEngine.measureWavSamples(testWavPath);
      expect(measured.sampleRate).toBe(48000);
      expect(measured.channels).toBe(2);
      expect(measured.bitsPerSample).toBe(16);
      expect(measured.totalSamples).toBe(72000);
      expect(measured.durationSeconds).toBeCloseTo(1.5, 3);
    });

    it('should concatenate raw PCM samples with exact 0.4s gaps', async () => {
      // Create two 1.0s clips
      const clip1Path = path.join(testAudioDir, 'clip_1.wav');
      const clip2Path = path.join(testAudioDir, 'clip_2.wav');
      const sampleRate = 48000;
      const channels = 2;
      const numFrames = 48000; // 1.0s
      const dataBytes = numFrames * 4;

      const makeClip = async (p: string) => {
        const h = Buffer.alloc(44);
        h.write('RIFF', 0);
        h.writeUInt32LE(36 + dataBytes, 4);
        h.write('WAVE', 8);
        h.write('fmt ', 12);
        h.writeUInt32LE(16, 16);
        h.writeUInt16LE(1, 20);
        h.writeUInt16LE(channels, 22);
        h.writeUInt32LE(sampleRate, 24);
        h.writeUInt32LE(sampleRate * 4, 28);
        h.writeUInt16LE(4, 32);
        h.writeUInt16LE(16, 34);
        h.write('data', 36);
        h.writeUInt32LE(dataBytes, 40);

        const d = Buffer.alloc(dataBytes);
        for (let i = 0; i < numFrames * channels; i++) {
          d.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), i * 2);
        }
        await fs.promises.writeFile(p, Buffer.concat([h, d]));
      };

      await makeClip(clip1Path);
      await makeClip(clip2Path);

      const outConcatPath = path.join(testAudioDir, 'test_concat_out.wav');
      const concatResult = await mockVoiceoverService.concatenatePcmSamples([clip1Path, clip2Path], 0.4, outConcatPath);

      // Expected duration = 1.0s + 0.4s gap + 1.0s = 2.4s (+/- 0.05s after DSP chain)
      expect(concatResult.durationSeconds).toBeGreaterThanOrEqual(2.35);
      expect(concatResult.durationSeconds).toBeLessThanOrEqual(2.45);
      expect(concatResult.sampleRate).toBe(48000);
    });

    it('should derive timeline and cue timings strictly from real audio sample counts', () => {
      const mockCampaign = projectFixture.campaigns[1]; // Modern Architectural (Hindi)
      const mockMetrics = [
        { sceneIndex: 0, audioDurationSeconds: 3.12, text: 'कमल वैली में आपका स्वागत है', captionText: 'वेलकम टू कमल वैली', highlightWords: ['कमल वैली'] },
        { sceneIndex: 1, audioDurationSeconds: 2.85, text: 'मजबूत संरचना', captionText: 'मजबूत संरचना', highlightWords: ['मजबूत'] },
      ];

      const { script, timeline, updatedScenes } = mockVoiceoverService.deriveTimelineFromAudio(
        mockCampaign,
        mockMetrics,
        15.0 // target ad duration
      );

      expect(script.scenes.length).toBe(2);
      expect(timeline.cues.length).toBe(2);
      // Scene 0 duration = max(3.0, 0.15 + 3.12 + 0.25) = 3.52s
      expect(updatedScenes[0].seconds).toBeCloseTo(3.52, 2);
      // Last scene padded to meet targetTotalDuration (15.0s)
      expect(updatedScenes[1].seconds).toBeCloseTo(15.0 - updatedScenes[0].seconds, 2);
      // Cue start should match speech start
      expect(timeline.cues[0].startSeconds).toBe(0.15);
    });

    it('should detect zero-runs exceeding 5ms inside active narration', async () => {
      const sampleRate = 48000;
      const channels = 1;
      const totalFrames = 48000; // 1 second
      const dataBytes = totalFrames * 2;

      const h = Buffer.alloc(44);
      h.write('RIFF', 0);
      h.writeUInt32LE(36 + dataBytes, 4);
      h.write('WAVE', 8);
      h.write('fmt ', 12);
      h.writeUInt32LE(16, 16);
      h.writeUInt16LE(1, 20);
      h.writeUInt16LE(channels, 22);
      h.writeUInt32LE(sampleRate, 24);
      h.writeUInt32LE(sampleRate * 2, 28);
      h.writeUInt16LE(2, 32);
      h.writeUInt16LE(16, 34);
      h.write('data', 36);
      h.writeUInt32LE(dataBytes, 40);

      // Introduce a 15ms zero-run (720 consecutive zeros) at 0.5s
      const d = Buffer.alloc(dataBytes);
      for (let i = 0; i < totalFrames; i++) {
        if (i >= 24000 && i < 24720) {
          d.writeInt16LE(0, i * 2);
        } else {
          d.writeInt16LE(10000, i * 2);
        }
      }

      const dropoutPath = path.join(testAudioDir, 'test_dropout.wav');
      await fs.promises.writeFile(dropoutPath, Buffer.concat([h, d]));

      const check = await mockAudioEngine.detectZeroRuns({
        audioPath: dropoutPath,
        speechWindows: [{ startSeconds: 0.1, endSeconds: 0.9 }],
        maxAllowedZeroMs: 5,
      });

      expect(check.hasExcessiveZeroRuns).toBe(true);
      expect(check.maxZeroRunMs).toBeGreaterThanOrEqual(14.0);
      expect(check.excessiveRunCount).toBeGreaterThan(0);
    });
  });

  describe('9. Deterministic Instagram Reel Timeline Builder', () => {
    it('should generate fact-verified Hindi script strictly between 45-50 words with 5-8 word hook', () => {
      const script = mockReelTimelineBuilder.generateFactVerifiedScript(projectFixture);
      expect(script.length).toBe(8);

      const totalWords = script.reduce((acc, s) => acc + s.wordCount, 0);
      const hookWords = script[0].wordCount;

      expect(totalWords).toBeGreaterThanOrEqual(45);
      expect(totalWords).toBeLessThanOrEqual(50);
      expect(hookWords).toBeGreaterThanOrEqual(5);
      expect(hookWords).toBeLessThanOrEqual(8);

      // Verify factual accuracy
      const fullText = script.map((s) => s.line).join(' ');
      expect(fullText).toContain('3 बीएचके');
      expect(fullText).toContain('1170');
      expect(fullText).toContain('कम्युनिटी रूफटॉप');
      expect(fullText).not.toContain('प्राइवेट रूफटॉप');
    });

    it('should generate chunked animated ASS captions respecting timing and lower safe zone', () => {
      const sampleLine = 'आधुनिक वास्तुकला और बेहतरीन बनावट का घर';
      const chunks = mockReelTimelineBuilder.generateCaptionChunks(sampleLine, 0.5, 2.5, 'आधुनिक वास्तुकला');

      expect(chunks.length).toBeGreaterThan(0);
      // First chunk appears 0.1s before voice
      expect(chunks[0].startSeconds).toBeCloseTo(0.4, 2);
      for (const chunk of chunks) {
        expect(chunk.words.length).toBeGreaterThanOrEqual(3);
        expect(chunk.words.length).toBeLessThanOrEqual(5);
        // Min on-screen 1.2s
        expect(chunk.endSeconds - chunk.startSeconds).toBeGreaterThanOrEqual(1.2);
        // ASS style check: safe zone margin 420, fade-up, and champagne gold
        expect(chunk.assLine).toContain('420,,{\\fad(150,150)}');
        if (chunk.text.includes('आधुनिक वास्तुकला')) {
          expect(chunk.assLine).toContain('\\c&H0037AFD4');
        }
      }
    });

    it('should enforce shot allocation diversity: exterior hook, different open/close, max 2 uses', () => {
      const mockInventory = [
        {
          gemini: {
            assetId: 'asset_exterior_facade',
            originalName: 'ext.mp4',
            predictedCategory: 'exterior',
            classification: 'ACTUAL' as const,
            confidence: 0.95,
            presenterDetected: false,
            architecturalDetails: ['facade'],
            cameraMotion: 'push_in' as const,
            lightingQuality: 'bright_natural' as const,
            reviewFlag: 'APPROVED' as const,
            highlightSegments: [{ start: 0, end: 5, duration: 5, score: 0.9, description: 'facade' }],
            summary: 'exterior',
            tokensUsed: { input: 100, output: 50, total: 150 },
            estimatedCostUsd: 0.001,
          },
          proxyPath: 'storage/mock_ai_gen/uploads/ext.mp4',
          filename: 'ext.mp4',
        },
        {
          gemini: {
            assetId: 'asset_living_room',
            originalName: 'living.mp4',
            predictedCategory: 'living',
            classification: 'ACTUAL' as const,
            confidence: 0.92,
            presenterDetected: false,
            architecturalDetails: ['cove'],
            cameraMotion: 'pan_horizontal' as const,
            lightingQuality: 'warm_interior' as const,
            reviewFlag: 'APPROVED' as const,
            highlightSegments: [{ start: 0, end: 5, duration: 5, score: 0.9, description: 'living' }],
            summary: 'living',
            tokensUsed: { input: 100, output: 50, total: 150 },
            estimatedCostUsd: 0.001,
          },
          proxyPath: 'storage/mock_ai_gen/uploads/living.mp4',
          filename: 'living.mp4',
        },
        {
          gemini: {
            assetId: 'asset_kitchen_modular',
            originalName: 'kitchen.mp4',
            predictedCategory: 'kitchen',
            classification: 'ACTUAL' as const,
            confidence: 0.90,
            presenterDetected: false,
            architecturalDetails: ['modular'],
            cameraMotion: 'push_in' as const,
            lightingQuality: 'bright_natural' as const,
            reviewFlag: 'APPROVED' as const,
            highlightSegments: [{ start: 0, end: 5, duration: 5, score: 0.9, description: 'kitchen' }],
            summary: 'kitchen',
            tokensUsed: { input: 100, output: 50, total: 150 },
            estimatedCostUsd: 0.001,
          },
          proxyPath: 'storage/mock_ai_gen/uploads/kitchen.mp4',
          filename: 'kitchen.mp4',
        },
        {
          gemini: {
            assetId: 'asset_master_bedroom',
            originalName: 'bed.mp4',
            predictedCategory: 'bedroom',
            classification: 'ACTUAL' as const,
            confidence: 0.88,
            presenterDetected: false,
            architecturalDetails: ['suite'],
            cameraMotion: 'static' as const,
            lightingQuality: 'warm_interior' as const,
            reviewFlag: 'APPROVED' as const,
            highlightSegments: [{ start: 0, end: 5, duration: 5, score: 0.9, description: 'bedroom' }],
            summary: 'bedroom',
            tokensUsed: { input: 100, output: 50, total: 150 },
            estimatedCostUsd: 0.001,
          },
          proxyPath: 'storage/mock_ai_gen/uploads/bed.mp4',
          filename: 'bed.mp4',
        },
        {
          gemini: {
            assetId: 'asset_rooftop_terrace',
            originalName: 'terrace.mp4',
            predictedCategory: 'terrace',
            classification: 'ACTUAL' as const,
            confidence: 0.85,
            presenterDetected: false,
            architecturalDetails: ['skyline'],
            cameraMotion: 'pan_horizontal' as const,
            lightingQuality: 'bright_natural' as const,
            reviewFlag: 'APPROVED' as const,
            highlightSegments: [{ start: 0, end: 5, duration: 5, score: 0.9, description: 'terrace' }],
            summary: 'terrace',
            tokensUsed: { input: 100, output: 50, total: 150 },
            estimatedCostUsd: 0.001,
          },
          proxyPath: 'storage/mock_ai_gen/uploads/terrace.mp4',
          filename: 'terrace.mp4',
        },
        {
          gemini: {
            assetId: 'asset_location_gate',
            originalName: 'gate.mp4',
            predictedCategory: 'gate_signage',
            classification: 'ACTUAL' as const,
            confidence: 0.91,
            presenterDetected: false,
            architecturalDetails: ['gate'],
            cameraMotion: 'push_in' as const,
            lightingQuality: 'bright_natural' as const,
            reviewFlag: 'APPROVED' as const,
            highlightSegments: [{ start: 0, end: 5, duration: 5, score: 0.9, description: 'gate' }],
            summary: 'gate',
            tokensUsed: { input: 100, output: 50, total: 150 },
            estimatedCostUsd: 0.001,
          },
          proxyPath: 'storage/mock_ai_gen/uploads/gate.mp4',
          filename: 'gate.mp4',
        },
        {
          gemini: {
            assetId: 'asset_cta_card',
            originalName: 'cta.png',
            predictedCategory: 'branded_ending_cta',
            classification: 'ACTUAL' as const,
            confidence: 0.99,
            presenterDetected: false,
            architecturalDetails: ['endcard'],
            cameraMotion: 'static' as const,
            lightingQuality: 'warm_interior' as const,
            reviewFlag: 'APPROVED' as const,
            highlightSegments: [{ start: 0, end: 5, duration: 5, score: 1.0, description: 'cta' }],
            summary: 'cta',
            tokensUsed: { input: 50, output: 20, total: 70 },
            estimatedCostUsd: 0.0005,
          },
          proxyPath: 'storage/mock_ai_gen/uploads/cta.png',
          filename: 'cta.png',
        },
      ];

      const allocated = mockReelTimelineBuilder.allocateShots(mockInventory);
      expect(allocated.length).toBe(8);

      // Rule 5: Hook shot is exterior
      expect(allocated[0].category).toBe('exterior');
      expect(allocated[0].assetId).toBe('asset_exterior_facade');

      // Rule 5: Opening and closing shots come from different clips
      expect(allocated[0].assetId).not.toBe(allocated[allocated.length - 1].assetId);

      // Rule 5: Max 2 uses per asset
      const counts: Record<string, number> = {};
      for (const shot of allocated) {
        counts[shot.assetId] = (counts[shot.assetId] || 0) + 1;
        expect(counts[shot.assetId]).toBeLessThanOrEqual(2);
      }
    });

    it('should strictly reject missing media and throw scene-level error (zero blank scenes)', () => {
      // Empty inventory has zero acceptable footage
      expect(() => {
        mockReelTimelineBuilder.allocateShots([]);
      }).toThrowError(/SceneMediaMissingError/);
    });

    it('should build a deterministic timeline with audio-driven clamping and output JSON', async () => {
      // Create lightweight dummy test assets for end-to-end timeline assembly test
      const testDir = path.resolve(process.cwd(), 'storage/mock_ai_gen/test_timeline');
      await fs.promises.mkdir(testDir, { recursive: true });

      const categories = [
        'exterior', 'living', 'living', 'kitchen', 'bedroom', 'terrace', 'gate_signage', 'branded_ending_cta'
      ];
      const dummyInventory = await Promise.all(
        categories.map(async (cat, i) => {
          const dummyFile = path.join(testDir, `dummy_${i}_${cat}.jpg`);
          await sharp({
            create: { width: 360, height: 640, channels: 3, background: { r: 20 + i * 15, g: 35, b: 55 } },
          }).jpeg().toFile(dummyFile);

          return {
            gemini: {
              assetId: `asset_${cat}_${i}`,
              originalName: `dummy_${cat}.jpg`,
              predictedCategory: cat,
              classification: 'ACTUAL' as const,
              confidence: 0.9,
              presenterDetected: false,
              architecturalDetails: [cat],
              cameraMotion: 'static' as const,
              lightingQuality: 'bright_natural' as const,
              reviewFlag: 'APPROVED' as const,
              highlightSegments: [{ start: 0, end: 5, duration: 5, score: 0.9, description: cat }],
              summary: cat,
              tokensUsed: { input: 100, output: 50, total: 150 },
              estimatedCostUsd: 0.001,
            },
            proxyPath: dummyFile,
            filename: `dummy_${cat}.jpg`,
          };
        })
      );

      const timeline = await mockReelTimelineBuilder.buildTimeline({
        campaign: projectFixture.campaigns[1], // Modern Architectural
        project: projectFixture,
        inventory: dummyInventory,
      });

      expect(timeline).toBeDefined();
      expect(timeline.scenes.length).toBe(8);
      expect(timeline.validation.passed).toBe(true);
      expect(timeline.totalWordCount).toBeGreaterThanOrEqual(45);
      expect(timeline.totalWordCount).toBeLessThanOrEqual(50);

      // Verify audio-first clamping: each shot between 2.0s and 4.0s
      for (const scene of timeline.scenes) {
        expect(scene.durationSeconds).toBeGreaterThanOrEqual(2.0);
        expect(scene.durationSeconds).toBeLessThanOrEqual(4.0);
        expect(scene.captionChunks.length).toBeGreaterThan(0);
      }

      // Verify Timeline JSON manifest exists on disk
      const jsonPath = path.resolve(process.cwd(), `storage/mock_ai_gen/timelines/reel_timeline_${projectFixture.campaigns[1].id}.json`);
      expect(fs.existsSync(jsonPath)).toBe(true);

      const savedJson = JSON.parse(await fs.promises.readFile(jsonPath, 'utf8'));
      expect(savedJson.scenes.length).toBe(8);
      expect(savedJson.validation.passed).toBe(true);

      // Verify contact sheet exists on disk
      expect(timeline.contactSheetPath).toBeDefined();
      expect(fs.existsSync(timeline.contactSheetPath!)).toBe(true);
    });
  });
});

