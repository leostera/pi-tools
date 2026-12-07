import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./internal.ts";
import { parseUsagePayload, type WeeklyUsage, type WeeklyWindow } from "./weekly-budget.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const MAX_BYTES = 64 * 1024;

function accountId(token: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    if (!isRecord(payload)) return;
    const auth = payload["https://api.openai.com/auth"];
    if (!isRecord(auth)) return;
    const id = auth.chatgpt_account_id;
    return typeof id === "string" && id.length > 0 && id.length <= 512 && !/[\r\n]/.test(id) ? id : undefined;
  } catch { return; }
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("empty body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) throw new Error("oversized body");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Errors intentionally exclude response bodies, URLs, tokens, and SDK auth errors. */
export async function fetchWeeklyUsage(token: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<WeeklyUsage> {
  const id = accountId(token);
  if (!id) return { kind: "unknown", reason: "OpenAI subscription credentials are unavailable." };
  const deadline = AbortSignal.timeout(5_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await fetcher(USAGE_URL, {
      method: "GET", redirect: "error", signal: requestSignal,
      headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": id, Accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { kind: "unknown", reason: `Usage endpoint returned HTTP ${response.status}.` };
    }
    const window = parseUsagePayload(await boundedJson(response));
    return window ? { kind: "known", window } : { kind: "unknown", reason: "No valid weekly window in the usage response." };
  } catch {
    signal?.throwIfAborted();
    return { kind: "unknown", reason: "Usage request failed, timed out, or returned invalid data." };
  }
}

/** Session-local cache, keyed by account; never persisted and never valid across a reset. */
export class OpenAIUsage {
  private cached?: { account: string; value: WeeklyUsage; expiresAt: number };

  observe(window: WeeklyWindow): void {
    // Only attach transport observations to an account resolved by read().
    if (!this.cached) return;
    this.cached = { account: this.cached.account, value: { kind: "known", window },
      expiresAt: Math.min(window.observedAt + 60_000, window.resetsAt) };
  }

  clear(): void { this.cached = undefined; }

  async read(ctx: ExtensionContext, signal?: AbortSignal, force = false): Promise<WeeklyUsage> {
    let token: string | undefined;
    try { token = (await ctx.modelRegistry.getProviderAuth("openai-codex"))?.auth.apiKey; }
    catch {
      signal?.throwIfAborted();
      return { kind: "unknown", reason: "Could not resolve OpenAI subscription credentials." };
    }
    signal?.throwIfAborted();
    const account = token ? accountId(token) : undefined;
    if (!token || !account) return { kind: "unknown", reason: "OpenAI subscription credentials are unavailable." };
    const now = Date.now();
    if (!force && this.cached?.account === account && this.cached.expiresAt > now) return this.cached.value;
    const value = await fetchWeeklyUsage(token, signal);
    signal?.throwIfAborted();
    this.cached = { account, value, expiresAt: value.kind === "known"
      ? Math.min(value.window.observedAt + 60_000, value.window.resetsAt) : Date.now() + 30_000 };
    return value;
  }
}
