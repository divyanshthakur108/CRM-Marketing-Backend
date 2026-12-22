import { Types } from 'mongoose';
import { Plan, IPlan } from '../../models/Plan.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * The calendar's plan for a month is shared by the whole organization. A person who adds something to a day never
 * has to choose a plan: the month's plan is found, or created as a Draft when this is the first item of that month.
 */
export async function findOrCreateMonthlyPlan(
  organizationId: Types.ObjectId,
  projectId: Types.ObjectId,
  day: { y: number; m: number }
): Promise<IPlan> {
  const existing = await Plan.findOne({ organizationId, month: day.m, year: day.y });
  if (existing) return existing;
  return Plan.create({
    organizationId,
    projectId,
    cycleName: `${MONTHS[day.m - 1]} ${day.y} Marketing Plan`,
    month: day.m,
    year: day.y,
    status: 'DRAFT',
    version: 1,
  });
}
