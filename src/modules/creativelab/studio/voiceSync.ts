/**
 * Matches a narration recording to its scenes. The speaker pauses between lines, so we find the pauses
 * in the audio (ffmpeg, no AI, no cost) and pick the ones that best fit the line lengths.
 * Each scene then shows exactly while its own line is spoken.
 */
import { runFfmpeg, spawnFfmpeg } from '../../../utils/ffmpeg.js';

export interface Span {
  from: number;
  to: number;
}

export function parseSilences(stderr: string): Span[] {
  const starts = [...stderr.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Math.max(0, Number(m[1])));
  const ends = [...stderr.matchAll(/silence_end:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  return starts.map((from, i) => ({ from, to: ends[i] ?? Number.MAX_SAFE_INTEGER }));
}

export async function detectPauses(file: string): Promise<Span[]> {
  let stderr = '';
  await new Promise<void>((resolve, reject) => {
    const proc = spawnFfmpeg(['-nostats', '-hide_banner', '-i', file, '-af', 'silencedetect=noise=-35dB:d=0.08', '-f', 'null', '-']);
    proc.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg could not read the voice (code ${code})`))));
  });
  return parseSilences(stderr);
}

/** How many seconds of "wrong position" one second of pause makes up for: long pauses are likelier line ends */
const PAUSE_WEIGHT = 3;

/**
 * When each line is spoken inside the recording, or null when the pauses do not fit the lines
 * (the caller then estimates from the line lengths, as before).
 */
export function matchLines(pauses: Span[], lineChars: number[], duration: number): Span[] | null {
  const n = lineChars.length;
  if (!n || duration <= 0) return null;
  // silence at the very start or end is not a break between lines
  const lead = pauses.find((p) => p.from < 0.05);
  const trail = pauses.find((p) => p.to >= duration - 0.05 && p.from > 0.05);
  const begin = lead ? Math.min(lead.to, duration) : 0;
  const end = trail ? trail.from : duration;
  const inner = pauses.filter((p) => p.from > begin + 0.05 && p.to < end - 0.05);
  if (inner.length < n - 1) return null;
  if (n === 1) return [{ from: begin, to: end }];

  const total = lineChars.reduce((a, b) => a + b, 0) || 1;
  let sum = 0;
  const expected = lineChars.slice(0, -1).map((c) => begin + ((sum += c) / total) * (end - begin));
  const cost = (k: number, j: number) => Math.abs((inner[j].from + inner[j].to) / 2 - expected[k]) - PAUSE_WEIGHT * Math.min(0.8, inner[j].to - inner[j].from);

  // choose n-1 pauses, in order, with the lowest total cost
  let best = inner.map((_, j) => cost(0, j));
  const back: number[][] = [];
  for (let k = 1; k < n - 1; k++) {
    const next = inner.map(() => Infinity);
    const from = inner.map(() => -1);
    let low = Infinity;
    let at = -1;
    for (let j = 1; j < inner.length; j++) {
      if (best[j - 1] < low) {
        low = best[j - 1];
        at = j - 1;
      }
      next[j] = low + cost(k, j);
      from[j] = at;
    }
    best = next;
    back.push(from);
  }
  let j = best.indexOf(Math.min(...best));
  const chosen = [j];
  for (let k = back.length - 1; k >= 0; k--) chosen.unshift((j = back[k][j]));

  const spans = lineChars.map((_, i) => ({ from: i ? inner[chosen[i - 1]].to : begin, to: i < n - 1 ? inner[chosen[i]].from : end }));
  // a line far shorter or longer than its text suggests means the wrong pauses were picked
  const fits = spans.every((s, i) => {
    const share = (lineChars[i] / total) * (end - begin);
    const got = s.to - s.from;
    return got > 0.25 && got > share * 0.35 && got < share * 2.8 + 0.8;
  });
  return fits ? spans : null;
}

/** Silence kept between a scene's start and its line (the same delay the sound mix adds to the voice) */
export const VOICE_LEAD = 0.35;

/**
 * Scene lengths from the measured lines. A scene lasts as long as its line plus the pause after it, and never
 * less than its minimum. `speech` is when each line is heard in the finished reel.
 */
export function timeScenes(spans: Span[], minimums: number[], xfade: number, tail = 1.2) {
  let start = 0;
  const speech: Span[] = [];
  const timed = spans.map((s, i) => {
    const spoken = s.to - s.from;
    const last = i + 1 === spans.length;
    const after = last ? tail + VOICE_LEAD : Math.max(0.2, spans[i + 1].from - s.to);
    const visible = Math.max(minimums[i], spoken + after);
    const t = { start, visible, len: visible + (last ? 0 : xfade) };
    speech.push({ from: start + VOICE_LEAD, to: start + VOICE_LEAD + spoken });
    start += visible;
    return t;
  });
  return { timed, total: start, speech };
}

/** A copy of the voice in which each line begins when its scene begins */
export async function retimeVoice(file: string, spans: Span[], sceneStarts: number[], out: string): Promise<void> {
  const n = spans.length;
  const parts = spans.map((s, i) => {
    const from = Math.max(0, s.from - 0.03);
    const to = i + 1 < n ? Math.min(spans[i + 1].from, s.to + 0.08) : s.to + 0.3;
    return `[in${i}]atrim=start=${from.toFixed(3)}:end=${to.toFixed(3)},asetpts=PTS-STARTPTS,adelay=${Math.round(sceneStarts[i] * 1000)}:all=1[p${i}]`;
  });
  const graph = [
    `[0:a]asplit=${n}${spans.map((_, i) => `[in${i}]`).join('')}`,
    ...parts,
    `${spans.map((_, i) => `[p${i}]`).join('')}amix=inputs=${n}:dropout_transition=0:normalize=0[a]`,
  ].join(';');
  await runFfmpeg(['-y', '-i', file, '-filter_complex', graph, '-map', '[a]', '-ar', '48000', out]);
}
