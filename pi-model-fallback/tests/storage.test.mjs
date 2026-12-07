import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { modelFallbackPaths, readConfig, writeConfig } = await import("../lib/storage.ts");
const { defaultConfig, validateConfigShape } = await import("../lib/config.ts");

const fallback = { provider: "deepseek", model: "deepseek-v4-flash" };

async function sandbox(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

test("modelFallbackPaths nests config.json and state.json under <agentDir>/model-fallback", async (t) => {
  const agentDir = await sandbox(t, "pi-fallback-storage-paths-");
  const paths = modelFallbackPaths(agentDir);

  assert.equal(paths.dir, join(agentDir, "model-fallback"));
  assert.equal(paths.config, join(agentDir, "model-fallback", "config.json"));
  assert.equal(paths.state, join(agentDir, "model-fallback", "state.json"));
  assert.equal(paths.config, join(paths.dir, "config.json"));
  assert.equal(paths.state, join(paths.dir, "state.json"));
  assert.notEqual(paths.config, paths.state);

  // Purely a path contract: nothing is created on disk by resolving the paths.
  assert.equal(await exists(paths.dir), false);
});

test("readConfig returns defaultConfig when the config file is missing", async (t) => {
  const dir = await sandbox(t, "pi-fallback-storage-default-");
  const paths = modelFallbackPaths(join(dir, "agent"));

  const config = await readConfig(paths.config);

  assert.deepEqual(config, defaultConfig());
  assert.equal(config.enabled, true);
  assert.equal(config.autoRetry, true);
  assert.equal(config.rules.length, 1);
  assert.deepEqual(config.rules[0].matchProviders, ["zai"]);
  assert.deepEqual(config.rules[0].fallback, fallback);
  assert.equal(await exists(paths.config), false);
});

test("writeConfig then readConfig round-trips every rule field", async (t) => {
  const dir = await sandbox(t, "pi-fallback-storage-roundtrip-");
  const paths = modelFallbackPaths(join(dir, "agent"));

  const input = {
    version: 1,
    enabled: true,
    autoRetry: false,
    transientCooldownMs: 120_000,
    recoveryProbeMs: 2_500,
    rules: [
      {
        name: "glm-to-deepseek",
        matchModels: [{ provider: "zai", model: "glm-4.7" }],
        statuses: [429, 503],
        reasons: ["context_length_exceeded", "rate_limit"],
        cooldownMs: 600_000,
        fallback,
      },
      { matchProviders: ["caret"], fallback: { provider: "anthropic", model: "sonnet-4.5" } },
    ],
  };

  await writeConfig(paths.config, input);
  const read = await readConfig(paths.config);

  assert.deepEqual(read, validateConfigShape(input));
  assert.equal(read.transientCooldownMs, 120_000);
  assert.equal(read.recoveryProbeMs, 2_500);
  assert.deepEqual(read.rules[0].reasons, ["context_length_exceeded", "rate_limit"]);
  assert.deepEqual(read.rules[0].matchModels, [{ provider: "zai", model: "glm-4.7" }]);
  assert.deepEqual(read.rules[1].matchProviders, ["caret"]);
});

test("writeConfig creates the intermediate directory and writes 2-space JSON with one trailing newline", async (t) => {
  const dir = await sandbox(t, "pi-fallback-storage-mkdir-");
  // Nested path whose parents do not exist yet.
  const configPath = join(dir, "agent", "model-fallback", "config.json");
  const config = { version: 1, enabled: true, rules: [{ matchProviders: ["zai"], statuses: [429], fallback }] };

  await writeConfig(configPath, config);

  assert.equal(await exists(configPath), true);
  const text = await readFile(configPath, "utf8");
  assert.equal(text, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
  assert.ok(text.includes('\n  "version": 1'));
  assert.equal(text.endsWith("\n"), true);
  assert.equal(text.endsWith("\n\n"), false);
  assert.equal(text.split("\n").filter((line) => line.startsWith("  \"")).length > 0, true);
  assert.deepEqual(JSON.parse(text), validateConfigShape(config));
});

test("writeConfig rejects an invalid config and leaves no config file behind", async (t) => {
  const dir = await sandbox(t, "pi-fallback-storage-invalid-");
  const configPath = join(dir, "agent", "model-fallback", "config.json");

  await assert.rejects(
    () => writeConfig(configPath, { version: 2, enabled: true, rules: [{ matchProviders: ["zai"], fallback }] }),
    /Unsupported config version: 2/,
  );
  assert.equal(await exists(configPath), false);

  await assert.rejects(
    () => writeConfig(configPath, { version: 1, enabled: true, rules: [] }),
    /at least one fallback rule/,
  );
  assert.equal(await exists(configPath), false);
});

test("readConfig validates the shape of a hand-written config file", async (t) => {
  const dir = await sandbox(t, "pi-fallback-storage-shape-");
  const paths = modelFallbackPaths(join(dir, "agent"));
  await mkdir(paths.dir, { recursive: true });
  await writeFile(paths.config, JSON.stringify({ version: 2, enabled: true, rules: [{ matchProviders: ["zai"], fallback }] }), "utf8");

  await assert.rejects(() => readConfig(paths.config), /Unsupported config version: 2/);
});

test("readConfig throws on invalid JSON instead of falling back to defaults", async (t) => {
  const dir = await sandbox(t, "pi-fallback-storage-invalid-json-");
  const paths = modelFallbackPaths(join(dir, "agent"));
  await mkdir(paths.dir, { recursive: true });
  await writeFile(paths.config, "not json at all", "utf8");

  await assert.rejects(() => readConfig(paths.config), (error) => {
    // A parse failure must surface, not be swallowed into defaultConfig().
    assert.equal(error instanceof SyntaxError, true);
    assert.equal(error.message.trim().length > 0, true);
    return true;
  });
});
