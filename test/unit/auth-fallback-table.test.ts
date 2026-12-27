import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAuthFallbackTable, resolveTarget } from "../../src/auth-fallback.js";
import { aliasesByProvider, loadConfig } from "../../src/config.js";
import { renderLogLine } from "../../src/logger.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel } from "../../src/models.js";
import type { ProviderId } from "../../src/models.js";

const build = (text: string, active: (provider: ProviderId) => boolean = () => true) => {
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => text });
  assert.ok(loaded.ok);
  const { config } = loaded.value;
  const { table } = buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(config), { bareNames: true });
  const logs: string[] = [];
  const entries = buildAuthFallbackTable(config, name => resolveModel(table, name), active, {
    log: (level, event, fields) => logs.push(renderLogLine(level, event, fields)),
  });
  return { entries: [...entries], logs };
};

test("keeps distinct source names for one model in file order", () => {
  const { entries, logs } = build(`{
    "providers":{"codex":{"aliases":{"9":"gpt-6.1-terra"}}},
    "authFallbacks":{
      "terra":{"claudeModel":"sonnet"},
      "9":{"claudeModel":"opus"},
      "gpt-6.1-terra":{"claudeModel":"claude-haiku-5-5"},
      "gpt-5.6-terra":{"claudeModel":"haiku"}
    }
  }`);
  assert.deepEqual(entries, [
    ["terra", { target: { kind: "family", name: "sonnet" }, identity: { model: "gpt-6.1-terra" } }],
    ["9", { target: { kind: "family", name: "opus" }, identity: { model: "gpt-6.1-terra" } }],
    ["gpt-6.1-terra", { target: { kind: "catalog", id: "claude-haiku-5-5" }, identity: { model: "gpt-6.1-terra" } }],
    ["gpt-5.6-terra", { target: { kind: "family", name: "haiku" }, identity: { model: "gpt-5.6-terra" } }],
  ]);
  assert.deepEqual(logs, []);
});

test("keeps grammar routes, gives short names their catalog id and file positions to ids outside the catalog", () => {
  const { entries, logs } = build(`{"authFallbacks":{
    "together:fixture/model":{"claudeModel":"opus"},
    "kimi:kimi":{"claudeModel":"sonnet"},
    "together:fixture/other":{"claudeModel":"haiku"},
    "kimi:k3.1-pro":{"claudeModel":"opus"}
  }}`);
  assert.deepEqual(entries, [
    ["together:fixture/model", { target: { kind: "family", name: "opus" }, identity: { entry: 1 } }],
    ["kimi:kimi", { target: { kind: "family", name: "sonnet" }, identity: { model: "k3.1-pro" } }],
    ["together:fixture/other", { target: { kind: "family", name: "haiku" }, identity: { entry: 3 } }],
    ["kimi:k3.1-pro", { target: { kind: "family", name: "opus" }, identity: { model: "k3.1-pro" } }],
  ]);
  assert.deepEqual(logs, []);
});

test("logs only catalog ids or file positions for ignored entries, in check order", () => {
  const { entries, logs } = build(`{"authFallbacks":{
    "path-fixture/home/model":{"claudeModel":"non-catalog-fixture"},
    "9":{"claudeModel":"opus"},
    "kimi":{"claudeModel":"non-catalog-fixture"},
    "terra":{"claudeModel":"fable"},
    "gpt-6.1-terra":{"claudeModel":"sonnet"},
    "together:private-fixture/model":{"claudeModel":"claude:opus"},
    "claude-opus-5-5":{"claudeModel":"opus"},
    "together:private-fixture/other":{"claudeModel":"claude-unlisted-fixture"}
  }}`, provider => provider !== "kimi");
  assert.deepEqual(entries, [
    ["gpt-6.1-terra", { target: { kind: "family", name: "sonnet" }, identity: { model: "gpt-6.1-terra" } }],
  ]);
  assert.deepEqual(logs, [
    "level=warn event=auth_fallback_ignored entry=1 reason=unknown_model",
    "level=warn event=auth_fallback_ignored entry=2 reason=unknown_model",
    "level=warn event=auth_fallback_ignored model=k3.1-pro reason=provider_off",
    "level=warn event=auth_fallback_ignored model=gpt-6.1-terra reason=not_claude",
    "level=warn event=auth_fallback_ignored entry=6 reason=not_claude",
    "level=warn event=auth_fallback_ignored entry=7 reason=unknown_model",
    "level=warn event=auth_fallback_ignored entry=8 reason=not_claude",
  ]);
});

test("drops a row of the Grok route or of a removed route with the reason, also when each provider is active", () => {
  const row = { claudeModel: "sonnet" };
  const names = ["grok", "cursor:grok", "cursor:cursor-grok-4.6-high-fast", "grok:grok", "grok:grok-4.5", "composer",
    "cursor:quick", "grok:bad/id", "cursor:bad/id"];
  const { entries, logs } = build(JSON.stringify({ authFallbacks: Object.fromEntries(names.map(name => [name, row])) }));
  assert.deepEqual(entries, []);
  assert.deepEqual(logs, [
    "model=grok-4.7 reason=source_not_allowed", "model=grok-4.7 reason=source_not_allowed",
    "model=grok-4.6 reason=source_not_allowed", "model=grok-4.7 reason=source_not_allowed",
    "model=grok-4.5 reason=source_not_allowed", "entry=6 reason=provider_off", "entry=7 reason=provider_off",
    "entry=8 reason=unknown_model", "entry=9 reason=unknown_model",
  ].map(end => `level=warn event=auth_fallback_ignored ${end}`));
});

test("ignores the longest local source key even when its provider is active", () => {
  const longestKey = `ollama:${"a".repeat(80)}:${"b".repeat(40)}`;
  const config = JSON.stringify({ authFallbacks: {
    [longestKey]: { claudeModel: "sonnet" },
    "ollama:../fixture": { claudeModel: "opus" },
  } });
  for (const active of [false, true]) {
    const { entries, logs } = build(config, () => active);
    assert.deepEqual(entries, []);
    assert.deepEqual(logs, [
      "level=warn event=auth_fallback_ignored entry=1 reason=local_provider",
      "level=warn event=auth_fallback_ignored entry=2 reason=unknown_model",
    ]);
  }
});

test("resolves Claude families only from the built-in catalog at use", () => {
  const { entries } = build(`{
    "codexIngress":{"claude":{"aliases":{"opus":"claude-fixture-unlisted"}}},
    "authFallbacks":{
      "terra":{"claudeModel":"opus"},
      "gpt-6.1-terra":{"claudeModel":"sonnet"},
      "gpt-5.6-terra":{"claudeModel":"haiku"},
      "gpt-5.6-sol":{"claudeModel":"claude-opus-5"}
    }
  }`);
  assert.deepEqual(entries.map(([, entry]) => resolveTarget(entry.target)), [
    "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-opus-5",
  ]);
  assert.equal(resolveTarget({ kind: "catalog", id: "claude-fixture-unlisted" }), undefined);
});
