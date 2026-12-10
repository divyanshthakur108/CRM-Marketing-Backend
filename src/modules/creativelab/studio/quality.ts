/**
 * Looks at a finished reel before the user does: black screen, frozen picture, sound and length.
 * Uses the same ffmpeg measurements as the Video Lab, with messages in plain words.
 * It never blocks a reel; the page shows what it found.
 */
import { measureVideo, parseBlackdetect, parseEbur128, parseFreezedetect } from '../../videolab/qualityCheck.js';

export interface ReelCheck {
  name: 'Picture' | 'Movement' | 'Sound' | 'Length' | 'Check';
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface ReelQuality {
  passed: boolean;
  checks: ReelCheck[];
}

/** Removes "frozen picture" reports that start inside screens which are meant to hold still (lists, map, price) */
export function ignoreStillScreens(log: string, still: Array<{ from: number; to: number }>): string {
  let skipping = false;
  return log
    .split('\n')
    .filter((line) => {
      const start = /freeze_start:\s*([\d.]+)/.exec(line);
      if (start) {
        const t = Number(start[1]);
        skipping = still.some((s) => t >= s.from && t < s.to);
        return !skipping;
      }
      if (/freeze_(end|duration)/.test(line)) {
        const drop = skipping;
        if (/freeze_end/.test(line)) skipping = false;
        return !drop;
      }
      return true;
    })
    .join('\n');
}

export async function checkReel(
  file: string,
  o: { expectedSeconds: number; expectsSound: boolean; closingSeconds: number; stillScreens?: Array<{ from: number; to: number }> }
): Promise<ReelQuality> {
  try {
    const { stderr, durationSeconds, hasAudio } = await measureVideo(file);
    const black = parseBlackdetect(stderr, durationSeconds);
    const frozen = parseFreezedetect(ignoreStillScreens(stderr, o.stillScreens || []), durationSeconds, o.closingSeconds);

    let sound: ReelCheck;
    const heard = hasAudio ? parseEbur128(stderr, o.expectsSound) : null;
    const silent = !heard || (heard.status === 'fail' && /silent/i.test(heard.detail));
    if (!o.expectsSound) sound = { name: 'Sound', status: 'pass', detail: 'No voice or music was chosen.' };
    else if (silent) sound = { name: 'Sound', status: 'fail', detail: 'The video has no sound, although a voice or music was chosen.' };
    else if (heard.status === 'pass') sound = { name: 'Sound', status: 'pass', detail: 'Sound level is good.' };
    // too loud or too quiet is worth a listen, but the video is still usable
    else sound = { name: 'Sound', status: 'warn', detail: `Listen to the sound level. ${heard.detail}` };

    const off = Math.abs(durationSeconds - o.expectedSeconds);
    const checks: ReelCheck[] = [
      { name: 'Picture', status: black.status, detail: black.status === 'pass' ? 'No black screen.' : `Part of the video is black. ${black.detail}` },
      { name: 'Movement', status: frozen.status, detail: frozen.status === 'pass' ? 'The picture keeps moving.' : `The picture stands still for a while. ${frozen.detail}` },
      sound,
      off > 1.5
        ? { name: 'Length', status: 'warn', detail: `The video is ${durationSeconds.toFixed(1)} s but ${o.expectedSeconds.toFixed(1)} s was planned.` }
        : { name: 'Length', status: 'pass', detail: `${durationSeconds.toFixed(1)} seconds, as planned.` },
    ];
    return { passed: checks.every((c) => c.status !== 'fail'), checks };
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    return { passed: false, checks: [{ name: 'Check', status: 'fail', detail: `The video could not be checked: ${message}` }] };
  }
}
