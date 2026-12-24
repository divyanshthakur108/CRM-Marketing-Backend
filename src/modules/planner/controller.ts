import { Request, Response } from 'express';
import { z } from 'zod';
import { plannerDraftService, createDraftInput, updateDraftInput } from './draftService.js';
import { PLANNER_DRAFT_STATUSES, IPlannerDraft } from '../../models/PlannerDraft.js';
import { AppError } from '../../utils/AppError.js';

const listQuery = z
  .object({
    projectId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid project').optional(),
    month: z.coerce.number().int().min(1).max(12).optional(),
    year: z.coerce.number().int().min(2024).max(2100).optional(),
    status: z.enum(PLANNER_DRAFT_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strip();

/**
 * What the client may see of a draft. An allow-list: internal bookkeeping (the unique key, the generation token and lease)
 * and the organization are left out, and nothing from the provider other than its name and model is returned.
 */
export function draftView(d: IPlannerDraft, opts: { full: boolean }) {
  const plan = d.generatedPlan as { items?: unknown[] } | undefined;
  const report = d.factCheckReport as { passed?: boolean } | undefined;
  const base = {
    id: String(d._id),
    projectId: String(d.projectId),
    month: d.month,
    year: d.year,
    totalMonthlyBudget: d.totalMonthlyBudget,
    currency: d.currency,
    budgetAllocation: d.budgetAllocation ?? null,
    preferences: d.preferences ?? {},
    status: d.status,
    generationError: d.generationError ?? null,
    ai: d.ai?.provider ? { provider: d.ai.provider, model: d.ai.model } : null,
    promptVersion: d.promptVersion ?? null,
    contentHash: d.contentHash ?? null,
    itemCount: plan?.items?.length ?? 0,
    /** Items changed by hand since generation: which fields and when. Who edited is not shown. */
    editedItems: (d.itemEdits ?? []).map((e) => ({ itemKey: e.itemKey, fields: e.fields, editedAt: e.editedAt })),
    factCheckPassed: report ? report.passed === true : null,
    approvedBy: d.approvedBy ? String(d.approvedBy) : null,
    approvedAt: d.approvedAt ?? null,
    createdBy: String(d.createdBy),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
  return opts.full ? { ...base, generatedPlan: d.generatedPlan ?? null, factCheckReport: d.factCheckReport ?? null } : base;
}

/** The organization and the person always come from the login and the membership, never from the request body */
function actor(req: Request): { orgId: string; userId: string } {
  const orgId = req.organizationId || (req.membership?.organizationId ? String(req.membership.organizationId) : undefined);
  const userId = req.user?.userId;
  if (!orgId || !userId) throw AppError.unauthorized('Organization context required');
  return { orgId, userId };
}

/** A body may carry organizationId (the tenant middleware reads it for platform admins) or createdBy. Both are ignored here. */
function cleanBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const { organizationId: _o, createdBy: _c, ...rest } = body as Record<string, unknown>;
  void _o;
  void _c;
  return rest;
}

export const plannerController = {
  async create(req: Request, res: Response): Promise<void> {
    const { orgId, userId } = actor(req);
    const input = createDraftInput.parse(cleanBody(req.body));
    const draft = await plannerDraftService.createDraft(orgId, userId, input);
    res.status(201).json({ success: true, data: draftView(draft, { full: true }) });
  },

  async list(req: Request, res: Response): Promise<void> {
    const { orgId } = actor(req);
    const q = listQuery.parse(req.query);
    const drafts = await plannerDraftService.list(orgId, { projectId: q.projectId, month: q.month, year: q.year, status: q.status, limit: q.limit });
    res.status(200).json({ success: true, data: drafts.map((d) => draftView(d, { full: false })) });
  },

  async get(req: Request, res: Response): Promise<void> {
    const { orgId } = actor(req);
    const draft = await plannerDraftService.getDraft(orgId, req.params.id);
    res.status(200).json({ success: true, data: draftView(draft, { full: true }) });
  },

  async update(req: Request, res: Response): Promise<void> {
    const { orgId } = actor(req);
    const patch = updateDraftInput.parse(cleanBody(req.body));
    const draft = await plannerDraftService.updateDraft(orgId, req.params.id, patch);
    res.status(200).json({ success: true, data: draftView(draft, { full: true }) });
  },

  async editItem(req: Request, res: Response): Promise<void> {
    const { orgId, userId } = actor(req);
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(req.params.itemKey)) throw AppError.badRequest('Invalid item.', 'INVALID_ITEM');
    const draft = await plannerDraftService.editItem(orgId, req.params.id, req.params.itemKey, cleanBody(req.body) as never, userId);
    res.status(200).json({ success: true, data: draftView(draft, { full: true }), meta: { message: 'Item updated and re-checked. Nothing has been added to the Calendar.' } });
  },

  async generate(req: Request, res: Response): Promise<void> {
    const { orgId } = actor(req);
    const confirmReplaceEdits = !!req.body && typeof req.body === 'object' && (req.body as Record<string, unknown>).confirmReplaceEdits === true;
    const draft = await plannerDraftService.generateIntoDraft(orgId, req.params.id, { confirmReplaceEdits });
    res.status(200).json({
      success: true,
      data: draftView(draft, { full: true }),
      meta: { message: 'Draft plan generated. Review it before approving: nothing has been added to the Calendar.' },
    });
  },

  async approve(req: Request, res: Response): Promise<void> {
    const { orgId, userId } = actor(req);
    const draft = await plannerDraftService.approveDraft(orgId, req.params.id, userId);
    res.status(200).json({
      success: true,
      data: draftView(draft, { full: true }),
      meta: { message: 'Draft approved. It has not been added to the Calendar.' },
    });
  },

  async discard(req: Request, res: Response): Promise<void> {
    const { orgId } = actor(req);
    const draft = await plannerDraftService.discardDraft(orgId, req.params.id);
    res.status(200).json({ success: true, data: draftView(draft, { full: false }) });
  },
};
