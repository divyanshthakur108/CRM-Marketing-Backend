/**
 * Provider abstraction for AI monthly plans.
 *
 * The planner talks only to `IPlanProvider`. OpenAI (the confirmed target) will be one implementation in a later phase;
 * Gemini or any other can be swapped in without touching the planner. Nothing in this file calls the network.
 *
 * Production default: NotConfiguredPlanProvider, which refuses clearly. The planner never fabricates a plan.
 */
import { AppError } from '../../utils/AppError.js';
import { openAiPlanProvider } from './openAiProvider.js';

export interface PlanGenerationRequest {
  systemPrompt: string;
  userPrompt: string;
  promptVersion: string;
  /** JSON Schema the answer must follow (strict structured output) */
  jsonSchema: Record<string, unknown>;
  /** Who and what this run is for: lets a real provider record usage against the right organization and draft */
  context?: { organizationId: string; draftId: string; runId: string };
}

export interface PlanGenerationResult {
  /** The provider's parsed JSON answer, unvalidated. The planner validates it; a provider is never trusted. */
  json: unknown;
  provider: string;
  model: string;
}

export interface IPlanProvider {
  readonly name: string;
  /** True for providers that cost money: their runs are counted and capped per organization per day */
  readonly tracksUsage?: boolean;
  /** The daily caps to enforce for this provider (only meaningful when tracksUsage is true) */
  usageLimits?(): { dailyCostCapUsd: number; dailyMaxRuns: number } | null;
  isConfigured(): boolean;
  generatePlan(request: PlanGenerationRequest): Promise<PlanGenerationResult>;
}

/** Used only if nothing else is installed. Refuses; returns no content. */
export class NotConfiguredPlanProvider implements IPlanProvider {
  readonly name = 'none';
  isConfigured(): boolean {
    return false;
  }
  async generatePlan(): Promise<PlanGenerationResult> {
    throw new AppError(503, 'PLANNER_AI_NOT_CONFIGURED', 'No AI provider is set up for the Monthly Planner yet.');
  }
}

let override: IPlanProvider | null = null;

/** Tests install a fake provider here */
export function setPlanProviderOverride(provider: IPlanProvider | null): void {
  override = provider;
}

/**
 * The provider in use: a test's fake, otherwise the OpenAI provider. That provider reports "not configured" and refuses unless
 * the server environment explicitly enables it, so a missing key fails safely and nothing is ever made up.
 */
export function getPlanProvider(): IPlanProvider {
  return override ?? openAiPlanProvider;
}
