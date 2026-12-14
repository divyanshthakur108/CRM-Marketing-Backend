import mongoose, { Schema, model, type Model } from 'mongoose';
import { getTodayIST } from '../../videolab/cacheModel.js';

/**
 * Requests per day for the fallback AI services. Kept apart from GeminiUsage, so they never
 * count against the Gemini limit. No client data is stored here, only counts and error codes.
 */
export interface IAiProviderUsage {
  date: string;
  provider: string;
  requests: number;
  failures: number;
  lastError?: string;
}

const schema = new Schema<IAiProviderUsage>({
  date: { type: String, required: true },
  provider: { type: String, required: true },
  requests: { type: Number, default: 0 },
  failures: { type: Number, default: 0 },
  lastError: String,
});
schema.index({ date: 1, provider: 1 }, { unique: true });

export const AiProviderUsage: Model<IAiProviderUsage> =
  (mongoose.models.AiProviderUsage as Model<IAiProviderUsage>) || model<IAiProviderUsage>('AiProviderUsage', schema);

/** Takes one request out of today's allowance. False when the limit is reached (safe when several run at once). */
export async function reserveRequest(provider: string, limit: number | null): Promise<boolean> {
  const date = getTodayIST();
  if (limit !== null && limit <= 0) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await AiProviderUsage.findOneAndUpdate(
        { date, provider, ...(limit === null ? {} : { requests: { $lt: limit } }) },
        { $inc: { requests: 1 } },
        { upsert: true, new: true }
      );
      return true;
    } catch (err) {
      // 11000: the day's row exists and no longer matches "below the limit", or two upserts raced
      if ((err as { code?: number }).code !== 11000) throw err;
      const row = await AiProviderUsage.findOne({ date, provider }).lean();
      if (row && limit !== null && row.requests >= limit) return false;
    }
  }
  return false;
}

export async function recordFailure(provider: string, code: string): Promise<void> {
  await AiProviderUsage.updateOne({ date: getTodayIST(), provider }, { $inc: { failures: 1 }, $set: { lastError: code } }, { upsert: true }).catch(
    () => undefined
  );
}

export async function todayUsage(): Promise<Map<string, IAiProviderUsage>> {
  const rows = await AiProviderUsage.find({ date: getTodayIST() }).lean();
  return new Map(rows.map((r) => [r.provider, r]));
}
