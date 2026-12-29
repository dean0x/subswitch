import assert from "node:assert/strict";
import { it } from "node:test";
import { aliasesByProvider, loadConfig } from "../../src/config.js";
import { resolveSavedGrokModelId } from "../../src/grok-models.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel } from "../../src/models.js";

const efforts = ["", "-low", "-medium", "-high", "-xhigh"];
/** Each released name of one version, after the `cursor:` prefix, with the ID that it selects. */
const released = (stem: string, id: string, forms: readonly string[] = efforts) =>
  forms.flatMap(effort => ["", "-fast"].map(speed => [`${stem}${effort}${speed}`, id] as const));
const saved = [
  ...released("grok", "grok-4.7", [""]),
  ...released("grok-4.7", "grok-4.7"),
  ...released("grok-4.6", "grok-4.6", [""]),
  ...released("cursor-grok-4.6", "grok-4.6"),
  ...released("grok-4.5", "grok-4.5", [""]),
  ...released("cursor-grok-4.5", "grok-4.5", ["", "-low", "-medium", "-high"]),
];

const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, globalConfigPath: false, readFile: () => "{}" });
assert.ok(loaded.ok);
const { table } = buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(loaded.value.config), { bareNames: true });

it("sends each released name of the three Grok versions to the new route", () => {
  for (const [name, id] of saved) {
    assert.deepEqual(resolveModel(table, `cursor:${name}`), { kind: "resolved", target: { provider: "grok", id } }, name);
  }
});

it("selects no Grok model for a name of another maker or another form", () => {
  for (const name of ["", "composer", "composer-2.5", "composer-2.5-fast", "claude-opus-5-5-high", "gpt-6.3-astra-high",
    "grok-4.7-max", "grok-4.7-fast-low", "grok-4.7-high-high", "cursor-cursor-grok-4.6", "Grok", "grok-", "grok-4.7.1",
    "xgrok-4.7", "grok-4.7 ", "grok-4.7\n"]) {
    assert.equal(resolveSavedGrokModelId(name), undefined, JSON.stringify(name));
  }
});

it("cuts nothing from a name after grok:", () => {
  assert.deepEqual(resolveModel(table, "grok:grok-4.7-high"),
    { kind: "resolved", target: { provider: "grok", id: "grok-4.7-high" } });
  assert.deepEqual(resolveModel(table, "grok:cursor-grok-4.6"), { kind: "invalid_qualified", provider: "grok" });
});
