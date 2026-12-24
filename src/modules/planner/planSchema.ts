/**
 * The shape of an AI-generated monthly marketing plan.
 *
 * This is the contract between the planner and any AI provider. It is written so it can also be sent to OpenAI as a
 * strict structured-output schema: every field is required, and "not applicable" is `null` (never missing).
 * The server, not the AI, derives how an item may be delivered (`publishMode`), so a provider cannot promise that
 * Instagram posts publish automatically: they cannot, that is not built.
 */
import { z } from 'zod';
import { hasTwoDecimals } from './budgetAllocation.js';

/** Types the planner may suggest. Only types the Calendar already knows; anything else is rejected. */
export const PLANNER_CONTENT_TYPES = ['POST_4x5', 'REEL_9x16', 'CAROUSEL', 'FACEBOOK_CAROUSEL', 'INSTAGRAM_REEL', 'PAID_AD'] as const;
export const PLANNER_CHANNELS = ['FACEBOOK', 'INSTAGRAM'] as const;
export const PLANNER_CLASSIFICATIONS = ['ORGANIC', 'PAID'] as const;
/** Existing Meta campaign objectives the pipeline understands. Planning only: nothing is created from this. */
export const PLANNER_OBJECTIVES = ['LEADS', 'TRAFFIC', 'ENGAGEMENT', 'AWARENESS'] as const;

/** How an item is delivered. Always set by the server. */
export const PUBLISH_MODES = [
  /** Organic Facebook Page post: can go through the existing Page publishing once approved */
  'FACEBOOK_ORGANIC',
  /** Instagram: planned only. RealCRM does not publish to Instagram, so a person posts it by hand. */
  'PLANNED_MANUAL_ONLY',
  /** Paid Facebook ad: a planning note. The real campaign is prepared later through the existing, approved pipeline. */
  'PAID_PLANNING_ONLY',
] as const;

export const MAX_PLAN_ITEMS = 60;
export const MAX_HASHTAGS = 15;
export const MAX_CAMPAIGN_DAYS = 31;

/** Text that looks like an unfilled template or markup: never acceptable in marketing copy */
const PLACEHOLDER = /\[[^\]\n]{1,60}\]|\{\{|\}\}|<[^>\n]{1,60}>|\bTBD\b|\bTBC\b|lorem ipsum|\bXX+\b|your (?:name|number|project|price) here/i;

const text = (label: string, max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min, `${label} is required`)
    .max(max, `${label} is too long`)
    .refine((s) => !PLACEHOLDER.test(s), `${label} contains a placeholder`);

/** A real calendar day, YYYY-MM-DD (rejects 2026-02-30 and the like) */
export const isRealDate = (s: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
};

const dateString = z.string().refine(isRealDate, 'Date must be a real day in YYYY-MM-DD form');
const timeString = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm (24-hour)');
const hashtag = z.string().regex(/^#[\p{L}\p{N}_]{1,40}$/u, 'Hashtags look like #Example');
const mediaId = z.string().regex(/^[a-f\d]{24}$/i, 'Suggested media must be an asset id');

/** One suggested item, exactly as the provider must return it */
const itemShape = z
  .object({
    itemKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,39}$/, 'itemKey must be 2-40 lowercase letters, digits, - or _'),
    contentType: z.enum(PLANNER_CONTENT_TYPES),
    channel: z.enum(PLANNER_CHANNELS),
    classification: z.enum(PLANNER_CLASSIFICATIONS),
    scheduledDate: dateString,
    scheduledTime: timeString,
    topic: text('Topic', 140),
    contentIdea: text('Content idea', 600),
    creativeBrief: text('Creative brief', 1200),
    headline: text('Headline', 120),
    caption: text('Caption', 2200),
    hashtags: z.array(hashtag).max(MAX_HASHTAGS),
    /** An approved media asset from the verified facts. null when nothing suitable exists (never an invented id). */
    suggestedMediaId: mediaId.nullable(),
    /** Share of the organic content budget this item uses, in percent (two decimals). Informational for paid items: their spend is the total below. */
    budgetSharePercent: z.number().min(0).max(100).refine(hasTwoDecimals, 'Share can have at most two decimals'),
    // Paid items only; null for organic items
    campaignObjective: z.enum(PLANNER_OBJECTIVES).nullable(),
    dailyBudget: z.number().int().min(1).max(1_000_000).nullable(),
    durationDays: z.number().int().min(1).max(MAX_CAMPAIGN_DAYS).nullable(),
    totalSuggestedSpend: z.number().int().min(1).max(100_000_000).nullable(),
  })
  .strict();

export const planItemSchema = itemShape
  .superRefine((it, ctx) => {
    const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    const paidFields = [it.campaignObjective, it.dailyBudget, it.durationDays, it.totalSuggestedSpend];

    if (it.classification === 'PAID') {
      if (it.contentType !== 'PAID_AD') bad('contentType', 'A paid item must be a PAID_AD');
      if (it.channel !== 'FACEBOOK') bad('channel', 'Paid advertising is Facebook only');
      if (paidFields.some((v) => v === null)) bad('campaignObjective', 'A paid item needs objective, daily budget, duration and total spend');
      else if ((it.dailyBudget as number) * (it.durationDays as number) !== it.totalSuggestedSpend) {
        bad('totalSuggestedSpend', 'Total spend must equal daily budget x duration');
      }
    } else {
      if (it.contentType === 'PAID_AD') bad('contentType', 'An organic item cannot be a PAID_AD');
      if (paidFields.some((v) => v !== null)) bad('campaignObjective', 'An organic item cannot carry campaign fields');
    }
    if (it.contentType === 'INSTAGRAM_REEL' && it.channel !== 'INSTAGRAM') bad('channel', 'An Instagram reel belongs on Instagram');
    if (it.contentType === 'FACEBOOK_CAROUSEL' && it.channel !== 'FACEBOOK') bad('channel', 'A Facebook carousel belongs on Facebook');
  })
  .transform((it) => ({
    ...it,
    /** Derived here, never trusted from the AI */
    publishMode: (it.classification === 'PAID'
      ? 'PAID_PLANNING_ONLY'
      : it.channel === 'INSTAGRAM'
        ? 'PLANNED_MANUAL_ONLY'
        : 'FACEBOOK_ORGANIC') as (typeof PUBLISH_MODES)[number],
  }));

export type PlannerPlanItem = z.output<typeof planItemSchema>;

/** The whole plan as the provider returns it */
export const monthlyPlanSchema = z
  .object({
    strategySummary: text('Strategy summary', 1500),
    paidSharePercent: z.number().min(0).max(100),
    items: z.array(planItemSchema).min(1, 'A plan needs at least one item').max(MAX_PLAN_ITEMS),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    plan.items.forEach((it, i) => {
      if (seen.has(it.itemKey)) ctx.addIssue({ code: 'custom', path: ['items', i, 'itemKey'], message: `Duplicate itemKey ${it.itemKey}` });
      seen.add(it.itemKey);
    });
  });

export type MonthlyPlan = z.output<typeof monthlyPlanSchema>;

/** Wire (provider-facing) version of the schema, as strict JSON Schema, for structured-output APIs such as OpenAI */
export function monthlyPlanJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(monthlyPlanSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}

export interface PlanValidation {
  ok: boolean;
  plan?: MonthlyPlan;
  issues: string[];
}

/**
 * Validates a provider's answer for one draft: the shape, then the month (every date inside it) and the media
 * (only approved assets of this project). Never repairs or fills anything in: a bad answer is a failure.
 */
export function validatePlanForDraft(
  raw: unknown,
  ctx: { month: number; year: number; approvedMediaIds: Set<string> }
): PlanValidation {
  const parsed = monthlyPlanSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'plan'}: ${i.message}`) };
  }
  const issues: string[] = [];
  const prefix = `${ctx.year}-${String(ctx.month).padStart(2, '0')}-`;
  parsed.data.items.forEach((it) => {
    if (!it.scheduledDate.startsWith(prefix)) issues.push(`${it.itemKey}: ${it.scheduledDate} is outside ${prefix.slice(0, 7)}`);
    // A paid run must finish inside the draft month, or part of its spend would fall in a month whose budget was not approved
    if (it.classification === 'PAID' && it.durationDays) {
      const [y, m, d] = it.scheduledDate.split('-').map(Number);
      const last = new Date(Date.UTC(y, m - 1, d + it.durationDays - 1));
      if (last.getUTCFullYear() !== ctx.year || last.getUTCMonth() + 1 !== ctx.month) {
        issues.push(`${it.itemKey}: a ${it.durationDays}-day run from ${it.scheduledDate} ends after the month, so part of its spend is outside this month's budget`);
      }
    }
    if (it.suggestedMediaId && !ctx.approvedMediaIds.has(it.suggestedMediaId.toLowerCase())) {
      issues.push(`${it.itemKey}: suggested media is not an approved asset of this property`);
    }
  });
  return issues.length ? { ok: false, issues } : { ok: true, plan: parsed.data, issues: [] };
}
