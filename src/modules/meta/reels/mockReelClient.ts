import fs from 'fs';
import { MetaGraphError, ReelStatus } from './graphReelClient.js';
import type { ReelClient } from './reelClient.js';

/** Simulated Facebook for development and tests. Makes no network calls. */
export class MockReelClient implements ReelClient {
  public calls = { start: 0, upload: 0, finish: 0, status: 0 };
  public failAt: 'start' | 'upload' | 'finish' | 'status' | null = null;
  public failMessage = 'Simulated Meta error';
  /** 'meta' = Facebook gave a clear error; 'network' = no clear answer (timeout / dropped connection) */
  public failKind: 'meta' | 'network' = 'meta';
  public failCode: number | undefined = 1363128;
  /** Statuses returned by successive status() calls; the last one repeats */
  public statusSequence: ReelStatus[] = [
    { videoStatus: 'processing', processingPhase: 'in_progress' },
    { videoStatus: 'ready', publishingPhase: 'completed', publishStatus: 'published' },
  ];
  public uploadedBytes: number[] = [];
  public lastFinish: { state?: string; description?: string } = {};
  private n = 0;

  private err(): Error {
    return this.failKind === 'network' ? new Error('fetch failed: socket hang up') : new MetaGraphError(this.failMessage, this.failCode);
  }

  reset(): void {
    this.failKind = 'meta';
    this.lastFinish = {};
    this.calls = { start: 0, upload: 0, finish: 0, status: 0 };
    this.failAt = null;
    this.n = 0;
    this.uploadedBytes = [];
  }

  async start() {
    this.calls.start++;
    if (this.failAt === 'start') throw this.err();
    return { videoId: `mock_reel_${++this.n}`, uploadUrl: 'mock://upload' };
  }
  async uploadLocalFile(_url: string, _token: string, filePath: string) {
    this.calls.upload++;
    if (this.failAt === 'upload') throw this.err();
    this.uploadedBytes.push(fs.statSync(filePath).size);
  }
  async finish(_p: string, _t: string, params: { state: string; description: string }) {
    this.calls.finish++;
    this.lastFinish = { state: params.state, description: params.description };
    if (this.failAt === 'finish') throw this.err();
  }
  async status(): Promise<ReelStatus> {
    if (this.failAt === 'status') throw this.err();
    const i = Math.min(this.calls.status, this.statusSequence.length - 1);
    this.calls.status++;
    const s = this.statusSequence[i];
    // A draft request stays a draft, like the real thing
    return this.lastFinish.state === 'DRAFT' && s.publishStatus === 'published' ? { ...s, publishStatus: 'draft' } : s;
  }
}

export const mockReelClient = new MockReelClient();
