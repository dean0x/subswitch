import assert from "node:assert/strict";
import { it } from "node:test";
import { z } from "zod";
import { AuthFallbackRecordSchema, FileConfigSchema, loadConfig } from "../../src/config.js";

it("refuses protected provider blocks as whole project keys", () => {
  for (const zai of [{}, null, { enabled: true }, { requestTimeoutMs: 10 }]) {
    const result = loadConfig({
      cwd: "/project", globalConfigPath: "/user/config.json", env: {},
      readFile: path => path === "/user/config.json" ? "{}" : JSON.stringify({
        providers: { codex: {}, together: null, kimi: {}, gemini: {}, cursor: {}, zai, agy: {}, ollama: {}, devin: {}, grok: null },
      }),
    });

    assert.ok(!result.ok);
    assert.match(result.error.message,
      /^providers\.together, providers\.kimi, providers\.gemini, providers\.cursor, providers\.zai, providers\.agy, providers\.ollama, providers\.devin, providers\.grok not allowed in project configuration/);
  }
});

it("refuses every retired project address and sign-in key even when empty", () => {
  for (const key of ["subscriptionBaseUrl", "apiBaseUrl", "allowInsecureBaseUrl", "claude.baseUrl",
    "claude.oauthTokenUrl", "claude.authFile", "claude.configDir", "claude.allowInsecureBaseUrl"]) {
    for (const value of [null, "", {}]) {
      const parts = key.split(".");
      const codexIngress = parts.reduceRight<unknown>((entry, part) => ({ [part]: entry }), value);
      const result = loadConfig({ cwd: "/project", env: {}, globalConfigPath: false,
        readFile: () => JSON.stringify({ codexIngress }) });
      assert.ok(!result.ok, `A project must not set codexIngress.${key}`);
      assert.match(result.error.message, /^codexIngress\..+ not allowed in project configuration/);
      assert.ok(result.error.message.startsWith(`codexIngress.${key} not allowed`));
    }
  }
});

it("does not accept malformed project blocks or unknown retired project keys", () => {
  for (const codexIngress of [null, 42, "ignored", [], { extra: true }, { claude: [] }]) {
    const result = loadConfig({ cwd: "/project", env: {}, globalConfigPath: false,
      readFile: () => JSON.stringify({ codexIngress }) });
    assert.ok(!result.ok);
    assert.match(result.error.message, /^invalid codexIngress block in project configuration/);
  }
});

// Use * for record entries and [] for array items. Neither is a literal config key.
const keysOf = (schema: z.core.$ZodType, parent = "", depth = 0): string[] => {
  assert.ok(depth < 16, `Config schema exceeds the walk limit at ${parent}`);
  const walk = (child: z.core.$ZodType, path = parent): string[] => keysOf(child, path, depth + 1);
  if (schema instanceof z.ZodObject) {
    return Object.entries<z.core.$ZodType>(schema.shape).flatMap(([key, child]) => {
      const path = parent === "" ? key : `${parent}.${key}`;
      return [path, ...walk(child, path)];
    });
  }
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault ||
      schema instanceof z.ZodOptional || schema instanceof z.ZodReadonly) return walk(schema.unwrap());
  if (schema instanceof z.ZodPipe) return [...walk(schema.in), ...walk(schema.out)];
  if (schema instanceof z.ZodRecord) return walk(schema.valueType, `${parent}.*`);
  if (schema instanceof z.ZodArray) return walk(schema.element, `${parent}[]`);
  if (schema instanceof z.ZodUnion) return schema.options.flatMap((option: z.core.$ZodType) => walk(option));
  return [];
};

it("TP-59 pins every fixed key in the on-disk config schema", () => {
  const keys = new Set([
    ...keysOf(FileConfigSchema),
    // The auth fallback transform delegates entry validation to this schema.
    ...keysOf(AuthFallbackRecordSchema, "authFallbacks"),
  ]);
  assert.deepEqual([...keys].sort(), [
    "accessProfiles",
    "accessProfiles.*.account",
    "accessProfiles.*.allowInsecureBaseUrl",
    "accessProfiles.*.baseUrl",
    "accessProfiles.*.billing",
    "accessProfiles.*.credential",
    "accessProfiles.*.credential.authFile",
    "accessProfiles.*.credential.kind",
    "accessProfiles.*.product",
    "accessProfiles.*.provider",
    "anthropic",
    "anthropic.allowInsecureBaseUrl",
    "anthropic.baseUrl",
    "anthropic.connectTimeoutMs",
    "anthropic.maxUpstreamSockets",
    "authFallbacks",
    "authFallbacks.*.claudeModel",
    "codexIngress",
    "codexIngress.claude",
    "codexIngress.claude.aliases",
    "configVersion",
    "hints",
    "hints.notEnabled",
    "limits",
    "limits.maxBufferedBodyBytes",
    "limits.pingIntervalMs",
    "logLevel",
    "modelRedirects",
    "modelRedirects.*.claudeModel",
    "modelRedirects.*.enabled",
    "modelRedirects.*.fallbacks",
    "modelRedirects.*.fallbacks[].metered",
    "modelRedirects.*.fallbacks[].target",
    "modelRedirects.*.metered",
    "modelRedirects.*.primary",
    "modelRedirects.*.target",
    "modelRedirects.*.triggers",
    "port",
    "providers",
    "providers.agy",
    "providers.agy.binaryPath",
    "providers.agy.conversationIdleMs",
    "providers.agy.enabled",
    "providers.agy.holdTimeoutMs",
    "providers.agy.maxActivePrompts",
    "providers.agy.maxConversations",
    "providers.agy.maxHeldCalls",
    "providers.agy.maxLiveProcesses",
    "providers.agy.maxPromptBytes",
    "providers.agy.maxRunOutputTokens",
    "providers.agy.requestTimeoutMs",
    "providers.agy.startTimeoutMs",
    "providers.agy.streamIdleTimeoutMs",
    "providers.agy.toolCallWindowMs",
    "providers.codex",
    "providers.codex.aliases",
    "providers.codex.allowInsecureBaseUrl",
    "providers.codex.authFile",
    "providers.codex.baseUrl",
    "providers.codex.kind",
    "providers.codex.maxAggregateBytes",
    "providers.codex.maxSseEventBytes",
    "providers.codex.oauthTokenUrl",
    "providers.codex.reasoningCache",
    "providers.codex.reasoningCache.maxBytes",
    "providers.codex.reasoningCache.maxEntries",
    "providers.codex.requestTimeoutMs",
    "providers.codex.streamIdleTimeoutMs",
    "providers.codex.userAgent",
    "providers.cursor",
    "providers.cursor.aliases", // new in 0.15.0
    "providers.cursor.allowPaidModels",
    "providers.cursor.binaryPath",
    "providers.cursor.conversationIdleMs",
    "providers.cursor.enabled", // new in 0.15.0
    "providers.cursor.maxConcurrentRuns",
    "providers.cursor.maxConversationTokens",
    "providers.cursor.maxConversations",
    "providers.cursor.maxRunOutputTokens",
    "providers.cursor.requestTimeoutMs",
    "providers.cursor.streamIdleTimeoutMs",
    "providers.cursor.toolCallWindowMs",
    "providers.devin",
    "providers.devin.aliases",
    "providers.devin.binaryPath",
    "providers.devin.conversationIdleMs",
    "providers.devin.enabled",
    "providers.devin.holdTimeoutMs",
    "providers.devin.maxActivePrompts",
    "providers.devin.maxConversations",
    "providers.devin.maxHeldCalls",
    "providers.devin.maxLiveProcesses",
    "providers.devin.maxPromptBytes",
    "providers.devin.maxRunOutputTokens",
    "providers.devin.requestTimeoutMs",
    "providers.devin.startTimeoutMs",
    "providers.devin.streamIdleTimeoutMs",
    "providers.devin.termsNotice",
    "providers.devin.toolCallWindowMs",
    "providers.gemini",
    "providers.gemini.aliases",
    "providers.gemini.baseUrl",
    "providers.gemini.enabled", // new in 0.15.0
    "providers.gemini.requestTimeoutMs",
    "providers.gemini.signatureCache",
    "providers.gemini.signatureCache.maxBytes",
    "providers.gemini.signatureCache.maxEntries",
    "providers.gemini.streamIdleTimeoutMs",
    "providers.grok",
    "providers.grok.binaryPath",
    "providers.grok.conversationIdleMs",
    "providers.grok.enabled",
    "providers.grok.holdTimeoutMs",
    "providers.grok.maxActivePrompts",
    "providers.grok.maxConversations",
    "providers.grok.maxHeldCalls",
    "providers.grok.maxLiveProcesses",
    "providers.grok.maxPromptBytes",
    "providers.grok.maxRunOutputTokens",
    "providers.grok.requestTimeoutMs",
    "providers.grok.startTimeoutMs",
    "providers.grok.streamIdleTimeoutMs",
    "providers.grok.toolCallWindowMs",
    "providers.kimi",
    "providers.kimi.aliases",
    "providers.kimi.authFile",
    "providers.kimi.baseUrl",
    "providers.kimi.enabled", // new in 0.15.0
    "providers.kimi.kind",
    "providers.kimi.maxAggregateBytes",
    "providers.kimi.maxSseEventBytes",
    "providers.kimi.oauthTokenUrl",
    "providers.kimi.reasoningCache",
    "providers.kimi.reasoningCache.maxBytes",
    "providers.kimi.reasoningCache.maxEntries",
    "providers.kimi.reasoningCache.maxTurnBytes",
    "providers.kimi.region",
    "providers.kimi.requestTimeoutMs",
    "providers.kimi.streamIdleTimeoutMs",
    "providers.ollama",
    "providers.ollama.address",
    "providers.ollama.connectTimeoutMs",
    "providers.ollama.enabled",
    "providers.ollama.requestTimeoutMs",
    "providers.ollama.startTimeoutMs",
    "providers.ollama.streamIdleTimeoutMs",
    "providers.together",
    "providers.together.aliases",
    "providers.together.allowInsecureBaseUrl",
    "providers.together.baseUrl",
    "providers.together.kind",
    "providers.together.maxAggregateBytes",
    "providers.together.maxSseEventBytes",
    "providers.together.outputCap",
    "providers.together.reasoningCache",
    "providers.together.reasoningCache.maxBytes",
    "providers.together.reasoningCache.maxEntries",
    "providers.together.reasoningCache.maxTurnBytes",
    "providers.together.requestTimeoutMs",
    "providers.together.streamIdleTimeoutMs",
    "providers.zai",
    "providers.zai.baseUrl",
    "providers.zai.enabled",
    "providers.zai.maxAggregateBytes",
    "providers.zai.maxSseEventBytes",
    "providers.zai.reasoningCache",
    "providers.zai.reasoningCache.maxBytes",
    "providers.zai.reasoningCache.maxEntries",
    "providers.zai.reasoningCache.maxTurnBytes",
    "providers.zai.region",
    "providers.zai.requestTimeoutMs",
    "providers.zai.streamIdleTimeoutMs",
    "routes",
    "routes.*.affinity",
    "routes.*.clients",
    "routes.*.fallbacks",
    "routes.*.fallbacks[].effort",
    "routes.*.fallbacks[].model",
    "routes.*.fallbacks[].profile",
    "routes.*.primary",
    "routes.*.primary.effort",
    "routes.*.primary.model",
    "routes.*.primary.profile",
    "routes.*.transientTriggers",
  ].sort());
});
