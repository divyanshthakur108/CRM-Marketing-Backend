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
]);

export const planItemChannelEnum = z.enum([
  'INSTAGRAM',
  'FACEBOOK',
  'BOTH',
  'LINKEDIN',
  'WHATSAPP',
  'YOUTUBE',
]);

export const generatePlanSchema = z.object({
  month: z.union([z.number(), z.string()]),
  year: z.number().optional(),
  projectId: z.string().optional(),
  overrideExisting: z.boolean().optional().default(false),
  cycleName: z.string().optional(),
});

export const createPlanItemSchema = z.object({
  planId: z.string().min(1, 'Plan ID is required'),
  projectId: z.string().min(1, 'Project ID is required'),
  projectName: z.string().optional(),
  title: z.string().min(1, 'Title is required'),
  type: planItemTypeEnum,
  channel: planItemChannelEnum.default('BOTH'),
  scheduledDate: z.string().min(1, 'Scheduled date is required'),
  scheduledTime: timeOfDay.default('18:00'),
  timezone: timeZone.default('Asia/Kolkata'),
  isPaid: z.boolean().default(false),
  proposedBudget: z.number().min(0).default(0),
  topic: z.string().min(1, 'Topic is required'),
  creativeBrief: z.string().min(1, 'Creative brief is required'),
  copySnippet: z.string().optional().default(''),
  previewUrl: z.string().optional().default(''),
  targetAudience: z.string().optional().default(''),
  ctaText: z.string().optional().default(''),
});

export const updatePlanItemSchema = z.object({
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

/** "Schedule to Facebook" from Creative Lab / Video Studio: an existing generated video becomes a calendar item */
export const scheduleReelSchema = planItemReelSchema.extend({
  projectId: z.string().length(24, 'Choose a project'),
  title: z.string().trim().max(160).optional(),
  scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date'),
  scheduledTime: timeOfDay.default('18:00'),
  timezone: timeZone.default('Asia/Kolkata'),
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
