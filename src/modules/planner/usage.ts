/**
 * Usage tracking and the daily caps for the Monthly Planner's real AI provider.
 *
 * Caps (per organization, per India day):
 *  - cost  : the sum of ESTIMATED cost of provider calls (only calls whose usage the provider reported count toward it);
 *  - runs  : the number of generation runs, so a call with unknown cost still counts. Retries inside a run do not add runs.
 * Retries and duplicates: a provider call is recorded once per (run, attempt). Each real attempt is billed by the provider, so
 * each adds its own cost, but the same attempt can never be added twice, and a retry never starts a new run.
 */
import { Types } from 'mongoose';
import { PlannerAiUsage, PlannerAiOutcome } from '../../models/PlannerAiUsage.js';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../config/logger.js';
import { estimateCostUsd, indiaDay, reportedTokens } from './aiConfig.js';

export interface UsageLimits {
  dailyCostCapUsd: number;
  dailyMaxRuns: number;
}

const oid = (v: Types.ObjectId | string) => new Types.ObjectId(String(v));

/** Safe message: no provider detail, no database detail */
export const usageFailure = () => new AppError(503, 'PLANNER_USAGE_RECORDING_FAILED', 'The planner could not record its AI usage, so the plan was not kept. Please try again.');

export const plannerUsage = {
  async costToday(organizationId: Types.ObjectId | string, now: Date = new Date()): Promise<number> {
    const rows = await PlannerAiUsage.aggregate([
      { $match: { kind: 'CALL', organizationId: oid(organizationId), day: indiaDay(now), estimatedCostUsd: { $ne: null } } },
      { $group: { _id: null, total: { $sum: '$estimatedCostUsd' } } },
    ]);
    return rows[0]?.total ?? 0;
  },

  async runsToday(organizationId: Types.ObjectId | string, now: Date = new Date()): Promise<number> {
    return PlannerAiUsage.countDocuments({ kind: 'RUN', organizationId: oid(organizationId), day: indiaDay(now) });
  },

  /** Refuses (429) once today's estimated cost has reached the cap. Called before a run and before every retry. */
  async assertCostBelowCap(organizationId: Types.ObjectId | string, limits: UsageLimits, now: Date = new Date()): Promise<void> {
    if ((await this.costToday(organizationId, now)) >= limits.dailyCostCapUsd) {
      throw new AppError(429, 'PLANNER_AI_DAILY_CAP_REACHED', "Today's AI budget for the Monthly Planner has been used up. Try again tomorrow.");
    }
  },

  /**
   * Registers one generation run, or refuses it (429) when the daily cost cap or run cap is reached.
   * Race-safe: the run is inserted first, then its position among today's runs is checked, so two requests at the boundary
   * cannot both get the last place. Re-registering the same run does nothing.
   */
  async beginRun(ctx: { organizationId: Types.ObjectId | string; draftId: Types.ObjectId | string; runId: string }, limits: UsageLimits, now: Date = new Date()): Promise<void> {
    const org = oid(ctx.organizationId);
    const day = indiaDay(now);
    await this.assertCostBelowCap(org, limits, now);
    const mine = await PlannerAiUsage.findOneAndUpdate(
      { kind: 'RUN', runId: ctx.runId, attempt: 0 },
      { $setOnInsert: { kind: 'RUN', runId: ctx.runId, attempt: 0, organizationId: org, draftId: oid(ctx.draftId), day } },
      { upsert: true, new: true }
    );
    const position = await PlannerAiUsage.countDocuments({ kind: 'RUN', organizationId: org, day, _id: { $lte: mine!._id } });
    if (position > limits.dailyMaxRuns) {
      await PlannerAiUsage.deleteOne({ _id: mine!._id });
      throw new AppError(429, 'PLANNER_AI_DAILY_CAP_REACHED', 'The daily limit of AI plan generations has been reached. Try again tomorrow.');
    }
  },

  /**
   * Puts a provider call on the books BEFORE it is made. If this cannot be written, the call must not be made: so a paid call
   * can never happen without a record. Idempotent per (run, attempt). Throws a safe 503 on failure.
   */
  async reserveCall(c: { organizationId: Types.ObjectId | string; draftId: Types.ObjectId | string; runId: string; attempt: number; provider: string; model: string }, now: Date = new Date()): Promise<void> {
    try {
      await PlannerAiUsage.updateOne(
        { kind: 'CALL', runId: c.runId, attempt: c.attempt },
        { $setOnInsert: { kind: 'CALL', runId: c.runId, attempt: c.attempt, organizationId: oid(c.organizationId), draftId: oid(c.draftId), day: indiaDay(now), provider: c.provider, aiModel: c.model, outcome: 'PENDING', inputTokens: null, outputTokens: null, totalTokens: null, estimatedCostUsd: null } },
        { upsert: true }
      );
    } catch {
      logger.error({ event: 'planner_usage_reserve_failed', runId: c.runId, attempt: c.attempt }, 'Planner AI usage could not be reserved; the provider was not called');
      throw usageFailure();
    }
  },

  /** Records one provider call, once. Tokens and cost are stored only when the provider reported them. */
  async recordCall(
    c: {
      organizationId: Types.ObjectId | string;
      draftId: Types.ObjectId | string;
      runId: string;
      attempt: number;
      provider: string;
      model: string;
      outcome: PlannerAiOutcome;
      httpStatus?: number;
      usage?: { input_tokens?: unknown; output_tokens?: unknown; total_tokens?: unknown } | null;
      inputUsdPerMTok: number;
      outputUsdPerMTok: number;
    },
    now: Date = new Date()
  ): Promise<void> {
    const input = reportedTokens(c.usage?.input_tokens);
    const output = reportedTokens(c.usage?.output_tokens);
    const total = reportedTokens(c.usage?.total_tokens);
    const cost = estimateCostUsd(input, output, c.inputUsdPerMTok, c.outputUsdPerMTok);
    const fields = {
          kind: 'CALL', runId: c.runId, attempt: c.attempt, organizationId: oid(c.organizationId), draftId: oid(c.draftId), day: indiaDay(now),
          provider: c.provider, aiModel: c.model, outcome: c.outcome, httpStatus: c.httpStatus,
          inputTokens: input, outputTokens: output, totalTokens: total, estimatedCostUsd: cost,
          priceInputPerMTok: cost === null ? null : c.inputUsdPerMTok, priceOutputPerMTok: cost === null ? null : c.outputUsdPerMTok,
    };
    // Fill in the reserved record once (only while it is still PENDING), so the same attempt is never counted twice
    const filled = await PlannerAiUsage.updateOne({ kind: 'CALL', runId: c.runId, attempt: c.attempt, outcome: 'PENDING' }, { $set: fields });
    if (filled.matchedCount > 0) return;
    await PlannerAiUsage.updateOne(
      { kind: 'CALL', runId: c.runId, attempt: c.attempt },
      { $setOnInsert: fields },
      { upsert: true }
    );
  },

  /** Calls that are on the books but whose result was never recorded (cost unknown) */
  async pendingToday(organizationId: Types.ObjectId | string, now: Date = new Date()): Promise<number> {
    return PlannerAiUsage.countDocuments({ kind: 'CALL', organizationId: oid(organizationId), day: indiaDay(now), outcome: 'PENDING' });
  },

  async summary(organizationId: Types.ObjectId | string, now: Date = new Date()) {
    const org = oid(organizationId);
    const day = indiaDay(now);
    const calls = await PlannerAiUsage.find({ kind: 'CALL', organizationId: org, day }).lean();
    return {
      day,
      runs: await this.runsToday(org, now),
      calls: calls.length,
      callsWithUnknownCost: calls.filter((x) => x.estimatedCostUsd == null).length,
      estimatedCostUsd: await this.costToday(org, now),
    };
  },
};
