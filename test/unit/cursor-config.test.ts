import assert from "node:assert/strict";
import { it } from "node:test";
import { loadConfig, providerConfigFor } from "../../src/config.js";
import { formatProviderBanner } from "../../src/cli-report.js";
import { PROVIDER_IDS } from "../../src/models.js";

const configText = (cursor: unknown): string => JSON.stringify({ providers: { cursor } });
const loadSelected = (cursor: unknown) => loadConfig({
  env: { SUBSWITCH_CONFIG: "/fixture/selected.json" },
  readFile: (path) => {
    assert.equal(path, "/fixture/selected.json");
    return configText(cursor);
  },
});

const binaryPath = "/fixture/bin/agent";
const defaults = {
  allowPaidModels: false,
  requestTimeoutMs: 600_000,
  streamIdleTimeoutMs: 300_000,
  maxRunOutputTokens: 32_000,
  maxConversationTokens: 2_000_000,
  toolCallWindowMs: 150,
  maxConversations: 32,
  conversationIdleMs: 14_400_000,
  maxConcurrentRuns: 4,
};

it("appends Z.ai, agy and Ollama after the existing provider order", () => {
  assert.deepEqual(PROVIDER_IDS, ["codex", "together", "kimi", "gemini", "cursor", "zai", "agy", "ollama"]);
});

it("uses the Cursor defaults and opts in with an empty SUBSWITCH_CONFIG block", () => {
  const loaded = loadSelected({});
  assert.ok(loaded.ok);
  assert.deepEqual(loaded.value.config.providers.cursor, { ...defaults, aliases: {}, optedIn: true });
  assert.equal(loaded.value.configuredProviders.has("cursor"), true);
});

it("opts in from the user config and exposes a CLI sign-in credential with no URL", () => {
  const loaded = loadConfig({
    cwd: "/fixture/project", globalConfigPath: "/fixture/user.json", env: {},
    readFile: (path) => path === "/fixture/user.json" ? configText({ binaryPath }) : "{}",
  });
  assert.ok(loaded.ok);
  assert.equal(loaded.value.configuredProviders.has("cursor"), true);
  const credential = providerConfigFor(loaded.value.config, "cursor");
  assert.deepEqual(credential, {
    kind: "cli-signin", displayName: "Cursor CLI", active: true, loginCommand: "agent login", binaryPath,
  });
  assert.match(formatProviderBanner("cursor", 0, credential), /→ Cursor CLI$/);
});

it("loads Cursor aliases for a family, version and CLI ID (TP-46)", () => {
  const aliases = { quick: "grok", pinned: "grok-4.6", exact: "grok-4.7-medium" };
  const loaded = loadSelected({ aliases });
  assert.ok(loaded.ok, !loaded.ok ? loaded.error.message : undefined);
  assert.deepEqual(loaded.value.config.providers.cursor.aliases, aliases);
});

for (const [label, aliases, message] of [
  ["a reserved key", { opus: "composer" }, /alias keys matching/],
  ["a reserved target", { quick: "claude-opus-5-5" }, /alias targets matching/],
  ["a malformed key", { "cursor:quick": "composer" }, /use valid Cursor model IDs/],
  ["the second qualifier in a key", { "grok-build:quick": "composer" }, /use valid Cursor model IDs/],
  ["the second qualifier in a target", { quick: "grok-build:composer" }, /use valid Cursor model IDs/],
  ["a malformed target", { quick: "composer/2.5" }, /use valid Cursor model IDs/],
] as const) {
  it(`refuses Cursor aliases with ${label} (TP-46)`, () => {
    const loaded = loadSelected({ aliases });
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, /^invalid config: providers\.cursor\.aliases:/);
    assert.match(loaded.error.message, message);
  });
}

it("leaves Cursor inactive when the config does not include its block", () => {
  const loaded = loadConfig({ configPath: "/fixture/selected.json", env: {}, readFile: () => "{}" });
  assert.ok(loaded.ok);
  assert.deepEqual(providerConfigFor(loaded.value.config, "cursor"), {
    kind: "cli-signin", displayName: "Cursor CLI", active: false, loginCommand: "agent login",
  });
  assert.equal(loaded.value.configuredProviders.has("cursor"), false);
});

for (const [label, cursor] of [
  ["an empty object", {}],
  ["null", null],
  ["aliases", { aliases: { quick: "grok" } }],
  ...Object.entries({ ...defaults, binaryPath, allowPaidModels: true }).map(([key, value]) => [key, { [key]: value }] as const),
] as const) {
  it(`refuses a project Cursor block with ${label}`, () => {
    const loaded = loadConfig({
      cwd: "/fixture/project", globalConfigPath: false, env: {}, readFile: () => configText(cursor),
    });
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, /^providers\.cursor not allowed in project configuration /);
  });
}

for (const key of ["unknown", "optedIn", "modelListTtlMs", "maxStdoutLineBytes", "configDir", "cwd"]) {
  it(`refuses the ${key} key in a Cursor block`, () => {
    const loaded = loadSelected({ [key]: true });
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, /^invalid config: providers\.cursor:/);
    assert.ok(loaded.error.message.includes(`"${key}"`));
  });
}

for (const [key, value] of [
  ["binaryPath", "bin/agent"],
  ["binaryPath", "/fixture/bin/agent\0"],
  ["toolCallWindowMs", 2001],
  ["requestTimeoutMs", 2_147_483_648],
  ["streamIdleTimeoutMs", 2_147_483_648],
  ["conversationIdleMs", 2_147_483_648],
  ...Object.keys(defaults).filter((key) => key !== "allowPaidModels").map((key) => [key, 0] as const),
] as const) {
  it(`refuses ${key} when its value is ${JSON.stringify(value)}`, () => {
    const loaded = loadSelected({ [key]: value });
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, new RegExp(`^invalid config: providers\\.cursor\\.${key}:`));
  });
}
