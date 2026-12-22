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
  /** From Meta's own check of the token (debug_token) at connect time and at every "Check connection" */
  grantedScopes: string[];
  missingScopes: string[];
  /** When Meta stops letting the app read this person's data unless they log in again */
  dataAccessExpiresAt?: Date;
  /** Meta accepted the long-lived exchange (about 60 days) */
  longLived?: boolean;
  /** Meta rejected the token, or a permission ads need is gone: the person must connect again */
  reconnectRequired?: boolean;
  checkedAt?: Date;
  /** The last problem Meta reported, with its own error code */
  lastError?: { code?: number; message: string; at: Date };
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
    grantedScopes: { type: [String], default: [] },
    missingScopes: { type: [String], default: [] },
    dataAccessExpiresAt: Date,
    longLived: Boolean,
    reconnectRequired: { type: Boolean, default: false },
    checkedAt: Date,
    lastError: { type: new Schema({ code: Number, message: String, at: Date }, { _id: false }), required: false },
  },
  { timestamps: true }
);

// one ad account serves one client only, so money and results can never be mixed
schema.index({ accountId: 1 }, { unique: true, partialFilterExpression: { accountId: { $type: 'string' } } });

export const MetaAdsConnection = model<IMetaAdsConnection>('MetaAdsConnection', schema);
