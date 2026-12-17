import fs from 'fs';
import { Readable } from 'stream';

/**
 * Thin client for the official Facebook Page Reels API (Graph API "video_reels").
 *
 * Steps: start (get video_id + upload_url) -> upload bytes -> finish (publish) -> poll status.
 * The Page access token is passed in per call and is never logged or put into a URL: it goes in the
 * POST body or the Authorization header. Errors carry Meta's message and code only.
 */

export const DEFAULT_GRAPH_VERSION = 'v27.0';

export class MetaGraphError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
    public readonly subcode?: number,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'MetaGraphError';
  }
}

export type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface ReelStatus {
  videoStatus: string; // uploading | upload_complete | processing | ready | error | expired | upload_failed
  uploadPhase?: string;
  processingPhase?: string;
  publishingPhase?: string;
  publishStatus?: string; // draft | published | scheduled | error
  bytesTransferred?: number;
  errorMessage?: string;
}

interface GraphErrorBody {
  error?: { message?: string; code?: number; error_subcode?: number };
}

function throwIfError(res: { ok: boolean; status: number }, body: unknown, fallback: string): void {
  const err = (body as GraphErrorBody | undefined)?.error;
  if (!res.ok || err) {
    throw new MetaGraphError(err?.message || fallback, err?.code, err?.error_subcode, res.status);
  }
}

export class GraphReelClient {
  constructor(
    private readonly version: string = process.env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION,
    private readonly doFetch: FetchLike = fetch as unknown as FetchLike
  ) {}

  private get graph(): string {
    return `https://graph.facebook.com/${this.version}`;
  }

  /** Step 1: opens an upload session for a Page reel */
  async start(pageId: string, pageToken: string): Promise<{ videoId: string; uploadUrl: string }> {
    const res = await this.doFetch(`${this.graph}/${encodeURIComponent(pageId)}/video_reels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upload_phase: 'start', access_token: pageToken }),
    });
    const body = (await res.json()) as { video_id?: string; upload_url?: string } & GraphErrorBody;
    throwIfError(res, body, 'Could not start the Reel upload');
    if (!body.video_id) throw new MetaGraphError('Meta did not return a video id');
    return {
      videoId: body.video_id,
      uploadUrl:
        body.upload_url || `https://rupload.facebook.com/video-upload/${this.version}/${body.video_id}`,
    };
  }

  /** Step 2: sends the local MP4 straight from disk (the file never gets a public link) */
  async uploadLocalFile(uploadUrl: string, pageToken: string, filePath: string, offset = 0): Promise<void> {
    const size = fs.statSync(filePath).size;
    const stream = fs.createReadStream(filePath, { start: offset });
    const res = await this.doFetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${pageToken}`,
        offset: String(offset),
        file_size: String(size),
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(size - offset),
      },
      body: Readable.toWeb(stream),
      duplex: 'half',
    });
    const body = (await res.json()) as { success?: boolean } & GraphErrorBody;
    throwIfError(res, body, 'Reel upload failed');
    if (body.success === false) throw new MetaGraphError('Meta rejected the uploaded file');
  }

  /** Step 3: publishes (or saves as draft) once the upload is complete */
  async finish(
    pageId: string,
    pageToken: string,
    params: { videoId: string; description: string; title?: string; state: 'PUBLISHED' | 'DRAFT'; isAiGenerated?: boolean }
  ): Promise<void> {
    const res = await this.doFetch(`${this.graph}/${encodeURIComponent(pageId)}/video_reels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: pageToken,
        video_id: params.videoId,
        upload_phase: 'finish',
        video_state: params.state,
        description: params.description,
        ...(params.title ? { title: params.title } : {}),
        ...(params.isAiGenerated ? { is_ai_generated: true } : {}),
      }),
    });
    const body = (await res.json()) as { success?: boolean } & GraphErrorBody;
    throwIfError(res, body, 'Could not publish the Reel');
    if (body.success === false) throw new MetaGraphError('Meta did not accept the publish request');
  }

  /** Reads upload / processing / publishing progress. The token goes in a header, not the URL. */
  async status(videoId: string, pageToken: string): Promise<ReelStatus> {
    const res = await this.doFetch(`${this.graph}/${encodeURIComponent(videoId)}?fields=status`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${pageToken}` },
    });
    const body = (await res.json()) as {
      status?: {
        video_status?: string;
        uploading_phase?: { status?: string; bytes_transfered?: number; errors?: Array<{ message?: string }> };
        processing_phase?: { status?: string; error?: { message?: string } };
        publishing_phase?: { status?: string; publish_status?: string; error?: { message?: string } };
      };
    } & GraphErrorBody;
    throwIfError(res, body, 'Could not read the Reel status');
    const s = body.status || {};
    return {
      videoStatus: s.video_status || 'unknown',
      uploadPhase: s.uploading_phase?.status,
      processingPhase: s.processing_phase?.status,
      publishingPhase: s.publishing_phase?.status,
      publishStatus: s.publishing_phase?.publish_status,
      bytesTransferred: s.uploading_phase?.bytes_transfered,
      errorMessage:
        s.uploading_phase?.errors?.[0]?.message ||
        s.processing_phase?.error?.message ||
        s.publishing_phase?.error?.message,
    };
  }
}
