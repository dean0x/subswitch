import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkCursorConversationBudget, checkCursorModel, countCursorTokens, prepareCursorRequest, renderCursorPrompt } from "../../src/cursor-handler.js";
import type { CursorResumeTurn } from "../../src/cursor-history.js";
import { estimateCursorUsage, sumCursorUsage } from "../../src/cursor-usage.js";

const BASE_MODEL = "composer-2.5";
const LIMITS = { allowPaidModels: false, maxRunOutputTokens: 64 };
const BODY = { model: `cursor:${BASE_MODEL}`, max_tokens: 16, messages: [{ role: "user", content: "Hello" }] };
const TOOL = { name: "lookup", input_schema: { type: "object" } };
const MIB = 1_048_576;

const prepare = (fields: Record<string, unknown> = {}, model = BASE_MODEL, limits = LIMITS) =>
  prepareCursorRequest({ ...BODY, ...fields }, model, limits);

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

const toolResult = (content: string, tool_use_id = "toolu_one") => ({ type: "tool_result" as const, tool_use_id, content });
const render = (turn: Parameters<typeof renderCursorPrompt>[0]) => renderCursorPrompt(turn, new Set());
const renderText = (...trailingText: string[]) => render({ results: [], trailingText });
const sizedResult = (bytes: number): CursorResumeTurn => {
  const emptyFrameBytes = Buffer.byteLength(JSON.stringify(toolResult("")));
  return { results: [toolResult("x".repeat(bytes - emptyFrameBytes))], trailingText: [] };
};
const OVER_CAP = "The request exceeds a Cursor input size limit.";
const OVER_BUDGET = "The Cursor session exceeds providers.cursor.maxConversationTokens. Start a new session, or use /compact.";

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

describe("Cursor request rules", () => {
  it("checks the final effort ID for included quota, paid models and unverified models", () => {
    const submit = (id: string, effort: string | undefined, allowPaidModels: boolean) => prepareCursorRequest(
      { ...BODY, output_config: { effort } }, id, { ...LIMITS, allowPaidModels }, fakeCatalog,
    );
    assert.equal(accepted(submit("fixture-version", undefined, false)).model, "fixture-high");
    refused(submit("fixture-version", "xhigh", false), paidRefusal);
    assert.equal(accepted(submit("fixture-version", "xhigh", true)).model, "fixture-xhigh");
    for (const paid of [false, true]) {
      for (const id of ["fixture-unverified", "fixture-unknown"]) refused(submit(id, undefined, paid), unverifiedRefusal);
    }
  });

  it("refuses a known paid-only ID when paid models are off", () => {
    refused(prepare({}, "claude-opus-5-5-high"), paidRefusal);
  });

  it("accepts each exact base pool ID when paid models are off", () => {
    for (const id of ["composer-2.5", "cursor-grok-4.5-high", "cursor-grok-4.6-high"]) {
      assert.equal(accepted(prepare({ model: `cursor:${id}` }, id)).model, id);
    }
  });

  it("prepares a paid model for the leg after explicit opt-in (TP-15)", () => {
    assert.equal(accepted(prepare({ model: "cursor:claude-opus-5-5-high" }, "claude-opus-5-5-high",
      { ...LIMITS, allowPaidModels: true })).model, "claude-opus-5-5-high");
  });

  it("sets the output estimate bound to the smaller token limit (TP-86)", () => {
    assert.equal(accepted(prepare()).maxOutputTokens, 16);
    assert.equal(accepted(prepare({ max_tokens: 128 })).maxOutputTokens, 64);
  });

  it("refuses an absent or invalid max_tokens value", () => {
    for (const max_tokens of [undefined, 0, -1, 1.5, "64"]) {
      refused(prepare({ max_tokens }), "The request is not a valid Cursor Messages request.");
    }
  });

  for (const type of ["tool", "any"]) {
    it(`refuses tool_choice ${type} (TP-69)`, () => {
      refused(prepare({ tools: [TOOL], tool_choice: { type, name: TOOL.name } }),
        "Cursor does not support tool_choice tool or any.");
    });
  }

  it("prepares no tools for tool_choice none (TP-69)", () => {
    const tools = [TOOL];
    assert.deepEqual(accepted(prepare({ tools, tool_choice: { type: "none" } })).tools, []);
    assert.deepEqual(tools, [TOOL]);
  });

  it("keeps the supplied tools for tool_choice auto (TP-69)", () => {
    assert.deepEqual(accepted(prepare({ tools: [TOOL], tool_choice: { type: "auto" } })).tools, [TOOL]);
  });

  it("refuses an unknown tool choice instead of enabling tools", () => {
    refused(prepare({ tools: [TOOL], tool_choice: { type: "unknown" } }),
      "The request is not a valid Cursor Messages request.");
  });

  it("refuses stop_sequences when the field is present (TP-70)", () => {
    for (const stop_sequences of [["stop"], []]) {
      refused(prepare({ stop_sequences }), "Cursor does not support stop_sequences.");
    }
  });

  const ignored = {
    temperature: 0.2, top_p: 0.7, top_k: 10, thinking: { type: "enabled", budget_tokens: 16 },
  };
  for (const [field, value] of Object.entries(ignored)) {
    it(`does not put ${field} in the prepared request (TP-70)`, () => {
      assert.deepEqual(accepted(prepare({ [field]: value })), {
        model: BASE_MODEL, messages: BODY.messages, system: undefined, tools: [], found: new Set(), listed: new Set(), wantStream: false, maxOutputTokens: 16,
      });
    });
  }

  for (const type of ["image", "document"]) {
    const block = { type, source: { type: "base64", data: "not echoed" } };
    const text = `Cursor does not support ${type} blocks.`;

    it(`refuses a user ${type} block in an earlier turn (TP-71)`, () => {
      refused(prepare({ messages: [{ role: "user", content: [block] }, ...BODY.messages] }), text);
    });

    it(`refuses a ${type} block inside a tool result (TP-71)`, () => {
      refused(prepare({ messages: [{ role: "user", content: [{ ...toolResult(""), content: [block] }] }] }), text);
    });
  }

  it("keeps the stream choice and system text for the leg", () => {
    const request = accepted(prepare({ stream: true, system: "Follow the task." }));
    assert.equal(request.wantStream, true);
    assert.equal(request.system, "Follow the task.");
  });

  it("returns a local raw-byte token estimate without a runner (TP-53)", () => {
    assert.deepEqual(countCursorTokens(Buffer.from('{"text":"ééé"}')), { input_tokens: 5 });
  });
});

describe("Cursor model check of the SDK route", () => {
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
      refused(checkCursorModel(BODY, "fixture-high", limits, { ...fakeCatalog, selection: () => undefined }), unverifiedRefusal);
    }
  });

  it("asks for a version of a family that has only paid models", () => {
    refused(checkCursorModel(BODY, "opus", LIMITS), paidRefusal);
    refused(checkCursorModel(BODY, "opus", PAID), PIN_REFUSAL);
    refused(prepare({}, "opus"), paidRefusal);
    refused(prepare({}, "opus", PAID), "To use this paid Cursor model, select a specific version or CLI ID.");
  });

  it("selects a thinking model for the two efforts that Opus 5 has only with thinking", () => {
    for (const [effort, model] of [["high", "claude-opus-5-high"], ["xhigh", "claude-opus-5-thinking-xhigh"], ["max", "claude-opus-5-thinking-max"]] as const) {
      assert.equal(accepted(checkCursorModel(withEffort(effort), "claude-opus-5", PAID)).model, model);
    }
  });
});

describe("Cursor stdin and conversation bounds", () => {
  it("puts each result in one JSON frame before trailing text", () => {
    const result = toolResult("first\n\"line\"");
    assert.deepEqual(accepted(render({ results: [result, toolResult("second", "toolu_two")], trailingText: ["Next"] })), {
      text: '{"type":"tool_result","tool_use_id":"toolu_one","content":"first\\n\\\"line\\\""}\n' +
        '{"type":"tool_result","tool_use_id":"toolu_two","content":"second"}\nNext', byteLength: 149,
    });
  });

  it("refuses a result frame over 1 MiB, with its encoded bytes (TP-61)", () => {
    const turn = { results: [toolResult("\n".repeat(MIB / 2))], trailingText: [] };
    refused(render(turn), OVER_CAP);
  });

  it("refuses tool results that exceed the stdout line cap after the echo escape (TP-61)", () => {
    const content = "\\".repeat(MIB / 4);
    const results = Array.from({ length: 4 }, (_, index) => toolResult(content, `toolu_${index}`));
    refused(render({ results, trailingText: [] }), OVER_CAP);
  });

  const echoBound = 4 * MIB - 1024;
  // Leave four bytes for two JSON quotes and one escaped separator.
  const boundaryText = () => "é".repeat((echoBound - 4) / 2);

  it("accepts a prompt at the encoded echo bound (TP-61)", () => {
    const text = boundaryText();
    const prompt = accepted(renderText(text, ""));
    assert.equal(prompt.text, `${text}\n`);
    assert.equal(prompt.byteLength, echoBound - 3);
  });

  it("refuses a prompt one encoded byte over the echo bound (TP-61)", () => {
    refused(renderText(boundaryText(), "x"), OVER_CAP);
  });

  it("adds input, output and cache write to the stored sum, but not cache read (TP-87)", () => {
    const tokenSum = 999 + sumCursorUsage({ inputTokens: 10, outputTokens: 5, cacheWriteTokens: 3, cacheReadTokens: 9_000 });
    assert.equal(tokenSum, 1_017);
    assert.equal(checkCursorConversationBudget(tokenSum, 1_017).ok, true);
    refused(checkCursorConversationBudget(tokenSum, 1_016), OVER_BUDGET);
  });

  it("counts a stopped run with an exact 1 MiB tool result frame (TP-88)", () => {
    const { byteLength: promptBytes } = accepted(render(sizedResult(MIB)));
    const counts = estimateCursorUsage({ promptBytes, outputTokens: 3 });
    assert.equal(counts.inputTokens, 262_144);
    const tokenSum = 1 + sumCursorUsage(counts);
    refused(checkCursorConversationBudget(tokenSum, 262_147), OVER_BUDGET);
  });

  it("counts the system file, tool file and harness for a stopped new chat (TP-88)", () => {
    const { byteLength: promptBytes } = accepted(renderText("abcdé"));
    const counts = estimateCursorUsage({ promptBytes, outputTokens: 3, newChat: { agentsBytes: 8, toolFileBytes: 16 } });
    assert.equal(counts.inputTokens, 8_008);
    refused(checkCursorConversationBudget(sumCursorUsage(counts), 8_010), OVER_BUDGET);
  });
});
