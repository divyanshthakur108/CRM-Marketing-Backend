import { Schema, model, Document, Types } from 'mongoose';

/**
 * A draft AI Monthly Marketing Plan for ONE project and ONE month.
 * It is a staging record: nothing here is on the Calendar. Calendar PlanItems are only created in a later phase, after a person
 * approves the draft.
 *
 * Status:  DRAFT (inputs saved, not generated yet) -> GENERATING -> READY -> APPROVED -> SAVED (on the Calendar).
 *          DISCARDED frees the project and month for a new draft. Only DRAFT or READY can be discarded; APPROVED, GENERATING and SAVED are protected.
 * (DRAFT is added to the five agreed statuses so a draft that has not been generated yet is not shown as "generating".)
 */
export const PLANNER_DRAFT_STATUSES = ['DRAFT', 'GENERATING', 'READY', 'APPROVED', 'SAVED', 'DISCARDED'] as const;
export type PlannerDraftStatus = (typeof PLANNER_DRAFT_STATUSES)[number];

/** Statuses in which the draft still owns its project and month */
export const ACTIVE_DRAFT_STATUSES: PlannerDraftStatus[] = ['DRAFT', 'GENERATING', 'READY', 'APPROVED', 'SAVED'];

export interface IPlannerBudgetAllocation {
  totalBudget: number;
  organicContent: number;
  paidFacebookAds: number;
  organicBasisPoints: number;
  paidBasisPoints: number;
  source: 'USER' | 'AI_PROPOSED';
  remainderTo: 'ORGANIC';
}

export interface IPlannerPreferences {
  organicPostsPerWeek?: number;
  paidCampaignCount?: number;
  languages?: Array<'English' | 'Hindi' | 'Hinglish'>;
  notes?: string;
}

export interface IPlannerDraft extends Document {
  organizationId: Types.ObjectId;
  projectId: Types.ObjectId;
  month: number;
  year: number;
  /** Combined content production + paid Facebook Ads, whole rupees */
  totalMonthlyBudget: number;
  currency: 'INR';
  /** Proposed split. Absent until the person or the AI proposes one. Editable until approval. */
  budgetAllocation?: IPlannerBudgetAllocation;
  preferences: IPlannerPreferences;
  /** The validated plan (see modules/planner/planSchema.ts). Absent until generated. */
  generatedPlan?: Record<string, unknown>;
  ai?: { provider?: string; model?: string };
  promptVersion?: string;
  factCheckReport?: Record<string, unknown>;
  /** SHA-256 of the canonical plan. Changes whenever the plan changes; the Calendar save will be keyed on it. */
  contentHash?: string;
  status: PlannerDraftStatus;
  generationError?: string;
  /** While GENERATING: when it started and which run owns it. Only that run may finish it; an old run is reclaimed after a lease. */
  generationStartedAt?: Date;
  /** Items a person has edited by hand since the plan was generated. Cleared when the plan is regenerated. */
  itemEdits?: Array<{ itemKey: string; fields: string[]; editedAt: Date; editedBy: Types.ObjectId }>;
  generationToken?: string;
  approvedBy?: Types.ObjectId;
  approvedAt?: Date;
  /** Set while the draft owns its project and month; removed on discard. Unique, so two live drafts cannot coexist. */
  activeKey?: string;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

/** One live draft per organization + project + month. Other projects (and other months) are independent. */
export const draftIdentity = (orgId: Types.ObjectId | string, projectId: Types.ObjectId | string, year: number, month: number): string =>
  `${String(orgId)}:${String(projectId)}:${year}-${String(month).padStart(2, '0')}`;

const allocationSchema = new Schema<IPlannerBudgetAllocation>(
  {
    totalBudget: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    organicContent: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    paidFacebookAds: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    organicBasisPoints: { type: Number, required: true, min: 0, max: 10000 },
    paidBasisPoints: { type: Number, required: true, min: 0, max: 10000 },
    source: { type: String, enum: ['USER', 'AI_PROPOSED'], required: true },
    remainderTo: { type: String, enum: ['ORGANIC'], default: 'ORGANIC' },
  },
  { _id: false }
);

const preferencesSchema = new Schema<IPlannerPreferences>(
  {
    organicPostsPerWeek: { type: Number, min: 0, max: 14, validate: Number.isInteger },
    paidCampaignCount: { type: Number, min: 0, max: 10, validate: Number.isInteger },
    languages: [{ type: String, enum: ['English', 'Hindi', 'Hinglish'] }],
    notes: { type: String, maxlength: 1000 },
  },
  { _id: false }
);

const plannerDraftSchema = new Schema<IPlannerDraft>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    month: { type: Number, required: true, min: 1, max: 12, validate: Number.isInteger },
    year: { type: Number, required: true, min: 2024, max: 2100, validate: Number.isInteger },
    totalMonthlyBudget: {
      type: Number,
      required: true,
      min: [1, 'The monthly budget must be at least 1'],
      max: 100_000_000_000,
      validate: { validator: Number.isSafeInteger, message: 'The monthly budget must be a whole number of rupees' },
    },
    currency: { type: String, enum: ['INR'], default: 'INR', required: true },
    budgetAllocation: { type: allocationSchema },
    preferences: { type: preferencesSchema, default: () => ({}) },
    generatedPlan: { type: Schema.Types.Mixed },
    ai: { provider: { type: String }, model: { type: String }, _id: false },
    promptVersion: { type: String },
    factCheckReport: { type: Schema.Types.Mixed },
    contentHash: { type: String, match: /^[a-f0-9]{64}$/ },
    status: { type: String, enum: PLANNER_DRAFT_STATUSES, default: 'DRAFT', required: true },
    generationError: { type: String, maxlength: 500 },
    generationStartedAt: { type: Date },
    itemEdits: {
      type: [
        new Schema(
          { itemKey: { type: String, required: true }, fields: { type: [String], default: [] }, editedAt: { type: Date, required: true }, editedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true } },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    generationToken: { type: String },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    activeKey: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

plannerDraftSchema.index({ organizationId: 1, projectId: 1, year: 1, month: 1 });
plannerDraftSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
/** Project-specific monthly identity: at most one live draft per organization + project + month (sparse: discarded drafts have no key) */
plannerDraftSchema.index({ activeKey: 1 }, { unique: true, sparse: true });

export const PlannerDraft = model<IPlannerDraft>('PlannerDraft', plannerDraftSchema);
