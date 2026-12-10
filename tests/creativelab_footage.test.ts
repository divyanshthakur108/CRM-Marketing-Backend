import { describe, expect, it } from 'vitest';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { analyseFootage, bestWindow, report, sameFootage, SAMPLE_FPS } from '../src/modules/creativelab/studio/footage.js';
import { autoPlan } from '../src/modules/creativelab/studio/autoPlan.js';
import { topics } from '../src/modules/creativelab/studio/narration.js';
import { runFfmpeg } from '../src/utils/ffmpeg.js';

const W = 90;
const H = 160;
/** a random but repeatable number 0..1 */
const noise = (n: number) => {
  const v = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return v - Math.floor(v);
};
/** a detailed picture that does not repeat, shifted sideways by `dx` */
const textured = (dx = 0, seed = 1) => {
  const f = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) f[y * W + x] = 40 + 120 * noise((x + dx + 500) * seed) + 80 * noise((x + dx + 900) * 31 + y * seed);
  }
  return f;
};
const flat = () => new Uint8Array(W * H).fill(120);

describe('footage measurements', () => {
  it('calls a blank picture blurry and a detailed one sharp', () => {
    expect(report(Array.from({ length: 8 }, flat)).blurry).toBe(true);
    expect(report(Array.from({ length: 8 }, () => textured())).blurry).toBe(false);
  });

  it('calls a jumping camera shaky and a steady pan steady', () => {
    expect(report(Array.from({ length: 16 }, (_, i) => textured(i % 2 ? 7 : 0))).shaky).toBe(true);
    expect(report(Array.from({ length: 16 }, (_, i) => textured(i * 2))).shaky).toBe(false);
  });

  it('picks the detailed part of a clip over the blank part', () => {
    const r = report([...Array.from({ length: 4 * SAMPLE_FPS }, flat), ...Array.from({ length: 4 * SAMPLE_FPS }, () => textured())]);
    expect(bestWindow(r, 0, 8, 2).start).toBeGreaterThanOrEqual(3.5);
  });

  it('recognises the same footage twice and tells different footage apart', () => {
    const a = report(Array.from({ length: 8 }, () => textured()));
    expect(sameFootage(a, report(Array.from({ length: 8 }, () => textured())))).toBe(true);
    expect(sameFootage(a, report(Array.from({ length: 8 }, () => textured(11, 2.3))))).toBe(false);
  });

  it('reads a real video file and remembers the result', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'footage-'));
    const file = path.join(dir, 'a.mp4');
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=270x480:rate=30:duration=2', '-pix_fmt', 'yuv420p', file]);
    const key = `test${Date.now()}`;
    const first = await analyseFootage(key, async () => file, 'video');
    expect(first.frames.length).toBeGreaterThanOrEqual(7);
    await fsp.rm(dir, { recursive: true, force: true });
    expect((await analyseFootage(key, async () => 'gone', 'video')).frames.length).toBe(first.frames.length);
  }, 60000);
});

const script = [
  'ਪੇਸ਼ ਹੈ, ਰੌਇਲ ਗ੍ਰੀਨ ਹਾਈਟਸ।', 'ਤਿੰਨ ਤੇ ਚਾਰ ਬੀ ਐੱਚ ਕੇ ਦੇ ਸ਼ਾਨਦਾਰ ਘਰ।', 'ਮੋਹਾਲੀ ਦੇ ਸੈਕਟਰ ਇੱਕ ਸੌ ਸਤਾਰਾਂ ਵਿੱਚ। ਨੇੜੇ ਹੀ ਏਅਰਪੋਰਟ, ਮਾਲ ਤੇ ਹਸਪਤਾਲ।',
  'ਖੁੱਲ੍ਹੇ-ਡੁੱਲ੍ਹੇ ਲਿਵਿੰਗ ਰੂਮ।', 'ਆਧੁਨਿਕ ਮਾਡਿਊਲਰ ਰਸੋਈ।', 'ਆਰਾਮਦਾਇਕ ਬੈੱਡਰੂਮ।', 'ਡਿਜ਼ਾਈਨਰ ਬਾਥਰੂਮ।', 'ਵੱਡੀਆਂ ਬਾਲਕੋਨੀਆਂ।',
  'ਤੇ ਭਰਪੂਰ ਕੁਦਰਤੀ ਰੌਸ਼ਨੀ।', 'ਨਾਲ ਹੀ ਗਾਰਡਨ, ਕਲੱਬ ਹਾਊਸ, ਜਿੰਮ, ਪਾਰਕਿੰਗ ਤੇ ਚੌਵੀ ਘੰਟੇ ਸਕਿਓਰਿਟੀ।', 'ਰੌਇਲ ਗ੍ਰੀਨ ਹਾਈਟਸ। ਅੱਜ ਹੀ ਸਾਈਟ ਵਿਜ਼ਿਟ ਬੁੱਕ ਕਰੋ।',
];

describe('matching pictures to the narration', () => {
  it('understands each line of a Punjabi script', () => {
    expect(topics(script)).toEqual(['opening', 'homes', 'map', 'living', 'kitchen', 'bedroom', 'bathroom', 'balcony', 'light', 'amenities', 'closing']);
  });

  it('understands Hindi and English too', () => {
    expect(topics(['a', 'आधुनिक रसोई', 'Spacious bedrooms', 'क्लब हाउस और जिम', 'b'])).toEqual(['opening', 'kitchen', 'bedroom', 'amenities', 'closing']);
  });

  const video = (id: string, space: string, description = '') => ({
    _id: id, kind: 'video' as const, status: 'DONE', sha256: id,
    knowledge: { title: id, sourceType: 'REAL_FOOTAGE', shots: [{ space, description, keep: true, bestStart: 1, bestEnd: 6, quality: { score: 4 } }] },
  });
  const assets = [
    video('front', 'EXTERIOR_ELEVATION'), video('street', 'EXTERIOR_ELEVATION'), video('door', 'ENTRANCE_LOBBY'), video('living', 'LIVING'),
    video('kitchen', 'KITCHEN'), video('bed', 'BEDROOM'), video('glassdoors', 'BEDROOM', 'A bedroom with a balcony behind a glass door.'),
    video('bath', 'BATHROOM'), video('roof', 'BALCONY_TERRACE', 'An open rooftop terrace under the sky.'),
  ];
  const brief = { amenities: ['Gym'], nearbyPlaces: [{ name: 'Airport' }], configurations: ['3 BHK', '4 BHK'] };

  it('makes one scene per line, in the order spoken, with the matching room', () => {
    const { scenes } = autoPlan({ brief }, assets, true, { lines: script });
    expect(scenes.map((s) => s.assetId || s.kind)).toEqual(['front', 'door', 'map', 'living', 'kitchen', 'bed', 'bath', 'glassdoors', 'roof', 'amenities', 'street']);
    expect(scenes[1].caption).toBe('*3 & 4 BHK* homes');
  });

  it('never names a room on a shot of something else, and says what is missing', () => {
    const spare = video('stairs', 'STAIRCASE');
    const { scenes, notes } = autoPlan({ brief }, [...assets.filter((a) => a._id !== 'kitchen'), spare], true, { lines: script });
    expect(scenes[4].label).toBe('');
    expect(notes.join(' ')).toContain('kitchen');
  });

  it('takes a second room from a copy of a walkthrough, but never the same moment', () => {
    const walk = (id: string) => ({
      _id: id, kind: 'video' as const, status: 'DONE', sha256: 'same-file',
      knowledge: { title: id, sourceType: 'REAL_FOOTAGE', shots: [
        { space: 'LIVING', keep: true, bestStart: 1, bestEnd: 5 }, { space: 'BEDROOM', keep: true, bestStart: 20, bestEnd: 25 },
      ] },
    });
    const { scenes } = autoPlan({ brief: {} }, [video('front', 'EXTERIOR_ELEVATION'), walk('one'), walk('two'), video('street', 'EXTERIOR_ELEVATION')], false);
    expect(scenes.filter((s) => s.label).map((s) => s.label)).toEqual(['Living room', 'Bedroom']);
    expect(new Set(scenes.map((s) => s.assetId)).size).toBe(scenes.length);
  });

  it('does not take an outside wall for natural light', () => {
    const withWall = [...assets.filter((a) => a._id !== 'roof'), video('wall', 'EXTERIOR_ELEVATION', 'A facade with large windows.'), video('window', 'LIVING', 'A room with large windows.'), video('living2', 'LIVING')];
    const { scenes } = autoPlan({ brief }, withWall, true, { lines: script });
    expect(scenes[8].assetId).toBe('window');
  });

  it('never shows an office for a home room, and prefers the whole room over the ceiling', () => {
    const shots = [
      video('front', 'EXTERIOR_ELEVATION'), video('office', 'LIVING', 'A room staged as an office with a large window.'),
      video('ceiling', 'LIVING', 'A pan across the ceiling of an empty room.'), video('room', 'LIVING', 'An empty room with a mirror and windows.'),
      video('street', 'EXTERIOR_ELEVATION'),
    ];
    const { scenes } = autoPlan({ brief: {} }, shots, false);
    expect(scenes.find((s) => s.label === 'Living room')?.assetId).toBe('room');
  });

  it('prefers the sharper of two clips of the same room', () => {
    const blurred = report(Array.from({ length: 32 }, flat));
    const crisp = report(Array.from({ length: 32 }, () => textured(3, 1.9)));
    const two = [video('front', 'EXTERIOR_ELEVATION'), video('soft', 'KITCHEN'), video('crisp', 'KITCHEN'), video('street', 'EXTERIOR_ELEVATION')];
    const { scenes, notes } = autoPlan({ brief: {} }, two, false, { footage: new Map([['soft', blurred], ['crisp', crisp]]) });
    expect(scenes.find((s) => s.label === 'Kitchen')?.assetId).toBe('crisp');
    expect(notes.join(' ')).toContain('1 blurry');
  });
});
