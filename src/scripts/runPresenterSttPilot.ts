import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import dotenv from 'dotenv';
import { mockPresenterTranscriptService, PresenterClipTranscript } from '../modules/mockAiGen/mockPresenterTranscriptService.js';

const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

interface PilotClipTarget {
  assetId: string;
  filename: string;
  expectedRole: string;
}

const PILOT_CLIPS: PilotClipTarget[] = [
  {
    assetId: 'mock_asset_1795067926436_7d6a1126',
    filename: 'mock_asset_1795067926436_7d6a1126.mp4',
    expectedRole: 'Outdoor Presenter Intro / Elevation',
  },
  {
    assetId: 'mock_asset_1795067926632_6b607e26',
    filename: 'mock_asset_1795067926632_6b607e26.mp4',
    expectedRole: 'Outdoor Presenter Second Angle / Building Context',
  },
  {
    assetId: 'mock_asset_1795067926844_9a46cd23',
    filename: 'mock_asset_1795067926844_9a46cd23.mp4',
    expectedRole: 'Interior Layout & Room Walkthrough (Long clip)',
  },
  {
    assetId: 'mock_asset_1795067924548_85fd41a8',
    filename: 'mock_asset_1795067924548_85fd41a8.mp4',
    expectedRole: 'Balcony / Terrace Inspection',
  },
  {
    assetId: 'mock_asset_1795067926271_ee05e564',
    filename: 'mock_asset_1795067926271_ee05e564.mp4',
    expectedRole: 'Site Visit / Closing Room Audio',
  },
];

async function main() {
  console.log('================================================================');
  console.log(' REALCRM — PRESENTER_LED_REEL: P1 TRANSCRIPTION PILOT BENCHMARK');
  console.log('================================================================\n');

  const baseUploadDir = path.resolve(process.cwd(), 'storage', 'mock_ai_gen', 'uploads');
  const results: Array<{
    assetId: string;
    filename: string;
    role: string;
    durationSec: number;
    audioClass: string;
    elevenlabs?: PresenterClipTranscript;
    wordCount: number;
    needsReviewCount: number;
    sampleWords: string[];
    transcriptSnippet: string;
    verdict: string;
  }> = [];

  for (const clip of PILOT_CLIPS) {
    const videoPath = path.join(baseUploadDir, clip.filename);
    if (!fs.existsSync(videoPath)) {
      console.warn(`[WARN] Video file not found: ${videoPath}`);
      continue;
    }

    console.log(`\n--- Ingesting [${clip.assetId}] (${clip.expectedRole}) ---`);

    // 1. Audio Extraction
    const extraction = await mockPresenterTranscriptService.extractWavAudio(videoPath);
    console.log(`Extracted WAV: ${path.basename(extraction.wavPath)} (${extraction.durationSec.toFixed(2)}s)`);

    // 2. Audio Classification
    const classification = await mockPresenterTranscriptService.classifyAudio(extraction.wavPath);
    console.log(`Audio Energy Profile: ${classification.classification} (Mean: ${classification.meanVolumeDb.toFixed(1)} dB, Max: ${classification.maxVolumeDb.toFixed(1)} dB)`);

    // 3. STT Transcription with ElevenLabs Scribe
    let elevenLabsRes: PresenterClipTranscript | undefined;

    try {
      console.log(`Transcribing with ElevenLabs Scribe STT...`);
      elevenLabsRes = await mockPresenterTranscriptService.transcribeWithElevenLabs({
        assetId: clip.assetId,
        wavPath: extraction.wavPath,
      });
      console.log(`ElevenLabs Result: ${elevenLabsRes.words.length} individual words, detected language: [${elevenLabsRes.language}]`);
      if (elevenLabsRes.transcriptText) {
        console.log(`Transcript: "${elevenLabsRes.transcriptText}"`);
      }
    } catch (err: any) {
      console.error(`ElevenLabs STT failed: ${err.message}`);
    }

    const active = elevenLabsRes;

    let verdict = 'NEEDS_HUMAN_REVIEW';
    if (active && active.transcriptText.length > 0) {
      if (active.overallQuality === 'HIGH') {
        verdict = 'APPROVED_CLEAN_SPEECH';
      } else if (active.overallQuality === 'MEDIUM') {
        verdict = 'APPROVED_USABLE_SPEECH';
      } else {
        verdict = 'LOW_CONFIDENCE_FLAGGED';
      }
    } else if (classification.classification === 'silence' || classification.classification === 'ambient') {
      verdict = 'AMBIENT_B_ROLL (No Spoken Speech)';
    }

    results.push({
      assetId: clip.assetId,
      filename: clip.filename,
      role: clip.expectedRole,
      durationSec: extraction.durationSec,
      audioClass: classification.classification,
      elevenlabs: elevenLabsRes,
      wordCount: active ? active.words.length : 0,
      needsReviewCount: active ? active.needsReviewCount : 0,
      sampleWords: active ? active.words.slice(0, 6).map((w) => `${w.word}[${w.startSec}-${w.endSec}s]`) : [],
      transcriptSnippet: active ? (active.transcriptText.slice(0, 70) + (active.transcriptText.length > 70 ? '...' : '')) : '(No speech detected)',
      verdict,
    });
  }

  // Summary Table
  console.log('\n================================================================');
  console.log(' P1 PILOT BENCHMARK SUMMARY TABLE');
  console.log('================================================================');
  console.table(
    results.map((r) => ({
      'Clip ID': r.assetId.replace('mock_asset_', ''),
      Role: r.role,
      Duration: `${r.durationSec.toFixed(1)}s`,
      'Audio Class': r.audioClass,
      Lang: r.elevenlabs?.language || 'N/A',
      'Word Count': r.wordCount,
      'Review Flags': r.needsReviewCount,
      'Transcript Snippet': r.transcriptSnippet,
      Verdict: r.verdict,
    }))
  );

  const outJsonPath = path.resolve(process.cwd(), 'storage', 'mock_ai_gen', 'preprocessed', 'p1_stt_benchmark.json');
  await fsPromises.writeFile(outJsonPath, JSON.stringify(results, null, 2), 'utf-8');
  console.log(`\nDetailed pilot benchmark results saved to: ${outJsonPath}`);
}

main().catch((err) => {
  console.error('Fatal error in P1 pilot:', err);
  process.exit(1);
});
