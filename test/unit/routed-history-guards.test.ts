import assert from "node:assert/strict";
import { it } from "node:test";
import { ClaudeCache } from "../../src/claude-cache.js";
import { decodePortableHistory } from "../../src/routing/portable-history.js";
import { adaptRequest } from "../../src/routing/request-adapter.js";
import { RequestHistory } from "../../src/routing/request-history.js";
import type { AccessProfile, Item, WireProtocol } from "../../src/routing/routing-types.js";
import { FOUND_TOOLS, PLACEHOLDER, clientTool, searchResult, toolCall as searchCall } from "../fixtures/tool-search.js";

const profileFields = {
  billing: "subscription",
  account: "fixture",
  credential: { kind: "native-oauth", authFile: "/fabricated/never-read.json" },
} as const;
const destinations = {
  messages: {
    profile: { ...profileFields, provider: "claude", product: "claude-code" },
    model: "claude-fable-5-2",
  },
  responses: {
    profile: { ...profileFields, provider: "codex", product: "chatgpt-codex" },
    model: "gpt-6.2-sol",
  },
} satisfies Record<WireProtocol, { profile: AccessProfile; model: string }>;

function nativeRequest(body: Item, effort = "high") {
  const { profile, model } = destinations.messages;
  const stage = new ClaudeCache();
  return {
    profile,
    target: { profile: "fixture", model, effort },
    body,
    protocol: "messages",
    transcript: decodePortableHistory(body),
    stage,
    owner: "owner",
    conversation: "conversation",
    sessionId: "session",
  } satisfies Parameters<typeof adaptRequest>[0];
}

const userTurn = (content: string) => ({ role: "user", content });
const unsupportedContent = { code: "unsupported_routed_content", status: 400 };

it("checks every input item before it derives the fallback conversation key", () => {
  const history = new RequestHistory();
  const first = { type: "message", ...userTurn("start") };
  const key = (input: unknown) => history.resolve({ input }, "claude-code", "work", "messages").conversation;
  assert.equal(key("start"), key([first, userTurn("next")]));
  assert.throws(() => key([first, null]), (error: unknown) =>
    error instanceof Error && error.constructor === Error && error.message === "invalid_input_item");
});

const call = { type: "tool_use", id: "call", name: "read", input: {} };
const result = { type: "tool_result", tool_use_id: "call", content: "done" };
for (const duplicate of ["call", "result"]) {
  it(`rejects a duplicate Messages tool ${duplicate}`, () => {
    const body = { messages: [
      { role: "assistant", content: duplicate === "call" ? [call, call] : [call] },
      { role: "user", content: duplicate === "result" ? [result, result] : [result] },
    ] };
    assert.throws(() => decodePortableHistory(body), unsupportedContent);
  });
}

// Both fixture models accept these efforts in their catalogs.
for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
  // src/routing/request-adapter.ts:192-196 sets the route effort in Messages output_config.
  it(`sends Claude route effort ${effort} and preserves caller instructions, tools, and history`, () => {
    const body = {
      model: "work",
      max_tokens: 256,
      system: "Caller instruction",
      messages: [userTurn("Caller history")],
      tools: [{ name: "read", input_schema: { type: "object", properties: {} } }],
      output_config: { effort: "medium" },
    };
    const before = structuredClone(body);
    const { outbound } = adaptRequest(nativeRequest(body, effort));
    assert.deepEqual(outbound["output_config"], { effort });
    assert.deepEqual(outbound["system"], before.system);
    assert.deepEqual(outbound["tools"], before.tools);
    assert.deepEqual(outbound["messages"], before.messages);
    assert.deepEqual(body, before);
  });

  // src/routing/request-adapter.ts:190 sets the route effort in Responses reasoning.
  it(`sends Codex route effort ${effort} and translates Messages instructions, tools, and history`, () => {
    const body = {
      model: "work",
      max_tokens: 256,
      system: "Caller instruction",
      messages: [userTurn("Caller history"), { role: "assistant", content: [
        { type: "tool_use", id: "call", name: "read", input: {} },
      ] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "done" }] }],
      tools: [{ name: "read", input_schema: { type: "object", properties: {} } }],
    };
    const before = structuredClone(body);
    const request = nativeRequest(body, effort);
    request.stage.put("snapshot", "reasoning:owner:conversation:call", { request: {}, input: [] });
    const { outbound } = adaptRequest({ ...request, protocol: "responses",
      profile: destinations.responses.profile, target: { ...request.target, model: destinations.responses.model } });
    assert.deepEqual(outbound["reasoning"], { effort });
    assert.deepEqual(outbound["instructions"], before.system);
    assert.deepEqual(outbound["tools"], [{
      type: "function", name: "read", description: "", parameters: before.tools[0]?.input_schema, strict: false,
    }]);
    assert.deepEqual(outbound["input"], [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Caller history" }] },
      { type: "function_call", call_id: "call", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "call", output: "done" },
    ]);
    assert.deepEqual(body, before);
  });
}

const searchBody = () => ({ model: "work", max_tokens: 256, tools: [...FOUND_TOOLS, clientTool("Hidden", true)],
  messages: [userTurn("find"), { role: "assistant", content: [searchCall("toolu_search", "ToolSearch")] },
    { role: "user", content: [searchResult("toolu_search", "WebFetch", "Gone"), { type: "text", text: "next" }] }] });
const FOUND_TEXT = "Tool found: WebFetch";
const GONE_TEXT = "Tool not available: Gone. It is not in the tool list.";

it("gives a routed Messages target the found tools and the result of a tool search as text", () => {
  const body = searchBody();
  const { outbound } = adaptRequest(nativeRequest(body));
  assert.deepEqual(outbound["tools"], ["Read", "ToolSearch", "WebFetch"].map((name) => clientTool(name)));
  assert.deepEqual(outbound["messages"], [...body.messages.slice(0, 2), { role: "user", content: [
    { type: "tool_result", tool_use_id: "toolu_search", content: [{ type: "text", text: FOUND_TEXT }, { type: "text", text: GONE_TEXT }] },
    { type: "text", text: "next" }] }]);
  assert.deepEqual(body, searchBody());
});

it("gives a routed Responses target the found tools and the result of a tool search as text", () => {
  const request = nativeRequest(searchBody());
  request.stage.put("snapshot", "reasoning:owner:conversation:toolu_search", { request: {}, input: [] });
  const { outbound } = adaptRequest({ ...request, protocol: "responses",
    profile: destinations.responses.profile, target: { profile: "fixture", model: destinations.responses.model, effort: "high" } });
  assert.deepEqual((outbound["tools"] as { name: string }[]).map(({ name }) => name), ["Read", "ToolSearch", "WebFetch"]);
  const output = JSON.stringify(outbound["input"]);
  assert.ok(output.includes(FOUND_TEXT) && output.includes(GONE_TEXT));
  assert.ok(!JSON.stringify(outbound).includes(PLACEHOLDER.name));
});

const inlinePicture = { type: "image", source: { type: "base64", media_type: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC" } };

it("rejects a user picture in routed history", () => {
  const body = { messages: [{ role: "user", content: [inlinePicture] }] };
  assert.throws(() => decodePortableHistory(body), unsupportedContent);
});

it("rejects a tool picture in routed history", () => {
  const body = { messages: [userTurn("read"), { role: "assistant", content: [searchCall("call_read", "Read")] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_read", content: [inlinePicture] }] }] };
  assert.throws(() => decodePortableHistory(body), unsupportedContent);
});

it("rejects a replaced block when the transcript does not contain it", () => {
  const body = { model: "work", messages: [userTurn("read")] };
  const request = nativeRequest(body);
  const refused = { ...body, messages: [{ role: "user", content: [{ type: "image" }] }] };
  const target = { ...request, body: refused, protocol: "responses" as const,
    profile: destinations.responses.profile, target: { profile: "fixture", model: destinations.responses.model, effort: "high" } };
  assert.throws(() => adaptRequest(target), { code: "continuity_unavailable", status: 409 });
});

it("rejects a tool reference without a name in routed history", () => {
  const body = { messages: [userTurn("find"), { role: "assistant", content: [searchCall("toolu_search", "ToolSearch")] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_search", content: [{ type: "tool_reference" }] }] }] };
  assert.throws(() => decodePortableHistory(body), unsupportedContent);
});
