import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { runDoctor } from "../../src/doctor.js";
import { createProxyServer, vetConfig } from "../../src/server.js";
import { GEMINI_ROUTE_REMOVED_TEXT } from "../../src/provider-opt-in.js";
import { buildTestDeps, refusingProviderDeps } from "../helpers/server-deps.js";
import {
  loadConfig,
  loadConfigCandidate,
  detectLegacyConfigKeys,
  renderLegacyKeyEntry,
  detectUnknownProviderKeys,
  aliasesByProvider,
  directRequestable,
  enumerateDestinations,
  PROVIDER_ADMISSION,
  isLoopbackHost,
  providerConfigFor,
  providerState,
  userConfigPath,
  withCredential,
  type LoadConfigOptions,
  type RoutingDestination,
} from "../../src/config.js";
import { buildRoutingTable, MODEL_REGISTRY, PROVIDER_IDS, resolveModel } from "../../src/models.js";
import { PROVIDER_KEY_SPECS } from "../../src/api-key-specs.js";

const inlineConfig = (input: unknown) => loadConfig({
  configPath: "fixture", env: {}, readFile: () => JSON.stringify(input),
});

describe("retired Codex client configuration", () => {
  it("loads malformed user and explicit blocks without applying their dead values", () => {
    const file = "/fixture/config.json";
    for (const codexIngress of [null, 42, "retired", [], {
      enabled: "ignored", apiBaseUrl: { invalid: true }, unknown: true, claude: { authFile: [], extra: {} },
    }]) {
      for (const options of [{ globalConfigPath: file, userOnly: true }, { env: { SUBSWITCH_CONFIG: file } }]) {
        const result = loadConfig({ cwd: "/fixture", env: {}, ...options, readFile: () => JSON.stringify({ codexIngress }) });
        assert.ok(result.ok, result.ok ? undefined : result.error.message);
        assert.equal(Object.hasOwn(result.value.config, "codexIngress"), false);
      }
    }
  });

  it("rejects a malformed alias map even when other legacy keys are ignored", () => {
    for (const aliases of [null, 42, [], { worker: false }]) {
      const result = inlineConfig({ codexIngress: { ignored: true, claude: { aliases } } });
      assert.ok(!result.ok);
      assert.match(result.error.message, /codexIngress\.claude\.aliases/);
    }
  });

  const legacy = { claude: { aliases: { worker: "claude-sonnet-5" } } };
  const route = { clients: ["claude-code"], primary: { profile: "team", model: "worker", effort: "high" } };
  const profile = { provider: "claude", product: "claude-code", billing: "subscription", account: "fixture",
    credential: { kind: "native-oauth", authFile: "/fixture/absent.json" } };
  const config = { configVersion: 2, accessProfiles: { team: profile }, codexIngress: legacy };

  it("uses the canonical model ID for a Claude target alias", () => {
    const result = inlineConfig({ ...config, routes: { work: route } });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    assert.equal(result.value.config.routes?.work?.primary.model, "claude-sonnet-5");
  });

  it("uses and reports a Claude alias when only the fallback names it", () => {
    const result = inlineConfig({ ...config, accessProfiles: { team: profile, second: { ...profile, account: "second" } },
      routes: { work: { ...route, primary: { ...route.primary, model: "claude-opus-5" },
        fallbacks: [{ ...route.primary, profile: "second" }] } },
    });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    assert.equal(result.value.config.routes?.work?.fallbacks[0]?.model, "claude-sonnet-5");
    assert.equal(result.value.ignoredCodexIngress?.[0]?.usesClaudeAlias, true);
  });

  it("refuses a legacy alias that matches a Codex-only route name", () => {
    const result = inlineConfig({ ...config, routes: { worker: { ...route, clients: ["codex"] } } });
    assert.ok(!result.ok);
    assert.match(result.error.message, /worker: conflicting legacy\/explicit declaration/);
  });

  it("refuses a legacy alias that matches a redirect source", () => {
    const result = inlineConfig({ codexIngress: legacy, modelRedirects: {
      worker: { primary: "anthropic", claudeModel: "claude-sonnet-5", fallbacks: [{ target: "codex:sol" }] },
    } });
    assert.ok(!result.ok);
    assert.match(result.error.message, /modelRedirects\.worker: source is also a Claude ingress alias/);
  });
});

for (const provider of ["codex", "together", "kimi", "gemini", "cursor", "zai"] as const) {
  it(`refuses an Ollama target in a ${provider} alias`, () => {
    const loaded = inlineConfig({ providers: { [provider]: { aliases: { worker: "ollama:fixture" } } } });
    assert.equal(loaded.ok, false);
    if (!loaded.ok) assert.match(loaded.error.message, /worker.*Use a modelRedirects rule or put the ollama: name on the model: line\./);
  });
}

it("rejects a user alias to Ollama even if the project replaces it", () => {
  const result = loadConfig({ cwd: "/fixture", env: {}, globalConfigPath: "/fixture/user.json",
    readFile: path => JSON.stringify({ providers: { codex: { aliases: {
      worker: path === "/fixture/user.json" ? "ollama:fixture" : "gpt-5.6-sol",
    } } } }) });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.reason, "ollama_alias");
});

it("refuses an Ollama target in a Claude alias", () => {
  const loaded = inlineConfig({ codexIngress: { claude: { aliases: { worker: "ollama:fixture" } } } });
  assert.equal(loaded.ok, false);
  if (!loaded.ok) assert.match(loaded.error.message, /worker.*Use a modelRedirects rule or put the ollama: name on the model: line\./);
});

for (const name of ["OlLaMa:fixture", " ollama:fixture"]) {
  it(`gives the correct form for ${JSON.stringify(name)} in config`, () => {
    for (const input of [
      { modelRedirects: { sonnet: { target: name } } },
      { modelRedirects: { sonnet: { primary: "anthropic", fallbacks: [{ target: name }] } } },
      { providers: { codex: { aliases: { [name]: "gpt-5.6-sol" } } } },
      { providers: { codex: { aliases: { worker: name } } } },
    ]) {
      const loaded = inlineConfig(input);
      assert.equal(loaded.ok, false, JSON.stringify(input));
      if (!loaded.ok) assert.match(loaded.error.message, /Use ollama:<name> with a lower-case prefix and no leading space\./);
    }
  });
}

const loadZai = (zai: Record<string, unknown>) => loadConfig({
  configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { zai } }),
});

it("requires an explicit block for Together, Z.ai and Ollama", () => {
  assert.deepEqual(PROVIDER_ADMISSION, { codex: "auto", together: "opt-in", kimi: "auto", gemini: "removed", cursor: "removed", zai: "opt-in", agy: "auto", ollama: "opt-in", devin: "auto", grok: "auto" });
  const loaded = loadZai({});
  assert.ok(loaded.ok);
  const { config } = loaded.value;
  assert.equal(directRequestable(config, "zai"), true);
  assert.deepEqual(providerConfigFor(config, "zai"), {
    kind: "plan-key", active: true, displayName: "Z.ai", baseUrl: "https://api.z.ai/api/anthropic",
    defaultHost: "api.z.ai", keySpec: PROVIDER_KEY_SPECS.zai,
  });
  assert.deepEqual(aliasesByProvider(config).zai, {});
  const disabled = loadZai({ enabled: false });
  assert.ok(disabled.ok);
  assert.equal(directRequestable(disabled.value.config, "zai"), false);
  assert.equal(providerConfigFor(disabled.value.config, "zai").active, false);
});

it("accepts only the region host over HTTPS on the default port or a fake loopback candidate", () => {
  for (const baseUrl of ["https://api.z.ai:443/custom", "http://127.0.0.1:9999/api/anthropic"]) {
    assert.equal(loadZai({ region: "international", baseUrl }).ok, true);
  }
  for (const baseUrl of ["https://api.z.ai.evil.test", "http://127.0.0.1.evil.test", "http://api.z.ai",
    "https://api.z.ai:8443", "https://user@api.z.ai", "http://127.1"]) {
    const loaded = loadZai({ baseUrl });
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, /providers.zai.baseUrl/);
  }
});

it("refuses unsupported Z.ai region and settings", () => {
  for (const zai of [{ region: "mainland-cn" }, { allowInsecureBaseUrl: false }, { aliases: {} }, { other: true }]) {
    const loaded = loadZai(zai);
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, /providers.zai/);
  }
});

it("separates direct request eligibility from the configured auth state", () => {
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => '{"providers":{"kimi":{"enabled":false}}}' });
  assert.ok(loaded.ok);
  const { config } = loaded.value;

  assert.deepEqual(PROVIDER_IDS.map(id => directRequestable(config, id)), [true, false, false, false, false, false, true, false, true, true]);
  const together = providerConfigFor(config, "together");
  assert.ok(together.kind === "api-key" && together.active);
  assert.equal(together.keySpec, PROVIDER_KEY_SPECS.together);
});

it("dispatches a removed credential to its own arm", () => {
  const result = withCredential({ kind: "removed" }, {
    "oauth-file": () => "file",
    "api-key": () => "key",
    "plan-key": () => "plan",
    "acp-cli": () => "acp",
    removed: () => "removed",
    local: () => "local",
  });
  assert.equal(result, "removed");
});

const missingFile = (): never => {
  const error = new Error("ENOENT") as Error & { code: string };
  error.code = "ENOENT";
  throw error;
};

it("TP-126: kimi uses an explicit off key, an empty block is on, and no block is auto", () => {
  for (const [block, state] of [[{ enabled: false }, "off"], [{}, "configured"], [undefined, "auto"]] as const) {
    const loaded = loadConfig({ env: { SUBSWITCH_CONFIG: "/fixture/config.json" },
      readFile: () => JSON.stringify({ providers: { kimi: block } }) });
    assert.ok(loaded.ok, loaded.ok ? "" : loaded.error.message);
    assert.deepEqual(providerState("kimi", loaded.value.config.providers.kimi), { kind: state, requestable: state !== "off" });
    assert.equal(providerConfigFor(loaded.value.config, "kimi").active, state === "configured");
  }
});

it("an old block of the removed provider gives the removed state in each form", () => {
  for (const block of [{ enabled: false }, { enabled: true }, {}, undefined]) {
    const loaded = loadConfig({ env: { SUBSWITCH_CONFIG: "/fixture/config.json" },
      readFile: () => JSON.stringify({ providers: { cursor: block } }) });
    assert.ok(loaded.ok, loaded.ok ? "" : loaded.error.message);
    const { config } = loaded.value;
    assert.deepEqual(providerState("cursor", config.providers.cursor), { kind: "removed", requestable: false });
    assert.equal(providerConfigFor(config, "cursor").active, false);
    assert.equal(config.removedBlocks?.includes("cursor") ?? false, block !== undefined);
  }
});

for (const id of ["kimi", "cursor"] as const) {
  it(`TP-127: refuses the ${id} off key from a project file`, () => {
    const loaded = loadConfig({ cwd: "/project", globalConfigPath: "/user/config.json", env: {},
      readFile: path => path === "/user/config.json" ? "{}" : JSON.stringify({ providers: { [id]: { enabled: false } } }) });
    assert.ok(!loaded.ok);
    assert.ok(loaded.error.message.includes(`providers.${id} not allowed in project configuration`));
  });
}

describe("agy config", () => {
  const loadAgy = (agy: unknown) => loadConfig({ configPath: "/fixture/config.json", env: {},
    readFile: () => JSON.stringify({ providers: { agy } }) });
  const limits = [
    ["startTimeoutMs", 30_000, 120_000],
    ["requestTimeoutMs", 600_000, 3_600_000],
    ["streamIdleTimeoutMs", 300_000, 900_000],
    ["holdTimeoutMs", 150_000, 170_000],
    ["conversationIdleMs", 900_000, 3_600_000],
    ["maxLiveProcesses", 4, 16],
    ["maxActivePrompts", 4, 16],
    ["maxConversations", 32, 256],
    ["maxHeldCalls", 16, 64],
    ["toolCallWindowMs", 150, 2_000],
    ["maxPromptBytes", 4_194_304, 16_777_216],
    ["maxRunOutputTokens", 32_000, 128_000],
  ] as const;

  for (const [key, fallback, max] of limits) {
    it(`defaults ${key} to ${fallback} and accepts at most ${max}`, () => {
      const defaults = loadAgy({});
      assert.ok(defaults.ok);
      assert.equal(Reflect.get(defaults.value.config.providers.agy, key), fallback);
      const upper = loadAgy({ [key]: max });
      assert.ok(upper.ok);
      assert.equal(Reflect.get(upper.value.config.providers.agy, key), max);
      for (const value of [max + 1, 0, -1, 1.5, "1"]) {
        const invalid = loadAgy({ [key]: value });
        assert.ok(!invalid.ok, `${key} must refuse ${value}`);
        assert.match(invalid.error.message, new RegExp(`providers\\.agy\\.${key}:`));
      }
    });
  }

  it("passes only an absolute binary path without NUL to the ACP runtime config", () => {
    const binaryPath = "/fixture/agy";
    const loaded = loadAgy({ binaryPath });
    assert.ok(loaded.ok);
    assert.deepEqual(providerConfigFor(loaded.value.config, "agy"), {
      kind: "acp-cli", active: true, displayName: "agy", binaryPath,
    });
    for (const path of ["agy", "~/agy", "/fixture/agy\0", ""]) {
      const invalid = loadAgy({ binaryPath: path });
      assert.ok(!invalid.ok);
      assert.match(invalid.error.message, /providers\.agy\.binaryPath:.*absolute binary path without a null byte/);
    }
  });

  const redirect = { target: "agy:neon" };
  const fallback = { primary: "anthropic", fallbacks: [{ target: "agy:neon" }] };
  for (const [state, providers, rule, message] of [
    ["auto", {}, redirect, "target provider is inactive"],
    ["auto", {}, fallback, "target provider is inactive"],
    ["configured", { agy: {} }, redirect, "target provider does not accept redirects"],
    ["configured", { agy: {} }, fallback, "target does not support fallback"],
  ] as const) {
    it(`refuses an agy ${"target" in rule ? "redirect" : "fallback"} target in the ${state} state`, () => {
      const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => JSON.stringify({
        providers, modelRedirects: { "claude-opus-5-5": rule },
      }) });
      assert.ok(loaded.ok);
      const vetted = vetConfig(loaded.value.config, { log: () => {} });
      assert.ok(!vetted.ok);
      assert.ok(vetted.error.includes(message), vetted.error);
    });
  }
  for (const [label, agy, state] of [
    ["absent", undefined, "auto"], ["empty", {}, "configured"],
    ["enabled", { enabled: true }, "configured"], ["disabled", { enabled: false }, "off"],
  ] as const) {
    it(`sets admission to ${state} for an ${label} block`, () => {
      const loaded = loadConfig({ configPath: "/fixture/config.json", env: {},
        readFile: () => JSON.stringify({ providers: { agy } }) });
      assert.ok(loaded.ok);
      const { config } = loaded.value;
      assert.deepEqual(providerState("agy", config.providers.agy), { kind: state, requestable: state !== "off" });
      assert.deepEqual(providerConfigFor(config, "agy"), { kind: "acp-cli", displayName: "agy", active: state === "configured" });
    });
  }

  for (const [label, agy] of [["empty", {}], ["null", null], ["disabled", { enabled: false }]] as const) {
    it(`refuses the ${label} block in a project file`, () => {
      const loaded = loadConfig({ cwd: "/project", globalConfigPath: "/user/config.json", env: {},
        readFile: path => path === "/user/config.json" ? "{}" : JSON.stringify({ providers: { agy } }) });
      assert.ok(!loaded.ok);
      assert.match(loaded.error.message, /^providers\.agy not allowed in project configuration at /);
    });
  }

  it("uses the configured agy hold deadline independently of the turn deadline", () => {
    const loaded = loadAgy({ holdTimeoutMs: 160, requestTimeoutMs: 1200 });
    assert.ok(loaded.ok);
    assert.partialDeepStrictEqual(loaded.value.config.providers.agy, { holdTimeoutMs: 160, requestTimeoutMs: 1200 });
  });

  it("refuses unknown keys in a trusted agy block", () => {
    const loaded = loadConfig({ configPath: "/fixture/config.json", env: {},
      readFile: () => JSON.stringify({ providers: { agy: { extra: true } } }) });
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, /providers\.agy:.*Unrecognized key/);
  });
});

it("TP-130: Together with no block stays off and reads no key on a direct route", async t => {
  const loaded = loadConfig({ globalConfigPath: false, readFile: missingFile, env: {} });
  assert.ok(loaded.ok);
  const reads: string[] = [];
  const result = buildTestDeps(loaded.value.config, { log: () => {} }, { refusedStoreCalls: reads });
  assert.ok(result.ok);
  t.after(result.value.shutdownProviders);
  const req = new IncomingMessage(new Socket());
  t.after(() => req.socket.destroy());
  const res = new ServerResponse(req);
  await result.value.providers.together.handleMessages(req, res, Buffer.alloc(0),
    { model: "together:fixture/model", messages: [{ role: "user", content: "hello" }] }, "fixture/model");
  assert.deepEqual(reads, []);
  assert.equal(res.statusCode, 400);
});

it("refuses both Ollama endpoints when off or without an active runtime", async t => {
  for (const [enabled, status, text] of [
    [true, 503, /^Subswitch could not check who runs the Ollama server\./],
    [false, 400, /^Ollama is not turned on\. Fixture hint for ollama\.$/],
  ] as const) {
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
      hints: { notEnabled: "Fixture hint for {id}." }, providers: { ollama: { enabled } },
    }) });
    assert.ok(loaded.ok);
    const calls: string[] = [];
    const deps = buildTestDeps(loaded.value.config, { log: () => {} }, { refusedStoreCalls: calls });
    assert.ok(deps.ok);
    t.after(deps.value.shutdownProviders);
    const req = new IncomingMessage(new Socket());
    t.after(() => req.destroy());
    const { ollama } = deps.value.providers;
    const request = { model: "ollama:fixture", messages: [{ role: "user", content: "hello" }] };
    const body = Buffer.from(JSON.stringify(request));
    for (const endpoint of ["messages", "count_tokens"]) {
      const res = new ServerResponse(req);
      const end = t.mock.method(res, "end", () => res);
      if (endpoint === "messages") await ollama.handleMessages(req, res, body, request, "fixture:latest");
      else ollama.handleCountTokens(req, res, body);
      assert.equal(res.statusCode, status);
      assert.equal(end.mock.callCount(), 1);
      assert.match(JSON.parse(String(end.mock.calls[0]?.arguments[0])).error.message, text);
    }
    assert.deepEqual(calls, []);
  }
});

describe("the old block of the removed provider", () => {
  const loadOld = (cursor: unknown) => loadConfig({
    configPath: "/fixture/selected/subswitch.json",
    env: {},
    readFile: () => JSON.stringify({ providers: { cursor } }),
  });
  const defaults = {
    allowPaidModels: false, requestTimeoutMs: 600_000, streamIdleTimeoutMs: 300_000, maxRunOutputTokens: 32_000,
    maxConversationTokens: 2_000_000, toolCallWindowMs: 150, maxConversations: 32, conversationIdleMs: 14_400_000,
    maxConcurrentRuns: 4,
  };

  it("keeps the defaults of an empty block, which does not opt in", () => {
    const result = loadOld({});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(result.value.config.providers.cursor, { ...defaults, aliases: {}, optedIn: false });
    assert.equal(result.value.configuredProviders.has("cursor"), false);
  });

  it("loads each key that a released version accepted", () => {
    const block = { ...defaults, allowPaidModels: true, binaryPath: "/fixture/bin/agent",
      aliases: { quick: "grok", pinned: "grok-4.6", exact: "grok-4.7-medium" } };
    const result = loadOld(block);
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    const { optedIn: _optedIn, ...loaded } = result.value.config.providers.cursor;
    assert.deepEqual(loaded, block);
  });

  for (const [label, aliases, message] of [
    ["a reserved key", { opus: "composer" }, /alias keys matching/],
    ["a reserved target", { quick: "claude-opus-5-5" }, /alias targets matching/],
    ["a malformed key", { "cursor:quick": "composer" }, /use valid Cursor model IDs/],
    ["a malformed target", { quick: "composer/2.5" }, /use valid Cursor model IDs/],
  ] as const) {
    it(`refuses aliases with ${label}`, () => {
      const result = loadOld({ aliases });
      assert.ok(!result.ok);
      assert.match(result.error.message, /^invalid config: providers\.cursor\.aliases:/);
      assert.match(result.error.message, message);
    });
  }

  for (const key of ["unknown", "optedIn", "modelListTtlMs", "maxStdoutLineBytes", "configDir", "cwd"]) {
    it(`refuses the ${key} key`, () => {
      const result = loadOld({ [key]: true });
      assert.ok(!result.ok);
      assert.match(result.error.message, /^invalid config: providers\.cursor:/);
      assert.ok(result.error.message.includes(`"${key}"`));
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
      const result = loadOld({ [key]: value });
      assert.ok(!result.ok);
      assert.match(result.error.message, new RegExp(`^invalid config: providers\\.cursor\\.${key}:`));
    });
  }
});

describe("hints schema", () => {
  const loadHints = (hints: unknown) => loadConfig({
    configPath: "/fixture/selected/subswitch.json",
    readFile: () => JSON.stringify({ hints }),
  });

  it("leaves the hint unset when the block is empty", () => {
    const result = loadHints({});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.config.hints?.notEnabled, undefined);
  });

  for (const [name, notEnabled] of [
    ["one character", "é"],
    ["200 Unicode characters", "𐐀".repeat(200)],
    ["{id} placeholders", "Sélectionnez {id} pour activer {id}."],
  ]) {
    it(`preserves a hint with ${name}`, () => {
      const result = loadHints({ notEnabled });
      assert.ok(result.ok, result.ok ? "" : result.error.message);
      assert.equal(result.value.config.hints?.notEnabled, notEnabled);
    });
  }

  const rejectedHints = [
    ["an empty hint", ""],
    ["over 200 characters", "é".repeat(201)],
    ["a Cc character", `fixture hint text${String.fromCodePoint(0x001b)}`],
    ["a Cf character", `fixture hint text${String.fromCodePoint(0x200b)}`],
    ["a Zl character", `fixture hint text${String.fromCodePoint(0x2028)}`],
    ["a Zp character", `fixture hint text${String.fromCodePoint(0x2029)}`],
    ["a Cs character", `fixture hint text${String.fromCodePoint(0xd800)}`],
    ["an unknown placeholder", "fixture hint text {model}"],
    ["nested braces", "{{id}}"],
    ["an unmatched opening brace", "{id"],
    ["an unmatched closing brace", "id}"],
    ["a non-string hint", 123],
  ] as const;
  for (const [name, notEnabled] of rejectedHints) {
    it(`rejects ${name} without echoing hint text`, () => {
      const result = loadHints({ notEnabled });
      assert.ok(!result.ok);
      assert.equal(result.error.reason, "schema");
      assert.match(result.error.message, /^invalid config: hints\.notEnabled:/);
      assert.doesNotMatch(result.error.message, /fixture hint text/);
    });
  }

  it("rejects unknown keys in the hints block without echoing them", () => {
    const result = loadHints({ "fixture hint text": "a value" });
    assert.ok(!result.ok);
    assert.equal(result.error.reason, "schema");
    assert.match(result.error.message, /^invalid config: hints:/);
    assert.doesNotMatch(result.error.message, /fixture hint text/);
  });
});

describe("modelRedirects config sources", () => {
  const projectDir = "/fixture/project";
  const projectPath = `${projectDir}/subswitch.config.json`;
  const userPath = "/fixture/home/.config/subswitch/config.json";
  const selectedPath = "/fixture/selected/config.json";
  const rule = { "claude-opus-5-5": { target: "codex:sol" } };
  const loadFiles = (files: Readonly<Record<string, unknown>>, env: LoadConfigOptions["env"] = {}) =>
    loadConfig({
      env, cwd: projectDir, homeDir: "/fixture/home",
      readFile: path => Object.hasOwn(files, path) ? JSON.stringify(files[path]) : missingFile(),
    });

  const primary = { primary: "anthropic", fallbacks: [{ target: "codex:sol" }] };
  const primaryRule = { "claude-opus-5-5": primary };

  const triggeredRule = { "claude-opus-5-5": { ...primary, triggers: ["limit", "overload"] } };
  for (const [name, modelRedirects] of Object.entries({
    rule, "primary rule": primaryRule, "primary rule with triggers": triggeredRule, "empty object": {}, "empty array": [], null: null,
  })) {
    it(`refuses a project ${name} and names only modelRedirects`, () => {
      const result = loadFiles({ [projectPath]: { modelRedirects } });
      assert.ok(!result.ok && result.error.kind === "translate");
      assert.equal(result.error.reason, "schema");
      assert.match(result.error.message, /^modelRedirects not allowed in project configuration at /);
      assert.doesNotMatch(result.error.message, /claude-opus-5-5|codex:sol/);
    });
  }

  const namedSource = "review-agent";
  const namedRules = (enabled: boolean) => ({
    [namedSource]: { ...primary, claudeModel: "claude-opus-5-5", enabled },
  });

  it("refuses a named source in the project file", () => {
    const result = loadFiles({ [projectPath]: { modelRedirects: namedRules(true) } });
    assert.match(result.ok ? "accepted" : result.error.message, /^modelRedirects not allowed in project configuration at /);
  });

  for (const [name, path] of [["user", userPath], ["project", projectPath]] as const) {
    for (const enabled of [true, false]) {
      it(`refuses a ${name} Codex alias collision with enabled=${enabled}`, () => {
        const aliases = { [namedSource]: "gpt-6.2-sol" };
        const user = { modelRedirects: namedRules(enabled) };
        const result = loadFiles({
          [userPath]: user,
          [path]: { ...(path === userPath ? user : {}), providers: { codex: { aliases } } },
        });
        assert.ok(!result.ok);
        assert.equal(result.error.reason, "schema");
        assert.match(result.error.message, /modelRedirects\.review-agent:.*codex:gpt-6\.2-sol/);
      });
    }
  }

  for (const [source, target] of Object.entries({
    kimi: "kimi:k3.1-pro", "kimi-highspeed": "kimi:k3.1-pro-highspeed",
    hydrogen: "gemini:gemini-4-hydrogen", neon: "gemini:gemini-4-neon", carbon: "gemini:gemini-4-carbon",
    grok: "grok:grok-4.7", composer: "cursor:composer",
  })) {
    it(`refuses a named redirect source that claims the ${source} family`, () => {
      const result = loadFiles({ [userPath]: { modelRedirects: {
        [source]: { ...primary, claudeModel: "claude-opus-5-5" },
      } } });
      assert.ok(!result.ok && result.error.kind === "translate");
      assert.ok(result.error.message.includes(`modelRedirects.${source}: source collides with routing name ${target}`));
    });
  }

  it("loads the same rule from the user and selected config files", () => {
    const user = loadFiles({ [userPath]: { modelRedirects: rule } });
    const selected = loadFiles({ [selectedPath]: { modelRedirects: rule } }, { SUBSWITCH_CONFIG: selectedPath });
    assert.ok(user.ok && selected.ok);
    const expected = { "claude-opus-5-5": { target: "codex:sol", enabled: true } };
    assert.deepEqual(user.value.config.modelRedirects, expected);
    assert.deepEqual(selected.value.config.modelRedirects, expected);
  });

  it("loads the primary rule only from a user or selected file", () => {
    const user = loadFiles({ [userPath]: { modelRedirects: primaryRule } });
    const selected = loadFiles({ [selectedPath]: { modelRedirects: primaryRule } }, { SUBSWITCH_CONFIG: selectedPath });
    assert.ok(user.ok && selected.ok);
    const expected = { "claude-opus-5-5": { ...primary, enabled: true, triggers: ["limit"] } };
    assert.deepEqual(user.value.config.modelRedirects, expected);
    assert.deepEqual(selected.value.config.modelRedirects, expected);
  });

  const cases = [
    ["both kinds", { ...primary, ...rule["claude-opus-5-5"] }],
    ["neither kind", {}],
    ["an unknown key", { ...primary, extra: "fixture-value" }],
    ["a different primary", { ...primary, primary: "fixture-value" }],
    ["no fallback list", { primary: "anthropic" }],
    ["an empty fallback list", { ...primary, fallbacks: [] }],
    ["four fallback entries", { ...primary, fallbacks: Array(4).fill(primary.fallbacks[0]) }],
    ["rule-level metered", { ...primary, metered: true }],
    ["fallbacks on a target rule", { ...rule["claude-opus-5-5"], fallbacks: primary.fallbacks }],
    ["an unknown entry key", { ...primary, fallbacks: [{ target: "codex:sol", extra: "fixture-value" }] }],
    ["an entry with metered false", { ...primary, fallbacks: [{ target: "codex:sol", metered: false }] }],
    ["an entry without a target", { ...primary, fallbacks: [{}] }],
  ] as const;
  for (const [name, invalid] of cases) {
    it(`refuses ${name} and names the rule without its values`, () => {
      const result = loadFiles({ [userPath]: { modelRedirects: { "claude-opus-5-5": invalid } } });
      assert.ok(!result.ok && result.error.kind === "translate");
      assert.match(result.error.message, /modelRedirects\.claude-opus-5-5[:.]/);
      assert.doesNotMatch(result.error.message, /fixture-value|codex:sol/);
    });
  }

  for (const [role, aliases] of Object.entries({
    key: { "claude-opus-5-5": "gpt-6.2-sol" },
    target: { fast: "claude-opus-5-5" },
  })) {
    it(`refuses a reserved Codex alias ${role} even with a redirect for that name`, () => {
      const file = { modelRedirects: rule, providers: { codex: { aliases } } };
      const result = loadFiles({ [userPath]: file });
      assert.ok(!result.ok && result.error.kind === "translate");
      assert.match(result.error.message, new RegExp(`providers\\.codex\\.aliases: alias ${role}s matching`));
    });
  }
});

describe("authFallbacks config", () => {
  const projectDir = "/fixture/project";
  const homeDir = "/fixture/home";
  const projectPath = `${projectDir}/subswitch.config.json`;
  const userPath = `${homeDir}/.config/subswitch/config.json`;
  const selectedPath = "/fixture/selected/config.json";
  const escape = "\\";
  const escapedField = `authFallb${escape}u0061cks`;
  const entry = { claudeModel: "sonnet" };
  const rules = {
    terra: entry,
    "gpt-6.1-terra": { claudeModel: "opus" },
    "cursor:composer-2.5": entry,
    "together:fixture/model": entry,
    "Alias_2.test[high]": { claudeModel: "fixture-model" },
  };
  const loadFiles = (files: Readonly<Record<string, string>>, env: LoadConfigOptions["env"] = {}) => ({
    cwd: projectDir, homeDir, env,
    readFile: (path: string) => files[path] ?? missingFile(),
  });
  const loadSelected = (authFallbacks: unknown) => loadConfig(loadFiles({
    [selectedPath]: JSON.stringify({ authFallbacks }),
  }, { SUBSWITCH_CONFIG: selectedPath }));

  it("defaults to an empty record", () => {
    const result = loadConfig(loadFiles({}));
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.authFallbacks, {});
    assert.deepEqual(result.value.config.authFallbackOrder, []);
  });

  it("refuses known and unknown Z.ai and agy fallback sources without echoing the source names", () => {
    for (const name of ["zai:glm", "zai:private-fixture-name", "agy:neon", "agy:private-fixture-name"]) {
      const result = loadSelected({ terra: entry, [name]: entry });
      assert.deepEqual(result, { ok: false, error: { kind: "translate", reason: "schema",
        message: `invalid config: authFallbacks entry 2: this source can not be an auth fallback source (sources: ${selectedPath})`,
      } });
    }
  });

  it("keeps the exact keys from the file selected by SUBSWITCH_CONFIG", () => {
    const result = loadSelected(rules);
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(result.value.config.authFallbacks, rules);
  });

  it("loads authFallbacks from the user file and keeps permitted project values", () => {
    const result = loadConfig(loadFiles({
      [userPath]: JSON.stringify({ authFallbacks: rules }),
      [projectPath]: JSON.stringify({ port: 4567 }),
    }));
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(result.value.config.authFallbacks, rules);
    assert.equal(result.value.config.port, 4567);
  });

  it("uses the selected file's byte order for distinct keys that include integer aliases", () => {
    const text = `{"${escapedField}":{"terra":{"claudeModel":"sonnet"},"9":{"claudeModel":"opus"},"gpt-6.1-terra":{"claudeModel":"haiku"},"2":{"claudeModel":"sonnet"}}}`;
    const result = loadConfig(loadFiles({ [selectedPath]: text }, { SUBSWITCH_CONFIG: selectedPath }));
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(result.value.config.authFallbackOrder, ["terra", "9", "gpt-6.1-terra", "2"]);
  });

  it("keeps the user file's byte order in a reload candidate with a project file", () => {
    const result = loadConfigCandidate(loadFiles({
      [userPath]: '{"authFallbacks":{"kimi":{"claudeModel":"sonnet"},"1":{"claudeModel":"opus"}}}',
      [projectPath]: '{"port":4567}',
    }));
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(result.value.config.authFallbackOrder, ["kimi", "1"]);
  });

  it("uses the effective table when the top-level field occurs twice", () => {
    const text = `{"authFallbacks":{"terra":{"claudeModel":"sonnet"}},"${escapedField}":{"kimi":{"claudeModel":"haiku"}}}`;
    const result = loadConfig(loadFiles({ [selectedPath]: text }, { SUBSWITCH_CONFIG: selectedPath }));
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(result.value.config.authFallbackOrder, ["kimi"]);
  });

  const entryCount = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`model-${i}`, entry]));
  it("accepts 64 entries and the inclusive length limits", () => {
    const authFallbacks = { ...entryCount(62), A: { claudeModel: "x" }, ["z".repeat(128)]: { claudeModel: "a".repeat(200) } };
    const result = loadSelected(authFallbacks);
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(result.value.config.authFallbacks, authFallbacks);
  });

  for (const [source, load] of [["start", loadConfig], ["reload", loadConfigCandidate]] as const) {
    for (const [name, authFallbacks] of Object.entries({ populated: rules, empty: {}, null: null })) {
      it(`refuses ${name} authFallbacks in a project file at ${source}`, () => {
        const result = load(loadFiles({ [projectPath]: JSON.stringify({ authFallbacks }) }));
        assert.ok(!result.ok);
        assert.equal(result.error.reason, "schema");
        assert.match(result.error.message, /^authFallbacks not allowed in project configuration at /);
      });
    }
  }

  const assertSchemaError = (result: ReturnType<typeof loadConfig>, message: RegExp) => {
    assert.ok(!result.ok);
    assert.equal(result.error.reason, "schema");
    assert.match(result.error.message, message);
    assert.doesNotMatch(result.error.message, /fixture-marker/);
  };

  for (const [label, key] of [["literal", "fixture-marker"], ["escaped", `fixture${escape}u002dmarker`]] as const) {
    it(`refuses a repeated source key (${label}) without copying it`, () => {
      const text = `{"authFallbacks":{"fixture-marker":{"claudeModel":"sonnet"},"${key}":{"claudeModel":"opus"}}}`;
      const result = loadConfigCandidate(loadFiles({ [userPath]: text }));
      assertSchemaError(result, /^authFallbacks has a repeated source key$/);
    });
  }

  const invalidCases = [
    ["a null table", null, /must be an object/],
    ["an array table", [entry], /must be an object/],
    ["a string table", "fixture-marker", /must be an object/],
    ["65 keys", entryCount(65), /at most 64 entries/],
    ["an empty key", { "": entry }, /each source/],
    ["a key with disallowed characters", { "fixture-marker key": entry }, /each source/],
    ["a key with a non-alphanumeric start", { "_fixture-marker": entry }, /each source/],
    ["a 129-character key", { ["k".repeat(129)]: entry }, /each source/],
    ["a string entry", { "fixture-marker": "sonnet" }, /each entry/],
    ["an extra entry field", { "fixture-marker": { ...entry, "fixture-marker-extra": true } }, /each entry/],
    ["a missing claudeModel", { "fixture-marker": {} }, /each entry/],
    ["a non-string claudeModel", { "fixture-marker": { claudeModel: 1 } }, /each entry/],
    ["an empty claudeModel", { "fixture-marker": { claudeModel: "" } }, /each entry/],
    ["a 201-character claudeModel", { "fixture-marker": { claudeModel: "a".repeat(201) } }, /each entry/],
  ] as const;
  for (const [name, authFallbacks, message] of invalidCases) {
    it(`refuses ${name}`, () => assertSchemaError(loadSelected(authFallbacks), message));
  }

  it("refuses an own __proto__ key before record parsing", () => {
    const result = loadConfig(loadFiles({
      [selectedPath]: '{"authFallbacks":{"__proto__":{"claudeModel":"sonnet"}}}',
    }, { SUBSWITCH_CONFIG: selectedPath }));
    assertSchemaError(result, /each source/);
  });
});

describe("Ollama configuration", () => {
  const userPath = "/user/config.json";
  const address = { host: "::1", port: 11435, family: 6 };
  const loadSelected = (ollama: unknown) => loadConfig({
    env: { SUBSWITCH_CONFIG: userPath },
    readFile: () => JSON.stringify({ providers: { ollama } }),
  });

  it("keeps the local provider off without an Ollama block", () => {
    const result = loadSelected(undefined);
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.providers.ollama, {
      address: { host: "127.0.0.1", port: 11434, family: 4 }, optedIn: false,
      requestTimeoutMs: 1_800_000, streamIdleTimeoutMs: 600_000, connectTimeoutMs: 1_000, startTimeoutMs: 30_000,
    });
    assert.deepEqual(providerConfigFor(result.value.config, "ollama"), { kind: "local", displayName: "Ollama", active: false });
    assert.equal(directRequestable(result.value.config, "ollama"), false);
    assert.deepEqual(aliasesByProvider(result.value.config).ollama, {});
  });

  it("turns the local provider on with an empty Ollama block", () => {
    const result = loadSelected({});
    assert.ok(result.ok);
    assert.equal(directRequestable(result.value.config, "ollama"), true);
    assert.equal(providerConfigFor(result.value.config, "ollama").active, true);
  });

  it("TP-123: accepts an off flag and address from SUBSWITCH_CONFIG", () => {
    const result = loadSelected({ enabled: false, address: "[::1]:11435" });
    assert.ok(result.ok);
    const { config } = result.value;
    assert.deepEqual(config.providers.ollama.address, address);
    assert.equal(config.providers.ollama.enabled, false);
    assert.equal(directRequestable(config, "ollama"), false);
    assert.equal(providerConfigFor(config, "ollama").active, false);
  });

  it("accepts the upper start timeout and rejects invalid Ollama settings", () => {
    const valid = loadSelected({ startTimeoutMs: 120_000 });
    assert.ok(valid.ok);
    assert.equal(valid.value.config.providers.ollama.startTimeoutMs, 120_000);
    for (const ollama of [
      { address: "localhost:11434" }, { aliases: {} }, { startTimeoutMs: 120_001 },
      { requestTimeoutMs: 0 }, { streamIdleTimeoutMs: 1.5 }, { connectTimeoutMs: -1 },
    ]) {
      const result = loadSelected(ollama);
      assert.ok(!result.ok);
      assert.match(result.error.message, /providers\.ollama/);
    }
  });

  for (const [label, ollama] of [
    ["empty", {}], ["null", null], ["enabled", { enabled: true }],
    ["address", { address: "127.0.0.1:11434" }], ["unknown key", { extra: true }],
  ] as const) {
    it(`TP-122: refuses a project Ollama block (${label}) by name`, () => {
      const result = loadConfig({ cwd: "/project", globalConfigPath: userPath, env: {}, readFile: path =>
        JSON.stringify({ providers: { ollama: path === userPath ? { address: "[::1]:11435" } : ollama } }),
      });
      assert.ok(!result.ok);
      assert.match(result.error.message, /^providers\.ollama not allowed in project configuration/);
    });
  }
});

describe("Together config sources", () => {
  for (const [label, together] of [
    ["TP-5 loopback host", { baseUrl: "http://127.0.0.1:4142/v1" }],
    ["TP-6 host opt-in", { allowInsecureBaseUrl: true }],
    ["TP-7 empty block", {}],
    ["TP-7 null block", null],
  ] as const) {
    it(`rejects ${label} in project config`, () => {
      const result = loadConfig({ cwd: "/project", globalConfigPath: "/user/config.json", env: {},
        readFile: () => JSON.stringify({ providers: { together } }) });
      assert.ok(!result.ok);
      assert.match(result.error.message, /providers\.together not allowed in project configuration/);
      assert.match(result.error.message, /user configuration at \/user\/config\.json.*SUBSWITCH_CONFIG/);
    });
  }

  it("refuses Together userinfo, query and fragment before startup", () => {
    for (const baseUrl of ["https://user:password@api.together.ai/v1", "https://api.together.ai/v1?", "https://api.together.ai/v1#"]) {
      const result = loadConfig({ configPath: "fixture", env: {},
        readFile: () => JSON.stringify({ providers: { together: { baseUrl } } }) });
      assert.ok(!result.ok);
      assert.match(result.error.message, /user configuration or SUBSWITCH_CONFIG/);
    }
  });

  it("does not accept Together as an access-profile provider", () => {
    const result = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
      configVersion: 2,
      accessProfiles: { together: { provider: "together", product: "chatgpt-codex", billing: "subscription", account: "test",
        credential: { kind: "native-oauth", authFile: "/no-auth.json" } } },
      routes: { test: { clients: ["claude-code"], primary: { profile: "together", model: "fixture", effort: "low" } } },
    }) });
    assert.ok(!result.ok);
    assert.match(result.error.message, /unsupported provider: together/);
  });

  it("loads the Together block from the user config or from a separate SUBSWITCH_CONFIG file", () => {
    const files = new Map([
      ["/user/config.json", { baseUrl: "http://127.0.0.1:4142/v1", outputCap: 1024 }],
      ["/explicit/config.json", { baseUrl: "http://127.0.0.1:4143/v1", outputCap: 2048 }],
    ]);
    const readFile = (path: string) => {
      const together = files.get(path);
      return together === undefined ? missingFile() : JSON.stringify({ providers: { together } });
    };
    // The explicit file is not the user config, so only the explicit-file exemption lets the project gate pass it.
    for (const [env, outputCap, baseUrl] of [
      [{}, 1024, "http://127.0.0.1:4142/v1"],
      [{ SUBSWITCH_CONFIG: "/explicit/config.json" }, 2048, "http://127.0.0.1:4143/v1"],
    ] as const) {
      const result = loadConfig({ cwd: "/project", globalConfigPath: "/user/config.json", env, readFile });
      assert.ok(result.ok, !result.ok ? result.error.message : undefined);
      assert.equal(result.value.config.providers.together.outputCap, outputCap);
      assert.equal(result.value.config.providers.together.baseUrl, baseUrl);
      assert.ok(result.value.configuredProviders.has("together"));
    }
  });
});

describe("Kimi config block", () => {
  // The Kimi CLI names its global-region slot from the first 16 hex characters of the
  // SHA-256 of this exact JSON text. Spelled out here, apart from the code under test.
  const globalSlot = `kimi-code-env-${createHash("sha256")
    .update('{"oauthHost":"https://auth.kimi.ai","baseUrl":"https://api.kimi.ai/coding/v1"}').digest("hex").slice(0, 16)}.json`;
  const loadKimi = (kimi: unknown) => loadConfig({ configPath: "/fixture/selected.json", env: {},
    readFile: () => JSON.stringify({ providers: { kimi } }) });
  const loadUser = (user: unknown) => loadConfig({ cwd: "/fixture/project", globalConfigPath: "/fixture/user.json", env: {},
    readFile: (path) => path === "/fixture/user.json" ? JSON.stringify(user) : missingFile() });

  it("TP-131: defaults to the global region, its hosts and its Kimi CLI slot in auto", () => {
    const result = loadConfig({ readFile: missingFile, env: {} });
    assert.ok(result.ok);
    const { kimi } = result.value.config.providers;
    assert.equal(kimi.region, "global");
    assert.equal(kimi.baseUrl, "https://api.kimi.ai/coding/v1");
    assert.equal(kimi.oauthTokenUrl, "https://auth.kimi.ai/api/oauth/token");
    assert.equal(kimi.authFile, join(homedir(), ".kimi-code", "credentials", globalSlot));
    assert.equal(kimi.optedIn, false);
    assert.equal(result.value.configuredProviders.has("kimi"), false);
  });

  it("TP-131: takes the mainland-cn hosts and slot from the region table", () => {
    const result = loadKimi({ region: "mainland-cn" });
    assert.ok(result.ok, !result.ok ? result.error.message : undefined);
    const { kimi } = result.value.config.providers;
    assert.equal(kimi.baseUrl, "https://api.kimi.com/coding/v1");
    assert.equal(kimi.oauthTokenUrl, "https://auth.kimi.com/api/oauth/token");
    assert.equal(kimi.authFile, join(homedir(), ".kimi-code", "credentials", "kimi-code.json"));
  });

  for (const [region, apiHost, authHost, login] of [
    ["global", "api.kimi.ai", "auth.kimi.ai", "kimi login"],
    ["mainland-cn", "api.kimi.com", "auth.kimi.com", "kimi login --region mainland-cn"],
  ] as const) {
    it(`gives the ${region} credential its exact hosts, https only, with no host opt-in`, () => {
      const result = loadKimi({ region });
      assert.ok(result.ok, !result.ok ? result.error.message : undefined);
      const credential = providerConfigFor(result.value.config, "kimi");
      assert.equal(credential.kind, "oauth-file");
      if (credential.kind !== "oauth-file") return;
      assert.equal(credential.defaultHost, apiHost);
      assert.equal(credential.defaultOauthHost, authHost);
      assert.equal(credential.requireHttps, true);
      assert.equal(credential.allowInsecureBaseUrl, false);
      assert.equal(credential.hostOptIn, false);
      assert.equal(credential.loginCommand, login);
    });
  }

  it("marks Kimi configured with a user or SUBSWITCH_CONFIG block", () => {
    const fromUser = loadUser({ providers: { kimi: {} } });
    assert.ok(fromUser.ok, !fromUser.ok ? fromUser.error.message : undefined);
    assert.equal(fromUser.value.config.providers.kimi.optedIn, true);
    assert.ok(fromUser.value.configuredProviders.has("kimi"));
    const selected = loadKimi({});
    assert.ok(selected.ok, !selected.ok ? selected.error.message : undefined);
    assert.equal(selected.value.config.providers.kimi.optedIn, true);
    const otherBlock = loadUser({ providers: { together: {} } });
    assert.ok(otherBlock.ok, !otherBlock.ok ? otherBlock.error.message : undefined);
    assert.equal(otherBlock.value.config.providers.kimi.optedIn, false);
  });

  it("refuses an optedIn key, an unknown region and a host opt-in key in the block", () => {
    for (const kimi of [{ optedIn: true }, { region: "europe" }, { allowInsecureBaseUrl: true }]) {
      const result = loadKimi(kimi);
      assert.ok(!result.ok, `${JSON.stringify(kimi)} must fail the load`);
      assert.match(result.error.message, /^invalid config: providers\.kimi/);
    }
  });

  for (const [label, kimi] of [
    ["an http URL to a remote host", { baseUrl: "http://api.kimi.ai/coding/v1" }],
    ["the other region's API host", { baseUrl: "https://api.kimi.com/coding/v1" }],
    ["a foreign API host", { baseUrl: "https://relay.example/coding/v1" }],
    ["a non-default API port", { baseUrl: "https://api.kimi.ai:8443/coding/v1" }],
    ["userinfo in the API URL", { baseUrl: "https://user:secret@api.kimi.ai/coding/v1" }],
    ["a query in the API URL", { baseUrl: "https://api.kimi.ai/coding/v1?x=1" }],
    ["a fragment in the token URL", { oauthTokenUrl: "https://auth.kimi.ai/api/oauth/token#x" }],
    ["the other region's token host", { region: "mainland-cn", oauthTokenUrl: "https://auth.kimi.ai/api/oauth/token" }],
    ["an http token URL to a remote host", { oauthTokenUrl: "http://auth.kimi.ai/api/oauth/token" }],
  ] as const) {
    it(`refuses ${label}`, () => {
      const result = loadKimi(kimi);
      assert.ok(!result.ok, `${label} must fail the load`);
      assert.match(result.error.message, /providers\.kimi\.(baseUrl|oauthTokenUrl)/);
    });
  }

  it("accepts loopback URLs, which only injected test deps can serve", () => {
    const result = loadKimi({ baseUrl: "http://127.0.0.1:4142/coding/v1", oauthTokenUrl: "http://127.0.0.1:4143/api/oauth/token" });
    assert.ok(result.ok, !result.ok ? result.error.message : undefined);
    assert.equal(result.value.config.providers.kimi.baseUrl, "http://127.0.0.1:4142/coding/v1");
  });

  for (const [label, authFile] of [
    ["a relative path", `credentials/${globalSlot}`],
    ["a path with a parent step", `/fixture/kimi/credentials/../credentials/${globalSlot}`],
    ["a folder other than credentials", `/fixture/kimi/oauth/${globalSlot}`],
    ["the other region's slot", "/fixture/kimi/credentials/kimi-code.json"],
    ["a NUL byte", `/fixture/kimi\0/credentials/${globalSlot}`],
  ] as const) {
    it(`refuses an authFile with ${label}, before any file access`, () => {
      const result = loadKimi({ authFile });
      assert.ok(!result.ok, `${label} must fail the load`);
      assert.match(result.error.message, /providers\.kimi\.authFile/);
    });
  }

  it("accepts a Kimi CLI home in another folder and expands ~", () => {
    const custom = loadKimi({ authFile: `/fixture/kimi-home/credentials/${globalSlot}` });
    assert.ok(custom.ok, !custom.ok ? custom.error.message : undefined);
    assert.equal(custom.value.config.providers.kimi.authFile, `/fixture/kimi-home/credentials/${globalSlot}`);
    const tilde = loadKimi({ region: "mainland-cn", authFile: "~/kimi-home/credentials/kimi-code.json" });
    assert.ok(tilde.ok, !tilde.ok ? tilde.error.message : undefined);
    assert.equal(tilde.value.config.providers.kimi.authFile, join(homedir(), "kimi-home", "credentials", "kimi-code.json"));
  });

  it("carries every providers.kimi field through resolveConfig", () => {
    const result = loadKimi({
      region: "mainland-cn",
      authFile: "/fixture/kimi-home/credentials/kimi-code.json",
      baseUrl: "https://api.kimi.com/coding/v1/",
      oauthTokenUrl: "https://auth.kimi.com/api/oauth/token/",
      aliases: { "kimi-fast": "k3" },
      requestTimeoutMs: 111,
      streamIdleTimeoutMs: 222,
      maxSseEventBytes: 333,
      maxAggregateBytes: 444,
      reasoningCache: { maxEntries: 5, maxBytes: 6, maxTurnBytes: 7 },
    });
    assert.ok(result.ok, !result.ok ? result.error.message : undefined);
    assert.deepEqual(result.value.config.providers.kimi, {
      region: "mainland-cn",
      authFile: "/fixture/kimi-home/credentials/kimi-code.json",
      baseUrl: "https://api.kimi.com/coding/v1/",
      oauthTokenUrl: "https://auth.kimi.com/api/oauth/token/",
      aliases: { "kimi-fast": "k3" },
      requestTimeoutMs: 111,
      streamIdleTimeoutMs: 222,
      maxSseEventBytes: 333,
      maxAggregateBytes: 444,
      reasoningCache: { maxEntries: 5, maxBytes: 6, maxTurnBytes: 7 },
      optedIn: true,
    });
    assert.deepEqual(aliasesByProvider(result.value.config).kimi, { "kimi-fast": "k3" });
  });

  it("refuses a Kimi alias key or target that is a reserved Anthropic name", () => {
    for (const aliases of [{ sonnet: "k3" }, { "kimi-fast": "claude-test" }]) {
      const result = loadKimi({ aliases });
      assert.ok(!result.ok, `${JSON.stringify(aliases)} must fail the load`);
      assert.match(result.error.message, /providers\.kimi\.aliases/);
    }
  });
});

describe("Gemini config block", () => {
  const userPath = "/fixture/user.json";
  const selectedPath = "/fixture/selected.json";
  const loadGemini = (gemini: unknown, env: Record<string, string> = { SUBSWITCH_CONFIG: selectedPath }) =>
    loadConfig({ cwd: "/fixture/project", globalConfigPath: userPath, env,
      readFile: (path) => path === (env["SUBSWITCH_CONFIG"] ?? userPath)
        ? JSON.stringify({ providers: { codex: { authFile: "/fixture/no-codex-auth" }, gemini } }) : missingFile() });

  it("refuses the whole project block even when empty or null", () => {
    for (const gemini of [{}, null, { enabled: false }, { enabled: true }]) {
      const result = loadConfig({ cwd: "/fixture/project", globalConfigPath: false, env: {},
        readFile: () => JSON.stringify({ providers: { gemini } }) });
      assert.ok(!result.ok);
      assert.match(result.error.message, /providers\.gemini not allowed in project configuration/);
    }
  });

  it("refuses unknown keys, host and credential overrides, and renewal settings at load", () => {
    for (const gemini of [
      { allowInsecureBaseUrl: true }, { typo: true }, { optedIn: true },
      { defaultHost: "other.example.test" }, { keychainService: "other" }, { keychainAccount: "other" },
      { loginCommand: "other" }, { renewal: "none" }, { agyPath: "/fixture/agy" },
    ]) {
      const result = loadGemini(gemini);
      assert.ok(!result.ok, `must refuse ${Object.keys(gemini).join(", ")}`);
      assert.match(result.error.message, /^invalid config: providers\.gemini:/);
    }
  });

  it("keeps Gemini out of the configured providers for every block form", () => {
    for (const result of [loadGemini(undefined), loadGemini({}, {}), loadGemini({}),
      loadGemini({ enabled: true }), loadGemini({ enabled: false })]) {
      assert.ok(result.ok, result.ok ? "" : result.error.message);
      assert.equal(result.value.configuredProviders.has("gemini"), false);
      assert.equal(result.value.config.providers.gemini.optedIn, false);
      assert.deepEqual(providerState("gemini", result.value.config.providers.gemini), { kind: "removed", requestable: false });
    }
  });

  it("does not admit a removed route even if its settings opt in", () => {
    assert.deepEqual(providerState("gemini", { optedIn: true, enabled: true }), { kind: "removed", requestable: false });
  });

  it("reports Gemini as removed with no credential data", () => {
    const result = loadGemini({ enabled: true, baseUrl: "https://other.example.test" });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.deepEqual(providerConfigFor(result.value.config, "gemini"), {
      displayName: "Gemini", active: false, kind: "removed",
    });
  });

  it("loads and reports Gemini aliases that collide with a Codex registry ID (TP-117)", t => {
    const result = loadGemini({ aliases: { "gpt-6.3-astra": "gemini-4-hydrogen-low", worker: "gpt-6.3-astra" } });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    const warnings: string[] = [], refusedStoreCalls: string[] = [];
    const deps = buildTestDeps(result.value.config, { log: (level, event) => {
      if (level === "warn") warnings.push(event);
    } }, { refusedStoreCalls });
    assert.ok(deps.ok);
    t.after(deps.value.shutdownProviders);
    assert.deepEqual(warnings.filter(event => event.startsWith("alias_")), ["alias_shadowed", "alias_shadowed"]);
    assert.deepEqual(refusedStoreCalls, []);
  });

  it("records each old Gemini key from the user config and retains legacy aliases", () => {
    const settings = {
      enabled: false, baseUrl: "https://other.example.test", aliases: { "fixture-pin": "gemini-4-carbon" },
      requestTimeoutMs: 111, streamIdleTimeoutMs: 222, signatureCache: { maxEntries: 3, maxBytes: 444 },
    };
    const result = loadGemini(settings, {});
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    const { config } = result.value;
    assert.deepEqual(config.ignoredGeminiKeys, [
      "enabled", "baseUrl", "aliases", "requestTimeoutMs", "streamIdleTimeoutMs", "signatureCache",
    ]);
    assert.deepEqual(aliasesByProvider(config).gemini, settings.aliases);
  });

  it("records only present Gemini keys in an explicitly selected config", () => {
    for (const [settings, keys] of [[undefined, undefined], [{}, undefined],
      [{ enabled: false, signatureCache: {} }, ["enabled", "signatureCache"]]] as const) {
      const result = loadGemini(settings);
      assert.ok(result.ok, result.ok ? "" : result.error.message);
      assert.deepEqual(result.value.config.ignoredGeminiKeys, keys);
    }
  });

  it("does not vet the Gemini base URL at startup", (t) => {
    const result = loadGemini({ baseUrl: "https://other.example.test" });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    const deps = buildTestDeps(result.value.config, { log: () => {} });
    assert.ok(deps.ok, deps.ok ? "" : deps.error);
    t.after(deps.value.shutdownProviders);
  });

  const removedBody = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: GEMINI_ROUTE_REMOVED_TEXT } });

  it("reports Gemini as removed in health and refuses long qualifiers without a forward", async (t) => {
    for (const settings of [undefined, {}, { enabled: true }, { enabled: false }]) {
      const loaded = loadGemini(settings);
      assert.ok(loaded.ok);
      const deps = buildTestDeps(loaded.value.config, { log: () => {} });
      assert.ok(deps.ok);
      t.after(deps.value.shutdownProviders);
      const server = createProxyServer({ ...deps.value, forwardAnthropic: (_req, res) => res.end("unexpected forward") });
      t.after(() => { server.close(); });
      for (const path of ["/__subswitch/health", "/v1/messages", "/v1/messages/count_tokens"]) {
        const req = new IncomingMessage(new Socket());
        const res = new ServerResponse(req);
        req.method = path === "/__subswitch/health" ? "GET" : "POST";
        req.url = path;
        req.headers.host = "localhost";
        const body = await new Promise<string>(done => {
          t.mock.method(res, "end", (data: unknown) => { done(String(data)); return res; });
          server.emit("request", req, res);
          if (req.method === "POST") {
            req.emit("data", Buffer.from(JSON.stringify({ model: `gemini:${"x".repeat(201)}` })));
            req.emit("end");
          }
        });
        req.destroy();
        if (req.method === "GET") {
          assert.equal(res.statusCode, 200);
          const { providers } = JSON.parse(body) as { providers: { id: string; configured: boolean }[] };
          assert.deepEqual(providers.find(({ id }) => id === "gemini"), {
            id: "gemini", configured: false, modelCount: 0, state: "removed",
          });
        } else {
          assert.equal(res.statusCode, 400);
          assert.equal(body, removedBody);
        }
      }
    }
  });

  it("does not read Gemini credentials for either endpoint or for text doctor", async (t) => {
    for (const settings of [undefined, {}, { enabled: true }, { enabled: false }]) {
      const result = loadGemini(settings);
      assert.ok(result.ok, !result.ok ? result.error.message : undefined);
      const { config, configPath, fileFound, configuredProviders } = result.value;
      const refused: string[] = [];
      const deps = buildTestDeps(config, { log: () => {} }, { refusedStoreCalls: refused });
      assert.ok(deps.ok);
      t.after(deps.value.shutdownProviders);
      const handler = deps.value.providers.gemini;
      const req = new IncomingMessage(new Socket());
      t.after(() => req.destroy());
      const model = "gemini-4-hydrogen-low";
      const message = { model, messages: [{ role: "user", content: "hello" }], max_tokens: 32 };
      const body = Buffer.from(JSON.stringify(message));
      for (const endpoint of ["messages", "count_tokens"]) {
        const res = new ServerResponse(req);
        const end = t.mock.method(res, "end", () => res);
        if (endpoint === "messages") await handler.handleMessages(req, res, body, message, model);
        else handler.handleCountTokens(req, res, body);
        assert.equal(res.statusCode, 400);
        assert.equal(end.mock.callCount(), 1);
        assert.equal(String(end.mock.calls[0]?.arguments[0]), removedBody);
      }
      assert.deepEqual(refused, []);
      const hosts: string[] = [];
      await runDoctor(config, configPath, fileFound, {
        write: () => {}, color: false, readAuthFile: async () => "{}",
        togetherKeyReader: refusingProviderDeps(refused).together,
        httpGet: async () => ({ ok: false, connectionRefused: true }),
        tlsConnect: async (host) => { hosts.push(host); return { kind: "reachable" }; },
        listAgentFiles: async () => [], readTextFile: async () => "",
      }, configuredProviders);
      assert.deepEqual(hosts.sort(), ["api.anthropic.com", "api.together.ai", "chatgpt.com"]);
      // Only the Together doctor row uses a refusing fake in these cases.
      assert.deepEqual(refused, ["together.exec"]);
    }
  });
});

const CONFIG_CAP = 1024 * 1024;

function scratchConfig(t: TestContext): string {
  const home = fs.mkdtempSync(join(tmpdir(), "subswitch-config-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function observeConfigIO(t: TestContext, path: string, beforeRead?: () => void) {
  const { openSync, readSync, closeSync } = fs;
  let configFd: number | undefined;
  const calls = { opens: 0, closes: 0, readSizes: new Array<number>() };
  const open = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    const fd = openSync(...args);
    if (args[0] === path) {
      configFd = fd;
      calls.opens++;
    }
    return fd;
  });
  const read = t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
    if (fd === configFd) {
      calls.readSizes.push(length);
      beforeRead?.();
    }
    return readSync(fd, buffer, offset, length, position);
  });
  const close = t.mock.method(fs, "closeSync", (fd: number) => {
    closeSync(fd);
    if (fd === configFd) {
      configFd = undefined;
      calls.closes++;
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    for (const spy of [open, read, close]) spy.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

it("refuses a terminal config FIFO with no writer", { skip: process.platform === "win32" }, (t) => {
  const childHome = process.env["SUBSWITCH_TEST_FIFO_HOME"];
  if (childHome !== undefined) {
    const configPath = join(childHome, "config.fifo");
    const calls = observeConfigIO(t, configPath);
    const result = loadConfig({ configPath, env: {} });
    assert.equal(result.ok ? "accepted" : result.error.reason, "read");
    assert.deepEqual(calls, { opens: 1, closes: 1, readSizes: [] });
    return;
  }
  const home = scratchConfig(t);
  execFileSync("mkfifo", [join(home, "config.fifo")], { timeout: 2_000 });
  // A test timeout in this process cannot interrupt a blocking open.
  const child = spawnSync(process.execPath, ["--import", "tsx", `--test-name-pattern=^${t.name}$`, import.meta.filename], {
    env: { HOME: home, SUBSWITCH_TEST_FIFO_HOME: home }, encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL",
  });
  assert.equal(child.error, undefined, "the FIFO load must return before the child deadline");
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /^(?:#|ℹ) pass 1$/m);
});

describe("loadConfig", () => {
  for (const source of ["explicit", "project", "user"] as const) {
    it(`refuses an oversized ${source} config before it reads any bytes`, (t) => {
      const home = scratchConfig(t);
      const path = join(home, "subswitch.config.json");
      fs.writeFileSync(path, "{}".padEnd(CONFIG_CAP + 1));
      const calls = observeConfigIO(t, path);
      const options = {
        explicit: { configPath: path, globalConfigPath: false },
        project: { cwd: home, globalConfigPath: false },
        user: { cwd: join(home, "project"), globalConfigPath: path },
      } satisfies Record<typeof source, LoadConfigOptions>;

      const result = loadConfig({ ...options[source], env: {}, homeDir: home });

      assert.equal(result.ok ? "accepted" : result.error.reason, "size");
      assert.deepEqual(calls, { opens: 1, closes: 1, readSizes: [] });
    });
  }

  it("accepts a linked terminal config at the byte cap and closes its descriptor", { skip: process.platform === "win32" }, (t) => {
    const home = scratchConfig(t);
    const file = join(home, "source.json");
    const link = join(home, "config.json");
    fs.writeFileSync(file, "{}".padEnd(CONFIG_CAP));
    fs.symlinkSync(file, link);
    const calls = observeConfigIO(t, link);

    assert.ok(loadConfig({ configPath: link, env: {}, homeDir: home }).ok);
    assert.deepEqual(calls, { opens: 1, closes: 1, readSizes: [CONFIG_CAP + 1] });
  });

  it("caps injected text by UTF-8 bytes, not by its string length", () => {
    const readFile = () => `{"_note":"${"é".repeat(CONFIG_CAP / 2)}"}`;
    const result = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile });
    assert.equal(result.ok ? "accepted" : result.error.reason, "size");
  });

  for (const cause of ["growth", "shrinkage", "read error"] as const) {
    it(`refuses ${cause} after stat and closes the config descriptor`, (t) => {
      const path = join(scratchConfig(t), "config.json");
      fs.writeFileSync(path, "{} ");
      const editor = fs.openSync(path, "r+");
      t.after(() => fs.closeSync(editor));
      const calls = observeConfigIO(t, path, () => {
        if (cause === "read error") throw new Error("fixture read error");
        if (cause === "growth") fs.writeSync(editor, " ".repeat(128), 3, "utf8");
        else fs.ftruncateSync(editor, 2);
      });

      const result = loadConfig({ configPath: path, env: {} });
      assert.equal(result.ok ? "accepted" : result.error.reason, "read");
      assert.deepEqual(calls, { opens: 1, closes: 1, readSizes: [4] });
    });
  }

  it("refuses a directory without a read and closes the config descriptor", (t) => {
    const path = scratchConfig(t);
    const calls = observeConfigIO(t, path);
    const result = loadConfig({ configPath: path, env: {} });
    assert.equal(result.ok ? "accepted" : result.error.reason, "read");
    assert.deepEqual(calls, { opens: 1, closes: 1, readSizes: [] });
  });

  it("classifies a user config that is not an object as parse", () => {
    const user = "/fixture/user.json";
    const result = loadConfig({ cwd: "/fixture/project", globalConfigPath: user, env: {},
      readFile: path => path === user ? "[]" : missingFile(),
    });
    assert.equal(result.ok ? "accepted" : result.error.reason, "parse");
  });

  it("returns full defaults when the implicit cwd config file is missing", () => {
    // No configPath, no SUBSWITCH_CONFIG env var — implicit cwd path → silently use defaults.
    const result = loadConfig({ readFile: missingFile, env: {} });
    assert.ok(result.ok);
    assert.equal(result.value.config.port, 4141);
    assert.equal(result.value.config.logLevel, "info");
    assert.equal(result.value.config.anthropic.baseUrl, "https://api.anthropic.com");
    assert.equal(result.value.config.anthropic.connectTimeoutMs, 10_000);
    assert.equal(result.value.config.anthropic.maxUpstreamSockets, 256);
    assert.equal(result.value.config.providers.codex.baseUrl, "https://chatgpt.com/backend-api/codex");
    assert.equal(result.value.config.providers.codex.oauthTokenUrl, "https://auth.openai.com/oauth/token");
    assert.equal(result.value.config.providers.codex.authFile, join(homedir(), ".codex/auth.json"));
    assert.equal(result.value.config.providers.codex.reasoningCache.maxEntries, 4096);
    assert.equal(result.value.config.providers.codex.reasoningCache.maxBytes, 64 * 1024 * 1024);
    assert.equal(result.value.config.providers.codex.requestTimeoutMs, 600_000);
    assert.equal(result.value.config.providers.codex.streamIdleTimeoutMs, 300_000);
    assert.equal(result.value.config.providers.codex.maxSseEventBytes, 4 * 1024 * 1024);
    assert.equal(result.value.config.providers.codex.maxAggregateBytes, 64 * 1024 * 1024);
    assert.equal(result.value.config.limits.maxBufferedBodyBytes, 32 * 1024 * 1024);
    assert.equal(result.value.config.limits.pingIntervalMs, 15_000);
    assert.equal(result.value.fileFound, false);
  });

  it("merges partial overrides over defaults", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ port: 5555 }),
    });
    assert.ok(result.ok);
    assert.equal(result.value.config.port, 5555);
    assert.equal(result.value.config.anthropic.baseUrl, "https://api.anthropic.com");
    assert.equal(result.value.fileFound, true);
  });

  it("providers.codex.baseUrl override is reflected in config.providers.codex.baseUrl", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { baseUrl: "https://example.com/api" } } }),
    });
    assert.ok(result.ok);
    assert.equal(result.value.config.providers.codex.baseUrl, "https://example.com/api");
  });

  it("expands ~ in the auth file path", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { authFile: "~/custom/auth.json" } } }),
    });
    assert.ok(result.ok);
    assert.equal(result.value.config.providers.codex.authFile, join(homedir(), "custom/auth.json"));
  });

  it("rejects invalid config values", () => {
    const result = loadConfig({ configPath: "x", readFile: () => JSON.stringify({ port: -1 }) });
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "translate");
    assert.equal(result.error.reason, "schema");
  });

  it("rejects unreadable (non-ENOENT) config files", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => {
        throw new Error("EACCES");
      },
    });
    assert.ok(!result.ok);
    assert.equal(result.error.reason, "read");
    assert.equal(result.error.message, "failed to read config at x: Error: EACCES");
  });

  it("returns an actionable error for malformed JSON", () => {
    const result = loadConfig({
      configPath: "/some/path/subswitch.config.json",
      readFile: () => "{not valid json",
    });
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "translate");
    assert.equal(result.error.reason, "parse");
    assert.match(
      result.error.message,
      /malformed JSON in \/some\/path\/subswitch\.config\.json — fix or delete the file/,
    );
  });

  it("explicit configPath that is missing returns an error", () => {
    const result = loadConfig({ configPath: "/nope/subswitch.config.json", readFile: missingFile });
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "translate");
    assert.equal(result.error.reason, "read");
    assert.match(result.error.message, /not found/);
  });

  // -------------------------------------------------------------------------
  // R3: config discovery tests
  // -------------------------------------------------------------------------

  it("SUBSWITCH_CONFIG env var takes precedence over implicit cwd default", () => {
    let calledWith: string | undefined;
    const result = loadConfig({
      readFile: (path) => {
        calledWith = path;
        return JSON.stringify({ port: 7777 });
      },
      env: { SUBSWITCH_CONFIG: "/custom/subswitch.config.json" },
    });
    assert.ok(result.ok);
    assert.equal(calledWith, "/custom/subswitch.config.json");
    assert.equal(result.value.config.port, 7777);
    assert.equal(result.value.configPath, "/custom/subswitch.config.json");
    assert.equal(result.value.fileFound, true);
  });

  it("explicit configPath takes precedence over SUBSWITCH_CONFIG env var", () => {
    let calledWith: string | undefined;
    const result = loadConfig({
      configPath: "/explicit/subswitch.config.json",
      readFile: (path) => {
        calledWith = path;
        return JSON.stringify({ port: 9999 });
      },
      env: { SUBSWITCH_CONFIG: "/env/subswitch.config.json" },
    });
    assert.ok(result.ok);
    assert.equal(calledWith, "/explicit/subswitch.config.json");
    assert.equal(result.value.config.port, 9999);
  });

  it("SUBSWITCH_CONFIG pointing at a missing file returns an error", () => {
    const result = loadConfig({
      readFile: missingFile,
      env: { SUBSWITCH_CONFIG: "/missing/subswitch.config.json" },
    });
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /not found/);
  });

  it("expands ~ in SUBSWITCH_CONFIG path", () => {
    let calledWith: string | undefined;
    const result = loadConfig({
      readFile: (path) => {
        calledWith = path;
        return JSON.stringify({});
      },
      env: { SUBSWITCH_CONFIG: "~/my-subswitch.config.json" },
    });
    assert.ok(result.ok);
    assert.equal(calledWith, join(homedir(), "my-subswitch.config.json"));
  });

  it("reports configPath and fileFound in the success result", () => {
    const result = loadConfig({
      configPath: "/some/path.json",
      readFile: () => JSON.stringify({ port: 5000 }),
    });
    assert.ok(result.ok);
    assert.equal(result.value.configPath, "/some/path.json");
    assert.equal(result.value.fileFound, true);
  });

  // -------------------------------------------------------------------------
  // Alias validation (providers.codex.aliases)
  // -------------------------------------------------------------------------

  it("providers.codex.aliases defaults to empty object when absent", () => {
    const result = loadConfig({ readFile: missingFile, env: {} });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.providers.codex.aliases, {});
  });

  it("config.providers.codex.aliases is stored verbatim after validation", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { aliases: { "fast": "gpt-5.6-sol" } } } }),
    });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.providers.codex.aliases, { "fast": "gpt-5.6-sol" });
  });

  it("rejects providers.codex.aliases with a key matching 'claude-*' — would misroute Anthropic traffic", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { aliases: { "claude-sonnet-4-5": "gpt-5.6-sol" } } } }),
    });
    assert.ok(!result.ok);
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /claude/i);
  });

  it("rejects providers.codex.aliases with a key matching a Claude Code model alias (sonnet, opus, haiku, fable, best, inherit)", () => {
    for (const tierWord of ["sonnet", "opus", "haiku", "fable", "best", "inherit", "fable[1m]"]) {
      const result = loadConfig({
        configPath: "x",
        readFile: () => JSON.stringify({ providers: { codex: { aliases: { [tierWord]: "gpt-5.6-sol" } } } }),
      });
      assert.ok(!result.ok, `should reject tier word '${tierWord}'`);
      assert.equal(result.error.kind, "translate");
    }
  });

  it("rejects a providers.codex.aliases TARGET matching 'claude-*' — the target would become routable", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { aliases: { fast: "claude-sonnet-4-5" } } } }),
    });
    assert.ok(!result.ok, "claude-* alias target must be rejected");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /claude/i);
  });

  it("rejects a providers.codex.aliases TARGET matching an Anthropic tier word", () => {
    for (const tierWord of ["sonnet", "opus", "haiku", "fable", "best", "inherit"]) {
      const result = loadConfig({
        configPath: "x",
        readFile: () => JSON.stringify({ providers: { codex: { aliases: { fast: tierWord } } } }),
      });
      assert.ok(!result.ok, `should reject tier-word target '${tierWord}'`);
      assert.equal(result.error.kind, "translate");
    }
  });

  it("names fable and best in the rejection message so the user can see why", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { aliases: { fable: "gpt-6-sol" } } } }),
    });
    assert.ok(!result.ok);
    assert.match(result.error.message, /fable/);
    assert.match(result.error.message, /best/);
  });

  it("accepts alias keys that merely start with a Claude alias word (bestie, fabled)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { aliases: { bestie: "gpt-6-sol", fabled: "gpt-6-luna" } } } }),
    });
    assert.ok(result.ok, "only the exact alias word (or its [..] variant) is reserved");
    assert.deepEqual(result.value.config.providers.codex.aliases, { bestie: "gpt-6-sol", fabled: "gpt-6-luna" });
  });

  // -------------------------------------------------------------------------
  // Alias validation (codexIngress.claude.aliases) — PF-007 in the reverse direction
  //
  // validClaudeAlias is the ONLY gate on this block: a reserved KEY would let a Claude
  // alias claim an OpenAI model name and hijack it on the reverse leg, and a reserved
  // TARGET would make that name resolvable through the Claude resolver. Neutering the
  // refine at src/config.ts must fail these tests — nothing else asserts the gate at the
  // consumer level (MUTATION PROOF: replacing the `.refine` predicate with `() => true`
  // turns every rejection below into an `ok` result).
  // -------------------------------------------------------------------------

  const claudeIngressAliases = (aliases: Record<string, string>): string =>
    JSON.stringify({ codexIngress: { claude: { aliases } } });

  it("accepts a codexIngress.claude.aliases entry that claims no OpenAI name and targets a claude- id", () => {
    const result = loadConfig({ configPath: "x", readFile: () => claudeIngressAliases({ fast: "claude-sonnet-5" }) });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.claudeAliases, { fast: "claude-sonnet-5" });
  });

  it("checks codexIngress.claude.aliases after the project file replaces a user value", () => {
    const load = (user: string, project: string) => loadConfig({ cwd: "/project", globalConfigPath: "/user/config.json", env: {},
      readFile: path => path === "/user/config.json" ? claudeIngressAliases({ fast: user }) : claudeIngressAliases({ fast: project }) });
    const replaced = load("sonnet", "claude-sonnet-5");
    assert.ok(replaced.ok);
    assert.deepEqual(replaced.value.config.claudeAliases, { fast: "claude-sonnet-5" });
    assert.ok(!load("claude-sonnet-5", "sonnet").ok);
  });

  it("rejects a codexIngress.claude.aliases KEY that claims an OpenAI model name", () => {
    for (const key of ["astra", "ASTRA", "astra[1m]", "sol", "gpt-6-astra", "codex:astra", "o3"]) {
      const result = loadConfig({ configPath: "x", readFile: () => claudeIngressAliases({ [key]: "claude-sonnet-5" }) });
      assert.ok(!result.ok, `should reject reserved alias key '${key}'`);
      assert.equal(result.error.kind, "translate");
      assert.match(result.error.message, /codexIngress\.claude\.aliases/, `error must name the offending alias block for key '${key}'`);
      assert.match(result.error.message, /OpenAI model names/);
    }
  });

  for (const key of ["kimi", "kimi-highspeed", "hydrogen", "neon", "carbon"]) {
    it(`rejects ${key} as a codexIngress.claude.aliases key`, () => {
      const result = loadConfig({ configPath: "x", readFile: () => claudeIngressAliases({ [key]: "claude-sonnet-5" }) });
      assert.ok(!result.ok && result.error.kind === "translate");
      assert.match(result.error.message, /codexIngress\.claude\.aliases: Claude aliases must target claude-\* IDs and must not claim OpenAI model names/);
    });
  }

  it("rejects a codexIngress.claude.aliases TARGET that is an OpenAI model name", () => {
    for (const target of ["astra", "sol", "gpt-6-astra", "codex:astra"]) {
      const result = loadConfig({ configPath: "x", readFile: () => claudeIngressAliases({ fast: target }) });
      assert.ok(!result.ok, `should reject reserved alias target '${target}'`);
      assert.equal(result.error.kind, "translate");
      assert.match(result.error.message, /codexIngress\.claude\.aliases/, `error must name the offending alias block for target '${target}'`);
    }
  });

  it("rejects a codexIngress.claude.aliases TARGET that is not a claude- id", () => {
    for (const target of ["sonnet", "some-other-model"]) {
      const result = loadConfig({ configPath: "x", readFile: () => claudeIngressAliases({ fast: target }) });
      assert.ok(!result.ok, `should reject non-claude alias target '${target}'`);
      assert.equal(result.error.kind, "translate");
      assert.match(result.error.message, /codexIngress\.claude\.aliases/);
    }
  });

  // -------------------------------------------------------------------------
  // Removed keys (hard-error via LEGACY_KEY_ENTRIES — BREAKING in 0.3.0)
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Moved key (hard-error via LEGACY_KEY_ENTRIES — BREAKING in 0.4.0)
  // -------------------------------------------------------------------------

  it("BREAKING 0.4.0: limits.maxBodyBytes is rejected with move-phrasing naming limits.maxBufferedBodyBytes", () => {
    // The key was renamed: the relay now buffers only for routing, and over-window
    // Anthropic traffic streams through rather than being rejected (ADR-010).
    // MUTATION PROOF: removing the limits.maxBodyBytes entry from LEGACY_KEY_ENTRIES
    // would cause this test to fail — the config would parse with Zod's unrecognized-key
    // error rather than the move-phrasing that names the replacement.
    // MUTATION PROOF: changing the entry to kind: "removed" would cause the delete-phrasing
    // assertion to fire and the no-delete assertion to pass vacuously.
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ limits: { maxBodyBytes: 16 * 1024 * 1024 } }),
    });
    assert.ok(!result.ok, "renamed key must be rejected as a hard error");
    assert.equal(result.error.kind, "translate");
    const msg = result.error.message;
    // Must use move-phrasing naming the replacement key.
    assert.match(msg, /move `limits\.maxBodyBytes`/, "error must use move-phrasing for the renamed key");
    assert.match(msg, /`limits\.maxBufferedBodyBytes`/, "error must name the replacement key");
    assert.ok(!msg.includes("delete `limits.maxBodyBytes`"), "must not use delete-phrasing for a renamed key");
  });

  it("BREAKING 0.3.0: limits.maxConcurrentRequests is now rejected with a legible error naming the key", () => {
    // The admission gate was removed (ADR-010), so a v0.2.0 config carrying the key
    // must be rejected with an instruction rather than silently ignored.
    // MUTATION PROOF: removing the entry from LEGACY_KEY_ENTRIES causes this test to fail
    // because the config would produce a generic Zod "unrecognized key" message without
    // the 0.3.0 removal context.
    // MUTATION PROOF: changing the renderer to reuse "move X to Y" for removed keys would
    // produce "move `limits.maxConcurrentRequests` to `(removed…)`" — the delete-phrasing
    // assertions below would both fail.
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ limits: { maxConcurrentRequests: 64 } }),
    });
    assert.ok(!result.ok, "removed key must now be rejected as a hard error");
    assert.equal(result.error.kind, "translate");
    // Phrasing: delete `<key>` — <reason>
    assert.match(result.error.message, /delete `limits\.maxConcurrentRequests`/, "error must use delete-phrasing for removed keys");
    assert.match(result.error.message, /removed in 0\.3\.0 \(ADR-010\)/, "error must state the version and ADR");
    assert.ok(!result.error.message.includes("move `limits.maxConcurrentRequests`"), "must not use move-phrasing for a removed key");
  });

  it("BREAKING 0.3.0: a config with both v0.2.0-era removals is rejected and each key is named with delete-phrasing", () => {
    // Exactly two keys survived into a released config and were removed in 0.3.0.
    // MUTATION PROOF: re-adding either as .optional() in the schema AND removing it from
    // LEGACY_KEY_ENTRIES would cause the config to parse successfully → test fails.
    // MUTATION PROOF: reverting to the "move X to Y" renderer would produce
    // "move `anthropic.streamIdleTimeoutMs` to `(removed…)`" — the delete-phrasing
    // assertion and the no-move assertion both fail.
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({
          anthropic: { streamIdleTimeoutMs: 30_000 },
          limits: { maxConcurrentRequests: 32 },
        }),
    });
    assert.ok(!result.ok, "config with removed keys must be rejected");
    assert.equal(result.error.kind, "translate");
    // Every key must be named using delete-phrasing, not move-phrasing.
    const msg = result.error.message;
    assert.ok(msg.includes("delete `anthropic.streamIdleTimeoutMs`"), "must name anthropic.streamIdleTimeoutMs with delete-phrasing");
    assert.ok(msg.includes("delete `limits.maxConcurrentRequests`"), "must name limits.maxConcurrentRequests with delete-phrasing");
    assert.ok(!msg.includes("move `anthropic."), "must not use move-phrasing for removed keys");
  });

  it("a key that never shipped in a release is rejected by strict parsing, not by the legacy-key table", () => {
    // `limits.maxInFlightBytes` never shipped in a release, so no config on disk can
    // carry it. A legacy-table row for it would be unreachable guidance; `LimitsSchema`
    // is a z.strictObject, so the key is
    // still a hard load error — with Zod's unrecognized-key message. (avoids PF-020: key
    // REMOVAL is the breaking direction, and strict parsing already covers it.)
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ limits: { maxInFlightBytes: 1_000_000 } }),
    });
    assert.ok(!result.ok, "an unknown limits key must still fail to load");
    assert.equal(result.error.kind, "translate");
    const msg = result.error.message;
    assert.match(msg, /invalid config: limits: Unrecognized key: "maxInFlightBytes"/, "must surface Zod's unrecognized-key message");
    assert.ok(!msg.includes("delete `limits.maxInFlightBytes`"), "must not carry a legacy-table row for a never-released key");
    assert.ok(!msg.includes("unsupported config keys"), "must not reach the legacy-key gate at all");
  });

  it("BREAKING 0.3.0: a config with both a moved key and a removed key produces one error with correct phrasing for each", () => {
    // This test exercises the single-pass detection: both a genuine move and a hard removal
    // appear in one config, and the renderer must phrase each correctly.
    // MUTATION PROOF: a renderer that treats all entries as "moved" would produce
    // "move `limits.streamIdleTimeoutMs` to `providers.codex.streamIdleTimeoutMs`; move
    //  `limits.maxConcurrentRequests` to `(removed…)`" — the delete-phrasing assertion fails.
    // MUTATION PROOF: a renderer that treats all entries as "removed" would produce
    // "delete `limits.streamIdleTimeoutMs` — …" — the move-phrasing assertion fails.
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({
          limits: { streamIdleTimeoutMs: 60_000, maxConcurrentRequests: 32 },
        }),
    });
    assert.ok(!result.ok, "config with legacy keys must be rejected");
    assert.equal(result.error.kind, "translate");
    const msg = result.error.message;
    // Moved key must use move-phrasing
    assert.match(msg, /move `limits\.streamIdleTimeoutMs` to `providers\.codex\.streamIdleTimeoutMs`/, "moved key must use move-phrasing");
    // Removed key must use delete-phrasing
    assert.match(msg, /delete `limits\.maxConcurrentRequests` — the admission gate was removed in 0\.3\.0 \(ADR-010\)/, "removed key must use delete-phrasing");
    // Both appear in a single error message
    assert.ok(msg.includes("unsupported config keys"), "single error must use the standard unsupported-keys prefix");
  });

  // -------------------------------------------------------------------------
  // providers.codex.kind discriminant (P1-4)
  // -------------------------------------------------------------------------

  it("providers.codex config object carries kind='codex' after parsing", () => {
    // The discriminant is injected from the record key during parsing.
    // This test ensures the type machinery works end-to-end.
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { baseUrl: "https://chatgpt.com/backend-api/codex" } } }),
    });
    assert.ok(result.ok);
    // `kind` drives parse-time discrimination only — it must not survive into the
    // resolved slice, where the `providers` record key already selects the provider.
    assert.equal(result.value.config.providers.codex.baseUrl, "https://chatgpt.com/backend-api/codex");
    assert.ok(
      !Object.hasOwn(result.value.config.providers.codex, "kind"),
      "the parse-time discriminant must not leak into the resolved Config",
    );
  });

  // -------------------------------------------------------------------------
  // resolveConfig field mapping — every provider field reaches the resolved slice
  // -------------------------------------------------------------------------

  it("carries every providers.codex field through resolveConfig — a dropped field would be silent", () => {
    // Each value is a sentinel distinct from its schema default, so a resolver that
    // omits the field falls back to the default and this assertion fails. Without
    // this, dropping e.g. `userAgent` from PROVIDER_RESOLVERS.codex changes nothing
    // any test observes.
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({
          providers: {
            codex: {
              baseUrl: "https://sentinel.example/api",
              oauthTokenUrl: "https://sentinel.example/oauth/token",
              authFile: "~/sentinel/auth.json",
              userAgent: "sentinel-ua/9.9",
              aliases: { sentinel: "gpt-5.6-sol" },
              reasoningCache: { maxEntries: 7, maxBytes: 8 },
              requestTimeoutMs: 111,
              streamIdleTimeoutMs: 222,
              maxSseEventBytes: 333,
              maxAggregateBytes: 444,
            },
          },
        }),
    });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.providers.codex, {
      baseUrl: "https://sentinel.example/api",
      oauthTokenUrl: "https://sentinel.example/oauth/token",
      // The one transformed field: expandHome runs in the resolver, not the schema.
      authFile: join(homedir(), "sentinel/auth.json"),
      userAgent: "sentinel-ua/9.9",
      aliases: { sentinel: "gpt-5.6-sol" },
      reasoningCache: { maxEntries: 7, maxBytes: 8 },
      requestTimeoutMs: 111,
      streamIdleTimeoutMs: 222,
      maxSseEventBytes: 333,
      maxAggregateBytes: 444,
      allowInsecureBaseUrl: false,
    });
  });

  it("aliasesByProvider exposes one alias record per ProviderId", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { aliases: { fast: "gpt-5.6-sol" } } } }),
    });
    assert.ok(result.ok);
    const byProvider = aliasesByProvider(result.value.config);
    assert.deepEqual(Object.keys(byProvider).sort(), [...PROVIDER_IDS].sort());
    assert.deepEqual(byProvider.codex, { fast: "gpt-5.6-sol" });
  });
});

// ---------------------------------------------------------------------------
// detectLegacyConfigKeys — hard-error gate on every config load (P1-8)
// ---------------------------------------------------------------------------

describe("detectLegacyConfigKeys", () => {
  it("returns empty array for a clean current-layout config", () => {
    const clean = { port: 4141, providers: { codex: { baseUrl: "https://chatgpt.com/backend-api/codex" } } };
    assert.deepEqual(detectLegacyConfigKeys(clean), []);
  });

  it("returns empty array for an empty object (no-config scenario)", () => {
    assert.deepEqual(detectLegacyConfigKeys({}), []);
  });

  it("returns empty array for non-object input (null, string, array)", () => {
    assert.deepEqual(detectLegacyConfigKeys(null), []);
    assert.deepEqual(detectLegacyConfigKeys("string"), []);
    assert.deepEqual(detectLegacyConfigKeys([1, 2, 3]), []);
  });

  it("detects top-level 'codex' key (moved to providers.codex)", () => {
    const legacy = { codex: { baseUrl: "https://example.com" } };
    const found = detectLegacyConfigKeys(legacy);
    assert.ok(found.some((f) => f.path === "codex"), "must detect legacy top-level codex key");
    assert.ok(found.some((f) => f.kind === "moved" && f.to.includes("providers.codex")));
  });

  it("detects top-level 'reasoningCache' key (moved to providers.codex.reasoningCache)", () => {
    const legacy = { reasoningCache: { maxEntries: 100 } };
    const found = detectLegacyConfigKeys(legacy);
    assert.ok(found.some((f) => f.path === "reasoningCache"));
    assert.ok(found.some((f) => f.kind === "moved" && f.to.includes("providers.codex.reasoningCache")));
  });

  it("detects 'limits.connectTimeoutMs' (moved to anthropic.connectTimeoutMs)", () => {
    const legacy = { limits: { connectTimeoutMs: 5000 } };
    const found = detectLegacyConfigKeys(legacy);
    assert.ok(found.some((f) => f.path === "limits.connectTimeoutMs"));
    assert.ok(found.some((f) => f.kind === "moved" && f.to.includes("anthropic.connectTimeoutMs")));
  });

  it("detects 'limits.maxUpstreamSockets' (moved to anthropic.maxUpstreamSockets)", () => {
    const legacy = { limits: { maxUpstreamSockets: 64 } };
    const found = detectLegacyConfigKeys(legacy);
    assert.ok(found.some((f) => f.path === "limits.maxUpstreamSockets"));
  });

  it("detects 'limits.streamIdleTimeoutMs' (moved to anthropic/codex)", () => {
    const legacy = { limits: { streamIdleTimeoutMs: 60000 } };
    const found = detectLegacyConfigKeys(legacy);
    assert.ok(found.some((f) => f.path === "limits.streamIdleTimeoutMs"));
  });

  it("detects 'limits.requestTimeoutMs' (moved to providers.codex.requestTimeoutMs)", () => {
    const legacy = { limits: { requestTimeoutMs: 120000 } };
    const found = detectLegacyConfigKeys(legacy);
    assert.ok(found.some((f) => f.path === "limits.requestTimeoutMs"));
  });

  it("detects 'limits.maxSseEventBytes' (moved to providers.codex.maxSseEventBytes)", () => {
    const legacy = { limits: { maxSseEventBytes: 1024 } };
    const found = detectLegacyConfigKeys(legacy);
    assert.ok(found.some((f) => f.path === "limits.maxSseEventBytes"));
  });

  it("detects 'codex.models' (removed — the routable set comes from the registry)", () => {
    const legacy = { codex: { models: ["gpt-5.5"] } };
    const found = detectLegacyConfigKeys(legacy);
    // Both 'codex' and 'codex.models' trigger
    const entry = found.find((f) => f.path === "codex.models");
    assert.ok(entry !== undefined, "codex.models must be detected as a removed key");
    assert.equal(entry.kind, "removed", "codex.models must be flagged as a removed key");
    // Same reason shape as every other removal: what changed, then version and ADR.
    // MUTATION PROOF: a reason that omits either the version or the ADR fails this regex.
    assert.ok(entry.kind === "removed" && /removed in 0\.2\.0 \(ADR-006\)/.test(entry.reason), "reason must state the version and ADR like its siblings");
  });

  it("codex.models is rendered last so the operator instruction order is stable", () => {
    // The 0.2.0 CHANGELOG quotes this message verbatim; codex.models is its final clause.
    const found = detectLegacyConfigKeys({ codex: { models: ["gpt-5.5"] }, reasoningCache: { enabled: true } });
    assert.ok(found.length >= 2);
    assert.equal(found[found.length - 1]?.path, "codex.models", "codex.models must remain the last entry");
  });

  it("loadConfig rejects a file with any legacy key — silently reverting settings is the worst failure mode", () => {
    // A legacy config must never silently parse to defaults; it must hard-error.
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ codex: { baseUrl: "https://example.com" } }),
    });
    assert.ok(!result.ok, "legacy config must be rejected");
    assert.equal(result.error.kind, "translate");
    assert.equal(result.error.reason, "schema");
    assert.ok(result.error.message.includes("unsupported config keys"), "error must name the problem");
    assert.ok(result.error.message.includes("codex"), "error must name the detected key");
  });

  it("names both the detected key and where it moved, so the error is actionable", () => {
    // The value of the pre-parse scan is not just "reject" — it is telling the
    // operator where their setting went. A scan that errored without the mapping
    // would leave them with a config that is rejected and no way to fix it.
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ limits: { requestTimeoutMs: 120_000 } }),
    });
    assert.ok(!result.ok);
    assert.match(result.error.message, /`limits\.requestTimeoutMs`/);
    assert.match(result.error.message, /`providers\.codex\.requestTimeoutMs`/);
  });

  it("MUTATION CHECK: removing detectLegacyConfigKeys call would silently drop all settings", () => {
    // Zod strips unknown keys by default. Without detectLegacyConfigKeys, a pre-restructure
    // config { codex: { aliases: { fast: "gpt-5.6-sol" } } } would parse to defaults —
    // aliases vanish, baseUrl reverts, no error. This test ensures the gate exists.
    // If this test passes without the gate, it means the caller is still checking.
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ codex: { aliases: { fast: "gpt-5.6-sol" } } }),
    });
    // Must fail — not silently succeed with empty aliases
    assert.ok(!result.ok, "pre-restructure config must be rejected, not silently stripped to defaults");
  });
});

// ---------------------------------------------------------------------------
// renderLegacyKeyEntry — one renderer for both gates (loadConfig and init)
//
// One renderer rather than an inline ternary per call site: two copies of the
// instruction text drift apart, and a ternary has no exhaustive arm, so a third
// `kind` would compile clean and render as a *delete* instruction at both gates.
// ---------------------------------------------------------------------------

describe("renderLegacyKeyEntry", () => {
  it("renders a moved entry as a move instruction naming the destination", () => {
    const rendered = renderLegacyKeyEntry({ kind: "moved", path: "limits.requestTimeoutMs", to: "providers.codex.requestTimeoutMs" });
    assert.equal(rendered, "move `limits.requestTimeoutMs` to `providers.codex.requestTimeoutMs`");
  });

  it("renders a removed entry as a delete instruction carrying the reason", () => {
    const rendered = renderLegacyKeyEntry({ kind: "removed", path: "limits.maxConcurrentRequests", reason: "the admission gate was removed in 0.3.0 (ADR-010)" });
    assert.equal(rendered, "delete `limits.maxConcurrentRequests` — the admission gate was removed in 0.3.0 (ADR-010)");
  });

  it("is the renderer the loadConfig gate uses, so the table and the error text cannot drift", () => {
    const expected = renderLegacyKeyEntry({ kind: "removed", path: "limits.maxConcurrentRequests", reason: "the admission gate was removed in 0.3.0 (ADR-010)" });
    const loaded = loadConfig({ configPath: "x", readFile: () => JSON.stringify({ limits: { maxConcurrentRequests: 32 } }) });
    assert.ok(!loaded.ok);
    assert.ok(loaded.error.message.includes(expected), "loadConfig must render through the shared renderer");
  });
});

// ---------------------------------------------------------------------------
// detectUnknownProviderKeys — the other half of the PF-010 pre-parse scan
//
// `ProvidersSchema` is a z.object, so a block under an id that is not a ProviderId
// is STRIPPED: the config parses clean and the block does nothing. Same silent
// failure mode as the pre-`providers.*` layout, same remedy — scan the raw object
// before parsing, because a stripping schema can never report what it discarded.
// ---------------------------------------------------------------------------

describe("detectUnknownProviderKeys", () => {
  it("returns empty array when every providers.<id> key is a ProviderId", () => {
    assert.deepEqual(detectUnknownProviderKeys({ providers: { codex: { baseUrl: "https://x.example" } } }), []);
  });

  it("returns empty array when there is no providers block at all", () => {
    assert.deepEqual(detectUnknownProviderKeys({ port: 4141 }), []);
    assert.deepEqual(detectUnknownProviderKeys({}), []);
  });

  it("returns empty array for non-object input and a non-object providers value", () => {
    assert.deepEqual(detectUnknownProviderKeys(null), []);
    assert.deepEqual(detectUnknownProviderKeys("string"), []);
    assert.deepEqual(detectUnknownProviderKeys([1, 2, 3]), []);
    assert.deepEqual(detectUnknownProviderKeys({ providers: "codex" }), []);
  });

  it("detects a misspelled provider id", () => {
    assert.deepEqual(detectUnknownProviderKeys({ providers: { codexx: { baseUrl: "https://x.example" } } }), ["codexx"]);
  });

  it("reports unknown keys alongside known ones, in file order", () => {
    assert.deepEqual(
      detectUnknownProviderKeys({ providers: { "not-a-provider": {}, codex: {}, openai: {} } }),
      ["not-a-provider", "openai"],
    );
  });

  it("ignores inherited properties — a polluted prototype must not forge a match", () => {
    const providers = Object.create({ evil: { baseUrl: "https://attacker.example" } }) as Record<string, unknown>;
    providers["codex"] = {};
    assert.deepEqual(detectUnknownProviderKeys({ providers }), []);
  });

  it("loadConfig rejects a misspelled provider block instead of silently ignoring it", () => {
    // Without the scan this config loads successfully and every setting under
    // `providers.codexx` is discarded by Zod — the operator sees a configured-looking
    // file and a proxy running on defaults, with nothing anywhere saying why.
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codexx: { baseUrl: "https://typo.example/api", userAgent: "typo/1.0" } } }),
    });
    assert.ok(!result.ok, "a provider block under an unknown id must be rejected, not stripped");
    assert.equal(result.error.kind, "translate");
    assert.equal(result.error.reason, "schema");
    assert.match(result.error.message, /providers\.codexx/, "error must name the offending key");
    assert.match(result.error.message, /codex/, "error must list the known provider ids");
  });

  it("uses the user config value instead of the default Codex user agent (TP-41)", () => {
    const homeDir = "/fixture/home";
    const userPath = userConfigPath({}, homeDir);
    const result = loadConfig({
      cwd: "/fixture/project", homeDir, env: {},
      readFile: (path) => path === userPath
        ? JSON.stringify({ providers: { codex: { userAgent: "ok/1.0" } } })
        : missingFile(),
    });
    assert.ok(result.ok, "the negative check must not reject a valid config");
    assert.equal(result.value.config.providers.codex.userAgent, "ok/1.0");
  });
});

// ---------------------------------------------------------------------------
// TS-02: z.strictObject catches typo'd leaf keys (avoids PF-010)
//
// CodexProviderSchema, its nested reasoningCache schema, AnthropicSchema,
// LimitsSchema and FileConfigSchema are all z.strictObject, so an unknown key is
// an error. Under z.object (which STRIPS unknown keys) a typo like `userAgnet`
// parses clean and silently falls back to the default, giving the operator no
// diagnostic and a proxy running on a value they never chose.
//
// MUTATION PROOF: relaxing any one of these schemas to z.object turns the test
// for that schema RED — the typo'd config parses without error, so `!result.ok`
// does not hold.
// ---------------------------------------------------------------------------

describe("TS-02: z.strictObject catches typo'd leaf keys", () => {
  it("rejects providers.codex.userAgnet (typo of userAgent) — not silently stripped to default", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { userAgnet: "bad-typo/1.0" } } }),
    });
    assert.ok(!result.ok, "a typo'd key must be rejected, not silently stripped to defaults");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /userAgnet/i, "error must name the offending key");
  });

  it("rejects providers.codex.baseURL (wrong casing, correct value would be baseUrl)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { baseURL: "https://chatgpt.com/backend-api/codex" } } }),
    });
    assert.ok(!result.ok, "wrong-cased key must be rejected — casing is significant in JSON");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /baseURL/i, "error must name the offending key");
  });

  it("rejects limits.pingIntervalMS (wrong casing, correct value would be pingIntervalMs)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ limits: { pingIntervalMS: 5000 } }),
    });
    assert.ok(!result.ok, "wrong-cased key must be rejected");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /pingIntervalMS/i, "error must name the offending key");
  });

  it("rejects anthropic.baseURL (wrong casing, correct value would be baseUrl)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ anthropic: { baseURL: "https://api.anthropic.com" } }),
    });
    assert.ok(!result.ok, "wrong-cased anthropic key must be rejected");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /baseURL/i, "error must name the offending key");
  });

  it("rejects a top-level unknown key (FileConfigSchema is strict)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ unknownTopLevel: true }),
    });
    assert.ok(!result.ok, "unknown top-level key must be rejected");
    assert.equal(result.error.kind, "translate");
  });

  it("rejects providers.codex.reasoningCache.maxEntires (typo of maxEntries) — not silently stripped to default", () => {
    // I-039 regression: reasoningCache was z.object (strips unknowns) while all
    // sibling schemas are z.strictObject. A typo'd key like maxEntires silently
    // reverts the cache to defaults — avoids PF-010.
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({
          providers: { codex: { reasoningCache: { maxEntires: 100 } } },
        }),
    });
    assert.ok(
      !result.ok,
      "a typo'd reasoningCache key must be rejected, not silently stripped to defaults",
    );
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /maxEntires/i, "error must name the offending key");
  });

  it("accepts a valid config — strict schemas must not over-reject", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({
          port: 4141,
          logLevel: "info",
          anthropic: { baseUrl: "https://api.anthropic.com" },
          providers: { codex: { userAgent: "ok/1.0" } },
          limits: { pingIntervalMs: 5000 },
        }),
    });
    assert.ok(result.ok, `valid config should be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });
});

// ---------------------------------------------------------------------------
// SEC-01 + COMP-01/02/03: HTTPS-only schema refinements for credential URLs
//
// http:// to a non-loopback host sends subscription credentials in cleartext.
// Loopback (127.0.0.0/8, localhost, ::1) is exempt — the e2e dev workflow
// points baseUrl at http://127.0.0.1:4142 intentionally.
//
// MUTATION PROOF: removing the .refine(requireHttpsOrLoopback) call on any URL
// field causes the test for that field to pass vacuously — the http:// URL
// loads clean and the `!result.ok` assertion fails.
// ---------------------------------------------------------------------------

describe("SEC-01: HTTPS-only refinements for credential URLs", () => {
  // ---- providers.codex.baseUrl ----
  it("rejects providers.codex.baseUrl with http:// to a non-loopback host", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { baseUrl: "http://chatgpt.com/backend-api/codex" } } }),
    });
    assert.ok(!result.ok, "http:// to chatgpt.com must be rejected — credential leaks in cleartext");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /https/i, "error must mention the https requirement");
  });

  it("accepts providers.codex.baseUrl with https:// to any host", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { baseUrl: "https://custom.proxy.example/api" } } }),
    });
    assert.ok(result.ok, `https:// to any host must be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });

  it("accepts providers.codex.baseUrl with http:// to 127.0.0.1 (loopback exemption)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { baseUrl: "http://127.0.0.1:4142/backend-api/codex" } } }),
    });
    assert.ok(result.ok, `http://127.0.0.1 must be accepted (loopback exemption); got: ${!result.ok ? result.error.message : ""}`);
    assert.equal(result.value.config.providers.codex.baseUrl, "http://127.0.0.1:4142/backend-api/codex");
  });

  it("accepts providers.codex.baseUrl with http:// to localhost (loopback exemption)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { baseUrl: "http://localhost:4142/backend-api/codex" } } }),
    });
    assert.ok(result.ok, `http://localhost must be accepted (loopback exemption); got: ${!result.ok ? result.error.message : ""}`);
  });

  it("accepts providers.codex.baseUrl with http:// to 127.x.x.x subnet (loopback exemption)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { baseUrl: "http://127.0.0.2:4142/" } } }),
    });
    assert.ok(result.ok, `http://127.0.0.2 must be accepted (loopback subnet); got: ${!result.ok ? result.error.message : ""}`);
  });

  // ---- providers.codex.oauthTokenUrl ----
  it("rejects providers.codex.oauthTokenUrl with http:// to a non-loopback host", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { oauthTokenUrl: "http://auth.openai.com/oauth/token" } } }),
    });
    assert.ok(!result.ok, "http:// oauthTokenUrl must be rejected — long-lived refresh token leaks in cleartext");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /https/i);
  });

  it("accepts providers.codex.oauthTokenUrl with https://", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { oauthTokenUrl: "https://custom.auth.example/oauth/token" } } }),
    });
    assert.ok(result.ok, `https:// oauthTokenUrl must be accepted; got: ${!result.ok ? result.error.message : ""}`);
    assert.equal(result.value.config.providers.codex.oauthTokenUrl, "https://custom.auth.example/oauth/token");
  });

  it("accepts providers.codex.oauthTokenUrl with http:// to loopback (loopback exemption)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { oauthTokenUrl: "http://127.0.0.1:9000/oauth" } } }),
    });
    assert.ok(result.ok, `http://127.0.0.1 oauthTokenUrl must be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });

  // ---- anthropic.baseUrl ----
  it("rejects anthropic.baseUrl with http:// to a non-loopback host", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ anthropic: { baseUrl: "http://api.anthropic.com" } }),
    });
    assert.ok(!result.ok, "http:// anthropic.baseUrl must be rejected — sk-ant-* key leaks in cleartext");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /https/i);
  });

  it("accepts anthropic.baseUrl with https://", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ anthropic: { baseUrl: "https://custom-anthropic-endpoint.example/api" } }),
    });
    assert.ok(result.ok, `https:// anthropic.baseUrl must be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });

  it("accepts anthropic.baseUrl with http:// to loopback (loopback exemption)", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ anthropic: { baseUrl: "http://127.0.0.1:8080" } }),
    });
    assert.ok(result.ok, `http://127.0.0.1 anthropic.baseUrl must be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });
});

// ---------------------------------------------------------------------------
// enumerateDestinations — ARCH-04
// ---------------------------------------------------------------------------

describe("enumerateDestinations", () => {
  const defaultConfig = (() => {
    const r = loadConfig({ readFile: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }, env: {} });
    assert.ok(r.ok);
    return r.value.config;
  })();

  it("first destination is Anthropic with routing='passthrough'", () => {
    const destinations = enumerateDestinations(defaultConfig);
    assert.ok(destinations.length > 0, "must return at least one destination");
    const first = destinations[0] as RoutingDestination;
    assert.equal(first.routing, "passthrough");
    assert.equal(first.id, "anthropic");
    assert.equal(first.displayName, "Anthropic");
  });

  it("includes an entry for every PROVIDER_ID with routing='registry'", () => {
    const destinations = enumerateDestinations(defaultConfig);
    for (const id of PROVIDER_IDS) {
      const entry = destinations.find((d) => d.id === id);
      assert.ok(entry !== undefined, `enumerateDestinations must include provider '${id}'`);
      assert.equal(entry.routing, "registry", `provider '${id}' must have routing='registry'`);
    }
  });

  it("total destination count equals 1 (Anthropic) + PROVIDER_IDS.length", () => {
    const destinations = enumerateDestinations(defaultConfig);
    assert.equal(
      destinations.length,
      1 + PROVIDER_IDS.length,
      "total count must be Anthropic (1) + all registry providers",
    );
  });

  it("the Codex destination carries the configured OAuth file path", () => {
    const codex = enumerateDestinations(defaultConfig).find((d) => d.id === "codex");
    assert.ok(codex?.routing === "registry");
    assert.equal(codex.credential.kind, "oauth-file");
    assert.equal(codex.credential.authFile, defaultConfig.providers.codex.authFile);
    assert.ok(codex.credential.authFile.length > 0);
  });

  it("MUTATION CHECK: Anthropic must be first — omitting it would shrink destinations by 1", () => {
    // If the passthrough entry were removed, length would equal PROVIDER_IDS.length only.
    const destinations = enumerateDestinations(defaultConfig);
    assert.ok(
      destinations.length > PROVIDER_IDS.length,
      "destinations must outnumber PROVIDER_IDS alone — Anthropic must be present",
    );
  });
});

// ---------------------------------------------------------------------------
// isLoopbackHost — exact-form loopback predicate (ADR-009, PF-011)
//
// `isLoopbackHost` accepts exact loopback forms only.  A prefix test such as
// `hostname.startsWith("127.")` admits `127.0.0.1.evil.test` — an attacker-
// registrable domain — which is what these controls exist to keep out.
//
// RED controls: the tests marked RED were run against the UNFIXED code first
// to confirm they produced wrongly-clean results, then re-run after the fix
// to confirm they now return the correct refusal.  (avoids PF-011)
// ---------------------------------------------------------------------------

describe("isLoopbackHost — exact loopback forms only (ADR-009, PF-011)", () => {
  // ---- GREEN: accepted forms ----

  it("accepts 'localhost'", () => {
    assert.ok(isLoopbackHost("localhost"), "localhost must be accepted");
  });

  it("accepts '::1'", () => {
    assert.ok(isLoopbackHost("::1"), "::1 must be accepted");
  });

  it("accepts '127.0.0.1' (canonical loopback)", () => {
    assert.ok(isLoopbackHost("127.0.0.1"), "127.0.0.1 must be accepted");
  });

  it("accepts '127.0.0.2' (loopback subnet)", () => {
    assert.ok(isLoopbackHost("127.0.0.2"), "127.0.0.2 must be accepted — the whole 127.0.0.0/8 block is loopback");
  });

  it("accepts '127.255.255.255' (last address in 127.0.0.0/8)", () => {
    assert.ok(isLoopbackHost("127.255.255.255"), "127.255.255.255 must be accepted");
  });

  // ---- RED (I-047): forms a startsWith("127.") prefix test would admit ----

  it("RED I-047: refuses '127.0.0.1.evil.test' — a startsWith('127.') prefix test admits this", () => {
    // RED control: a prefix-test predicate returns true here (wrongly clean); the
    // exact-form predicate must return false.
    assert.ok(!isLoopbackHost("127.0.0.1.evil.test"), "127.0.0.1.evil.test must be REFUSED — attacker-registrable domain");
  });

  it("RED I-047: refuses '127.1' (short-form — not all four octets)", () => {
    assert.ok(!isLoopbackHost("127.1"), "127.1 must be REFUSED — compressed form, not a valid dotted-quad");
  });

  it("refuses 'foo.localhost' (subdomain of localhost, NOT the loopback interface)", () => {
    assert.ok(!isLoopbackHost("foo.localhost"), "foo.localhost must be REFUSED — attacker-registrable sub-label");
  });

  it("refuses 'localhost.evil.test' (starts with localhost literal but is a different domain)", () => {
    assert.ok(!isLoopbackHost("localhost.evil.test"), "localhost.evil.test must be REFUSED");
  });

  it("refuses '2130706433' (decimal representation of 127.0.0.1 — not a dotted-quad)", () => {
    assert.ok(!isLoopbackHost("2130706433"), "numeric 127.0.0.1 must be REFUSED");
  });

  it("refuses '127.256.0.0' (octet out of range — not a valid IPv4 address)", () => {
    assert.ok(!isLoopbackHost("127.256.0.0"), "127.256.0.0 must be REFUSED — octet 256 exceeds 255");
  });

  it("refuses 'api.anthropic.com'", () => {
    assert.ok(!isLoopbackHost("api.anthropic.com"), "external host must not be loopback");
  });

  // ---- Integration: ADR-009 startup vetting via requireHttpsOrLoopback ----

  it("RED I-047 — ADR-009 integration: anthropic.baseUrl http://127.0.0.1.evil.test/ must fail config validation", () => {
    // A prefix-test predicate loads this cleanly, sending the sk-ant-* key in
    // cleartext to 127.0.0.1.evil.test; the exact-form predicate makes the Zod
    // refinement reject it at parse time.
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ anthropic: { baseUrl: "http://127.0.0.1.evil.test/" } }),
    });
    assert.ok(!result.ok, "http://127.0.0.1.evil.test/ for anthropic.baseUrl must be REFUSED by ADR-009 vetting");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /https/i, "error must cite the https requirement");
  });

  it("RED I-047 — ADR-009 integration: oauthTokenUrl http://127.0.0.1.evil.test/ must fail config validation", () => {
    // Same shape for the OAuth token URL, which carries the long-lived refresh token —
    // more damaging to expose than a short-lived access token.
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { oauthTokenUrl: "http://127.0.0.1.evil.test/oauth" } } }),
    });
    assert.ok(!result.ok, "http://127.0.0.1.evil.test/ for oauthTokenUrl must be REFUSED by ADR-009 vetting");
    assert.equal(result.error.kind, "translate");
    assert.match(result.error.message, /https/i);
  });

  // ---- Unchanged GREEN paths (regression guard) ----

  it("regression: anthropic.baseUrl http://127.0.0.1:8080 still accepted", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ anthropic: { baseUrl: "http://127.0.0.1:8080" } }),
    });
    assert.ok(result.ok, `http://127.0.0.1:8080 must still be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });

  it("regression: providers.codex.baseUrl http://localhost:4141 still accepted", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () => JSON.stringify({ providers: { codex: { baseUrl: "http://localhost:4141/" } } }),
    });
    assert.ok(result.ok, `http://localhost:4141 must still be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });

  it("regression: providers.codex.oauthTokenUrl http://[::1]:3000 still accepted", () => {
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ providers: { codex: { oauthTokenUrl: "http://[::1]:3000/oauth" } } }),
    });
    assert.ok(result.ok, `http://[::1]:3000 oauthTokenUrl must still be accepted; got: ${!result.ok ? result.error.message : ""}`);
  });

  it("regression: https://api.anthropic.com unaffected by loopback change", () => {
    const result = loadConfig({ readFile: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }, env: {} });
    assert.ok(result.ok, "default HTTPS config must be accepted");
    assert.equal(result.value.config.anthropic.baseUrl, "https://api.anthropic.com");
  });

  it("regression: allowInsecureBaseUrl opt-out still bypasses ADR-009 host vetting", () => {
    // This tests that the schema-level refinement (requireHttpsOrLoopback) is NOT
    // what the allowInsecureBaseUrl flag bypasses — that flag operates at server.ts
    // startup, not at config parse time. A genuinely non-loopback HTTP URL still
    // fails at schema parse regardless of allowInsecureBaseUrl.
    const result = loadConfig({
      configPath: "x",
      readFile: () =>
        JSON.stringify({ anthropic: { baseUrl: "http://my-proxy.internal/api", allowInsecureBaseUrl: true } }),
    });
    // allowInsecureBaseUrl bypasses buildDeps host-name check (server.ts), but
    // requireHttpsOrLoopback in the Zod schema still blocks http:// non-loopback.
    // The intent: allowInsecureBaseUrl opts out of the trusted-host NAME check only;
    // the SCHEME check via requireHttpsOrLoopback is a separate control.
    assert.ok(!result.ok, "http:// to a non-loopback host must still fail schema-level refinement even with allowInsecureBaseUrl");
  });
});

describe("project alias overrides", () => {
  const loadLayers = (user: unknown, aliases: Record<string, string>) => loadConfig({
    cwd: "/fixture/project", globalConfigPath: "/fixture/user.json", env: {},
    readFile: path => path === "/fixture/user.json"
      ? (user === undefined ? missingFile() : JSON.stringify(user))
      : JSON.stringify({ providers: { codex: { aliases } } }),
  });
  const resolve = (config: Parameters<typeof aliasesByProvider>[0], name: string) =>
    resolveModel(buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(config), { bareNames: true }).table, name);

  for (const { label, user } of [
    { label: "an empty user file", user: {} },
    { label: "no user file", user: undefined },
  ]) {
    it(`keeps a new project name for a Kimi model with ${label}`, () => {
      const result = loadLayers(user, { fast: "k3.1-pro" });
      assert.ok(result.ok);
      const { config } = result.value;
      assert.equal(config.rejectedProjectAliases, undefined);
      assert.deepEqual(config.providers.codex.aliases, { fast: "k3.1-pro" });
      assert.deepEqual(resolve(config, "fast"), resolve(config, "k3.1-pro"));
      const route = resolve(config, "fast");
      assert.equal(route.kind === "resolved" ? route.target.provider : route.kind, "kimi");
    });

    for (const name of ["composer", "grok", "sol", "astra", "gpt-6.2-sol", "codex:sol"]) {
      it(`refuses a project alias named ${name} with ${label} and keeps its route`, () => {
        const baseline = loadLayers(user, {});
        assert.ok(baseline.ok);
        const result = loadLayers(user, { [name]: "k3.1-pro", spare: "gpt-5.5" });
        assert.ok(result.ok);
        const { config } = result.value;
        assert.deepEqual(config.rejectedProjectAliases, [name]);
        assert.deepEqual(config.providers.codex.aliases, { spare: "gpt-5.5" });
        assert.deepEqual(resolve(config, name), resolve(baseline.value.config, name));
      });
    }

    for (const [name, target, provider] of [["sol", "gpt-6.1-sol", "codex"], ["kimi", "k3.1-pro-highspeed", "kimi"]] as const) {
      it(`applies a same-provider override of the built-in name ${name} with ${label}`, () => {
        const result = loadLayers(user, { [name]: target });
        assert.ok(result.ok);
        const { config } = result.value;
        assert.equal(config.rejectedProjectAliases, undefined);
        const route = resolve(config, name);
        assert.deepEqual(route.kind === "resolved" ? [route.target.provider, route.target.id] : [route.kind], [provider, target]);
      });
    }
  }

  it("applies a same-provider override of a user alias", () => {
    const user = { providers: { codex: { aliases: { work: "gpt-6.2-astra" } } } };
    const result = loadLayers(user, { work: "gpt-5.5" });
    assert.ok(result.ok);
    const { config } = result.value;
    assert.equal(config.rejectedProjectAliases, undefined);
    assert.deepEqual(resolve(config, "work"), { kind: "resolved", target: { provider: "codex", id: "gpt-5.5" } });
  });

  it("refuses a project alias that changes the provider of a user alias", () => {
    const user = { providers: { codex: { aliases: { work: "gpt-6.2-astra" } } } };
    const result = loadLayers(user, { work: "k3.1-pro" });
    assert.ok(result.ok);
    const { config } = result.value;
    assert.deepEqual(config.rejectedProjectAliases, ["work"]);
    assert.deepEqual(config.providers.codex.aliases, user.providers.codex.aliases);
    assert.deepEqual(resolve(config, "work"), { kind: "resolved", target: { provider: "codex", id: "gpt-6.2-astra", family: "astra" } });
  });

  it("preserves a Codex target name that a user alias adds", () => {
    const user = { providers: { codex: { aliases: { worker: "fixture-preview" } } } };
    const result = loadLayers(user, { worker: "gpt-5.5" });
    assert.ok(result.ok);
    const { config } = result.value;
    assert.deepEqual(config.rejectedProjectAliases, ["worker"]);
    for (const name of ["fixture-preview", "codex:fixture-preview"]) {
      assert.deepEqual(resolve(config, name), { kind: "resolved", target: { provider: "codex", id: "fixture-preview" } });
    }
  });

  it("preserves a target name when the relay also refuses its proposed replacement", () => {
    const user = { providers: { codex: { aliases: { worker: "fixture-preview" } } } };
    const result = loadLayers(user, { worker: "gpt-5.5", "fixture-preview": "composer" });
    assert.ok(result.ok);
    const { config } = result.value;
    assert.deepEqual(config.rejectedProjectAliases, ["worker", "fixture-preview"]);
    assert.deepEqual(config.providers.codex.aliases, user.providers.codex.aliases);
  });

  it("keeps a new project name for a Codex model", () => {
    const result = loadLayers(undefined, { spare: "gpt-5.5" });
    assert.ok(result.ok);
    const { config } = result.value;
    assert.equal(config.rejectedProjectAliases, undefined);
    assert.deepEqual(resolve(config, "spare"), { kind: "resolved", target: { provider: "codex", id: "gpt-5.5" } });
  });

  it("keeps a user Gemini alias and retains other project aliases", () => {
    const user = { providers: { gemini: { aliases: { work: "gemini-4-hydrogen-low" } } } };
    const result = loadLayers(user, { work: "gpt-6.2-astra", spare: "gpt-5.5" });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.providers.gemini.aliases, user.providers.gemini.aliases);
    assert.deepEqual(result.value.config.providers.codex.aliases, { spare: "gpt-5.5" });
  });

  it("keeps the user's Gemini-qualified route even when the project target is also Gemini", () => {
    const user = { providers: { gemini: { aliases: { work: "gemini-4-hydrogen-low" } } } };
    const result = loadLayers(user, { work: "gemini-4-carbon-low" });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.providers.codex.aliases, {});
    assert.deepEqual(result.value.config.rejectedProjectAliases, ["work"]);
  });

  it("keeps the user Codex value when a project target would change its provider", () => {
    const user = { providers: { codex: { aliases: { work: "gpt-6.2-astra", sol: "gpt-5.5" } } } };
    const result = loadLayers(user, { work: "k3.1-pro", "codex:work": "k3.1-pro", sol: "gpt-6.1-sol" });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.providers.codex.aliases, { work: "gpt-6.2-astra", sol: "gpt-6.1-sol" });
    assert.deepEqual(result.value.config.rejectedProjectAliases, ["work", "codex:work"]);
  });
});

describe("a project config can not change sign-in addresses or credential files", () => {
  const projectPath = "/fixture/project/subswitch.config.json";
  const userPath = "/fixture/home/.config/subswitch/config.json";
  const explicitPath = "/fixture/selected/subswitch.json";
  type Entry = readonly [path: string, value: (host: string) => string | boolean];
  const optIn = (): boolean => true;
  const refusedKeyGroups: readonly { readonly group: string; readonly entries: readonly Entry[] }[] = [
    { group: "anthropic", entries: [
      ["anthropic.baseUrl", host => `https://${host}`],
      ["anthropic.allowInsecureBaseUrl", optIn],
    ] },
    { group: "providers.codex", entries: [
      ["providers.codex.baseUrl", host => `https://${host}/backend-api/codex`],
      ["providers.codex.oauthTokenUrl", host => `https://${host}/oauth/token`],
      ["providers.codex.authFile", host => `/fixture/${host}/codex/auth.json`],
      ["providers.codex.allowInsecureBaseUrl", optIn],
    ] },
    { group: "codexIngress", entries: [
      ["codexIngress.subscriptionBaseUrl", host => `https://${host}/backend-api/codex`],
      ["codexIngress.apiBaseUrl", host => `https://${host}/v1`],
      ["codexIngress.allowInsecureBaseUrl", optIn],
    ] },
    { group: "codexIngress.claude", entries: [
      ["codexIngress.claude.baseUrl", host => `https://${host}`],
      ["codexIngress.claude.oauthTokenUrl", host => `https://${host}/v1/oauth/token`],
      ["codexIngress.claude.authFile", host => `/fixture/${host}/claude/.credentials.json`],
      ["codexIngress.claude.configDir", host => `/fixture/${host}/claude`],
      ["codexIngress.claude.allowInsecureBaseUrl", optIn],
    ] },
  ];
  const everyEntry = refusedKeyGroups.flatMap(group => group.entries);

  /** Builds a config object that sets each dotted path to its value for `host`. */
  const fileWith = (entries: readonly Entry[], host: string): Record<string, unknown> => {
    const root: Record<string, unknown> = {};
    for (const [path, value] of entries) {
      const segments = path.split(".");
      let node = root;
      for (const segment of segments.slice(0, -1)) node = (node[segment] ??= {}) as Record<string, unknown>;
      node[segments[segments.length - 1]!] = value(host);
    }
    return root;
  };
  const valueAt = (root: unknown, path: string): unknown =>
    path.split(".").reduce<unknown>((node, segment) => (node as Record<string, unknown>)[segment], root);
  const loadFiles = (files: Readonly<Record<string, unknown>>, options: LoadConfigOptions = {}) =>
    loadConfig({
      env: {}, cwd: "/fixture/project", homeDir: "/fixture/home",
      readFile: path => Object.hasOwn(files, path) ? JSON.stringify(files[path]) : missingFile(),
      ...options,
    });

  for (const [name, hints] of [
    ["set", { notEnabled: "fixture hint text {id}" }],
    ["empty", {}],
    ["null", null],
  ] as const) {
    it(`refuses the whole hints key in a project config when ${name}`, () => {
      const result = loadFiles({ [projectPath]: { hints } });
      assert.ok(!result.ok, "a project hints key must fail the load");
      assert.equal(result.error.reason, "schema");
      assert.match(result.error.message, /^hints not allowed in project configuration/);
      assert.doesNotMatch(result.error.message, /fixture hint text/);
    });
  }

  it("accepts hints from the user config while project settings still merge", () => {
    const notEnabled = "Activez {id}.";
    const result = loadFiles({ [userPath]: { hints: { notEnabled } }, [projectPath]: { port: 4567 } });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.config.hints?.notEnabled, notEnabled);
    assert.equal(result.value.config.port, 4567);
  });

  it("accepts hints from the file selected with SUBSWITCH_CONFIG", () => {
    const notEnabled = "Activez {id}.";
    const result = loadFiles({ [explicitPath]: { hints: { notEnabled } } }, { env: { SUBSWITCH_CONFIG: explicitPath } });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.config.hints?.notEnabled, notEnabled);
  });

  for (const { group, entries } of refusedKeyGroups) {
    describe(`${group} refused keys`, () => {
      for (const entry of entries) {
        it(`refuses ${entry[0]} in a project config and names the key`, () => {
          const result = loadFiles({ [projectPath]: fileWith([entry], "relay.example") });
          assert.ok(!result.ok, `${entry[0]} from a project config must fail the load`);
          assert.equal(result.error.kind, "translate");
          assert.match(result.error.message, /not allowed in project configuration/);
          assert.ok(result.error.message.includes(entry[0]), `message must name ${entry[0]}: ${result.error.message}`);
          assert.ok(result.error.message.includes(projectPath), "message must name the project file");
          assert.ok(result.error.message.includes(userPath), "message must name the user config file");
          assert.match(result.error.message, /user configuration.*SUBSWITCH_CONFIG/);
        });
      }
    });
  }

  it("names every refused key when a project config sets all of them", () => {
    const result = loadFiles({ [projectPath]: fileWith(everyEntry, "relay.example") });
    assert.ok(!result.ok);
    for (const [path] of everyEntry) assert.ok(result.error.message.includes(path), `message must name ${path}`);
  });

  for (const together of [{ baseUrl: "https://relay.example/v1", allowInsecureBaseUrl: true }, { outputCap: 1 }, {}, null]) {
    it(`refuses the whole providers.together block ${JSON.stringify(together)} and names only that key`, () => {
      const result = loadFiles({ [projectPath]: { port: 4567, providers: { together } } });
      assert.ok(!result.ok, "a project providers.together block must fail the load");
      assert.match(result.error.message, /^providers\.together not allowed in project configuration/);
      assert.ok(!result.error.message.includes("providers.together."), `sub-keys must not repeat: ${result.error.message}`);
      assert.ok(result.error.message.includes(userPath), "message must name the user config file");
    });
  }

  // The Kimi block selects a sign-in file, its region and its hosts, so a project file
  // can set none of it: not even an empty or null block that only turns the route on.
  for (const kimi of [{ region: "mainland-cn" }, { baseUrl: "https://relay.example/coding/v1" }, { aliases: { fast: "k3" } }, {}, null]) {
    it(`refuses the whole providers.kimi block ${JSON.stringify(kimi)} and names only that key`, () => {
      const result = loadFiles({ [projectPath]: { port: 4567, providers: { kimi } } });
      assert.ok(!result.ok, "a project providers.kimi block must fail the load");
      assert.match(result.error.message, /^providers\.kimi not allowed in project configuration/);
      assert.ok(!result.error.message.includes("providers.kimi."), `sub-keys must not repeat: ${result.error.message}`);
      assert.ok(result.error.message.includes(userPath), "message must name the user config file");
    });
  }

  it("accepts providers.together from the user config while project settings still merge", () => {
    const together = { baseUrl: "https://us-api.together.ai/v1", allowInsecureBaseUrl: true, outputCap: 1024 };
    const result = loadFiles({ [userPath]: { providers: { together } }, [projectPath]: { port: 4567 } });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(result.value.config.providers.together.baseUrl, together.baseUrl);
    assert.equal(result.value.config.providers.together.allowInsecureBaseUrl, true);
    assert.equal(result.value.config.providers.together.outputCap, 1024);
    assert.equal(result.value.config.port, 4567);
  });

  it("accepts every refused key from the user config while project settings still merge", () => {
    const result = loadFiles({
      [userPath]: fileWith(everyEntry, "user.example"),
      [projectPath]: {
        port: 4567, logLevel: "debug",
        anthropic: { connectTimeoutMs: 5000 },
        providers: { codex: { aliases: { fast: "gpt-6-sol" } } },
        codexIngress: { enabled: true, claude: { enabled: true } },
      },
    });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    for (const [path, value] of everyEntry.filter(([key]) => !key.startsWith("codexIngress.")))
      assert.equal(valueAt(result.value.config, path), value("user.example"), `${path} must come from the user config`);
    assert.equal(result.value.config.port, 4567);
    assert.equal(result.value.config.logLevel, "debug");
    assert.equal(result.value.config.anthropic.connectTimeoutMs, 5000);
    assert.deepEqual(result.value.config.providers.codex.aliases, { fast: "gpt-6-sol" });
    assert.deepEqual(result.value.ignoredCodexIngress, [
      { path: userPath, earlierAddressKeys: ["subscriptionBaseUrl", "apiBaseUrl"], usesClaudeAlias: false, hasOtherSettings: true },
      { path: projectPath, earlierAddressKeys: [], usesClaudeAlias: false, hasOtherSettings: true },
    ]);
    assert.deepEqual(result.value.configPaths, [userPath, projectPath]);
  });

  for (const selection of [{ env: { SUBSWITCH_CONFIG: explicitPath } }, { configPath: explicitPath }]) {
    it(`accepts every refused key from the file selected with ${Object.keys(selection)[0]}`, () => {
      const result = loadFiles({
        [userPath]: fileWith(everyEntry, "user.example"),
        [explicitPath]: fileWith(everyEntry, "selected.example"),
      }, selection);
      assert.ok(result.ok, result.ok ? "" : result.error.message);
      for (const [path, value] of everyEntry.filter(([key]) => !key.startsWith("codexIngress.")))
        assert.equal(valueAt(result.value.config, path), value("selected.example"), `${path} must come from the selected file`);
      assert.deepEqual(result.value.ignoredCodexIngress,
        [{ path: explicitPath, earlierAddressKeys: ["subscriptionBaseUrl", "apiBaseUrl"], usesClaudeAlias: false, hasOtherSettings: true }]);
      assert.deepEqual(result.value.configPaths, [explicitPath]);
    });
  }
});

describe("userConfigPath — XDG_CONFIG_HOME counts only as an absolute path", () => {
  const homeDir = "/fixture/home";

  // The XDG Base Directory spec: a relative value is invalid and must be ignored, and an
  // empty value means unset. A relative value would otherwise resolve against the
  // current folder.
  for (const value of ["relative/config", "./config", "../config", ""]) {
    it(`uses ~/.config when XDG_CONFIG_HOME is ${JSON.stringify(value)}`, () => {
      assert.equal(userConfigPath({ XDG_CONFIG_HOME: value }, homeDir), "/fixture/home/.config/subswitch/config.json");
    });
  }

  it("uses an absolute XDG_CONFIG_HOME", () => {
    assert.equal(userConfigPath({ XDG_CONFIG_HOME: "/fixture/xdg" }, homeDir), "/fixture/xdg/subswitch/config.json");
  });
});

const loadUser = (raw: object) =>
  loadConfig({ configPath: "/fixture/.config/subswitch/config.json", env: {}, readFile: () => JSON.stringify(raw) });

describe("the Grok route config", () => {
  it("has the limits of 8 processes, 8 prompts, a 30 minute hold and a 60 minute message", () => {
    const loaded = loadUser({});
    assert.ok(loaded.ok);
    const { grok } = loaded.value.config.providers;
    assert.deepEqual([grok.maxLiveProcesses, grok.maxActivePrompts, grok.holdTimeoutMs, grok.requestTimeoutMs],
      [8, 8, 1_800_000, 3_600_000]);
    assert.equal("termsNotice" in grok, false);
    assert.deepEqual(aliasesByProvider(loaded.value.config).grok, {});
  });

  for (const [key, limit] of [["maxLiveProcesses", 16], ["maxActivePrompts", 16], ["holdTimeoutMs", 1_800_000],
    ["requestTimeoutMs", 3_600_000]] as const) {
    it(`accepts providers.grok.${key} up to ${limit}`, () => {
      assert.ok(loadUser({ providers: { grok: { [key]: limit } } }).ok);
      const above = loadUser({ providers: { grok: { [key]: limit + 1 } } });
      assert.ok(!above.ok);
      assert.match(above.error.message, new RegExp(`providers\\.grok\\.${key}`));
    });
  }

  it("is on with no block, and only enabled false turns it off", () => {
    assert.equal(PROVIDER_ADMISSION.grok, "auto");
    for (const [grok, on] of [[undefined, true], [{}, true], [{ enabled: true }, true], [{ enabled: false }, false]] as const) {
      const loaded = loadUser({ providers: { grok } });
      assert.ok(loaded.ok);
      assert.equal(directRequestable(loaded.value.config, "grok"), on, JSON.stringify(grok));
    }
  });

  for (const grok of [{ enabled: true }, { enabled: false }, {}, null]) {
    it(`refuses project providers.grok: ${JSON.stringify(grok)}`, () => {
      const result = loadConfig({ cwd: "/fixture/project", homeDir: "/fixture", globalConfigPath: false, env: {},
        readFile: () => JSON.stringify({ providers: { grok } }) });
      assert.ok(!result.ok);
      assert.match(result.error.message, /^providers\.grok not allowed in project configuration/);
    });
  }

  it("loads a sign-in fallback row with a saved Grok name or a removed name", () => {
    const names = ["grok", "composer", "cursor:grok", "cursor:grok-4.7-high", "cursor:cursor-grok-4.6-low-fast",
      "cursor:composer", "cursor:composer-2.5", "cursor:claude-opus-5-5-high", "cursor:quick", "cursor:bad/id",
      "grok:grok", "grok:grok-4.5", "grok:bad/id"];
    const row = { claudeModel: "claude-opus-5-5" };
    const rows = [...names.map(name => ({ [name]: row })), Object.fromEntries(names.map(name => [name, row]))];
    const blocks = [{}, { grok: { enabled: true } }, { grok: { enabled: false } }, { cursor: { enabled: false } },
      { cursor: { aliases: { quick: "composer" } } }];
    for (const providers of blocks) {
      for (const authFallbacks of rows) {
        const loaded = loadUser({ providers, authFallbacks });
        assert.ok(loaded.ok, `${Object.keys(authFallbacks).join()} ${JSON.stringify(providers)}`);
      }
    }
  });
});
