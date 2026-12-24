import { Schema, model, Document, Types } from 'mongoose';

export interface IMetaConnection extends Document {
  organizationId: Types.ObjectId;
  facebookPage: {
    pageId: string;
    pageName: string;
    accessToken?: string;
    connected: boolean;
  };
  instagramAccount: {
    accountId: string;
    handle: string;
    connected: boolean;
    /** What Facebook said when the linked Instagram Business account was last looked up */
    discovery?: 'linked' | 'not_linked' | 'check_failed';
    discoveryCheckedAt?: Date;
    /** Facebook's own error text and code when the lookup was refused (no token in it) */
    discoveryError?: string;
    discoveryErrorCode?: number;
  };
  adAccount: {
    accountId: string;
    name: string;
    currency: string;
    connected: boolean;
  };
  systemUserActive: boolean;
  /** Facebook said the token is expired or permissions were removed */
  reconnectRequired?: boolean;
  /** What Facebook said the saved Page token is allowed to do, from its last check (see permissionCheck.ts) */
  permissionCheck?: { granted: string[]; missing: string[]; checkedAt: Date };
  tokenExpiresAt?: Date;
  /** Whether Facebook says the saved token belongs to the saved Page (debug_token profile_id) */
  pageIdentity?: { status: 'verified' | 'mismatch' | 'unavailable'; checkedAt: Date };
  /** The result of the last "Check connection" (no token, no ids) */
  lastHealthCheck?: { state: 'ok' | 'warning' | 'failed'; checkedAt: Date; issues: string[] };
  webhookSecret?: string;
  /**
   * The app-scoped Facebook user ID of the person who connected (ID only: no name, no email).
   * Meta's data-deletion and deauthorize callbacks identify a person only by this ID.
   * Replaced by an anonymous marker when that person asks for their data to be deleted.
   */
  facebookUserId?: string;
  /** Facebook told us the person removed the app: the connection was switched off, nothing is posted */
  deauthorizedAt?: Date;
  /** The person asked Facebook to delete their data and it was removed here */
  dataDeletedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const metaConnectionSchema = new Schema<IMetaConnection>(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
      index: true,
    },
    facebookPage: {
      pageId: { type: String, default: '' },
      pageName: { type: String, default: '' },
      accessToken: { type: String },
      connected: { type: Boolean, default: false },
    },
    instagramAccount: {
      accountId: { type: String, default: '' },
      handle: { type: String, default: '' },
      connected: { type: Boolean, default: false },
      discovery: { type: String, enum: ['linked', 'not_linked', 'check_failed'] },
      discoveryCheckedAt: { type: Date },
      discoveryError: { type: String },
      discoveryErrorCode: { type: Number },
    },
    adAccount: {
      accountId: { type: String, default: '' },
      name: { type: String, default: '' },
      currency: { type: String, default: 'INR' },
      connected: { type: Boolean, default: false },
    },
    systemUserActive: {
      type: Boolean,
      default: false,
    },
    reconnectRequired: { type: Boolean, default: false },
    permissionCheck: {
      type: new Schema({ granted: [String], missing: [String], checkedAt: Date }, { _id: false }),
      required: false,
    },
    tokenExpiresAt: {
      type: Date,
    },
    pageIdentity: {
      type: new Schema({ status: { type: String, enum: ['verified', 'mismatch', 'unavailable'] }, checkedAt: Date }, { _id: false }),
      required: false,
    },
    lastHealthCheck: {
      type: new Schema({ state: { type: String, enum: ['ok', 'warning', 'failed'] }, checkedAt: Date, issues: [String] }, { _id: false }),
      required: false,
    },
    webhookSecret: {
      type: String,
    },
    facebookUserId: { type: String, index: true, sparse: true },
    deauthorizedAt: { type: Date },
    dataDeletedAt: { type: Date },
  },
  {
    timestamps: true,
  }
);

export const MetaConnection = model<IMetaConnection>('MetaConnection', metaConnectionSchema);
