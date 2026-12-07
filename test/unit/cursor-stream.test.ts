import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { test } from "node:test";
import { aggregateFrames } from "../../src/codex-response.js";
import { createCursorStream, type CursorStreamRefusal, type CursorStreamStop, type CursorToolRefusal } from "../../src/cursor-stream.js";
import { assistant, builtins, CHAT_ID, init, LIVE_MCP_FIELDS, liveTool, mcp, result, thinking, tool } from "../fixtures/cursor-events.js";

const wire = (...events: unknown[]): Buffer => Buffer.from(events.map((event) => JSON.stringify(event)).join("\n") + "\n");

const setup = (maxOutputTokens = 20_000,
  options: Pick<Parameters<typeof createCursorStream>[0], "expectedChatId" | "onToolRefusal" | "onStreamRefusal" | "stopOnBuiltinTool"> = {}) => {
  const stops: CursorStreamStop[] = [];
  let time = 0;
  let alarmCount = 0;
  let alarm: { readonly due: number; readonly fire: () => void } | undefined;
  const stream = createCursorStream({ model: "cursor:fixture-model", maxOutputTokens,
    toolCallWindowMs: 150, toolNames: new Set(["alpha", "beta"]), stop: (stop) => { stops.push(stop); }, ...options,
    clock: { now: () => time, after: (ms, fire) => {
      alarmCount++;
      alarm = { due: time + ms, fire };
      return () => { alarm = undefined; };
    } } });
  const advance = (ms: number, fire = true): void => {
    time += ms;
    if (fire && alarm !== undefined && time >= alarm.due) alarm.fire();
  };
  return { ...stream, stops, advance, hasAlarm: () => alarm !== undefined, alarmCount: () => alarmCount };
};

type Harness = ReturnType<typeof setup>;
const feed = (stream: Harness, ...events: unknown[]): void => { stream.parser.write(wire(...events)); };
const connect = (stream: Harness): string[] => {
  const frames: string[] = [];
  stream.parser.pipe(stream.translator).on("data", (frame: string) => frames.push(frame));
  return frames;
};
const run = async (stream: Harness, ...chunks: Buffer[]): Promise<string[]> => {
  const frames: string[] = [];
  await pipeline(Readable.from(chunks), stream.parser, stream.translator, async (source) => {
    for await (const frame of source) frames.push(String(frame));
  });
  return frames;
};
const finish = (stream: Harness): Promise<void> => {
  if (stream.parser.readableFlowing === null) stream.parser.pipe(stream.translator);
  stream.translator.resume();
  const done = finished(stream.translator);
  stream.parser.end();
  return done;
};
const messageOf = (frames: string[]) => {
  const aggregate = aggregateFrames(frames, "cursor");
  assert.ok(aggregate.ok && aggregate.value.kind === "message");
  return aggregate.value.message;
};
const expectStop = (stream: Harness, code: string, event: string): void => {
  assert.deepEqual(stream.stops, [{ type: "error", code, event }]);
  assert.deepEqual(stream.outcome(), { ok: false, error: code });
};
const mcpStart = (name: string, args: unknown = {}, id = "fixture-call") => tool("mcpToolCall", id, mcp(name, args));

test("reassembles split UTF-8 assistant deltas in one block and drops the full message", async () => {
  const stream = setup();
  const split = wire(init, assistant("A😀"), assistant("B"), assistant("A😀B-DUPLICATE", false), result);
  const point = split.indexOf(Buffer.from("😀")) + 2;
  const frames = await run(stream, split.subarray(0, point), split.subarray(point, -1));
  assert.deepEqual(messageOf(frames).content, [{ type: "text", text: "A😀B" }]);
  assert.equal(messageOf(frames).stop_reason, "end_turn");
  assert.equal(stream.stats().chatId, CHAT_ID);
  assert.doesNotMatch(frames.join(""), /00000000-|fixture\/workspace|unused full text|DUPLICATE/);
});

test("uses a random Cursor message ID in the start frame and folded message", async () => {
  const first = await run(setup(), wire(init, result));
  const second = await run(setup(), wire(init, result));
  assert.match(first[0] ?? "", /"id":"msg_cursor_[0-9a-f]{32}"/);
  assert.match(String(messageOf(first).id), /^msg_cursor_[0-9a-f]{32}$/);
  assert.notEqual(messageOf(first).id, messageOf(second).id);
});

test("drops an opaque full assistant message without timestamp_ms", async () => {
  const stream = setup();
  const frames = await run(stream, wire(init, assistant("delta"), { type: "assistant", message: { opaque: "fixture-full" } }, result));
  assert.deepEqual(messageOf(frames).content, [{ type: "text", text: "delta" }]);
});

test("hides thinking, counts only deltas in the estimate, and maps all four usage counts", async () => {
  const stream = setup();
  const frames = await run(stream, wire(init, assistant("abcd"), thinking("HIDE"),
    { type: "thinking", subtype: "completed", text: "HIDE HIDE" }, result));
  assert.doesNotMatch(frames.join(""), /HIDE|thinking/);
  assert.equal(stream.stats().outputChars, 8);
  assert.deepEqual(messageOf(frames).usage,
    { input_tokens: 17, output_tokens: 11, cache_read_input_tokens: 23, cache_creation_input_tokens: 7 });
});

test("counts interaction queries as known and counts unknown types separately", async () => {
  const stream = setup();
  const frames = await run(stream, wire(init, { type: "interaction_query", subtype: "request", query_type: "webFetchRequestQuery" },
    { type: "interaction_query", subtype: "response", query_type: "webFetchRequestQuery" }, { type: "future_event" }, result));
  assert.equal(messageOf(frames).stop_reason, "end_turn");
  assert.equal(stream.stats().interactionQueries, 2);
  assert.equal(stream.stats().unknownEvents, 1);
});

test("accepts a line at 4 MiB and refuses one extra byte on a later chunk", async () => {
  const line = Buffer.from(JSON.stringify({ type: "future", payload: "x" }));
  const exact = Buffer.concat([line.subarray(0, -2), Buffer.alloc(4 * 1024 * 1024 - line.length, "x"), line.subarray(-2)]);
  const accepted = setup(), refused = setup();
  await run(accepted, wire(init), exact, Buffer.from("\n"), wire(result));
  await run(refused, wire(init), exact, Buffer.from(" \n"), wire(result));
  assert.equal(accepted.stats().unknownEvents, 1);
  expectStop(refused, "run_failed", "cursor_run_failed");
});

for (const [label, event, code] of [
  ["non-UUID chat ID", { ...init, session_id: "fixture-old-id" }, "run_failed"],
  ["non-login sign-in source", { ...init, apiKeySource: "fixture-key-source" }, "sign_in_source"],
  ["unknown init field", { ...init, other: "fixture-field" }, "run_failed"],
  ["output before init", assistant("fixture-text"), "run_failed"],
] as const) {
  test(`refuses a ${label} before it releases any content or chat ID`, async () => {
    const stream = setup();
    const frames = await run(stream, wire(event, result));
    expectStop(stream, code, code === "sign_in_source" ? "cursor_sign_in_source" : "cursor_run_failed");
    assert.equal(stream.stats().chatId, undefined);
    assert.doesNotMatch(frames.join(""), /fixture-(?:text|key-source|old-id)|message_start/);
  });
}

for (const [label, tail] of [
  ["missing result", Buffer.alloc(0)], ["malformed JSON", Buffer.from('{"fixture"')],
  ["failed result", wire({ ...result, is_error: true })],
  ["invalid usage", wire({ ...result, usage: { ...result.usage, outputTokens: -1 } })],
] as const) {
  test(`reports a fixed failure for ${label}`, async () => {
    const stream = setup();
    const frames = await run(stream, wire(init), tail);
    expectStop(stream, "run_failed", "cursor_run_failed");
    assert.match(frames.join(""), /Cursor CLI run failed/);
    assert.doesNotMatch(frames.join(""), /message_stop|unused full text|fixture/);
  });
}

for (const { kind, denial, other } of builtins) {
  test(`${kind} continues on only the exact denial after its start`, async () => {
    const stream = setup();
    const frames = connect(stream);
    feed(stream, init, tool(kind, "fixture-call"));
    assert.deepEqual(stream.stops, []);
    feed(stream, tool(kind, "fixture-call", {}, denial), assistant("continues"), result);
    await finish(stream);
    assert.deepEqual(messageOf(frames).content, [{ type: "text", text: "continues" }]);
    assert.deepEqual(stream.stops, []);
  });
  test(`${kind} stops on a result outside the exact denial`, async () => {
    const stream = setup();
    const frames = await run(stream, wire(init, tool(kind, "fixture-call"), tool(kind, "fixture-call", {}, other), result));
    expectStop(stream, "builtin_result_not_denied", "cursor_builtin_result_not_denied");
    assert.match(frames.join(""), /Cursor CLI returned an unexpected built-in tool result\./);
    assert.doesNotMatch(frames.join(""), /fixture|message_stop/);
  });
}

test("continues after seven exact denials and stops on the eighth", async () => {
  const { kind, denial } = builtins[0];
  const firstSeven = Array.from({ length: 7 }, (_, index) => [tool(kind, `fixture-${index}`), tool(kind, `fixture-${index}`, {}, denial)]).flat();
  const belowLimit = setup(), atLimit = setup();
  const frames = await run(belowLimit, wire(init, ...firstSeven, result));
  assert.equal(messageOf(frames).stop_reason, "end_turn");
  connect(atLimit);
  feed(atLimit, init, ...firstSeven, tool(kind, "eighth"));
  assert.deepEqual(atLimit.stops, []);
  feed(atLimit, tool(kind, "eighth", {}, denial));
  expectStop(atLimit, "denied_builtin_limit", "cursor_denied_builtin_limit");
  await finish(atLimit);
});

test("does not accept an extra __proto__ key in a denial", async () => {
  const stream = setup();
  const denial: unknown = JSON.parse('{"permissionDenied":{"command":"fixture command","workingDirectory":"/fixture/workspace",' +
    '"error":"Command blocked by permissions configuration","isReadonly":false,"__proto__":{"extra":true}}}');
  await run(stream, wire(init, tool("shellToolCall", "fixture-call"), tool("shellToolCall", "fixture-call", {}, denial), result));
  expectStop(stream, "builtin_result_not_denied", "cursor_builtin_result_not_denied");
});

test("refuses a completed run with a built-in start but no denial", async () => {
  const stream = setup();
  await run(stream, wire(init, tool("readToolCall", "fixture-call"), result));
  expectStop(stream, "builtin_result_not_denied", "cursor_builtin_result_not_denied");
});

const foreignLookup = { providerIdentifier: "fixture-server" };
for (const [label, event] of [
  ["an unknown tool kind", tool("otherToolCall", "fixture-call")],
  ["a foreign provider", tool("mcpToolCall", "fixture-call", mcp("alpha", {}, "fixture-server"))],
  ["a foreign schema lookup start", tool("getMcpToolsToolCall", "fixture-lookup", foreignLookup)],
  ["a foreign schema lookup completion", tool("getMcpToolsToolCall", "fixture-lookup", foreignLookup, {})],
  ["an unoffered MCP name", mcpStart("other")],
  ["non-object MCP arguments", mcpStart("alpha", ["fixture"])],
  ["an unknown tool subtype", { ...mcpStart("alpha"), subtype: "fixture" }],
  ["an unknown event with a tool payload", { ...mcpStart("alpha"), type: "future_event" }],
  ["more than one tool kind", { ...tool("readToolCall", "fixture-call"),
    tool_call: { ...tool("readToolCall", "fixture-call").tool_call, mcpToolCall: { args: mcp("alpha", {}) } } }],
] as const) {
  test(`stops at once for ${label}`, async () => {
    const stream = setup();
    const frames = connect(stream);
    feed(stream, init, event);
    expectStop(stream, "tool_not_allowed", "cursor_tool_not_allowed");
    assert.equal(stream.alarmCount(), 0);
    assert.ok(!stream.hasAlarm());
    assert.match(frames.join(""), /Cursor CLI tried to use a tool outside the allowed set\./);
    await finish(stream);
    assert.doesNotMatch(frames.join(""), /tool_use|message_stop/);
  });
}

const notAllowed = ["tool_not_allowed", "cursor_tool_not_allowed"] as const;
const notDenied = ["builtin_result_not_denied", "cursor_builtin_result_not_denied"] as const;
const runFailed = ["run_failed", "cursor_run_failed"] as const;
const read = builtins[0];
const shell = builtins[1];
const startRead = (stream: Harness): void => feed(stream, tool(read.kind, "fixture-read"));
const largeMcp = (id: string) => mcpStart("alpha", { value: "é".repeat(1024 * 1024) }, id);
type GuardCase = readonly [label: string, expected: readonly [string, string],
  before: ((stream: Harness) => void) | undefined, trigger?: (stream: Harness) => void];

for (const [label, [code, event], before, trigger] of [
  ["a duplicate built-in start ID", notAllowed, startRead, startRead],
  ["too many open built-in calls", notAllowed,
    (stream) => feed(stream, ...Array.from({ length: 1024 }, (_, index) => tool(read.kind, `fixture-read-${index}`))),
    startRead],
  ["a completed built-in of a different kind", notDenied, startRead,
    (stream) => feed(stream, tool(shell.kind, "fixture-read", {}, shell.denial))],
  ["a completed built-in without a start", notDenied, undefined,
    (stream) => feed(stream, tool(read.kind, "fixture-read", {}, read.denial))],
  ["a repeated MCP call ID", notAllowed,
    (stream) => feed(stream, mcpStart("alpha")), (stream) => feed(stream, mcpStart("beta"))],
  ["too many MCP calls", notAllowed,
    (stream) => feed(stream, ...Array.from({ length: 1023 }, (_, index) => mcpStart("alpha", {}, `fixture-mcp-${index}`))),
    (stream) => feed(stream, mcpStart("alpha"))],
  ["a non-finite MCP argument on the wire", notAllowed, undefined,
    (stream) => { stream.parser.write(wire(mcpStart("alpha", { value: "fixture-number" }))
      .toString().replace('"fixture-number"', "1e999")); }],
  ["too many total MCP input bytes", runFailed,
    (stream) => feed(stream, largeMcp("fixture-first")), (stream) => feed(stream, largeMcp("fixture-next"))],
  ["a second system init", runFailed, undefined, (stream) => feed(stream, init)],
  ["more than 100,000 stdout lines", runFailed,
    (stream) => { stream.parser.write(Buffer.alloc(99_999, "\n")); }, (stream) => { stream.parser.write("\n"); }],
  ["EOF with an open built-in and no result", notDenied, startRead],
] satisfies readonly GuardCase[]) {
  test(`refuses ${label} without a message stop`, async () => {
    const stream = setup(2_000_000);
    const frames = connect(stream);
    feed(stream, init);
    before?.(stream);
    assert.deepEqual(stream.stops, []);
    if (trigger !== undefined) {
      trigger(stream);
      expectStop(stream, code, event);
    }
    await finish(stream);
    expectStop(stream, code, event);
    assert.doesNotMatch(frames.join(""), /message_stop/);
  });
}

for (const event of [assistant("other chat"), mcpStart("alpha"), thinking("other chat"), result]) {
  test(`refuses a ${event.type} event for a different chat`, async () => {
    const stream = setup();
    const frames = connect(stream);
    feed(stream, init, { ...event, session_id: "00000000-0000-4000-8000-000000000002" });
    if (event.type !== "result") feed(stream, result);
    stream.advance(150);
    await finish(stream);
    expectStop(stream, "run_failed", "cursor_run_failed");
    assert.doesNotMatch(frames.join(""), /other chat|tool_use|message_stop/);
  });
}

test("rejects a tool call after the final result without releasing it to the client", async () => {
  const stream = setup();
  const frames = connect(stream);
  feed(stream, init, result, mcpStart("alpha"));
  stream.advance(150);
  await finish(stream);
  expectStop(stream, "run_failed", "cursor_run_failed");
  assert.doesNotMatch(frames.join(""), /tool_use|message_stop/);
});

test("does not open a tool window for an MCP schema lookup", async () => {
  const stream = setup();
  const frames = await run(stream, wire(init, tool("getMcpToolsToolCall", "fixture-lookup", { providerIdentifier: "subswitch_cursor_bridge" }), result));
  assert.equal(messageOf(frames).stop_reason, "end_turn");
  assert.deepEqual(stream.stops, []);
  assert.ok(!stream.hasAlarm());
});

test("emits ordered calls with random IDs and leaves a late sibling out of the reply", async () => {
  const stream = setup();
  const frames = connect(stream);
  feed(stream, init, assistant("text"), mcpStart("alpha", { answer: [42] }, "original-id"));
  stream.advance(125);
  feed(stream, mcpStart("beta", { ok: true }, "second-id"));
  assert.deepEqual(stream.stops, []);
  stream.advance(25, false);
  feed(stream, assistant("LATE-TEXT"), mcpStart("alpha", { late: true }, "third-id"));
  assert.deepEqual(stream.stops, [{ type: "tool_use" }]);
  await finish(stream);
  const message = messageOf(frames);
  assert.equal(message.stop_reason, "tool_use");
  assert.doesNotMatch(frames.join(""), /original-id|second-id|third-id|"late"|LATE-TEXT/);
  const outcome = stream.outcome();
  assert.ok(outcome?.ok);
  const [first, second] = outcome.value.tools;
  assert.match(first?.id ?? "", /^toolu_[0-9a-f]{32}$/);
  assert.match(second?.id ?? "", /^toolu_[0-9a-f]{32}$/);
  assert.notEqual(first?.id, second?.id);
  assert.deepEqual(message.content, [{ type: "text", text: "text" },
    { type: "tool_use", id: first?.id, name: "alpha", input: { answer: [42] } },
    { type: "tool_use", id: second?.id, name: "beta", input: { ok: true } }]);
  assert.deepEqual(outcome.value.lateSiblingNames, ["alpha"]);
});

test("asks the owner to stop at the deadline even if no more lines arrive", async () => {
  const stream = setup();
  connect(stream);
  feed(stream, init, mcpStart("alpha"));
  stream.advance(150);
  assert.deepEqual(stream.stops, [{ type: "tool_use" }]);
  await finish(stream);
});

for (const trigger of ["timer", "next line"] as const) {
  test(`refuses a pending built-in when the ${trigger} ends the MCP window`, async () => {
    const stream = setup();
    const frames = connect(stream);
    const { kind, denial } = builtins[0];
    feed(stream, init, mcpStart("alpha"), tool(kind, "fixture-builtin"));
    stream.advance(150, trigger === "timer");
    if (trigger === "next line") feed(stream, tool(kind, "fixture-builtin", {}, denial));
    await finish(stream);
    expectStop(stream, "builtin_result_not_denied", "cursor_builtin_result_not_denied");
    assert.doesNotMatch(frames.join(""), /message_stop/);
  });
}

test("clears its tool alarm when the pipeline is destroyed", async () => {
  const stream = setup();
  connect(stream);
  feed(stream, init, mcpStart("alpha"));
  assert.ok(stream.hasAlarm());
  const done = finished(stream.translator);
  stream.translator.destroy();
  stream.parser.destroy();
  await assert.rejects(done, { code: "ERR_STREAM_PREMATURE_CLOSE" });
  stream.advance(150);
  assert.deepEqual(stream.stops, []);
  assert.ok(!stream.hasAlarm());
});

test("refuses a pending built-in when text deltas exceed the output bound", async () => {
  const stream = setup(2);
  const frames = await run(stream, wire(init, tool("readToolCall", "fixture-builtin"), assistant("abcd"), assistant("abcde")));
  expectStop(stream, "builtin_result_not_denied", "cursor_builtin_result_not_denied");
  assert.match(frames.join(""), /Cursor CLI returned an unexpected built-in tool result\./);
  assert.doesNotMatch(frames.join(""), /max_tokens|message_stop/);
});

test("returns max_tokens when text deltas exceed the bound without a pending built-in", async () => {
  const frames = await run(setup(2), wire(init, assistant("abcd"), assistant("abcde"), result));
  assert.equal(messageOf(frames).stop_reason, "max_tokens");
});

for (const [label, event] of [["hidden thinking", thinking("abcd")], ["MCP arguments", mcpStart("alpha", { value: true })]] as const) {
  test(`counts ${label} toward a max_tokens stop and marks the run partial`, async () => {
    const stream = setup(2);
    const frames = await run(stream, wire(init, assistant("abcd"), event, result));
    assert.deepEqual(stream.stops, [{ type: "max_tokens" }]);
    const message = messageOf(frames);
    assert.deepEqual(message.content, [{ type: "text", text: "abcd" }]);
    assert.equal(message.stop_reason, "max_tokens");
    assert.equal(message.usage && Reflect.get(Object(message.usage), "output_tokens"), Math.ceil(stream.stats().outputChars / 4));
    const outcome = stream.outcome();
    assert.ok(outcome?.ok && !outcome.value.full);
  });
}

const refusalOf = async (event: unknown, stopOnBuiltinTool = true) => {
  const stops: CursorStreamStop[] = [];
  const facts: CursorToolRefusal[] = [];
  const stream = createCursorStream({ model: "cursor:fixture-model", maxOutputTokens: 20_000, toolCallWindowMs: 150,
    toolNames: new Set(["Read"]), stopOnBuiltinTool, onToolRefusal: (fact) => { facts.push(fact); },
    stop: (stop) => { stops.push(stop); } });
  await pipeline(Readable.from([wire(init, event)]), stream.parser, stream.translator,
    async (source) => { for await (const _ of source) { /* Drain only. */ } });
  assert.deepEqual(stops, [{ type: "error", code: "tool_not_allowed", event: "cursor_tool_not_allowed" }]);
  return facts;
};
const fact = (site: string, keys: string[] = [], code: string | null = null, path: string[] = []) => ({ site, code, path, keys });
const pathOf = ({ site, code, path, keys }: CursorToolRefusal) => ({ site, code, path, keys });

test("names the refusing path and closed schema facts when a tool event is not allowed", async () => {
  const read = tool("mcpToolCall", "fixture-call", mcp("Read", { file_path: "/fixture/package.json" }));
  const cases: readonly (readonly [string, unknown, ReturnType<typeof fact>])[] = [
    ["a built-in tool in probe mode", tool("readToolCall", "fixture-call"), fact("builtin", ["readToolCall"])],
    ["an extra event key", { ...read, call_id: "x", trace_id: "x" }, fact("event_shape", ["trace_id"], "unrecognized_keys")],
    ["an empty call ID", { ...read, call_id: "" }, fact("event_shape", [], "too_small", ["call_id"])],
    ["a non-string model call ID", { ...read, model_call_id: 1 }, fact("event_shape", [], "invalid_type", ["model_call_id"])],
    ["an extra tool_call key", { ...read, tool_call: { ...read.tool_call, modelCallId: "x" } },
      fact("kind_count", ["mcpToolCall", "modelCallId"])],
    ["another MCP server", tool("mcpToolCall", "fixture-call", mcp("Read", {}, "other_server")),
      fact("mcp_args", [], "invalid_value", ["providerIdentifier"])],
    ["an unknown tool name", tool("mcpToolCall", "fixture-call", mcp("subswitch_cursor_bridge-Read", {})),
      fact("mcp_tool_name", ["subswitch_cursor_bridge-Read"])],
    ["an unknown tool kind", tool("todoToolCall", "fixture-call"), fact("unknown_kind", ["todoToolCall"])],
    ["an unknown event with a tool call", { type: "tool_use", session_id: CHAT_ID, tool_call: {} }, fact("unknown_event", ["tool_use"])],
  ];
  for (const [name, event, expected] of cases) assert.deepEqual((await refusalOf(event)).map(pathOf), [expected], name);
});

for (const [site, events, keys] of [
  ["builtin_started", [tool("readToolCall", "duplicate"), tool("readToolCall", "duplicate")], ["readToolCall"]],
  ["lookup_server", [tool("getMcpToolsToolCall", "fixture-lookup", { providerIdentifier: "other_server" })], []],
  ["mcp_input", [mcpStart("alpha"), mcpStart("beta")], []],
] as const) {
  test(`reports ${site} for a refused tool event`, async () => {
    const facts: CursorToolRefusal[] = [];
    const stream = setup(20_000, { stopOnBuiltinTool: false, onToolRefusal: (item) => { facts.push(item); } });
    await run(stream, wire(init, ...events));
    assert.deepEqual(facts.map((item) => ({ site: item.site, keys: item.keys })), [{ site, keys }]);
  });
}

test("reports late_cap for a late tool beyond the sibling cap", async () => {
  const sites: string[] = [];
  const stream = setup(20_000, { onToolRefusal: ({ site }) => { sites.push(site); } });
  connect(stream);
  feed(stream, init, mcpStart("alpha"));
  stream.advance(150);
  feed(stream, ...Array.from({ length: 1025 }, (_, index) => mcpStart("alpha", {}, `late-${index}`)));
  await finish(stream);
  assert.deepEqual(sites, ["late_cap"]);
});

test("keeps only name-like values in a tool refusal", async () => {
  const facts = await refusalOf(tool("mcpToolCall", "fixture-call", mcp("secret text with spaces", {})));
  assert.deepEqual(facts.map(pathOf), [fact("mcp_tool_name")]);
});

test("records the type of each tool event field and every failed check, with no values", async () => {
  const read = liveTool("mcpToolCall", "secret-call-id", mcp("Read", { file_path: "/secret/path" }));
  const event = { ...read, timestamp_ms: 12.5, trace_id: "secret trace", "secret key with spaces": 1,
    tool_call: { ...read.tool_call, startedAtMs: null, completedAtMs: "1764432000000" } };
  const [refusal, extra] = await refusalOf(event);
  assert.equal(extra, undefined);
  assert.deepEqual(refusal?.shape, {
    event: { type: "string", subtype: "string", session_id: "string", timestamp_ms: "fraction", call_id: "string",
      model_call_id: "string", tool_call: "object", trace_id: "string" },
    toolCall: { toolCallId: "string", startedAtMs: "null", completedAtMs: "digits", hookAdditionalContexts: "array",
      mcpToolCall: "object" },
    kind: { args: "object", description: "string" },
    args: { providerIdentifier: "string", toolName: "string", args: "object", name: "string", toolCallId: "string",
      serverIdentifier: "string", smartModeApprovalOnly: "boolean", skipApproval: "boolean", argumentsRepaired: "boolean",
      refuseSavedSecrets: "boolean", symbolicPathArguments: "array" },
    issues: [
      { schema: "event", code: "invalid_type", path: ["timestamp_ms"], keys: [] },
      { schema: "event", code: "unrecognized_keys", path: [], keys: ["trace_id"] },
      { schema: "metadata", code: "invalid_union", path: ["startedAtMs"], keys: [] },
    ],
  });
  assert.doesNotMatch(JSON.stringify(refusal), /secret|1764432000000|12\.5/);
});

test("records a missing metadata field as absent and keeps a bounded field list", async () => {
  const read = tool("mcpToolCall", "fixture-call", mcp("Read", {}));
  const { toolCallId: _id, ...rest } = read.tool_call;
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`field${index}`, index]));
  const [refusal] = await refusalOf({ ...read, ...many, tool_call: rest });
  assert.equal(refusal?.site, "event_shape");
  assert.equal(refusal?.shape.toolCall["toolCallId"], "absent");
  assert.equal(Object.keys(refusal?.shape.event ?? {}).length, 16);
  const unknown = refusal?.shape.issues.find(({ schema, code }) => schema === "event" && code === "unrecognized_keys");
  assert.equal(unknown?.keys.length, 8);
});

test("names every mistyped MCP call field of one tool event in one refusal", async () => {
  const read = liveTool("mcpToolCall", "fixture-call", mcp("Read", {}));
  const call = { description: "Fixture call description.", args: { ...mcp("Read", {}), ...LIVE_MCP_FIELDS } };
  const args = { ...call.args, name: "n".repeat(257), toolCallId: 1, serverIdentifier: 1, smartModeApprovalOnly: "no",
    skipApproval: null, argumentsRepaired: 0, refuseSavedSecrets: "yes", symbolicPathArguments: {} };
  const [refusal] = await refusalOf({ ...read, tool_call: { ...read.tool_call, mcpToolCall: { ...call, args } } });
  assert.equal(refusal?.site, "mcp_args");
  assert.deepEqual(refusal?.shape.issues.map(({ schema, path }) => [schema, ...path]), [
    ["mcp_args", "name"], ["mcp_args", "toolCallId"], ["mcp_args", "serverIdentifier"], ["mcp_args", "smartModeApprovalOnly"],
    ["mcp_args", "skipApproval"], ["mcp_args", "argumentsRepaired"], ["mcp_args", "refuseSavedSecrets"],
    ["mcp_args", "symbolicPathArguments"],
  ]);
});

for (const [name, change, site] of [
  ["a description over 262144 characters", { description: "d".repeat(262_145) }, "payload"],
  ["a non-string description", { description: 1 }, "payload"],
  ["more than 64 symbolic path arguments", { args: { symbolicPathArguments: Array.from({ length: 65 }, () => "p") } }, "mcp_args"],
  ["a server identifier over 256 characters", { args: { serverIdentifier: "s".repeat(257) } }, "mcp_args"],
] as const) {
  test(`refuses a live tool event with ${name}`, async () => {
    const read = liveTool("mcpToolCall", "fixture-call", mcp("Read", {}));
    const call = { description: "Fixture call description.", args: { ...mcp("Read", {}), ...LIVE_MCP_FIELDS } };
    const payload = "args" in change ? { ...call, args: { ...call.args, ...change.args } } : { ...call, ...change };
    const facts = await refusalOf({ ...read, tool_call: { ...read.tool_call, mcpToolCall: payload } });
    assert.deepEqual(facts.map(({ site }) => site), [site]);
  });
}

for (const [name, startedAtMs, completedAtMs] of [
  ["millisecond counts", 10, 11], ["fractions", 10.25, 11.5], ["int64 strings", "1764432000000", "1764432000001"],
] as const) {
  test(`accepts tool metadata timestamps as ${name}`, async () => {
    const stream = setup();
    const frames = connect(stream);
    const started = liveTool("mcpToolCall", "fixture-call", mcp("alpha", { key: "value" }));
    const done = liveTool("mcpToolCall", "fixture-call", mcp("alpha", { key: "value" }), { success: {} });
    feed(stream, init, { ...started, tool_call: { ...started.tool_call, startedAtMs } },
      { ...done, tool_call: { ...done.tool_call, startedAtMs, completedAtMs } });
    stream.advance(150);
    await finish(stream);
    assert.deepEqual(stream.stops, [{ type: "tool_use" }]);
    assert.match(JSON.stringify(messageOf(frames).content), /"name":"alpha"/);
  });
}

for (const [name, startedAtMs, code] of [["null", null, "invalid_union"], ["a negative count", -1, "too_small"],
  ["a leading zero", "0123", "invalid_format"], ["more than 16 digits", "12345678901234567", "invalid_format"],
  ["a boolean", true, "invalid_union"]] as const) {
  test(`refuses a tool metadata timestamp as ${name}`, async () => {
    const read = tool("mcpToolCall", "fixture-call", mcp("Read", {}));
    const facts = await refusalOf({ ...read, tool_call: { ...read.tool_call, startedAtMs } });
    assert.deepEqual(facts.map(pathOf), [fact("metadata", [], code, ["startedAtMs"])]);
  });
}

test("accepts the full live tool event form as one bridge tool call", async () => {
  const stream = setup();
  const frames = connect(stream);
  feed(stream, init, liveTool("mcpToolCall", "fixture-call", mcp("alpha", { key: "value" })),
    liveTool("mcpToolCall", "fixture-call", mcp("alpha", { key: "value" }), { success: {} }));
  stream.advance(150);
  await finish(stream);
  assert.deepEqual(stream.stops, [{ type: "tool_use" }]);
  const message = messageOf(frames);
  assert.equal(message.stop_reason, "tool_use");
  assert.match(JSON.stringify(message.content), /"name":"alpha"/);
});

// The live CLI 2026.11.22 (2026-12-07) adds `usage.reasoningTokens`. Its result event otherwise has the fixture form.
const liveUsage = { ...result.usage, reasoningTokens: 5 };
const fourCounts = { input_tokens: 17, output_tokens: 11, cache_read_input_tokens: 23, cache_creation_input_tokens: 7 };

test("accepts the live usage with reasoningTokens and an unknown usage key, and maps the same four counts", async () => {
  const stream = setup();
  const frames = await run(stream, wire(init, assistant("ready"), { ...result, usage: { ...liveUsage, futureTokens: 3 } }));
  assert.deepEqual(stream.stops, []);
  assert.equal(messageOf(frames).stop_reason, "end_turn");
  assert.deepEqual(messageOf(frames).usage, fourCounts);
});

test("accepts unknown telemetry keys on the result, thinking and assistant events and drops their values", async () => {
  const stream = setup();
  const frames = await run(stream, wire(init, { ...thinking("HIDE"), future_key: "fixture-thinking" },
    { ...assistant("ready"), future_key: "fixture-event" },
    { ...assistant("!"), message: { role: "assistant", future_key: "fixture-message", content: [{ type: "text", text: "!" }] } },
    { ...result, usage: liveUsage, future_key: "fixture-result" }));
  assert.deepEqual(stream.stops, []);
  assert.deepEqual(messageOf(frames).content, [{ type: "text", text: "ready!" }]);
  assert.deepEqual(messageOf(frames).usage, fourCounts);
  assert.doesNotMatch(frames.join(""), /fixture-(?:thinking|event|message|result)|HIDE/);
});

const streamFact = (check: CursorStreamRefusal["check"], code: string | null = null,
  path: string[] = [], keys: string[] = []): CursorStreamRefusal => ({ check, code, path, keys });

for (const [label, reasoningTokens, code] of [
  ["a negative reasoningTokens", -1, "too_small"],
  ["a fractional reasoningTokens", 1.5, "invalid_type"],
] as const) {
  test(`still refuses ${label}`, async () => {
    const facts: CursorStreamRefusal[] = [];
    const stream = setup(undefined, { onStreamRefusal: (fact) => { facts.push(fact); } });
    const frames = await run(stream, wire(init, { ...result, usage: { ...liveUsage, reasoningTokens } }));
    assert.deepEqual(facts, [streamFact("result", code, ["usage", "reasoningTokens"])]);
    expectStop(stream, ...runFailed);
    assert.doesNotMatch(frames.join(""), /message_stop/);
  });
}

test("still refuses an extra key on an assistant text block", async () => {
  const stream = setup();
  const event = { ...assistant("fixture-text"),
    message: { role: "assistant", content: [{ type: "text", text: "fixture-text", citations: [] }] } };
  const frames = await run(stream, wire(init, event, result));
  expectStop(stream, ...runFailed);
  assert.doesNotMatch(frames.join(""), /fixture-text|message_stop/);
});

type StreamFactCase = readonly [label: string, events: readonly Buffer[], expected: CursorStreamRefusal,
  options?: { expectedChatId?: string; maxOutputTokens?: number }];
const streamFactCases: readonly StreamFactCase[] = [
  ["malformed JSON", [Buffer.from('{"fixture"\n')], streamFact("line")],
  ["an invalid event type", [wire(init, { type: 7 })], streamFact("envelope", "invalid_type", ["type"])],
  ["an unknown init key", [wire({ ...init, other: "fixture-field" })], streamFact("init", "unrecognized_keys", [], ["other"])],
  ["a second init", [wire(init, init)], streamFact("init_repeat")],
  ["a different chat on resume", [wire(init)], streamFact("resume_chat"),
    { expectedChatId: "00000000-0000-4000-8000-000000000002" }],
  ["output before init", [wire(assistant("fixture-text"))], streamFact("chat_order")],
  ["an invalid usage count", [wire(init, { ...result, usage: { ...result.usage, outputTokens: -1 } })],
    streamFact("result", "too_small", ["usage", "outputTokens"])],
  ["a failed result", [wire(init, { ...result, is_error: true })], streamFact("result", "invalid_value", ["is_error"])],
  ["a thinking delta with no text", [wire(init, { type: "thinking", subtype: "delta" })], streamFact("thinking")],
  ["an invalid assistant role", [wire(init, { ...assistant("fixture-text"), message: { role: "user", content: [] } })],
    streamFact("assistant", "invalid_value", ["message", "role"])],
  ["too many total MCP input bytes", [wire(init, largeMcp("fixture-first")), wire(largeMcp("fixture-next"))],
    streamFact("tool_input"), { maxOutputTokens: 2_000_000 }],
  ["a missing result", [wire(init, assistant("fixture-text"))], streamFact("no_result")],
  ["a result before the tool window ends", [wire(init, mcpStart("alpha"), result)], streamFact("tool_window")],
];
for (const [label, events, expected, { maxOutputTokens, ...options } = {}] of streamFactCases) {
  test(`reports the stream check that refused ${label}, with closed schema facts only`, async () => {
    const facts: CursorStreamRefusal[] = [];
    const stream = setup(maxOutputTokens, { ...options, onStreamRefusal: (fact) => { facts.push(fact); } });
    await run(stream, ...events);
    expectStop(stream, ...runFailed);
    assert.deepEqual(facts, [expected]);
    assert.doesNotMatch(JSON.stringify(facts), /fixture|00000000/);
  });
}

test("reports no stream refusal for a passed run or a refused sign-in source", async () => {
  const facts: unknown[] = [];
  await run(setup(20_000, { onStreamRefusal: (fact) => { facts.push(fact); } }), wire(init, assistant("ready"), { ...result, usage: liveUsage }));
  const refused = setup(20_000, { onStreamRefusal: (fact) => { facts.push(fact); } });
  await run(refused, wire({ ...init, apiKeySource: "fixture-key-source" }, result));
  expectStop(refused, "sign_in_source", "cursor_sign_in_source");
  assert.deepEqual(facts, []);
});
