import assert from "node:assert/strict";
import { it } from "node:test";
import { GROK_MODELS, grokRouteReport, isGrokModelId, resolveGrokModelId } from "../../src/grok-models.js";

it("the Grok rows are 4.7, 4.6 and 4.5 with a 256,000 window and no effort levels", () => {
  assert.deepEqual(GROK_MODELS.map(({ id, contextWindow, efforts }) => ({ id, contextWindow, efforts })), [
    { id: "grok-4.7", contextWindow: 256_000, efforts: [] },
    { id: "grok-4.6", contextWindow: 256_000, efforts: [] },
    { id: "grok-4.5", contextWindow: 256_000, efforts: [] },
  ]);
});

it("the family name selects grok-4.7", () => {
  assert.equal(resolveGrokModelId("grok"), "grok-4.7");
});

it("a name of the Grok form stays as written, listed or not", () => {
  for (const name of ["grok-4.7", "grok-4.5", "grok-9", "grok-4.9-fast", "grok-5"]) {
    assert.equal(resolveGrokModelId(name), name);
  }
});

it("a name of another form is not a Grok model", () => {
  for (const name of ["", "composer-2.5", "gpt-6.2-sol", "claude-opus-5-5", "auto-smart", "Grok-4.7", "GROK", "grok-", "grok-x",
    "grok-4.7 ", "grok-4.7\n", "grok-4/7", "grok-4_7", "grok:grok-4.7", `grok-4${"a".repeat(200)}`]) {
    assert.equal(resolveGrokModelId(name), undefined, JSON.stringify(name));
    assert.equal(isGrokModelId(name), false, JSON.stringify(name));
  }
});

it("the route report counts the rows only when the route is on", () => {
  assert.deepEqual(grokRouteReport(true), { state: "on", modelCount: 3 });
  assert.deepEqual(grokRouteReport(false), { state: "off", modelCount: 0 });
});
