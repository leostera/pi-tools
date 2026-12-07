import { isRecord } from "./internal.ts";
import type { WeeklyBudgetConfig } from "./routing-config.ts";

export const WEEK_SECONDS = 7 * 24 * 60 * 60;

export interface WeeklyWindow {
  usedPercent: number;
  resetsAt: number;
  observedAt: number;
}

export type WeeklyUsage =
  | { kind: "known"; window: WeeklyWindow }
  | { kind: "unknown"; reason: string };

export type BudgetDecision =
  | { kind: "unavailable"; action: "fallback"; reason: string }
  | {
      kind: "measured";
      action: "primary" | "fallback";
      reason: string;
      remainingPercent: number;
      requiredPercent: number;
      resetsAt: number;
    };

function parseWindow(used: unknown, duration: unknown, reset: unknown, now: number): WeeklyWindow | undefined {
  if (duration !== WEEK_SECONDS || typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return;
  if (typeof reset !== "number" || !Number.isSafeInteger(reset) || reset * 1000 <= now || reset * 1000 > now + WEEK_SECONDS * 1000) return;
  return { usedPercent: used, resetsAt: reset * 1000, observedAt: now };
}

/** The default Codex pool only; additional model pools are not interchangeable. */
export function parseUsagePayload(payload: unknown, now = Date.now()): WeeklyWindow | undefined {
  if (!isRecord(payload) || !isRecord(payload.rate_limit)) return;
  for (const key of ["primary_window", "secondary_window"]) {
    const raw = payload.rate_limit[key];
    if (!isRecord(raw)) continue;
    const window = parseWindow(raw.used_percent, raw.limit_window_seconds, raw.reset_at, now);
    if (window) return window;
  }
}

export function parseUsageHeaders(headers: Record<string, string>, now = Date.now()): WeeklyWindow | undefined {
  for (const slot of ["primary", "secondary"]) {
    const prefix = `x-codex-${slot}-`;
    const values = ["used-percent", "window-minutes", "reset-at"].map(suffix => headers[prefix + suffix]);
    if (values.some(value => value === undefined || value.trim() === "")) continue;
    const [used, minutes, reset] = values.map(Number);
    const window = parseWindow(used, minutes * 60, reset, now);
    if (window) return window;
  }
}

export function parseUsageEvent(payload: unknown, now = Date.now()): WeeklyWindow | undefined {
  if (!isRecord(payload) || payload.type !== "codex.rate_limits" || !isRecord(payload.rate_limits)) return;
  const pool = payload.metered_limit_name ?? payload.limit_name;
  if (pool !== undefined && pool !== "codex") return;
  for (const slot of ["primary", "secondary"]) {
    const raw = payload.rate_limits[slot];
    if (!isRecord(raw)) continue;
    const duration = typeof raw.window_minutes === "number" ? raw.window_minutes * 60 : undefined;
    const window = parseWindow(raw.used_percent, duration, raw.reset_at, now);
    if (window) return window;
  }
}

export function decideWeeklyBudget(policy: WeeklyBudgetConfig, usage: WeeklyUsage, now = Date.now()): BudgetDecision {
  if (usage.kind === "unknown") return { kind: "unavailable", action: "fallback", reason: `Weekly usage unavailable: ${usage.reason}` };
  const { window } = usage;
  if (window.observedAt > now || now - window.observedAt >= 60_000 || window.resetsAt <= now) {
    return { kind: "unavailable", action: "fallback", reason: "Weekly usage is stale; a fresh observation is required." };
  }
  const remainingPercent = 100 - window.usedPercent;
  const fractionLeft = Math.min(1, (window.resetsAt - now) / (WEEK_SECONDS * 1000));
  const paceRequired = policy.pace
    ? policy.pace.reservePercent + (100 - policy.pace.reservePercent) * fractionLeft - policy.pace.tolerancePercent
    : 0;
  const requiredPercent = Math.max(policy.minRemainingPercent, paceRequired);
  const action = remainingPercent < requiredPercent ? "fallback" : "primary";
  const reason = action === "primary"
    ? "Weekly allowance is within budget."
    : remainingPercent < policy.minRemainingPercent
      ? `Weekly allowance below the ${policy.minRemainingPercent}% remaining floor.`
      : "Weekly spending is ahead of the reset-aware pace.";
  return { kind: "measured", action, reason, remainingPercent, requiredPercent, resetsAt: window.resetsAt };
}
