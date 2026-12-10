import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { reelAudioGraph, resolveReelMusic } from '../src/modules/creativelab/studio/music.js';
import { runFfmpeg } from '../src/utils/ffmpeg.js';

describe('reelAudioGraph', () => {
  it('adds nothing for a silent reel', () => {
    expect(reelAudioGraph({ total: 20 })).toEqual([]);
  });

  it('keeps a voice-only reel as before', () => {
    expect(reelAudioGraph({ voiceInput: 3, total: 20 })).toEqual(['[3:a]adelay=350:all=1,loudnorm=I=-16:TP=-1.5:LRA=11,apad[a]']);
  });

  it('plays music alone at full level and fades it out before the end', () => {
    const g = reelAudioGraph({ musicInput: 4, total: 20 }).join(';');
    expect(g).toContain('volume=1.000');
    expect(g).toContain('afade=t=out:st=18.00');
    expect(g).not.toContain('sidechaincompress');
  });

  it('puts music quietly under a voice and lowers it while speaking', () => {
    const g = reelAudioGraph({ voiceInput: 3, musicInput: 4, total: 20 }).join(';');
    expect(g).toContain('volume=0.220');
    expect(g).toContain('sidechaincompress');
    expect(g.endsWith('[a]')).toBe(true);
  });
});

describe('reelAudioGraph with real ffmpeg', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'reel-music-'));
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=2', path.join(dir, 'voice.wav')]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=3', path.join(dir, 'music.wav')]);
  });
  afterAll(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('mixes a voice with a looped short track for the whole reel', async () => {
    const out = path.join(dir, 'mix.wav');
    await runFfmpeg([
      '-y', '-i', path.join(dir, 'voice.wav'), '-stream_loop', '-1', '-i', path.join(dir, 'music.wav'),
      '-filter_complex', reelAudioGraph({ voiceInput: 0, musicInput: 1, total: 8 }).join(';'),
      '-map', '[a]', '-t', '8', '-ar', '48000', out,
    ]);
    // 8 s of 16-bit stereo at 48 kHz
    expect((await fsp.stat(out)).size).toBeGreaterThan(48000 * 4 * 7.9);
  });
});

describe('resolveReelMusic', () => {
  it('refuses anything that is not an uploaded audio file', async () => {
    await expect(resolveReelMusic({ key: '../../etc/passwd' })).rejects.toThrow(/music file/);
    await expect(resolveReelMusic({ key: 'video-lab/assets/00000000-0000-0000-0000-000000000000.mp4' })).rejects.toThrow(/music file/);
  });
});
