import { describe, it, expect, afterAll } from 'vitest';
import path from 'path';
import fsp from 'fs/promises';
import { narrationMixFilter } from '../src/modules/videolab/narration.js';
import { probeMedia, runFfmpeg } from '../src/utils/ffmpeg.js';

// Real ffmpeg: 6 s of clip sound + a 2 s narration that starts at 1 s
const dir = path.resolve(process.cwd(), 'storage', 'scratch', 'narration-mix-test');
afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe('narration mix keeps the whole clip sound (real ffmpeg)', () => {
  for (const mode of ['keep', 'duck', 'mute'] as const) {
    it(`${mode}: audio still runs for the full 6 s after the narration has finished`, async () => {
      await fsp.mkdir(dir, { recursive: true });
      const out = path.join(dir, `${mode}.m4a`);
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=f=500:d=6',
        '-f', 'lavfi', '-i', 'sine=f=300:d=2',
        '-filter_complex', narrationMixFilter(mode, 1),
        '-map', '[a]', '-t', '6', '-c:a', 'aac', out,
      ]);
      const probe = await probeMedia(out);
      expect(probe.durationSeconds).toBeGreaterThan(5.8);
    }, 60000);
  }
});
