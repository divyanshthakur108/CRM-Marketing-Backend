import type { IPlanProvider, PlanGenerationRequest, PlanGenerationResult } from '../../src/modules/planner/planProvider.js';

/** Test-only AI plan provider. It returns whatever the test hands it and never touches the network. */
export class FakePlanProvider implements IPlanProvider {
  readonly name = 'fake';
  calls: PlanGenerationRequest[] = [];
  configured = true;
  constructor(private answer: unknown | ((req: PlanGenerationRequest) => unknown) = {}) {}

  setAnswer(answer: unknown | ((req: PlanGenerationRequest) => unknown)) {
    this.answer = answer;
  }
  isConfigured() {
    return this.configured;
  }
  async generatePlan(req: PlanGenerationRequest): Promise<PlanGenerationResult> {
    this.calls.push(req);
    const json = typeof this.answer === 'function' ? (this.answer as (r: PlanGenerationRequest) => unknown)(req) : this.answer;
    return { json, provider: 'fake', model: 'fake-model-1' };
  }
}
