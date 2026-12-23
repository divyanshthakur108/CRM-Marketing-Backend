import { Types } from 'mongoose';
import { CalendarSettings, ICalendarSettings } from '../../models/CalendarSettings.js';
import { Organization } from '../../models/Organization.js';
import { Project } from '../../models/Project.js';
import { AppError } from '../../utils/AppError.js';
import { CalendarSettingsInput } from './validation.js';

export const CALENDAR_DEFAULTS: CalendarSettingsInput = {
  defaultView: 'month',
  timezone: 'Asia/Kolkata',
  weekStartsOn: 0,
  defaultProjectId: null,
  workingHours: { start: '09:00', end: '18:00' },
  // off by default, so a person who never opens Settings sees exactly the calendar they had before
  reminder: { enabled: false, leadMinutes: 30 },
  autoRefresh: { enabled: false, intervalSeconds: 60 },
  notifications: { publishSuccess: true, publishFailed: true },
};

const shape = (s: CalendarSettingsInput, saved: boolean, updatedAt?: Date) => ({ ...s, saved, updatedAt });

function fromDoc(doc: ICalendarSettings): CalendarSettingsInput {
  return {
    defaultView: doc.defaultView,
    timezone: doc.timezone,
    weekStartsOn: doc.weekStartsOn,
    defaultProjectId: doc.defaultProjectId ? String(doc.defaultProjectId) : null,
    workingHours: { start: doc.workingHours.start, end: doc.workingHours.end },
    reminder: { enabled: doc.reminder.enabled, leadMinutes: doc.reminder.leadMinutes },
    autoRefresh: { enabled: doc.autoRefresh.enabled, intervalSeconds: doc.autoRefresh.intervalSeconds },
    notifications: { publishSuccess: doc.notifications.publishSuccess, publishFailed: doc.notifications.publishFailed },
  };
}

class CalendarSettingsService {
  /** The saved settings, or the defaults (using the organization's own default time zone) when nothing was saved yet */
  async get(organizationId: string, userId: string) {
    const doc = await CalendarSettings.findOne({ organizationId, userId });
    if (doc) return shape(fromDoc(doc), true, doc.updatedAt);
    const org = await Organization.findById(organizationId).select('settings.defaultTimezone');
    return shape({ ...CALENDAR_DEFAULTS, timezone: org?.settings?.defaultTimezone || CALENDAR_DEFAULTS.timezone }, false);
  }

  async save(organizationId: string, userId: string, input: CalendarSettingsInput) {
    if (input.defaultProjectId) {
      const owned = await Project.exists({ _id: new Types.ObjectId(input.defaultProjectId), organizationId });
      if (!owned) throw new AppError(422, 'PROPERTY_NOT_FOUND', 'That property does not belong to this organization.');
    }
    const doc = await CalendarSettings.findOneAndUpdate(
      { organizationId, userId },
      { $set: { ...input, defaultProjectId: input.defaultProjectId ? new Types.ObjectId(input.defaultProjectId) : null } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );
    return shape(fromDoc(doc), true, doc.updatedAt);
  }

  /** Notification kinds this person switched off, so the notifications list can leave them out */
  async hiddenNotificationKinds(organizationId: string, userId: string | undefined): Promise<string[]> {
    if (!userId) return [];
    const doc = await CalendarSettings.findOne({ organizationId, userId }).select('notifications');
    if (!doc) return [];
    const hidden: string[] = [];
    if (!doc.notifications.publishSuccess) hidden.push('publish_success');
    if (!doc.notifications.publishFailed) hidden.push('publish_failed');
    return hidden;
  }
}

export const calendarSettingsService = new CalendarSettingsService();
