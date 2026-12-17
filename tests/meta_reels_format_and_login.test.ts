import { describe, it, expect, afterEach } from 'vitest';
import { evaluateReelProbe } from '../src/modules/meta/reels/reelFormatCheck.js';
import { RealMetaAdapter } from '../src/modules/meta/adapters/realMetaAdapter.js';

const good = {
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920, avg_frame_rate: '30/1', field_order: 'progressive' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 },
  ],
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '33.5', size: '28443842' },
};
const withVideo = (over: Record<string, unknown>, fmt: Record<string, unknown> = {}) => ({
  streams: [{ ...good.streams[0], ...over }, good.streams[1]],
  format: { ...good.format, ...fmt },
});

describe('Reel format check (Facebook rules)', () => {
  it('accepts a 1080x1920 H.264 30 fps AAC 33 s MP4', () => {
    const r = evaluateReelProbe(good);
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
  });
  it.each([
    ['too small', { width: 464, height: 832 }, {}, /540x960/],
    ['landscape-wider than 16:9', { width: 3000, height: 1000 }, {}, /Aspect ratio/],
    ['too slow', { avg_frame_rate: '15/1' }, {}, /Frame rate/],
    ['too short', {}, { duration: '2' }, /Length/],
    ['too long', {}, { duration: '120' }, /Length/],
    ['interlaced', { field_order: 'tt' }, {}, /progressive/],
    ['not mp4', {}, { format_name: 'matroska,webm' }, /MP4/],
    ['bad codec', { codec_name: 'mpeg2video' }, {}, /codec/],
  ])('rejects: %s', (_n, v, f, re) => {
    const r = evaluateReelProbe(withVideo(v as Record<string, unknown>, f as Record<string, unknown>));
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(re as RegExp);
  });
  it('warns, but allows, a missing audio track and 16:9 video', () => {
    const noAudio = evaluateReelProbe({ streams: [good.streams[0]], format: good.format });
    expect(noAudio.ok).toBe(true);
    expect(noAudio.warnings.join(' ')).toMatch(/No audio/);
    const wide = evaluateReelProbe(withVideo({ width: 1920, height: 1080 }));
    expect(wide.ok).toBe(true);
    expect(wide.warnings.join(' ')).toMatch(/not 9:16/);
  });
});

describe('Facebook login URL', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  it('uses scopes by default', async () => {
    process.env.META_APP_ID = '123';
    delete process.env.META_LOGIN_CONFIG_ID;
    const url = await new RealMetaAdapter().getAuthorizationUrl('s1');
    expect(url).toContain('scope=pages_show_list');
    expect(url).toContain('state=s1');
    expect(url).not.toContain('config_id');
  });
  it('uses the Configuration ID (and no scope) for Facebook Login for Business', async () => {
    process.env.META_APP_ID = '123';
    process.env.META_LOGIN_CONFIG_ID = '555';
    const url = await new RealMetaAdapter().getAuthorizationUrl('s1');
    expect(url).toContain('config_id=555');
    expect(url).toContain('response_type=code');
    expect(url).not.toContain('scope=');
    expect(url).not.toContain('override_default_response_type');
    process.env.META_LOGIN_CONFIG_SYSTEM_USER = 'true';
    expect(await new RealMetaAdapter().getAuthorizationUrl('s1')).toContain('override_default_response_type=true');
  });
});
