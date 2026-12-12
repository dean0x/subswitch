import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CODEX_USER_AGENT, loadConfig } from "../../src/config.js";
import {
  classifyError, createLedger, RAISED_UA_FLOOR, VERSION_PATTERN, linkToolResult, modelOutcome, stagePhrase, toolUseFact,
  type ModelId, type StageResult, type TurnObservation,
} from "../../e2e/gates/codex-model-ledger.js";

const TERRA = "gpt-6.1-terra";
const SOL = "gpt-6.2-sol";
const ASTRA = "gpt-6.3-astra";
const OLD_TERRA = "gpt-5.6-terra";
// A pre-floor stage tests the fallback when an upstream refusal gives no version.
const DEFAULT = "0.177.0";
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const modelError = { detail: `The '${TERRA}' model is not supported when using Codex with a ChatGPT account.` };
const versionError = (version: string) => ({ error: { type: "invalid_request_error", message:
  `The '${TERRA}' model requires Codex CLI version ${version} or later.` } });
const classify = (value: unknown, model: ModelId = TERRA) => classifyError(json(value), true, model, DEFAULT);
const refusal: TurnObservation = { kind: "http_error", status: 400, error: { code: "model_unsupported" } };
const failed: TurnObservation = { kind: "transport_failure" };
const completed = {
  kind: "stream", status: 200, terminal: "completed", messageStop: true, toolUse: "none",
  stopReason: "end_turn", linkedToolResult: false, answer: "absent",
} as const;
const read = { ...completed, toolUse: "fixture_read", stopReason: "tool_use" } as const;
const answer = { ...completed, linkedToolResult: true, answer: "contained" } as const;

test("uses the documented default and meets both Codex client floors (TP-39)", () => {
  const config = loadConfig({ env: {}, configPath: "fixture", readFile: () => "{}" });
  assert.ok(config.ok);
  const agent = config.value.config.providers.codex.userAgent;
  assert.equal(agent, DEFAULT_CODEX_USER_AGENT);
  assert.equal(agent, "codex_cli_rs/0.177.3");
  const version = agent.slice("codex_cli_rs/".length);
  assert.match(version, VERSION_PATTERN);
  assert.equal(RAISED_UA_FLOOR, "0.177.1");
  for (const floor of ["0.177.1", RAISED_UA_FLOOR]) {
    assert.ok(version.localeCompare(floor, "en", { numeric: true }) >= 0);
  }
  const ledger = createLedger(version);
  assert.deepEqual(ledger.nextAction(stage1(ledger)), { action: "stop" });
});

test("pins both phrases without a provider token allowance", () => {
  assert.equal(stagePhrase({ variant: "default", version: DEFAULT }),
    "start the Codex model check: at most 4 Codex requests, 0 refreshes, 256 KiB and 60 s per reply, 5 min run, default user agent");
  assert.equal(stagePhrase({ variant: "raised", version: "0.178.1" }),
    "start the Codex model check: at most 4 Codex requests, 0 refreshes, 256 KiB and 60 s per reply, 5 min run, user agent codex_cli_rs/0.178.1");
});

test("recognizes only a complete and bounded refusal for the requested model", () => {
  assert.deepEqual(classify(modelError), { code: "model_unsupported" });
  assert.deepEqual(classify(versionError("0.178.1")), { code: "client_version", floorVersion: "0.178.1" });
  const atLimit = new Uint8Array(4096).fill(32);
  atLimit.set(json(modelError));
  assert.deepEqual(classifyError(atLimit, true, TERRA, DEFAULT), { code: "model_unsupported" });
  const pastLimit = new Uint8Array(4097).fill(32);
  pastLimit.set(atLimit);
  assert.deepEqual(classifyError(pastLimit, true, TERRA, DEFAULT), { code: "other_4xx" });
  assert.deepEqual(classifyError(atLimit, false, TERRA, DEFAULT), { code: "other_4xx" });
  assert.deepEqual(classifyError(json(modelError).subarray(0, 30), true, TERRA, DEFAULT), { code: "other_4xx" });
  assert.deepEqual(classifyError(Uint8Array.of(0xff), true, TERRA, DEFAULT), { code: "other_4xx" });
  assert.deepEqual(classify(modelError, SOL), { code: "other_4xx" });
});

for (const [label, body] of [
  ["unknown wording", { detail: "Model not found." }],
  ["invalid client schema version", { detail: "Invalid client schema version 0.178.1." }],
  ["unsupported parameter", { detail: `${TERRA} does not support the parameter max_output_tokens.` }],
  ["a parameter error code", { ...modelError, error: { code: "unsupported_parameter" } }],
  ["a conflicting error type", { ...modelError, error: { type: "authentication_error" } }],
  ["a conflicting error message", { ...modelError, ...versionError("0.178.1") }],
  ["two versions", versionError("0.178.1 or 0.179.0")],
  ["no version", versionError("")],
  ["an equal version", versionError(DEFAULT)],
  ["a lower version", versionError("0.176.9")],
  ["a noncanonical version", versionError("00.178.1")],
  ["an undocumented code", { error: { code: "unsupported_model" } }],
] as const) {
  test(`${label} gives an inconclusive model outcome`, () => {
    const error = classify(body);
    assert.deepEqual(error, { code: "other_4xx" });
    assert.equal(modelOutcome("round_trip", { kind: "http_error", status: 400, error }).outcome, "inconclusive");
  });
}

test("requires one Read call with exactly the fixture argument", () => {
  const tool = { name: "Read", input: { file_path: "package.json" } };
  assert.equal(toolUseFact([tool]), "fixture_read");
  assert.equal(toolUseFact([]), "none");
  for (const calls of [[tool, tool], [{ ...tool, name: "read" }],
    [{ ...tool, input: { file_path: "other.json" } }],
    [{ ...tool, input: { ...tool.input, offset: 1 } }]]) {
    assert.equal(modelOutcome("round_trip", { ...read, toolUse: toolUseFact(calls) }, answer).outcome, "inconclusive");
  }
});

test("requires exactly one linked tool result", () => {
  assert.equal(linkToolResult("call-1", ["call-1"]), true);
  assert.equal(linkToolResult(undefined, ["call-1"]), false);
  assert.equal(linkToolResult("", [""]), false);
  for (const ids of [[], ["call-2"], ["call-1", "call-1"]]) {
    assert.equal(modelOutcome("round_trip", read, { ...answer, linkedToolResult: linkToolResult("call-1", ids) }).outcome,
      "inconclusive");
  }
});

test("requires completed upstream and translated replies for every passing model", () => {
  assert.equal(modelOutcome("round_trip", read, answer).outcome, "pass");
  assert.equal(modelOutcome("round_trip", read, { ...answer, answer: "exact" }).outcome, "pass");
  assert.equal(modelOutcome("status", completed).outcome, "pass");
  assert.equal(modelOutcome("round_trip").outcome, "not_sent");
  assert.equal(modelOutcome("status").outcome, "not_sent");
  for (const breakage of [{ terminal: "eof" }, { terminal: "incomplete" }, { terminal: "failed" },
    { messageStop: false }, { status: 201 }] as const) {
    assert.equal(modelOutcome("round_trip", { ...read, ...breakage }, answer).outcome, "inconclusive");
    assert.equal(modelOutcome("round_trip", read, { ...answer, ...breakage }).outcome, "inconclusive");
    assert.equal(modelOutcome("status", { ...completed, ...breakage }).outcome, "inconclusive");
  }
});

for (const status of [400, 404, 422, 401, 403, 408, 429, 500, 503]) {
  test(`status ${status} admits only a recognized turn 1 refusal on 400, 404 or 422`, () => {
    const error = { ...refusal, status };
    const expected = [400, 404, 422].includes(status) ? "confirmed_refusal" : "inconclusive";
    assert.equal(modelOutcome("round_trip", error).outcome, expected);
    assert.equal(modelOutcome("status", error).outcome, expected);
    assert.equal(modelOutcome("round_trip", read, error).outcome, "inconclusive");
  });
}

test("reply failures, cutoffs and missing evidence give no pass or refusal", () => {
  for (const kind of ["transport_failure", "not_event_stream", "no_body", "empty_chunk", "read_error", "decode_error",
    "sse_parse_error", "cutoff_bytes", "cutoff_time", "local_refusal", "missing"] as const) {
    assert.deepEqual(modelOutcome("round_trip", { kind }), { outcome: "inconclusive", code: kind });
    assert.deepEqual(modelOutcome("round_trip", read, { kind }), { outcome: "inconclusive", code: kind });
    assert.deepEqual(modelOutcome("status", { kind }), { outcome: "inconclusive", code: kind });
  }
});

test("a missing call, a wrong stop reason, an absent answer and another tool request do not qualify", () => {
  assert.equal(modelOutcome("round_trip", completed, answer).outcome, "inconclusive");
  assert.equal(modelOutcome("round_trip", { ...read, stopReason: "end_turn" }, answer).outcome, "inconclusive");
  assert.equal(modelOutcome("round_trip", read).outcome, "inconclusive");
  for (const invalid of [{ answer: "absent" }, { answer: "too_long" }, { toolUse: "other" }, { stopReason: "tool_use" }] as const) {
    assert.equal(modelOutcome("round_trip", read, { ...answer, ...invalid }).outcome, "inconclusive");
  }
});

type Ledger = ReturnType<typeof createLedger>;
function send(ledger: Ledger, model: ModelId, turn: 1 | 2, observation: TurnObservation): void {
  assert.deepEqual(ledger.nextSlot(), { model, turn });
  const reserved = ledger.reserve(model, turn);
  assert.ok(reserved.ok);
  assert.ok(reserved.value.finish(observation).ok);
}

function stage1(ledger: Ledger, terra: TurnObservation = refusal, oldTerra: TurnObservation = completed,
  astra: TurnObservation = completed): StageResult {
  send(ledger, TERRA, 1, terra);
  if (terra === read) send(ledger, TERRA, 2, answer);
  send(ledger, ASTRA, 1, astra);
  send(ledger, OLD_TERRA, 1, oldTerra);
  return ledger.finishStage();
}

test("the default plan counts four sends and refuses wrong, duplicate and extra slots", () => {
  const ledger = createLedger(DEFAULT);
  assert.equal(ledger.reserve(ASTRA, 1).ok, false);
  assert.equal(ledger.reserve(TERRA, 2).ok, false);
  const first = ledger.reserve(TERRA, 1);
  assert.ok(first.ok);
  assert.equal(ledger.sent, 1);
  assert.equal(ledger.reserve(TERRA, 1).ok, false);
  assert.equal(ledger.reserve(TERRA, 2).ok, false);
  assert.ok(first.value.finish(read).ok);
  assert.equal(first.value.finish(refusal).ok, false);
  send(ledger, TERRA, 2, answer);
  send(ledger, ASTRA, 1, failed);
  send(ledger, OLD_TERRA, 1, failed);
  assert.equal(ledger.reserve(OLD_TERRA, 1).ok, false);
  assert.equal(ledger.sent, 4);
  const result = ledger.finishStage();
  assert.equal(result.sent, 4);
  assert.equal(ledger.checkIntegrity(result), true);
  assert.deepEqual(ledger.nextAction(result), { action: "row_a" });
  assert.equal(ledger.selectRow(result), "row_a");
  assert.equal(ledger.openStage2(result).ok, false);
});

test("the default plan spends three slots when Terra turn 1 fails", () => {
  const ledger = createLedger(DEFAULT);
  const result = stage1(ledger, failed);
  assert.deepEqual(result.slots, [{ model: TERRA, turn: 1 }, { model: ASTRA, turn: 1 }, { model: OLD_TERRA, turn: 1 }]);
  assert.equal(result.sent, 3);
  assert.equal(ledger.checkIntegrity(result), true);
  assert.deepEqual(ledger.nextAction(result), { action: "stop" });
  assert.equal(ledger.openStage2(result).ok, false);
  assert.equal(ledger.sent, 3);
});

test("the raised variant uses the higher floor and only a version above the default", () => {
  for (const [floorVersion, version] of [["0.177.0", "0.177.1"], ["0.200.1", "0.200.1"], ["0.99.0", undefined]] as const) {
    const ledger = createLedger("0.176.0");
    const result = stage1(ledger, { ...refusal, error: { code: "client_version", floorVersion } });
    if (version === undefined) {
      assert.deepEqual(ledger.nextAction(result), { action: "stop" });
      assert.equal(ledger.openStage2(result).ok, false);
    } else {
      assert.deepEqual(ledger.nextAction(result), { action: "raised_run", version });
      assert.deepEqual(ledger.openStage2(result), { ok: true, value: { variant: "raised", version } });
    }
  }
  for (const defaultVersion of ["0.177.1", "0.200.0"]) {
    const ledger = createLedger(defaultVersion);
    assert.deepEqual(ledger.nextAction(stage1(ledger)), { action: "stop" });
  }
  assert.equal(createLedger("invalid").reserve(TERRA, 1).ok, false);
});

test("opens stage 2 only once from an issued refusal in the same check", () => {
  const ledger = createLedger(DEFAULT);
  assert.equal(ledger.openStage2().ok, false);
  assert.equal(ledger.sent, 0);
  assert.equal(ledger.openStage2(stage1(createLedger(DEFAULT))).ok, false);
  assert.equal(ledger.sent, 0);
  const result = stage1(ledger);
  assert.equal(ledger.openStage2({ ...result }).ok, false);
  assert.equal(ledger.sent, 3);
  assert.equal(ledger.selectRow(result), "stop");
  assert.ok(ledger.openStage2(result).ok);
  assert.equal(ledger.openStage2(result).ok, false);
  assert.equal(ledger.sent, 3);
  send(ledger, TERRA, 1, refusal);
  assert.equal(ledger.openStage2(result).ok, false);
  assert.equal(ledger.sent, 4);
});

for (const item of [
  { label: "Terra and Sol pass", terra: read, terra2: answer, sol: read, sol2: answer, sent: 4, row: "row_b" },
  { label: "Sol turn 1 fails", terra: read, terra2: answer, sol: failed, sent: 3, row: "stop" },
  { label: "Sol turn 2 fails", terra: read, terra2: answer, sol: read, sol2: failed, sent: 4, row: "stop" },
  { label: "Terra turn 2 fails", terra: read, terra2: failed, sent: 2, row: "stop" },
  { label: "Terra is refused", terra: refusal, sent: 1, row: "row_c" },
  { label: "Terra turn 1 is inconclusive", terra: failed, sent: 1, row: "stop" },
] as const) {
  test(`raised plan sends ${item.sent} and selects ${item.row} when ${item.label}`, () => {
    const ledger = createLedger(DEFAULT);
    const first = stage1(ledger, refusal, completed, failed);
    assert.ok(ledger.openStage2(first).ok);
    assert.equal(ledger.reserve(SOL, 1).ok, false);
    send(ledger, TERRA, 1, item.terra);
    if ("terra2" in item) send(ledger, TERRA, 2, item.terra2);
    if ("sol" in item) send(ledger, SOL, 1, item.sol);
    if ("sol2" in item) send(ledger, SOL, 2, item.sol2);
    assert.equal(ledger.reserve(SOL, 1).ok, false);
    assert.equal(ledger.reserve(SOL, 2).ok, false);
    const second = ledger.finishStage();
    assert.equal(second.sent, item.sent);
    assert.equal(ledger.sent, 3 + item.sent);
    assert.equal(ledger.checkIntegrity(second, first), true);
    assert.equal(ledger.selectRow(first, second), item.row);
  });
}

test("row C needs a passed old Terra status check", () => {
  const ledger = createLedger(DEFAULT);
  const first = stage1(ledger, refusal, { ...completed, terminal: "eof" });
  assert.ok(ledger.openStage2(first).ok);
  send(ledger, TERRA, 1, refusal);
  assert.equal(ledger.selectRow(first, ledger.finishStage()), "stop");
});

test("an unclassified refusal cannot select row C at either stage", () => {
  const unknown: TurnObservation = { kind: "http_error", status: 400, error: classify({ detail: "Unknown model." }) };
  const ineligible = createLedger(DEFAULT);
  assert.equal(ineligible.openStage2(stage1(ineligible, unknown)).ok, false);
  const ledger = createLedger(DEFAULT);
  const first = stage1(ledger);
  assert.ok(ledger.openStage2(first).ok);
  send(ledger, TERRA, 1, unknown);
  assert.equal(ledger.selectRow(first, ledger.finishStage()), "stop");
});

test("rejects inconsistent counts, slots, variants, versions and predecessors before row selection", () => {
  const ledger = createLedger(DEFAULT);
  const first = stage1(ledger);
  assert.ok(ledger.openStage2(first).ok);
  send(ledger, TERRA, 1, refusal);
  const second = ledger.finishStage();
  assert.equal(ledger.selectRow(first, second), "row_c");
  for (const invalid of [{ sent: 2 }, { slots: [{ model: SOL, turn: 1 }] }, { variant: "default" },
    { version: DEFAULT }, { predecessor: undefined }] as const) {
    assert.equal(ledger.checkIntegrity({ ...second, ...invalid }, first), false);
    assert.equal(ledger.selectRow(first, { ...second, ...invalid }), "stop");
  }
  assert.equal(ledger.checkIntegrity(second), false);
  assert.equal(ledger.checkIntegrity(second, stage1(createLedger(DEFAULT))), false);
  assert.equal(ledger.selectRow({ ...first, sent: 4 }, second), "stop");
  assert.equal(ledger.checkIntegrity({ ...first, version: "0.150.0" }), false);
  assert.deepEqual(ledger.nextAction({ ...first, version: "0.150.0" }), { action: "stop" });
  assert.equal(ledger.checkIntegrity(first, first), false);
});

for (const failure of ["gate", "cleanup", "evidence"] as const) {
  test(`${failure} failure invalidates a stage even with otherwise positive replies`, () => {
    const ledger = createLedger(DEFAULT);
    send(ledger, TERRA, 1, read);
    send(ledger, TERRA, 2, answer);
    send(ledger, ASTRA, 1, completed);
    send(ledger, OLD_TERRA, 1, completed);
    const result = ledger.finishStage(failure);
    assert.deepEqual(result.outcomes[TERRA], { outcome: "inconclusive", code: failure });
    assert.equal(ledger.checkIntegrity(result), false);
    assert.equal(ledger.selectRow(result), "stop");
    const raised = createLedger(DEFAULT);
    const first = stage1(raised);
    assert.ok(raised.openStage2(first).ok);
    send(raised, TERRA, 1, refusal);
    assert.equal(raised.selectRow(first, raised.finishStage(failure)), "stop");
  });
}

test("a preview cannot authorize stage 2 and the final snapshot keeps a run failure", () => {
  const ledger = createLedger(DEFAULT);
  send(ledger, TERRA, 1, refusal);
  send(ledger, ASTRA, 1, completed);
  send(ledger, OLD_TERRA, 1, completed);
  const preview = ledger.snapshot();
  assert.equal(preview.sent, 3);
  assert.equal(preview.outcomes[TERRA]?.outcome, "confirmed_refusal");
  assert.equal(ledger.checkIntegrity(preview), false);
  assert.equal(ledger.openStage2(preview).ok, false);
  const final = ledger.finishStage("evidence");
  assert.equal(ledger.snapshot(), final);
  assert.equal(ledger.openStage2(final).ok, false);
});

test("a version refusal cannot name a floor the raised stage already meets", () => {
  const ledger = createLedger(DEFAULT);
  const first = stage1(ledger);
  assert.ok(ledger.openStage2(first).ok);
  send(ledger, TERRA, 1, { ...refusal, error: { code: "client_version", floorVersion: "0.177.1" } });
  const second = ledger.finishStage();
  assert.deepEqual(second.outcomes[TERRA], { outcome: "inconclusive", code: "other_4xx" });
  assert.equal(ledger.selectRow(first, second), "stop");
});

test("an unfinished reservation or missing required slots stops row selection", () => {
  const ledger = createLedger(DEFAULT);
  const reserved = ledger.reserve(TERRA, 1);
  assert.ok(reserved.ok);
  const result = ledger.finishStage();
  assert.equal(result.sent, 1);
  assert.deepEqual(result.outcomes[TERRA], { outcome: "inconclusive", code: "missing" });
  assert.equal(reserved.value.finish(refusal).ok, false);
  assert.equal(ledger.selectRow(result), "stop");
  const partial = createLedger(DEFAULT);
  send(partial, TERRA, 1, read);
  send(partial, TERRA, 2, answer);
  assert.equal(partial.selectRow(partial.finishStage()), "stop");
});
