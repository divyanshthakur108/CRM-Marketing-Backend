/**
 * PlannerDraft service (Phase 1: backend foundation, no routes, no Calendar writes).
 *
 * - One live draft per organization + project + month (the old generator's "override existing" is never used).
 * - The budget split is calculated here, in whole rupees.
 * - Generation goes through the provider abstraction. The default provider refuses; nothing is ever made up.
 * - A draft is only ever a draft: this file creates no PlanItem and calls no Meta API.
 */
import { createHash, randomUUID } from 'crypto';
import { Types } from 'mongoose';
import { z } from 'zod';
import { PlannerDraft, IPlannerDraft, draftIdentity } from '../../models/PlannerDraft.js';
import { Project } from '../../models/Project.js';
import { AppError } from '../../utils/AppError.js';
import { allocateBudget, assertAllocationValid, checkPlanWithinBudget, BudgetAllocation, MAX_MONTHLY_BUDGET } from './budgetAllocation.js';
import { validatePlanForDraft, MonthlyPlan } from './planSchema.js';
import { buildPlannerFacts, factCheckPlan } from './verifiedFacts.js';
import { buildPlanRequest } from './prompt.js';
import { getPlanProvider } from './planProvider.js';
import { plannerUsage } from './usage.js';
import { applyItemEdit, editItemInput, withoutDerived, type EditItemInput } from './itemEdit.js';

export const createDraftInput = z
  .object({
    projectId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid project'),
    month: z.number().int().min(1).max(12),
    year: z.number().int().min(2024).max(2100),
    totalMonthlyBudget: z.number().int().min(1).max(MAX_MONTHLY_BUDGET),
    /**
     * The budget is the client's ADS budget: content production is covered separately by the client's purchased plan.
     * So when this is left out the whole amount is paid ads (100). A lower share is still accepted for drafts that need it.
     */
    paidPercent: z.number().min(0).max(100).optional(),
    preferences: z
      .object({
        organicPostsPerWeek: z.number().int().min(0).max(14).optional(),
        paidCampaignCount: z.number().int().min(0).max(10).optional(),
        languages: z.array(z.enum(['English', 'Hindi', 'Hinglish'])).max(3).optional(),
        notes: z.string().max(1000).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
export type CreateDraftInput = z.input<typeof createDraftInput>;

/** The edits a person may make to a draft's inputs. At least one field. */
export const updateDraftInput = z
  .object({
    paidPercent: z.number().min(0).max(100).optional(),
    totalMonthlyBudget: z.number().int().min(1).max(MAX_MONTHLY_BUDGET).optional(),
    preferences: createDraftInput.shape.preferences.unwrap().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

const oid = (id: Types.ObjectId | string, label: string): Types.ObjectId => {
  if (!Types.ObjectId.isValid(String(id))) throw AppError.badRequest(`Invalid ${label}.`, 'INVALID_ID');
  return new Types.ObjectId(String(id));
};

/** Stable JSON: keys sorted, so the same plan always hashes the same */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Hash of what would be saved: the project, the month and the plan. Changes when anything in the plan changes. */
export function planContentHash(projectId: string, year: number, month: number, plan: unknown): string {
  return createHash('sha256').update(canonicalJson({ projectId, year, month, plan })).digest('hex');
}

/**
 * Idempotency key for ONE item when a later phase saves the draft to the Calendar. The same draft + item always yields
 * the same key, so saving twice cannot create it twice.
 */
export const calendarSaveKey = (draftId: Types.ObjectId | string, itemKey: string): string => `planner:${String(draftId)}:${itemKey}`;

/** A generation that has not finished after this long is treated as dead (crashed process) and may be started again */
export const GENERATION_LEASE_MS = 10 * 60 * 1000;

export const plannerDraftService = {
  async createDraft(organizationId: Types.ObjectId | string, createdBy: Types.ObjectId | string, input: CreateDraftInput): Promise<IPlannerDraft> {
    const parsed = createDraftInput.safeParse(input);
    if (!parsed.success) throw AppError.badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), 'INVALID_DRAFT');
    const d = parsed.data;
    const orgId = oid(organizationId, 'organization');
    const projectId = oid(d.projectId, 'project');

    // The project must belong to this organization
    if (!(await Project.exists({ _id: projectId, organizationId: orgId }))) throw AppError.notFound('Project not found', 'PROJECT_NOT_FOUND');

    const allocation = allocateBudget({ totalBudget: d.totalMonthlyBudget, paidPercent: d.paidPercent ?? 100 });

    try {
      return await PlannerDraft.create({
        organizationId: orgId,
        projectId,
        month: d.month,
        year: d.year,
        totalMonthlyBudget: d.totalMonthlyBudget,
        currency: 'INR',
        budgetAllocation: allocation,
        preferences: d.preferences,
        status: 'DRAFT',
        activeKey: draftIdentity(orgId, projectId, d.year, d.month),
        createdBy: oid(createdBy, 'user'),
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        const existing = await PlannerDraft.findOne({ activeKey: draftIdentity(orgId, projectId, d.year, d.month) }).select('_id status');
        throw AppError.conflict('This property already has a draft plan for that month.', 'DRAFT_EXISTS', {
          draftId: existing ? String(existing._id) : undefined,
          status: existing?.status,
        });
      }
      throw err;
    }
  },

  async getDraft(organizationId: Types.ObjectId | string, draftId: string): Promise<IPlannerDraft> {
    const draft = await PlannerDraft.findOne({ _id: oid(draftId, 'draft'), organizationId: oid(organizationId, 'organization') });
    if (!draft) throw AppError.notFound('Draft not found', 'DRAFT_NOT_FOUND');
    return draft;
  },

  async list(organizationId: Types.ObjectId | string, filter: { projectId?: string; year?: number; month?: number; status?: string; limit?: number } = {}): Promise<IPlannerDraft[]> {
    const q: Record<string, unknown> = { organizationId: oid(organizationId, 'organization') };
    if (filter.projectId) q.projectId = oid(filter.projectId, 'project');
    if (filter.year) q.year = filter.year;
    if (filter.month) q.month = filter.month;
    if (filter.status) q.status = filter.status;
    return PlannerDraft.find(q).sort({ createdAt: -1 }).limit(Math.min(filter.limit ?? 100, 100));
  },

  /**
   * Changes the paid share. Allowed until approval. A generated plan must still fit the new split.
   * The write is conditional on the draft still being DRAFT/READY with the same plan, so it cannot race a generation or approval.
   */
  async setPaidShare(organizationId: Types.ObjectId | string, draftId: string, paidPercent: number): Promise<IPlannerDraft> {
    const draft = await this.getDraft(organizationId, draftId);
    if (!['DRAFT', 'READY'].includes(draft.status)) throw AppError.conflict('The budget split can no longer be changed.', 'DRAFT_LOCKED');
    const allocation = allocateBudget({ totalBudget: draft.totalMonthlyBudget, paidPercent });
    if (draft.generatedPlan) {
      const plan = draft.generatedPlan as unknown as MonthlyPlan;
      const check = checkPlanWithinBudget(plan.items, allocation);
      if (!check.ok) throw AppError.badRequest(`The generated plan does not fit this split: ${check.issues.join(' ')}`, 'PLAN_EXCEEDS_BUDGET');
    }
    const updated = await PlannerDraft.findOneAndUpdate(
      {
        _id: draft._id,
        organizationId: draft.organizationId,
        status: { $in: ['DRAFT', 'READY'] },
        contentHash: draft.contentHash ? draft.contentHash : { $exists: false },
      },
      { $set: { budgetAllocation: allocation } },
      { new: true }
    );
    if (!updated) throw AppError.conflict('The draft changed while the split was being saved. Reload and try again.', 'DRAFT_CHANGED');
    return updated;
  },

  /**
   * Edits the inputs of a DRAFT or READY draft in one conditional write: the paid share, the preferences, and (only before
   * anything is generated) the total budget. A new split must still fit an already generated plan. Editing never changes the
   * generated plan or its hash, so an edit that would need a new plan is refused instead of being applied silently.
   */
  async updateDraft(
    organizationId: Types.ObjectId | string,
    draftId: string,
    patch: z.infer<typeof updateDraftInput>
  ): Promise<IPlannerDraft> {
    const parsed = updateDraftInput.safeParse(patch);
    if (!parsed.success) throw AppError.badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), 'INVALID_DRAFT');
    const p = parsed.data;
    const draft = await this.getDraft(organizationId, draftId);
    if (!['DRAFT', 'READY'].includes(draft.status)) {
      throw AppError.conflict(draft.status === 'GENERATING' ? 'The draft is being generated.' : 'This draft can no longer be edited.', 'DRAFT_LOCKED');
    }

    const set: Record<string, unknown> = {};
    let total = draft.totalMonthlyBudget;
    if (p.totalMonthlyBudget !== undefined && p.totalMonthlyBudget !== total) {
      if (draft.generatedPlan) {
        throw AppError.conflict('The budget cannot change once a plan is generated. Discard this draft and start a new one.', 'DRAFT_LOCKED');
      }
      total = p.totalMonthlyBudget;
      set.totalMonthlyBudget = total;
    }
    const stored = draft.budgetAllocation as BudgetAllocation | undefined;
    if (p.paidPercent !== undefined || (set.totalMonthlyBudget !== undefined && stored)) {
      const allocation = allocateBudget({ totalBudget: total, paidPercent: p.paidPercent ?? (stored ? stored.paidBasisPoints / 100 : 0) });
      if (draft.generatedPlan) {
        const check = checkPlanWithinBudget((draft.generatedPlan as unknown as MonthlyPlan).items, allocation);
        if (!check.ok) throw AppError.badRequest(`The generated plan does not fit this split: ${check.issues.join(' ')}`, 'PLAN_EXCEEDS_BUDGET');
      }
      set.budgetAllocation = allocation;
    }
    if (p.preferences !== undefined) set.preferences = p.preferences;
    if (Object.keys(set).length === 0) return draft;

    const updated = await PlannerDraft.findOneAndUpdate(
      {
        _id: draft._id,
        organizationId: draft.organizationId,
        status: { $in: ['DRAFT', 'READY'] },
        contentHash: draft.contentHash ? draft.contentHash : { $exists: false },
      },
      { $set: set },
      { new: true, runValidators: true }
    );
    if (!updated) throw AppError.conflict('The draft changed while it was being edited. Reload and try again.', 'DRAFT_CHANGED');
    return updated;
  },

  /**
   * Edits ONE item of a READY draft's plan. The edited plan goes through everything a generated plan does (strict schema, month,
   * approved media, budget, fact check) and the edit is refused, with nothing saved, if it fails or if it ADDS an unsupported
   * claim to the item. The write is conditional on the draft still being READY with the very plan that was edited, so it cannot
   * race a generation, another edit or an approval. Never touches the Calendar.
   */
  async editItem(organizationId: Types.ObjectId | string, draftId: string, itemKey: string, patch: EditItemInput, userId: Types.ObjectId | string): Promise<IPlannerDraft> {
    const parsed = editItemInput.safeParse(patch);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      parsed.error.issues.forEach((i) => {
        const key = i.code === 'unrecognized_keys' ? String((i as unknown as { keys: string[] }).keys?.[0] ?? 'item') : String(i.path[0] ?? 'item');
        fieldErrors[key] = i.code === 'unrecognized_keys' ? 'This cannot be edited.' : i.message;
      });
      throw new AppError(400, 'INVALID_ITEM_EDIT', 'Those changes are not allowed.', { fieldErrors });
    }
    const orgId = oid(organizationId, 'organization');
    const editor = oid(userId, 'user');
    const draft = await this.getDraft(orgId, draftId);
    if (draft.status !== 'READY') {
      const why: Record<string, string> = {
        DRAFT: 'There is no generated plan to edit yet.',
        GENERATING: 'The draft is being generated.',
        APPROVED: 'An approved plan can no longer be edited.',
        SAVED: 'A plan saved to the Calendar can no longer be edited.',
        DISCARDED: 'This draft was discarded.',
      };
      throw AppError.conflict(why[draft.status] ?? 'This draft cannot be edited.', draft.status === 'DRAFT' ? 'DRAFT_NOT_READY' : 'DRAFT_LOCKED');
    }
    if (!draft.generatedPlan || !draft.budgetAllocation || !draft.contentHash) throw AppError.conflict('There is no generated plan to edit yet.', 'DRAFT_NOT_READY');

    const plan = draft.generatedPlan as unknown as MonthlyPlan;
    const index = plan.items.findIndex((i) => i.itemKey === itemKey);
    if (index < 0) throw AppError.notFound('That item is not in this plan.', 'ITEM_NOT_FOUND');

    // Always checked against the property's facts as they are NOW
    const facts = await buildPlannerFacts(orgId, draft.projectId);
    const approvedMediaIds = new Set(facts.media.map((m) => m.mediaId.toLowerCase()));
    const merged = applyItemEdit(withoutDerived(plan.items[index] as unknown as Record<string, unknown>), parsed.data, { month: draft.month, year: draft.year, approvedMediaIds });
    if (!merged.ok) throw new AppError(422, 'PLANNER_ITEM_INVALID', 'Some fields are not valid.', { fieldErrors: merged.fieldErrors });
    if (merged.changed.length === 0) return draft; // nothing really changed: no new version, no "edited" mark

    // The whole plan again, as a generated plan would be checked
    const rawPlan = { strategySummary: plan.strategySummary, paidSharePercent: plan.paidSharePercent, items: plan.items.map((it, i) => (i === index ? merged.item : withoutDerived(it as unknown as Record<string, unknown>))) };
    const validation = validatePlanForDraft(rawPlan, { month: draft.month, year: draft.year, approvedMediaIds });
    if (!validation.ok || !validation.plan) throw new AppError(422, 'PLANNER_ITEM_INVALID', 'The edited plan is not valid.', { issues: (validation.issues ?? []).slice(0, 5) });
    const newPlan = validation.plan;

    // Paid spend must still fit the approved paid budget (and organic shares the organic budget)
    const budget = checkPlanWithinBudget(newPlan.items, draft.budgetAllocation as BudgetAllocation);
    if (!budget.ok) {
      const edited = newPlan.items[index];
      const fieldErrors: Record<string, string> = edited.classification === 'PAID' ? { dailyBudget: budget.issues.join(' ') } : { budgetSharePercent: budget.issues.join(' ') };
      throw new AppError(422, 'PLAN_EXCEEDS_BUDGET', `That change is over budget: ${budget.issues.join(' ')}`, { fieldErrors, issues: budget.issues });
    }

    // Fact check. An edit may not ADD an unsupported claim to its item. Problems already flagged on it before stay flagged (and block approval).
    const report = factCheckPlan(newPlan, facts);
    const before = new Set(((draft.factCheckReport as { items?: Array<{ itemKey: string; issues: string[] }> } | undefined)?.items ?? []).filter((x) => x.itemKey === itemKey).flatMap((x) => x.issues));
    const added = (report.items.find((x) => x.itemKey === itemKey)?.issues ?? []).filter((m) => !before.has(m));
    if (added.length > 0) {
      throw new AppError(422, 'PLANNER_ITEM_FACT_CHECK_FAILED', 'That change adds a claim that is not supported by this property\'s verified details.', { factCheckIssues: added });
    }

    const hash = planContentHash(String(draft.projectId), draft.year, draft.month, newPlan);
    const now = new Date();
    const previous = (draft.itemEdits ?? []).find((e) => e.itemKey === itemKey);
    const entry = { itemKey, fields: [...new Set([...(previous?.fields ?? []), ...merged.changed])], editedAt: now, editedBy: editor };
    const itemEdits = [...(draft.itemEdits ?? []).filter((e) => e.itemKey !== itemKey), entry];

    const updated = await PlannerDraft.findOneAndUpdate(
      { _id: draft._id, organizationId: orgId, status: 'READY', contentHash: draft.contentHash },
      { $set: { generatedPlan: newPlan, factCheckReport: report, contentHash: hash, itemEdits } },
      { new: true }
    );
    if (!updated) throw AppError.conflict('The draft changed while it was being edited. It has been reloaded: please try again.', 'DRAFT_CHANGED');
    return updated;
  },

  /**
   * Fills the draft from the provider. Fails loudly: no provider, a bad answer or an over-budget plan leave the draft as it
   * was (DRAFT, or READY if it already had a plan), with the reason. It never stores or returns made-up content.
   *
   * State safety: the draft is claimed with one atomic write (DRAFT/READY -> GENERATING, or a GENERATING run whose lease
   * expired), and the result is written only if this run still owns the claim. So two clicks run once, approve/discard/split
   * changes are refused while it runs, a crashed run is reclaimed, and a late old run can never overwrite a newer one.
   */
  async generateIntoDraft(organizationId: Types.ObjectId | string, draftId: string, opts: { confirmReplaceEdits?: boolean } = {}): Promise<IPlannerDraft> {
    const orgId = oid(organizationId, 'organization');
    const id = oid(draftId, 'draft');
    const provider = getPlanProvider();
    // Refuse before touching anything when there is no provider
    if (!provider.isConfigured()) throw new AppError(503, 'PLANNER_AI_NOT_CONFIGURED', 'No AI provider is set up for the Monthly Planner yet.');

    const token = randomUUID();
    const now = new Date();
    const claimed = await PlannerDraft.findOneAndUpdate(
      {
        _id: id,
        organizationId: orgId,
        $or: [{ status: { $in: ['DRAFT', 'READY'] } }, { status: 'GENERATING', generationStartedAt: { $lt: new Date(now.getTime() - GENERATION_LEASE_MS) } }],
        // Hand edits are only replaced when the person said so. Part of the claim itself, so an edit that lands just before it cannot be erased unseen.
        ...(opts.confirmReplaceEdits === true ? {} : { 'itemEdits.0': { $exists: false } }),
      },
      { $set: { status: 'GENERATING', generationStartedAt: now, generationToken: token }, $unset: { generationError: 1 } },
      { new: true }
    );
    if (!claimed) {
      const current = await this.getDraft(orgId, draftId); // 404 when it is not this organization's
      const edited = current.itemEdits?.length ?? 0;
      if (edited > 0 && opts.confirmReplaceEdits !== true && ['DRAFT', 'READY'].includes(current.status)) {
        throw AppError.conflict(
          `${edited} item${edited === 1 ? ' has' : 's have'} been edited by hand. Regenerating replaces the whole plan and discards those edits. Confirm to continue.`,
          'EDITS_WOULD_BE_REPLACED',
          { editedItems: edited }
        );
      }
      throw AppError.conflict('This draft cannot be generated in its current state.', 'DRAFT_LOCKED');
    }
    const previousStatus = claimed.generatedPlan ? 'READY' : 'DRAFT';

    /** Writes only while this run still owns the draft */
    const settle = (set: Record<string, unknown>, unset: Record<string, 1> = {}) =>
      PlannerDraft.findOneAndUpdate(
        { _id: id, organizationId: orgId, status: 'GENERATING', generationToken: token },
        { $set: set, $unset: { generationToken: 1, generationStartedAt: 1, ...unset } },
        { new: true }
      );
    let settled = false;
    const revert = async (message: string): Promise<void> => {
      settled = true;
      await settle({ status: previousStatus, generationError: message.slice(0, 500) }).catch(() => null);
    };
    const refuse = async (code: string, message: string, status: number): Promise<never> => {
      await revert(message);
      throw new AppError(status, code, message);
    };

    try {
      // A provider that costs money is counted and capped per organization per day. A refusal here leaves the draft as it was.
      const limits = provider.tracksUsage ? provider.usageLimits?.() : null;
      if (provider.tracksUsage) {
        if (!limits) throw new AppError(503, 'PLANNER_AI_NOT_CONFIGURED', 'No AI provider is set up for the Monthly Planner yet.');
        await plannerUsage.beginRun({ organizationId: orgId, draftId: id, runId: token }, limits);
      }
      const facts = await buildPlannerFacts(orgId, claimed.projectId);
      const request = buildPlanRequest(facts, claimed);
      request.context = { organizationId: String(orgId), draftId: String(id), runId: token };
      const answer = await provider.generatePlan(request);

      const approvedMediaIds = new Set(facts.media.map((m) => m.mediaId.toLowerCase()));
      const validation = validatePlanForDraft(answer.json, { month: claimed.month, year: claimed.year, approvedMediaIds });
      if (!validation.ok || !validation.plan) {
        return await refuse('PLANNER_INVALID_PLAN', `The AI answer was not a valid plan: ${validation.issues.slice(0, 5).join('; ')}`, 422);
      }
      const plan = validation.plan;

      // The user's split wins. Only when none was chosen is the AI's recommendation used (and marked as such).
      const allocation: BudgetAllocation =
        (claimed.budgetAllocation as BudgetAllocation | undefined) ??
        allocateBudget({ totalBudget: claimed.totalMonthlyBudget, paidPercent: plan.paidSharePercent, source: 'AI_PROPOSED' });
      assertAllocationValid(allocation);

      const budget = checkPlanWithinBudget(plan.items, allocation);
      if (!budget.ok) return await refuse('PLAN_EXCEEDS_BUDGET', `The plan is over budget: ${budget.issues.join(' ')}`, 422);

      const report = factCheckPlan(plan, facts);
      const hash = planContentHash(String(claimed.projectId), claimed.year, claimed.month, plan);
      const done = await settle(
        {
          status: 'READY',
          budgetAllocation: allocation,
          generatedPlan: plan,
          factCheckReport: report,
          ai: { provider: answer.provider, model: answer.model },
          promptVersion: request.promptVersion,
          contentHash: hash,
        },
        { generationError: 1, itemEdits: 1 }
      );
      settled = true; // this run's claim is finished, however it ended
      if (!done) throw AppError.conflict('A newer generation replaced this one, so this result was not saved.', 'GENERATION_SUPERSEDED');
      return done;
    } catch (err) {
      if (!settled) await revert(err instanceof AppError ? err.message : 'The AI provider could not produce a plan.');
      throw err instanceof AppError ? err : new AppError(502, 'PLANNER_AI_FAILED', 'The AI provider could not produce a plan.');
    }
  },

  /**
   * A person's approval. Refused unless the plan is generated, passed the fact check and fits the budget. Creates nothing on
   * the Calendar. The write is conditional on the draft still being READY with the very plan that was checked, so a
   * generation or a split change that lands in between makes it fail instead of approving something unchecked.
   */
  async approveDraft(organizationId: Types.ObjectId | string, draftId: string, userId: Types.ObjectId | string): Promise<IPlannerDraft> {
    const draft = await this.getDraft(organizationId, draftId);
    if (draft.status !== 'READY' || !draft.generatedPlan || !draft.budgetAllocation || !draft.contentHash) {
      throw AppError.conflict(draft.status === 'GENERATING' ? 'The draft is still being generated.' : 'Only a generated draft can be approved.', 'DRAFT_NOT_READY');
    }
    if (planContentHash(String(draft.projectId), draft.year, draft.month, draft.generatedPlan) !== draft.contentHash) {
      throw AppError.conflict('The stored plan does not match its content hash.', 'PLAN_CHANGED');
    }
    const report = draft.factCheckReport as { passed?: boolean } | undefined;
    if (!report?.passed) throw AppError.conflict('The plan has unverified claims. Fix them before approving.', 'FACT_CHECK_FAILED');
    const plan = draft.generatedPlan as unknown as MonthlyPlan;
    const check = checkPlanWithinBudget(plan.items, draft.budgetAllocation as BudgetAllocation);
    if (!check.ok) throw AppError.conflict(`The plan is over budget: ${check.issues.join(' ')}`, 'PLAN_EXCEEDS_BUDGET');

    // The stored plan is validated again from scratch, against the property's facts as they are now: a stored report, a hand edit or a
    // changed property record cannot carry an unchecked plan through. A problem found here is saved so the person can see it.
    const facts = await buildPlannerFacts(draft.organizationId, draft.projectId);
    const recheck = validatePlanForDraft(
      { strategySummary: plan.strategySummary, paidSharePercent: plan.paidSharePercent, items: plan.items.map((it) => withoutDerived(it as unknown as Record<string, unknown>)) },
      { month: draft.month, year: draft.year, approvedMediaIds: new Set(facts.media.map((m) => m.mediaId.toLowerCase())) }
    );
    if (!recheck.ok || !recheck.plan) throw AppError.conflict(`The plan no longer passes validation: ${recheck.issues.slice(0, 3).join('; ')}`, 'PLAN_INVALID');
    if (planContentHash(String(draft.projectId), draft.year, draft.month, recheck.plan) !== draft.contentHash) {
      throw AppError.conflict('The stored plan is not the validated plan.', 'PLAN_CHANGED');
    }
    const fresh = factCheckPlan(recheck.plan, facts);
    if (!fresh.passed) {
      await PlannerDraft.updateOne({ _id: draft._id, organizationId: draft.organizationId, status: 'READY', contentHash: draft.contentHash }, { $set: { factCheckReport: fresh } }).catch(() => null);
      throw AppError.conflict('The plan has unverified claims. Fix them before approving.', 'FACT_CHECK_FAILED');
    }

    const approved = await PlannerDraft.findOneAndUpdate(
      { _id: draft._id, organizationId: draft.organizationId, status: 'READY', contentHash: draft.contentHash },
      { $set: { status: 'APPROVED', approvedBy: oid(userId, 'user'), approvedAt: new Date() } },
      { new: true }
    );
    if (!approved) throw AppError.conflict('The draft changed while it was being approved. Review it again.', 'DRAFT_CHANGED');
    return approved;
  },

  /**
   * Frees the project and month for a new draft. Only a DRAFT or READY draft can be discarded. An APPROVED draft keeps its plan
   * and approval record (there is no revision workflow yet), and GENERATING and SAVED drafts are protected too.
   * Repeating it on an already discarded draft is harmless.
   */
  async discardDraft(organizationId: Types.ObjectId | string, draftId: string): Promise<IPlannerDraft> {
    const orgId = oid(organizationId, 'organization');
    const id = oid(draftId, 'draft');
    const discarded = await PlannerDraft.findOneAndUpdate(
      { _id: id, organizationId: orgId, status: { $in: ['DRAFT', 'READY'] } },
      { $set: { status: 'DISCARDED' }, $unset: { activeKey: 1 } },
      { new: true }
    );
    if (discarded) return discarded;
    const draft = await this.getDraft(orgId, draftId);
    if (draft.status === 'DISCARDED') return draft;
    const why: Record<string, string> = {
      GENERATING: 'The draft is being generated.',
      APPROVED: 'An approved draft cannot be discarded.',
      SAVED: 'A draft saved to the Calendar cannot be discarded.',
    };
    throw AppError.conflict(why[draft.status] ?? 'This draft cannot be discarded.', 'DRAFT_LOCKED');
  },
};
