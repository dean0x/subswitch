import assert from "node:assert/strict";
import { it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  classifyCursorHostMessage, cursorHostToParent, cursorParentToHost,
  type CursorChannelFault, type CursorHostToParent, type CursorJsonObject, type CursorParentToHost,
} from "../../src/cursor-host-protocol.js";
import type { Result } from "../../src/result.js";

const header = { generation: 1, operationId: 1 };
const LIMITS = { maxSteps: 1, maxOutputTokens: 1 };
const run = { ...header, chat: 2, event: 1 };
const counts = { input: 9, output: 2, cacheRead: 3, cacheWrite: 1 };
const paths = { roots: ["/opt/lib/node_modules/subswitch/node_modules"], store: "/state/cursor-sdk/4141/store" };
const model = { id: "grok-4.7", params: [{ id: "effort", value: "low" }] };
const MiB = 1024 * 1024;
const bytes = (message: object | undefined): Buffer => Buffer.from(JSON.stringify(message));
// Never give a result to a comparing assertion. The text of its failure can fill the memory.
const assertRefused = (result: Result<unknown, CursorChannelFault>, error: CursorChannelFault): void =>
  assert.equal(result.ok ? "accepted" : result.error, error);

const parentMessages = [
  { ...header, kind: "hello", ...paths, auth: { source: "stored" } },
  { ...header, kind: "hello", ...paths, auth: { source: "env", key: "k".repeat(16) } },
  { ...header, kind: "hello", ...paths, auth: { source: "none" } },
  { ...header, kind: "create", chat: 2, model, tools: [{ name: "read", inputSchema: { type: "object" } }] },
  { ...header, kind: "check", chat: 2 },
  { ...header, kind: "send", chat: 2, prompt: "hello", limits: { maxSteps: 256, maxOutputTokens: 232_000 } },
  { ...header, kind: "answer", chat: 2, call: 3, result: { content: [{ type: "text", text: "error" }], isError: true } },
  { ...header, kind: "cancel", chat: 2, runOperationId: 1 },
  { ...header, kind: "close", chat: 2 },
  { ...header, kind: "heartbeat" },
  { ...header, kind: "model_list" },
  { ...header, kind: "sign_in_state" },
  { ...header, kind: "login" },
  { ...header, kind: "shutdown" },
] satisfies CursorParentToHost[];

const hostMessages = [
  { ...header, kind: "ready" },
  { ...header, kind: "start_fault", code: "sdk_missing" },
  { ...header, kind: "ack" },
  { ...header, kind: "operation_fault", code: "signed_out" },
  { ...header, kind: "chat_state", current: false },
  { ...run, kind: "text_delta", text: "hello" },
  { ...run, kind: "hidden_usage", bytes: 5 },
  { ...run, kind: "tool_call", call: 3, modelStep: 1, name: "read", input: { items: [1, { text: "x" }] } },
  { ...run, kind: "usage", modelStep: 1, counts },
  { ...run, kind: "summary_started" },
  { ...run, kind: "run_end", outcome: "cancelled", counts },
  { ...run, kind: "run_fault", code: "foreign_tool", counts },
  { ...run, kind: "run_fault", code: "provider_refusal" },
  { ...run, kind: "run_fault", code: "provider_error" },
  { ...header, kind: "heartbeat" },
  { ...header, kind: "model_list", models: [{ id: "grok-4.7", name: "Grok 4.7" }] },
  { ...header, kind: "sign_in_state", state: { source: "stored", expiresAtMs: 1_800_000_000_000 } },
  { ...header, kind: "sign_in_state", state: { source: "env" } },
  { ...header, kind: "sign_in_state", state: { source: "signed_out" } },
  { ...header, kind: "login_url", url: "https://example.test/sign-in?flow=login" },
  { ...header, kind: "login_end", status: "success" },
  { ...header, kind: "login_end", status: "auth_file_unsafe" },
] satisfies CursorHostToParent[];

it("round-trips each parent message with one line terminator", () => {
  for (const message of parentMessages) {
    const encoded = cursorParentToHost.encode(message);
    assert.ok(encoded.ok, message.kind);
    assert.equal(encoded.value.at(-1), 10);
    assert.equal(encoded.value.indexOf(10), encoded.value.length - 1);
    const decoded = cursorParentToHost.decode(encoded.value.subarray(0, -1));
    assert.ok(decoded.ok, message.kind);
    assert.ok(isDeepStrictEqual(decoded.value, message), message.kind);
  }
});

it("round-trips each host message with only projected fields", () => {
  for (const message of hostMessages) {
    const encoded = cursorHostToParent.encode(message);
    assert.ok(encoded.ok, message.kind);
    const decoded = cursorHostToParent.decode(encoded.value.subarray(0, -1));
    assert.ok(decoded.ok, message.kind);
    assert.ok(isDeepStrictEqual(decoded.value, message), message.kind);
  }
});

it("rejects messages in the wrong direction", () => {
  assertRefused(cursorParentToHost.decode(bytes(hostMessages[0])), "invalid_message");
  assertRefused(cursorHostToParent.decode(bytes(parentMessages[0])), "invalid_message");
});

it("rejects an extra key or SDK identifier at all closed levels", () => {
  for (const message of [
    { ...run, kind: "run_fault", code: "run_failed", message: "foreign detail" },
    { ...run, kind: "text_delta", text: "text", runId: "foreign-id" },
    { ...run, kind: "usage", modelStep: 1, counts: { ...counts, key: "marker" } },
    { ...header, kind: "sign_in_state", state: { source: "env", key: "marker" } },
    { ...header, kind: "model_list", models: [{ id: "model", name: "Model", account: "extra" }] },
  ]) assertRefused(cursorHostToParent.decode(bytes(message)), "invalid_message");
  assertRefused(cursorParentToHost.decode(bytes({ ...header, kind: "hello", ...paths, auth: { source: "stored", key: "marker" } })), "invalid_message");
});

it("rejects a key on a parent command other than hello before encoding", () => {
  const message = { ...header, kind: "send" as const, chat: 1, prompt: "hello", limits: LIMITS, key: "marker" };
  assertRefused(cursorParentToHost.encode(message), "invalid_message");
});

it("accepts only closed fault and login codes", () => {
  for (const message of [
    { ...header, kind: "start_fault", code: "provider text" },
    { ...header, kind: "operation_fault", code: "provider text" },
    { ...run, kind: "run_fault", code: "provider text" },
    { ...header, kind: "login_end", status: "provider text" },
  ]) assertRefused(cursorHostToParent.decode(bytes(message)), "invalid_message");
});

it("rejects unsafe login URLs", () => {
  for (const url of ["http://example.test/", "https://user:pass@example.test/", "file:///etc/passwd", "not a URL"]) {
    assertRefused(cursorHostToParent.decode(bytes({ ...header, kind: "login_url", url })), "invalid_message");
  }
});

it("bounds and validates identifiers, event counts and usage", () => {
  const events = { ...run, kind: "summary_started" };
  assert.ok(cursorHostToParent.decode(bytes({ ...events, event: 65_536 })).ok);
  for (const message of [
    { ...events, generation: 0 }, { ...events, operationId: Number.MAX_SAFE_INTEGER + 1 },
    { ...events, chat: "foreign-id" }, { ...events, event: 65_537 },
    { ...run, kind: "usage", modelStep: 257, counts },
    { ...run, kind: "usage", modelStep: 1, counts: { ...counts, output: -1 } },
  ]) assertRefused(cursorHostToParent.decode(bytes(message)), "invalid_message");
});

it("requires a closed and bounded model selection on create", () => {
  const create = { ...header, kind: "create", chat: 1, tools: [] };
  for (const invalid of [model.id, { ...model, extra: true }, { ...model, params: Array(17).fill(model.params[0]) }]) {
    assertRefused(cursorParentToHost.decode(bytes({ ...create, model: invalid })), "invalid_message");
  }
});

it("rejects image results and unknown login modes", () => {
  const answer = { ...header, kind: "answer", chat: 1, call: 2, result: { content: [{ type: "image", data: "x" }], isError: true } };
  const hello = { ...header, kind: "hello", ...paths, auth: { source: "none", key: "x".repeat(16) } };
  assertRefused(cursorParentToHost.decode(bytes(answer)), "invalid_message");
  assertRefused(cursorParentToHost.decode(bytes(hello)), "invalid_message");
});

it("accepts only bounded absolute paths in hello", () => {
  const hello = { ...header, kind: "hello", ...paths, auth: { source: "none" } };
  const [root] = paths.roots;
  assert.ok(cursorParentToHost.decode(bytes({ ...hello, roots: Array(8).fill(root) })).ok);
  for (const roots of [undefined, [], Array(9).fill(root), ["node_modules"], [`${root}/../other`]]) {
    assertRefused(cursorParentToHost.decode(bytes({ ...hello, roots })), "invalid_message");
  }
  for (const store of [undefined, "", "store", "/state/./store", "/state/\0store", `/${"s".repeat(4096)}`]) {
    assertRefused(cursorParentToHost.decode(bytes({ ...hello, store })), "invalid_message");
  }
});

it("bounds arrays of tool definitions and account models", () => {
  const tool = { name: "t", inputSchema: {} };
  const create = { ...header, kind: "create", chat: 1, model };
  assert.ok(cursorParentToHost.decode(bytes({ ...create, tools: Array(256).fill(tool) })).ok);
  assertRefused(cursorParentToHost.decode(bytes({ ...create, tools: Array(257).fill(tool) })), "invalid_message");
  const described = (description: string) => bytes({ ...create, tools: [{ ...tool, description }] });
  assert.ok(cursorParentToHost.decode(described("é".repeat(32 * 1024))).ok);
  assertRefused(cursorParentToHost.decode(described("é".repeat(32 * 1024) + "a")), "invalid_message");
  const item = { id: "m", name: "M" };
  const list = { ...header, kind: "model_list" };
  assert.ok(cursorHostToParent.decode(bytes({ ...list, models: Array(512).fill(item) })).ok);
  assertRefused(cursorHostToParent.decode(bytes({ ...list, models: Array(513).fill(item) })), "json_budget");
});

it("bounds a prompt by UTF-8 bytes and rejects a complete encoded line over 8 MiB", () => {
  const prompt = { ...header, kind: "send" as const, chat: 1, limits: LIMITS };
  assert.ok(cursorParentToHost.encode({ ...prompt, prompt: "é".repeat(2 * MiB) }).ok);
  assertRefused(cursorParentToHost.encode({ ...prompt, prompt: "é".repeat(2 * MiB) + "a" }), "invalid_message");
  assertRefused(cursorParentToHost.encode({ ...prompt, prompt: "\0".repeat(2 * MiB) }), "line_too_large");
});

it("counts the exact line size before it builds any JSON", (t) => {
  const inputSchema = {
    "k\"\u0001é": ["\0\b\t\n\v\f\r\u001f\"\\/\u007f\u2028é€😀\ud800x\udc00\ud800", null, true, false, 0, -1.5, 1e21, 1e-7],
    empty: [], none: {}, one: [[]],
  };
  const create = (pad: number): CursorParentToHost => ({
    ...header, kind: "create", chat: 1, model,
    tools: [{ name: "a", description: undefined, inputSchema }, { name: "b", inputSchema: { pad: "a".repeat(pad) } }],
  });
  const pad = 8 * MiB - bytes(create(0)).length;
  const largest = cursorParentToHost.encode(create(pad));
  assert.ok(largest.ok);
  assert.equal(largest.value.length, 8 * MiB + 1);
  const tooLarge = [
    create(pad + 1),
    { ...header, kind: "send", chat: 1, limits: LIMITS, prompt: "\0".repeat(2 * MiB) },
    { ...header, kind: "send", chat: 1, limits: LIMITS, prompt: "a".repeat(9 * MiB) },
  ] satisfies CursorParentToHost[];
  const stringify = t.mock.method(JSON, "stringify");
  const results = tooLarge.map(message => cursorParentToHost.encode(message));
  const calls = stringify.mock.callCount();
  stringify.mock.restore();
  for (const result of results) assertRefused(result, "line_too_large");
  assert.equal(calls, 0);
});

it("refuses to encode a value that JSON changes, repeats without end or can not hold", () => {
  const call = { ...run, kind: "tool_call" as const, call: 1, modelStep: 1, name: "read" };
  const circular: CursorJsonObject = {};
  circular.self = circular;
  assertRefused(cursorHostToParent.encode({ ...call, input: circular }), "json_budget");
  for (const value of [new Date(0), Buffer.from("x"), { toJSON: () => "x" }, [undefined], 1n, Number.NaN]) {
    // The cast stands for an SDK value that breaks its own type.
    assertRefused(cursorHostToParent.encode({ ...call, input: { value } as unknown as CursorJsonObject }), "invalid_message");
  }
});

it("bounds the whole tool result before write and keeps its error flag", () => {
  const prefix = { ...header, kind: "answer" as const, chat: 2, call: 3 };
  const result = { content: [{ type: "text" as const, text: "" }], isError: true };
  const overhead = bytes(result).length;
  const message = (extra: number) => ({ ...prefix, result: { ...result, content: [{ type: "text" as const, text: "a".repeat(MiB - overhead + extra) }] } });
  assert.ok(cursorParentToHost.encode(message(0)).ok);
  assertRefused(cursorParentToHost.encode(message(1)), "invalid_message");
});

it("bounds tool input by the bytes of its JSON object", () => {
  const call = { ...run, kind: "tool_call", name: "read", call: 1, modelStep: 1 };
  const text = "a".repeat(256 * 1024 - bytes({ text: "" }).length);
  assert.ok(cursorHostToParent.decode(bytes({ ...call, input: { text } })).ok);
  assertRefused(cursorHostToParent.decode(bytes({ ...call, input: { text: `${text}a` } })), "invalid_message");
});

it("rejects deep JSON, wide arrays and excessive aggregate nodes before schema work", () => {
  const prefix = JSON.stringify({ ...run, kind: "tool_call", name: "read", call: 1, modelStep: 1 }).slice(0, -1);
  const dense = JSON.stringify(Array.from({ length: 66 }, () => Array(512).fill(null)));
  for (const json of [
    `${"[".repeat(4096)}0${"]".repeat(4096)}`,
    JSON.stringify(Array(513).fill(null)), dense,
  ]) assertRefused(cursorHostToParent.decode(Buffer.from(`${prefix},"input":{"value":${json}}}`)), "json_budget");
  assertRefused(cursorHostToParent.decode(Buffer.from(`${prefix},"input":{"value":1e999}}`)), "invalid_message");
});

it("does not parse any JSON beyond the byte cap", (t) => {
  const parse = t.mock.method(JSON, "parse");
  const decoded = cursorParentToHost.decode(Buffer.alloc(8 * MiB + 1, 32));
  const calls = parse.mock.callCount();
  parse.mock.restore();
  assertRefused(decoded, "line_too_large");
  assert.equal(calls, 0);
});

it("reads a split UTF-8 character and two complete lines from the next chunk", () => {
  const reader = cursorHostToParent.createReader();
  const text = { ...run, kind: "text_delta", text: "é" };
  const heartbeat = { ...header, kind: "heartbeat" };
  const first = bytes(text);
  const rest = Buffer.concat([first.subarray(first.indexOf(0xc3) + 1), Buffer.from("\n"), bytes(heartbeat), Buffer.from("\n")]);
  const seen: CursorHostToParent[] = [];
  assert.ok(reader.push(first.subarray(0, first.indexOf(0xc3) + 1), message => seen.push(message)).ok);
  assert.equal(seen.length, 0);
  assert.ok(reader.push(rest, message => seen.push(message)).ok);
  assert.ok(reader.finish().ok);
  assert.deepEqual(seen, [text, heartbeat]);
});

it("accepts exactly 8 MiB of line data before the terminator", () => {
  const reader = cursorParentToHost.createReader();
  const msg = bytes({ ...header, kind: "heartbeat" });
  const line = Buffer.concat([msg, Buffer.alloc(8 * MiB - msg.length, 32), Buffer.from("\n")]);
  assert.ok(reader.push(line, () => {}).ok);
  assert.ok(reader.finish().ok);
});

it("faults when fragmented line data grows beyond 8 MiB without a terminator", () => {
  const reader = cursorParentToHost.createReader();
  assert.ok(reader.push(Buffer.alloc(8 * MiB, 32), () => assert.fail("partial line")).ok);
  assertRefused(reader.push(Buffer.from(" "), () => assert.fail("oversize line")), "line_too_large");
  assertRefused(reader.finish(), "line_too_large");
});

it("rejects an incomplete last line at EOF", () => {
  const reader = cursorParentToHost.createReader();
  assert.ok(reader.push(bytes({ ...header, kind: "heartbeat" }), () => assert.fail("partial line")).ok);
  assertRefused(reader.finish(), "incomplete_line");
});

it("rejects invalid UTF-8 and stops before delivery of later lines", () => {
  const reader = cursorHostToParent.createReader();
  const text = bytes({ ...run, kind: "text_delta", text: "x" });
  text[text.lastIndexOf(0x78)] = 0xff;
  const later = Buffer.concat([bytes({ ...header, kind: "heartbeat" }), Buffer.from("\n")]);
  const seen: CursorHostToParent[] = [];
  assertRefused(reader.push(Buffer.concat([text, Buffer.from("\n"), later]), msg => seen.push(msg)), "invalid_utf8");
  assertRefused(reader.push(later, msg => seen.push(msg)), "invalid_utf8");
  assert.deepEqual(seen, []);
});

it("faults on malformed or blank JSON without sharing parser text", () => {
  for (const raw of ["", "not json", "{"]) {
    assertRefused(cursorHostToParent.decode(Buffer.from(raw)), "invalid_json");
  }
});

it("discards an old reader before it inspects even a malformed header", () => {
  const operations = { kind: "responses", lastOperationId: 4, pending: new Set([2, 4]) } as const;
  assert.equal(classifyCursorHostMessage(2, 1, operations), "discard");
  assert.equal(classifyCursorHostMessage(2, 1, operations, { generation: 2, operationId: 5 }), "discard");
});

it("accepts live replies, discards settled replies and faults on false generations or future replies", () => {
  const operations = { kind: "responses", lastOperationId: 4, pending: new Set([2, 4]) } as const;
  assert.equal(classifyCursorHostMessage(2, 2, operations, { generation: 2, operationId: 2 }), "accept");
  assert.equal(classifyCursorHostMessage(2, 2, operations, { generation: 2, operationId: 3 }), "discard");
  assert.equal(classifyCursorHostMessage(2, 2, operations, { generation: 2, operationId: 5 }), "fault");
  assert.equal(classifyCursorHostMessage(2, 2, operations, { generation: 1, operationId: 2 }), "fault");
  assert.equal(classifyCursorHostMessage(2, 2, operations), "fault");
});

it("accepts increasing commands and faults on a replay", () => {
  const operations = { kind: "commands", lastOperationId: 4 } as const;
  assert.equal(classifyCursorHostMessage(1, 1, operations, { generation: 1, operationId: 5 }), "accept");
  assert.equal(classifyCursorHostMessage(1, 1, operations, { generation: 1, operationId: 4 }), "fault");
});
