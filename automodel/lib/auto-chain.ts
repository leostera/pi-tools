import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelFallbackConfig, ModelRef } from "./config.ts";
import { modelRefKey } from "./config.ts";
import { sameModel } from "./routing-config.ts";

/** Undefined preserves status/reason-based rule routing; [] explicitly means one primary. */
export function autoChain(config: ModelFallbackConfig): ModelRef[] | undefined {
  if (!config.auto || config.auto.fallbacks === undefined) return;
  return [config.auto.primary, ...config.auto.fallbacks];
}

export function nextAutoModel(config: ModelFallbackConfig, source: ModelRef, excluded: ReadonlySet<string>): ModelRef | undefined {
  const models = autoChain(config);
  if (!models) return;
  const index = models.findIndex(model => sameModel(model, source));
  return models.slice(index + 1).find(model => !excluded.has(modelRefKey(model)));
}

export function nextAvailableAutoModel(
  config: ModelFallbackConfig, source: ModelRef, excluded: ReadonlySet<string>, ctx: ExtensionContext,
): ModelRef | undefined {
  const skipped = new Set(excluded);
  let candidate = nextAutoModel(config, source, skipped);
  while (candidate) {
    const model = ctx.modelRegistry.find(candidate.provider, candidate.model);
    if (model && model.api !== "pi-virtual" && ctx.modelRegistry.hasConfiguredAuth(model)) return candidate;
    skipped.add(modelRefKey(candidate));
    candidate = nextAutoModel(config, candidate, skipped);
  }
}
