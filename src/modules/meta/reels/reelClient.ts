import { env } from '../../../config/env.js';
import { GraphReelClient, ReelStatus } from './graphReelClient.js';
import { mockReelClient } from './mockReelClient.js';

export interface ReelClient {
  start(pageId: string, pageToken: string): Promise<{ videoId: string; uploadUrl: string }>;
  uploadLocalFile(uploadUrl: string, pageToken: string, filePath: string, offset?: number): Promise<void>;
  finish(
    pageId: string,
    pageToken: string,
    params: { videoId: string; description: string; title?: string; state: 'PUBLISHED' | 'DRAFT'; isAiGenerated?: boolean }
  ): Promise<void>;
  status(videoId: string, pageToken: string): Promise<ReelStatus>;
}

let real: GraphReelClient | null = null;

/** Follows META_ADAPTER: 'meta' = real Facebook, anything else = simulated */
export function getReelClient(): ReelClient {
  if (env.META_ADAPTER === 'meta') {
    real ||= new GraphReelClient();
    return real;
  }
  return mockReelClient;
}
