import mongoose, { Schema, Document, Types } from 'mongoose';
import { CREATIVE_LAB_DB } from '../model.js';

/**
 * Clip library, part 1: original videos and the background jobs that process them.
 * Same lab database as the rest of Creative Lab. An original is written once and never changed or deleted
 * by any automated step: every later step reads it and writes somewhere else.
 */
const labDb = mongoose.connection.useDb(CREATIVE_LAB_DB, { useCache: true });

export const CLIP_CATEGORIES = [
  'exterior', 'interior', 'living_room', 'bedroom', 'kitchen', 'bathroom', 'balcony_view',
  'amenities', 'construction_progress', 'location', 'aerial_drone', 'other',
] as const;
export type ClipCategory = (typeof CLIP_CATEGORIES)[number];

export type SourceStatus = 'UPLOADING' | 'PROCESSING' | 'READY' | 'ANALYZING' | 'ANALYZED' | 'FAILED';

/** What the free check (no AI) found in the video */
export interface PrepassReport {
  sceneCuts: number[];
  /** one entry per second of the video */
  seconds: Array<{ t: number; sharp: number; bright: number; jerk: number }>;
  /** stretches (seconds) that are blurry, shaky or dark: the AI is told about them and they are not kept */
  weak: Array<{ start: number; end: number; reason: 'blurry' | 'shaky' | 'dark' }>;
  fingerprint: string[];
}

export interface ISourceMoment {
  start: number;
  end: number;
  duration: number;
  description: string;
  category: ClipCategory;
  tags: string[];
  quality: number;
  usefulness: number;
  /** why it was kept or dropped, in plain words (shown to the user) */
  note?: string;
  snapped?: boolean;
  /** dropped by the checks: blurry, duplicate, too short ... still shown, so nothing is hidden */
  dropped?: boolean;
  thumbnail?: string;
}

export interface ICreativeLabSource extends Document {
  organizationId?: Types.ObjectId;
  projectId: Types.ObjectId;
  createdBy: Types.ObjectId;
  filename: string;
  mimeType: string;
  declaredSizeBytes: number;
  chunkSize: number;
  receivedParts: number[];
  status: SourceStatus;
  /** the original, written once */
  key?: string;
  url?: string;
  sizeBytes?: number;
  sha256?: string;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  durationSeconds?: number;
  hasAudio?: boolean;
  orientation?: 'portrait' | 'landscape' | 'square';
  rotation?: number;
  thumbnail?: string;
  prepass?: PrepassReport;
  /** how much of the video was sent to the AI (it can be shorter than the video) */
  analyzedSeconds?: number;
  aiModel?: string;
  /** exactly what the AI answered, kept as text */
  rawAiResponse?: string;
  moments: ISourceMoment[];
  warnings: string[];
  error?: string;
  createdAt: Date;
  updatedAt: Date;
}

const momentSchema = new Schema<ISourceMoment>(
  {
    start: Number, end: Number, duration: Number, description: String,
    category: { type: String, enum: CLIP_CATEGORIES },
    tags: [String], quality: Number, usefulness: Number, note: String, snapped: Boolean, dropped: Boolean, thumbnail: String,
  },
  { _id: false }
);

const sourceSchema = new Schema<ICreativeLabSource>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    declaredSizeBytes: { type: Number, required: true },
    chunkSize: { type: Number, required: true },
    receivedParts: { type: [Number], default: [] },
    status: { type: String, enum: ['UPLOADING', 'PROCESSING', 'READY', 'ANALYZING', 'ANALYZED', 'FAILED'], default: 'UPLOADING', index: true },
    key: String, url: String, sizeBytes: Number, sha256: { type: String, index: true },
    width: Number, height: Number, fps: Number, codec: String, durationSeconds: Number, hasAudio: Boolean,
    orientation: { type: String, enum: ['portrait', 'landscape', 'square'] }, rotation: Number, thumbnail: String,
    prepass: Schema.Types.Mixed,
    analyzedSeconds: Number, aiModel: String, rawAiResponse: String,
    moments: { type: [momentSchema], default: [] },
    warnings: { type: [String], default: [] },
    error: String,
  },
  { timestamps: true }
);

export const CreativeLabSource = labDb.model<ICreativeLabSource>('CreativeLabSource', sourceSchema);

// ── jobs ────────────────────────────────────────────────────────────────────────

export type JobType = 'ingest' | 'analyse' | 'extract';
export type JobStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';

export interface IJobStep {
  at: Date;
  name: string;
  detail?: string;
  ms?: number;
  /** AI calls are logged here with what was asked and how big the answer was (never the video itself) */
  ai?: { model: string; requests: number; inputSeconds?: number; outputChars?: number };
  error?: string;
}

export interface ICreativeLabJob extends Document {
  organizationId?: Types.ObjectId;
  projectId: Types.ObjectId;
  sourceId: Types.ObjectId;
  createdBy: Types.ObjectId;
  type: JobType;
  /** For 'extract': which clips to cut (empty = every waiting clip of the source) */
  clipIds?: Types.ObjectId[];
  status: JobStatus;
  progress: number;
  stage?: string;
  attempts: number;
  steps: IJobStep[];
  error?: string;
  startedAt?: Date;
  finishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const stepSchema = new Schema<IJobStep>(
  { at: Date, name: String, detail: String, ms: Number, ai: Schema.Types.Mixed, error: String },
  { _id: false }
);

const jobSchema = new Schema<ICreativeLabJob>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', required: true, index: true },
    sourceId: { type: Schema.Types.ObjectId, ref: 'CreativeLabSource', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['ingest', 'analyse', 'extract'], required: true },
    clipIds: { type: [Schema.Types.ObjectId], default: undefined },
    status: { type: String, enum: ['QUEUED', 'RUNNING', 'DONE', 'FAILED'], default: 'QUEUED', index: true },
    progress: { type: Number, default: 0 },
    stage: String,
    attempts: { type: Number, default: 0 },
    steps: { type: [stepSchema], default: [] },
    error: String,
    startedAt: Date,
    finishedAt: Date,
  },
  { timestamps: true }
);

export const CreativeLabJob = labDb.model<ICreativeLabJob>('CreativeLabJob', jobSchema);

// ── clips ───────────────────────────────────────────────────────────────────────

export type ClipStatus = 'QUEUED' | 'PROCESSING' | 'READY' | 'FAILED';

export interface ICreativeLabClip extends Document {
  organizationId?: Types.ObjectId;
  projectId: Types.ObjectId;
  sourceId: Types.ObjectId;
  createdBy: Types.ObjectId;
  name: string;
  /** seconds in the original video */
  start: number;
  end: number;
  duration: number;
  description: string;
  category: ClipCategory;
  tags: string[];
  quality: number;
  usefulness: number;
  /** the cut file (a copy; the original is never touched) */
  key?: string;
  url?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  fps?: number;
  orientation?: 'portrait' | 'landscape' | 'square';
  hasAudio?: boolean;
  thumbnail?: string;
  status: ClipStatus;
  error?: string;
  /** hidden from the library, nothing deleted */
  archived: boolean;
  archivedAt?: Date;
  /** true when the user changed the times by hand */
  trimmed?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const clipSchema = new Schema<ICreativeLabClip>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'CreativeLabProject', required: true, index: true },
    sourceId: { type: Schema.Types.ObjectId, ref: 'CreativeLabSource', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    start: { type: Number, required: true },
    end: { type: Number, required: true },
    duration: { type: Number, required: true },
    description: { type: String, default: '' },
    category: { type: String, enum: CLIP_CATEGORIES, default: 'other', index: true },
    tags: { type: [String], default: [], index: true },
    quality: { type: Number, default: 0.5 },
    usefulness: { type: Number, default: 0.5 },
    key: String, url: String, sizeBytes: Number, width: Number, height: Number, fps: Number,
    orientation: { type: String, enum: ['portrait', 'landscape', 'square'] },
    hasAudio: Boolean, thumbnail: String,
    status: { type: String, enum: ['QUEUED', 'PROCESSING', 'READY', 'FAILED'], default: 'QUEUED', index: true },
    error: String,
    archived: { type: Boolean, default: false, index: true },
    archivedAt: Date,
    trimmed: Boolean,
  },
  { timestamps: true }
);

export const CreativeLabClip = labDb.model<ICreativeLabClip>('CreativeLabClip', clipSchema);
