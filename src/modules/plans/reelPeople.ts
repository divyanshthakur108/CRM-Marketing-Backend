/** Who did what to a calendar Reel: kept on the item for the screen, and in the audit log for the record. */
import { Types } from 'mongoose';
import { PlanItem } from '../../models/PlanItem.js';
import { AuditLog } from '../../models/AuditLog.js';
import { User } from '../../models/User.js';
import { logger } from '../../config/logger.js';

export type ReelStep = 'created' | 'submitted' | 'approved' | 'rejected' | 'scheduled' | 'published';
export const SCHEDULER_NAME = 'Automatic scheduler';

export async function recordReelStep(
  organizationId: string | Types.ObjectId,
  itemId: string | Types.ObjectId,
  step: ReelStep,
  userId?: string,
  opts: { onlyIfMissing?: boolean } = {}
): Promise<void> {
  try {
    const user = userId ? await User.findById(userId).select('fullName email') : null;
    const name = user ? user.fullName || user.email : SCHEDULER_NAME;
    const at = new Date();
    const field = `reel.people.${step}By`;
    const res = await PlanItem.updateOne(
      { _id: itemId, organizationId, 'reel.mediaId': { $exists: true }, ...(opts.onlyIfMissing ? { [field]: { $exists: false } } : {}) },
      { $set: { [field]: { ...(userId ? { userId } : {}), name, at } } }
    );
    if (!res.modifiedCount) return;
    await AuditLog.create({
      organizationId,
      ...(userId ? { userId, userEmail: user?.email } : {}),
      action: `REEL_${step.toUpperCase()}`,
      resourceType: 'PlanItem',
      resourceId: String(itemId),
      details: { name },
    });
  } catch (err) {
    // the action itself has already happened; a failed history write is reported, not turned into a failed request
    logger.error({ itemId: String(itemId), step, message: String((err as Error)?.message) }, 'Could not record who did a Reel step');
  }
}
