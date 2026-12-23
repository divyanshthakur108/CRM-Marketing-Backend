import { Schema, model, Document, Types } from 'mongoose';

export type CalendarView = 'month' | 'week' | 'list';

/** One person's calendar preferences inside one organization. Nothing here changes what is published or approved. */
export interface ICalendarSettings extends Document {
  organizationId: Types.ObjectId;
  userId: Types.ObjectId;
  defaultView: CalendarView;
  /** IANA zone used as the default for times chosen on the calendar */
  timezone: string;
  /** 0 = Sunday, 1 = Monday, 6 = Saturday */
  weekStartsOn: 0 | 1 | 6;
  defaultProjectId?: Types.ObjectId | null;
  workingHours: { start: string; end: string };
  reminder: { enabled: boolean; leadMinutes: number };
  autoRefresh: { enabled: boolean; intervalSeconds: number };
  notifications: { publishSuccess: boolean; publishFailed: boolean };
  createdAt: Date;
  updatedAt: Date;
}

const calendarSettingsSchema = new Schema<ICalendarSettings>(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    defaultView: { type: String, enum: ['month', 'week', 'list'], default: 'month' },
    timezone: { type: String, default: 'Asia/Kolkata' },
    weekStartsOn: { type: Number, enum: [0, 1, 6], default: 0 },
    defaultProjectId: { type: Schema.Types.ObjectId, ref: 'Project', default: null },
    workingHours: {
      start: { type: String, default: '09:00' },
      end: { type: String, default: '18:00' },
    },
    reminder: {
      enabled: { type: Boolean, default: false },
      leadMinutes: { type: Number, default: 30 },
    },
    autoRefresh: {
      enabled: { type: Boolean, default: false },
      intervalSeconds: { type: Number, default: 60 },
    },
    notifications: {
      publishSuccess: { type: Boolean, default: true },
      publishFailed: { type: Boolean, default: true },
    },
  },
  { timestamps: true }
);

// one row per person per organization
calendarSettingsSchema.index({ organizationId: 1, userId: 1 }, { unique: true });

export const CalendarSettings = model<ICalendarSettings>('CalendarSettings', calendarSettingsSchema);
