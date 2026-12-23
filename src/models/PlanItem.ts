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
  | 'PRINT_FLYER'
  /** A marketing activity that is not a post or an ad (site visit, event, print run...). Never published anywhere. */
  | 'OTHER_ACTIVITY';

export type PlanItemChannel =
  | 'INSTAGRAM'
  | 'FACEBOOK'
  | 'BOTH'
  | 'LINKEDIN'
  | 'WHATSAPP'
  | 'YOUTUBE'
  | 'OTHER';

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

/**
 * A single photo for a Facebook feed post. The photo is a secure media id, never a file path or URL.
 * `postedMediaId` is the file that is actually sent: the original itself for ACTUAL and non-AI ENHANCED photos,
 * or a badged COPY for ILLUSTRATIVE and AI-ENHANCED ones (the original is kept and linked).
 */
export interface IPlanItemPhoto {
  /** The image the person chose from the media library */
  mediaId?: Types.ObjectId;
  /** The file that is sent to Facebook (same as mediaId unless a badged copy was made) */
  postedMediaId?: Types.ObjectId;
  postedMediaKey?: string;
  /** SHA-256 of the exact bytes that are sent; checked again just before sending */
  sha256?: string;
  /** The linked original (required for ENHANCED) */
  originalMediaId?: Types.ObjectId;
  /** The person's caption without the label note */
  caption?: string;
  /** Chosen by a person; there is no default */
  assetLabel?: 'ACTUAL' | 'ENHANCED' | 'ILLUSTRATIVE';
  aiAssisted?: boolean;
  badge?: 'AI-enhanced' | 'Illustrative';
  labelConfirmedBy?: Types.ObjectId;
  labelConfirmedAt?: Date;
  altText?: string;
  pageId?: string;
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
  /** Where the item should send people (planning note only: not part of what is approved or sent to Meta) */
  landingUrl?: string;
  /** Planning notes typed on the Calendar. Saved on the item only: never sent to Meta, never spent, not part of what an approver signs off. */
  companyName?: string;
  campaignName?: string;
  /** Planned amount in the account currency. A note: it does not create, fund or change any ad. */
  budget?: number;
  /** How many days the campaign is planned to run */
  durationDays?: number;
  /** Headline of the post copy. (Primary text is `copySnippet` and description is `creativeBrief`, which already existed.) */
  headline?: string;
  /** How the item is delivered. Unset or ORGANIC = a normal Page post. PAID_AD = delivered only as an existing ad. */
  publishingType?: 'ORGANIC' | 'PAID_AD' | 'ORGANIC_AND_PAID';
  /** The existing Meta ad this item is linked to. A link only: it creates, changes and activates nothing. */
  adMapping?: {
    adAccountId: string;
    campaignId: string;
    adSetId: string;
    adId: string;
    objective?: string;
    /** What Meta said when the link was saved (names, status, budget, placements, audience) */
    snapshot: Record<string, unknown>;
    linkedAt: Date;
    linkedBy?: Types.ObjectId;
  };
  /** The team member looking after this item (planning note only) */
  assignedTo?: { userId: Types.ObjectId; name: string };
  /** Last day of a planned ad run (YYYY-MM-DD, in the item's time zone). Planning only: it creates no campaign. */
  endDate?: string;
  /** What kind of OTHER_ACTIVITY this is, in the person's own words */
  activityType?: string;
  /** Added by a person on the calendar (not drafted by the plan generator) */
  manual?: boolean;
  createdBy?: Types.ObjectId;
  approvalStatus: ApprovalStatus;
  publishStatus: PublishStatus;
  creativeId?: Types.ObjectId;
  externalPostId?: string;
  reel?: IPlanItemReel;
  photo?: IPlanItemPhoto;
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
        'OTHER_ACTIVITY',
      ],
      required: true,
    },
    channel: {
      type: String,
      enum: ['INSTAGRAM', 'FACEBOOK', 'BOTH', 'LINKEDIN', 'WHATSAPP', 'YOUTUBE', 'OTHER'],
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
    landingUrl: { type: String, maxlength: 500 },
    companyName: { type: String, maxlength: 120 },
    campaignName: { type: String, maxlength: 120 },
    budget: { type: Number, min: 0, max: 100_000_000 },
    durationDays: { type: Number, min: 1, max: 365 },
    headline: { type: String, maxlength: 120 },
    publishingType: { type: String, enum: ['ORGANIC', 'PAID_AD', 'ORGANIC_AND_PAID'] },
    adMapping: {
      type: new Schema(
        {
          adAccountId: { type: String, required: true },
          campaignId: { type: String, required: true },
          adSetId: { type: String, required: true },
          adId: { type: String, required: true },
          objective: { type: String },
          snapshot: { type: Schema.Types.Mixed, required: true },
          linkedAt: { type: Date, required: true },
          linkedBy: { type: Schema.Types.ObjectId },
        },
        { _id: false }
      ),
      default: undefined,
    },
    assignedTo: {
      type: new Schema({ userId: { type: Schema.Types.ObjectId, ref: 'User', required: true }, name: { type: String, maxlength: 160 } }, { _id: false }),
      default: undefined,
    },
    endDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    activityType: { type: String, maxlength: 80 },
    manual: { type: Boolean, default: undefined },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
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
    photo: {
      mediaId: { type: Schema.Types.ObjectId },
      postedMediaId: { type: Schema.Types.ObjectId },
      postedMediaKey: { type: String, select: false },
      sha256: { type: String, select: false },
      originalMediaId: { type: Schema.Types.ObjectId },
      caption: { type: String, maxlength: 2000 },
      assetLabel: { type: String, enum: ['ACTUAL', 'ENHANCED', 'ILLUSTRATIVE'] },
      aiAssisted: { type: Boolean },
      badge: { type: String, enum: ['AI-enhanced', 'Illustrative'] },
      labelConfirmedBy: { type: Schema.Types.ObjectId },
      labelConfirmedAt: { type: Date },
      altText: { type: String, maxlength: 400 },
      pageId: { type: String },
      approvedHash: { type: String, select: false },
      approvedAt: { type: Date },
      approvedBy: { type: Schema.Types.ObjectId },
      publicationId: { type: Schema.Types.ObjectId, ref: 'FeedPublication' },
      lastError: { type: String },
      lastErrorCode: { type: Number },
      uncertain: { type: Boolean },
      claimedAt: { type: Date },
      attempts: { type: Number },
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
