import { Types } from 'mongoose';
import { FollowUp, IFollowUp, FollowUpStatus } from '../../models/FollowUp.js';
import { Lead } from '../../models/Lead.js';
import { Membership } from '../../models/Membership.js';
import { User } from '../../models/User.js';
import { normalizeRole } from '../../config/permissions.js';
import { AppError } from '../../utils/AppError.js';

export interface Actor {
  organizationId: string;
  userId: string;
  role?: string;
  isPlatformAdmin?: boolean;
}

export interface FollowUpView {
  id: string;
  leadId: string;
  leadName: string;
  leadPhone: string;
  title: string;
  dueAt: string;
  status: FollowUpStatus;
  outcome?: string;
  completedAt?: string;
  assignedTo: string;
  assignedName: string;
}

/** A sales agent works their own list; owners and managers (and viewers, read-only) see the whole team's */
const ownOnly = (a: Actor) => !a.isPlatformAdmin && normalizeRole(a.role) === 'sales_agent';

const visibility = (a: Actor) => {
  const base: Record<string, unknown> = { organizationId: new Types.ObjectId(a.organizationId) };
  if (ownOnly(a)) base.$or = [{ assignedTo: new Types.ObjectId(a.userId) }, { createdBy: new Types.ObjectId(a.userId) }];
  return base;
};

async function toViews(rows: IFollowUp[]): Promise<FollowUpView[]> {
  const [leads, users] = await Promise.all([
    Lead.find({ _id: { $in: rows.map((r) => r.leadId) } }).select('name phone organizationId'),
    User.find({ _id: { $in: rows.map((r) => r.assignedTo) } }).select('fullName email'),
  ]);
  const leadById = new Map(leads.map((l) => [l._id.toString(), l]));
  const userById = new Map(users.map((u) => [u._id.toString(), u]));
  return rows.map((r) => {
    const lead = leadById.get(r.leadId.toString());
    const user = userById.get(r.assignedTo.toString());
    return {
      id: r._id.toString(),
      leadId: r.leadId.toString(),
      leadName: lead?.name ?? 'Deleted lead',
      leadPhone: lead?.phone ?? '',
      title: r.title,
      dueAt: r.dueAt.toISOString(),
      status: r.status,
      outcome: r.outcome,
      completedAt: r.completedAt?.toISOString(),
      assignedTo: r.assignedTo.toString(),
      assignedName: user?.fullName || user?.email || 'Former member',
    };
  });
}

/** Work can only be given to an active member of this organization (or to yourself) */
async function assertAssignable(actor: Actor, userId: string): Promise<void> {
  if (userId === actor.userId) return;
  if (ownOnly(actor)) throw AppError.forbidden('You can only assign follow-ups to yourself.', 'CANNOT_ASSIGN_OTHERS');
  const member =
    Types.ObjectId.isValid(userId) &&
    (await Membership.exists({ organizationId: actor.organizationId, userId, status: 'ACTIVE' }));
  if (!member) throw AppError.badRequest('That person is not an active member of this team.', 'ASSIGNEE_NOT_IN_TEAM');
}

export class FollowUpService {
  /** Open ones soonest first (so overdue are on top); finished ones newest first */
  async list(actor: Actor, filter: { status: FollowUpStatus; leadId?: string }): Promise<FollowUpView[]> {
    const query: Record<string, unknown> = { ...visibility(actor), status: filter.status };
    if (filter.leadId) query.leadId = new Types.ObjectId(filter.leadId);
    const rows = await FollowUp.find(query)
      .sort(filter.status === 'OPEN' ? { dueAt: 1 } : { updatedAt: -1 })
      .limit(200);
    return toViews(rows);
  }

  async create(actor: Actor, input: { leadId: string; title: string; dueAt: Date; assignedTo?: string }): Promise<FollowUpView> {
    const lead = await Lead.findOne({ _id: input.leadId, organizationId: actor.organizationId }).select('_id');
    if (!lead) throw AppError.notFound('Lead not found', 'LEAD_NOT_FOUND');
    const assignedTo = input.assignedTo || actor.userId;
    await assertAssignable(actor, assignedTo);
    const row = await FollowUp.create({
      organizationId: actor.organizationId,
      leadId: lead._id,
      title: input.title,
      dueAt: input.dueAt,
      assignedTo,
      createdBy: actor.userId,
    });
    return (await toViews([row]))[0];
  }

  /** Mark done or cancelled, reopen, reschedule or reassign */
  async update(
    actor: Actor,
    id: string,
    patch: { status?: FollowUpStatus; title?: string; dueAt?: Date; assignedTo?: string; outcome?: string }
  ): Promise<FollowUpView> {
    const row = Types.ObjectId.isValid(id) ? await FollowUp.findOne({ ...visibility(actor), _id: id }) : null;
    if (!row) throw AppError.notFound('Follow-up not found', 'FOLLOW_UP_NOT_FOUND');
    if (patch.assignedTo) {
      await assertAssignable(actor, patch.assignedTo);
      row.assignedTo = new Types.ObjectId(patch.assignedTo);
    }
    if (patch.title !== undefined) row.title = patch.title;
    if (patch.dueAt !== undefined) row.dueAt = patch.dueAt;
    if (patch.outcome !== undefined) row.outcome = patch.outcome;
    if (patch.status && patch.status !== row.status) {
      row.status = patch.status;
      row.completedAt = patch.status === 'DONE' ? new Date() : undefined;
      // Finishing a follow-up means the buyer was contacted
      if (patch.status === 'DONE') {
        await Lead.updateOne({ _id: row.leadId, organizationId: actor.organizationId }, { lastContactedAt: row.completedAt });
      }
    }
    await row.save();
    return (await toViews([row]))[0];
  }
}

export const followUpService = new FollowUpService();
