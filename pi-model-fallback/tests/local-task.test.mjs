import assert from "node:assert/strict";
import test from "node:test";
import { registerLocalTask } from "../lib/local-task.ts";

function fixture({ config = { enabled: true, localModel: { provider: "local", model: "small" } }, result, fail } = {}) {
  let tool, calls = 0, received;
  const usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  registerLocalTask({ registerTool(value) { tool = value; } }, async () => config);
  const ctx = { modelRegistry: {
    find() { return { provider: "local", id: "small", api: "openai-completions" }; },
    streamSimple(model, context, options) {
      calls++; received = { model, context, options };
      return { async result() {
        if (fail) throw new Error("endpoint-secret-error");
        return result ?? { stopReason: "stop", content: [{ type: "text", text: "answer" }], usage };
      } };
    },
  } };
  return { tool, ctx, usage, get calls() { return calls; }, get received() { return received; } };
}
const input = { instruction: "Summarize", text: "bounded input" };
const run = (h, params = input, signal) => h.tool.execute("fixture", params, signal, undefined, h.ctx);

test("local delegation is opt-in, bounded, tool-free, and accounts for nested usage", async () => {
  const h = fixture();
  assert.equal(h.tool.defaultActive, false);
  const result = await run(h);
  assert.equal(h.received.context.tools.length, 0);
  assert.equal(h.received.options.reasoning, undefined);
  assert.equal(h.received.options.maxTokens, 2048);
  assert.equal(result.usage, h.usage);
  assert.equal(result.content[0].text, "answer");
  assert.equal(result.isError, false);
  for (const config of [undefined, { enabled: false }, { enabled: true }]) {
    const missing = fixture({ config: config ?? null });
    await assert.rejects(run(missing), /Configure localModel/);
    assert.equal(missing.calls, 0);
  }
});

test("invalid or oversized local inputs fail before inference", async () => {
  const h = fixture();
  for (const params of [{ ...input, instruction: " " }, { ...input, text: "" },
    { ...input, instruction: "x".repeat(2001) }, { ...input, text: "x".repeat(48001) }]) {
    await assert.rejects(run(h, params), /local_task needs/);
  }
  assert.equal(h.calls, 0);
});

test("local output is bounded and attempted tool calls are never executed", async () => {
  const large = fixture({ result: { stopReason: "length", content: [{ type: "text", text: "x".repeat(20000) }] } });
  const result = await run(large);
  assert.equal(result.details.truncated, true);
  assert.ok(result.content[0].text.length < 12100);
  const tools = fixture({ result: { stopReason: "toolUse", content: [{ type: "toolCall", name: "write", arguments: {} }] } });
  assert.equal((await run(tools)).isError, true);
  assert.equal(tools.calls, 1);
});

test("local failures are redacted and never silently fall back to cloud", async () => {
  const h = fixture({ fail: true });
  await assert.rejects(run(h), error => /no cloud fallback/.test(error.message) && !/endpoint-secret/.test(error.message));
  assert.equal(h.calls, 1);
  const providerError = fixture({ result: { stopReason: "error", errorMessage: "provider-secret", content: [] } });
  const result = await run(providerError);
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /provider-secret/);
});

test("local cancellation propagates", async () => {
  const h = fixture({ fail: true });
  const controller = new AbortController();
  controller.abort(new Error("fixture cancellation"));
  await assert.rejects(run(h, input, controller.signal), /fixture cancellation/);
  assert.equal(h.calls, 0);
});
