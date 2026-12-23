import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { claudeFailure, ReverseContractError } from "../../src/claude-errors.js";
import { ClaudeCache } from "../../src/claude-cache.js";
import { replayIdentity } from "../../src/claude-state.js";
import { openaiErrorBody, openaiFailureEvent } from "../../src/errors.js";
import { claudeResolver, augmentCodexModels } from "../../src/claude-models.js";

describe("reverse ingress review controls", () => {
  it("keeps client, state, relay, and upstream failures in their explicit status buckets", () => {
    for (const [code, status] of [
      ["invalid_state_key", 500], ["claude_retry_bound", 502], ["claude_response_too_large", 502],
      ["duplicate_claude_start", 502], ["unsupported_claude_output", 502], ["invalid_claude_tool_arguments", 502],
      ["request_too_large", 413], ["unsupported_content_encoding", 415], ["invalid_input_item", 400],
      ["missing_continuation_state", 409],
    ] as const) assert.equal(claudeFailure(new ReverseContractError(code)).status, status, code);
  });

  it("redacts error messages at every OpenAI render boundary", () => {
    const secret = "Bearer this-is-a-private-token";
    for (const wire of [openaiErrorBody(secret), JSON.stringify(openaiFailureEvent(secret, "fixture", { id: "r", model: "m", sequence: 1 }))]) {
      assert.ok(!wire.includes("this-is-a-private-token")); assert.match(wire, /redacted/);
    }
  });

  it("shares one strict cache budget across Unicode snapshots, replay, and adaptation", () => {
    const cache = new ClaudeCache({ maxEntries: 2, maxBytes: 160 });
    cache.put("adapted", "one", true);
    cache.put("snapshot", "two", { request: {}, input: [] });
    cache.put("replay", "three", { content: [], output: [] });
    assert.equal(cache.get("adapted", "one"), undefined);
    assert.equal(cache.size, 2);
    cache.put("snapshot", "oversized", { request: { text: "😀".repeat(100) }, input: [] });
    assert.equal(cache.get("snapshot", "oversized"), undefined);
    assert.ok(cache.byteSize <= 160);
  });

  it("rejects deeply nested replay arguments", () => {
    assert.throws(() => replayIdentity({ type: "function_call", arguments: "[".repeat(140) + "0" + "]".repeat(140) }), /json_nesting_too_deep/);
  });

  it("reports invalid aliases without throwing and keeps malformed catalog rows opaque", () => {
    const resolve = claudeResolver({ worker: "claude-future", "gpt-claimed": "claude-future", invalid: "gpt-foreign" });
    assert.equal(resolve("worker"), "claude-future"); assert.equal(resolve("gpt-claimed"), undefined);
    assert.deepEqual(resolve.rejectedAliases, ["gpt-claimed", "invalid"]);
    const body = { models: [null, 42] }; assert.equal(augmentCodexModels(body, {}), body);
  });
});
