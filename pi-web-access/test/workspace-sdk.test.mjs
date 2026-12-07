import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// All requests use a deterministic faux model and one mocked HTTP page.
const sandbox = await mkdtemp(join(tmpdir(), "pi-web-workspace-sdk-"));
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;
process.env.PI_CODING_AGENT_DIR = sandbox;
process.env.PI_OFFLINE = "1";
const { InMemoryCredentialStore, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const TOOL_NAMES = ["web_enable", "web_search", "source_check", "fetch_content", "get_search_content"];
const PAGE = "https://93.184.216.34/workspace-fixture";
const BODY = "Workspace web access preserves fetched content and stored-result retrieval.";

async function fixture(t, entry, config = {}) {
  await writeFile(join(sandbox, "web-search.json"), JSON.stringify({
    workflow: "none", toolActivation: "dynamic", fetchRouting: { providers: ["http"] }, ...config,
  }));
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async input => {
    const url = String(input instanceof Request ? input.url : input);
    assert.equal(url, PAGE, "unexpected network request");
    fetches++;
    return new Response(BODY, { headers: { "content-type": "text/plain" } });
  };
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  });
  const faux = fauxProvider({ provider: "web-sdk-fixture", api: "web-sdk-fixture", models: [{ id: "fixture" }], tokensPerSecond: 100000 });
  runtime.registerNativeProvider(faux.provider);
  await runtime.refresh({ allowNetwork: false });
  const settings = SettingsManager.inMemory({
    packages: [], extensions: [], compaction: { enabled: false }, cacheWarming: "off", retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd: sandbox, agentDir: sandbox, settingsManager: settings,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "Offline workspace web fixture.", appendSystemPrompt: [],
    additionalExtensionPaths: [fileURLToPath(new URL(entry, import.meta.url))],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: sandbox, agentDir: sandbox, modelRuntime: runtime, model: runtime.getModel("web-sdk-fixture", "fixture"),
    thinkingLevel: "off", settingsManager: settings, sessionManager: SessionManager.inMemory(sandbox),
    resourceLoader: loader, tools: TOOL_NAMES,
  });
  const errors = [];
  await session.bindExtensions({ mode: "json", onError: error => errors.push(error) });
  t.after(async () => {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    globalThis.fetch = originalFetch;
    assert.deepEqual(errors, []);
  });
  return { session, faux, get fetches() { return fetches; } };
}

for (const entry of ["../index.ts", "../dist/index.js"]) {
  test(`real Pi SDK loads ${entry}, enables tools, fetches, and retrieves stored content`, async t => {
    const h = await fixture(t, entry);
    let responseId;
    h.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("web_enable", {}, { id: "enable" }), { stopReason: "toolUse" }),
      context => {
        const names = h.session.getActiveToolNames();
        for (const name of TOOL_NAMES) assert.ok(names.includes(name), name);
        return fauxAssistantMessage(fauxToolCall("fetch_content", { url: PAGE, mode: "raw" }, { id: "fetch" }), { stopReason: "toolUse" });
      },
      context => {
        const result = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "fetch");
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.match(JSON.stringify(result), /preserves fetched content/);
        responseId = result.details.responseId;
        assert.ok(responseId);
        return fauxAssistantMessage(fauxToolCall("get_search_content", { responseId }, { id: "stored" }), { stopReason: "toolUse" });
      },
      context => {
        const result = context.messages.find(message => message.role === "toolResult" && message.toolCallId === "stored");
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.match(JSON.stringify(result), /preserves fetched content/);
        return fauxAssistantMessage("stored content verified");
      },
    ]);
    await h.session.prompt("Enable web access, fetch the fixture, and retrieve it from storage.");
    assert.equal(h.session.messages.at(-1).stopReason, "stop", JSON.stringify(h.session.messages.at(-1)));
    assert.equal(h.session.messages.at(-1).content[0].text, "stored content verified");
    assert.equal(h.fetches, 1);
    assert.equal(h.faux.state.callCount, 4);
    assert.equal(h.session.messages.filter(message => message.role === "user").length, 1);
  });
}

test("real Pi SDK respects disabled web capabilities", async t => {
  const h = await fixture(t, "../index.ts", {
    tools: { fetchContent: { enabled: false }, sourceCheck: { enabled: false } },
  });
  const names = h.session.getAllTools().map(tool => tool.name);
  assert.equal(names.includes("fetch_content"), false);
  assert.equal(names.includes("source_check"), false);
  assert.ok(names.includes("web_search"));
  assert.ok(names.includes("web_enable"));
  assert.equal(h.fetches, 0);
});
