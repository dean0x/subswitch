import assert from "node:assert/strict";
import { it } from "node:test";
import { AGY_ERRORS } from "../../src/agy-errors.js";
import { AGY_FIXED_LIMITS } from "../../src/agy-limits.js";

it("defines one reply and distinct event for each agy failure", () => {
  assert.deepEqual(new Set(Object.keys(AGY_ERRORS)), new Set([
    "acp_protocol", "agy_error", "agy_not_signed_in", "bad_id", "binary_missing", "builtin_tool_blocked", "busy",
    "controls_unavailable", "conversation_busy", "conversation_cap", "document_unsupported", "eviction_pending", "forced_tool_choice",
    "image_unsupported", "invalid_request", "late_tool_call", "launcher_unverified", "model_unavailable", "permission_unanswerable", "process_cap",
    "process_check_timeout", "process_exited", "prompt_too_large", "relay_shutting_down", "result_not_used", "start_failed", "start_timeout",
    "stop_sequences_unsupported", "stream_idle", "system_text_changed", "tool_id_collision", "tool_list_changed",
    "tool_result_too_large", "tool_results_mismatch", "too_many_tool_calls", "turn_timeout", "version_unsupported",
  ]));
  const entries = Object.values(AGY_ERRORS);
  assert.equal(new Set(entries.map(row => row.event)).size, entries.length);
  for (const [code, row] of Object.entries(AGY_ERRORS)) {
    assert.match(row.event, /^agy_[a-z_]+$/);
    assert.deepEqual(row.headers, code === "eviction_pending" || code === "process_check_timeout"
      ? { "retry-after": "30" } : { "x-should-retry": "false" });
    assert.ok(row.text.length > 0);
  }
});

it("permits a retry after a start cannot complete eviction or the process check", () => {
  assert.partialDeepStrictEqual(AGY_ERRORS, {
    eviction_pending: { status: 429, type: "rate_limit_error", text: "Subswitch did not start agy because cleanup did not finish." },
    process_check_timeout: { status: 503, type: "api_error", text: "The check of the new agy process did not finish in time." },
  });
});

it("gives a fixed sign-in hint and no CLI detail in a turn failure", () => {
  assert.partialDeepStrictEqual(AGY_ERRORS, {
    agy_not_signed_in: { status: 401, type: "authentication_error",
      text: "agy is not signed in. Sign in to agy, then try again." },
    agy_error: { status: 502, type: "api_error", headers: { "x-should-retry": "false" },
      text: "agy ended the turn with an error. If you are not signed in, sign in to agy, then try again." },
    binary_missing: { status: 503, type: "api_error", headers: { "x-should-retry": "false" },
      text: "Subswitch could not find agy. Install the Antigravity CLI. "
        + "If it is installed, set `providers.agy.binaryPath` to its absolute path. "
        + "Then run `subswitch restart`. With Devflow, run `devflow proxy --disable` and `devflow proxy --enable`." },
    launcher_unverified: { status: 503, type: "api_error", headers: { "x-should-retry": "false" },
      text: "Subswitch found agy but did not accept the installation. Use the native Antigravity CLI. "
        + "You or root must own the program and each folder above it, and other users must not have write access." },
    start_failed: { status: 503, type: "api_error",
      text: "Subswitch could not start agy. Subswitch can try again after 30 seconds." },
  });
});

it("defines hard limits for the ACP, MCP, tool, and retry boundaries", () => {
  assert.deepEqual(AGY_FIXED_LIMITS, {
    maxToolResultBytes: 1_048_576,
    maxToolInputBytes: 262_144,
    maxHookEvidenceBytes: 65_536,
    maxHookToolsBytes: 262_144,
    maxAcpLineBytes: 4_194_304,
    maxAcpTurnBytes: 67_108_864,
    maxStderrBytes: 65_536,
    maxMcpBodyBytes: 1_048_576,
    mcpOpenRequestReserve: 2,
    maxMcpSessionsPerCapability: 1,
    processStartCheckMs: 2_000,
    processGroupCheckIntervalMs: 1_000,
    processGroupCloseIntervalMs: 20,
    processGroupCloseChecks: 20,
    startRetryDelayMs: 30_000,
  });
});

it("pins the fixed status, type and text for each limit error", () => {
  const rows = [
    ["builtin_tool_blocked", 409, "invalid_request_error",
      "agy tried to use a tool of its own, outside the allowed set. Subswitch stopped the turn. Send a new message to continue."],
    ["start_timeout", 504, "api_error", "Subswitch timed out before agy was ready."],
    ["turn_timeout", 504, "api_error", "The agy turn reached its time limit."],
    ["stream_idle", 504, "api_error", "agy did not send an update before the stream idle limit."],
    ["result_not_used", 409, "invalid_request_error", "The agy conversation can not use this tool result. Send a new message."],
    ["process_cap", 429, "rate_limit_error", "Subswitch has reached the limit for live agy processes."],
    ["busy", 429, "rate_limit_error", "Subswitch has reached the limit for active agy prompts."],
    ["conversation_busy", 429, "rate_limit_error", "This agy conversation already has a request in progress."],
    ["conversation_cap", 429, "rate_limit_error", "Subswitch has reached the limit for agy conversations."],
    ["too_many_tool_calls", 502, "api_error", "The agy turn reached its limit for held tool calls."],
    ["prompt_too_large", 413, "request_too_large", "The prompt exceeds the agy prompt size limit."],
    ["tool_result_too_large", 413, "request_too_large", "A tool result exceeds the agy tool result size limit."],
    ["acp_protocol", 502, "api_error", "agy did not send a valid ACP reply within the limits."],
    ["start_failed", 503, "api_error", "Subswitch could not start agy. Subswitch can try again after 30 seconds."],
    ["relay_shutting_down", 503, "api_error", "The relay will stop."],
  ] as const;
  for (const [code, status, type, text] of rows) {
    assert.partialDeepStrictEqual(AGY_ERRORS[code], { status, type, text, headers: { "x-should-retry": "false" } }, code);
  }
});
