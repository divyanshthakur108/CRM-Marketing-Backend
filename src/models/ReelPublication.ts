import { Schema, model, Document, Types } from 'mongoose';

/** UNCERTAIN = Facebook may or may not have accepted it (no clear answer). Must be checked, never blindly resent. */
export type ReelState = 'UPLOADING' | 'PROCESSING' | 'PUBLISHED' | 'DRAFT' | 'FAILED' | 'UNCERTAIN';

export interface IReelPublication extends Document {
  organizationId: Types.ObjectId;
  requestedBy?: Types.ObjectId;
  pageId: string;
  /** File inside the storage folder (never a public link) */
  sourceKey: string;
  /** Creative Lab result this video came from, when chosen by id */
  mediaId?: Types.ObjectId;
  /** Calendar item that asked for this Reel (scheduled publishing) */
  planItemId?: Types.ObjectId;
  /** What the person asked for: private draft or public post */
  asDraft: boolean;
  sha256: string;
  sizeBytes: number;
  caption: string;
  title?: string;
  isAiGenerated: boolean;
  /** 'mock' = simulated, 'meta' = real Facebook */
  mode: 'mock' | 'meta';
  state: ReelState;
  videoId?: string;
  publishStatus?: string;
  postUrl?: string;
  errorMessage?: string;
  errorCode?: number;
  failedStep?: 'START' | 'UPLOAD' | 'FINISH' | 'PROCESSING';
  approvedAt: Date;
  publishedAt?: Date;
  /** Set only while the reel is active or published; blocks the same file going to the same Page twice */
  dedupeKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

const reelSchema = new Schema<IReelPublication>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    pageId: { type: String, required: true },
    sourceKey: { type: String, required: true },
    mediaId: { type: Schema.Types.ObjectId },
    /** Calendar item that asked for this Reel (scheduled publishing) */
    planItemId: { type: Schema.Types.ObjectId, index: true },
    asDraft: { type: Boolean, default: false },
    sha256: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    caption: { type: String, default: '', maxlength: 2200 },
    title: { type: String, maxlength: 255 },
    isAiGenerated: { type: Boolean, default: false },
    mode: { type: String, enum: ['mock', 'meta'], required: true },
    state: { type: String, enum: ['UPLOADING', 'PROCESSING', 'PUBLISHED', 'DRAFT', 'FAILED', 'UNCERTAIN'], default: 'UPLOADING', index: true },
    videoId: String,
    publishStatus: String,
    postUrl: String,
    errorMessage: String,
    errorCode: Number,
    failedStep: { type: String, enum: ['START', 'UPLOAD', 'FINISH', 'PROCESSING'] },
    approvedAt: { type: Date, required: true },
    publishedAt: Date,
    dedupeKey: { type: String },
  },
  { timestamps: true }
);

reelSchema.index({ dedupeKey: 1 }, { unique: true, sparse: true });
reelSchema.index({ organizationId: 1, createdAt: -1 });

export const ReelPublication = model<IReelPublication>('ReelPublication', reelSchema);
