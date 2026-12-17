import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

/** Facebook Page Reel rules (Meta developer docs, "Reels publishing"): MP4, 9:16, >=540x960, 24-60 fps, 3-90 s, H.264/H.265, AAC audio */
export interface ProbeJson {
  streams?: Array<Record<string, unknown>>;
  format?: Record<string, unknown>;
}

export interface ReelFormatResult {
  ok: boolean;
  problems: string[];
  warnings: string[];
  summary: string;
}

function fps(rate: unknown): number {
  const [a, b] = String(rate || '0/1').split('/').map(Number);
  return b ? a / b : 0;
}

/** Pure check of ffprobe output (kept separate so it can be tested without any video file) */
export function evaluateReelProbe(probe: ProbeJson): ReelFormatResult {
  const problems: string[] = [];
  const warnings: string[] = [];
  const v = (probe.streams || []).find((s) => s.codec_type === 'video');
  const a = (probe.streams || []).find((s) => s.codec_type === 'audio');
  const duration = Number(probe.format?.duration ?? v?.duration ?? 0);
  const formatName = String(probe.format?.format_name || '');

  if (!v) {
    return { ok: false, problems: ['No video stream found'], warnings, summary: 'no video' };
  }
  const w = Number(v.width);
  const h = Number(v.height);
  const rate = fps(v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate);
  const codec = String(v.codec_name);

  if (!formatName.includes('mp4')) problems.push(`Container is "${formatName}", expected MP4`);
  if (!['h264', 'hevc', 'vp9', 'av1'].includes(codec)) problems.push(`Video codec ${codec} is not supported (use H.264)`);
  if (w < 540 || h < 960) problems.push(`Resolution ${w}x${h} is below the 540x960 minimum`);
  const ratio = w / h;
  if (ratio > 16 / 9 + 0.01 || ratio < 9 / 16 - 0.01) problems.push(`Aspect ratio ${w}:${h} is outside 9:16 to 16:9`);
  else if (Math.abs(ratio - 9 / 16) > 0.02) warnings.push(`Aspect ratio ${w}:${h} is not 9:16, so Facebook may crop or letterbox it`);
  if (rate < 23.9 || rate > 60.1) problems.push(`Frame rate ${rate.toFixed(1)} fps is outside 24-60`);
  if (duration < 3 || duration > 90) problems.push(`Length ${duration.toFixed(1)} s is outside 3-90 s`);
  if (v.field_order && !['progressive', 'unknown'].includes(String(v.field_order))) problems.push('Video must be progressive scan');
  if (!a) warnings.push('No audio track (allowed, but most Reels have sound)');
  else {
    if (String(a.codec_name) !== 'aac') warnings.push(`Audio codec ${a.codec_name} (AAC-LC recommended)`);
    if (Number(a.sample_rate) && Number(a.sample_rate) !== 48000) warnings.push(`Audio sample rate ${a.sample_rate} Hz (48 kHz recommended)`);
    if (Number(a.channels) && Number(a.channels) !== 2) warnings.push(`Audio has ${a.channels} channel(s) (stereo recommended)`);
  }
  const size = Number(probe.format?.size || 0);
  return {
    ok: problems.length === 0,
    problems,
    warnings,
    summary: `${codec} ${w}x${h} @ ${rate.toFixed(0)} fps, ${duration.toFixed(1)} s, ${(size / 1048576).toFixed(1)} MB, audio ${a ? `${a.codec_name} ${a.sample_rate} Hz` : 'none'}`,
  };
}

function findFfprobe(): string {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  const ffmpeg = process.env.FFMPEG_PATH;
  if (ffmpeg) {
    const candidate = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'ffprobe';
}

/** Runs ffprobe on a local file and checks it against the Reel rules. Reads the file only; changes nothing. */
export function checkReelFile(file: string): Promise<ReelFormatResult> {
  return new Promise((resolve, reject) => {
    execFile(findFfprobe(), ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error('Could not run ffprobe. Install FFmpeg or set FFPROBE_PATH.'));
      try {
        resolve(evaluateReelProbe(JSON.parse(stdout) as ProbeJson));
      } catch {
        reject(new Error('Could not read the video details.'));
      }
    });
  });
}
