import fs from 'fs';
import { MetaGraphError, ReelStatus } from './graphReelClient.js';
import type { ReelClient } from './reelClient.js';

/** Simulated Facebook for development and tests. Makes no network calls. */
export class MockReelClient implements ReelClient {
  public calls = { start: 0, upload: 0, finish: 0, status: 0 };
  public failAt: 'start' | 'upload' | 'finish' | null = null;
  public failMessage = 'Simulated Meta error';
  public failCode: number | undefined = 1363128;
  /** Statuses returned by successive status() calls; the last one repeats */
  public statusSequence: ReelStatus[] = [
    { videoStatus: 'processing', processingPhase: 'in_progress' },
    { videoStatus: 'ready', publishingPhase: 'completed', publishStatus: 'published' },
  ];
  public uploadedBytes: number[] = [];
  public lastFinish: { state?: string; description?: string } = {};
  private n = 0;

  reset(): void {
    this.calls = { start: 0, upload: 0, finish: 0, status: 0 };
    this.failAt = null;
    this.n = 0;
    this.uploadedBytes = [];
  }

  async start() {
    this.calls.start++;
    if (this.failAt === 'start') throw new MetaGraphError(this.failMessage, this.failCode);
    return { videoId: `mock_reel_${++this.n}`, uploadUrl: 'mock://upload' };
  }
  async uploadLocalFile(_url: string, _token: string, filePath: string) {
    this.calls.upload++;
    if (this.failAt === 'upload') throw new MetaGraphError(this.failMessage, this.failCode);
    this.uploadedBytes.push(fs.statSync(filePath).size);
  }
  async finish(_p: string, _t: string, params: { state: string; description: string }) {
    this.calls.finish++;
    this.lastFinish = { state: params.state, description: params.description };
    if (this.failAt === 'finish') throw new MetaGraphError(this.failMessage, this.failCode);
  }
  async status(): Promise<ReelStatus> {
    const i = Math.min(this.calls.status, this.statusSequence.length - 1);
    this.calls.status++;
    return this.statusSequence[i];
  }
}

export const mockReelClient = new MockReelClient();
