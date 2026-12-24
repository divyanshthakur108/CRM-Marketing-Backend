/**
 * Editing ONE item of a generated plan.
 *
 * A person may change the wording, timing, format (within what the item's channel supports), media and, for paid items,
 * the campaign numbers. They may NOT change what kind of item it is (its key, channel or organic/paid class), so an edit can
 * never turn an Instagram item into something RealCRM publishes, or an organic post into a paid ad. The delivery mode is derived
 * by the server from those fixed fields, never sent by the client. A paid item's total spend is always recomputed here
 * (daily budget x days), never accepted from the client.
 *
 * This file only merges and checks one item in isolation (field-level errors for the form). The service then re-runs the whole
 * plan through the same validation as generation: schema, month, approved media, budget and the fact check.
 */
import { z } from 'zod';
import { PLANNER_CONTENT_TYPES, PLANNER_OBJECTIVES, MAX_HASHTAGS, MAX_CAMPAIGN_DAYS, isRealDate, planItemSchema } from './planSchema.js';
import { hasTwoDecimals } from './budgetAllocation.js';

export const EDITABLE_FIELDS = [
  'topic', 'contentType', 'scheduledDate', 'scheduledTime', 'contentIdea', 'creativeBrief', 'headline', 'caption', 'hashtags',
  'suggestedMediaId', 'budgetSharePercent', 'campaignObjective', 'dailyBudget', 'durationDays',
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
const PAID_ONLY: EditableField[] = ['campaignObjective', 'dailyBudget', 'durationDays'];

/** Only the editable fields; anything else (itemKey, channel, classification, publishMode, totalSuggestedSpend...) is refused */
export const editItemInput = z
  .object({
    topic: z.string().max(400),
    contentType: z.enum(PLANNER_CONTENT_TYPES),
    scheduledDate: z.string().max(10),
    scheduledTime: z.string().max(5),
    contentIdea: z.string().max(4000),
    creativeBrief: z.string().max(6000),
    headline: z.string().max(600),
    caption: z.string().max(10000),
    hashtags: z.array(z.string().max(80)).max(MAX_HASHTAGS + 10),
    suggestedMediaId: z.string().max(40).nullable(),
    budgetSharePercent: z.number(),
    campaignObjective: z.enum(PLANNER_OBJECTIVES),
    dailyBudget: z.number(),
    durationDays: z.number(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
export type EditItemInput = z.infer<typeof editItemInput>;

/** Formats an item may be switched to, by channel and class. Mirrors the plan schema's rules. */
export function allowedContentTypes(item: { channel: string; classification: string }): string[] {
  if (item.classification === 'PAID') return ['PAID_AD'];
  return item.channel === 'INSTAGRAM' ? ['POST_4x5', 'REEL_9x16', 'CAROUSEL', 'INSTAGRAM_REEL'] : ['POST_4x5', 'REEL_9x16', 'CAROUSEL', 'FACEBOOK_CAROUSEL'];
}

export type FieldErrors = Record<string, string>;
type RawItem = Record<string, unknown>;

export type EditResult = { ok: true; item: RawItem; changed: EditableField[] } | { ok: false; fieldErrors: FieldErrors };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Applies a patch to an item (given WITHOUT publishMode) and checks the result on its own.
 * Returns the merged item, which fields really changed, or the errors keyed by field name.
 */
export function applyItemEdit(
  current: RawItem,
  patch: EditItemInput,
  ctx: { month: number; year: number; approvedMediaIds: Set<string> }
): EditResult {
  const fieldErrors: FieldErrors = {};
  const paid = current.classification === 'PAID';

  for (const f of PAID_ONLY) if (patch[f] !== undefined && !paid) fieldErrors[f] = 'This only applies to paid ads.';
  if (patch.budgetSharePercent !== undefined && paid) fieldErrors.budgetSharePercent = 'A paid ad uses its daily budget, not a content budget share.';
  if (patch.contentType !== undefined && !allowedContentTypes(current as { channel: string; classification: string }).includes(patch.contentType)) {
    fieldErrors.contentType = current.channel === 'INSTAGRAM' && !paid ? 'That format is not available for an Instagram item.' : paid ? 'A paid ad stays a paid ad.' : 'That format is not available for a Facebook item.';
  }
  if (patch.scheduledDate !== undefined && !isRealDate(patch.scheduledDate)) fieldErrors.scheduledDate = 'Use a real day, written YYYY-MM-DD.';
  if (patch.budgetSharePercent !== undefined && !(patch.budgetSharePercent >= 0 && patch.budgetSharePercent <= 100 && hasTwoDecimals(patch.budgetSharePercent))) {
    fieldErrors.budgetSharePercent = 'Enter 0 to 100, with at most two decimals.';
  }
  if (patch.dailyBudget !== undefined && !(Number.isInteger(patch.dailyBudget) && patch.dailyBudget >= 1 && patch.dailyBudget <= 1_000_000)) fieldErrors.dailyBudget = 'Enter a whole number of rupees, at least 1.';
  if (patch.durationDays !== undefined && !(Number.isInteger(patch.durationDays) && patch.durationDays >= 1 && patch.durationDays <= MAX_CAMPAIGN_DAYS)) fieldErrors.durationDays = `Enter a whole number of days from 1 to ${MAX_CAMPAIGN_DAYS}.`;
  if (Object.keys(fieldErrors).length) return { ok: false, fieldErrors };

  const next: RawItem = { ...current };
  const changed: EditableField[] = [];
  for (const f of EDITABLE_FIELDS) {
    const v = patch[f];
    if (v === undefined) continue;
    const value = typeof v === 'string' && f !== 'suggestedMediaId' ? v.trim() : v;
    if (!same(current[f], value)) {
      next[f] = value;
      changed.push(f);
    }
  }
  // Total spend always follows the daily budget and the number of days
  if (paid && (changed.includes('dailyBudget') || changed.includes('durationDays'))) {
    next.totalSuggestedSpend = (next.dailyBudget as number) * (next.durationDays as number);
  }

  // The same strict schema the AI's answer must pass
  const parsed = planItemSchema.safeParse(next);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? 'item');
      if (!fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    // total spend is not a field the person types
    if (fieldErrors.totalSuggestedSpend && !fieldErrors.dailyBudget) fieldErrors.dailyBudget = fieldErrors.totalSuggestedSpend;
    delete fieldErrors.totalSuggestedSpend;
    return { ok: false, fieldErrors };
  }

  // Month and media, field by field (the service re-checks the whole plan afterwards)
  const prefix = `${ctx.year}-${String(ctx.month).padStart(2, '0')}-`;
  const date = next.scheduledDate as string;
  if (!date.startsWith(prefix)) fieldErrors.scheduledDate = `The date must be inside ${prefix.slice(0, 7)}.`;
  else if (paid) {
    const [y, m, d] = date.split('-').map(Number);
    const last = new Date(Date.UTC(y, m - 1, d + (next.durationDays as number) - 1));
    if (last.getUTCFullYear() !== ctx.year || last.getUTCMonth() + 1 !== ctx.month) fieldErrors.durationDays = 'The campaign must end inside the month: shorten it or start it earlier.';
  }
  const media = next.suggestedMediaId as string | null;
  if (media && !ctx.approvedMediaIds.has(media.toLowerCase())) fieldErrors.suggestedMediaId = 'That is not an approved media asset of this property.';
  if (Object.keys(fieldErrors).length) return { ok: false, fieldErrors };

  return { ok: true, item: withoutDerived(parsed.data as unknown as RawItem), changed };
}

/** The item as stored (with the server-derived publishMode) back to what the schema accepts as input */
export const withoutDerived = (item: RawItem): RawItem => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { publishMode: _ignored, ...rest } = item;
  return rest;
};
