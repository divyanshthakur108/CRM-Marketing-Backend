import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { runFfmpeg } from '../src/utils/ffmpeg.js';
import { checkReel, ignoreStillScreens } from '../src/modules/creativelab/studio/quality.js';

let dir: string;
const make = async (name: string, video: string, audio?: string) => {
  const out = path.join(dir, name);
  await runFfmpeg([
    '-y', '-f', 'lavfi', '-i', video,
    ...(audio ? ['-f', 'lavfi', '-i', audio] : []),
    '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(audio ? ['-c:a', 'aac'] : []), out,
  ]);
  return out;
};
const byName = (q: Awaited<ReturnType<typeof checkReel>>, name: string) => q.checks.find((c) => c.name === name)!;

describe('Studio reel quality check', () => {
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reel-q-'));
  });
  afterAll(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('passes a moving picture with sound at the planned length', async () => {
    const file = await make('good.mp4', 'testsrc=size=270x480:rate=24', 'sine=frequency=440,volume=1.6');
    const q = await checkReel(file, { expectedSeconds: 4, expectsSound: true, closingSeconds: 1 });
    expect(q.passed).toBe(true);
    expect(byName(q, 'Picture').status).toBe('pass');
    expect(byName(q, 'Length').status).toBe('pass');
  }, 60000);

  it('does not call a list screen frozen, but still reports other still pictures', () => {
    const log = ['x freeze_start: 9', 'x freeze_duration: 3', 'x freeze_end: 12', 'x freeze_start: 20', 'x freeze_end: 24'].join('\n');
    expect(ignoreStillScreens(log, [{ from: 8, to: 14 }])).toBe('x freeze_start: 20\nx freeze_end: 24');
  });

  it('fails a black video', async () => {
    const file = await make('black.mp4', 'color=c=black:size=270x480:rate=24');
    const q = await checkReel(file, { expectedSeconds: 4, expectsSound: false, closingSeconds: 1 });
    expect(q.passed).toBe(false);
    expect(byName(q, 'Picture').status).toBe('fail');
  }, 60000);

  it('fails when a voice or music was expected but the video is silent', async () => {
    const file = await make('silent.mp4', 'testsrc=size=270x480:rate=24', 'anullsrc=r=48000:cl=stereo');
    const q = await checkReel(file, { expectedSeconds: 4, expectsSound: true, closingSeconds: 1 });
    expect(q.passed).toBe(false);
    expect(byName(q, 'Sound').status).toBe('fail');
    expect(byName(q, 'Sound').detail).toMatch(/no sound/i);
  }, 60000);

  it('accepts a silent video when no sound was chosen, and warns about a wrong length', async () => {
    const file = await make('quiet.mp4', 'testsrc=size=270x480:rate=24');
    const q = await checkReel(file, { expectedSeconds: 12, expectsSound: false, closingSeconds: 1 });
    expect(byName(q, 'Sound').status).toBe('pass');
    expect(byName(q, 'Length').status).toBe('warn');
    expect(q.passed).toBe(true);
  }, 60000);
});
