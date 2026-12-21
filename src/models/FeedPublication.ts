import { Schema, model, Document, Types } from 'mongoose';

/**
 * One attempt to post a photo to a Facebook Page. It is written BEFORE Facebook is called, with a unique key per
 * approved content, so the same approved photo can never be sent twice. After a clear rejection the key is released
 * (Facebook said no, so another attempt is safe); after an uncertain answer it stays, and a person must check the Page.
 */
export type FeedState = 'SENDING' | 'PUBLISHED' | 'FAILED' | 'UNCERTAIN';

export interface IFeedPublication extends Document {
  organizationId: Types.ObjectId;
  planItemId: Types.ObjectId;
  pageId: string;
  state: FeedState;
  /** itemId:approvedHash. Removed after a definite rejection so a new attempt is allowed. */
  dedupeKey?: string;
  contentHash: string;
  photoId?: string;
  postId?: string;
  permalinkUrl?: string;
  errorCode?: number;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IFeedPublication>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    planItemId: { type: Schema.Types.ObjectId, ref: 'PlanItem', required: true, index: true },
    pageId: { type: String, required: true },
    state: { type: String, enum: ['SENDING', 'PUBLISHED', 'FAILED', 'UNCERTAIN'], default: 'SENDING', index: true },
    dedupeKey: { type: String },
    contentHash: { type: String, required: true },
    photoId: String,
    postId: String,
    permalinkUrl: String,
    errorCode: Number,
    errorMessage: String,
  },
  { timestamps: true }
);

schema.index({ dedupeKey: 1 }, { unique: true, sparse: true });
schema.index({ pageId: 1, createdAt: -1 });

export const FeedPublication = model<IFeedPublication>('FeedPublication', schema);
