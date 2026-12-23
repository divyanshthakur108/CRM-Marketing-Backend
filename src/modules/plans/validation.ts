import { z } from 'zod';
import { isValidTimeOfDay, isValidTimeZone } from '../../utils/zonedTime.js';

const timeOfDay = z.string().refine(isValidTimeOfDay, 'Time must look like HH:mm (24-hour)');
const timeZone = z.string().refine(isValidTimeZone, 'Unknown time zone');

export const planItemTypeEnum = z.enum([
  'POST_4x5',
  'REEL_9x16',
  'CAROUSEL',
  'PAID_AD',
  'INSTAGRAM_REEL',
  'FACEBOOK_CAROUSEL',
  'LINKEDIN_POST',
  'WHATSAPP_BROADCAST',
  'YOUTUBE_SHORTS',
  'PRINT_FLYER',
  'OTHER_ACTIVITY',
]);

export const planItemChannelEnum = z.enum([
  'INSTAGRAM',
  'FACEBOOK',
  'BOTH',
  'LINKEDIN',
  'WHATSAPP',
  'YOUTUBE',
  'OTHER',
]);

export const generatePlanSchema = z.object({
  month: z.union([z.number(), z.string()]),
  year: z.number().optional(),
  projectId: z.string().optional(),
  overrideExisting: z.boolean().optional().default(false),
  cycleName: z.string().optional(),
});

const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date (YYYY-MM-DD)');

/**
 * Adding an item by hand. The status is never part of the request: a new item always starts as a Draft that
 * nobody has approved, and nothing here can publish, schedule a Reel to Facebook, or create an ad campaign.
 */
export const createPlanItemSchema = z
  .object({
    /** Optional: the month's plan is found (or created) from the date */
    planId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid plan').optional(),
    projectId: z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a project'),
    projectName: z.string().optional(),
    title: z.string().trim().min(1, 'Title is required').max(160),
    type: planItemTypeEnum,
    channel: planItemChannelEnum.optional(),
    scheduledDate: calendarDate,
    scheduledTime: timeOfDay.default('18:00'),
    timezone: timeZone.default('Asia/Kolkata'),
    isPaid: z.boolean().optional(),
    proposedBudget: z.number().min(0).max(100_000_000).optional(),
    /** Defaults to the title */
    topic: z.string().trim().max(200).optional(),
    /** The description. Defaults to the title. */
    creativeBrief: z.string().trim().max(4000).optional(),
    copySnippet: z.string().max(2200).optional().default(''),
    previewUrl: z.string().max(2000).optional().default(''),
    targetAudience: z.string().max(400).optional().default(''),
    ctaText: z.string().max(120).optional().default(''),
    endDate: calendarDate.optional(),
    activityType: z.string().trim().max(80).optional(),
  })
  .superRefine((v, ctx) => {
    const bad = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (v.endDate && v.endDate < v.scheduledDate) bad('endDate', 'The end date cannot be before the start date');
    if (v.type === 'PAID_AD') {
      if (v.isPaid === false) bad('isPaid', 'An advertisement is a paid item');
      if (!v.proposedBudget || v.proposedBudget <= 0) bad('proposedBudget', 'Enter the planned daily budget for this advertisement');
      if (v.channel && !['FACEBOOK', 'INSTAGRAM', 'BOTH'].includes(v.channel)) bad('channel', 'Advertisements run on Facebook or Instagram');
    } else {
      if (v.endDate) bad('endDate', 'An end date is only for advertisements');
      if (v.isPaid) bad('isPaid', 'Only an advertisement is a paid item');
      if (v.proposedBudget) bad('proposedBudget', 'A budget is only for advertisements');
    }
    if (v.type === 'OTHER_ACTIVITY') {
      if (v.channel && v.channel !== 'OTHER') bad('channel', 'This activity is not published on a platform');
    } else {
      if (v.channel === 'OTHER') bad('channel', 'Choose a platform');
      if (v.activityType) bad('activityType', 'An activity type is only for other marketing activities');
    }
  });

/**
 * Planning notes typed on the Calendar (company, campaign, budget, duration and the headline). They are saved on the
 * item only: not sent to Meta, not spent, and not part of what an approver signs off. An empty text clears the note.
 * The other two post-copy fields reuse what the item already had: Primary Text = `copySnippet`, Description = `creativeBrief`.
 */
const planningNotes = {
  companyName: z.string().trim().max(120, 'Company name can be at most 120 characters').optional(),
  campaignName: z.string().trim().max(120, 'Campaign name can be at most 120 characters').optional(),
  budget: z.number({ error: 'Enter the budget as a number' }).min(0, 'Budget cannot be negative').max(100_000_000, 'Budget is too large').nullable().optional(),
  durationDays: z.number({ error: 'Enter the duration as a number of days' }).int('Duration must be a whole number of days').min(1, 'Duration must be at least 1 day').max(365, 'Duration can be at most 365 days').nullable().optional(),
  headline: z.string().trim().max(120, 'Headline can be at most 120 characters').optional(),
};

export const updatePlanItemSchema = z.object({
  ...planningNotes,
  title: z.string().optional(),
  type: planItemTypeEnum.optional(),
  channel: planItemChannelEnum.optional(),
  scheduledDate: z.string().optional(),
  scheduledTime: timeOfDay.optional(),
  timezone: timeZone.optional(),
  isPaid: z.boolean().optional(),
  proposedBudget: z.number().min(0).optional(),
  topic: z.string().optional(),
  creativeBrief: z.string().optional(),
  copySnippet: z.string().optional(),
  previewUrl: z.string().optional(),
  targetAudience: z.string().optional(),
  ctaText: z.string().optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  activityType: z.string().trim().max(80).optional(),
  // approvalStatus and publishStatus are deliberately NOT accepted here: they change only through the
  // Approvals decision and the pause / resume / cancel actions, never by editing the item.
  version: z.number().optional(), // Optimistic locking
});

/** Used only by server code (pause / resume / cancel); never parsed from a request */
export type UpdatePlanItemInternal = UpdatePlanItemInput & {
  approvalStatus?: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';
  publishStatus?: 'UNSCHEDULED' | 'SCHEDULED' | 'PUBLISHING' | 'PUBLISHED' | 'FAILED' | 'PAUSED' | 'CANCELLED';
};

export const planItemReelSchema = z.object({
  mediaId: z.string().length(24, 'Choose a video'),
  caption: z.string().trim().min(1, 'Write a caption').max(2200),
  hashtags: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  aiGenerated: z.boolean().default(true),
});
export type PlanItemReelInput = z.infer<typeof planItemReelSchema>;

export const publishingTypeSchema = z.enum(['ORGANIC', 'PAID_AD', 'ORGANIC_AND_PAID']);
/** Only ids are accepted here; everything else about the ad is read back from Meta when saving */
export const adMappingInputSchema = z
  .object({
    campaignId: z.string().regex(/^\d{5,25}$/, 'Choose a campaign'),
    adSetId: z.string().regex(/^\d{5,25}$/, 'Choose an ad set'),
    adId: z.string().regex(/^\d{5,25}$/, 'Choose an ad'),
  })
  .strict();
export type AdMappingInput = z.infer<typeof adMappingInputSchema>;

export const setAdMappingSchema = z
  .object({ publishingType: publishingTypeSchema, adMapping: adMappingInputSchema.optional() })
  .strict()
  .superRefine((v, ctx) => {
    if (v.publishingType !== 'ORGANIC' && !v.adMapping) ctx.addIssue({ code: 'custom', path: ['adMapping'], message: 'Choose the campaign, ad set and ad for a paid ad' });
    if (v.publishingType === 'ORGANIC' && v.adMapping) ctx.addIssue({ code: 'custom', path: ['adMapping'], message: 'An organic-only Reel has no ad link' });
  });

/** "Schedule to Facebook" from Creative Lab / Video Studio: an existing generated video becomes a calendar item */
export const scheduleReelSchema = planItemReelSchema.extend({
  projectId: z.string().length(24, 'Choose a project'),
  title: z.string().trim().max(160).optional(),
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date'),
  scheduledTime: timeOfDay.default('18:00'),
  timezone: timeZone.default('Asia/Kolkata'),
  // planning notes: saved on the item, not sent to Meta and not part of what an approver signs off
  ctaText: z.string().trim().max(60, 'Call to action can be at most 60 characters').optional(),
  landingUrl: z
    .string()
    .trim()
    .max(500, 'Link is too long')
    .refine((u) => u === '' || /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u), 'Enter a full link starting with http:// or https://')
    .optional(),
  assignedAgentId: z.string().length(24, 'Choose a team member from the list').optional(),
  ...planningNotes,
  /** Primary Text (the item's existing `copySnippet`) and Description (its existing `creativeBrief`) */
  copySnippet: z.string().trim().max(2200, 'Primary text can be at most 2,200 characters').optional(),
  creativeBrief: z.string().trim().max(4000, 'Description can be at most 4,000 characters').optional(),
  publishingType: publishingTypeSchema.optional(),
  adMapping: adMappingInputSchema.optional(),
}).superRefine((v, ctx) => {
  if (v.publishingType && v.publishingType !== 'ORGANIC' && !v.adMapping) ctx.addIssue({ code: 'custom', path: ['adMapping'], message: 'Choose the campaign, ad set and ad for a paid ad' });
  if ((!v.publishingType || v.publishingType === 'ORGANIC') && v.adMapping) ctx.addIssue({ code: 'custom', path: ['adMapping'], message: 'An organic-only Reel has no ad link' });
});
export type ScheduleReelInput = z.infer<typeof scheduleReelSchema>;

/** Recovery of a failed Reel: a new day and time is always chosen, and fresh approval is always required */
export const recoverReelSchema = z.object({
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date'),
  scheduledTime: timeOfDay.default('18:00'),
  timezone: timeZone.default('Asia/Kolkata'),
});
export type RecoverReelInput = z.infer<typeof recoverReelSchema>;

export const reschedulePlanItemSchema = z.object({
  scheduledDate: z.string().min(1, 'Scheduled date is required'),
  scheduledTime: timeOfDay.optional(),
  timezone: timeZone.optional().default('Asia/Kolkata'),
  version: z.number().optional(),
});

export const approvePlanSchema = z.object({
  comments: z.string().optional().default('Plan approved.'),
});

export const requestChangesSchema = z.object({
  comments: z.string().min(1, 'Feedback comments are required when requesting changes'),
});

export type GeneratePlanInput = z.infer<typeof generatePlanSchema>;
export type CreatePlanItemInput = z.infer<typeof createPlanItemSchema>;
export type UpdatePlanItemInput = z.infer<typeof updatePlanItemSchema>;
export type ReschedulePlanItemInput = z.infer<typeof reschedulePlanItemSchema>;
export type ApprovePlanInput = z.infer<typeof approvePlanSchema>;
export type RequestChangesInput = z.infer<typeof requestChangesSchema>;
