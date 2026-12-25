import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkCursorModel, countCursorTokens } from "../../src/cursor-handler.js";

const BASE_MODEL = "composer-2.5";
const LIMITS = { allowPaidModels: false, maxRunOutputTokens: 64 };
const BODY = { model: `cursor:${BASE_MODEL}`, max_tokens: 16, messages: [{ role: "user", content: "Hello" }] };
const accepted = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  assert.equal(result.ok, true);
  return result.value;
};

const refused = (result: { ok: true } | { ok: false; error: { status: number; type: string; text: string; headers: object } }, text: string): void => {
  assert.equal(result.ok, false);
  assert.deepEqual(
    { status: result.error.status, type: result.error.type, text: result.error.text, headers: result.error.headers },
    { status: 400, type: "invalid_request_error", text, headers: { "x-should-retry": "false" } },
  );
};

const paidRefusal = "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.";
const unverifiedRefusal = "Subswitch has no verified billing for this Cursor model.";
const fakeLookup = (id: string) => new Map<string, { billing: "included-quota" | "paid-only"; verified: boolean }>([
  ["fixture-high", { billing: "included-quota", verified: true }],
  ["fixture-xhigh", { billing: "paid-only", verified: true }],
  ["fixture-unverified", { billing: "paid-only", verified: false }],
]).get(id);

const fakeCatalog = {
  billing: fakeLookup,
  version: (id: string) => id === "fixture-version" ? {
    defaultId: "fixture-high", efforts: { high: "fixture-high", xhigh: "fixture-xhigh" },
  } : undefined,
};

it("returns a local raw-byte token estimate without a host (TP-53)", () => {
  assert.deepEqual(countCursorTokens(Buffer.from('{"text":"ééé"}')), { input_tokens: 5 });
});

describe("Cursor model check", () => {
  const PAID = { ...LIMITS, allowPaidModels: true };
  const PIN_REFUSAL = "To use this paid Cursor model, select a specific version or model ID.";
  const withEffort = (effort: unknown) => ({ ...BODY, output_config: { effort } });

  it("gives the final ID, the SDK selection and the output cap", () => {
    assert.deepEqual(accepted(checkCursorModel(withEffort("low"), "grok-4.7", LIMITS)), {
      model: "grok-4.7-low", maxRunOutputTokens: 64,
      sdk: { id: "grok-4.7", params: [{ id: "context", value: "256k" }, { id: "fast", value: "false" }, { id: "reasoning_effort", value: "low" }] },
    });
    assert.deepEqual(accepted(checkCursorModel(BODY, "composer-2.5-fast", LIMITS)), {
      model: "composer-2.5-fast", maxRunOutputTokens: 64, sdk: { id: "composer-2.5", params: [{ id: "fast", value: "true" }] },
    });
  });

  it("uses the default and reports an effort that the model does not have", () => {
    for (const [effort, dropped] of [["max", "max"], ["fixture", "other"], [7, "other"], [null, "other"]] as const) {
      const checked = accepted(checkCursorModel(withEffort(effort), "grok-4.7", LIMITS));
      assert.deepEqual([checked.model, checked.droppedEffort], ["grok-4.7-high", dropped]);
    }
    assert.equal("droppedEffort" in accepted(checkCursorModel(withEffort("xhigh"), "grok-4.7", LIMITS)), false);
  });

  it("accepts a body of any form and leaves its refusal to the engine", () => {
    for (const body of [null, undefined, [], [BODY], "text", 7, true, {}, { output_config: null }, { output_config: [] }, { output_config: "low" }]) {
      assert.equal(accepted(checkCursorModel(body, "grok-4.7", LIMITS)).model, "grok-4.7-high");
      refused(checkCursorModel(body, "claude-opus-5-5-high", LIMITS), paidRefusal);
    }
  });

  it("accepts each exact base pool ID when paid models are off", () => {
    for (const id of ["composer-2.5", "cursor-grok-4.5-high", "cursor-grok-4.6-high"]) {
      assert.equal(accepted(checkCursorModel(BODY, id, LIMITS)).model, id);
    }
  });

  it("AC-2: uses the limits of each call, also after an earlier accepted call", () => {
    for (const id of ["claude-opus-5-5-high", "claude-opus-5-5", "gpt-6.3-astra"]) {
      assert.ok(checkCursorModel(BODY, id, PAID).ok, id);
      refused(checkCursorModel(BODY, id, LIMITS), paidRefusal);
      assert.ok(checkCursorModel(BODY, id, PAID).ok, id);
    }
    assert.equal(accepted(checkCursorModel(BODY, BASE_MODEL, { ...LIMITS, maxRunOutputTokens: 9 })).maxRunOutputTokens, 9);
  });

  it("AC-2: checks the billing of the ID that the effort selects", () => {
    const catalog = { ...fakeCatalog, selection: (id: string) => ({ id, params: [] }) };
    assert.equal(accepted(checkCursorModel(BODY, "fixture-version", LIMITS, catalog)).model, "fixture-high");
    refused(checkCursorModel(withEffort("xhigh"), "fixture-version", LIMITS, catalog), paidRefusal);
    assert.equal(accepted(checkCursorModel(withEffort("xhigh"), "fixture-version", PAID, catalog)).model, "fixture-xhigh");
  });

  it("AC-27: refuses an unknown ID and an ID with no SDK selection", () => {
    for (const limits of [LIMITS, PAID]) {
      for (const id of ["", "unknown", "__proto__", "constructor", "claude-opus-5-xhigh"]) refused(checkCursorModel(BODY, id, limits), unverifiedRefusal);
      refused(checkCursorModel(BODY, "fixture-unverified", limits, { ...fakeCatalog, selection: (id) => ({ id, params: [] }) }), unverifiedRefusal);
      refused(checkCursorModel(BODY, "fixture-high", limits, { ...fakeCatalog, selection: () => undefined }), unverifiedRefusal);
    }
  });

  it("asks for a version of a family that has only paid models", () => {
    refused(checkCursorModel(BODY, "opus", LIMITS), paidRefusal);
    refused(checkCursorModel(BODY, "opus", PAID), PIN_REFUSAL);
  });

  it("selects a thinking model for the two efforts that Opus 5 has only with thinking", () => {
    for (const [effort, model] of [["high", "claude-opus-5-high"], ["xhigh", "claude-opus-5-thinking-xhigh"], ["max", "claude-opus-5-thinking-max"]] as const) {
      assert.equal(accepted(checkCursorModel(withEffort(effort), "claude-opus-5", PAID)).model, model);
    }
  });
});
