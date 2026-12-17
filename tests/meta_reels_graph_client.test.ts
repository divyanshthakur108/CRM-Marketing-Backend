import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GraphReelClient, MetaGraphError, FetchLike } from '../src/modules/meta/reels/graphReelClient.js';

const TOKEN = 'FAKE_TEST_PAGE_TOKEN_not_real';

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: Record<string, any> }> = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init: init || {} });
    const r = responses.shift() || { body: {} };
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => r.body };
  };
  return { fn, calls };
}

describe('GraphReelClient (fake Facebook, no network)', () => {
  it('start: posts upload_phase=start to the Page video_reels edge, token only in the body', async () => {
    const { fn, calls } = fakeFetch([{ body: { video_id: '555', upload_url: 'https://rupload.facebook.com/video-upload/v27.0/555' } }]);
    const r = await new GraphReelClient('v27.0', fn).start('PAGE1', TOKEN);
    expect(r).toEqual({ videoId: '555', uploadUrl: 'https://rupload.facebook.com/video-upload/v27.0/555' });
    expect(calls[0].url).toBe('https://graph.facebook.com/v27.0/PAGE1/video_reels');
    expect(calls[0].url).not.toContain(TOKEN);
    expect(JSON.parse(calls[0].init.body)).toEqual({ upload_phase: 'start', access_token: TOKEN });
  });

  it('upload: sends the local file with OAuth header, offset and file_size', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'reel-'));
    const file = path.join(dir, 'a.mp4');
    fs.writeFileSync(file, Buffer.alloc(2048, 1));
    const { fn, calls } = fakeFetch([{ body: { success: true } }]);
    await new GraphReelClient('v27.0', fn).uploadLocalFile('https://rupload.facebook.com/video-upload/v27.0/555', TOKEN, file);
    const h = calls[0].init.headers;
    expect(h.Authorization).toBe(`OAuth ${TOKEN}`);
    expect(h.offset).toBe('0');
    expect(h.file_size).toBe('2048');
    expect(calls[0].url).not.toContain(TOKEN);
    expect(calls[0].init.body).toBeDefined(); // streamed from disk, not a link
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('finish: publishes with video_state and optional AI label', async () => {
    const { fn, calls } = fakeFetch([{ body: { success: true } }]);
    await new GraphReelClient('v27.0', fn).finish('PAGE1', TOKEN, { videoId: '555', description: 'Hi', state: 'DRAFT', isAiGenerated: true });
    const b = JSON.parse(calls[0].init.body);
    expect(b).toMatchObject({ upload_phase: 'finish', video_id: '555', video_state: 'DRAFT', description: 'Hi', is_ai_generated: true });
  });

  it('status: reads phases and keeps the token out of the URL', async () => {
    const { fn, calls } = fakeFetch([
      { body: { status: { video_status: 'ready', uploading_phase: { status: 'complete', bytes_transfered: 10 }, processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete', publish_status: 'published' } } } },
    ]);
    const s = await new GraphReelClient('v27.0', fn).status('555', TOKEN);
    expect(s).toMatchObject({ videoStatus: 'ready', publishStatus: 'published', bytesTransferred: 10 });
    expect(calls[0].url).toBe('https://graph.facebook.com/v27.0/555?fields=status');
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('turns a Meta error into MetaGraphError with its code, without the token', async () => {
    const { fn } = fakeFetch([{ status: 400, body: { error: { message: 'Duration unsupported', code: 1363128 } } }]);
    const err = await new GraphReelClient('v27.0', fn).start('PAGE1', TOKEN).catch((e) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err.code).toBe(1363128);
    expect(String(err.message)).not.toContain(TOKEN);
  });
});
