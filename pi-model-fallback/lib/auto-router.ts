import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { ModelFallbackConfig, ModelRef } from "./config.ts";
import { modelRefKey } from "./config.ts";
import { budgetLabel, budgetRoute } from "./budget-routing.ts";
import type { OpenAIUsage } from "./openai-usage.ts";
import { findActiveStateEntry, shouldProbeRecovery, type FallbackState } from "./state.ts";
import { DEFAULT_RECOVERY_PROBE_MS } from "./cooldown.ts";
import { sameModel } from "./routing-config.ts";

export const AUTO_PROVIDER = "pi-tools";
export const AUTO_MODEL = "auto";

export function isAutoModel(model?: { provider: string; id: string }): boolean {
  return model?.provider === AUTO_PROVIDER && model.id === AUTO_MODEL;
}

interface AutoState { model: ModelRef }

interface Dependencies {
  config(ctx: ExtensionContext): Promise<ModelFallbackConfig | undefined>;
  state(ctx: ExtensionContext): Promise<FallbackState | undefined>;
  usage: OpenAIUsage;
  dispatched(model: ModelRef): void;
  probe(model: ModelRef): void;
}

function candidateForRequest(request: ModelRouteRequest<AutoState>, primary: ModelRef, pending?: ModelRef): ModelRef {
  if (pending) return pending;
  if (request.reason === "user" || request.reason === "direct") return primary;
  if (request.failed) return { provider: request.failed.model.provider, model: request.failed.model.id };
  return request.state?.model ?? primary;
}

export function registerAutoRouter(pi: ExtensionAPI, dependencies: Dependencies) {
  let queued: ModelRef | undefined;
  pi.registerVirtualModel<AutoState>({
    provider: AUTO_PROVIDER, id: AUTO_MODEL, name: "Auto (budget-aware)",
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    async route(request, ctx) {
      const config = await dependencies.config(ctx);
      if (!config?.auto) throw new Error("Configure auto.primary in model-fallback/config.json before selecting pi-tools/auto.");
      request.signal?.throwIfAborted();
      const pending = request.reason === "direct" ? undefined : queued;
      if (request.reason !== "direct") queued = undefined;
      let candidate = candidateForRequest(request, config.auto.primary, pending);
      const state = config.enabled ? await dependencies.state(ctx) : undefined;
      if (config.enabled && !state) throw new Error("Auto cannot read its cooldown state; refusing an unprotected dispatch.");
      const seen = new Set<string>();
      let label: string | undefined;
      while (config.enabled) {
        const key = modelRefKey(candidate);
        if (seen.has(key)) throw new Error("Auto cooldown chain contains a cycle.");
        seen.add(key);
        const active = state && findActiveStateEntry(state, candidate);
        if (active) {
          if (shouldProbeRecovery(active, Date.now(), config.recoveryProbeMs ?? DEFAULT_RECOVERY_PROBE_MS)) {
            dependencies.probe(candidate);
          } else {
            candidate = active.fallback;
            continue;
          }
        }
        const budget = await budgetRoute(candidate, config, dependencies.usage, ctx, request.signal);
        label = budgetLabel(budget) || label;
        if (sameModel(candidate, budget.target)) break;
        // A budget fallback can have its own error cooldown; resolve both policies together.
        candidate = budget.target;
      }
      const target = candidate;
      const model = ctx.modelRegistry.find(target.provider, target.model);
      if (!model || model.api === "pi-virtual") throw new Error(`Auto target must be a registered physical model: ${modelRefKey(target)}`);
      request.signal?.throwIfAborted();
      if (request.reason !== "direct") dependencies.dispatched(target);
      ctx.ui.setStatus("model-budget", label);
      const current = request.state;
      return {
        model, thinkingLevel: config.thinkingLevel ?? request.thinkingLevel,
        state: current && sameModel(current.model, target) ? current : { model: target },
      };
    },
  });
  return {
    queue(target: ModelRef) { queued = target; },
    clear() { queued = undefined; },
  };
}
