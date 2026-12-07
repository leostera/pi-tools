import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig, validateConfigShape } from "../lib/config.ts";
import { decideWeeklyBudget, parseUsagePayload, parseUsageHeaders, parseUsageEvent, WEEK_SECONDS } from "../lib/weekly-budget.ts";
import { fetchWeeklyUsage, OpenAIUsage } from "../lib/openai-usage.ts";

const source = { provider: "openai-codex", model: "gpt-6.2-astra" };
const fallback = { provider: "openai-codex", model: "gpt-6.1-sol" };
const policy = { matchModels: [source], fallback, minRemainingPercent: 50 };
const now = 1_800_000_000_000;
const reset = (days) => (now + days * 86400_000) / 1000;
const window = (used = 20, days = 3) => ({ used_percent: used, limit_window_seconds: WEEK_SECONDS, reset_at: reset(days) });
const payload = (raw = window()) => ({ rate_limit: { secondary_window: raw } });
const known = (used = 20, days = 3) => ({ kind: "known", window: { usedPercent: used, resetsAt: reset(days) * 1000, observedAt: now } });
const token = (account = "fixture-account") => "fixture." + Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: account },
})).toString("base64url") + ".fixture";

test("routing config round-trips alongside the upstream schema", () => {
  const input = { ...defaultConfig(), thinkingLevel: "high", auto: { primary: source }, weeklyBudget: {
    ...policy, pace: { reservePercent: 10, tolerancePercent: 5 },
  }, localModel: { provider: "lmstudio", model: "fixture" } };
  assert.deepEqual(validateConfigShape(input), input);
  for (const minRemainingPercent of [-1, 101, NaN, Infinity, "50", null]) {
    assert.throws(() => validateConfigShape({ ...input, weeklyBudget: { ...policy, minRemainingPercent } }), /percentage/);
  }
  for (const weeklyBudget of [{ ...policy, matchModels: [] }, { ...policy, matchModels: [{ ...source, provider: "openai" }] },
    { ...policy, fallback: source }, { ...policy, pace: { reservePercent: -1, tolerancePercent: 5 } }]) {
    assert.throws(() => validateConfigShape({ ...input, weeklyBudget }));
  }
  assert.throws(() => validateConfigShape({ ...input, thinkingLevel: "super" }), /thinkingLevel/);
  assert.throws(() => validateConfigShape({ ...input, auto: [] }), /auto/);
  assert.throws(() => validateConfigShape({ ...input, auto: { primary: source, fallbacks: [source] } }), /distinct/);
  assert.throws(() => validateConfigShape({ ...input, auto: { primary: source, fallbacks: "bad" } }), /array/);
  assert.deepEqual(validateConfigShape({ ...input, auto: { primary: source, fallbacks: [fallback] } }).auto.fallbacks, [fallback]);
});

test("weekly window is selected by duration, not position; other pools are ignored", () => {
  assert.deepEqual(parseUsagePayload(payload(), now), known().window);
  assert.deepEqual(parseUsagePayload({ rate_limit: { primary_window: window(), secondary_window: { ...window(), limit_window_seconds: 18000 } } }, now), known().window);
  assert.equal(parseUsagePayload({ additional_rate_limits: [{ rate_limit: { secondary_window: window() } }] }, now), undefined);
  for (const raw of [null, [], { ...window(), used_percent: -1 }, { ...window(), used_percent: 101 },
    { ...window(), used_percent: "20" }, { ...window(), used_percent: NaN }, { ...window(), reset_at: reset(0) },
    { ...window(), reset_at: reset(8) }, { ...window(), limit_window_seconds: 18000 }]) {
    assert.equal(parseUsagePayload(payload(raw), now), undefined);
  }
});

test("HTTP and WebSocket observations parse only a valid default weekly pool", () => {
  const headers = { "x-codex-secondary-used-percent": "20", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": String(reset(3)) };
  assert.deepEqual(parseUsageHeaders(headers, now), known().window);
  assert.equal(parseUsageHeaders({ ...headers, "x-codex-secondary-used-percent": "" }, now), undefined);
  assert.equal(parseUsageHeaders({ ...headers, "x-codex-secondary-used-percent": "Infinity" }, now), undefined);
  const event = { type: "codex.rate_limits", rate_limits: { secondary: { used_percent: 20, window_minutes: 10080, reset_at: reset(3) } } };
  assert.deepEqual(parseUsageEvent(event, now), known().window);
  assert.equal(parseUsageEvent({ ...event, metered_limit_name: "codex_other" }, now), undefined);
});

test("floor boundary is strict: 50% stays, 49.9% downgrades", () => {
  assert.equal(decideWeeklyBudget(policy, known(50), now).action, "primary");
  const decision = decideWeeklyBudget(policy, known(50.1), now);
  assert.equal(decision.action, "fallback");
  assert.match(decision.reason, /floor/);
  assert.equal(decideWeeklyBudget(policy, known(0), now).action, "primary");
  assert.equal(decideWeeklyBudget(policy, known(100), now).action, "fallback");
});

test("pace catches early overspending and relaxes toward the provider reset", () => {
  const paced = { ...policy, minRemainingPercent: 0, pace: { reservePercent: 10, tolerancePercent: 5 } };
  assert.equal(decideWeeklyBudget(paced, known(30, 6), now).action, "fallback");
  assert.equal(decideWeeklyBudget(paced, known(30, 3), now).action, "primary");
  assert.equal(decideWeeklyBudget(paced, known(0, 7), now).action, "primary");
  assert.match(decideWeeklyBudget(paced, known(30, 6), now).reason, /pace/);
  // A fixed floor is intentionally not released just because reset is close.
  assert.equal(decideWeeklyBudget({ ...paced, minRemainingPercent: 50 }, known(51, 0.1), now).action, "fallback");
  for (let day = 0.1; day <= 7; day += 0.1) {
    const required = decideWeeklyBudget(paced, known(0, day), now).requiredPercent;
    assert.ok(required >= 0 && required <= 100);
  }
});

test("unknown, stale, reset, and future observations never authorize Astra", () => {
  assert.equal(decideWeeklyBudget(policy, { kind: "unknown", reason: "offline" }, now).action, "fallback");
  for (const changes of [{ observedAt: now - 60_000 }, { observedAt: now + 1 }, { resetsAt: now }]) {
    assert.equal(decideWeeklyBudget(policy, { kind: "known", window: { ...known().window, ...changes } }, now).action, "fallback");
  }
});

test("usage fetch is bounded, authenticated, redirect-rejecting, and redacts failures", async () => {
  const current = Date.now();
  const raw = { ...window(), reset_at: Math.floor((current + 3 * 86400_000) / 1000) };
  let options;
  const value = await fetchWeeklyUsage(token(), undefined, async (url, init) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    options = init;
    return Response.json(payload(raw));
  });
  assert.equal(value.kind, "known");
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.Authorization, "Bearer " + token());
  assert.equal(options.headers["ChatGPT-Account-Id"], "fixture-account");
  assert.ok(options.signal instanceof AbortSignal);
  for (const response of [new Response("sensitive-body", { status: 401 }), new Response("sensitive-body"), new Response("x".repeat(65537))]) {
    const result = await fetchWeeklyUsage(token(), undefined, async () => response);
    assert.equal(result.kind, "unknown");
    assert.doesNotMatch(JSON.stringify(result), /sensitive-body|fixture-account|Bearer/);
  }
  const network = await fetchWeeklyUsage(token(), undefined, async () => { throw new Error("secret-token-in-network-error"); });
  assert.equal(network.kind, "unknown");
  assert.doesNotMatch(JSON.stringify(network), /secret-token/);
  let calls = 0;
  assert.equal((await fetchWeeklyUsage("not-a-subscription-token", undefined, async () => { calls++; })).kind, "unknown");
  assert.equal(calls, 0);
});

test("aborts propagate instead of turning into quota observations", async () => {
  const controller = new AbortController();
  controller.abort(new Error("fixture abort"));
  await assert.rejects(fetchWeeklyUsage(token(), controller.signal, async (_url, options) => {
    options.signal.throwIfAborted();
  }), /fixture abort/);
});

test("cache is account-scoped, has bounded freshness, and refreshes across reset", async (t) => {
  const originalNow = Date.now;
  const originalFetch = globalThis.fetch;
  let clock = now;
  Date.now = () => clock;
  t.after(() => { Date.now = originalNow; globalThis.fetch = originalFetch; });
  let account = "one", calls = 0, mode = "known";
  const ctx = { modelRegistry: { async getProviderAuth() { return { auth: { apiKey: token(account) } }; } } };
  globalThis.fetch = async () => {
    calls++;
    return mode === "known" ? Response.json(payload({ ...window(), reset_at: (clock + 30_000) / 1000 })) : new Response("", { status: 503 });
  };
  const cache = new OpenAIUsage();
  assert.equal((await cache.read(ctx)).kind, "known");
  await cache.read(ctx); assert.equal(calls, 1);
  clock += 30_000;
  await cache.read(ctx); assert.equal(calls, 2);
  account = "two";
  await cache.read(ctx); assert.equal(calls, 3);
  mode = "unknown";
  assert.equal((await cache.read(ctx, undefined, true)).kind, "unknown");
  await cache.read(ctx); assert.equal(calls, 4);
  clock += 30_000;
  await cache.read(ctx); assert.equal(calls, 5);
  mode = "known"; clock += 30_000;
  cache.observe({ usedPercent: 95, observedAt: clock, resetsAt: clock + 1000 });
  assert.equal((await cache.read(ctx)).window.usedPercent, 95);
  clock += 1000;
  await cache.read(ctx); assert.equal(calls, 6);
  cache.clear();
  await cache.read(ctx); assert.equal(calls, 7);
});
