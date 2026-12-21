import assert from "node:assert/strict";
import { it } from "node:test";
import { AGY_ERRORS } from "../../src/agy-errors.js";
import { AGY_FIXED_LIMITS } from "../../src/agy-limits.js";

it("defines one non-retryable reply and distinct event for each agy failure", () => {
  assert.deepEqual(new Set(Object.keys(AGY_ERRORS)), new Set([
    "acp_protocol", "agy_error", "agy_not_signed_in", "bad_id", "binary_missing", "builtin_tool_blocked", "busy",
    "controls_unavailable", "conversation_busy", "conversation_cap", "document_unsupported", "forced_tool_choice",
    "image_unsupported", "invalid_request", "late_tool_call", "launcher_unverified", "permission_unanswerable", "process_cap",
    "process_exited", "prompt_too_large", "relay_shutting_down", "result_not_used", "start_failed", "start_timeout",
    "stop_sequences_unsupported", "stream_idle", "system_text_changed", "tool_id_collision", "tool_list_changed",
    "tool_result_too_large", "tool_results_mismatch", "too_many_tool_calls", "turn_timeout", "version_unsupported",
  ]));
  const entries = Object.values(AGY_ERRORS);
  assert.equal(new Set(entries.map(row => row.event)).size, entries.length);
  for (const row of entries) {
    assert.match(row.event, /^agy_[a-z_]+$/);
    assert.deepEqual(row.headers, { "x-should-retry": "false" });
    assert.ok(row.text.length > 0);
  }
});

it("gives a fixed sign-in hint and no CLI detail in a turn failure", () => {
  assert.partialDeepStrictEqual(AGY_ERRORS, {
    agy_not_signed_in: { status: 401, type: "authentication_error",
      text: "agy is not signed in. Sign in to agy, then try again." },
    agy_error: { status: 502, type: "api_error", text: "agy ended the turn with an error." },
    binary_missing: { status: 503, type: "api_error", text: "Subswitch could not find agy. Install the Antigravity CLI first." },
    start_failed: { status: 503, type: "api_error",
      text: "Subswitch could not start agy. Subswitch can try again after 30 seconds." },
  });
});

it("defines hard limits for the ACP, MCP, tool, and retry boundaries", () => {
  assert.deepEqual(AGY_FIXED_LIMITS, {
    maxToolResultBytes: 1_048_576,
    maxToolInputBytes: 262_144,
    maxAcpLineBytes: 1_048_576,
    maxAcpTurnBytes: 67_108_864,
    maxStderrBytes: 65_536,
    maxMcpBodyBytes: 1_048_576,
    mcpOpenRequestReserve: 2,
    maxMcpSessionsPerCapability: 1,
    startRetryDelayMs: 30_000,
  });
});
