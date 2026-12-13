import assert from "node:assert/strict";
import { it } from "node:test";
import * as catalog from "../../src/cursor-models.js";
import { CURSOR_POOL_MODEL_IDS, isCursorModelId } from "../../src/cursor-models.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel } from "../../src/models.js";
import { emptyAliases } from "../helpers/provider-aliases.js";
import { missingCursorBinaryDeps } from "../helpers/server-deps.js";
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

it("keeps the source, check date and billing policy on every Cursor version and CLI ID", () => {
  assert.ok(catalog.CURSOR_FAMILIES?.length);
  for (const version of catalog.CURSOR_FAMILIES) {
    assert.match(version.source.url, /^https:\/\/docs\.grok\.com\//);
    assert.match(version.source.checkedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof version.verified, "boolean");
    assert.ok(["included", "included-quota", "paid-only"].includes(version.billing));
    if (version.verified) assert.equal(version.billing, version.source.billing);
    for (const id of new Set([version.defaultId, ...Object.values(version.efforts), ...version.extraIds])) {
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
    { providerDeps: { cursor: missingCursorBinaryDeps } });
  t.after(() => relay.close());
  const body = JSON.stringify({ model: "composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "ready" }] });
  const response = await fetch(`${relay.url}/v1/messages`, { method: "POST", body,
    headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "upstream");
  assert.deepEqual(upstream.requests.map(({ body }) => body.toString()), [body]);
});

const cursorText = "The cursor: qualifier must name a valid Cursor model ID.";
const longName = `cursor:${"x".repeat(201)}`;

for (const { label, model, path, windowBytes, text, retry } of [
  { label: "a leading dash", model: "cursor:-invalid", path: "/v1/messages", text: cursorText, retry: "false" },
  { label: "a long name in token count", model: longName, path: "/v1/messages/count_tokens", text: cursorText, retry: "false" },
  {
    label: "a long name in an over-window body", model: longName, path: "/v1/messages", windowBytes: 256,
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
    }, { providerDeps: { cursor: missingCursorBinaryDeps } });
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
