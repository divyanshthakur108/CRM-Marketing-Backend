import { z } from 'zod';
import { isValidTimeOfDay, isValidTimeZone } from '../../utils/zonedTime.js';

const timeOfDay = z.string().refine(isValidTimeOfDay, 'Time must look like HH:mm (24-hour)');

export const REMINDER_LEAD_MINUTES = [5, 10, 15, 30, 60, 120, 1440] as const;
export const REFRESH_SECONDS = [30, 60, 120, 300] as const;

const oneOf = <T extends readonly number[]>(allowed: T, message: string) =>
  z.number().refine((n) => (allowed as readonly number[]).includes(n), message);

/**
 * The whole settings object is sent on every save (no partial updates), and unknown keys are refused,
 * so a saved value is always one the page knows how to show.
 */
export const calendarSettingsSchema = z
  .object({
    defaultView: z.enum(['month', 'week', 'list']),
    timezone: z.string().refine(isValidTimeZone, 'Unknown time zone'),
    weekStartsOn: z.union([z.literal(0), z.literal(1), z.literal(6)], { message: 'Week starts on Sunday, Monday or Saturday' }),
    defaultProjectId: z.union([z.string().regex(/^[a-f0-9]{24}$/i, 'Choose a property from the list'), z.null()]),
    workingHours: z
      .object({ start: timeOfDay, end: timeOfDay })
      .strict()
      .refine((w) => w.start < w.end, { message: 'Working hours must end after they start', path: ['end'] }),
    reminder: z.object({ enabled: z.boolean(), leadMinutes: oneOf(REMINDER_LEAD_MINUTES, 'Choose a reminder time from the list') }).strict(),
    autoRefresh: z.object({ enabled: z.boolean(), intervalSeconds: oneOf(REFRESH_SECONDS, 'Choose a refresh time from the list') }).strict(),
    notifications: z.object({ publishSuccess: z.boolean(), publishFailed: z.boolean() }).strict(),
  })
  .strict();

export type CalendarSettingsInput = z.infer<typeof calendarSettingsSchema>;
