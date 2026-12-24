import { Schema, model, Document, Types } from 'mongoose';

/**
 * AI usage for the Monthly Planner.
 *  - RUN  : one per generation run (a person's "generate" click that reached the provider). Counted against the daily run cap.
 *  - CALL : one per HTTP attempt to the provider inside a run. Cost is summed from these.
 * Token counts and cost are stored ONLY when the provider reported them: unknown stays null, never guessed.
 * Each (kind, runId, attempt) exists at most once, so recording the same attempt twice cannot double-count.
 */
export type PlannerAiUsageKind = 'RUN' | 'CALL';
/** PENDING = the call was reserved on the books but its result was not (yet) recorded: cost unknown */
export const PLANNER_AI_OUTCOMES = ['PENDING', 'SUCCEEDED', 'INVALID_OUTPUT', 'REFUSED', 'INCOMPLETE', 'HTTP_ERROR', 'TIMEOUT', 'NETWORK_ERROR'] as const;
export type PlannerAiOutcome = (typeof PLANNER_AI_OUTCOMES)[number];

export interface IPlannerAiUsage extends Document {
  kind: PlannerAiUsageKind;
  organizationId: Types.ObjectId;
  draftId: Types.ObjectId;
  /** The generation run that owns this record (the draft's generation token) */
  runId: string;
  /** 0 for RUN records; 1, 2, 3 for CALL records */
  attempt: number;
  /** Calendar day in India (YYYY-MM-DD) the record counts toward */
  day: string;
  provider?: string;
  aiModel?: string;
  outcome?: PlannerAiOutcome;
  httpStatus?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  /** USD, only when tokens were reported AND prices are configured */
  estimatedCostUsd?: number | null;
  /** The prices (USD per 1M tokens) the estimate used, so a later price change does not rewrite history */
  priceInputPerMTok?: number | null;
  priceOutputPerMTok?: number | null;
  createdAt: Date;
}

const nullableCount = { type: Number, min: 0, default: null, validate: { validator: (v: unknown) => v === null || Number.isSafeInteger(v), message: 'must be a whole number' } };

const schema = new Schema<IPlannerAiUsage>(
  {
    kind: { type: String, enum: ['RUN', 'CALL'], required: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    draftId: { type: Schema.Types.ObjectId, ref: 'PlannerDraft', required: true },
    runId: { type: String, required: true },
    attempt: { type: Number, required: true, min: 0, max: 10, default: 0 },
    day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    provider: { type: String },
    aiModel: { type: String },
    outcome: { type: String, enum: PLANNER_AI_OUTCOMES },
    httpStatus: { type: Number },
    inputTokens: nullableCount,
    outputTokens: nullableCount,
    totalTokens: nullableCount,
    estimatedCostUsd: { type: Number, min: 0, default: null },
    priceInputPerMTok: { type: Number, min: 0, default: null },
    priceOutputPerMTok: { type: Number, min: 0, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

schema.index({ organizationId: 1, day: 1, kind: 1 });
schema.index({ draftId: 1, createdAt: -1 });
/** An attempt is recorded once */
schema.index({ kind: 1, runId: 1, attempt: 1 }, { unique: true });

export const PlannerAiUsage = model<IPlannerAiUsage>('PlannerAiUsage', schema);
