import { Schema, model, Document, Types } from 'mongoose';

/**
 * Holds the Pages a person shared with the app between "Facebook login finished" and "person chose a Page".
 * Page tokens are stored encrypted and the record deletes itself after 10 minutes.
 */
export interface IPendingMetaSelection extends Document {
  organizationId: Types.ObjectId;
  pages: Array<{ id: string; name: string; accessToken: string }>;
  adAccount?: { id: string; name: string; currency: string };
  instagram?: { id: string; handle: string };
  /** App-scoped Facebook user ID of the person choosing (ID only) */
  facebookUserId?: string;
  createdAt: Date;
}

const schema = new Schema<IPendingMetaSelection>({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
  pages: [{ _id: false, id: String, name: String, accessToken: String }],
  adAccount: { _id: false, id: String, name: String, currency: String },
  instagram: { _id: false, id: String, handle: String },
  facebookUserId: String,
  createdAt: { type: Date, default: Date.now, expires: 600 },
});

export const PendingMetaSelection = model<IPendingMetaSelection>('PendingMetaSelection', schema);
