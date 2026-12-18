import { Types } from 'mongoose';
import { Membership } from '../../models/Membership.js';
import { Invitation } from '../../models/Invitation.js';
import { AuditLog } from '../../models/AuditLog.js';
import { UserRole, normalizeRole } from '../../config/permissions.js';
import { AppError } from '../../utils/AppError.js';

/** Roles a team member can hold. platform_admin is a platform role and is never assignable here. */
export const TEAM_ROLES = ['org_owner', 'marketing_manager', 'creative_contributor', 'client_approver', 'sales_agent', 'viewer'] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export interface TeamMemberView {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  status: 'ACTIVE' | 'INACTIVE';
  projectCount: number;
  joinedAt: string;
}

export interface TeamInvitationView {
  id: string;
  email: string;
  role: UserRole;
  expiresAt: string;
}

interface PopulatedUser {
  _id: Types.ObjectId;
  fullName?: string;
  email: string;
  isPlatformAdmin?: boolean;
}

export class TeamService {
  /** Everyone in this organization plus the invitations still waiting. Platform admins are not listed. */
  async list(organizationId: string): Promise<{ members: TeamMemberView[]; invitations: TeamInvitationView[] }> {
    const orgId = new Types.ObjectId(organizationId);
    const memberships = await Membership.find({ organizationId: orgId })
      .populate<{ userId: PopulatedUser | null }>('userId', 'fullName email isPlatformAdmin')
      .sort({ createdAt: 1 });

    const members: TeamMemberView[] = [];
    for (const m of memberships) {
      const user = m.userId as unknown as PopulatedUser | null;
      if (!user || user.isPlatformAdmin) continue;
      members.push({
        userId: user._id.toString(),
        name: user.fullName || user.email,
        email: user.email,
        role: normalizeRole(m.role),
        status: m.status,
        projectCount: m.assignedProjects?.length ?? 0,
        joinedAt: m.createdAt.toISOString(),
      });
    }

    const pending = await Invitation.find({ organizationId: orgId, status: 'PENDING', expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 });
    const invitations = pending.map((i) => ({ id: i._id.toString(), email: i.email, role: normalizeRole(i.role), expiresAt: i.expiresAt.toISOString() }));
    return { members, invitations };
  }

  /** Change a member's role or switch them on/off. Guards stop an organization locking itself out. */
  async updateMember(
    organizationId: string,
    actorUserId: string,
    targetUserId: string,
    patch: { role?: TeamRole; status?: 'ACTIVE' | 'INACTIVE' }
  ): Promise<TeamMemberView> {
    if (!Types.ObjectId.isValid(targetUserId)) throw AppError.notFound('Team member not found', 'MEMBER_NOT_FOUND');
    const orgId = new Types.ObjectId(organizationId);
    const membership = await Membership.findOne({ organizationId: orgId, userId: targetUserId }).populate<{ userId: PopulatedUser | null }>(
      'userId',
      'fullName email isPlatformAdmin'
    );
    const user = membership?.userId as unknown as PopulatedUser | null;
    if (!membership || !user || user.isPlatformAdmin) throw AppError.notFound('Team member not found', 'MEMBER_NOT_FOUND');

    if (targetUserId === actorUserId) {
      throw AppError.badRequest('You cannot change your own role or access. Ask another owner.', 'CANNOT_CHANGE_SELF');
    }

    const wasActiveOwner = membership.status === 'ACTIVE' && normalizeRole(membership.role) === 'org_owner';
    const newRole = patch.role ?? normalizeRole(membership.role);
    const newStatus = patch.status ?? membership.status;
    const staysActiveOwner = newStatus === 'ACTIVE' && normalizeRole(newRole) === 'org_owner';
    if (wasActiveOwner && !staysActiveOwner) {
      const others = await Membership.find({ organizationId: orgId, status: 'ACTIVE', userId: { $ne: membership.userId } });
      if (!others.some((o) => normalizeRole(o.role) === 'org_owner')) {
        throw AppError.conflict('The organization must keep at least one active owner.', 'LAST_OWNER');
      }
    }

    const before = { role: normalizeRole(membership.role), status: membership.status };
    membership.role = newRole;
    membership.status = newStatus;
    await membership.save();

    // a link sent before someone was switched off must not switch them back on
    if (newStatus === 'INACTIVE') {
      await Invitation.updateMany({ organizationId: orgId, email: user.email.toLowerCase(), status: 'PENDING' }, { status: 'REVOKED' });
    }

    await AuditLog.create({
      organizationId: orgId,
      userId: new Types.ObjectId(actorUserId),
      action: 'TEAM_MEMBER_UPDATED',
      resourceType: 'Membership',
      resourceId: membership._id.toString(),
      details: { targetUserId, before, after: { role: normalizeRole(newRole), status: newStatus } },
    });

    return {
      userId: user._id.toString(),
      name: user.fullName || user.email,
      email: user.email,
      role: normalizeRole(membership.role),
      status: membership.status,
      projectCount: membership.assignedProjects?.length ?? 0,
      joinedAt: membership.createdAt.toISOString(),
    };
  }

  async revokeInvitation(organizationId: string, actorUserId: string, invitationId: string): Promise<void> {
    if (!Types.ObjectId.isValid(invitationId)) throw AppError.notFound('Invitation not found', 'INVITATION_NOT_FOUND');
    const invitation = await Invitation.findOne({ _id: invitationId, organizationId, status: 'PENDING' });
    if (!invitation) throw AppError.notFound('Invitation not found', 'INVITATION_NOT_FOUND');
    invitation.status = 'REVOKED';
    await invitation.save();
    await AuditLog.create({
      organizationId: invitation.organizationId,
      userId: new Types.ObjectId(actorUserId),
      action: 'TEAM_INVITATION_REVOKED',
      resourceType: 'Invitation',
      resourceId: invitation._id.toString(),
      details: { email: invitation.email },
    });
  }
}

export const teamService = new TeamService();
