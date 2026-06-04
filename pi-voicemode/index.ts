import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const STATUS_KEY = "voicemode";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIO_SERVER_DIR = path.join(__dirname, "audio-server");

function splitLines(onLine: (line: string) => void) {
  let buffer = "";
  return (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const idx = buffer.indexOf("\n");
      if (idx < 0) break;
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) onLine(line);
    }
  };
}

type VoiceTranscriptEvent = {
  text: string;
  handled?: boolean;
  handledBy?: string;
};

export default function(pi: ExtensionAPI) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let lastCtx: ExtensionContext | undefined;
  let transcriptCount = 0;
  let lastSubmittedText = "";
  let lastSubmittedAt = 0;
  let loadingStatus: string | undefined;
  let lastLoadingNotification = "";

  const setStatus = (ctx = lastCtx) => {
    ctx?.ui.setStatus(STATUS_KEY, child ? (loadingStatus ?? `voice: listening (${transcriptCount})`) : "voice: off");
  };

  const notify = (message: string, type: "info" | "error" = "info", ctx = lastCtx) => {
    ctx?.ui.notify(message, type);
  };

  const stop = () => {
    const proc = child;
    child = undefined;
    loadingStatus = undefined;
    if (proc && !proc.killed) proc.kill("SIGTERM");
    setStatus();
  };

  const normalizeTranscript = (value: string) =>
    value
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[\p{P}\p{S}]/gu, "")
      .replace(/\s+/g, " ")
      .trim();

  const sendTranscript = (text: string) => {
    const prompt = text.trim();
    if (!prompt) return;

    // The helper emits one transcript per recorded utterance, but keep a final
    // guard here so extension reloads/late process output cannot double-submit.
    const normalized = normalizeTranscript(prompt);
    const now = Date.now();
    if (normalized === lastSubmittedText && now - lastSubmittedAt < 10_000) return;
    lastSubmittedText = normalized;
    lastSubmittedAt = now;

    const transcriptEvent: VoiceTranscriptEvent = { text: prompt };
    pi.events.emit("voicemode:transcript", transcriptEvent);
    if (transcriptEvent.handled) return;

    transcriptCount += 1;
    setStatus();

    // If the user is already composing in Pi's editor, treat voice as dictation
    // into that editor instead of submitting a separate chat message. This gives
    // interactive flows a chance to collect spoken answers before submission.
    const editorText = lastCtx?.hasUI ? lastCtx.ui.getEditorText() : "";
    if (lastCtx?.isIdle() && editorText.trim()) {
      const separator = /\s$/.test(editorText) ? "" : " ";
      lastCtx.ui.setEditorText(`${editorText}${separator}${prompt}`);
      return;
    }

    if (lastCtx?.isIdle()) pi.sendUserMessage(prompt);
    else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
  };

  const start = async (ctx: ExtensionContext) => {
    lastCtx = ctx;
    if (process.platform !== "darwin") throw new Error("pi-voicemode currently supports macOS.");
    if (child) return;
    transcriptCount = 0;
    lastSubmittedText = "";
    lastSubmittedAt = 0;
    loadingStatus = "voice: starting audio server";
    lastLoadingNotification = "";

    child = spawn("/usr/bin/swift", ["run", "--package-path", AUDIO_SERVER_DIR, "pi-voicemode-audio-server"], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    setStatus(ctx);

    child.stdout.on("data", splitLines((line) => {
      try {
        const message = JSON.parse(line) as { jsonrpc?: "2.0"; method?: string; params?: { text?: string; message?: string } };
        if (message.jsonrpc !== "2.0") return;
        if (message.method === "voice.ready") {
          loadingStatus = undefined;
          setStatus();
          notify("Voice mode is listening with Parakeet.", "info");
        } else if (message.method === "voice.loading" && message.params?.message) {
          loadingStatus = `voice: ${message.params.message}`;
          setStatus();
          if (!lastLoadingNotification || /Downloading Parakeet model/.test(message.params.message) && !/Downloading Parakeet model/.test(lastLoadingNotification)) {
            lastLoadingNotification = message.params.message;
            notify(message.params.message, "info");
          }
        } else if (message.method === "voice.transcript" && message.params?.text) sendTranscript(message.params.text);
        else if (message.method === "voice.error") notify(`Voice mode error: ${message.params?.message ?? "unknown error"}`, "error");
      } catch {
        // SwiftPM and FluidAudio may write non-JSON progress lines to stdout.
      }
    }));

    child.stderr.on("data", splitLines((line) => {
      // SwiftPM build output is expected on first run. Only surface likely runtime failures.
      if (/error:|failed|fatal/i.test(line)) notify(`Voice mode: ${line}`, "error");
    }));
    child.on("exit", (code, signal) => {
      child = undefined;
      loadingStatus = undefined;
      setStatus();
      if (code && code !== 0) notify(`Voice mode stopped with exit code ${code}.`, "error");
      else if (signal && signal !== "SIGTERM") notify(`Voice mode stopped by ${signal}.`, "error");
    });
  };

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    setStatus(ctx);
  });
  pi.on("agent_start", async (_event, ctx) => { lastCtx = ctx; setStatus(ctx); });
  pi.on("agent_end", async (_event, ctx) => { lastCtx = ctx; setStatus(ctx); });
  pi.on("session_shutdown", async () => { stop(); });

  pi.registerCommand("voicemode-start", {
    description: "Start the background Parakeet audio server. Voice commands are sent to Pi until /voicemode-stop is run.",
    handler: async (_args, ctx) => {
      lastCtx = ctx;
      try {
        if (child) {
          ctx.ui.notify(`Voice mode is already listening (${transcriptCount} transcripts).`, "info");
          return;
        }
        await start(ctx);
        ctx.ui.notify("Starting voice mode. First run may build/download Parakeet assets and macOS may ask for Microphone permission.", "info");
      } catch (error) {
        ctx.ui.notify(`Voice mode failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("voicemode-stop", {
    description: "Stop continuous voice input.",
    handler: async (_args, ctx) => {
      lastCtx = ctx;
      if (!child) {
        ctx.ui.notify("Voice mode is already off.", "info");
        return;
      }
      stop();
      ctx.ui.notify("Voice mode stopped.", "info");
    },
  });

  pi.registerCommand("voicemode-status", {
    description: "Show whether voice mode is listening.",
    handler: async (_args, ctx) => {
      lastCtx = ctx;
      setStatus(ctx);
      ctx.ui.notify(child ? `Voice mode is listening (${transcriptCount} transcripts).` : "Voice mode is off.", "info");
    },
  });
}
