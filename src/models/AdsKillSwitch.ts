import { Schema, model, Document, Types } from 'mongoose';

/**
 * Emergency "Stop All Ads" switch. One record for the whole platform (key PLATFORM) and one per client (key ORG:<id>).
 * While a switch is engaged nothing can be approved, created on Meta, resumed or started for the clients it covers.
 * Pausing and reading results always keep working.
 */
export type KillSwitchScope = 'PLATFORM' | 'ORGANIZATION';

export interface IKillSwitchEvent {
  action: 'ENGAGED' | 'RERUN' | 'RELEASED';
  byUserId?: Types.ObjectId;
  /** true when code acted by itself (a safety process), not a person */
  byAutomation: boolean;
  at: Date;
  reason?: string;
  paused?: number;
  failed?: number;
}

export interface IAdsKillSwitch extends Document {
  key: string;
  scope: KillSwitchScope;
  organizationId?: Types.ObjectId;
  engaged: boolean;
  reason?: string;
  engagedBy?: Types.ObjectId;
  engagedAt?: Date;
  releasedBy?: Types.ObjectId;
  releasedAt?: Date;
  /** The latest events, newest last. The platform switch has no organization, so its trail lives here. */
  history: IKillSwitchEvent[];
  createdAt: Date;
  updatedAt: Date;
}

export const killSwitchKey = (scope: KillSwitchScope, organizationId?: string): string =>
  scope === 'PLATFORM' ? 'PLATFORM' : `ORG:${organizationId}`;

const eventSchema = new Schema<IKillSwitchEvent>(
  {
    action: { type: String, enum: ['ENGAGED', 'RERUN', 'RELEASED'], required: true },
    byUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    byAutomation: { type: Boolean, default: false },
    at: { type: Date, required: true },
    reason: { type: String, maxlength: 300 },
    paused: Number,
    failed: Number,
  },
  { _id: false }
);

const schema = new Schema<IAdsKillSwitch>(
  {
    key: { type: String, required: true, unique: true },
    scope: { type: String, enum: ['PLATFORM', 'ORGANIZATION'], required: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
    engaged: { type: Boolean, default: false, index: true },
    reason: { type: String, maxlength: 300 },
    engagedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    engagedAt: Date,
    releasedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    releasedAt: Date,
    history: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

export const AdsKillSwitch = model<IAdsKillSwitch>('AdsKillSwitch', schema);
