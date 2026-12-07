import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { alignAutoFooter, autoModelLabel, createAutoFooter } from "../lib/auto-footer.ts";

test("Auto footer always names the physical provider and model", () => {
  assert.equal(autoModelLabel({ provider: "anthropic", model: "claude-opus-5-5" }), "(auto:anthropic) claude-opus-5-5");
  assert.equal(autoModelLabel({ provider: "openai-codex", model: "gpt-6.1-sol" }), "(auto:openai-codex) gpt-6.1-sol");
  assert.equal(autoModelLabel({ provider: "xai\n", model: "\x1b[31mgrok-4.7\x1b[0m" }), "(auto:xai ) grok-4.7");
});

test("model is right-aligned and takes priority over stats on narrow terminals", () => {
  const label = "(auto:xai) grok-4.7";
  for (let width = 0; width <= 160; width++) {
    const line = alignAutoFooter("↑1000000 ↓1000000 R1000000 context 100.0% high", label, width);
    assert.ok(visibleWidth(line) <= width, `width ${width}: ${line}`);
    if (width >= visibleWidth(label)) {
      assert.ok(line.endsWith(label));
      assert.equal(visibleWidth(line), width);
    }
  }
  const wide = "(auto:供給者) 模型";
  assert.equal(visibleWidth(alignAutoFooter("long stats", wide, 40)), 40);
  assert.ok(alignAutoFooter("long stats", wide, 40).endsWith(wide));
});

function fixture(mode = "tui") {
  let component, frames = 0, unsubscribed = 0, branchChanged;
  let leaf = "one";
  const usage = { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: { total: 0.001 } };
  const entries = [
    { type: "message", message: { role: "assistant", usage } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "usage", usage }, { type: "compaction", usage }, { type: "branch_summary", usage },
  ];
  const ctx = {
    mode, cwd: "/workspace",
    sessionManager: { getLeafId: () => leaf, getEntries: () => entries, getSessionName: () => "test" },
    getContextUsage: () => ({ percent: 12.5 }),
    ui: { setFooter(factory) {
      component?.dispose();
      component = factory?.({ requestRender() { frames++; } }, { fg(_color, text) { return text; } }, {
        getGitBranch: () => "main", getAvailableProviderCount: () => 1,
        getExtensionStatuses: () => new Map([["b", "second"], ["a", "first\nstatus"]]),
        onBranchChange(callback) { branchChanged = callback; return () => { unsubscribed++; }; },
      });
    } },
  };
  const footer = createAutoFooter({ getThinkingLevel: () => "high" });
  return { ctx, footer, entries, get component() { return component; }, get frames() { return frames; },
    get unsubscribed() { return unsubscribed; }, branchChange: () => branchChanged(), append() { entries.push(entries[0]); leaf = "two"; } };
}

test("footer refreshes on dispatch and branch changes, keeps stats, and restores the default", () => {
  const h = fixture();
  h.footer.show(h.ctx, { provider: "anthropic", model: "opus" });
  const lines = h.component.render(120);
  assert.match(lines[0], /\/workspace \(main\) • test/);
  assert.match(lines[1], /↑500 ↓250 R100 W50 \$0.005 context 12.5% high/);
  assert.ok(lines[1].endsWith("(auto:anthropic) opus"));
  assert.equal(lines[2], "first status second");
  h.footer.show(h.ctx, { provider: "xai", model: "grok" });
  assert.equal(h.frames, 1);
  assert.ok(h.component.render(120)[1].endsWith("(auto:xai) grok"));
  h.branchChange();
  assert.equal(h.frames, 2);
  h.append();
  assert.match(h.component.render(120)[1], /↑600/);
  for (let width = 0; width < 120; width++) {
    for (const line of h.component.render(width)) assert.ok(visibleWidth(stripTerminalSequences(line)) <= width);
  }
  h.footer.clear(h.ctx);
  assert.equal(h.component, undefined);
  assert.equal(h.unsubscribed, 1);
  h.footer.clear(h.ctx);
  assert.equal(h.unsubscribed, 1);
});

test("RPC and print modes never install a TUI footer", () => {
  for (const mode of ["rpc", "print", "json"]) {
    const h = fixture(mode);
    h.footer.show(h.ctx, { provider: "xai", model: "grok" });
    assert.equal(h.component, undefined);
  }
});
