/** Fabricated local errors only; no native client, auth or provider calls. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ClaudeCache } from "../../src/claude-cache.js";
import { ReverseState } from "../../src/claude-state.js";
import { noopLogger } from "../../src/logger.js";
import { adaptRequest } from "../../src/routing/request-adapter.js";
import { decodePortableHistory } from "../../src/routing/portable-history.js";
import { writeRoutingError, writeRoutedHttp } from "../../src/routing/http-ingress.js";
import { systemClock } from "../../src/routing/clock.js";
import {
  RoutingError,
  type AccessProfile, type Item,
} from "../../src/routing/routing-types.js";

const profile: AccessProfile = {
  provider: "claude", product: "claude-code", billing: "subscription",
  account: "fabricated", credential: { kind: "native-oauth", authFile: "/fabricated/never-read.json" },
};
function adapt(body: Item, priorOwner?: string, stage = new ClaudeCache()) {
  return adaptRequest({
    profile, target: { profile: "fixture", model: "claude-sonnet-5", effort: "high" },
    body, ingress: "messages", protocol: "messages",
    transcript: decodePortableHistory(body, "messages"), stage,
    state: new ReverseState(undefined, undefined, stage),
    owner: "owner", conversation: "conversation", sessionId: "session", priorOwner,
  }).outbound;
}

test("keeps a later system entry in place with or without a leading entry", () => {
  const body = {
    system: "Initial instruction",
    messages: [{ role: "user", content: "History" }, { role: "system", content: "Later instruction" }],
    tools: [{ name: "Read", input_schema: { type: "object" } }],
  };
  const before = structuredClone(body);
  const outbound = adapt(body);
  assert.deepEqual(outbound.messages, before.messages);
  assert.equal(outbound.system, before.system);
  assert.deepEqual(body, before);
  const transcript = decodePortableHistory(body, "messages");
  assert.deepEqual(transcript.entries.map(entry => entry.role), ["user", "system"]);
  assert.equal(transcript.instructions, before.system);

  const withLeading = adapt({
    ...body,
    messages: [{ role: "system", content: "Leading instruction" }, ...body.messages],
  });
  assert.deepEqual(withLeading.messages, before.messages);
});

test("appends only the leading system entry to the top-level system", () => {
  const body = {
    system: "Initial instruction", tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [
      { role: "system", content: "Leading instruction" },
      { role: "user", content: "History" },
      { role: "system", content: "Later instruction" },
    ],
  };
  const before = structuredClone(body);
  const outbound = adapt(body);
  assert.deepEqual(outbound.system, [{ type: "text", text: before.system }, { type: "text", text: "Leading instruction" }]);
  assert.deepEqual(outbound.messages, before.messages.slice(1));
  assert.deepEqual(outbound.tools, before.tools);
  assert.deepEqual(body, before);
});

test("keeps the text blocks and cache_control of a later system entry", () => {
  const body = { messages: [
    { role: "user", content: "History" },
    { role: "system", content: [{ type: "text", text: "Later instruction", cache_control: { type: "ephemeral" } }] },
  ] };
  const before = structuredClone(body);
  assert.deepEqual(adapt(body).messages, before.messages);
  assert.deepEqual(body, before);
});

test("keeps two later system entries on opposite sides of a tool exchange", () => {
  const body = { messages: [
    { role: "user", content: "Read once" },
    { role: "system", content: "First instruction" },
    { role: "assistant", content: [{ type: "tool_use", id: "read-1", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: "Result" }] },
    { role: "system", content: "Second instruction" },
  ] };
  const before = structuredClone(body);
  assert.deepEqual(adapt(body).messages, before.messages);
  assert.deepEqual(body, before);
});

test("keeps an empty later system entry", () => {
  const body = { messages: [
    { role: "user", content: "History" },
    { role: "system", content: "" },
  ] };
  const before = structuredClone(body);
  assert.deepEqual(adapt(body).messages, before.messages);
  assert.deepEqual(body, before);
});

test("keeps a later system entry between a tool call and its result", () => {
  const body = { messages: [
    { role: "user", content: "Read once" },
    { role: "assistant", content: [{ type: "tool_use", id: "read-1", name: "Read", input: {} }] },
    { role: "system", content: "Later instruction" },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: "Result" }] },
  ] };
  const before = structuredClone(body);
  assert.deepEqual(adapt(body).messages, before.messages);
  assert.deepEqual(body, before);
});

test("unowned thinking and generic incomplete tool continuity retain their original failures", () => {
  const cases: [Item, string][] = [
    [{ messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "fabricated", signature: "fabricated" }] }] }, "foreign_opaque_state"],
    [{ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "unanswered", name: "Read", input: {} }] }] }, "continuity_unavailable"],
  ];
  for (const [body, code] of cases) assert.throws(() => adapt(body), (error: unknown) =>
    error instanceof RoutingError && error.code === code && error.status === 409);
});

test("later system instructions cannot hide unowned or tampered thinking", () => {
  for (const recorded of [
    { type: "thinking", thinking: "fabricated", signature: "fabricated" },
    { type: "redacted_thinking", data: "fabricated" },
  ]) for (const tampered of [false, true]) {
    const stage = new ClaudeCache();
    if (tampered) stage.put("snapshot", "signature:owner:conversation:fabricated", { request: {}, input: [recorded] });
    const block = tampered ? { ...recorded, thinking: "tampered" } : recorded;
    const body = { messages: [
      { role: "assistant", content: [block] },
      { role: "user", content: "continue" },
      { role: "system", content: "Later instruction" },
    ] };
    const before = structuredClone(body);
    assert.throws(() => adapt(body, undefined, stage), (error: unknown) =>
      error instanceof RoutingError && error.code === "foreign_opaque_state" && error.status === 409);
    assert.deepEqual(body, before);
    if (tampered) assert.deepEqual(stage.get("snapshot", "signature:owner:conversation:fabricated")?.input, [recorded]);
  }
});

test("refuses a change of owner for recorded thinking and keeps history for the same owner", () => {
  const block = { type: "thinking", thinking: "fabricated", signature: "fabricated" };
  const stage = new ClaudeCache();
  stage.put("snapshot", "signature:owner:conversation:fabricated", { request: {}, input: [block] });
  for (const laterSystem of [false, true]) {
    const body = { messages: [
      { role: "assistant", content: [block] }, { role: "user", content: "continue" },
      ...(laterSystem ? [{ role: "system", content: "Later instruction" }] : []),
    ] };
    const before = structuredClone(body);
    assert.throws(() => adapt(body, "other-owner", stage), (error: unknown) =>
      error instanceof RoutingError && error.code === "continuity_unavailable" && error.status === 409);
    assert.deepEqual(body, before);
    assert.deepEqual(adapt(body, "owner", stage).messages, before.messages);
    assert.deepEqual(body, before);
  }
});

async function serialized(error: RoutingError, committed = false) {
  const server = createServer((req, res) => {
    if (!committed) writeRoutingError(res, "messages", error, noopLogger, systemClock);
    else void writeRoutedHttp({
      context: () => undefined,
      async *events() { yield { type: "message_start", message: {} }; throw error; },
    }, noopLogger, systemClock, req, res, { stream: true }, "claude-code", "fixture");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}`);
    return { status: response.status, text: await response.text() };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test("continuity, owner and credential errors return their local codes without a capability token", async () => {
  for (const code of ["continuity_unavailable", "foreign_opaque_state", "credential_owner_changed", "credential_binding_mismatch"]) {
    const response = await serialized(new RoutingError(code, 409));
    assert.equal(response.status, 409);
    assert.deepEqual(JSON.parse(response.text), { type: "error", error: { type: "api_error", message: code } });
  }
});

test("a committed Messages stream ends with an ordinary continuity error event", async () => {
  const response = await serialized(new RoutingError("continuity_unavailable", 409), true);
  assert.equal(response.status, 200);
  assert.match(response.text, /event: error\ndata: {"type":"error","error":{"type":"api_error","message":"continuity_unavailable"}}\n\n$/);
  assert.doesNotMatch(response.text, /capability_rejected/);
});
