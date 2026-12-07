import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ModelRef } from "./config.ts";

function singleLine(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text).replace(/[\r\n\t]/g, " "));
}

export function autoModelLabel(model: ModelRef): string {
  return `(auto:${singleLine(model.provider)}) ${singleLine(model.model)}`;
}

/** The model has priority over stats, even when there is only one provider or a narrow terminal. */
export function alignAutoFooter(left: string, right: string, width: number): string {
  const label = truncateToWidth(right, width, "");
  const room = width - visibleWidth(label);
  const stats = room > 2 ? truncateToWidth(left, room - 2, "") : "";
  return stats + " ".repeat(Math.max(0, width - visibleWidth(stats) - visibleWidth(label))) + label;
}

function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

function directoryLabel(cwd: string): string {
  const path = relative(homedir(), cwd);
  return path === "" ? "~" : !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`) ? `~${sep}${path}` : cwd;
}

function usageStats(ctx: ExtensionContext): string[] {
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
  const add = (usage?: Usage) => {
    if (!usage) return;
    input += usage.input;
    output += usage.output;
    cacheRead += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
    cost += usage.cost.total;
  };
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") add(entry.usage);
    if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) add(entry.message.usage);
  }
  return [
    ...(input ? [`↑${tokens(input)}`] : []),
    ...(output ? [`↓${tokens(output)}`] : []),
    ...(cacheRead ? [`R${tokens(cacheRead)}`] : []),
    ...(cacheWrite ? [`W${tokens(cacheWrite)}`] : []),
    ...(cost ? [`$${cost.toFixed(3)}`] : []),
  ];
}

/** Uses only Pi's public footer/context API; non-Auto selections restore the built-in footer. */
export function createAutoFooter(pi: ExtensionAPI) {
  let target: ModelRef | undefined;
  let installed = false;
  let requestRender: (() => void) | undefined;

  return {
    show(ctx: ExtensionContext, model: ModelRef): void {
      if (ctx.mode !== "tui") return;
      target = model;
      if (installed) { requestRender?.(); return; }
      installed = true;
      ctx.ui.setFooter((tui, theme, footerData) => {
        const render = () => tui.requestRender();
        requestRender = render;
        const unsubscribe = footerData.onBranchChange(render);
        let stats: string[] | undefined;
        let leaf: string | null | undefined;
        return {
          invalidate() { stats = undefined; },
          dispose() { unsubscribe(); if (requestRender === render) requestRender = undefined; },
          render(width) {
            const currentLeaf = ctx.sessionManager.getLeafId();
            if (!stats || leaf !== currentLeaf) {
              stats = usageStats(ctx);
              leaf = currentLeaf;
            }
            const usage = ctx.getContextUsage();
            const context = usage?.percent == null ? "context ?" : `context ${usage.percent.toFixed(1)}%`;
            const left = [...stats, context, pi.getThinkingLevel()].join(" ");
            const right = target ? autoModelLabel(target) : "(auto:pending) pending";
            const branch = footerData.getGitBranch();
            const name = ctx.sessionManager.getSessionName();
            const cwd = directoryLabel(ctx.cwd) + (branch ? ` (${branch})` : "") + (name ? ` • ${name}` : "");
            const lines = [
              theme.fg("dim", truncateToWidth(singleLine(cwd), width)),
              theme.fg("dim", alignAutoFooter(left, right, width)),
            ];
            const statuses = [...footerData.getExtensionStatuses()].sort(([a], [b]) => a.localeCompare(b));
            if (statuses.length) lines.push(theme.fg("dim", truncateToWidth(statuses.map(([, text]) => singleLine(text)).join(" "), width)));
            return lines;
          },
        };
      });
    },
    clear(ctx: ExtensionContext): void {
      target = undefined;
      if (!installed) return;
      installed = false;
      ctx.ui.setFooter(undefined);
      requestRender = undefined;
    },
  };
}
