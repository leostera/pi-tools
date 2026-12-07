import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  analyzeRuleWarnings,
  defaultConfig,
  findFallback,
  modelKey,
  modelRefKey,
  validateConfigShape,
  type ModelFallbackConfig,
  type ModelRef,
  type RuleWarning,
} from "../lib/config.js";
import { parseReasonFromErrorMessage, parseStatusFromErrorMessage } from "../lib/error-status.js";
import { cooldownMsFor, cooldownMsFromHeaders, DEFAULT_RECOVERY_PROBE_MS, remainingLabel } from "../lib/cooldown.js";
import { isTransientRateLimit } from "../lib/transient.js";
import {
  findActiveStateEntry,
  readState,
  removeStateEntry,
  shouldProbeRecovery,
  updateState,
  upsertStateEntry,
  writeState,
  type FallbackState,
} from "../lib/state.js";
import { isRecord } from "../lib/internal.ts";
import { modelFallbackPaths, readConfig, writeConfig, type ModelFallbackPaths } from "../lib/storage.js";

import { isAutoModel, registerAutoRouter } from "../lib/auto-router.ts";
import { autoChain, nextAvailableAutoModel } from "../lib/auto-chain.ts";
import { createAutoFooter } from "../lib/auto-footer.ts";
import { budgetLabel, budgetRoute } from "../lib/budget-routing.ts";
import { OpenAIUsage } from "../lib/openai-usage.ts";
import { registerLocalTask } from "../lib/local-task.ts";
import { sameModel } from "../lib/routing-config.ts";
import { decideWeeklyBudget, parseUsageEvent, parseUsageHeaders } from "../lib/weekly-budget.ts";

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const STATUS_KEY = "model-fallback";

export default function modelFallback(pi: ExtensionAPI) {
  let paths: ModelFallbackPaths = modelFallbackPaths(getAgentDir());
  let pathsResolvedForCwd: string | undefined;
  let config: ModelFallbackConfig | undefined;
  let state: FallbackState | undefined;
  let originalModelKey: string | undefined;
  let activeFallbackKey: string | undefined;
  let lastFallbackReason: string | undefined;
  // Set when a transient entry is old enough to retry the source model instead
  // of preselecting the fallback. A successful turn from it clears the entry.
  let probeSource: ModelRef | undefined;
  // Models already fallen back to during this run (plus the original). A cascade may only
  // target a model never visited, which makes chains (free → kimi → glm) safe while
  // preventing A→B→A ping-pong with circular rules.
  let visitedFallbackKeys = new Set<string>();
  let cancelled = false;
  let generation = 0;
  let switching = false;
  let uiPromptOpen = false;
  let removeTerminalListener: (() => void) | undefined;
  let responseFailure: { modelKey: string; status: number; headers: Record<string, string> } | undefined;
  let pendingFailure: { source: ModelRef; status: number; reason?: string; transient: boolean; entryId: string; headers: Record<string, string> } | undefined;

  const usage = new OpenAIUsage();
  const autoFooter = createAutoFooter(pi);
  let lastAutoModel: ModelRef | undefined;
  const autoRouter = registerAutoRouter(pi, {
    config: loadConfig, state: loadState, usage,
    tried: () => visitedFallbackKeys,
    dispatched(model, ctx) {
      lastAutoModel = model;
      visitedFallbackKeys.add(modelRefKey(model));
      autoFooter.show(ctx, model);
    },
    probe(model) { probeSource = model; },
  });
  registerLocalTask(pi, loadConfig);

  function cancelFallback(): void {
    cancelled = true;
    invalidatePending();
  }

  // Drop fallback work computed from superseded state without disabling fallback
  // for the rest of the run (unlike cancelFallback).
  function invalidatePending(): void {
    generation += 1;
    pendingFailure = undefined;
    autoRouter.clear();
  }

  pi.on("session_start", async (_event, ctx) => {
    // Clear the persistent allowance banner left by earlier versions; details are on demand.
    ctx.ui.setStatus("model-budget", undefined);
    removeTerminalListener?.();
    if (ctx.mode === "tui") {
      removeTerminalListener = ctx.ui.onTerminalInput((data) => {
        if ((pendingFailure || switching) && !uiPromptOpen && getKeybindings().matches(data, "app.interrupt")) cancelFallback();
        // Observe cancellation without consuming autocomplete, overlay, or editor input.
        return undefined;
      });
    }
    if (isAutoModel(ctx.model)) await restoreAutoFooter(ctx);
  });
  pi.on("ui_prompt_start", () => { uiPromptOpen = true; });
  pi.on("ui_prompt_end", () => { uiPromptOpen = false; });
  pi.on("session_shutdown", (_event, ctx) => {
    cancelFallback();
    usage.clear();
    autoFooter.clear(ctx);
    removeTerminalListener?.();
    removeTerminalListener = undefined;
  });
  pi.on("session_before_switch", cancelFallback);
  pi.on("session_before_tree", cancelFallback);

  function syncPaths(ctx: ExtensionContext): void {
    if (pathsResolvedForCwd === ctx.cwd) return;
    pathsResolvedForCwd = ctx.cwd;
    paths = shouldUseProjectLocalState(ctx) ? modelFallbackPaths(join(ctx.cwd, ".pi")) : modelFallbackPaths(getAgentDir());
  }

  async function loadConfig(ctx: ExtensionContext): Promise<ModelFallbackConfig | undefined> {
    try {
      syncPaths(ctx);
      config = await readConfig(paths.config);
      return config;
    } catch (error) {
      ctx.ui.notify(`Model fallback config error: ${errorMessage(error)}`, "warning");
      return undefined;
    }
  }

  async function loadState(ctx: ExtensionContext): Promise<FallbackState | undefined> {
    try {
      syncPaths(ctx);
      // Prune the snapshot for selection, but never write a stale read back over another session.
      // Mutating transactions prune the current on-disk state while holding the state lock.
      state = await readState(paths.state);
      return state;
    } catch (error) {
      ctx.ui.notify(`Model fallback state error: ${errorMessage(error)}`, "warning");
      return undefined;
    }
  }

  async function restoreAutoFooter(ctx: ExtensionContext): Promise<void> {
    if (!isAutoModel(ctx.model)) { autoFooter.clear(ctx); return; }
    const entries = ctx.sessionManager.getBranch();
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.provider !== "pi-tools") {
        autoFooter.show(ctx, { provider: entry.message.provider, model: entry.message.model });
        return;
      }
    }
    const loaded = config ?? await loadConfig(ctx);
    if (loaded?.auto) autoFooter.show(ctx, loaded.auto.primary);
  }

  pi.on("session_tree", async (_event, ctx) => { await restoreAutoFooter(ctx); });

  function updateStatus(ctx: ExtensionContext): void {
    ctx.ui.setStatus(STATUS_KEY, activeFallbackKey ? `fallback:${activeFallbackKey}` : undefined);
  }

  async function applyPersistentFallback(ctx: ExtensionContext): Promise<void> {
    const current = ctx.model;
    if (!current || isAutoModel(current)) return;
    const loadedConfig = config ?? (await loadConfig(ctx));
    if (!loadedConfig?.enabled) return;
    const loadedState = state ?? (await loadState(ctx));
    if (!loadedState) return;

    const active = findActiveStateEntry(loadedState, modelToRef(current));
    if (!active) return;

    // A transient (overload/throttling) cooldown must not hide a healthy model:
    // once the entry ages past the probe window, retry the source model and let
    // the normal failure path re-persist an entry if it is still failing.
    if (shouldProbeRecovery(active, Date.now(), loadedConfig.recoveryProbeMs ?? DEFAULT_RECOVERY_PROBE_MS)) {
      probeSource = modelToRef(current);
      ctx.ui.notify(
        `Model fallback: retrying ${modelRefKey(probeSource)} instead of preselecting ${modelRefKey(active.fallback)} (${active.status} transient cooldown from ${active.createdAt}).`,
        "info",
      );
      return;
    }

    const fallbackModel = ctx.modelRegistry.find(active.fallback.provider, active.fallback.model);
    if (!fallbackModel) {
      ctx.ui.notify(`Model fallback state target missing: ${modelRefKey(active.fallback)}`, "warning");
      return;
    }

    originalModelKey = modelKey(current);
    activeFallbackKey = modelRefKey(active.fallback);
    visitedFallbackKeys = new Set([originalModelKey, activeFallbackKey]);
    lastFallbackReason = `persistent ${active.status} from ${originalModelKey} until ${active.until}`;
    updateStatus(ctx);
    let ok = false;
    switching = true;
    try {
      ok = await pi.setModel(fallbackModel);
    } finally {
      switching = false;
    }
    if (!ok) {
      ctx.ui.notify(`Model fallback auth unavailable: ${modelRefKey(active.fallback)}`, "warning");
      originalModelKey = undefined;
      activeFallbackKey = undefined;
      lastFallbackReason = undefined;
      visitedFallbackKeys = new Set();
      updateStatus(ctx);
      return;
    }
    if (loadedConfig.thinkingLevel) pi.setThinkingLevel(loadedConfig.thinkingLevel);
    updateStatus(ctx);
    ctx.ui.notify(`Model fallback preselected: ${originalModelKey} → ${activeFallbackKey} until ${active.until}.`, "warning");
  }

  async function persistFailure(source: ModelRef, status: number, headers: Record<string, string>, ctx: ExtensionContext, isCancelled: () => boolean, reason?: string, transient = false): Promise<boolean> {
    const loaded = config ?? (await loadConfig(ctx));
    if (!loaded) return false;
    let match = findFallback(loaded, { provider: source.provider, id: source.model }, status, reason);
    if (isAutoModel(ctx.model) && autoChain(loaded)) {
      if (!loaded.enabled) return false;
      const target = nextAvailableAutoModel(loaded, source, visitedFallbackKeys, ctx);
      if (!target) {
        ctx.ui.notify("Auto exhausted all eligible configured models/providers.", "warning");
        return false;
      }
      // Explicit Auto order applies to all provider errors; physical selections keep rule filters.
      match = { fallback: target, rule: { ...match?.rule, name: "auto-chain", fallback: target } };
    }
    if (!match) return false;

    const route = isAutoModel(ctx.model) ? { target: match.fallback } : await budgetRoute(match.fallback, loaded, usage, ctx, ctx.signal);
    if (isCancelled()) return false;
    const effectiveFallback = route.target;
    const fallbackModel = ctx.modelRegistry.find(effectiveFallback.provider, effectiveFallback.model);
    if (!fallbackModel || fallbackModel.api === "pi-virtual") {
      ctx.ui.notify(`Model fallback missing: ${modelRefKey(match.fallback)}`, "warning");
      return false;
    }

    const fallbackKey = modelRefKey(effectiveFallback);
    const sourceKey = modelRefKey(source);
    if (visitedFallbackKeys.has(fallbackKey) || isCancelled()) return false;

    const now = new Date();
    const nowMs = now.getTime();
    const until = new Date(nowMs + cooldownMsFor(match.rule.cooldownMs, status, headers, {
      transient,
      transientCooldownMs: loaded.transientCooldownMs,
    }, nowMs)).toISOString();
    // Only an auto-classified transient cooldown may be re-probed later. An
    // explicit rule cooldown or a server-supplied reset window states how long
    // the source must be avoided, so it is honored verbatim.
    const probe = transient && match.rule.cooldownMs === undefined && cooldownMsFromHeaders(headers, nowMs) === undefined;

    const prevOriginal = originalModelKey;
    const prevActive = activeFallbackKey;
    const prevReason = lastFallbackReason;
    const prevVisited = visitedFallbackKeys;
    // Mark before setModel so the model_select handler keeps fallback bookkeeping.
    if (!originalModelKey) originalModelKey = sourceKey;
    activeFallbackKey = fallbackKey;
    visitedFallbackKeys = new Set(prevVisited);
    visitedFallbackKeys.add(sourceKey);
    if (!isAutoModel(ctx.model)) visitedFallbackKeys.add(fallbackKey);
    lastFallbackReason = `${status} from ${sourceKey}${reason ? ` (${reason})` : ""}${transient ? " (transient)" : ""}; persistent until ${until}`;
    updateStatus(ctx);

    let ok = false;
    try {
      if (isAutoModel(ctx.model)) {
        ok = ctx.modelRegistry.hasConfiguredAuth(fallbackModel);
        if (ok) autoRouter.queue(match.fallback);
      } else {
        ok = await pi.setModel(fallbackModel);
        if (ok && loaded.thinkingLevel) pi.setThinkingLevel(loaded.thinkingLevel);
      }
    } catch (error) {
      ctx.ui.notify(`Model fallback switch failed: ${errorMessage(error)}`, "warning");
    }
    if (!ok || isCancelled()) {
      originalModelKey = prevOriginal;
      activeFallbackKey = prevActive;
      lastFallbackReason = prevReason;
      visitedFallbackKeys = prevVisited;
      updateStatus(ctx);
      if (!ok) ctx.ui.notify(`Model fallback auth unavailable: ${modelRefKey(match.fallback)}`, "warning");
      return false;
    }
    if (isCancelled()) return false;
    state = await updateState(paths.state, (current) => isCancelled() ? current : upsertStateEntry(current, {
      source, fallback: match.fallback, status, until, createdAt: now.toISOString(), ruleName: match.rule.name, transient, probe,
    }));
    if (isCancelled()) return false;
    ctx.ui.notify(`Model fallback: ${sourceKey} → ${activeFallbackKey} (${status}). Future sessions preselect fallback until ${until}.`, "warning");
    return true;
  }

  async function guardPhysicalModel(ctx: ExtensionContext): Promise<void> {
    if (!ctx.model || isAutoModel(ctx.model) || !config?.enabled) return;
    const source = modelToRef(ctx.model);
    const currentGeneration = generation;
    switching = true;
    try {
      const route = await budgetRoute(source, config, usage, ctx, ctx.signal);
      if (cancelled || generation !== currentGeneration) return;
      if (sameModel(source, route.target)) return;
      const target = ctx.modelRegistry.find(route.target.provider, route.target.model);
      if (!target || target.api === "pi-virtual" || !(await pi.setModel(target))) {
        ctx.ui.notify("Weekly budget guard could not activate its fallback; refusing the guarded request.", "error");
        cancelFallback();
        return;
      }
      if (config.thinkingLevel) pi.setThinkingLevel(config.thinkingLevel);
      visitedFallbackKeys.add(modelRefKey(route.target));
      ctx.ui.notify(budgetLabel(route), "warning");
    } finally { switching = false; }
  }

  pi.on("before_agent_start", async (_event, ctx) => {
    cancelled = false;
    generation += 1;
    autoRouter.clear();
    lastAutoModel = undefined;
    pendingFailure = undefined;
    responseFailure = undefined;
    probeSource = undefined;
    const loadedConfig = await loadConfig(ctx);
    if (loadedConfig?.enabled) await loadState(ctx);
    else state = undefined;
    visitedFallbackKeys = new Set(ctx.model ? [modelKey(ctx.model)] : []);
    await applyPersistentFallback(ctx);
    await guardPhysicalModel(ctx);
    if (loadedConfig?.enabled && loadedConfig.localModel) {
      const tools = pi.getActiveTools();
      if (!tools.includes("local_task")) pi.setActiveTools([...tools, "local_task"]);
    }
    updateStatus(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    // Preselection happens before a run exists; abort once its controller is active.
    if (cancelled) ctx.abort();
  });

  pi.on("model_select", async (event, ctx) => {
    await restoreAutoFooter(ctx);
    if (modelKey(event.model) !== activeFallbackKey) {
      cancelFallback();
      activeFallbackKey = undefined;
      originalModelKey = undefined;
      lastFallbackReason = undefined;
      probeSource = undefined;
      visitedFallbackKeys = new Set();
      updateStatus(ctx);
    }
  });

  pi.on("before_provider_request", () => { responseFailure = undefined; });
  pi.on("after_provider_response", (event, ctx) => {
    const window = parseUsageHeaders(event.headers);
    if (window) usage.observe(window);
    const source = isAutoModel(ctx.model) ? lastAutoModel : ctx.model && modelToRef(ctx.model);
    responseFailure = event.status >= 400 && source
      ? { modelKey: modelRefKey(source), status: event.status, headers: event.headers }
      : undefined;
  });
  pi.on("provider_stream_event", (event) => {
    if (event.provider !== "openai-codex") return;
    const window = parseUsageEvent(event.data);
    if (window) usage.observe(window);
  });

  pi.on("turn_end", async (event, ctx) => {
    const response = responseFailure;
    responseFailure = undefined;
    pendingFailure = undefined;
    const message = event.message;
    if (message.role !== "assistant") return;
    const source = { provider: message.provider, model: message.model };
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      // The source model answered after a transient cooldown: the entry did its job.
      // An aborted turn (Esc) proves nothing about the provider, so the entry stays.
      if (probeSource && modelRefKey(source) === modelRefKey(probeSource)) {
        const recovered = probeSource;
        probeSource = undefined;
        try {
          state = await updateState(paths.state, (current) => removeStateEntry(current, recovered));
          ctx.ui.notify(`Model fallback: ${modelRefKey(recovered)} answered again; cleared its transient cooldown.`, "info");
        } catch (error) {
          ctx.ui.notify(`Model fallback state error: ${errorMessage(error)}`, "warning");
        }
      }
      return;
    }
    const observed = response?.modelKey === modelRefKey(source) ? response : undefined;
    const errorText = message.errorMessage ?? "";
    const status = parseStatusFromErrorMessage(errorText, observed?.status) ?? observed?.status ??
      (isAutoModel(ctx.model) && config && autoChain(config) && message.stopReason === "error" ? 503 : undefined);
    if (status !== undefined) {
      pendingFailure = { source, status, reason: parseReasonFromErrorMessage(errorText),
        transient: isTransientRateLimit(status, errorText),
        entryId: event.messageEntryId, headers: observed?.headers ?? {} };
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const failure = pendingFailure;
    if (event.outcome !== "error" || cancelled || !failure || !ctx.model) return;
    const selectedSource = isAutoModel(ctx.model) ? lastAutoModel && modelRefKey(lastAutoModel) : modelKey(ctx.model);
    if (selectedSource !== modelRefKey(failure.source)) return;
    const visibleFailure = event.context.contextEntries.some((entry) => entry.sourceEntry.id === failure.entryId && entry.messages.some((message) => message.role === "assistant" && message.stopReason === "error"));
    if (!visibleFailure && !event.context.canContinue) return;
    pendingFailure = undefined;
    const currentGeneration = generation;
    const isCancelled = () => cancelled || generation !== currentGeneration;
    switching = true;
    try {
      const switched = await persistFailure(failure.source, failure.status, failure.headers, ctx, isCancelled, failure.reason, failure.transient);
      if (!switched || isCancelled() || config?.autoRetry === false) return;
      return {
        entries: visibleFailure ? [...event.entries, { type: "context_edit" as const, targetId: failure.entryId, replacement: null }] : event.entries,
        continue: true,
      };
    } finally {
      switching = false;
    }
  });

  pi.on("agent_settled", () => {
    pendingFailure = undefined;
    responseFailure = undefined;
  });

  pi.registerCommand("model-fallback:budget", {
    description: "Refresh OpenAI weekly allowance and explain the budget decision",
    handler: async (_args, ctx) => {
      const loaded = await loadConfig(ctx);
      if (!loaded?.weeklyBudget) {
        ctx.ui.notify("No weeklyBudget configured.", "info");
        return;
      }
      const snapshot = await usage.read(ctx, ctx.signal, true);
      const decision = decideWeeklyBudget(loaded.weeklyBudget, snapshot);
      ctx.ui.notify(budgetLabel({ target: decision.action === "fallback" ? loaded.weeklyBudget.fallback :
        loaded.weeklyBudget.matchModels[0], decision }), decision.action === "fallback" ? "warning" : "info");
    },
  });

  pi.registerCommand("model-fallback:status", {
    description: "Show model fallback status",
    handler: async (_args, ctx) => {
      const loaded = config ?? (await loadConfig(ctx)) ?? defaultConfig();
      const loadedState = state ?? (await loadState(ctx)) ?? { version: 1 as const, entries: [] };
      ctx.ui.notify(formatStatus(loaded, loadedState, paths.config, paths.state, analyzeRuleWarnings(loaded), activeFallbackKey, originalModelKey, lastFallbackReason), "info");
    },
  });

  pi.registerCommand("model-fallback:clear", {
    description: "Clear one persistent fallback entry (provider/model) or all entries without switching models",
    handler: async (args, ctx) => {
      cancelFallback();
      syncPaths(ctx);
      const key = args.trim();
      if (key === "") {
        state = { version: 1, entries: [] };
        await writeState(paths.state, state);
        ctx.ui.notify("Model fallback: cleared all persistent entries; the current model is unchanged.", "info");
        return;
      }
      const slash = key.indexOf("/");
      if (slash <= 0 || slash === key.length - 1) {
        ctx.ui.notify(`Model fallback: expected provider/model, got "${key}".`, "warning");
        return;
      }
      const source = { provider: key.slice(0, slash), model: key.slice(slash + 1) };
      state = await updateState(paths.state, (current) => removeStateEntry(current, source));
      ctx.ui.notify(`Model fallback: cleared the persistent entry for ${modelRefKey(source)}; the current model is unchanged.`, "info");
    },
  });

  pi.registerCommand("model-fallback:reset", {
    description: "Return from fallback model to the pre-fallback model when remembered and clear persistent state",
    handler: async (_args, ctx) => {
      cancelFallback();
      syncPaths(ctx);
      state = { version: 1, entries: [] };
      await writeState(paths.state, state);
      if (!originalModelKey || isAutoModel(ctx.model)) {
        ctx.ui.notify(isAutoModel(ctx.model) ? "Model fallback: persistent state cleared; Auto will re-evaluate its primary." :
          "Model fallback: persistent state cleared; no remembered original model.", "info");
        originalModelKey = undefined;
        activeFallbackKey = undefined;
        lastFallbackReason = undefined;
        visitedFallbackKeys = new Set();
        updateStatus(ctx);
        return;
      }
      const [provider, ...modelParts] = originalModelKey.split("/");
      const model = ctx.modelRegistry.find(provider, modelParts.join("/"));
      if (!model) {
        ctx.ui.notify(`Model fallback original missing: ${originalModelKey}`, "warning");
        return;
      }
      const ok = await pi.setModel(model);
      if (!ok) {
        ctx.ui.notify(`Model fallback original auth unavailable: ${originalModelKey}`, "warning");
        return;
      }
      if (config?.thinkingLevel) pi.setThinkingLevel(config.thinkingLevel);
      activeFallbackKey = undefined;
      originalModelKey = undefined;
      lastFallbackReason = undefined;
      visitedFallbackKeys = new Set();
      updateStatus(ctx);
      ctx.ui.notify(`Model fallback reset: ${modelKey(model)}; persistent state cleared.`, "info");
    },
  });

  pi.registerTool({
    name: "model_fallback_config",
    label: "Model Fallback Config",
    description: "Read, validate, or save pi-model-fallback configuration.",
    promptSnippet: "Read, validate, or save pi-model-fallback configuration after user asks.",
    promptGuidelines: [
      "Use model_fallback_config when the user asks to inspect or configure model fallback rules.",
      "Use action=save only after preparing the full JSON config; the tool asks for confirmation before writing.",
    ],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("read"), Type.Literal("status"), Type.Literal("validate"), Type.Literal("save")]),
      configJson: Type.Optional(Type.String({ description: "Full ModelFallbackConfig JSON for validate or save." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      syncPaths(ctx);
      if (params.action === "read" || params.action === "status") {
        const current = await readConfig(paths.config);
        const currentState = await readState(paths.state);
        const warnings = analyzeRuleWarnings(current);
        const details = configToolDetails(paths.config, paths.state, currentState, warnings, activeFallbackKey, originalModelKey, lastFallbackReason);
        const text = params.action === "status"
          ? formatStatus(current, currentState, paths.config, paths.state, warnings, activeFallbackKey, originalModelKey, lastFallbackReason)
          : JSON.stringify(current, null, 2);
        return textResult(text, details);
      }
      if (!params.configJson) throw new Error("configJson is required for validate/save.");
      const nextConfig = validateConfigShape(JSON.parse(params.configJson));
      const warnings = analyzeRuleWarnings(nextConfig);
      validateRegisteredModels(ctx, nextConfig);
      if (params.action === "validate") return textResult(configResultText("Config is valid.", warnings), { config: nextConfig, ...warningDetails(warnings) });
      if (!ctx.hasUI) return textResult("Config not saved: confirmation UI is unavailable.", { configPath: paths.config, ...warningDetails(warnings) });
      const ok = await ctx.ui.confirm("Save model fallback config?", summarizeConfig(nextConfig, warnings));
      if (!ok) return textResult("Config not saved.", { configPath: paths.config, ...warningDetails(warnings) });
      invalidatePending();
      await writeConfig(paths.config, nextConfig);
      config = nextConfig;
      return textResult(configResultText("Config saved.", warnings), { configPath: paths.config, ...warningDetails(warnings) });
    },
  });
}

function autoRetryEnabled(config: ModelFallbackConfig): boolean {
  return config.autoRetry !== false;
}

function shouldUseProjectLocalState(ctx: ExtensionContext): boolean {
  const projectSettingsPath = join(ctx.cwd, ".pi", "settings.json");
  return existsSync(projectSettingsPath) && projectSettingsIncludesThisPackage(projectSettingsPath);
}

function projectSettingsIncludesThisPackage(projectSettingsPath: string): boolean {
  try {
    const settings = JSON.parse(readFileSync(projectSettingsPath, "utf8")) as unknown;
    if (!isRecord(settings) || !Array.isArray(settings.packages)) return false;
    return settings.packages.some((entry) => packageEntryMatchesThisPackage(entry, dirname(projectSettingsPath)));
  } catch {
    return false;
  }
}

function packageEntryMatchesThisPackage(entry: unknown, settingsDir: string): boolean {
  const source = typeof entry === "string" ? entry : isRecord(entry) && typeof entry.source === "string" ? entry.source : undefined;
  if (!source) return false;
  if (source.includes("automodel")) return true;
  return resolve(settingsDir, source) === resolve(PACKAGE_ROOT);
}

function validateRegisteredModels(ctx: ExtensionContext, nextConfig: ModelFallbackConfig): void {
  const targets = [
    ...nextConfig.rules.map(rule => rule.fallback),
    ...(nextConfig.auto ? [nextConfig.auto.primary, ...(nextConfig.auto.fallbacks ?? [])] : []),
    ...(nextConfig.weeklyBudget ? [...nextConfig.weeklyBudget.matchModels, nextConfig.weeklyBudget.fallback] : []),
    ...(nextConfig.localModel ? [nextConfig.localModel] : []),
  ];
  for (const target of targets) {
    const model = ctx.modelRegistry.find(target.provider, target.model);
    if (!model) throw new Error(`Unknown fallback model: ${modelRefKey(target)}`);
    if (model.api === "pi-virtual") throw new Error(`Routing targets must be physical models: ${modelRefKey(target)}`);
  }
}

function formatStatus(
  config: ModelFallbackConfig,
  state: FallbackState,
  configPath: string,
  statePath: string,
  warnings: RuleWarning[],
  activeFallbackKey?: string,
  originalModelKey?: string,
  reason?: string,
): string {
  const chain = autoChain(config);
  return [
    `Model fallback: ${config.enabled ? "enabled" : "disabled"}`,
    `Auto retry: ${autoRetryEnabled(config) ? "enabled" : "disabled"}`,
    `Config: ${configPath}`,
    `State: ${statePath}`,
    `Rules: ${config.rules.length}`,
    ...(config.auto ? [`Auto primary: ${modelRefKey(config.auto.primary)}`] : []),
    ...(chain ? [`Auto order: ${chain.map(modelRefKey).join(" -> ")}`] : []),
    ...(config.thinkingLevel ? [`Thinking: ${config.thinkingLevel}`] : []),
    ...(config.weeklyBudget ? [`Weekly budget: ${config.weeklyBudget.minRemainingPercent}% floor${config.weeklyBudget.pace ? ", paced" : ""}`] : []),
    ...(config.localModel ? [`Local delegation: ${modelRefKey(config.localModel)}`] : []),
    `Config warnings: ${warningSummary(warnings)}`,
    `Persistent entries: ${state.entries.length}`,
    ...state.entries.map((entry) => `- ${modelRefKey(entry.source)} -> ${modelRefKey(entry.fallback)} until ${entry.until} (${entry.status}${entry.transient ? " transient" : ""}, ${remainingLabel(entry.until)})`),
    `Active fallback: ${activeFallbackKey ?? "none"}`,
    `Original model: ${originalModelKey ?? "none"}`,
    `Reason: ${reason ?? "none"}`,
  ].join("\n");
}

function summarizeConfig(config: ModelFallbackConfig, warnings: RuleWarning[]): string {
  return [
    `enabled: ${config.enabled}`,
    `autoRetry: ${autoRetryEnabled(config)}`,
    `thinkingLevel: ${config.thinkingLevel ?? "inherit"}`,
    `auto: ${config.auto ? [config.auto.primary, ...(config.auto.fallbacks ?? [])].map(modelRefKey).join(" -> ") : "not configured"}`,
    `weeklyBudget: ${config.weeklyBudget ? JSON.stringify(config.weeklyBudget) : "not configured"}`,
    `localModel: ${config.localModel ? modelRefKey(config.localModel) : "not configured"}`,
    ...config.rules.map((rule) => `${rule.name ?? "rule"}: ${rule.matchProviders?.join(",") ?? "models"} -> ${modelRefKey(rule.fallback)}`),
    `warnings: ${warningSummary(warnings)}`,
  ].join("\n");
}

function configToolDetails(
  configPath: string,
  statePath: string,
  state: FallbackState,
  warnings: RuleWarning[],
  activeFallbackKey?: string,
  originalModelKey?: string,
  lastFallbackReason?: string,
): Record<string, unknown> {
  return {
    configPath,
    statePath,
    state,
    activeFallbackKey,
    originalModelKey,
    lastFallbackReason,
    ...warningDetails(warnings),
  };
}

function warningDetails(warnings: RuleWarning[]): Record<string, unknown> {
  return {
    warningCount: warnings.length,
    warningSummary: warningSummary(warnings),
    warnings,
  };
}

function configResultText(prefix: string, warnings: RuleWarning[]): string {
  if (warnings.length === 0) return prefix;
  return `${prefix} ${warningSummary(warnings)}`;
}

function warningSummary(warnings: RuleWarning[]): string {
  if (warnings.length === 0) return "none";
  if (warnings.length === 1) return `1 warning: ${warnings[0].message}`;
  return `${warnings.length} warnings: ${warnings.map((warning) => warning.message).join("; ")}`;
}

function textResult(text: string, details?: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details: details ?? {} };
}

function modelToRef(model: { provider: string; id: string }): ModelRef {
  return { provider: model.provider, model: model.id };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
