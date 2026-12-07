import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { KeybindingsManager, setKeybindings } from "@earendil-works/pi-tui";

setKeybindings(new KeybindingsManager({ "app.interrupt": { defaultKeys: "escape", description: "Interrupt" } }));
const modelFallback = (await createJiti(import.meta.url).import("../extensions/index.ts")).default;
const SOURCE = { provider: "fixture", model: "source" };
const FALLBACK = { provider: "fixture", model: "fallback" };
const NEXT = { provider: "fixture", model: "third" };
const refModel = ({ provider, model }) => ({ provider, id: model });
const rule = (from, to) => ({ matchModels: [from], statuses: [429, 529], fallback: to });

async function createHarness({ rules = [rule(SOURCE, FALLBACK)], autoRetry = true, configExtra = {}, switchModel, preselect = false, enabled = true, stateFileContents } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-model-fallback-boundary-"));
  const root = join(cwd, ".pi", "model-fallback");
  await mkdir(root, { recursive: true });
  await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["pi-model-fallback"] }));
  await writeFile(join(root, "config.json"), JSON.stringify({ version: 1, enabled, autoRetry, ...configExtra, rules }));
  if (stateFileContents !== undefined) await writeFile(join(root, "state.json"), stateFileContents);
  else if (preselect) await writeFile(join(root, "state.json"), JSON.stringify({ version: 1, entries: [{ source: SOURCE, fallback: FALLBACK, status: 429, until: new Date(Date.now() + 3600000).toISOString(), createdAt: new Date().toISOString() }] }));
  const handlers = new Map();
  const calls = { models: [], prompts: [], notifications: [] };
  const tools = new Map();
  const commands = new Map();
  let terminalInput;
  let ctx;
  let serial = 0;
  const entries = [{ type: "message", id: "user", message: { role: "user", content: "finish the existing work" } }];
  const pi = {
    on(type, handler) { handlers.set(type, handler); },
    registerVirtualModel() {},
    registerCommand(name, command) { commands.set(name, command); }, registerTool(tool) { tools.set(tool.name, tool); },
    async setModel(model) {
      if (switchModel && !(await switchModel(model))) return false;
      calls.models.push(model);
      const previousModel = ctx.model;
      ctx.model = model;
      await handlers.get("model_select")?.({ model, previousModel, source: "set" }, ctx);
      return true;
    },
    sendUserMessage(...args) { calls.prompts.push(args); },
  };
  ctx = {
    cwd, mode: "tui", hasUI: true, model: refModel(SOURCE),
    modelRegistry: { find: (provider, id) => ({ provider, id }) },
    ui: {
      notify: (message, level) => calls.notifications.push({ message, level }), setStatus() {},
      confirm: async () => true,
      onTerminalInput(handler) { terminalInput = handler; return () => { terminalInput = undefined; }; },
    },
    sessionManager: { getBranch: () => entries, getEntries: () => entries },
  };
  modelFallback(pi);
  await handlers.get("session_start")?.({}, ctx);
  async function start() { await handlers.get("before_agent_start")?.({ messageType: "user", prompt: "finish the existing work" }, ctx); }
  await start();
  async function fail(errorMessage = "Error: 429 quota exceeded") {
    const message = { role: "assistant", provider: ctx.model.provider, model: ctx.model.id, stopReason: "error", errorMessage, content: [] };
    const entry = { type: "message", id: `error-${++serial}`, message };
    entries.push(entry);
    await handlers.get("turn_end")?.({ message, messageEntryId: entry.id }, ctx);
    return entry;
  }
  async function settle(outcome = "error") {
    const handler = handlers.get("agent_before_settle");
    assert.equal(typeof handler, "function", "fallback must use Pi's actionable settle boundary");
    return handler({ outcome, entries: [], continue: false, context: { contextEntries: entries.map(entry => ({ sourceEntry: entry, messages: [entry.message] })), pendingMessages: [], canContinue: false } }, ctx);
  }
  return { calls, commands, ctx, entries, handlers, fail, settle, start, tools, escape: () => terminalInput?.("\u001b"), statePath: join(root, "state.json") };
}

test("a failure switches only at settlement and continues without a second user request", async () => {
  const h = await createHarness();
  const failed = await h.fail();
  assert.equal(h.calls.models.length, 0, "do not interfere with core retries");
  assert.deepEqual(await h.settle(), { entries: [{ type: "context_edit", targetId: failed.id, replacement: null }], continue: true });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
  assert.equal(h.calls.prompts.length, 0);
  const state = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.deepEqual(state.entries[0].source, SOURCE);
  assert.deepEqual(state.entries[0].fallback, FALLBACK);
});

test("finite cascade survives agent_start continuation events without revisiting failed models", async () => {
  const h = await createHarness({ rules: [rule(SOURCE, FALLBACK), rule(FALLBACK, NEXT), rule(NEXT, SOURCE)] });
  await h.fail();
  assert.equal((await h.settle()).continue, true);
  await h.handlers.get("agent_start")?.({}, h.ctx);
  await h.fail();
  assert.equal((await h.settle()).continue, true);
  await h.fail();
  assert.equal(await h.settle(), undefined);
  assert.deepEqual(h.calls.models, [refModel(FALLBACK), refModel(NEXT)]);
  assert.equal(h.calls.prompts.length, 0);
});

test("persistent preselection still allows an onward fallback but not a return to the source", async () => {
  const h = await createHarness({ preselect: true, rules: [rule(SOURCE, FALLBACK), rule(FALLBACK, NEXT), rule(NEXT, SOURCE)] });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
  await h.fail();
  assert.equal((await h.settle()).continue, true);
  await h.fail();
  assert.equal(await h.settle(), undefined);
  assert.deepEqual(h.calls.models, [refModel(FALLBACK), refModel(NEXT)]);
});

test("response metadata keeps retry headers without switching before settlement", async () => {
  const h = await createHarness();
  await h.handlers.get("after_provider_response")({ status: 429, headers: { "retry-after": "60" } }, h.ctx);
  assert.equal(h.calls.models.length, 0);
  await h.fail("You have hit your usage limit.");
  await h.settle();
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.ok(Date.parse(entries[0].until) - Date.parse(entries[0].createdAt) <= 61000);
});

test("ChatGPT subscription usage limit without an HTTP status triggers the configured fallback", async () => {
  const h = await createHarness();
  const failed = await h.fail("The ChatGPT user has reached their Subscription Sharing usage limit.\nAsk the user to try again after their usage limit resets or use an API key instead.");
  assert.deepEqual(h.calls.models, [], "do not switch before Pi settles its retries");
  assert.deepEqual(await h.settle(), { entries: [{ type: "context_edit", targetId: failed.id, replacement: null }], continue: true });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries[0].status, 429);
  assert.equal(h.calls.prompts.length, 0);
});

test("observed HTTP status is preserved over a synthetic ChatGPT quota 429", async () => {
  const h = await createHarness({ rules: [{ matchModels: [SOURCE], statuses: [500], fallback: FALLBACK }] });
  await h.handlers.get("after_provider_response")({ status: 500, headers: {} }, h.ctx);
  const failed = await h.fail("The ChatGPT user has reached their Subscription Sharing usage limit.");
  assert.deepEqual(await h.settle(), { entries: [{ type: "context_edit", targetId: failed.id, replacement: null }], continue: true });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries[0].status, 500);
});

test("idle timeout errors trigger fallback after settlement even after HTTP 200", async () => {
  for (const errorMessage of [
    "terminated",
    "Request timed out. Node.js fetch timed out waiting for response headers; configure a matching undici fetch and fetchOptions.dispatcher with an Agent whose headersTimeout is at least the SDK timeout.",
  ]) {
    const h = await createHarness({ rules: [{ matchModels: [SOURCE], statuses: [503], fallback: FALLBACK }] });
    if (errorMessage === "terminated") await h.handlers.get("after_provider_response")({ status: 200, headers: {} }, h.ctx);
    const failed = await h.fail(errorMessage);
    assert.deepEqual(h.calls.models, [], "do not switch before Pi settles its retries");
    assert.deepEqual(await h.settle(), { entries: [{ type: "context_edit", targetId: failed.id, replacement: null }], continue: true });
    assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
    const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
    assert.equal(entries[0].status, 503);
    assert.equal(Date.parse(entries[0].until) - Date.parse(entries[0].createdAt), 600000);
    assert.equal(h.calls.prompts.length, 0);
  }
});

test("a terminated message on an aborted turn never triggers fallback", async () => {
  const h = await createHarness({ rules: [{ matchModels: [SOURCE], statuses: [503], fallback: FALLBACK }] });
  const message = { role: "assistant", ...SOURCE, stopReason: "aborted", errorMessage: "terminated" };
  await h.handlers.get("turn_end")({ message, messageEntryId: "aborted" }, h.ctx);
  assert.equal(await h.settle("aborted"), undefined);
  assert.deepEqual(h.calls.models, []);
  assert.equal(existsSync(h.statePath), false);
});

test("response status cannot cross models or provider requests", async () => {
  const h = await createHarness({ rules: [rule(SOURCE, FALLBACK), rule(FALLBACK, NEXT)] });
  await h.handlers.get("after_provider_response")({ status: 429, headers: {} }, h.ctx);
  h.ctx.model = refModel(FALLBACK);
  await h.fail("Unclassified provider error");
  assert.equal(await h.settle(), undefined);
  await h.handlers.get("after_provider_response")({ status: 429, headers: {} }, h.ctx);
  await h.handlers.get("before_provider_request")({}, h.ctx);
  await h.fail("Unclassified provider error");
  assert.equal(await h.settle(), undefined);
  assert.equal(h.calls.models.length, 0);
});

test("interrupt during core retry suppresses fallback even if settlement remains an error", async () => {
  const h = await createHarness();
  await h.fail(); h.escape();
  assert.equal(await h.settle(), undefined);
  assert.equal(h.calls.models.length, 0);
  await h.start(); await h.fail();
  assert.equal((await h.settle()).continue, true);
});

test("aborted settlement never switches or resumes", async () => {
  const h = await createHarness(); await h.fail();
  assert.equal(await h.settle("aborted"), undefined);
  assert.equal(h.calls.models.length, 0);
});

test("interrupt while target activation is pending prevents continuation and persistence", async () => {
  let release, entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const h = await createHarness({ switchModel: () => { entered(); return new Promise(resolve => { release = resolve; }); } });
  await h.fail(); const settling = h.settle();
  await Promise.race([reached, settling]); h.escape(); release(true);
  assert.equal(await settling, undefined);
  assert.equal(existsSync(h.statePath), false);
});

test("successful retry clears the old failure", async () => {
  const h = await createHarness(); await h.fail();
  await h.handlers.get("turn_end")({ message: { role: "assistant", stopReason: "stop" }, messageEntryId: "ok" }, h.ctx);
  assert.equal(await h.settle("completed"), undefined);
  assert.equal(h.calls.models.length, 0);
});

test("unavailable target stops without persisting or replaying", async () => {
  const h = await createHarness({ switchModel: async () => false }); await h.fail();
  assert.equal(await h.settle(), undefined);
  assert.equal(existsSync(h.statePath), false);
  assert.equal(h.calls.prompts.length, 0);
});

test("autoRetry false switches the model without continuing", async () => {
  const h = await createHarness({ autoRetry: false }); await h.fail();
  assert.equal(await h.settle(), undefined);
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
});

test("disabled config skips persistent state loading at agent startup", async () => {
  const h = await createHarness({ enabled: false, stateFileContents: "not-json" });
  assert.equal(h.calls.notifications.some(({ message }) => message.includes("state error")), false);
  assert.deepEqual(h.calls.models, []);
});

test("manual selection cancels pending fallback", async () => {
  const h = await createHarness(); await h.fail(); h.ctx.model = refModel(NEXT);
  await h.handlers.get("model_select")({ model: h.ctx.model, source: "set" }, h.ctx);
  assert.equal(await h.settle(), undefined);
  assert.equal(h.calls.models.length, 0);
});

test("saving config mid-run does not disable fallback for later failures", async () => {
  const h = await createHarness();
  const tool = h.tools.get("model_fallback_config");
  assert.equal(typeof tool?.execute, "function");
  await tool.execute("save-1", { action: "save", configJson: JSON.stringify({ version: 1, enabled: true, autoRetry: true, rules: [rule(SOURCE, FALLBACK)] }) }, undefined, undefined, h.ctx);
  await h.fail();
  assert.equal((await h.settle()).continue, true);
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
});

test("shutdown removes the terminal listener and pending work", async () => {
  const h = await createHarness(); await h.fail();
  await h.handlers.get("session_shutdown")({}, h.ctx); h.escape();
  assert.equal(await h.settle(), undefined);
});

const TRANSIENT_ENTRY = (ageMs, overrides = {}) => JSON.stringify({
  version: 1,
  entries: [{
    source: SOURCE,
    fallback: FALLBACK,
    status: 429,
    until: new Date(Date.now() + 3600000).toISOString(),
    createdAt: new Date(Date.now() - ageMs).toISOString(),
    transient: true,
    probe: true,
    ...overrides,
  }],
});

test("a transient overload 429 persists a short cooldown instead of pinning 72h", async () => {
  const h = await createHarness();
  await h.fail("429 该模型当前访问量过大，请您稍后再试");
  assert.equal((await h.settle()).continue, true);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries[0].transient, true);
  assert.equal(entries[0].probe, true);
  assert.equal(Date.parse(entries[0].until) - Date.parse(entries[0].createdAt), 600000);
});

test("a quota 429 keeps the long default cooldown", async () => {
  const h = await createHarness();
  await h.fail("429 Usage limit reached for 5 hour. Your limit will reset at 2026-11-12 23:00:00");
  assert.equal((await h.settle()).continue, true);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries[0].transient, false);
  assert.equal(entries[0].probe, false);
  assert.equal(Date.parse(entries[0].until) - Date.parse(entries[0].createdAt), 72 * 60 * 60 * 1000);
});

test("CJK usage-limit wording counts as quota, not overload", async () => {
  const h = await createHarness();
  await h.fail("429 用量已达上限，请稍后再试");
  assert.equal((await h.settle()).continue, true);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries[0].transient, false);
  assert.equal(entries[0].probe, false);
});

test("an explicit rule cooldownMs is honored instead of being probed early", async () => {
  const h = await createHarness({ rules: [{ matchModels: [SOURCE], statuses: [429], cooldownMs: 3600000, fallback: FALLBACK }] });
  await h.fail("429 该模型当前访问量过大，请您稍后再试");
  await h.settle();
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(Date.parse(entries[0].until) - Date.parse(entries[0].createdAt), 3600000);
  assert.equal(entries[0].probe, false, "an explicit cooldown is user intent and must not be re-probed early");
});

test("a Retry-After header disables early probing", async () => {
  const h = await createHarness();
  await h.handlers.get("after_provider_response")({ status: 429, headers: { "retry-after": "900" } }, h.ctx);
  await h.fail("429 The service may be temporarily overloaded");
  await h.settle();
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries[0].transient, true);
  assert.equal(entries[0].probe, false, "the provider's stated reset window wins");
});

test("an aborted turn does not delete the probed entry", async () => {
  const h = await createHarness({ stateFileContents: TRANSIENT_ENTRY(20 * 60 * 1000) });
  await h.handlers.get("turn_end")({
    message: { role: "assistant", provider: SOURCE.provider, model: SOURCE.model, stopReason: "aborted", content: [] },
    messageEntryId: "esc",
  }, h.ctx);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries.length, 1, "an interrupted turn proves nothing about the provider");
});

test("an aged transient entry retries the source model instead of preselecting the fallback", async () => {
  const h = await createHarness({ stateFileContents: TRANSIENT_ENTRY(20 * 60 * 1000) });
  assert.deepEqual(h.calls.models, [], "the source model must be retried, not replaced");
  assert.ok(h.calls.notifications.some(({ message }) => message.includes("retrying")));
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries.length, 1, "a probe must not rewrite state before the source model answers");
});

test("a successful turn clears the probed transient entry", async () => {
  const h = await createHarness({ stateFileContents: TRANSIENT_ENTRY(20 * 60 * 1000) });
  await h.handlers.get("turn_end")({
    message: { role: "assistant", provider: SOURCE.provider, model: SOURCE.model, stopReason: "stop", content: [] },
    messageEntryId: "recovered",
  }, h.ctx);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.deepEqual(entries, []);
  assert.ok(h.calls.notifications.some(({ message }) => message.includes("answered again")));
});

test("a transient entry inside the probe window still preselects the fallback", async () => {
  const h = await createHarness({ stateFileContents: TRANSIENT_ENTRY(60 * 1000) });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
});

test("recoveryProbeMs 0 disables probing", async () => {
  const h = await createHarness({ configExtra: { recoveryProbeMs: 0 }, stateFileContents: TRANSIENT_ENTRY(20 * 60 * 1000) });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
});

test("a quota entry is never probed and keeps its full cooldown", async () => {
  const h = await createHarness({ stateFileContents: TRANSIENT_ENTRY(30 * 60 * 1000, { transient: false, probe: false }) });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
});

test("legacy entries without the transient flag keep the old preselect behavior", async () => {
  const legacy = JSON.stringify({
    version: 1,
    entries: [{
      source: SOURCE,
      fallback: FALLBACK,
      status: 429,
      until: new Date(Date.now() + 3600000).toISOString(),
      createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }],
  });
  const h = await createHarness({ stateFileContents: legacy });
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)]);
});

test("a realistic transient entry is probed before it expires", async () => {
  // Real entries expire after transientCooldownMs (10 minutes). The probe window
  // has to sit inside that window, otherwise pruning removes the entry before
  // the retry can happen and the probe path is dead code.
  const createdAt = Date.now() - 6 * 60 * 1000;
  const h = await createHarness({
    stateFileContents: JSON.stringify({
      version: 1,
      entries: [{
        source: SOURCE,
        fallback: FALLBACK,
        status: 429,
        until: new Date(createdAt + 10 * 60 * 1000).toISOString(),
        createdAt: new Date(createdAt).toISOString(),
        transient: true,
        probe: true,
      }],
    }),
  });
  assert.deepEqual(h.calls.models, [], "the source model must be retried instead of preselecting the fallback");
  assert.ok(h.calls.notifications.some(({ message }) => message.includes("retrying")));
});

test("model-fallback:clear drops a single entry without switching models", async () => {
  const h = await createHarness({ stateFileContents: TRANSIENT_ENTRY(60 * 1000) });
  const clear = h.commands.get("model-fallback:clear");
  assert.equal(typeof clear?.handler, "function");
  await clear.handler("fixture/source", h.ctx);
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.deepEqual(entries, []);
  assert.deepEqual(h.calls.models, [refModel(FALLBACK)], "clearing must not change the active model");
});

test("model-fallback:clear rejects a key without a provider", async () => {
  const h = await createHarness({ stateFileContents: TRANSIENT_ENTRY(60 * 1000) });
  await h.commands.get("model-fallback:clear").handler("source", h.ctx);
  assert.ok(h.calls.notifications.some(({ level }) => level === "warning"));
  const { entries } = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(entries.length, 1);
});

async function statusReport(h) {
  const status = h.commands.get("model-fallback:status");
  assert.equal(typeof status?.handler, "function");
  await status.handler("", h.ctx);
  const notification = h.calls.notifications.at(-1);
  assert.equal(notification.level, "info");
  return notification.message;
}

function statusPaths(h) {
  const root = join(h.ctx.cwd, ".pi", "model-fallback");
  return { config: join(root, "config.json"), state: join(root, "state.json") };
}

test("model-fallback:status renders every line of the empty enabled report", async () => {
  const h = await createHarness();
  const paths = statusPaths(h);
  assert.equal(await statusReport(h), [
    "Model fallback: enabled",
    "Auto retry: enabled",
    `Config: ${paths.config}`,
    `State: ${paths.state}`,
    "Rules: 1",
    "Config warnings: none",
    "Persistent entries: 0",
    "Active fallback: none",
    "Original model: none",
    "Reason: none",
  ].join("\n"));
});

test("model-fallback:status renders disabled flags in the empty report", async () => {
  const h = await createHarness({ enabled: false, autoRetry: false });
  const paths = statusPaths(h);
  assert.equal(await statusReport(h), [
    "Model fallback: disabled",
    "Auto retry: disabled",
    `Config: ${paths.config}`,
    `State: ${paths.state}`,
    "Rules: 1",
    "Config warnings: none",
    "Persistent entries: 0",
    "Active fallback: none",
    "Original model: none",
    "Reason: none",
  ].join("\n"));
});

test("model-fallback:status lists transient and quota entries in state-file order", async () => {
  const busy = { provider: "fixture", model: "busy" };
  const spare = { provider: "fixture", model: "spare" };
  const quota = { provider: "fixture", model: "quota" };
  const now = Date.now();
  const untilTransient = new Date(now + 9 * 60 * 1000).toISOString();
  const untilQuota = new Date(now + 72 * 60 * 60 * 1000).toISOString();
  const h = await createHarness({
    stateFileContents: JSON.stringify({
      version: 1,
      entries: [
        { source: busy, fallback: spare, status: 529, until: untilTransient, createdAt: new Date(now).toISOString(), transient: true, probe: true },
        { source: quota, fallback: FALLBACK, status: 429, until: untilQuota, createdAt: new Date(now).toISOString() },
      ],
    }),
  });
  const paths = statusPaths(h);
  assert.equal(await statusReport(h), [
    "Model fallback: enabled",
    "Auto retry: enabled",
    `Config: ${paths.config}`,
    `State: ${paths.state}`,
    "Rules: 1",
    "Config warnings: none",
    "Persistent entries: 2",
    `- fixture/busy -> fixture/spare until ${untilTransient} (529 transient, 9m left)`,
    `- fixture/quota -> fixture/fallback until ${untilQuota} (429, 3d left)`,
    "Active fallback: none",
    "Original model: none",
    "Reason: none",
  ].join("\n"));
});

test("model-fallback:status renders a single duplicate-rule warning", async () => {
  const h = await createHarness({ rules: [rule(SOURCE, FALLBACK), rule(SOURCE, FALLBACK)] });
  const paths = statusPaths(h);
  assert.equal(await statusReport(h), [
    "Model fallback: enabled",
    "Auto retry: enabled",
    `Config: ${paths.config}`,
    `State: ${paths.state}`,
    "Rules: 2",
    "Config warnings: 1 warning: rules[1] is shadowed by rules[0] because both rules match the same providers/models and statuses; the earlier rule wins first.",
    "Persistent entries: 0",
    "Active fallback: none",
    "Original model: none",
    "Reason: none",
  ].join("\n"));
});

test("model-fallback:status joins multiple shadow warnings with semicolons", async () => {
  const h = await createHarness({
    rules: [
      { matchProviders: ["fixture"], statuses: [429, 529], fallback: FALLBACK },
      rule(SOURCE, FALLBACK),
      rule(NEXT, FALLBACK),
    ],
  });
  const paths = statusPaths(h);
  assert.equal(await statusReport(h), [
    "Model fallback: enabled",
    "Auto retry: enabled",
    `Config: ${paths.config}`,
    `State: ${paths.state}`,
    "Rules: 3",
    "Config warnings: 2 warnings: rules[1] has model match fixture/source shadowed by rules[0] for statuses 429, 529; the earlier provider-wide rule wins first.; rules[2] has model match fixture/third shadowed by rules[0] for statuses 429, 529; the earlier provider-wide rule wins first.",
    "Persistent entries: 0",
    "Active fallback: none",
    "Original model: none",
    "Reason: none",
  ].join("\n"));
});
