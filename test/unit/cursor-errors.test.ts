import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as contract from "../../src/cursor-contract.js";
import { CURSOR_ERRORS, type CursorErrorCode } from "../../src/cursor-errors.js";
import type { AnthropicErrorType } from "../../src/errors.js";
import * as events from "../../src/provider-events.js";

// Pin the client and log contract independently of the provider table.
type ErrorRow = readonly [status: number, type: AnthropicErrorType, text: string, event: string];
const EXPECTED = {
  not_in_pool: [400, "invalid_request_error", "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.", "cursor_model_not_in_pool"],
  paid_family_needs_pin: [400, "invalid_request_error", "To use this paid Cursor model, select a specific version or CLI ID.", "cursor_model_not_in_pool"],
  bad_id: [400, "invalid_request_error", "The cursor: qualifier must name a valid Cursor model ID.", "cursor_bad_model_id"],
  binary_missing: [503, "api_error", "Subswitch could not find a usable Cursor CLI binary.", "cursor_binary_missing"],
  history_mismatch: [400, "invalid_request_error", "The conversation history does not match an active Cursor session. Start a new session, or use /compact.", "cursor_history_mismatch"],
  history_unusable: [400, "invalid_request_error", "The Cursor session can not resume. Start a new session, or use /compact.", "cursor_history_unusable"],
  tool_results_mismatch: [400, "invalid_request_error", "The tool results do not match the pending Cursor tool calls. Start a new session, or use /compact.", "cursor_tool_results_mismatch"],
  system_text_changed: [400, "invalid_request_error", "The system text changed since the last Cursor turn. Start a new session, or use /compact.", "cursor_system_text_changed"],
  tool_list_changed: [400, "invalid_request_error", "The tool list changed since the last Cursor turn. Start a new session, or use /compact.", "cursor_tool_list_changed"],
  busy_chat: [429, "rate_limit_error", "The Cursor session already has a request in progress.", "cursor_busy_chat"],
  concurrent_runs_exceeded: [429, "rate_limit_error", "Cursor CLI has reached the providers.cursor.maxConcurrentRuns limit.", "cursor_concurrent_runs_exceeded"],
  conversation_tokens_exceeded: [400, "invalid_request_error", "The Cursor session exceeds providers.cursor.maxConversationTokens. Start a new session, or use /compact.", "cursor_conversation_tokens_exceeded"],
  unknown_model: [400, "invalid_request_error", "Cursor CLI does not know this model.", "cursor_unknown_model"],
  run_failed: [502, "api_error", "Cursor CLI run failed. Cursor can refuse a run, for example at a usage limit. Check your Cursor account.", "cursor_run_failed"],
  timeout: [504, "api_error", "Cursor CLI timed out.", "cursor_timeout"],
  startup_timeout: [504, "api_error", "Subswitch timed out while it prepared Cursor. Subswitch tries the start again on the next valid request after 30 seconds.", "cursor_startup_timeout"],
  signed_out: [401, "authentication_error", "The Cursor sign-in is absent. Run `agent login` in your own Terminal.", "cursor_signed_out"],
  sign_in_unknown: [503, "api_error", "Subswitch could not verify the Cursor sign-in.", "cursor_sign_in_unknown"],
  sign_in_source: [401, "authentication_error", "Cursor CLI did not use a Cursor sign-in. Run `agent login` in your own Terminal.", "cursor_sign_in_source"],
  sign_in_failed: [401, "authentication_error", "The Cursor sign-in is absent or expired. Run `agent login` in your own Terminal.", "cursor_sign_in_failed"],
  tool_not_allowed: [502, "api_error", "Cursor CLI tried to use a tool outside the allowed set.", "cursor_tool_not_allowed"],
  builtin_result_not_denied: [502, "api_error", "Cursor CLI returned an unexpected built-in tool result.", "cursor_builtin_result_not_denied"],
  denied_builtin_limit: [502, "api_error", "Cursor CLI stopped after 8 denied built-in tool attempts.", "cursor_denied_builtin_limit"],
  preflight_failed: [503, "api_error", "Cursor CLI could not complete its MCP checks.", "cursor_preflight_failed"],
  state_folder: [503, "api_error", "Subswitch could not use a private Cursor state folder.", "cursor_state_folder"],
  mcp_entry_missing: [503, "api_error", "The Cursor MCP entry is missing. Use a built Subswitch package.", "cursor_mcp_entry_missing"],
  input_over_cap: [400, "invalid_request_error", "The request exceeds a Cursor input size limit.", "cursor_input_over_cap"],
  invalid_request: [400, "invalid_request_error", "The request is not a valid Cursor Messages request.", "cursor_invalid_request"],
  forced_tool_choice: [400, "invalid_request_error", "Cursor does not support tool_choice tool or any.", "cursor_forced_tool_choice"],
  stop_sequences_unsupported: [400, "invalid_request_error", "Cursor does not support stop_sequences.", "cursor_stop_sequences_unsupported"],
  image_unsupported: [400, "invalid_request_error", "Cursor does not support image blocks.", "cursor_image_unsupported"],
  document_unsupported: [400, "invalid_request_error", "Cursor does not support document blocks.", "cursor_document_unsupported"],
  relay_shutting_down: [503, "api_error", "The relay is shutting down.", "cursor_relay_shutting_down"],
} as const satisfies Readonly<Record<CursorErrorCode, ErrorRow>>;

const CODES = Object.keys(EXPECTED) as CursorErrorCode[];

describe("Cursor error table", () => {
  it("holds exactly the fixed Cursor error codes", () => {
    assert.deepEqual(Object.keys(CURSOR_ERRORS).sort(), [...CODES].sort());
  });

  for (const code of CODES) {
    it(`gives ${code} one fixed reply and event with no retry`, () => {
      const [status, type, text, event] = EXPECTED[code];
      assert.deepEqual(CURSOR_ERRORS[code], { status, type, text, event, headers: { "x-should-retry": "false" } });
    });
  }
});

describe("Cursor provider events", () => {
  it("retains shared leg events and the fixed events for Cursor errors", () => {
    const names = Object.values(events.CURSOR_EVENTS);
    const expected = new Set([
      ...Object.values(events.providerEvents("cursor")),
      ...Object.values(EXPECTED).map(([, , , event]) => event),
    ]);
    assert.deepEqual(names.toSorted(), [...expected].sort());
  });
});

describe("Cursor contract", () => {
  it("fixes the MCP bridge name across the runner, workspace and stream", () => {
    assert.equal(contract.CURSOR_MCP_SERVER_NAME, "subswitch_cursor_bridge");
  });

  it("fixes the workspace, neutral and CLI config folder names", () => {
    assert.deepEqual(contract.CURSOR_FOLDERS, {
      workspaceRoot: "cursor", neutral: "cursor-cwd", configRoot: "cursor-config", cliConfig: "cli",
    });
  });

  // These limits apply at more than one site. A change at one site must not widen the other.
  const limits = {
    CURSOR_MAX_STDOUT_LINE_BYTES: 4_194_304,
    CURSOR_MAX_STDERR_BYTES: 65_536,
    CURSOR_MAX_TOOL_FILE_BYTES: 4_194_304,
    CURSOR_MAX_PROMPT_ECHO_BYTES: 4_193_280,
    CURSOR_KILL_GRACE_MS: 2_000,
    CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS: 8,
  } as const;

  for (const name of Object.keys(limits) as (keyof typeof limits)[]) {
    it(`fixes the ${name} bound`, () => {
      assert.equal(contract[name], limits[name]);
    });
  }
});
