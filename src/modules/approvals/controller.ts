import { Request, Response } from 'express';
import { approvalService } from './service.js';
import { decideApprovalSchema } from './validation.js';
import { AppError } from '../../utils/AppError.js';
import { approvalProjectFacts, reelApprovalDetails } from '../plans/reelPlanning.js';
import { isOwnReelSubmission, separateApproverRequired } from './service.js';
import { hasPermission } from '../../config/permissions.js';
import { recordReelStep } from '../plans/reelPeople.js';
import { Types } from 'mongoose';

export class ApprovalController {
  async getApprovals(req: Request, res: Response): Promise<void> {
    const orgId = req.membership?.organizationId;
    if (!orgId) throw AppError.unauthorized('Organization context required');

    const status = req.query.status as string | undefined;
    const approvals = await approvalService.getApprovals(orgId, status);

    // Reel approvals carry the video, caption, Page and time the approver is signing off
    const itemIds = approvals.filter((a) => a.entityType === 'PLAN_ITEM' && a.planItemId).map((a) => a.planItemId as Types.ObjectId);
    const org = new Types.ObjectId(String(orgId));
    const [details, facts, rules] = await Promise.all([reelApprovalDetails(org, itemIds), approvalProjectFacts(org, itemIds), approvalService.reelRules(org, itemIds)]);
    const me = String(req.user?.userId || '');
    const myRole = req.user?.isPlatformAdmin ? 'platform_admin' : req.membership?.role || 'viewer';
    const publishesDirectly = hasPermission(myRole, 'social:publish');
    const data = approvals.map((a) => {
      const json = a.toJSON() as unknown as Record<string, unknown>;
      const d = a.planItemId ? details.get(String(a.planItemId)) : undefined;
      const f = a.planItemId ? facts.get(String(a.planItemId)) : undefined;
      return {
        ...json,
        ...(d ? { reel: d } : {}),
        // which checks this Reel's text claims (those cannot be marked not applicable)
        checkRules: a.planItemId ? rules.get(String(a.planItemId)) : undefined,
        // the real project record the fact checks are made against (undefined when the item has no project record)
        projectFacts: f,
        // this person submitted it and may not approve their own: the role cannot publish directly, or the setting is on
        selfApprovalBlocked:
          (isOwnReelSubmission(a, me) && !publishesDirectly) || (separateApproverRequired() && !!a.requestedBy && String(a.requestedBy) === me),
      };
    });

    res.status(200).json({
      success: true,
      data,
    });
  }

  async decideApproval(req: Request, res: Response): Promise<void> {
    const orgId = req.membership?.organizationId;
    const userId = req.user?.userId;
    const userName = req.user?.email || 'User';
    const role = req.membership?.role || 'viewer';
    if (!orgId || !userId) throw AppError.unauthorized('Auth context required');

    const validated = decideApprovalSchema.parse(req.body);
    const approval = await approvalService.decideApproval(
      orgId,
      req.params.id,
      userId,
      userName,
      role,
      validated
    );

    if (approval.entityType === 'PLAN_ITEM' && approval.planItemId) {
      await recordReelStep(String(orgId), approval.planItemId, validated.decision === 'APPROVED' ? 'approved' : 'rejected', userId);
    }

    res.status(200).json({
      success: true,
      data: approval,
      meta: { message: `Approval item ${approval.status.toLowerCase()}` },
    });
  }
}

export const approvalController = new ApprovalController();
