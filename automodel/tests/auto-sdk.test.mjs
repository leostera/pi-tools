import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const sandbox = await mkdtemp(join(tmpdir(), "pi-auto-sdk-"));
process.env.HOME = sandbox;
process.env.PI_CODING_AGENT_DIR = sandbox;
process.env.PI_OFFLINE = "1";
const { InMemoryCredentialStore, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { KeybindingsManager, setKeybindings } = await import("@earendil-works/pi-tui");
const { Type } = await import("typebox");
setKeybindings(new KeybindingsManager({ "app.interrupt": { defaultKeys: "ctrl+x", description: "Fixture interrupt" } }));

const opus = { provider: "fixture-opus", model: "opus" };
const grok = { provider: "fixture-grok", model: "grok" };
const astra = { provider: "openai-codex", model: "astra" };
const sol = { provider: "openai-codex", model: "sol" };
const local = { provider: "fixture-local", model: "small" };
const rule = (source, fallback) => ({ matchModels: [source], statuses: [429, 503, 529], fallback });
const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 429 provider unavailable" });
const token = "fixture." + Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url") + ".fixture";

async function fixture(t, { primary = astra, fallbacks, physical = false, used = 10, localEnabled = false, customTools = [], rules = [rule(opus, grok), rule(grok, astra)], enabled = true, usageResponse } = {}) {
  let observedUsed = used;
  let usageCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage", "unexpected network access");
    usageCalls++;
    if (usageResponse) return usageResponse(url, options);
    return Response.json({ rate_limit: { secondary_window: {
      used_percent: observedUsed, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 3 * 86400,
    } } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const providers = [
    fauxProvider({ provider: opus.provider, api: "fixture-opus-api", models: [{ id: "opus", reasoning: true }], tokensPerSecond: 100000 }),
    fauxProvider({ provider: grok.provider, api: "fixture-grok-api", models: [{ id: "grok", reasoning: true }], tokensPerSecond: 100000 }),
    fauxProvider({ provider: astra.provider, api: "fixture-openai-api", models: [{ id: "astra", reasoning: true }, { id: "sol", reasoning: true }], tokensPerSecond: 100000 }),
    fauxProvider({ provider: local.provider, api: "fixture-local-api", models: [{ id: "small", reasoning: false }], tokensPerSecond: 100000 }),
  ];
  for (const provider of providers) runtime.registerNativeProvider(provider.provider);
  await runtime.refresh({ allowNetwork: false });
  const originalAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = async (model, ...args) => model === "openai-codex" ? { auth: { apiKey: token } } : originalAuth(model, ...args);
  const root = join(sandbox, "model-fallback");
  await mkdir(root, { recursive: true });
  const config = {
    version: 1, enabled, autoRetry: true, thinkingLevel: "high", auto: { primary, ...(fallbacks === undefined ? {} : { fallbacks }) },
    rules, weeklyBudget: { matchModels: [astra], fallback: sol, minRemainingPercent: 50, pace: { reservePercent: 10, tolerancePercent: 5 } },
    ...(localEnabled ? { localModel: local } : {}),
  };
  await writeFile(join(root, "config.json"), JSON.stringify(config));
  await writeFile(join(root, "state.json"), JSON.stringify({ version: 1, entries: [] }));
  const settings = SettingsManager.inMemory({ packages: [], extensions: [], compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } } });
  const loader = new DefaultResourceLoader({
    cwd: sandbox, agentDir: sandbox, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Controller secret: never delegate the whole conversation.", appendSystemPrompt: [],
    additionalExtensionPaths: [fileURLToPath(new URL("../extensions/index.ts", import.meta.url))],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const source = runtime.getModel(primary.provider, primary.model);
  const manager = SessionManager.inMemory(sandbox);
  const { session } = await createAgentSession({ cwd: sandbox, agentDir: sandbox, modelRuntime: runtime, model: source,
    thinkingLevel: "high", settingsManager: settings, sessionManager: manager, resourceLoader: loader,
    tools: [...customTools.map(tool => tool.name), ...(localEnabled ? ["local_task"] : [])], customTools });
  const errors = [], notifications = [], footerFrames = [], statusUpdates = [];
  const statuses = new Map([["model-budget", "Legacy weekly allowance banner"]]);
  let footer;
  await session.bindExtensions({ mode: "tui", uiContext: {
    onTerminalInput() { return () => {}; },
    setFooter(factory) {
      footer?.dispose();
      footer = factory?.({ requestRender() { footerFrames.push(footer.render(160)[1]); } },
        { fg(_color, text) { return text; } }, {
          onBranchChange() { return () => {}; }, getGitBranch() { return "main"; },
          getExtensionStatuses() { return statuses; }, getAvailableProviderCount() { return 1; },
        });
      if (footer) footerFrames.push(footer.render(160)[1]);
    },
    notify(message) { notifications.push(message); },
    setStatus(key, value) {
      statusUpdates.push({ key, value });
      if (value === undefined) statuses.delete(key);
      else statuses.set(key, value);
    },
  }, onError: error => errors.push(error) });
  if (!physical) {
    const auto = runtime.getModel("pi-tools", "automodel");
    assert.ok(auto, "native virtual model was registered");
    await session.setModel(auto);
  }
  t.after(async () => {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    assert.deepEqual(errors, []);
  });
  return { session, runtime, manager, config, providers, notifications, footerFrames, statusUpdates, statuses, root,
    get footer() { return footer; },
    setUsed(value) { observedUsed = value; }, get usageCalls() { return usageCalls; } };
}

test("real SDK routes healthy Auto to Astra at high without changing virtual selection", async (t) => {
  const h = await fixture(t);
  let options;
  h.providers[2].setResponses([(_ctx, opts, _state, model) => {
    options = opts; assert.equal(model.id, "astra"); return fauxAssistantMessage("healthy");
  }]);
  await h.session.prompt("Solve the task.");
  assert.equal(h.session.model.provider, "pi-tools");
  assert.equal(h.session.model.id, "automodel");
  assert.equal(h.session.messages.at(-1).model, "astra");
  assert.equal(h.session.messages.at(-1).thinkingLevel, "high");
  assert.equal(options.reasoning, "high");
  assert.equal(h.usageCalls, 1);
});

test("real SDK downgrades before inference when allowance is below the floor", async (t) => {
  const h = await fixture(t, { used: 70 });
  h.providers[2].setResponses([(_ctx, opts, _state, model) => {
    assert.equal(model.id, "sol"); assert.equal(opts.reasoning, "high"); return fauxAssistantMessage("protected");
  }]);
  await h.session.prompt("Do not spend the reserve.");
  assert.equal(h.session.model.id, "automodel");
  assert.equal(h.session.messages.at(-1).model, "sol");
  assert.equal(h.providers[2].state.callCount, 1);
});

test("weekly allowance stays out of persistent status, with details available on demand", async t => {
  for (const physical of [false, true]) {
    await t.test(physical ? "physical guard" : "Auto dispatch", async t => {
      const h = await fixture(t, { used: 70, physical });
      assert.equal(h.statuses.has("model-budget"), false, "startup clears the old persistent banner");
      h.providers[2].setResponses([fauxAssistantMessage("budget protected")]);
      await h.session.prompt("Keep protecting the allowance without a permanent message.");
      assert.equal(h.session.messages.at(-1).model, "sol");
      assert.equal(h.statuses.has("model-budget"), false);
      assert.deepEqual(h.statusUpdates.filter(update => update.key === "model-budget"), [{ key: "model-budget", value: undefined }]);
      const runner = h.session.extensionRunner;
      await runner.getCommand("model-fallback:budget").handler("", runner.createCommandContext());
      assert.match(h.notifications.at(-1), /% left; need .*%; reset/);
      assert.equal(h.statuses.has("model-budget"), false, "the explicit command does not pin its result");
    });
  }
});

test("unknown quota chooses Sol, not optimistic Astra", async (t) => {
  const h = await fixture(t, { usageResponse: async () => new Response("private error body", { status: 503 }) });
  h.providers[2].setResponses([(_ctx, _opts, _state, model) => {
    assert.equal(model.id, "sol"); return fauxAssistantMessage("protected offline");
  }]);
  await h.session.prompt("Work with unavailable usage telemetry.");
  assert.equal(h.session.messages.at(-1).model, "sol");
});

test("Auto cascades Opus → Grok → budget-protected Sol and preserves completed tools", async (t) => {
  let writes = 0;
  const tool = { name: "fixture_write", label: "Fixture", description: "Count", parameters: Type.Object({}),
    async execute() { writes++; return { content: [{ type: "text", text: "write complete" }], details: {} }; } };
  const h = await fixture(t, { primary: opus, used: 70, customTools: [tool] });
  h.providers[0].setResponses([fauxAssistantMessage(fauxToolCall("fixture_write", {}, { id: "once" }), { stopReason: "toolUse" }), failure()]);
  h.providers[1].setResponses([failure()]);
  h.providers[2].setResponses([(context, _opts, _state, model) => {
    assert.equal(model.id, "sol");
    assert.ok(context.messages.some(message => message.role === "toolResult" && message.toolCallId === "once"));
    assert.equal(context.messages.some(message => message.role === "assistant" && message.stopReason === "error"), false);
    return fauxAssistantMessage("continued once");
  }]);
  await h.session.prompt("Write once and continue.");
  assert.equal(h.session.model.id, "automodel");
  assert.equal(h.providers[0].state.callCount, 2);
  assert.equal(h.providers[1].state.callCount, 1);
  assert.equal(h.providers[2].state.callCount, 1);
  assert.equal(writes, 1);
  assert.equal(h.session.messages.filter(message => message.role === "user").length, 1);
  const state = JSON.parse(await readFile(join(h.root, "state.json"), "utf8"));
  assert.equal(state.entries.length, 2);
});

test("Auto honors chained persistent cooldowns on the next user request", async (t) => {
  const h = await fixture(t, { primary: opus });
  h.providers[0].setResponses([failure()]);
  h.providers[1].setResponses([fauxAssistantMessage("fallback"), fauxAssistantMessage("still fallback")]);
  await h.session.prompt("First request.");
  await h.session.prompt("Second request.");
  assert.equal(h.providers[0].state.callCount, 1);
  assert.equal(h.providers[1].state.callCount, 2);
  assert.equal(h.session.model.id, "automodel");
});

test("reset clears cooldowns without replacing the Auto selection", async (t) => {
  const h = await fixture(t, { primary: opus });
  h.providers[0].setResponses([failure(), fauxAssistantMessage("recovered primary")]);
  h.providers[1].setResponses([fauxAssistantMessage("fallback")]);
  await h.session.prompt("Fail over.");
  const runner = h.session.extensionRunner;
  await runner.getCommand("model-fallback:reset").handler("", runner.createCommandContext());
  assert.equal(h.session.model.id, "automodel");
  await h.session.prompt("Try primary after reset.");
  assert.equal(h.providers[0].state.callCount, 2);
  assert.equal(h.session.messages.at(-1).model, "opus");
});

test("Auto terminates circular error rules without revisiting a failed model", async (t) => {
  const h = await fixture(t, { primary: opus, rules: [rule(opus, grok), rule(grok, opus)] });
  h.providers[0].setResponses([failure()]);
  h.providers[1].setResponses([failure()]);
  await h.session.prompt("No ping pong.");
  assert.equal(h.providers[0].state.callCount, 1);
  assert.equal(h.providers[1].state.callCount, 1);
  assert.equal(h.session.messages.at(-1).stopReason, "error");
});

test("Auto rechecks budget after tools, before the next inference", async (t) => {
  let h;
  const tool = { name: "fixture_spend", label: "Fixture", description: "Observe weekly spend", parameters: Type.Object({}),
    async execute() {
      await h.session.extensionRunner.emit({ type: "provider_stream_event", provider: "openai-codex", api: "fixture-openai-api", model: "astra",
        data: { type: "codex.rate_limits", rate_limits: { secondary: {
          used_percent: 80, window_minutes: 10080, reset_at: Math.floor(Date.now() / 1000) + 3 * 86400,
        } } } });
      return { content: [{ type: "text", text: "observed spend" }], details: {} };
    } };
  h = await fixture(t, { customTools: [tool] });
  const models = [];
  h.providers[2].setResponses([
    (_ctx, _opts, _state, model) => { models.push(model.id); return fauxAssistantMessage(fauxToolCall("fixture_spend", {}, { id: "observe" }), { stopReason: "toolUse" }); },
    (_ctx, _opts, _state, model) => { models.push(model.id); return fauxAssistantMessage("protected next turn"); },
  ]);
  await h.session.prompt("Watch the allowance while working.");
  assert.deepEqual(models, ["astra", "sol"]);
  assert.equal(h.session.model.id, "automodel");
  assert.equal(h.usageCalls, 1, "fresh transport observation is sufficient");
});

test("Auto returns to Astra on a fresh healthy weekly observation in a later user run", async (t) => {
  const h = await fixture(t, { used: 70 });
  const models = [];
  h.providers[2].setResponses([
    (_ctx, _opts, _state, model) => { models.push(model.id); return fauxAssistantMessage("saving"); },
    (_ctx, _opts, _state, model) => { models.push(model.id); return fauxAssistantMessage("healthy"); },
  ]);
  await h.session.prompt("First request.");
  await h.session.extensionRunner.emit({ type: "provider_stream_event", provider: "openai-codex", api: "fixture-openai-api", model: "sol",
    data: { type: "codex.rate_limits", rate_limits: { secondary: {
      used_percent: 10, window_minutes: 10080, reset_at: Math.floor(Date.now() / 1000) + 3 * 86400,
    } } } });
  await h.session.prompt("Next request after a fresh observation.");
  assert.deepEqual(models, ["sol", "astra"]);
});

test("Auto honors an error cooldown on the cheaper budget target", async (t) => {
  const h = await fixture(t, { used: 70 });
  const now = new Date();
  await writeFile(join(h.root, "state.json"), JSON.stringify({ version: 1, entries: [{
    source: sol, fallback: grok, status: 429, createdAt: now.toISOString(), until: new Date(now.getTime() + 3600000).toISOString(),
  }] }));
  h.providers[1].setResponses([fauxAssistantMessage("outside shared allowance")]);
  await h.session.prompt("Respect Sol's cooldown too.");
  assert.equal(h.providers[2].state.callCount, 0);
  assert.equal(h.providers[1].state.callCount, 1);
});

test("budget/error cycles fail without another inference", async (t) => {
  const h = await fixture(t, { used: 70, rules: [rule(sol, astra)] });
  h.providers[2].setResponses([failure()]);
  await h.session.prompt("Never loop through the budget fallback.");
  assert.equal(h.providers[2].state.callCount, 1);
  assert.equal(h.session.messages.at(-1).stopReason, "error");
});

test("ordered Auto exhausts A → B → C → D across providers, including opaque and auth failures", async t => {
  const h = await fixture(t, { primary: opus, fallbacks: [grok, astra, sol] });
  h.providers[0].setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "opaque vendor failure" })]);
  h.providers[1].setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 401 invalid credentials" })]);
  const called = [];
  h.providers[2].setResponses([
    (_ctx, opts, _state, model) => { called.push(model.id); assert.equal(opts.reasoning, "high"); return failure(); },
    (_ctx, opts, _state, model) => { called.push(model.id); assert.equal(opts.reasoning, "high"); return fauxAssistantMessage("D succeeded"); },
  ]);
  await h.session.prompt("Try the full configured list.");
  assert.equal(h.providers[0].state.callCount, 1);
  assert.equal(h.providers[1].state.callCount, 1);
  assert.deepEqual(called, ["astra", "sol"]);
  assert.equal(h.session.messages.at(-1).content[0].text, "D succeeded");
  assert.equal(h.session.model.id, "automodel");
  for (const model of [opus, grok, astra, sol]) {
    assert.ok(h.footerFrames.some(line => line.endsWith(`(auto:${model.provider}) ${model.model}`)), JSON.stringify(h.footerFrames));
  }
});

test("switching away from Auto restores the built-in footer", async t => {
  const h = await fixture(t);
  assert.ok(h.footer);
  await h.session.setModel(h.runtime.getModel(astra.provider, astra.model));
  assert.equal(h.footer, undefined);
});

test("ordered Auto surfaces the final failure after every eligible target fails once", async t => {
  const h = await fixture(t, { primary: opus, fallbacks: [grok, astra, sol] });
  h.providers[0].setResponses([failure()]);
  h.providers[1].setResponses([failure()]);
  h.providers[2].setResponses([failure(), failure()]);
  await h.session.prompt("All four are down.");
  assert.deepEqual(h.providers.map(provider => provider.state.callCount), [1, 1, 2, 0]);
  assert.equal(h.session.messages.at(-1).stopReason, "error");
  assert.ok(h.notifications.some(message => message.includes("exhausted")));
});

test("ordered Auto skips targets with no configured auth, including the primary", async t => {
  const h = await fixture(t, { primary: opus, fallbacks: [grok, astra, sol] });
  const original = h.runtime.hasConfiguredAuth.bind(h.runtime);
  h.runtime.hasConfiguredAuth = provider => [opus.provider, grok.provider].includes(provider) ? false : original(provider);
  h.providers[2].setResponses([fauxAssistantMessage("C succeeds")]);
  await h.session.prompt("Skip unavailable providers.");
  assert.deepEqual(h.providers.map(provider => provider.state.callCount), [0, 0, 1, 0]);
  assert.equal(h.session.messages.at(-1).model, "astra");
});

test("ordered Auto skips a missing model and does not stop at the broken link", async t => {
  const h = await fixture(t, { primary: opus, fallbacks: [{ provider: "missing", model: "missing" }, astra, sol] });
  h.providers[0].setResponses([failure()]);
  h.providers[2].setResponses([failure(), fauxAssistantMessage("D succeeds")]);
  await h.session.prompt("A broken link must not stop the cascade.");
  assert.equal(h.providers[2].state.callCount, 2);
  assert.equal(h.session.messages.at(-1).model, "sol");
});

test("ordered Auto never dispatches budget-blocked Astra or retries failed Sol", async t => {
  const h = await fixture(t, { primary: opus, fallbacks: [grok, astra, sol], used: 70 });
  h.providers[0].setResponses([failure()]);
  h.providers[1].setResponses([failure()]);
  h.providers[2].setResponses([(_ctx, _opts, _state, model) => {
    assert.equal(model.id, "sol"); return failure();
  }]);
  await h.session.prompt("Protect the reserve while exhausting eligible targets.");
  assert.deepEqual(h.providers.map(provider => provider.state.callCount), [1, 1, 1, 0]);
  assert.equal(h.session.messages.at(-1).stopReason, "error");
});

test("physical Astra gets the before-run budget guard and high fallback reasoning", async (t) => {
  const h = await fixture(t, { physical: true, used: 70 });
  h.providers[2].setResponses([(_ctx, opts, _state, model) => {
    assert.equal(model.id, "sol"); assert.equal(opts.reasoning, "high"); return fauxAssistantMessage("physical guard");
  }]);
  await h.session.prompt("Protect the physical selection too.");
  assert.equal(h.session.model.id, "sol");
});

test("physical error failover cannot activate over-budget Astra mid-run", async (t) => {
  const h = await fixture(t, { primary: grok, physical: true, used: 70 });
  h.providers[1].setResponses([failure()]);
  h.providers[2].setResponses([(_ctx, _opts, _state, model) => {
    assert.equal(model.id, "sol"); return fauxAssistantMessage("guarded failover");
  }]);
  await h.session.prompt("Budget applies to failover too.");
  assert.equal(h.session.model.id, "sol");
  assert.equal(h.providers[2].state.callCount, 1);
});

test("disabled configuration bypasses budget routing", async (t) => {
  const h = await fixture(t, { enabled: false, used: 100 });
  h.providers[2].setResponses([(_ctx, _opts, _state, model) => {
    assert.equal(model.id, "astra"); return fauxAssistantMessage("explicitly disabled");
  }]);
  await h.session.prompt("Disabled guard.");
  assert.equal(h.usageCalls, 0);
});

test("SDK local delegation sends only the explicit text, with no tools or controller history", async (t) => {
  const h = await fixture(t, { primary: opus, localEnabled: true });
  const instruction = "Extract the error code.";
  const text = "The job failed with code E123.";
  h.providers[0].setResponses([fauxAssistantMessage(fauxToolCall("local_task", { instruction, text }, { id: "delegate" }), { stopReason: "toolUse" }),
    context => {
      const answer = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "delegate");
      assert.equal(answer?.isError, false, JSON.stringify(answer));
      assert.match(JSON.stringify(answer), /E123/);
      return fauxAssistantMessage("checked E123");
    }]);
  h.providers[3].setResponses([(context, options) => {
    assert.equal(context.tools?.length ?? 0, 0);
    assert.equal(options.reasoning, undefined);
    assert.equal(options.maxTokens, 2048);
    assert.ok(options.signal instanceof AbortSignal);
    const serialized = JSON.stringify(context);
    assert.doesNotMatch(serialized, /Controller secret|private user history/);
    assert.match(serialized, /E123/);
    return fauxAssistantMessage("E123");
  }]);
  await h.session.prompt("private user history: extract the supplied error with local_task.");
  assert.equal(h.providers[0].state.callCount, 2);
  assert.equal(h.providers[3].state.callCount, 1, JSON.stringify(h.session.messages));
  assert.equal(h.session.model.id, "automodel");
});

test("aborting a pending weekly usage request cannot start a physical inference", async (t) => {
  let entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const h = await fixture(t, { usageResponse: async (_url, options) => {
    entered();
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
  } });
  const prompting = h.session.prompt("Cancel quota lookup.");
  await reached;
  await h.session.abort();
  await prompting;
  assert.equal(h.providers[2].state.callCount, 0);
});
