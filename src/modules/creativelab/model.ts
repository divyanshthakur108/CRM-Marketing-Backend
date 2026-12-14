import mongoose, { Schema, Document, Types } from 'mongoose';
import type { PhotoCheck } from './quality.js';
import type { FixPlan, ImageKnowledge, NearbyPlace, ProjectBrief, VideoKnowledge } from './knowledge.js';

/**
 * Creative Lab (admin POC): a test project described in plain text, plus the photos and videos
 * uploaded for it. Each file gets a "knowledge card": what the AI understood from it, saved once
 * so later steps (planner, generators) can read text instead of re-watching the media.
 *
 * Test data lives in its OWN database (CREATIVE_LAB_DB, default "realcrm_creative_lab") on the same
 * MongoDB cluster, so it never mixes with the app's real projects and media.
 */

export const CREATIVE_LAB_DB = process.env.CREATIVE_LAB_DB || 'realcrm_creative_lab';
const labDb = mongoose.connection.useDb(CREATIVE_LAB_DB, { useCache: true });

export type BriefStatus = 'PENDING' | 'DONE' | 'FAILED';
export type AssetStatus = 'QUEUED' | 'ANALYZING' | 'DONE' | 'FAILED';
export type AssetKind = 'image' | 'video';

export interface ICreativeLabProject extends Document {
  /** Client workspace that owns this project. Missing on older (legacy) test projects: platform admins only. */
  organizationId?: Types.ObjectId;
  createdBy: Types.ObjectId;
  name: string;
  /** What the tester typed about the project (size, location, price, amenities, ...) */
  infoText: string;
  briefStatus: BriefStatus;
  /** Facts the AI pulled out of infoText (only what was written) */
  brief?: ProjectBrief;
  briefError?: string;
  /** ACTIVE (or missing, on older records) or ARCHIVED: hidden from the lists, nothing deleted */
  status?: 'ACTIVE' | 'ARCHIVED';
  archivedAt?: Date;
  /** Fields typed into the details form. They win over what the AI reads from the text */
  briefOverrides?: Partial<ProjectBrief>;
  /** Project logo / icon uploaded on the page (used on map cards and reels) */
  brand?: { logoKey: string; logoUrl: string; logoThumb?: string; filename: string; mimeType: string; updatedAt: Date };
  /** Nearby places typed on the page: name + time and/or distance, exactly as given */
  places?: NearbyPlace[];
  /** Map cards made from `places` (latest first). AI images must be checked before use. */
  mapCards?: Types.DocumentArray<IMapCard>;
  createdAt: Date;
  updatedAt: Date;
}

export type MapCardStatus = 'NEEDS_CHECK' | 'APPROVED' | 'REJECTED';

export interface IMapCard {
  _id: Types.ObjectId;
  key: string;
  url: string;
  prompt: string;
  variant: number;
  style?: 'flat' | '3d';
  source: 'gemini' | 'cloudflare' | 'upload';
  model?: string;
  status: MapCardStatus;
  createdAt: Date;
}

export interface AnalysisStep {
  name: string;
  ms: number;
}

export interface ICreativeLabAsset extends Document {
  projectId: Types.ObjectId;
  createdBy: Types.ObjectId;
  kind: AssetKind;
  key: string;
  url: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  hasAudio?: boolean;
  /** Small preview image (data URL) for the list */
  previewThumb?: string;
  /** Free checks made on this server: blur, exposure, size, near-duplicate */
  localCheck?: PhotoCheck;
  /** When analysis will be tried again because every AI service was busy */
  retryAt?: Date;
  retryCount?: number;
  status: AssetStatus;
  knowledge?: ImageKnowledge | VideoKnowledge;
  /** Knowledge copied from an identical file analyzed before (no Gemini request used) */
  reusedFromAssetId?: Types.ObjectId;
  aiModel?: string;
  steps: AnalysisStep[];
  error?: string;
  analysisMs?: number;
  startedAt?: Date;
  finishedAt?: Date;
  /** What a photo editor would fix (Gemini, 1 request) */
  fixPlan?: FixPlan;
  /** Cleaned copy (stabilised / straightened / light / sharpened / upscaled). Used by later steps once APPROVED. */
  cleaned?: CleanedVersion;
  createdAt: Date;
  updatedAt: Date;
}

export type CleanStatus = 'QUEUED' | 'WORKING' | 'READY' | 'FAILED' | 'APPROVED' | 'REJECTED';

export interface CleanedVersion {
  status: CleanStatus;
  key?: string;
  url?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  previewThumb?: string;
  fixes?: string[];
  /** Orientation picked by hand on the page (beats the AI's answer) */
  orientationOverride?: 'ok' | 'upside_down' | 'turn_left' | 'turn_right';
  /** 'ai' = made by the paid image model (shown as AI-ENHANCED); absent = basic fixes */
  method?: 'ai';
  costUsd?: number;
  error?: string;
  ms?: number;
  updatedAt?: Date;
}

const projectSchema = new Schema<ICreativeLabProject>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    infoText: { type: String, default: '', maxlength: 8000 },
    briefStatus: { type: String, enum: ['PENDING', 'DONE', 'FAILED'], default: 'PENDING' },
    brief: { type: Schema.Types.Mixed },
    briefError: String,
    status: { type: String, enum: ['ACTIVE', 'ARCHIVED'], default: 'ACTIVE' },
    archivedAt: Date,
    briefOverrides: { type: Schema.Types.Mixed },
    brand: {
      type: new Schema(
        { logoKey: String, logoUrl: String, logoThumb: String, filename: String, mimeType: String, updatedAt: Date },
        { _id: false }
      ),
      default: undefined,
    },
    places: {
      type: [
        new Schema(
          {
            name: { type: String, required: true },
            direction: { type: String, enum: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] },
            time: { type: new Schema({ value: Number, unit: { type: String, enum: ['min', 'hr'] } }, { _id: false }), default: undefined },
            distance: { type: new Schema({ value: Number, unit: { type: String, enum: ['km', 'm'] } }, { _id: false }), default: undefined },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    mapCards: {
      type: [
        new Schema<IMapCard>({
          key: { type: String, required: true },
          url: { type: String, required: true },
          prompt: { type: String, default: '' },
          variant: { type: Number, default: 0 },
          style: { type: String, enum: ['flat', '3d'], default: 'flat' },
          source: { type: String, enum: ['gemini', 'cloudflare', 'upload'], required: true },
          model: String,
          status: { type: String, enum: ['NEEDS_CHECK', 'APPROVED', 'REJECTED'], default: 'NEEDS_CHECK' },
          createdAt: { type: Date, default: Date.now },
        }),
      ],
      default: undefined,
    },
  },
  { timestamps: true }
);
projectSchema.index({ createdAt: -1 });
projectSchema.index({ organizationId: 1, createdAt: -1 });

const stepSchema = new Schema<AnalysisStep>(
  { name: { type: String, required: true }, ms: { type: Number, default: 0 } },
  { _id: false }
);

const assetSchema = new Schema<ICreativeLabAsset>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['image', 'video'], required: true },
    key: { type: String, required: true },
    url: { type: String, required: true },
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    sha256: { type: String, required: true, index: true },
    width: Number,
    height: Number,
    durationSeconds: Number,
    hasAudio: Boolean,
    previewThumb: String,
    localCheck: { type: Schema.Types.Mixed },
    retryAt: { type: Date, index: true },
    retryCount: Number,
    status: { type: String, enum: ['QUEUED', 'ANALYZING', 'DONE', 'FAILED'], default: 'QUEUED', index: true },
    knowledge: { type: Schema.Types.Mixed },
    reusedFromAssetId: { type: Schema.Types.ObjectId, ref: 'CreativeLabAsset' },
    aiModel: String,
    steps: { type: [stepSchema], default: [] },
    error: String,
    analysisMs: Number,
    startedAt: Date,
    finishedAt: Date,
    fixPlan: { type: Schema.Types.Mixed },
    cleaned: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
);
assetSchema.index({ projectId: 1, createdAt: 1 });

/** One row per picture the paid image API returned (for the spending limit) */
const aiSpendSchema = new Schema(
  { assetId: { type: Schema.Types.ObjectId, ref: 'CreativeLabAsset', required: true }, usd: { type: Number, required: true }, model: String },
  { timestamps: true, suppressReservedKeysWarning: true }
);
export const CreativeLabAiSpend = labDb.model<{ assetId: Types.ObjectId; usd: number; model?: string }>('CreativeLabAiSpend', aiSpendSchema);

export const CreativeLabProject = labDb.model<ICreativeLabProject>('CreativeLabProject', projectSchema);
export const CreativeLabAsset = labDb.model<ICreativeLabAsset>('CreativeLabAsset', assetSchema);

/**
 * A finished video made for a test project (e.g. a reel built by the POC scripts in
 * poc/creative-lab/). The file lives in storage (Cloudinary when configured); this record makes it
 * show up on the project's page for every admin, so results made on one machine are visible to all.
 */
export interface ICreativeLabResult extends Document {
  projectId: Types.ObjectId;
  createdBy?: Types.ObjectId;
  title: string;
  /** How it was made and what to check (shown under the player) */
  notes: string;
  /** Which parts are AI-generated (shown as a label, required for honesty) */
  aiDisclosure: string;
  /** Short labels, e.g. "Punjabi voice", "lux captions" */
  tags: string[];
  verdict: 'USE' | 'CHECK' | 'DONT_USE';
  key: string;
  url: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  previewThumb?: string;
  /** "poc-script" (published from a developer machine) or "upload" (added on the page) */
  source: 'poc-script' | 'upload';
  createdAt: Date;
  updatedAt: Date;
}

const resultSchema = new Schema<ICreativeLabResult>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    notes: { type: String, default: '', maxlength: 2000 },
    aiDisclosure: { type: String, default: '', maxlength: 300 },
    tags: { type: [String], default: [] },
    verdict: { type: String, enum: ['USE', 'CHECK', 'DONT_USE'], default: 'CHECK' },
    key: { type: String, required: true },
    url: { type: String, required: true },
    filename: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    sha256: { type: String, required: true },
    width: Number,
    height: Number,
    durationSeconds: Number,
    previewThumb: String,
    source: { type: String, enum: ['poc-script', 'upload'], default: 'upload' },
  },
  { timestamps: true }
);
resultSchema.index({ projectId: 1, sha256: 1 }, { unique: true });

export const CreativeLabResult = labDb.model<ICreativeLabResult>('CreativeLabResult', resultSchema);

/** The property a user last had open in a client workspace, kept on the server so it survives refresh and login */
export interface ICreativeLabPreference extends Document {
  userId: Types.ObjectId;
  organizationId: Types.ObjectId;
  lastProjectId: Types.ObjectId | null;
}
const preferenceSchema = new Schema<ICreativeLabPreference>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    lastProjectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', default: null },
  },
  { timestamps: true }
);
preferenceSchema.index({ userId: 1, organizationId: 1 }, { unique: true });
export const CreativeLabPreference = labDb.model<ICreativeLabPreference>('CreativeLabPreference', preferenceSchema);
