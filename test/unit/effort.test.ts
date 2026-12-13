import assert from "node:assert/strict";
import { it } from "node:test";
import { EFFORTS, parseEffort, selectEffortId } from "../../src/effort.js";

const family = { low: "wire-a", high: "wire-b" };
const defaultId = "wire-default";

it("accepts only the closed effort axis", () => {
  assert.deepEqual(EFFORTS, ["low", "medium", "high", "xhigh", "max"]);
  for (const effort of EFFORTS) assert.equal(parseEffort(effort), effort);
  for (const input of ["none", "minimal", "HIGH", " high", "__proto__", 1, null, ["high"]]) {
    assert.equal(parseEffort(input), undefined);
  }
});

it("uses the declared wire ID for a supported effort", () => {
  assert.deepEqual(selectEffortId(family, defaultId, "high"), { id: "wire-b", dropped: undefined });
});

it("uses the family default without a drop when effort is absent", () => {
  assert.deepEqual(selectEffortId(family, defaultId, undefined), { id: defaultId, dropped: undefined });
});

it("reports a known effort that the family does not support", () => {
  assert.deepEqual(selectEffortId(family, defaultId, "max"), { id: defaultId, dropped: "max" });
});

it("uses the family default and reports other instead of unrecognized input", () => {
  const map = { ...family, "client text": "not-in-family" };
  assert.deepEqual(selectEffortId(map, defaultId, "client text"), { id: defaultId, dropped: "other" });
});
