import assert from "node:assert/strict";
import { it } from "node:test";
import * as models from "../../src/devin-models.js";

it("lists the qualified Devin families with source, version and unknown billing", () => {
  assert.equal(models.DEVIN_MODEL_QUALIFIER, "devin:");
  assert.deepEqual(models.DEVIN_FAMILIES.map(({ id }) => id), ["swe", "fable", "opus", "sonnet", "gemini", "gpt", "claude"]);
  for (const { source, checkedOn, cliVersion, billing } of models.DEVIN_FAMILIES) {
    assert.deepEqual({ source, checkedOn, cliVersion, billing }, {
      source: "devin models list", checkedOn: "2026-12-23", cliVersion: "3000.18.2", billing: "unknown",
    });
  }
});

it("accepts only IDs of 1 to 128 allowed characters that start with a letter or digit", () => {
  assert.equal(typeof models.isDevinModelId, "function");
  for (const id of ["a", "1", "Opus_4.7-preview", `a${"_".repeat(127)}`]) {
    assert.equal(models.isDevinModelId(id), true, id);
  }
  for (const id of [undefined, 1, "", "a".repeat(129), "-model", ".model", "_model", "devin:opus",
    "a/b", "a b", "a\n", "é", "a\u0000"]) {
    assert.equal(models.isDevinModelId(id), false, JSON.stringify(id));
  }
});
