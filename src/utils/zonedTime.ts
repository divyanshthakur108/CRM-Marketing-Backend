/**
 * Wall-clock time in a named time zone -> exact UTC instant, independent of the server's own time zone.
 * Uses the built-in Intl database (no extra package).
 */

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function isValidTimeOfDay(t: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
}

/** Offset (ms) of `tz` from UTC at the given instant: positive east of Greenwich (Kolkata = +19,800,000) */
function offsetAt(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const v: Record<string, number> = {};
  for (const p of parts) if (p.type !== 'literal') v[p.type] = Number(p.value);
  const asUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** The calendar day stored in a `scheduledDate` (it is saved at UTC midnight or at UTC wall time, so the UTC date is the day) */
export function calendarDay(date: Date): { y: number; m: number; d: number } {
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

/**
 * 2026-12-20 + "18:00" + "Asia/Kolkata" -> 2026-12-20T12:30:00.000Z.
 * A time skipped by a clock change moves to just after the gap; a repeated time uses its first occurrence.
 */
export function zonedDateTimeToUtc(day: { y: number; m: number; d: number }, time: string, tz: string): Date {
  if (!isValidTimeZone(tz)) throw new RangeError(`Unknown time zone: ${tz}`);
  if (!isValidTimeOfDay(time)) throw new RangeError(`Time must look like HH:mm, got: ${time}`);
  const [hh, mm] = time.split(':').map(Number);
  const wallAsUtc = Date.UTC(day.y, day.m - 1, day.d, hh, mm, 0, 0);
  const DAY = 24 * 60 * 60 * 1000;
  // Try the offsets in force a day before and a day after, keep the ones that really give this wall time
  const candidates = [...new Set([wallAsUtc - offsetAt(wallAsUtc - DAY, tz), wallAsUtc - offsetAt(wallAsUtc + DAY, tz)])];
  const wallOf = (ms: number) => ms + offsetAt(ms, tz);
  const valid = candidates.filter((c) => wallOf(c) === wallAsUtc);
  if (valid.length > 0) return new Date(Math.min(...valid)); // repeated hour: first occurrence
  return new Date(Math.max(...candidates)); // skipped hour: the moment just after the gap
}

/** Convenience used by the calendar: scheduledDate (a day) + scheduledTime + timezone -> scheduledAt */
export function computeScheduledAt(scheduledDate: Date, scheduledTime: string | undefined, timezone: string | undefined): Date {
  return zonedDateTimeToUtc(calendarDay(scheduledDate), scheduledTime || '18:00', timezone || 'Asia/Kolkata');
}

/** "2026-12-20" or "2026-12-20T00:00:00.000Z" -> the calendar day exactly as written */
export function dayFromInput(input: string): { y: number; m: number; d: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(input);
  if (m) return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  const dt = new Date(input);
  if (Number.isNaN(dt.getTime())) throw new RangeError(`Not a valid date: ${input}`);
  return calendarDay(dt);
}
