import type { PlannerFacts } from './verifiedFacts.js';
import type { IPlannerDraft } from '../../models/PlannerDraft.js';
import { monthlyPlanJsonSchema } from './planSchema.js';
import type { PlanGenerationRequest } from './planProvider.js';

/** Bump whenever the wording changes: it is stored on every draft */
export const PROMPT_VERSION = 'planner-v2';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Builds the request for a draft. Only verified facts go in; no owner contacts, private notes or storage details exist in `facts`. */
export function buildPlanRequest(
  facts: PlannerFacts,
  draft: Pick<IPlannerDraft, 'month' | 'year' | 'totalMonthlyBudget' | 'budgetAllocation' | 'preferences'>
): PlanGenerationRequest {
  const a = draft.budgetAllocation;
  /** The budget is the client's ads budget: nothing is set aside for content production */
  const adsOnly = !!a && a.organicContent === 0;
  const system = [
    'You plan one month of real-estate marketing for ONE property, as structured JSON.',
    'Facts about the property:',
    facts.factsBlock,
    facts.rules,
    '- Only say a home type is available if it is listed under Available units now. Other types may be mentioned only as part of the property, never as available.',
    '- Suggest only the approved media ids listed above; use null when none fits. Never invent an id.',
    '- Instagram items are planned only (a person posts them by hand). Paid ads are Facebook only.',
    '- Every date must fall inside the month asked for. Paid total spend = daily budget x duration days.',
  ].join('\n');
  const user = [
    `Plan ${MONTHS[draft.month - 1]} ${draft.year} for ${facts.project.name}.`,
    adsOnly
      ? `Monthly paid Facebook Ads budget: INR ${draft.totalMonthlyBudget}. Content production is covered separately and is NOT paid from this budget: set budgetSharePercent to 0 for every organic item and set paidSharePercent to 100. Paid items together must fit inside the ads budget.`
      : `Combined monthly budget: INR ${draft.totalMonthlyBudget} (content production + paid Facebook Ads).`,
    adsOnly
      ? ''
      : a
        ? `Split: organic content INR ${a.organicContent}, paid Facebook Ads INR ${a.paidFacebookAds}. Paid items must fit inside the paid amount.`
        : 'Recommend the share for paid Facebook Ads in paidSharePercent.',
    draft.preferences?.organicPostsPerWeek != null ? `Organic posts per week: ${draft.preferences.organicPostsPerWeek}.` : '',
    draft.preferences?.paidCampaignCount != null ? `Paid campaigns: ${draft.preferences.paidCampaignCount}.` : '',
    draft.preferences?.languages?.length ? `Languages: ${draft.preferences.languages.join(', ')}.` : '',
    draft.preferences?.notes ? `Notes from the user: ${draft.preferences.notes}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  return { systemPrompt: system, userPrompt: user, promptVersion: PROMPT_VERSION, jsonSchema: monthlyPlanJsonSchema() };
}
