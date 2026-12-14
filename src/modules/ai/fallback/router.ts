import { AppError } from '../../../utils/AppError.js';
import { logger } from '../../../config/logger.js';
import { recordFailure, reserveRequest, todayUsage } from './usage.js';

/**
 * Tries the AI services in order (Gemini first). A provider that keeps failing is left alone for
 * a while (circuit breaker). Nothing is ever invented: if all fail, the caller gets an error.
 */
export interface VisionRequest {
  prompt: string;
  images: Array<{ data: Buffer; mimeType?: string }>;
  feature: string;
  /** False when the answer does not have the expected shape */
  validate?: (data: unknown) => boolean;
}

export interface VisionProvider {
  id: string;
  label: string;
  model: () => string;
  configured: () => boolean;
  /** null: the provider counts and limits its own requests */
  dailyLimit: () => number | null;
  call: (request: VisionRequest) => Promise<unknown>;
  /** Used today, for providers that count their own requests */
  usedToday?: () => Promise<{ used: number; limit: number }>;
}

/** Failures that may clear by themselves, or that another service does not share */
const MOVE_ON = new Set([
  'AI_BUSY',
  'AI_RATE_LIMITED',
  'AI_DAILY_LIMIT',
  'AI_QUOTA_EXCEEDED',
  'AI_TIMEOUT',
  'AI_SERVER_ERROR',
  'AI_NETWORK',
  'AI_BAD_ANSWER',
  'AI_NOT_CONFIGURED',
  'AI_MODEL_UNAVAILABLE',
]);
const RETRY_SAME = new Set(['AI_BUSY', 'AI_SERVER_ERROR', 'AI_NETWORK']);

const MINUTE = 60 * 1000;
const BREAK_AFTER = 3;

interface Circuit {
  failures: number;
  openUntil: number;
}

export interface VisionAnswer {
  data: unknown;
  provider: string;
  model: string;
}

export class FallbackRouter {
  private circuits = new Map<string, Circuit>();
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private timeoutMs: number;

  constructor(
    private providers: VisionProvider[],
    options: { now?: () => number; sleep?: (ms: number) => Promise<void>; timeoutMs?: number } = {}
  ) {
    this.now = options.now || Date.now;
    this.sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = options.timeoutMs || 90 * 1000;
  }

  private circuit(id: string): Circuit {
    let c = this.circuits.get(id);
    if (!c) this.circuits.set(id, (c = { failures: 0, openUntil: 0 }));
    return c;
  }

  private async once(provider: VisionProvider, request: VisionRequest): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AppError(504, 'AI_TIMEOUT', `${provider.label} did not answer in time.`)), this.timeoutMs);
    });
    try {
      const data = await Promise.race([provider.call(request), late]);
      if (request.validate && !request.validate(data)) {
        throw new AppError(502, 'AI_BAD_ANSWER', `${provider.label}'s answer could not be read.`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  private trip(id: string, err: AppError): void {
    const c = this.circuit(id);
    c.failures++;
    const retryAfter = (err.details as { retryAfterMs?: number } | undefined)?.retryAfterMs;
    if (err.code === 'AI_DAILY_LIMIT' || err.code === 'AI_QUOTA_EXCEEDED' || err.code === 'AI_KEY_INVALID') c.openUntil = this.now() + 30 * MINUTE;
    else if (err.code === 'AI_RATE_LIMITED') c.openUntil = this.now() + Math.min(retryAfter || MINUTE, 30 * MINUTE);
    else if (c.failures >= BREAK_AFTER) c.openUntil = this.now() + 2 * MINUTE;
  }

  public async run(request: VisionRequest): Promise<VisionAnswer> {
    const usable = this.providers.filter((p) => p.configured());
    const hasFallback = usable.some((p) => p !== this.providers[0]);
    const tried: Array<{ provider: string; code: string }> = [];
    let firstError: AppError | undefined;

    for (const provider of usable) {
      if (this.circuit(provider.id).openUntil > this.now()) {
        tried.push({ provider: provider.id, code: 'PAUSED' });
        continue;
      }
      // The first provider has its own retry; fallbacks get one more try for a passing fault
      const attempts = provider === this.providers[0] ? 1 : 2;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const limit = provider.dailyLimit();
        if (limit !== null && !(await reserveRequest(provider.id, limit))) {
          tried.push({ provider: provider.id, code: 'AI_DAILY_LIMIT' });
          break;
        }
        try {
          const data = await this.once(provider, request);
          this.circuits.set(provider.id, { failures: 0, openUntil: 0 });
          return { data, provider: provider.id, model: provider.model() };
        } catch (err) {
          const error = err instanceof AppError ? err : new AppError(502, 'AI_FAILED', `${provider.label} failed.`);
          firstError ||= error;
          tried.push({ provider: provider.id, code: error.code });
          await recordFailure(provider.id, error.code);
          logger.warn({ provider: provider.id, code: error.code, attempt, feature: request.feature }, 'AI provider failed');
          // The first provider rejecting the photo itself (safety, bad input) ends here: do not send it elsewhere
          if (provider === this.providers[0] && !MOVE_ON.has(error.code)) throw error;
          if (attempt < attempts && RETRY_SAME.has(error.code)) {
            await this.sleep(2000 * 2 ** (attempt - 1));
            continue;
          }
          this.trip(provider.id, error);
          break;
        }
      }
    }

    if (!hasFallback && firstError) throw firstError;
    throw new AppError(
      503,
      'AI_ALL_BUSY',
      `${request.feature} could not run: every AI service is busy or out of free requests right now. Your file is safe.`,
      { tried }
    );
  }

  /** For the admin panel. Contains no keys and no client data. */
  public async status() {
    const usage = await todayUsage();
    return Promise.all(
      this.providers.map(async (p) => {
        const row = usage.get(p.id);
        const own = p.usedToday ? await p.usedToday() : undefined;
        const pausedUntil = this.circuit(p.id).openUntil > this.now() ? new Date(this.circuit(p.id).openUntil).toISOString() : null;
        return {
          id: p.id,
          label: p.label,
          model: p.model(),
          state: !p.configured() ? ('off' as const) : pausedUntil ? ('paused' as const) : ('ok' as const),
          pausedUntil,
          used: own ? own.used : row?.requests || 0,
          limit: own ? own.limit : p.dailyLimit(),
          failures: row?.failures || 0,
          lastError: row?.lastError || null,
        };
      })
    );
  }
}
