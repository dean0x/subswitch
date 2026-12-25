import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import * as catalog from "../../src/cursor-models.js";
import { CURSOR_POOL_MODEL_IDS, isCursorModelId } from "../../src/cursor-models.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel } from "../../src/models.js";
import { emptyAliases } from "../helpers/provider-aliases.js";
import { missingCursorSdkDeps } from "../helpers/cursor-fake-host.js";
import { startFakeUpstream, startSubswitch } from "../integration/fake-upstreams.js";

const BASE_POOL_IDS = [
  "composer-2.5", "composer-2.5-fast",
  "grok-4.7-low", "grok-4.7-medium", "grok-4.7-high", "grok-4.7-xhigh",
  "grok-4.7-low-fast", "grok-4.7-medium-fast", "grok-4.7-high-fast", "grok-4.7-xhigh-fast",
  "cursor-grok-4.6-low", "cursor-grok-4.6-medium", "cursor-grok-4.6-high", "cursor-grok-4.6-xhigh",
  "cursor-grok-4.6-low-fast", "cursor-grok-4.6-medium-fast", "cursor-grok-4.6-high-fast", "cursor-grok-4.6-xhigh-fast",
  "cursor-grok-4.5-low", "cursor-grok-4.5-medium", "cursor-grok-4.5-high",
  "cursor-grok-4.5-low-fast", "cursor-grok-4.5-medium-fast", "cursor-grok-4.5-high-fast",
] as const;

it("includes exactly the recorded Cursor pool IDs", () => {
  assert.deepEqual([...CURSOR_POOL_MODEL_IDS].sort(), [...BASE_POOL_IDS].sort());
});

it("keeps the source, check date and billing policy on every Cursor version and compiled ID", () => {
  assert.ok(catalog.CURSOR_FAMILIES?.length);
  for (const version of catalog.CURSOR_FAMILIES) {
    assert.match(version.source.url, /^https:\/\/docs\.grok\.com\//);
    assert.match(version.source.checkedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof version.verified, "boolean");
    assert.ok(["included", "included-quota", "paid-only"].includes(version.billing));
    if (version.verified) assert.equal(version.billing, version.source.billing);
    for (const id of new Set([version.defaultId, ...Object.values(version.efforts), ...Object.keys(version.variants)])) {
      assert.ok(isCursorModelId(id));
      const billing = catalog.cursorBilling(id);
      assert.equal(billing?.billing, version.billing);
      assert.equal(billing?.verified, version.verified);
    }
  }
  assert.equal(catalog.cursorBilling("not-a-cursor-model"), undefined);
});

it("sends an unqualified Cursor version ID unchanged to Anthropic", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { cursor: {} } },
    { providerDeps: { cursor: missingCursorSdkDeps() } });
  t.after(() => relay.close());
  const body = JSON.stringify({ model: "composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "ready" }] });
  const response = await fetch(`${relay.url}/v1/messages`, { method: "POST", body,
    headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "upstream");
  assert.deepEqual(upstream.requests.map(({ body }) => body.toString()), [body]);
});

const cursorText = "The cursor: or grok-build: qualifier must name a valid Cursor model ID.";
const longName = `cursor:${"x".repeat(201)}`;
const longAlias = `grok-build:${"x".repeat(201)}`;

for (const { label, model, path, windowBytes, text, retry } of [
  { label: "a leading dash", model: "cursor:-invalid", path: "/v1/messages", text: cursorText, retry: "false" },
  { label: "a long name in token count", model: longName, path: "/v1/messages/count_tokens", text: cursorText, retry: "false" },
  {
    label: "a long name in an over-window body", model: longName, path: "/v1/messages", windowBytes: 256,
    text: cursorText, retry: "false",
  },
  { label: "a leading dash after the second qualifier", model: "grok-build:-invalid", path: "/v1/messages", text: cursorText, retry: "false" },
  { label: "a long name with the second qualifier", model: longAlias, path: "/v1/messages", text: cursorText, retry: "false" },
  {
    label: "a long name with the second qualifier in token count", model: longAlias, path: "/v1/messages/count_tokens",
    text: cursorText, retry: "false",
  },
  {
    label: "a long name with the second qualifier in an over-window body", model: longAlias, path: "/v1/messages", windowBytes: 256,
    text: cursorText, retry: "false",
  },
  {
    label: "an invalid Together name", model: "together:-invalid", path: "/v1/messages",
    text: "Invalid model id after the together: qualifier.", retry: null,
  },
]) {
  it(`returns a fixed local 400 for ${label}`, async (t) => {
    const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
    t.after(() => upstream.close());
    const relay = await startSubswitch({
      anthropic: { baseUrl: upstream.url }, providers: { cursor: {} }, limits: { maxBufferedBodyBytes: windowBytes },
    }, { providerDeps: { cursor: missingCursorSdkDeps() } });
    t.after(() => relay.close());

    const response = await fetch(`${relay.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "x".repeat(256) }] }),
      signal: AbortSignal.timeout(5000),
    });

    assert.equal(response.status, 400);
    assert.equal(await response.text(), JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: text } }));
    assert.equal(response.headers.get("x-should-retry"), retry);
    assert.equal(upstream.requests.length, 0);
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}

const cursorTable = buildRoutingTable(MODEL_REGISTRY, emptyAliases()).table;

it("resolves cursor:composer and cursor:composer-2.5 to the same Cursor target (TP-46)", () => {
  const target = { kind: "resolved", target: { id: "composer-2.5", provider: "cursor" } };
  assert.deepEqual(resolveModel(cursorTable, "cursor:composer"), target);
  assert.deepEqual(resolveModel(cursorTable, "cursor:composer-2.5"), target);
});

for (const bare of ["composer", "grok"]) {
  it(`leaves bare ${bare} unresolved when bare claims are off`, () => {
    assert.deepEqual(resolveModel(cursorTable, bare), { kind: "unresolved" });
  });
}

it("pins the qualified Grok family to its included version, not a fixed wire ID", () => {
  assert.deepEqual(resolveModel(cursorTable, "cursor:grok"), { kind: "resolved", target: { id: "grok-4.7", provider: "cursor" } });
});

it("selects the newest included family version, not a paid or unverified version", () => {
  const included = catalog.CURSOR_FAMILIES.find(({ id }) => id === "grok-4.7");
  assert.ok(included);
  const winners = catalog.selectCursorFamilyWinners([
    { ...included, id: "paid-fixture", gen: [7], billing: "paid-only" },
    { ...included, id: "unverified-fixture", gen: [6], verified: false },
    { ...included, id: "older-fixture", gen: [3] },
    included,
  ]);
  assert.equal(catalog.resolveCursorModelId("grok", winners), "grok-4.7");
  assert.equal(catalog.resolveCursorModelId("paid-fixture", winners), "paid-fixture");
});

for (const name of ["constructor", "toString", "__proto__", "Composer", "composer "]) {
  it(`passes cursor:${name} through without a short-name match (TP-47)`, () => {
    const resolved = resolveModel(cursorTable, `cursor:${name}`);
    if (isCursorModelId(name)) assert.deepEqual(resolved, { kind: "resolved", target: { id: name, provider: "cursor" } });
    else assert.deepEqual(resolved, { kind: "invalid_qualified" });
  });
}

it("keeps the current Grok default in the included pool", () => {
  assert.equal(CURSOR_POOL_MODEL_IDS.has("grok-4.7-high"), true);
});

const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
interface RecordedModel {
  readonly id: string;
  readonly variants: readonly { readonly params: Readonly<Record<string, string>>; readonly maxMode: boolean }[];
}
/** The account list of 2026-12-22, for the models of the table. */
const recorded = readJson("../fixtures/cursor-sdk-models-2026-12-22.json") as readonly RecordedModel[];
const paramKey = (params: readonly { id: string; value: string }[]): string => params.map(({ id, value }) => `${id}=${value}`).sort().join(",");
const recordedKey = (params: Readonly<Record<string, string>>) => paramKey(Object.entries(params).map(([id, value]) => ({ id, value })));
const recordedVariants = (id: string, key: string) =>
  recorded.filter((model) => model.id === id).flatMap(({ variants }) => variants).filter(({ params }) => recordedKey(params) === key);

// Pin the map independently of the table. <e> stands for each effort of the row.
const HIGH = "low medium high";
const XHIGH = `${HIGH} xhigh`;
const MAX = `${XHIGH} max`;
const SDK_MAP = [
  ["composer-2.5", "composer-2.5", "", "fast=false", 200_000],
  ["composer-2.5", "composer-2.5-fast", "", "fast=true", 200_000],
  ["grok-4.7", "grok-4.7-<e>", XHIGH, "context=256k,fast=false,reasoning_effort=<e>", 256_000],
  ["grok-4.7", "grok-4.7-<e>-fast", XHIGH, "context=256k,fast=true,reasoning_effort=<e>", 256_000],
  ["grok-4.6", "cursor-grok-4.6-<e>", XHIGH, "effort=<e>,fast=false", 256_000],
  ["grok-4.6", "cursor-grok-4.6-<e>-fast", XHIGH, "effort=<e>,fast=true", 256_000],
  ["grok-4.5", "cursor-grok-4.5-<e>", HIGH, "effort=<e>,fast=false", 256_000],
  ["grok-4.5", "cursor-grok-4.5-<e>-fast", HIGH, "effort=<e>,fast=true", 256_000],
  ["claude-opus-5-5", "claude-opus-5-5-<e>", MAX, "context=300k,effort=<e>,fast=false", 300_000],
  ["claude-opus-5-5", "claude-opus-5-5-<e>-fast", MAX, "context=300k,effort=<e>,fast=true", 300_000],
  ["claude-opus-5", "claude-opus-5-<e>", HIGH, "context=300k,effort=<e>,fast=false,thinking=false", 300_000],
  ["claude-opus-5", "claude-opus-5-thinking-<e>", MAX, "context=300k,effort=<e>,fast=false,thinking=true", 300_000],
  ["claude-sonnet-5-5", "claude-sonnet-5-5-<e>", MAX, "context=300k,reasoning_effort=<e>", 300_000],
  ["claude-fable-5-2", "claude-fable-5-2-<e>", MAX, "context=300k,effort=<e>,fast=false", 300_000],
  ["claude-fable-5-2", "claude-fable-5-2-<e>-fast", MAX, "context=300k,effort=<e>,fast=true", 300_000],
  ["claude-haiku-5-5", "claude-haiku-5-5-<e>", MAX, "context=300k,reasoning_effort=<e>,thinking=false", 300_000],
  ["claude-haiku-5-5", "claude-haiku-5-5-thinking-<e>", MAX, "context=300k,reasoning_effort=<e>,thinking=true", 300_000],
  ["gpt-6.3-astra", "gpt-6.3-astra-<e>", MAX, "context=272k,fast=false,reasoning=<e>", 272_000],
  ["gpt-6.3-astra", "gpt-6.3-astra-<e>-fast", MAX, "context=272k,fast=true,reasoning=<e>", 272_000],
  ["gemini-4-carbon", "gemini-4-carbon-<e>", HIGH, "context=300k,reasoning_effort=<e>", 300_000],
  ["gemini-4-neon", "gemini-4-neon-<e>", XHIGH, "context=300k,reasoning_effort=<e>", 300_000],
] as const;
const MAX_MODE_ID = /^claude-(?:opus-5-5|fable-5-2)-[a-z]+-fast$/;

const EXPECTED_SELECTIONS = SDK_MAP.flatMap(([model, id, efforts, params, contextWindow]) => efforts.split(" ").map((effort) =>
  ({ model, id: id.replace("<e>", effort), key: params.replace("<e>", effort), contextWindow })));
const COMPILED_IDS = catalog.CURSOR_FAMILIES.flatMap(({ variants }) => Object.keys(variants));

it("AC-27: gives each compiled ID one SDK model and all its params", () => {
  assert.deepEqual(COMPILED_IDS.toSorted(), EXPECTED_SELECTIONS.map(({ id }) => id).sort());
  for (const { model, id, key, contextWindow } of EXPECTED_SELECTIONS) {
    const selection = catalog.cursorSdkSelection(id);
    assert.ok(selection, id);
    assert.equal(selection.id, model);
    assert.equal(paramKey(selection.params), key, id);
    assert.equal(catalog.CURSOR_FAMILIES.find(({ variants }) => Object.hasOwn(variants, id))?.contextWindow, contextWindow, id);
  }
});

it("AC-27: selects exactly one variant of the account list for each compiled ID", () => {
  for (const id of COMPILED_IDS) {
    const selection = catalog.cursorSdkSelection(id);
    assert.ok(selection, id);
    const variants = recordedVariants(selection.id, paramKey(selection.params));
    assert.equal(variants.length, 1, id);
    assert.equal(variants[0]?.maxMode, MAX_MODE_ID.test(id), id);
    const params = new Map(selection.params.map(({ id: name, value }) => [name, value]));
    assert.equal(params.size, selection.params.length, id);
    const hasFast = recorded.some((model) => model.id === selection.id && model.variants.some((variant) => "fast" in variant.params));
    assert.equal(params.has("fast"), hasFast, id);
    const context = params.get("context");
    assert.ok(context === undefined || !["1m", "500k"].includes(context), id);
    const contextWindow = catalog.CURSOR_FAMILIES.find((version) => version.id === selection.id)?.contextWindow;
    if (context !== undefined) assert.equal(`${(contextWindow ?? 0) / 1000}k`, context, id);
  }
});

it("AC-27: selects only a compiled ID for each effort and default", () => {
  const compiled = new Set(COMPILED_IDS);
  for (const { defaultId, efforts } of catalog.CURSOR_FAMILIES) {
    for (const id of [defaultId, ...Object.values(efforts)]) assert.ok(compiled.has(id), id);
  }
  // The SDK has these two efforts of the model only with thinking.
  const opus = catalog.CURSOR_FAMILIES.find(({ id }) => id === "claude-opus-5");
  assert.deepEqual(opus?.efforts, { low: "claude-opus-5-low", medium: "claude-opus-5-medium", high: "claude-opus-5-high",
    xhigh: "claude-opus-5-thinking-xhigh", max: "claude-opus-5-thinking-max" });
});

it("AC-27: gives no selection for an ID outside the table", () => {
  for (const id of ["", "unknown", "grok-4.7", "claude-opus-5-xhigh", "claude-opus-5-max", "__proto__", "constructor", "toString"]) {
    assert.equal(catalog.cursorSdkSelection(id), undefined, id);
    assert.equal(catalog.cursorBilling(id), undefined, id);
  }
});

it("keeps the table when a caller changes a selection", () => {
  const first = catalog.cursorSdkSelection("grok-4.7-high");
  first?.params.splice(0);
  assert.equal(catalog.cursorSdkSelection("grok-4.7-high")?.params.length, 3);
});

it("AC-2: gives the SDK a catalog with only the offered variants", () => {
  // The value goes into an environment variable.
  assert.ok(Buffer.byteLength(catalog.CURSOR_SDK_CATALOG_JSON) < 64 * 1024);
  const models = JSON.parse(catalog.CURSOR_SDK_CATALOG_JSON) as readonly {
    readonly id: string; readonly displayName: string;
    readonly variants: readonly { readonly params: { id: string; value: string }[]; readonly displayName: string; readonly isMaxMode?: boolean }[];
  }[];
  assert.deepEqual(models.map(({ id }) => id), catalog.CURSOR_FAMILIES.map(({ id }) => id));
  const offered: string[] = [];
  for (const model of models) {
    assert.deepEqual(Object.keys(model), ["id", "displayName", "variants"]);
    for (const variant of model.variants) {
      const isMaxMode = MAX_MODE_ID.test(variant.displayName);
      offered.push(variant.displayName);
      assert.deepEqual(Object.keys(variant), ["params", "displayName", ...(isMaxMode ? ["isMaxMode"] : [])]);
      if (isMaxMode) assert.equal(variant.isMaxMode, true);
      assert.deepEqual({ id: model.id, params: variant.params }, catalog.cursorSdkSelection(variant.displayName));
      for (const param of variant.params) assert.deepEqual([typeof param.id, typeof param.value], ["string", "string"]);
      // Only one variant of the catalog fits the params, so the SDK has no choice.
      const key = paramKey(variant.params);
      assert.equal(model.variants.filter(({ params }) => paramKey(params) === key).length, 1, variant.displayName);
    }
  }
  assert.deepEqual(offered.sort(), COMPILED_IDS.toSorted());
});

it("names the pinned SDK version as the source of each row", () => {
  const { optionalDependencies } = readJson("../../package.json") as { readonly optionalDependencies: Readonly<Record<string, string>> };
  for (const { id, source } of catalog.CURSOR_FAMILIES) assert.equal(source.sdkVersion, optionalDependencies["@cursor/sdk"], id);
});
