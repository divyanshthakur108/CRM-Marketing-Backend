import { Schema, model, Document, Types } from 'mongoose';

export type PlanItemType =
  | 'POST_4x5'
  | 'REEL_9x16'
  | 'CAROUSEL'
  | 'PAID_AD'
  | 'INSTAGRAM_REEL'
  | 'FACEBOOK_CAROUSEL'
  | 'LINKEDIN_POST'
  | 'WHATSAPP_BROADCAST'
  | 'YOUTUBE_SHORTS'
  | 'PRINT_FLYER';

export type PlanItemChannel =
  | 'INSTAGRAM'
  | 'FACEBOOK'
  | 'BOTH'
  | 'LINKEDIN'
  | 'WHATSAPP'
  | 'YOUTUBE';

export type ApprovalStatus =
  | 'DRAFT'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'CHANGES_REQUESTED';

export type PublishStatus =
  | 'UNSCHEDULED'
  | 'SCHEDULED'
  | 'PUBLISHING'
  | 'PUBLISHED'
  | 'FAILED'
  | 'PAUSED'
  | 'CANCELLED';

/** Facebook Reel attached to a calendar item. The video is a secure media id, never a file path. */
export interface IPlanItemReel {
  mediaId?: Types.ObjectId;
  mediaKey?: string;
  mediaTitle?: string;
  caption?: string;
  hashtags?: string[];
  aiGenerated?: boolean;
  /** Destination Facebook Page, copied from the client's own connection when the Reel is attached */
  pageId?: string;
  /** Set only when an approver approves exactly this content; cleared by any change */
  approvedHash?: string;
  approvedAt?: Date;
  approvedBy?: Types.ObjectId;
  publicationId?: Types.ObjectId;
  lastError?: string;
  lastErrorCode?: number;
  /** Facebook did not confirm the result: check the Page before sending again */
  uncertain?: boolean;
  claimedAt?: Date;
  attempts?: number;
    people?: Partial<Record<`${'created' | 'submitted' | 'approved' | 'rejected' | 'scheduled' | 'published'}By`, { userId?: string; name: string; at: Date }>>;
  /** Short history of what the publishing worker did with this item (newest last, capped) */
  log?: Array<{ at: Date; event: string; detail?: string }>;
}

export interface IPlanItem extends Document {
  organizationId: Types.ObjectId;
  planId: Types.ObjectId;
  projectId: Types.ObjectId;
  projectName?: string;
  title: string;
  type: PlanItemType;
  channel: PlanItemChannel;
  scheduledDate: Date;
  scheduledTime: string;
  scheduledAt?: Date;
  timezone: string;
  version: number;
  isPaid: boolean;
  proposedBudget?: number;
  topic: string;
  creativeBrief: string;
  copySnippet?: string;
  previewUrl?: string;
  targetAudience?: string;
  ctaText?: string;
  approvalStatus: ApprovalStatus;
  publishStatus: PublishStatus;
  creativeId?: Types.ObjectId;
  externalPostId?: string;
  reel?: IPlanItemReel;
  createdAt: Date;
  updatedAt: Date;
}

const planItemSchema = new Schema<IPlanItem>(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    planId: {
      type: Schema.Types.ObjectId,
      ref: 'Plan',
      required: true,
      index: true,
    },
    projectId: {
      type: Schema.Types.ObjectId,
      ref: 'Project',
      required: true,
      index: true,
    },
    projectName: {
      type: String,
      default: '',
    },
    title: {
      type: String,
      default: '',
    },
    type: {
      type: String,
      enum: [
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
      ],
      required: true,
    },
    channel: {
      type: String,
      enum: ['INSTAGRAM', 'FACEBOOK', 'BOTH', 'LINKEDIN', 'WHATSAPP', 'YOUTUBE'],
      default: 'BOTH',
    },
    scheduledDate: {
      type: Date,
      required: true,
      index: true,
    },
    scheduledTime: {
      type: String,
      required: true,
      default: '18:00',
    },
    scheduledAt: {
      type: Date,
    },
    timezone: {
      type: String,
      default: 'Asia/Kolkata',
    },
    version: {
      type: Number,
      default: 1,
    },
    isPaid: {
      type: Boolean,
      default: false,
    },
    proposedBudget: {
      type: Number,
      default: 0,
    },
    topic: {
      type: String,
      required: true,
    },
    creativeBrief: {
      type: String,
      required: true,
    },
    copySnippet: {
      type: String,
      default: '',
    },
    previewUrl: {
      type: String,
      default: '',
    },
    targetAudience: {
      type: String,
      default: '',
    },
    ctaText: {
      type: String,
      default: '',
    },
    approvalStatus: {
      type: String,
      enum: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED'],
      default: 'DRAFT',
      index: true,
    },
    publishStatus: {
      type: String,
      enum: ['UNSCHEDULED', 'SCHEDULED', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'PAUSED', 'CANCELLED'],
      default: 'UNSCHEDULED',
      index: true,
    },
    creativeId: {
      type: Schema.Types.ObjectId,
      ref: 'Creative',
      index: true,
    },
    externalPostId: {
      type: String,
      trim: true,
    },
    reel: {
      mediaId: { type: Schema.Types.ObjectId },
      mediaKey: { type: String, select: false },
      mediaTitle: { type: String },
      caption: { type: String, maxlength: 2200 },
      hashtags: { type: [String], default: undefined },
      aiGenerated: { type: Boolean },
      pageId: { type: String },
      approvedHash: { type: String, select: false },
      approvedAt: { type: Date },
      approvedBy: { type: Schema.Types.ObjectId },
      publicationId: { type: Schema.Types.ObjectId, ref: 'ReelPublication' },
      lastError: { type: String },
      lastErrorCode: { type: Number },
      uncertain: { type: Boolean },
      claimedAt: { type: Date },
      attempts: { type: Number },
      // who created, submitted, approved, scheduled and published it: { createdBy: { userId, name, at }, ... }
      people: { type: Schema.Types.Mixed },
      log: {
        type: [{ _id: false, at: { type: Date }, event: { type: String }, detail: { type: String, maxlength: 400 } }],
        default: undefined,
      },
    },
  },
  {
    timestamps: true,
  }
);

planItemSchema.index({ organizationId: 1, scheduledDate: 1 });
planItemSchema.index({ organizationId: 1, publishStatus: 1 });
planItemSchema.index({ organizationId: 1, approvalStatus: 1 });

export const PlanItem = model<IPlanItem>('PlanItem', planItemSchema);
