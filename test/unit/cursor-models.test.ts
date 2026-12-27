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

const cursorTable = buildRoutingTable(MODEL_REGISTRY, emptyAliases()).table;

for (const bare of ["composer", "grok"]) {
  it(`leaves bare ${bare} unresolved when bare claims are off`, () => {
    assert.deepEqual(resolveModel(cursorTable, bare), { kind: "unresolved" });
  });
}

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

it("keeps the current Grok default in the included pool", () => {
  assert.equal(CURSOR_POOL_MODEL_IDS.has("grok-4.7-high"), true);
});
