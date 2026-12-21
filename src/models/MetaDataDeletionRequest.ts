import { Schema, model, Document } from 'mongoose';

/**
 * One data-deletion or deauthorize request sent by Facebook.
 * It keeps NO Facebook user ID: only a keyed hash (so a repeat request is recognised) and counts of what was removed.
 * It exists so the person can check the status with their confirmation code.
 */
export interface IMetaDataDeletionRequest extends Document {
  kind: 'DELETION' | 'DEAUTHORIZE';
  confirmationCode: string;
  /** HMAC of the Facebook user ID keyed with the app secret; the ID itself is never stored here */
  userRef: string;
  status: 'COMPLETED' | 'NOTHING_MATCHED' | 'COMPLETED_WITH_WARNINGS';
  summary: {
    connectionsRemoved: number;
    adsConnectionsRemoved: number;
    reelsStopped: number;
    auditRecordsAnonymised: number;
    pendingSelectionsRemoved: number;
    runningAdsPaused: number;
    runningAdsNotPaused: number;
  };
  /** Plain-words notes for the person, e.g. an ad that must be paused by hand */
  warnings: string[];
  createdAt: Date;
  completedAt: Date;
}

const schema = new Schema<IMetaDataDeletionRequest>(
  {
    kind: { type: String, enum: ['DELETION', 'DEAUTHORIZE'], required: true },
    confirmationCode: { type: String, required: true, unique: true, index: true },
    userRef: { type: String, required: true, index: true },
    status: { type: String, enum: ['COMPLETED', 'NOTHING_MATCHED', 'COMPLETED_WITH_WARNINGS'], required: true },
    summary: {
      connectionsRemoved: { type: Number, default: 0 },
      adsConnectionsRemoved: { type: Number, default: 0 },
      reelsStopped: { type: Number, default: 0 },
      auditRecordsAnonymised: { type: Number, default: 0 },
      pendingSelectionsRemoved: { type: Number, default: 0 },
      runningAdsPaused: { type: Number, default: 0 },
      runningAdsNotPaused: { type: Number, default: 0 },
    },
    warnings: { type: [String], default: [] },
    completedAt: { type: Date, default: Date.now },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export const MetaDataDeletionRequest = model<IMetaDataDeletionRequest>('MetaDataDeletionRequest', schema);
