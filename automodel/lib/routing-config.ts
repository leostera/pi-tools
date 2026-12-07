import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ModelRef } from "./config.ts";
import { isRecord, readModelRef } from "./internal.ts";

export interface WeeklyBudgetConfig {
  matchModels: ModelRef[];
  fallback: ModelRef;
  minRemainingPercent: number;
  pace?: { reservePercent: number; tolerancePercent: number };
}

export interface RoutingOptions {
  thinkingLevel?: ThinkingLevel;
  auto?: { primary: ModelRef; fallbacks?: ModelRef[] };
  weeklyBudget?: WeeklyBudgetConfig;
  localModel?: ModelRef;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function readRoutingOptions(value: Record<string, unknown>): RoutingOptions {
  const options: RoutingOptions = {};
  if (value.thinkingLevel !== undefined) {
    const level = THINKING_LEVELS.find(level => level === value.thinkingLevel);
    if (!level) throw new Error("thinkingLevel must be a Pi thinking level.");
    options.thinkingLevel = level;
  }
  if (value.auto !== undefined) {
    if (!isRecord(value.auto)) throw new Error("auto must be an object.");
    const primary = readModelRef(value.auto.primary, "auto.primary");
    options.auto = { primary };
    if (value.auto.fallbacks !== undefined) {
      if (!Array.isArray(value.auto.fallbacks)) throw new Error("auto.fallbacks must be an ordered array of models.");
      const fallbacks = value.auto.fallbacks.map((model, index) => readModelRef(model, `auto.fallbacks[${index}]`));
      const models = [primary, ...fallbacks];
      if (models.some((model, index) => models.slice(0, index).some(previous => sameModel(model, previous)))) {
        throw new Error("auto.primary and auto.fallbacks must name distinct models.");
      }
      options.auto.fallbacks = fallbacks;
    }
  }
  if (value.weeklyBudget !== undefined) options.weeklyBudget = readWeeklyBudget(value.weeklyBudget);
  if (value.localModel !== undefined) options.localModel = readModelRef(value.localModel, "localModel");
  return options;
}

function percent(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`${path} must be a finite percentage from 0 to 100.`);
  }
  return value;
}

function readWeeklyBudget(value: unknown): WeeklyBudgetConfig {
  if (!isRecord(value) || !Array.isArray(value.matchModels) || value.matchModels.length === 0) {
    throw new Error("weeklyBudget.matchModels must be a nonempty array.");
  }
  const matchModels = value.matchModels.map((model, index) => readModelRef(model, `weeklyBudget.matchModels[${index}]`));
  if (matchModels.some(model => model.provider !== "openai-codex")) {
    throw new Error("weeklyBudget currently supports only openai-codex source models.");
  }
  const fallback = readModelRef(value.fallback, "weeklyBudget.fallback");
  if (matchModels.some(model => sameModel(model, fallback))) {
    throw new Error("weeklyBudget.fallback must not be a guarded source model.");
  }
  const policy: WeeklyBudgetConfig = {
    matchModels, fallback,
    minRemainingPercent: percent(value.minRemainingPercent, "weeklyBudget.minRemainingPercent"),
  };
  if (value.pace !== undefined) {
    if (!isRecord(value.pace)) throw new Error("weeklyBudget.pace must be an object.");
    policy.pace = {
      reservePercent: percent(value.pace.reservePercent, "weeklyBudget.pace.reservePercent"),
      tolerancePercent: percent(value.pace.tolerancePercent, "weeklyBudget.pace.tolerancePercent"),
    };
  }
  return policy;
}

export function sameModel(left: ModelRef, right: ModelRef): boolean {
  return left.provider === right.provider && left.model === right.model;
}
