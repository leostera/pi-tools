import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelFallbackConfig, ModelRef } from "./config.ts";
import { modelRefKey } from "./config.ts";
import { OpenAIUsage } from "./openai-usage.ts";
import { sameModel } from "./routing-config.ts";
import { decideWeeklyBudget, type BudgetDecision } from "./weekly-budget.ts";

export interface BudgetRoute {
  target: ModelRef;
  decision?: BudgetDecision;
}

export async function budgetRoute(
  candidate: ModelRef, config: ModelFallbackConfig, usage: OpenAIUsage, ctx: ExtensionContext, signal?: AbortSignal,
): Promise<BudgetRoute> {
  const policy = config.weeklyBudget;
  if (!config.enabled || !policy || !policy.matchModels.some(model => sameModel(candidate, model))) return { target: candidate };
  const decision = decideWeeklyBudget(policy, await usage.read(ctx, signal));
  signal?.throwIfAborted();
  return { target: decision.action === "fallback" ? policy.fallback : candidate, decision };
}

export function budgetLabel(route: BudgetRoute): string {
  const decision = route.decision;
  if (!decision) return "";
  const allowance = decision.kind === "measured"
    ? ` ${decision.remainingPercent.toFixed(1)}% left; need ${decision.requiredPercent.toFixed(1)}%; reset ${new Date(decision.resetsAt).toISOString()}.`
    : "";
  return `${modelRefKey(route.target)}: ${decision.reason}${allowance}`;
}
