/**
 * Who may decide about ad spend. These checks live in the SERVICE, so a new caller (a job, a script,
 * a future automation) cannot reach approve, activate or resume without passing them.
 *
 *  - Only a real, active person may act. An "automation" actor is always refused.
 *  - Only the Platform Admin, or an Owner of that organization (permission `ads:authorize`), may authorize spend.
 *  - The check reads the database each time: a person who was demoted, disabled or removed stops being able to act.
 */
import { Types } from 'mongoose';
import { User } from '../../models/User.js';
import { Membership } from '../../models/Membership.js';
import { hasPermission } from '../../config/permissions.js';
import { AppError } from '../../utils/AppError.js';

export interface Actor {
  userId: string;
  email?: string;
  /** Set by code that acts by itself (a job, an importer, AI). Such an actor can prepare a DRAFT but never decide. */
  automation?: boolean;
}

/** Real, current permission of this person for this organization. Never throws. */
export async function mayAuthorizeSpend(userId: unknown, organizationId: unknown): Promise<boolean> {
  if (!Types.ObjectId.isValid(String(userId ?? ''))) return false;
  const user = await User.findById(String(userId));
  if (!user || user.status !== 'active') return false;
  if (user.isPlatformAdmin) return true;
  if (!Types.ObjectId.isValid(String(organizationId ?? ''))) return false;
  const membership = await Membership.findOne({ userId: user._id, organizationId, status: 'ACTIVE' });
  return Boolean(membership && hasPermission(membership.role, 'ads:authorize'));
}

/** A real person is acting, not code acting by itself */
export function assertHumanActor(actor: Actor | undefined): asserts actor is Actor {
  if (!actor || actor.automation === true || !Types.ObjectId.isValid(String(actor.userId ?? ''))) {
    throw AppError.forbidden('This step needs a signed-in person. Automatic processes cannot do it.', 'HUMAN_ACTOR_REQUIRED');
  }
}

/** Approve, reject, resume and activate: a real person who may authorize spend in this organization */
export async function assertMayAuthorizeSpend(organizationId: string, actor: Actor | undefined): Promise<void> {
  assertHumanActor(actor);
  if (!(await mayAuthorizeSpend(actor.userId, organizationId))) {
    throw AppError.forbidden('Only the owner or a platform admin can authorize ad spend', 'INSUFFICIENT_PERMISSIONS');
  }
}
