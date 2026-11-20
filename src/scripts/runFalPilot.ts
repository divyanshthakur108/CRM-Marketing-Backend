import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { falClient, FAL_MODEL_REGISTRY } from '../modules/mockAiGen/falClient.js';
import { resolveFfprobeBinary, resolveFfmpegBinary } from '../utils/ffmpeg.js';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run') || !args.includes('--execute');
  const selectedModel = args.find((a) => a.startsWith('--model='))?.split('=')[1] || 'kling_standard';

  const cfg = FAL_MODEL_REGISTRY[selectedModel] || FAL_MODEL_REGISTRY.kling_standard;

  console.log('================================================================');
  console.log(' REALCRM — FAL AI IMAGE-TO-VIDEO PILOT GENERATION GATE');
  console.log('================================================================\n');

  console.log(`Candidate Model: ${cfg.name} (${cfg.endpoint})`);
  console.log(`Estimated Cost: $${cfg.costPerClipUsd.toFixed(2)} USD`);
  console.log(`Default Duration: ${cfg.defaultDurationSec}s | Supported Ratios: ${cfg.supportedAspectRatios.join(', ')}`);

  const uploadsDir = path.resolve(process.cwd(), 'storage', 'mock_ai_gen', 'uploads');
  // Use real property reference photo
  const candidateImages = [
    'mock_asset_1795086181021_cba7da12.jpg', // 1080x1920 bedroom
    'mock_asset_1795069869919_a2045e2e.jpeg', // living
  ];

  let chosenImage = candidateImages.find((img) => fs.existsSync(path.join(uploadsDir, img)));
  if (!chosenImage) {
    const allImgs = fs.readdirSync(uploadsDir).filter((f) => /\.(jpg|jpeg|png)$/i.test(f));
    chosenImage = allImgs[0];
  }

  if (!chosenImage) {
    console.error('No suitable reference image found in uploads directory!');
    process.exit(1);
  }

  const imagePath = path.join(uploadsDir, chosenImage);
  console.log(`Reference Image: ${chosenImage} (${imagePath})`);

  const { prompt, negativePrompt } = falClient.buildCinematicPrompt('slow_push_in');
  console.log('\n--- Cinematic Prompts (Camera-Motion Only) ---');
  console.log(`Prompt: "${prompt}"`);
  console.log(`Negative Prompt: "${negativePrompt}"`);

  if (dryRun) {
    console.log('\n================================================================');
    console.log(' [BUDGET GATE] Human Approval Required Before Paid API Call');
    console.log('================================================================');
    console.log(`To run the actual pilot generation, execute with:`);
    console.log(`npx tsx src/scripts/runFalPilot.ts --execute --model=${selectedModel}`);
    console.log(`Estimated Charge: ~$${cfg.costPerClipUsd.toFixed(2)} USD against FAL balance.`);
    return;
  }

  console.log('\n[INFO] Human approval granted. Proceeding with FAL API generation...');
  const { requestId } = await falClient.submitImageToVideoJob({
    sourceAssetId: path.basename(chosenImage, path.extname(chosenImage)),
    sourceImagePath: imagePath,
    modelId: selectedModel,
    cameraMotion: 'slow_push_in',
    durationSeconds: cfg.defaultDurationSec,
  });

  console.log(`Job submitted! Request ID: ${requestId}`);
  console.log('Polling status and awaiting video completion...');

  const result = await falClient.pollAndDownloadResult(requestId);
  console.log('\n[SUCCESS] Generated clip downloaded locally:');
  console.log(`Local Path: ${result.localVideoPath}`);
  console.log(`Duration: ${result.durationSeconds}s | Cost: $${result.costUsd.toFixed(2)} USD`);

  // Verify with ffprobe
  const ffprobeBin = resolveFfprobeBinary();
  const { stdout: probeRaw } = await execFileAsync(ffprobeBin, [
    '-v', 'error',
    '-show_entries', 'stream=width,height,codec_name,r_frame_rate,duration:format=duration,size',
    '-of', 'json',
    result.localVideoPath,
  ]);
  const probe = JSON.parse(probeRaw);
  const stream = probe.streams?.[0] || {};
  console.log('\n--- ffprobe Verification Metrics ---');
  console.log(`Resolution: ${stream.width}x${stream.height}`);
  console.log(`Codec: ${stream.codec_name} | Frame Rate: ${stream.r_frame_rate}`);
  console.log(`Measured Duration: ${probe.format?.duration || stream.duration}s | File Size: ${probe.format?.size} bytes`);

  // Extract start, mid, end frames for visual review
  const ffmpegBin = resolveFfmpegBinary();
  const framesDir = path.join(path.dirname(result.localVideoPath), 'review_frames');
  if (!fs.existsSync(framesDir)) fs.mkdirSync(framesDir, { recursive: true });

  const dur = parseFloat(probe.format?.duration || '5.0');
  const tStart = 0.5;
  const tMid = dur / 2;
  const tEnd = Math.max(0.5, dur - 0.5);

  const fStart = path.join(framesDir, `${result.clipId}_start.jpg`);
  const fMid = path.join(framesDir, `${result.clipId}_mid.jpg`);
  const fEnd = path.join(framesDir, `${result.clipId}_end.jpg`);

  await execFileAsync(ffmpegBin, ['-y', '-ss', String(tStart), '-i', result.localVideoPath, '-vframes', '1', fStart]);
  await execFileAsync(ffmpegBin, ['-y', '-ss', String(tMid), '-i', result.localVideoPath, '-vframes', '1', fMid]);
  await execFileAsync(ffmpegBin, ['-y', '-ss', String(tEnd), '-i', result.localVideoPath, '-vframes', '1', fEnd]);

  console.log('\nExtracted review frames for human inspection:');
  console.log(`- Start (0.5s): ${fStart}`);
  console.log(`- Mid (${tMid.toFixed(1)}s): ${fMid}`);
  console.log(`- End (${tEnd.toFixed(1)}s): ${fEnd}`);
}

main().catch((err) => {
  console.error('Fatal error in FAL pilot:', err);
  process.exit(1);
});
