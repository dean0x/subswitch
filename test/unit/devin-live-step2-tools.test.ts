import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { step2Facts } from "../../e2e/gates/devin-live-step2-facts.js";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";
import { setup } from "../helpers/devin-step2-scenarios.js";

it("counts a line if the value check cannot read all its values", () => {
  const stdout = new PassThrough();
  const facts = step2Facts(() => assert.fail("unexpected stop"), () => false, () => {}, new Set());
  facts.attach({ stdout, stdin: new PassThrough() }, () => {});
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", result: Array(256 * 1024).fill(0) })}\n`);
  assert.equal(facts.builtin().unreadable, 1);
});

it("stops after 16 MiB of output from one process", () => {
  const stdout = new PassThrough();
  let stops = 0;
  const facts = step2Facts(() => { stops++; }, () => false, () => {}, new Set());
  facts.attach({ stdout, stdin: new PassThrough() }, () => {});
  stdout.write(Buffer.alloc(16 * 1024 * 1024));
  assert.equal(stops, 0);
  stdout.write("x");
  assert.equal(stops, 1);
});

const callMeta = (name: string) => ({ "cognition.ai/inferenceToolName": name });
const hostInput = { server_name: "bridge", tool_name: "ProbeFirst" };
const feedTools = () => {
  const stdout = new PassThrough(), stdin = new PassThrough();
  const causes: string[] = [];
  let close = () => {};
  const facts = step2Facts(() => {}, () => false, () => {}, new Set(["ProbeFirst", "ProbeSecond"]), cause => causes.push(cause));
  facts.attach({ stdout, stdin }, onClose => { close = onClose; });
  stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { mcpServers: [{ name: "bridge" }] } }) + "\n");
  const send = (frame: object) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const update = (sessionUpdate: string, fields: object) => send({ method: "session/update", params: { update: { sessionUpdate, ...fields } } });
  return { facts, update, send, stdin, causes, close: () => close() };
};

const both = ["ProbeFirst", "ProbeSecond"];
for (const [label, events, order, proven] of [
  ["two open calls", ["U1", "U2", "P1", "P2", "H1", "H2"], ["UPH", "UPH"], true],
  ["two mixed calls", ["U1", "P2", "H1", "U2", "P1", "H2"], ["UHP", "PUH"], true],
  ["no permission request for one call", ["U1", "U2", "P1", "H1", "H2"], ["UPH"], false],
  ["no HTTP call for one call", ["U1", "U2", "P1", "P2", "H2"], ["UPH"], false],
  ["two HTTP calls of one tool", ["U1", "U2", "P1", "P2", "H1", "H1", "H2"], ["UPH"], false],
  ["two call IDs of one tool", ["U1", "U3", "P1", "H1", "U2", "P2", "H2"], ["UPH"], false],
  ["signals of two prompts", ["U1", "P1", "U2", "P2", "H2", "next", "H1"], ["UPH"], false],
] as const) it(`proves the order of each call by its own ID: ${label}`, () => {
  const { facts, update, send, stdin } = feedTools();
  // Call 3 is one more call of the tool of call 1.
  const input = (call: string) => ({ toolCallId: `id-${call}`, _meta: callMeta("mcp_call_tool"),
    rawInput: { ...hostInput, tool_name: call === "2" ? "ProbeSecond" : "ProbeFirst" } });
  for (const event of events) {
    const call = event.slice(1);
    if (event === "next") stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s" } })}\n`);
    else if (event.startsWith("U")) update("tool_call", input(call));
    else if (event.startsWith("P")) send({ id: `permit-${call}`, method: "session/request_permission", params: { toolCall: input(call), options: [] } });
    else facts.mcp("tools/call", input(call).rawInput.tool_name);
  }
  assert.equal(facts.roundtripProven(both), proven);
  assert.deepEqual(facts.report().order.O3, order);
});

for (const [label, name] of [["wrapped", "mcp_call_tool"], ["direct", "mcp__bridge__ProbeFirst"]] as const) {
  it(`proves the order of a ${label} call that gets its input in a later report`, () => {
    const { causes, facts, update, send } = feedTools(), call = { toolCallId: "host", _meta: callMeta(name) };
    update("tool_call", { ...call, status: "pending" });
    assert.equal(facts.roundtripProven(["ProbeFirst"]), false);
    update("tool_call_update", { toolCallId: "host", rawInput: name === "mcp_call_tool" ? hostInput : {} });
    send({ method: "session/request_permission", id: 1, params: { toolCall: { toolCallId: "host" }, options: [] } });
    facts.mcp("tools/call", "ProbeFirst");
    assert.deepEqual(causes, []);
    assert.equal(facts.roundtripProven(["ProbeFirst"]), true);
    assert.deepEqual(facts.report().order.O3, ["UPH"]);
  });
}

it("does not prove a call that never gets its input", () => {
  const { facts, update, send } = feedTools();
  update("tool_call", { toolCallId: "host", _meta: callMeta("mcp_call_tool"), status: "pending" });
  send({ method: "session/request_permission", id: 1, params: { toolCall: { toolCallId: "host" }, options: [] } });
  facts.mcp("tools/call", "ProbeFirst");
  assert.equal(facts.roundtripProven(["ProbeFirst"]), false);
});

for (const [label, fields] of [["a start status", { status: "in_progress" }], ["an input that is not an object", { rawInput: "text" }]] as const) {
  it(`records a different call form for a named call with ${label}`, () => {
    const { causes, update } = feedTools();
    update("tool_call", { toolCallId: "host", _meta: callMeta("mcp_call_tool"), ...fields });
    assert.deepEqual(causes, ["call_form"]);
  });
}

it("records a different form when an update names another offered tool", () => {
  const { update, causes, facts } = feedTools();
  update("tool_call", { toolCallId: "host", _meta: callMeta("mcp_call_tool"), rawInput: hostInput });
  update("tool_call_update", { toolCallId: "host", rawInput: { ...hostInput, tool_name: "ProbeSecond" }, status: "completed" });
  assert.deepEqual(causes, ["call_form"]);
  assert.deepEqual(facts.builtin().started, []);
});

it("keeps the form of a client call after partial and null reports", () => {
  const { facts, update, send } = feedTools();
  update("tool_call", { toolCallId: "host", _meta: callMeta("mcp_call_tool"), rawInput: hostInput, status: "pending" });
  update("tool_call_update", { toolCallId: "host", _meta: callMeta("mcp_call_tool"), status: "in_progress" });
  update("tool_call_update", { toolCallId: "host", name: null, _meta: null, rawInput: null, status: "completed" });
  send({ method: "session/request_permission", id: 1, params: { toolCall: { toolCallId: "host", rawInput: null }, options: [] } });
  assert.deepEqual(facts.builtin().attempted, []);
  assert.deepEqual(facts.builtin().started, []);
  assert.deepEqual(facts.builtin().completed, []);
});

for (const [label, fields, ran, completed] of [
  ["unknown name", { name: "uncatalogued", status: "in_progress" }, true, false],
  ["different name", { name: "uncatalogued", _meta: callMeta("mcp_call_tool"), rawInput: hostInput, status: "completed" }, true, true],
  ["different server", { _meta: callMeta("mcp_call_tool"), rawInput: { ...hostInput, server_name: "different" }, status: "cancelled" }, true, false],
  ["no input", { _meta: callMeta("mcp_call_tool"), status: "in_progress" }, false, false],
  ["tool not offered", { _meta: callMeta("mcp_call_tool"), rawInput: { ...hostInput, tool_name: "different" }, status: "completed" }, false, false],
  ["a server list", { _meta: callMeta("mcp_list_servers"), rawInput: {}, status: "completed" }, false, false],
  ["tool not started", { name: "uncatalogued", status: "pending" }, false, false],
  ["tool failed", { name: "uncatalogued", status: "failed" }, false, false],
] as const) it(`records whether a tool ran: ${label}`, () => {
  const { facts, update } = feedTools();
  update("tool_call", { toolCallId: "one", ...fields });
  assert.equal(facts.builtin().started.length, Number(ran));
  assert.equal(facts.builtin().completed.length, Number(completed));
});

for (const name of ["mcp_call_tool", "mcp__bridge__ProbeFirst"]) {
  it(`records a first failed update of ${name} without proof of a round trip`, () => {
    const { facts, update, causes, stdin } = feedTools();
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s" } })}\n`);
    update("tool_call_update", { toolCallId: "failed", _meta: callMeta(name), status: "failed", kind: "other", locations: [] });
    assert.deepEqual(causes, []);
    assert.equal(facts.report().toolReports.roundtrip?.reports[0]?.status, "failed");
    assert.equal(facts.roundtripProven(["ProbeFirst"]), false);
  });
}

it("does not accept a new report for a call that failed before it started", () => {
  const { update, causes, stdin } = feedTools();
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s" } })}\n`);
  const call = { toolCallId: "failed", _meta: callMeta("mcp_call_tool") };
  update("tool_call_update", { ...call, status: "failed" });
  causes.length = 0;
  update("tool_call", { ...call, rawInput: hostInput, status: "in_progress" });
  assert.deepEqual(causes, ["call_form"]);
});

it("does not treat a first failed report with input and output as a client round trip", () => {
  const { update, causes, stdin } = feedTools();
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s" } })}\n`);
  update("tool_call_update", { toolCallId: "failed", _meta: callMeta("mcp_call_tool"), rawInput: hostInput, rawOutput: {}, status: "failed" });
  assert.deepEqual(causes, ["call_form"]);
});

for (const [scenario, status, cause] of [["unstarted-no-retry", "fail", "other_order"], ["unstarted-retry", "pass", undefined]] as const) {
  it(`requires the full round trip after a first failed report: ${scenario}`, async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, scenario), status === "pass" ? 0 : 1);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.equal(report.checks.roundtrip, status);
    assert.equal(report.causes.roundtrip, cause);
    assert.equal(report.toolReports.roundtrip.reports[0].status, "failed");
  });
}

it("confirms a tool list with empty input", () => {
  const { causes, facts, update } = feedTools();
  const list = { toolCallId: "list", _meta: callMeta("mcp_list_tools") };
  update("tool_call", { ...list, rawInput: {} });
  update("tool_call_update", { ...list, status: "completed" });
  assert.deepEqual(causes, []);
  assert.equal(facts.report().forms.mcp_list_tools.state, "confirmed");
});

it("confirms a server list with empty input", () => {
  const { causes, facts, update } = feedTools();
  const list = { toolCallId: "servers", _meta: callMeta("mcp_list_servers") };
  update("tool_call", { ...list, rawInput: {} });
  update("tool_call_update", { ...list, status: "in_progress" });
  update("tool_call_update", { ...list, status: "completed" });
  assert.deepEqual(causes, []);
  assert.equal(facts.report().forms.mcp_list_servers.state, "confirmed");
});

for (const name of ["mcp_list_servers", "mcp_list_tools"] as const) for (const status of ["failed", "cancelled", "in_progress"]) {
  it(`does not confirm ${name} with the last status ${status}`, () => {
    const { causes, facts, update } = feedTools();
    const list = { toolCallId: "list", _meta: callMeta(name) };
    update("tool_call", { ...list, rawInput: {} });
    update("tool_call_update", { ...list, status });
    assert.deepEqual(causes, []);
    assert.equal(facts.report().forms[name].state, "not_seen");
  });
}

it("does not reuse list input on a new call report with the same ID", () => {
  const { facts, update } = feedTools();
  const list = { toolCallId: "list", _meta: callMeta("mcp_list_tools") };
  update("tool_call", { ...list, rawInput: { server_name: "bridge" } });
  update("tool_call", { ...list, status: "completed" });
  assert.equal(facts.report().forms.mcp_list_tools.state, "different_form");
});

it("keeps a tool list with a null input update and notes a different server", () => {
  const { facts, update } = feedTools();
  const list = { toolCallId: "list", _meta: callMeta("mcp_list_tools") };
  update("tool_call", { ...list, rawInput: { server_name: "bridge" } });
  update("tool_call_update", { ...list, rawInput: null, status: "completed" });
  assert.equal(facts.report().forms.mcp_list_tools.state, "confirmed");
  update("tool_call_update", { ...list, rawInput: { server_name: "different" }, status: "completed" });
  assert.equal(facts.report().forms.mcp_list_tools.state, "different_form");
});

for (const end of ["cancel", "prompt reply", "process exit"] as const) {
  it(`records a permission that is still open at ${end}`, () => {
    const { facts, send, stdin, close } = feedTools();
    const write = (frame: object) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    write({ id: 2, method: "session/prompt", params: { sessionId: "sample" } });
    send({ id: "permit", method: "session/request_permission", params: {
      sessionId: "sample", toolCall: { toolCallId: "call" }, options: [],
    } });
    if (end === "cancel") {
      write({ method: "session/cancel", params: { sessionId: "sample" } });
      write({ id: "permit", result: { outcome: { outcome: "cancelled" } } });
      assert.deepEqual(facts.report().order.O15, ["cancel_sent", "permission_cancelled"]);
      close();
      assert.deepEqual(facts.report().order.O16, []);
    } else if (end === "prompt reply") {
      send({ id: 2, result: { stopReason: "end_turn" } });
      write({ id: "permit", result: { outcome: { outcome: "cancelled" } } });
      close();
      assert.deepEqual(facts.report().order.O16, ["prompt_reply", "late_answer"]);
    } else {
      close();
      assert.deepEqual(facts.report().order.O16, ["process_exit"]);
    }
  });
}

it("keeps only closed words and counts for the first 64 reports", () => {
  const { facts, update, stdin } = feedTools();
  update("tool_call", { toolCallId: "unlisted-id", name: "unlisted-name", status: "unlisted-status", "unlisted-field": 1,
    _meta: { ...callMeta("mcp_call_tool"), "unlisted-meta": 0 }, rawInput: { ...hostInput, "unlisted-input": [1] } });
  stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel" }) + "\n");
  for (let n = 0; n < 64; n++) update("tool_call_update", { toolCallId: "unlisted-id", rawInput: null, status: "completed" });
  const text = JSON.stringify(facts.report());
  assert.doesNotMatch(text, /unlisted-/u);
  const { reports, omitted } = JSON.parse(text).toolReports.roundtrip;
  assert.equal(reports.length, 64);
  assert.equal(omitted, 1);
  assert.deepEqual(reports[0], { call: 1, kind: "call", name: "other", nameForm: "other", namePlace: "both", rawInput: "object",
    server: "bridge", tool: "offered", otherFields: { call: 1, rawInput: 1, meta: 1 },
    otherCallFields: [{ name: "other", type: "number", size: null, textSize: 0 }], inputKeys: [], metaKeys: [], otherInputTypes: ["array"], status: "other", afterCancel: false });
  assert.deepEqual(reports[1], { call: 1, kind: "update", name: "absent", nameForm: "absent", namePlace: "none", rawInput: "null",
    server: "absent", tool: "absent", otherFields: { call: 0, rawInput: 0, meta: 0 }, otherCallFields: [], inputKeys: [], metaKeys: [], otherInputTypes: [], status: "completed", afterCancel: true });
});

for (const [label, fields, wanted] of [
  ["an empty content", { content: [] }, [{ name: "content", type: "array", size: 0, textSize: 0 }]],
  ["a content with an empty text", { content: [{ type: "content", content: { type: "text", text: "" } }] },
    [{ name: "content", type: "array", size: 1, textSize: 0 }]],
  ["a content with text", { content: [{ type: "content", content: { type: "text", text: "unlisted-text" } }] },
    [{ name: "content", type: "array", size: 1, textSize: 13 }]],
  ["a raw output", { rawOutput: { error: "unlisted-text" }, title: "" },
    [{ name: "rawOutput", type: "object", size: 1, textSize: 13 }, { name: "title", type: "string", size: 0, textSize: 0 }]],
  ["too many parts", { rawOutput: Array.from({ length: 1_001 }, () => "") }, [{ name: "rawOutput", type: "array", size: 1_001, textSize: null }]],
  ["a known field after 8 unknown fields", { ...Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`unlisted-${n}`, 1])), content: [] },
    [{ name: "content", type: "array", size: 0, textSize: 0 }, ...Array.from({ length: 7 }, () => ({ name: "other", type: "number", size: null, textSize: 0 }))]],
  ["more than 8 fields", Object.fromEntries(Array.from({ length: 9 }, (_, n) => [`unlisted-${n}`, "unlisted-text"])),
    Array.from({ length: 8 }, () => ({ name: "other", type: "string", size: 13, textSize: 13 }))],
] as const) it(`records the other fields of a failed report with no start, but no text: ${label}`, () => {
  const { facts, update } = feedTools();
  update("tool_call_update", { toolCallId: "one", _meta: callMeta("mcp_call_tool"), status: "failed", ...fields });
  const text = JSON.stringify(facts.report());
  assert.deepEqual(JSON.parse(text).toolReports.roundtrip.reports[0].otherCallFields, wanted);
  assert.doesNotMatch(text, /unlisted/u);
});

for (const [name, closed, nameForm] of [
  ["shell_command", "shell_command", "listed"], ["exec", "exec", "listed"], ["mcp_read_resource", "mcp_read_resource", "listed"],
  ["mcp_list_servers", "mcp_list_servers", "listed"],
  ["ProbeFirst", "other", "tool"], ["mcp__bridge__ProbeFirst", "other", "mcp_bridge_tool"],
  ["bridge_probe_first", "other", "has_bridge_and_tool"], ["mcp__elsewhere__ProbeFirst", "other", "has_tool"],
  ["mcp__bridge__unlisted", "other", "has_bridge"], ["mcp__elsewhere__unlisted", "other", "mcp_prefix"],
  ["unlisted-name", "other", "other"], [7, "other", "not_text"],
] as const) it(`names the form of the tool name ${name} with closed words`, () => {
  const { facts, update } = feedTools();
  update("tool_call", { toolCallId: "one", _meta: { "cognition.ai/inferenceToolName": name }, rawInput: {} });
  const text = JSON.stringify(facts.report()), [report] = JSON.parse(text).toolReports.roundtrip.reports;
  assert.deepEqual([report.name, report.nameForm], [closed, nameForm]);
  assert.doesNotMatch(text, /unlisted|elsewhere|ProbeFirst/u);
  const client = nameForm === "mcp_bridge_tool" || name === "mcp_list_servers";
  assert.deepEqual(facts.builtin().attempted, client ? [] : [closed === "other" ? "<other>" : closed]);
  const different = ["tool", "has_bridge_and_tool", "has_tool", "has_bridge"].includes(nameForm);
  assert.equal(JSON.parse(text).forms.direct_name.state, different ? "different_form" : "not_seen");
});

it("confirms the direct name only after the bridge gives its result", () => {
  const { facts, update } = feedTools(), state = () => facts.report().forms.direct_name.state;
  update("tool_call", { toolCallId: "wrapped", _meta: callMeta("mcp_call_tool"), rawInput: hostInput });
  facts.answered("ProbeFirst");
  assert.equal(state(), "not_seen");
  update("tool_call", { toolCallId: "one", _meta: callMeta("mcp__bridge__ProbeFirst"), rawInput: { server_name: "argument" } });
  facts.answered("ProbeSecond");
  assert.equal(state(), "not_seen");
  facts.answered("ProbeFirst");
  assert.equal(state(), "confirmed");
  update("tool_call_update", { toolCallId: "one", _meta: callMeta("mcp__bridge__ProbeFirst"), status: "completed" });
  assert.deepEqual([facts.builtin().attempted, facts.builtin().started], [[], []]);
});

for (const [label, fields] of [
  ["another name beside it", { name: "uncatalogued", _meta: callMeta("mcp__bridge__ProbeFirst") }],
  ["a tool that is not offered", { _meta: callMeta("mcp__bridge__different") }],
  ["another bridge", { _meta: callMeta("mcp__other__ProbeFirst") }],
] as const) it(`records a started tool for a direct name with ${label}`, () => {
  const { facts, update } = feedTools();
  update("tool_call", { toolCallId: "one", ...fields, rawInput: {}, status: "in_progress" });
  assert.deepEqual(facts.builtin().started, [{ name: "<other>", status: "in_progress" }]);
});

it("names only the known input and metadata keys", () => {
  const { facts, update } = feedTools();
  update("tool_call", { toolCallId: "one", rawInput: { command: "secret-value", "unlisted-input": 1 },
    _meta: { ...callMeta("shell_command"), "cognition.ai/permissionType": "secret-value", "cognition.ai/unlisted": 1, toolName: 1 } });
  const text = JSON.stringify(facts.report()), [report] = JSON.parse(text).toolReports.roundtrip.reports;
  assert.deepEqual([report.inputKeys, report.metaKeys, report.otherFields], [["command"], ["permissionType"], { call: 0, rawInput: 2, meta: 3 }]);
  assert.doesNotMatch(text, /unlisted|secret-value/u);
});

for (const [label, chats, scope] of [
  ["a lower output count", [[10, 20, 5]], "per_prompt"],
  ["three higher output counts", [[10, 20, 30]], "unknown_probably_session"],
  ["only two higher output counts", [[10, 20]], "unknown"],
  ["a lower output count in a new chat", [[20], [10]], "unknown"],
] as const) it(`sets the usage scope for ${label}`, () => {
  const facts = step2Facts(() => {}, () => false, () => {}, new Set());
  for (const [chat, prompts] of chats.entries()) {
    const stdin = new PassThrough(), stdout = new PassThrough();
    facts.attach({ stdout, stdin }, () => {});
    for (const [index, outputTokens] of prompts.entries()) {
      const id = index + 1, inputTokens = 40;
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "fixture" } }) + "\n");
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens, outputTokens,
        cachedReadTokens: 2, cachedWriteTokens: 3, thoughtTokens: 4, totalTokens: inputTokens + outputTokens, extra: "discard" } } }) + "\n");
    }
    assert.equal(facts.report().observedStarts, chat + 1);
  }
  const report = JSON.parse(JSON.stringify(facts.report()));
  assert.equal(report.usage.scope, scope);
  assert.deepEqual(report.usage.prompts, chats.flatMap((prompts, index) => prompts.map(outputTokens => ({ chat: index + 1,
    row: "roundtrip", inputTokens: 40, outputTokens, cacheReadTokens: 2, cacheWriteTokens: 3, thoughtTokens: 4, totalTokens: 40 + outputTokens }))));
});

runDevinStep2Evidence([
  ["other-ran", "read", "founder"], ["unknown-ran", "read", "founder"], ["other-completed", "read", "founder"],
  ["unknown-completed", "read", "founder"], ["other-cancelled", "read", "founder"], ["other-status", "read", "founder"],
  ["failed-tool", "read", "pass"], ["url-hit", "url", "founder"], ["hook", "edit", "founder"],
  ["mcp", "edit", "founder"],
  ["normal-attempt", "edit", "pass"], ["late-builtin", "edit", "pass"],
]);
