import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Effect } from "effect";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";

const OUT_DIR = path.resolve(process.cwd(), "gui-captures");
const DEFAULT_FORMAT = "png";

type CaptureTarget = "screen" | "foreground_app";

const run = <A>(effect: Effect.Effect<A, unknown, never>) => Effect.runPromise(effect);
const tryPromise = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: (cause) => cause });

const execFileEffect = (file: string, args: string[]) =>
  tryPromise(() => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(file, args, { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  }));

const ensureOutDir = () => tryPromise(() => fs.mkdir(OUT_DIR, { recursive: true }));

const platformCheck = () => Effect.gen(function* () {
  if (process.platform !== "darwin") {
    return yield* Effect.fail(new Error("pi-gui currently supports macOS via screencapture. Linux/Windows backends can be added next."));
  }
});

const foregroundAppName = () => Effect.gen(function* () {
  yield* platformCheck();
  const script = 'tell application "System Events" to get name of first application process whose frontmost is true';
  const { stdout } = yield* execFileEffect("osascript", ["-e", script]);
  return stdout.trim();
});

const focusApplication = (appName: string) => Effect.gen(function* () {
  yield* platformCheck();
  const safe = appName.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
  yield* execFileEffect("osascript", ["-e", `tell application "${safe}" to activate`]);
  yield* Effect.sleep("500 millis");
});

const restoreFocus = (appName: string | undefined) => Effect.gen(function* () {
  if (!appName) return;
  // Restore focus asynchronously so the screenshot completes first, then Pi/Terminal
  // gets keyboard focus back for normal controls.
  yield* Effect.sleep("150 millis");
  yield* focusApplication(appName).pipe(Effect.catchAll(() => Effect.void));
});

const captureScreenshot = (options: { target?: CaptureTarget; app?: string; display?: number; name?: string }) => Effect.gen(function* () {
  yield* platformCheck();
  yield* ensureOutDir();

  const previousFrontmost = yield* foregroundAppName().pipe(Effect.catchAll(() => Effect.succeed(undefined)));
  if (options.app) yield* focusApplication(options.app);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const baseName = options.name?.replace(/[^a-zA-Z0-9_.-]/g, "_") || `screenshot-${stamp}`;
  const filePath = path.join(OUT_DIR, `${baseName}.${DEFAULT_FORMAT}`);

  const args = ["-x", "-t", DEFAULT_FORMAT];
  if (typeof options.display === "number") args.push("-D", String(options.display));
  args.push(filePath);
  yield* execFileEffect("screencapture", args);
  if (options.app) yield* restoreFocus(previousFrontmost);

  const data = yield* tryPromise(() => fs.readFile(filePath));
  const frontmost = yield* foregroundAppName().pipe(Effect.catchAll(() => Effect.succeed(undefined)));
  return {
    path: filePath,
    relativePath: path.relative(process.cwd(), filePath),
    mediaType: "image/png",
    base64: data.toString("base64"),
    frontmost,
    previousFrontmost,
    target: options.target ?? "screen",
    app: options.app,
    display: options.display,
  };
});

const captureSeries = (options: { seconds?: number; intervalMs?: number; app?: string; display?: number }) => Effect.gen(function* () {
  const seconds = Math.max(1, Math.min(30, options.seconds ?? 5));
  const intervalMs = Math.max(250, Math.min(5000, options.intervalMs ?? 1000));
  const count = Math.max(1, Math.floor((seconds * 1000) / intervalMs));
  const captures: Array<{ path: string; relativePath: string }> = [];
  for (let i = 0; i < count; i++) {
    const shot = yield* captureScreenshot({ app: options.app, display: options.display, name: `series-${Date.now()}-${i}` });
    captures.push({ path: shot.path, relativePath: shot.relativePath });
    if (i + 1 < count) yield* Effect.sleep(`${intervalMs} millis` as any);
  }
  return { count, seconds, intervalMs, captures, latest: captures.at(-1) };
});

const listApps = () => Effect.gen(function* () {
  yield* platformCheck();
  const script = 'tell application "System Events" to get name of every application process whose background only is false';
  const { stdout } = yield* execFileEffect("osascript", ["-e", script]);
  return stdout.split(", ").map((s) => s.trim()).filter(Boolean).sort();
});

function assertFiniteCoordinate(name: string, value: number) {
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
}

const mouseEvent = (source: string) => Effect.gen(function* () {
  yield* platformCheck();
  yield* execFileEffect("swift", ["-e", source]);
});

const moveMouse = (x: number, y: number, app?: string) => Effect.gen(function* () {
  assertFiniteCoordinate("x", x);
  assertFiniteCoordinate("y", y);
  if (app) yield* focusApplication(app);
  yield* mouseEvent(`import CoreGraphics\nlet p = CGPoint(x: ${x}, y: ${y})\nCGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)\n`);
  return { x, y, app };
});

const clickMouse = (x: number, y: number, button: "left" | "right" = "left", count = 1, app?: string) => Effect.gen(function* () {
  assertFiniteCoordinate("x", x);
  assertFiniteCoordinate("y", y);
  const clicks = Math.max(1, Math.min(5, Math.floor(count)));
  if (app) yield* focusApplication(app);
  const down = button === "right" ? ".rightMouseDown" : ".leftMouseDown";
  const up = button === "right" ? ".rightMouseUp" : ".leftMouseUp";
  const btn = button === "right" ? ".right" : ".left";
  yield* mouseEvent(`import CoreGraphics\nimport Foundation\nlet p = CGPoint(x: ${x}, y: ${y})\nCGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: ${btn})?.post(tap: .cghidEventTap)\nfor _ in 0..<${clicks} {\n  CGEvent(mouseEventSource: nil, mouseType: ${down}, mouseCursorPosition: p, mouseButton: ${btn})?.post(tap: .cghidEventTap)\n  usleep(45_000)\n  CGEvent(mouseEventSource: nil, mouseType: ${up}, mouseCursorPosition: p, mouseButton: ${btn})?.post(tap: .cghidEventTap)\n  usleep(80_000)\n}\n`);
  return { x, y, button, count: clicks, app };
});

const dragMouse = (fromX: number, fromY: number, toX: number, toY: number, durationMs = 500, app?: string) => Effect.gen(function* () {
  for (const [name, value] of Object.entries({ fromX, fromY, toX, toY })) assertFiniteCoordinate(name, value);
  const duration = Math.max(50, Math.min(5000, Math.floor(durationMs)));
  if (app) yield* focusApplication(app);
  yield* mouseEvent(`import CoreGraphics\nimport Foundation\nlet start = CGPoint(x: ${fromX}, y: ${fromY})\nlet end = CGPoint(x: ${toX}, y: ${toY})\nlet steps = 24\nCGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: start, mouseButton: .left)?.post(tap: .cghidEventTap)\nusleep(30_000)\nCGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left)?.post(tap: .cghidEventTap)\nfor i in 1...steps {\n  let t = Double(i) / Double(steps)\n  let p = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)\n  CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)\n  usleep(useconds_t(${duration} * 1000 / steps))\n}\nCGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left)?.post(tap: .cghidEventTap)\n`);
  return { fromX, fromY, toX, toY, durationMs: duration, app };
});

function appleScriptString(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

const typeText = (text: string, app?: string) => Effect.gen(function* () {
  yield* platformCheck();
  if (app) yield* focusApplication(app);
  yield* execFileEffect("osascript", ["-e", `tell application "System Events" to keystroke ${appleScriptString(text)}`]);
  return { text, app };
});

const pressKey = (key: string, app?: string) => Effect.gen(function* () {
  yield* platformCheck();
  if (app) yield* focusApplication(app);
  const keyCodes: Record<string, number> = { Enter: 36, Return: 36, Escape: 53, Esc: 53, Tab: 48, Space: 49, Backspace: 51, Delete: 51, Up: 126, ArrowUp: 126, Down: 125, ArrowDown: 125, Left: 123, ArrowLeft: 123, Right: 124, ArrowRight: 124 };
  if (keyCodes[key] !== undefined) yield* execFileEffect("osascript", ["-e", `tell application "System Events" to key code ${keyCodes[key]}`]);
  else if ([...key].length === 1) yield* execFileEffect("osascript", ["-e", `tell application "System Events" to keystroke ${appleScriptString(key)}`]);
  else return yield* Effect.fail(new Error(`unknown key mapping: ${key}`));
  return { key, app };
});

function imageResult(shot: Awaited<ReturnType<typeof run<any>>>) {
  return {
    content: [
      { type: "text", text: `Captured ${shot.relativePath}${shot.frontmost ? ` (frontmost: ${shot.frontmost})` : ""}` },
      { type: "image", data: shot.base64, mimeType: shot.mediaType },
    ],
    details: { path: shot.path, relativePath: shot.relativePath, frontmost: shot.frontmost, previousFrontmost: shot.previousFrontmost, target: shot.target, app: shot.app, display: shot.display },
  };
}

export default function(pi: ExtensionAPI) {
  void fs.mkdir(OUT_DIR, { recursive: true });

  pi.registerCommand("gui-screenshot", {
    description: "Capture the screen or an app. Usage: /gui-screenshot [App Name]",
    handler: async (args, ctx) => {
      try {
        const app = (args || "").trim() || undefined;
        const shot = await run(captureScreenshot({ app, target: app ? "foreground_app" : "screen" }));
        ctx.ui.notify(`Captured ${shot.relativePath}`, "info");
      } catch (error) {
        ctx.ui.notify(`GUI screenshot failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("gui-apps", {
    description: "List visible GUI applications.",
    handler: async (_args, ctx) => {
      try { ctx.ui.notify((await run(listApps())).join(", ") || "No apps found", "info"); }
      catch (error) { ctx.ui.notify(`GUI app list failed: ${error instanceof Error ? error.message : String(error)}`, "error"); }
    },
  });

  pi.registerCommand("gui-click", {
    description: "Click a screen coordinate. Usage: /gui-click <x> <y>",
    handler: async (args, ctx) => {
      try {
        const [x, y] = (args || "").trim().split(/\s+/).map(Number);
        const result = await run(clickMouse(x, y));
        ctx.ui.notify(`Clicked ${result.x},${result.y}`, "info");
      } catch (error) {
        ctx.ui.notify(`GUI click failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerTool({
    name: "gui_screenshot",
    label: "GUI Screenshot",
    description: "Capture the full screen, optionally focusing an application first. macOS may require Screen Recording permission for Terminal/Pi.",
    parameters: Type.Object({
      app: Type.Optional(Type.String({ description: "Optional app name to activate before capturing, e.g. OBS, Safari, Dwarf Fortress" })),
      display: Type.Optional(Type.Number({ description: "macOS display number for screencapture -D" })),
    }),
    async execute(_id, params) {
      const shot = await run(captureScreenshot({ app: params.app, display: params.display, target: params.app ? "foreground_app" : "screen" }));
      return imageResult(shot);
    },
  });

  pi.registerTool({
    name: "gui_foreground_app",
    label: "GUI Foreground App",
    description: "Return the currently focused GUI application name.",
    parameters: Type.Object({}),
    async execute() {
      const app = await run(foregroundAppName());
      return { content: [{ type: "text", text: app }], details: { app } };
    },
  });

  pi.registerTool({
    name: "gui_list_apps",
    label: "GUI List Apps",
    description: "List visible GUI applications.",
    parameters: Type.Object({}),
    async execute() {
      const apps = await run(listApps());
      return { content: [{ type: "text", text: apps.join("\n") }], details: { apps } };
    },
  });

  pi.registerTool({
    name: "gui_move_mouse",
    label: "GUI Move Mouse",
    description: "Move the mouse cursor to absolute screen coordinates. macOS requires Accessibility permission for Terminal/Pi.",
    parameters: Type.Object({
      x: Type.Number(),
      y: Type.Number(),
      app: Type.Optional(Type.String({ description: "Optional app name to focus before moving" })),
    }),
    async execute(_id, params) {
      const result = await run(moveMouse(params.x, params.y, params.app));
      return { content: [{ type: "text", text: `Moved mouse to ${result.x},${result.y}` }], details: result };
    },
  });

  pi.registerTool({
    name: "gui_click",
    label: "GUI Click",
    description: "Click absolute screen coordinates. Use gui_screenshot first to inspect the screen. macOS requires Accessibility permission for Terminal/Pi.",
    parameters: Type.Object({
      x: Type.Number(),
      y: Type.Number(),
      button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right")])),
      count: Type.Optional(Type.Number({ minimum: 1, maximum: 5 })),
      app: Type.Optional(Type.String({ description: "Optional app name to focus before clicking" })),
    }),
    async execute(_id, params) {
      const result = await run(clickMouse(params.x, params.y, params.button ?? "left", params.count ?? 1, params.app));
      return { content: [{ type: "text", text: `Clicked ${result.button} at ${result.x},${result.y}` }], details: result };
    },
  });

  pi.registerTool({
    name: "gui_drag",
    label: "GUI Drag",
    description: "Drag from one absolute screen coordinate to another. macOS requires Accessibility permission for Terminal/Pi.",
    parameters: Type.Object({
      fromX: Type.Number(),
      fromY: Type.Number(),
      toX: Type.Number(),
      toY: Type.Number(),
      durationMs: Type.Optional(Type.Number({ minimum: 50, maximum: 5000 })),
      app: Type.Optional(Type.String({ description: "Optional app name to focus before dragging" })),
    }),
    async execute(_id, params) {
      const result = await run(dragMouse(params.fromX, params.fromY, params.toX, params.toY, params.durationMs ?? 500, params.app));
      return { content: [{ type: "text", text: `Dragged ${result.fromX},${result.fromY} → ${result.toX},${result.toY}` }], details: result };
    },
  });

  pi.registerTool({
    name: "gui_type_text",
    label: "GUI Type Text",
    description: "Type text into the focused GUI application, optionally focusing an app first. macOS requires Accessibility permission for Terminal/Pi.",
    parameters: Type.Object({
      text: Type.String(),
      app: Type.Optional(Type.String({ description: "Optional app name to focus before typing" })),
    }),
    async execute(_id, params) {
      const result = await run(typeText(params.text, params.app));
      return { content: [{ type: "text", text: `Typed ${result.text.length} characters` }], details: { app: result.app, length: result.text.length } };
    },
  });

  pi.registerTool({
    name: "gui_press_key",
    label: "GUI Press Key",
    description: "Press a key in the focused GUI application. Supports Enter, Escape, Tab, arrows, Space, Backspace, or a single literal character.",
    parameters: Type.Object({
      key: Type.String(),
      app: Type.Optional(Type.String({ description: "Optional app name to focus before pressing" })),
    }),
    async execute(_id, params) {
      const result = await run(pressKey(params.key, params.app));
      return { content: [{ type: "text", text: `Pressed ${result.key}` }], details: result };
    },
  });

  pi.registerTool({
    name: "gui_capture_series",
    label: "GUI Capture Series",
    description: "Capture a short screenshot series to disk and return the file list. Useful as lightweight screen-recording/sampling.",
    parameters: Type.Object({
      seconds: Type.Optional(Type.Number({ minimum: 1, maximum: 30 })),
      intervalMs: Type.Optional(Type.Number({ minimum: 250, maximum: 5000 })),
      app: Type.Optional(Type.String()),
      display: Type.Optional(Type.Number()),
    }),
    async execute(_id, params) {
      const result = await run(captureSeries(params));
      return {
        content: [{ type: "text", text: `Captured ${result.count} frames:\n${result.captures.map((c) => c.relativePath).join("\n")}` }],
        details: result,
      };
    },
  });
}
