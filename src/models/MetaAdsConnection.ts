import { Schema, model, Document, Types } from 'mongoose';

/** The Meta Ads login of one client. Kept apart from the Page (Reel) connection on purpose. */
export interface IMetaAdsConnection extends Document {
  organizationId: Types.ObjectId;
  accessToken: string;
  accountId?: string;
  accountName?: string;
  currency?: string;
  /** Waiting for the owner to pick one */
  choices: Array<{ id: string; name: string; currency: string }>;
  tokenExpiresAt?: Date;
  connectedBy?: Types.ObjectId;
  /** App-scoped Facebook user ID of the person who logged in (ID only), so a deletion request can find this connection */
  facebookUserId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IMetaAdsConnection>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    /** Encrypted; never returned by normal queries */
    accessToken: { type: String, required: true, select: false },
    accountId: String,
    accountName: String,
    currency: String,
    choices: [{ _id: false, id: String, name: String, currency: String }],
    tokenExpiresAt: Date,
    connectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    facebookUserId: { type: String, index: true, sparse: true },
  },
  { timestamps: true }
);

// one ad account serves one client only, so money and results can never be mixed
schema.index({ accountId: 1 }, { unique: true, partialFilterExpression: { accountId: { $type: 'string' } } });

export const MetaAdsConnection = model<IMetaAdsConnection>('MetaAdsConnection', schema);
