import { describe, it, expect } from 'vitest';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { runFfmpeg, probeMedia } from '../src/utils/ffmpeg.js';
import { detectPauses, matchLines, parseSilences, retimeVoice, timeScenes, VOICE_LEAD } from '../src/modules/creativelab/studio/voiceSync.js';
import { buildAss } from '../src/modules/creativelab/studio/reel.js';

describe('matching the narration to the scenes', () => {
  it('reads ffmpeg silence reports', () => {
    const log = 'silence_start: -0.001\nsilence_end: 0.4 | silence_duration: 0.4\nsilence_start: 2.5\nsilence_end: 3.1 | x\n';
    expect(parseSilences(log)).toEqual([{ from: 0, to: 0.4 }, { from: 2.5, to: 3.1 }]);
  });

  it('prefers a real break over a tiny pause inside a sentence', () => {
    const pauses = [{ from: 1.0, to: 1.1 }, { from: 2.9, to: 3.4 }, { from: 4.6, to: 4.7 }, { from: 6.1, to: 6.6 }];
    expect(matchLines(pauses, [30, 30, 30], 9.5)).toEqual([{ from: 0, to: 2.9 }, { from: 3.4, to: 6.1 }, { from: 6.6, to: 9.5 }]);
  });

  it('gives up when there are too few pauses', () => {
    expect(matchLines([{ from: 2, to: 2.4 }], [10, 10, 10], 8)).toBeNull();
  });

  it('keeps each scene at least its minimum and says when each line is heard', () => {
    const { timed, total, speech } = timeScenes([{ from: 0, to: 1 }, { from: 1.4, to: 5.4 }], [2, 2], 0.6);
    expect(timed[0].visible).toBe(2); // 1.4 s of speech and pause, stretched to the minimum
    expect(timed[1].start).toBe(2);
    expect(speech[1].from).toBeCloseTo(2 + VOICE_LEAD);
    expect(speech[1].to - speech[1].from).toBeCloseTo(4);
    expect(total).toBeCloseTo(timed[1].start + timed[1].visible);
  });

  it('finds the lines in a real recording and moves each to its scene', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sync-'));
    try {
      // three "sentences" of tone with half-second gaps
      const voice = path.join(dir, 'voice.wav');
      await runFfmpeg(['-y', '-f', 'lavfi', '-i', "aevalsrc='0.4*sin(2*PI*300*t)*(lt(t,1.5)+between(t,2,3.5)+between(t,4,5.5))':d=5.5", voice]);
      const spans = matchLines(await detectPauses(voice), [20, 20, 20], 5.5)!;
      expect(spans).toHaveLength(3);
      expect(spans[1].from).toBeCloseTo(2, 1);
      expect(spans[2].from).toBeCloseTo(4, 1);

      const out = path.join(dir, 'retimed.wav');
      await retimeVoice(voice, spans, [0, 3, 6], out);
      expect((await probeMedia(out)).durationSeconds).toBeGreaterThan(7.4);
      const moved = matchLines(await detectPauses(out), [20, 20, 20], (await probeMedia(out)).durationSeconds)!;
      expect(moved[1].from).toBeCloseTo(3, 1);
      expect(moved[2].from).toBeCloseTo(6, 1);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('shows caption words while the line is being spoken', () => {
    const ass = buildAss({
      title: 'T',
      template: 'dark-gold',
      scenes: [{ caption: 'one two' }],
      timed: [{ start: 0, visible: 10, len: 10 }],
      captions: true,
      hasVoice: true,
      lead: 0.35,
      speech: [{ from: 4, to: 6 }],
    });
    const starts = ass.split('\n').filter((l) => l.startsWith('Dialogue: 1,') && l.includes(',Cap,')).map((l) => l.split(',')[1]);
    expect(starts).toEqual(['0:00:04.00', '0:00:05.00']);
  });
});
