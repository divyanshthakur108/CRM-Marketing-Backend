/**
 * Monthly budget split for the AI Monthly Planner: one combined budget = organic content production + paid Facebook Ads.
 *
 * Money is whole rupees only and every calculation uses BigInt, so no floating-point drift can make the two parts
 * add up to more (or less) than the approved total. The AI may later recommend a percentage; it never decides an amount.
 * Nothing here invents a production cost: it only splits the number the user approved.
 */
import { AppError } from '../../utils/AppError.js';

/** 100.00% expressed in basis points (1 bp = 0.01%) */
export const FULL_BASIS_POINTS = 10_000;
/** Large enough for any real monthly budget, small enough that total x basis points stays a safe integer anyway */
export const MAX_MONTHLY_BUDGET = 100_000_000_000;

export interface BudgetAllocation {
  /** The approved combined monthly budget, in whole rupees */
  totalBudget: number;
  /** Organic content production (shoots, editing, design). Receives any rounding remainder. */
  organicContent: number;
  /** Paid Facebook Ads media spend */
  paidFacebookAds: number;
  organicBasisPoints: number;
  paidBasisPoints: number;
  /** USER = typed by the person; AI_PROPOSED = recommended by the planner, still editable before approval */
  source: 'USER' | 'AI_PROPOSED';
  /** Where the rounding remainder (always under 1 rupee per part) was placed */
  remainderTo: 'ORGANIC';
}

function wholeRupees(value: unknown, label: string, { min }: { min: number }): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw AppError.badRequest(`${label} must be a finite number.`, 'INVALID_BUDGET');
  if (!Number.isInteger(value)) throw AppError.badRequest(`${label} must be a whole number of rupees.`, 'INVALID_BUDGET');
  if (value < min) throw AppError.badRequest(`${label} cannot be ${min === 0 ? 'negative' : 'below ' + min}.`, 'INVALID_BUDGET');
  if (!Number.isSafeInteger(value) || value > MAX_MONTHLY_BUDGET) throw AppError.badRequest(`${label} is too large.`, 'INVALID_BUDGET');
  return value;
}

/** A percentage (0-100, at most two decimals) as basis points */
export function percentToBasisPoints(percent: unknown, label = 'Percentage'): number {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) throw AppError.badRequest(`${label} must be a finite number.`, 'INVALID_BUDGET');
  if (percent < 0 || percent > 100) throw AppError.badRequest(`${label} must be between 0 and 100.`, 'INVALID_BUDGET');
  return Math.round(percent * 100);
}

/**
 * Splits the total between paid Facebook Ads and organic content.
 * Paid = floor(total x paid share). Organic = the rest, so the two always add up to the total exactly.
 */
export function allocateBudget(input: { totalBudget: number; paidPercent: number; source?: 'USER' | 'AI_PROPOSED' }): BudgetAllocation {
  const total = wholeRupees(input.totalBudget, 'Monthly budget', { min: 1 });
  const paidBasisPoints = percentToBasisPoints(input.paidPercent, 'Paid ads share');
  const paid = Number((BigInt(total) * BigInt(paidBasisPoints)) / BigInt(FULL_BASIS_POINTS));
  const organic = total - paid;
  const allocation: BudgetAllocation = {
    totalBudget: total,
    organicContent: organic,
    paidFacebookAds: paid,
    organicBasisPoints: FULL_BASIS_POINTS - paidBasisPoints,
    paidBasisPoints,
    source: input.source ?? 'USER',
    remainderTo: 'ORGANIC',
  };
  assertAllocationValid(allocation);
  return allocation;
}

/** Re-checks a stored or edited allocation. Throws unless organic + paid equals the total and nothing is negative. */
export function assertAllocationValid(a: BudgetAllocation): void {
  const total = wholeRupees(a.totalBudget, 'Monthly budget', { min: 1 });
  const organic = wholeRupees(a.organicContent, 'Organic content budget', { min: 0 });
  const paid = wholeRupees(a.paidFacebookAds, 'Paid ads budget', { min: 0 });
  if (organic + paid !== total) {
    throw AppError.badRequest(
      `Organic (${organic}) plus paid (${paid}) must equal the monthly budget (${total}).`,
      'BUDGET_MISMATCH'
    );
  }
  const bp = a.organicBasisPoints + a.paidBasisPoints;
  if (bp !== FULL_BASIS_POINTS) throw AppError.badRequest('Organic and paid shares must add up to 100%.', 'BUDGET_MISMATCH');
}

/**
 * Splits a whole-rupee amount across weights with the largest-remainder method.
 * The parts always add up to the amount exactly. Used to turn item shares into rupee amounts.
 */
export function distributeByWeights(amount: number, weights: number[]): number[] {
  wholeRupees(amount, 'Amount', { min: 0 });
  if (weights.length === 0) return [];
  if (weights.some((w) => typeof w !== 'number' || !Number.isFinite(w) || w < 0)) {
    throw AppError.badRequest('Weights must be finite numbers that are not negative.', 'INVALID_BUDGET');
  }
  // Weights become integers (basis points) so the maths stays exact
  const w = weights.map((x) => BigInt(Math.round(x * 100)));
  const sum = w.reduce((s, x) => s + x, 0n);
  if (sum === 0n) return weights.map(() => 0);
  const A = BigInt(amount);
  const parts = w.map((x) => (A * x) / sum);
  const rems = w.map((x, i) => ({ i, r: (A * x) % sum }));
  let left = Number(A - parts.reduce((s, x) => s + x, 0n));
  rems.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  const out = parts.map((p) => Number(p));
  for (let k = 0; left > 0 && k < rems.length; k++, left--) out[rems[k].i] += 1;
  return out;
}

export interface PlanBudgetItem {
  itemKey: string;
  classification: 'ORGANIC' | 'PAID';
  /** Organic items: share of the organic content budget, in percent (at most two decimals). Informational for paid items. */
  budgetSharePercent: number;
  /** Paid items */
  dailyBudget?: number | null;
  durationDays?: number | null;
  totalSuggestedSpend?: number | null;
}

export interface PlanBudgetCheck {
  ok: boolean;
  issues: string[];
  paidSpend: number;
  organicSpend: number;
  /** Rupees assigned to each organic item (largest-remainder split of what its shares claim) */
  organicByItem: Record<string, number>;
}

const isWhole = (n: unknown, min: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= min;
/** True when the number has at most two decimals, so percent -> basis points is exact */
export const hasTwoDecimals = (n: number): boolean => Number.isFinite(n) && Math.abs(n * 100 - Math.round(n * 100)) < 1e-9;

/**
 * Checks a generated (or later hand-edited) plan against the allocation. It re-checks every rule itself and trusts nothing:
 *  - each paid item: daily budget x duration days = its total spend, all whole rupees, nothing negative;
 *  - all paid items together fit inside the paid pot;
 *  - organic shares (percent of the organic pot, two decimals) add up to at most 100%, and the rupees they turn into
 *    (largest-remainder split) never exceed the organic pot;
 *  - paid + organic never exceed the approved total.
 * It never "fixes" anything silently.
 */
export function checkPlanWithinBudget(items: PlanBudgetItem[], allocation: BudgetAllocation): PlanBudgetCheck {
  assertAllocationValid(allocation);
  const issues: string[] = [];

  const paidItems = items.filter((i) => i.classification === 'PAID');
  const organicItems = items.filter((i) => i.classification === 'ORGANIC');

  let paidSpend = 0;
  for (const i of paidItems) {
    if (!isWhole(i.totalSuggestedSpend, 0)) {
      issues.push(`${i.itemKey}: total spend must be a whole, non-negative number of rupees.`);
      continue;
    }
    if (i.dailyBudget !== undefined || i.durationDays !== undefined) {
      if (!isWhole(i.dailyBudget, 0) || !isWhole(i.durationDays, 1) || i.dailyBudget * i.durationDays !== i.totalSuggestedSpend) {
        issues.push(`${i.itemKey}: daily budget x duration must equal the total spend.`);
      }
    }
    paidSpend += i.totalSuggestedSpend;
  }
  if (paidSpend > allocation.paidFacebookAds) {
    issues.push(`Paid items add up to ${paidSpend}, more than the paid ads budget of ${allocation.paidFacebookAds}.`);
  }

  let shareBp = 0;
  let sharesValid = true;
  for (const i of organicItems) {
    if (typeof i.budgetSharePercent !== 'number' || !Number.isFinite(i.budgetSharePercent) || i.budgetSharePercent < 0 || i.budgetSharePercent > 100 || !hasTwoDecimals(i.budgetSharePercent)) {
      issues.push(`${i.itemKey}: the budget share must be between 0 and 100 with at most two decimals.`);
      sharesValid = false;
    } else {
      shareBp += Math.round(i.budgetSharePercent * 100);
    }
  }
  if (shareBp > FULL_BASIS_POINTS) {
    issues.push(`Organic item shares add up to ${shareBp / 100}%, more than 100% of the organic content budget.`);
  }

  const organicByItem: Record<string, number> = {};
  let organicSpend = 0;
  if (sharesValid && shareBp <= FULL_BASIS_POINTS) {
    const claimed = Number((BigInt(allocation.organicContent) * BigInt(shareBp)) / BigInt(FULL_BASIS_POINTS));
    const parts = distributeByWeights(claimed, organicItems.map((i) => i.budgetSharePercent));
    organicItems.forEach((i, idx) => (organicByItem[i.itemKey] = parts[idx]));
    organicSpend = parts.reduce((s, x) => s + x, 0);
    if (organicSpend > allocation.organicContent) issues.push('Organic amounts are above the organic content budget.');
  }

  if (paidSpend + organicSpend > allocation.totalBudget) {
    issues.push('The plan as a whole is above the approved monthly budget.');
  }
  return { ok: issues.length === 0, issues, paidSpend, organicSpend, organicByItem };
}
