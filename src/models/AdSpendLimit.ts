import { Schema, model, Document, Types } from 'mongoose';

/**
 * Spending limits for paid ads. One record for the whole platform (key PLATFORM) and one per client (key ORG:<id>).
 * A client with no record uses the configured defaults. Amounts are in the currency named on the record (INR for now).
 */
export type SpendLimitScope = 'PLATFORM' | 'ORGANIZATION';

export interface ISpendLimitEvent {
  at: Date;
  byUserId?: Types.ObjectId;
  previousDailyLimit?: number;
  previousMonthlyLimit?: number;
  dailyLimit: number;
  monthlyLimit: number;
  reason?: string;
}

export interface IAdSpendLimit extends Document {
  key: string;
  scope: SpendLimitScope;
  organizationId?: Types.ObjectId;
  currency: string;
  dailyLimit: number;
  monthlyLimit: number;
  /** The latest changes, newest last. The platform record has no organization, so its trail lives here. */
  history: ISpendLimitEvent[];
  createdAt: Date;
  updatedAt: Date;
}

export const spendLimitKey = (scope: SpendLimitScope, organizationId?: string): string =>
  scope === 'PLATFORM' ? 'PLATFORM' : `ORG:${organizationId}`;

const eventSchema = new Schema<ISpendLimitEvent>(
  {
    at: { type: Date, required: true },
    byUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    previousDailyLimit: Number,
    previousMonthlyLimit: Number,
    dailyLimit: { type: Number, required: true },
    monthlyLimit: { type: Number, required: true },
    reason: { type: String, maxlength: 300 },
  },
  { _id: false }
);

const schema = new Schema<IAdSpendLimit>(
  {
    key: { type: String, required: true, unique: true },
    scope: { type: String, enum: ['PLATFORM', 'ORGANIZATION'], required: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
    currency: { type: String, default: 'INR' },
    dailyLimit: { type: Number, required: true, min: 0 },
    monthlyLimit: { type: Number, required: true, min: 0 },
    history: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

export const AdSpendLimit = model<IAdSpendLimit>('AdSpendLimit', schema);

/**
 * A short lease that makes spend decisions take turns. Two campaigns approved at the same moment cannot both
 * read "there is room" and both take it. The lease expires by itself, so a crashed server cannot block ads forever.
 */
export interface IAdSpendLock extends Document {
  key: string;
  holder: string;
  expiresAt: Date;
}

const lockSchema = new Schema<IAdSpendLock>({
  key: { type: String, required: true, unique: true },
  holder: { type: String, required: true },
  expiresAt: { type: Date, required: true },
});

export const AdSpendLock = model<IAdSpendLock>('AdSpendLock', lockSchema);
