import { Types, FilterQuery } from 'mongoose';
import { Approval, IApproval } from '../../models/Approval.js';
import { Creative } from '../../models/Creative.js';
import { PlanItem } from '../../models/PlanItem.js';
import { Project } from '../../models/Project.js';
import { AppError } from '../../utils/AppError.js';
import { hasPermission } from '../../config/permissions.js';
import { DecideApprovalInput } from './validation.js';
import { approvalProjectFacts, planReelService, reelApprovalDetails } from '../plans/reelPlanning.js';
import { CheckRules, describeNotApplicable, reelChecklistProblem, reelCheckRules } from './reelChecklist.js';

/**
 * Optional rule: the person who submitted an item cannot approve it. OFF by default (existing behaviour is unchanged);
 * switch on with APPROVAL_REQUIRE_SEPARATE_APPROVER=true.
 */
export const separateApproverRequired = () => /^(1|true|yes|on)$/i.test(process.env.APPROVAL_REQUIRE_SEPARATE_APPROVER || '');

/** Did this person send this Reel for approval? */
export const isOwnReelSubmission = (a: { entityType?: string; requestedBy?: unknown }, userId: unknown) =>
  a.entityType === 'PLAN_ITEM' && !!a.requestedBy && String(a.requestedBy) === String(userId);


export class ApprovalService {
  private toObjectId(id: Types.ObjectId | string): Types.ObjectId {
    return typeof id === 'string' ? new Types.ObjectId(id) : id;
  }

  /**
   * Retrieves approval queue items for an organization.
   * Auto-provisions sample creative approvals linked to tenant projects if none exist.
   */
  async getApprovals(
    organizationId: Types.ObjectId | string,
    statusFilter?: string
  ): Promise<IApproval[]> {
    const orgId = this.toObjectId(organizationId);
    const query: FilterQuery<IApproval> = { organizationId: orgId };

    if (statusFilter && statusFilter !== 'ALL') {
      query.status = statusFilter;
    }

    const approvals = await Approval.find(query).sort({ createdAt: -1 });

    if (approvals.length === 0 && (!statusFilter || statusFilter === 'ALL')) {
      // Provision realistic default creative approvals for tenant projects
      const projects = await Project.find({ organizationId: orgId }).limit(3);
      if (projects.length > 0) {
        await Approval.create([
          {
            organizationId: orgId,
            entityType: 'CREATIVE',
            title: `${projects[0].name} - 3BHK Master Bedroom Showcase (9:16 Reel)`,
            status: 'PENDING',
            factChecklist: {
              priceVerified: true,
              bedroomsVerified: true,
              amenitiesVerified: true,
              ctaVerified: true,
              reraDisclaimerVerified: true,
            },
            comments: [
              {
                authorName: 'AI Compliance Checker',
                text: 'All 5 statutory disclosures matched against approved RERA filing.',
                createdAt: new Date(),
              },
            ],
          },
          {
            organizationId: orgId,
            entityType: 'CREATIVE',
            title: `${projects[projects.length > 1 ? 1 : 0].name} - Festive Spot Booking Campaign (4:5 Feed)`,
            status: 'PENDING',
            factChecklist: {
              priceVerified: true,
              bedroomsVerified: false,
              amenitiesVerified: true,
              ctaVerified: true,
              reraDisclaimerVerified: true,
            },
            comments: [
              {
                authorName: 'Creative Editor',
                text: 'Updated typography with higher contrast ratio and disclaimer footer.',
                createdAt: new Date(),
              },
            ],
          },
        ]);

        return Approval.find(query).sort({ createdAt: -1 });
      }
    }

    return approvals;
  }

  /** What the text of each Reel on these calendar items claims, checked against the client's project record */
  async reelRules(organizationId: Types.ObjectId | string, planItemIds: Types.ObjectId[]): Promise<Map<string, CheckRules>> {
    const orgId = this.toObjectId(organizationId);
    const [details, facts] = await Promise.all([reelApprovalDetails(orgId, planItemIds), approvalProjectFacts(orgId, planItemIds)]);
    const out = new Map<string, CheckRules>();
    for (const [id, d] of details) {
      const r = d as unknown as { title?: string; caption?: string; hashtags?: string[] };
      const text = [r.title, r.caption, ...(r.hashtags || []).map((h) => `#${h}`)].filter(Boolean).join('\n');
      out.set(id, reelCheckRules(text, facts.get(id)));
    }
    return out;
  }

  /**
   * Decides on an approval item (Approved or Changes Requested).
   * Strict role check: Only manager/approver roles can decide approvals!
   */
  async decideApproval(
    organizationId: Types.ObjectId | string,
    approvalId: string,
    userId: Types.ObjectId | string,
    userName: string,
    userRole: string,
    input: DecideApprovalInput
  ): Promise<IApproval> {
    const allowedRoles = ['platform_admin', 'org_owner', 'marketing_manager', 'client_approver'];
    if (!allowedRoles.includes(userRole)) {
      throw AppError.forbidden(
        'Only manager/approver roles (marketing_manager, client_approver, org_owner) can approve or reject items.'
      );
    }

    const orgId = this.toObjectId(organizationId);
    const approval = await Approval.findOne({
      _id: this.toObjectId(approvalId),
      organizationId: orgId,
    }).select('+contentHash');

    if (!approval) {
      throw AppError.notFound('Approval item not found');
    }

    // someone who may not publish directly may not approve their own Reel: that would be publishing by another name
    if (input.decision === 'APPROVED' && isOwnReelSubmission(approval, userId) && !hasPermission(userRole, 'social:publish')) {
      throw AppError.forbidden('You submitted this Reel. Someone else must approve it.', 'SELF_APPROVAL');
    }
    if (input.decision === 'APPROVED' && separateApproverRequired() && approval.requestedBy && String(approval.requestedBy) === String(userId)) {
      throw new AppError(403, 'SELF_APPROVAL_NOT_ALLOWED', 'Someone else must approve this item: the person who submitted it cannot approve it.');
    }

    // Rejecting a Reel needs a reason so the editor knows what to fix
    if (input.decision === 'CHANGES_REQUESTED' && approval.contentHash && !input.feedback?.trim()) {
      throw AppError.badRequest('Please write the reason for rejecting this Reel.');
    }

    // A Reel can only be approved as submitted: refuse a decision on stale content
    if (input.decision === 'APPROVED') {
      await planReelService.assertApprovalCurrent(String(orgId), approval);
    }

    // Reels: every check is verified, or justified as not applicable. Approving without any checks is not possible.
    const isReel = Boolean(approval.contentHash && approval.planItemId);
    if (input.decision === 'APPROVED' && isReel) {
      const rules = (await this.reelRules(orgId, [approval.planItemId as Types.ObjectId])).get(String(approval.planItemId));
      if (!rules) throw AppError.badRequest('This Reel could not be read. Submit it for approval again.');
      const problem = reelChecklistProblem(rules, input.factChecklist, input.notApplicable);
      if (problem) throw AppError.badRequest(problem);
      const skipped = input.notApplicable || [];
      const keys = new Set(skipped.map((n) => n.check));
      // a skipped check is never stored as verified
      input.factChecklist = Object.fromEntries(
        Object.keys(rules).map((k) => [k, !keys.has(k as never) && Boolean(input.factChecklist?.[k as keyof CheckRules])])
      ) as NonNullable<DecideApprovalInput['factChecklist']>;
      approval.notApplicable = skipped;
      if (skipped.length) {
        approval.comments.push({ authorId: this.toObjectId(userId), authorName: userName, text: `Not applicable: ${describeNotApplicable(skipped)}`, createdAt: new Date() });
      }
    } else if (input.decision === 'APPROVED' && input.factChecklist) {
      const { priceVerified, bedroomsVerified, amenitiesVerified, ctaVerified, reraDisclaimerVerified } =
        input.factChecklist;
      const allVerified =
        priceVerified && bedroomsVerified && amenitiesVerified && ctaVerified && reraDisclaimerVerified;

      if (!allVerified) {
        throw AppError.badRequest('All 5 statutory facts must be verified before granting approval.');
      }
    }

    approval.status = input.decision;
    approval.decidedBy = this.toObjectId(userId);
    approval.decidedByName = userName;
    approval.decidedAt = new Date();

    if (input.factChecklist) {
      approval.factChecklist = {
        priceVerified: input.factChecklist.priceVerified ?? approval.factChecklist.priceVerified,
        bedroomsVerified: input.factChecklist.bedroomsVerified ?? approval.factChecklist.bedroomsVerified,
        amenitiesVerified: input.factChecklist.amenitiesVerified ?? approval.factChecklist.amenitiesVerified,
        ctaVerified: input.factChecklist.ctaVerified ?? approval.factChecklist.ctaVerified,
        reraDisclaimerVerified:
          input.factChecklist.reraDisclaimerVerified ?? approval.factChecklist.reraDisclaimerVerified ?? false,
      };
    }

    if (input.feedback) {
      approval.comments.push({
        authorId: this.toObjectId(userId),
        authorName: userName,
        text: input.feedback,
        createdAt: new Date(),
      });
    }

    await approval.save();

    // Sync status to linked Creative and PlanItem
    const newStatus = input.decision; // 'APPROVED' or 'CHANGES_REQUESTED'
    if (approval.creativeId) {
      await Creative.updateOne(
        { _id: approval.creativeId, organizationId: orgId },
        {
          $set: {
            approvalStatus: newStatus,
            status: newStatus === 'APPROVED' ? 'APPROVED' : 'GENERATED',
          },
        }
      );
    }

    if (approval.planItemId) {
      await PlanItem.updateOne(
        { _id: approval.planItemId, organizationId: orgId },
        { $set: { approvalStatus: newStatus } }
      );
      await planReelService.applyDecision(String(orgId), approval.planItemId, newStatus, String(userId));
    }

    return approval;
  }
}

export const approvalService = new ApprovalService();
