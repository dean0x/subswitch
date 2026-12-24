import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AcpReplyLegProfile } from "../../src/acp-leg.js";
import * as contract from "../../src/cursor-contract.js";
import { CURSOR_ERRORS, CURSOR_MODEL_ERRORS, CURSOR_SESSION_ERRORS, type CursorErrorCode } from "../../src/cursor-errors.js";
import type { CursorCarry, CursorSessionError } from "../../src/cursor-session.js";
import type { AnthropicErrorType } from "../../src/errors.js";
import * as events from "../../src/provider-events.js";

// Pin the client and log contract independently of the provider table.
type ErrorRow = readonly [status: number, type: AnthropicErrorType, text: string, event: string];
const EXPECTED = {
  not_in_pool: [400, "invalid_request_error", "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.", "cursor_model_not_in_pool"],
  paid_family_needs_pin: [400, "invalid_request_error", "To use this paid Cursor model, select a specific version or CLI ID.", "cursor_model_not_in_pool"],
  bad_id: [400, "invalid_request_error", "The cursor: or grok-build: qualifier must name a valid Cursor model ID.", "cursor_bad_model_id"],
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

const LOGIN = "`subswitch login cursor`";
const CONTINUE = "Send a new message to continue.";
const conflict = ([, type, text, event]: ErrorRow): ErrorRow => [409, type, text, event];
const FOREIGN = [409, "invalid_request_error", `Cursor tried to use a tool of its own, outside the allowed set. Subswitch stopped the run. ${CONTINUE}`, "cursor_tool_not_allowed"] as const;
const STOPPED = [502, "api_error", "The Cursor host of Subswitch stopped before the reply ended. Send the message again.", "cursor_host_stopped"] as const;
const CHAT_BUSY = [429, "rate_limit_error", "This Cursor conversation already has a request in progress. Wait until it ends, then try again.", "cursor_busy_chat"] as const;
const CONVERSATION_CAP = [429, "rate_limit_error", "Subswitch has reached the providers.cursor.maxConversations limit. Wait until a conversation ends, or increase the limit.", "cursor_conversation_cap"] as const;
const SESSION_EXPECTED = {
  sdk_missing: [503, "api_error", "The Cursor SDK is missing. To add it, reinstall Subswitch with optional dependencies.", "cursor_sdk_missing"],
  sdk_incompatible: [503, "api_error", "The Cursor SDK is not compatible. Subswitch supports version 1.6.1. Reinstall Subswitch with optional dependencies.", "cursor_sdk_incompatible"],
  host_start_failed: [503, "api_error", "Subswitch could not start the Cursor host. Subswitch tries the start again on the next valid request after 30 seconds.", "cursor_host_start_failed"],
  start_failed: [503, "api_error", "Subswitch could not start the Cursor conversation. Send the message again.", "cursor_start_failed"],
  start_timeout: [504, "api_error", "Subswitch timed out before the Cursor conversation was ready. Send the message again.", "cursor_startup_timeout"],
  state_folder: [503, "api_error", "Subswitch could not use a private Cursor state folder. Check the owner and the permissions of the Subswitch state folder.", "cursor_state_folder"],
  state_in_repository: [503, "api_error", "The Subswitch state folder is inside a git repository. Move it out of the repository, then start Subswitch again.", "cursor_state_in_repository"],
  signed_out: [401, "authentication_error", `Subswitch has no valid Cursor sign-in. Run ${LOGIN} in your own Terminal, or set CURSOR_API_KEY and start Subswitch again. Subswitch can need up to 30 seconds to see the new sign-in.`, "cursor_signed_out"],
  key_refused: [401, "authentication_error", `Cursor refused the key, or the form of the key is wrong. Check CURSOR_API_KEY, or run ${LOGIN} to sign in again.`, "cursor_key_refused"],
  auth_file_unavailable: [503, "api_error", `Subswitch could not read the stored Cursor sign-in. Run ${LOGIN} to sign in again.`, "cursor_auth_file_unavailable"],
  auth_file_unsafe: [503, "api_error", `The stored Cursor sign-in is not private, so Subswitch did not use it. Run ${LOGIN} to check it.`, "cursor_auth_file_unsafe"],
  rate_limited: [429, "rate_limit_error", "Cursor limits the number of requests at this time. Wait, then send the message again.", "cursor_rate_limited"],
  usage_limit: [429, "rate_limit_error", "Your Cursor account has reached a usage limit. Check the usage in your Cursor account.", "cursor_usage_limit"],
  plan_no_sdk: [403, "permission_error", "Your Cursor plan does not permit this request through the Cursor SDK. Check the plan in your Cursor account.", "cursor_plan_no_sdk"],
  network_error: [502, "api_error", "The connection to Cursor failed. Check your network, then send the message again.", "cursor_network_error"],
  provider_error: [502, "api_error", "The model provider did not complete the request.", "cursor_provider_error"],
  provider_refused: [409, "invalid_request_error", "The model provider refused this request under its usage guidelines. Subswitch did not send it again, did not change it and did not use another model. Change your message, start a new session or select another model.", "cursor_provider_refused"],
  model_unavailable: [404, "not_found_error", "Cursor did not accept this model for this account. Select another Cursor model.", "cursor_unknown_model"],
  run_failed: [502, "api_error", "The Cursor run failed. Send the message again. If it fails again, check your Cursor account.", "cursor_run_failed"],
  run_limit_reached: [409, "invalid_request_error", `The Cursor run reached a limit and stopped. ${CONTINUE}`, "cursor_run_limit_reached"],
  foreign_tool: FOREIGN,
  builtin_tool_blocked: FOREIGN,
  foreign_session: [502, "api_error", `Cursor made a tool call for a different session. Subswitch stopped the run. ${CONTINUE}`, "cursor_foreign_session"],
  tool_event_timeout: [502, "api_error", `Cursor did not report a tool call correctly in time. Subswitch stopped the run. ${CONTINUE}`, "cursor_tool_event_timeout"],
  tool_input_too_large: [502, "api_error", "The model made a tool call with too much input. Subswitch stopped the run. Ask for smaller steps.", "cursor_tool_input_too_large"],
  tool_call_lost: [409, "invalid_request_error", `A Cursor tool call ended before it got its result. ${CONTINUE}`, "cursor_tool_call_lost"],
  late_tool_call: [502, "api_error", `Cursor made a tool call too late. Subswitch stopped the run. ${CONTINUE}`, "cursor_late_tool_call"],
  too_many_tool_calls: [502, "api_error", "The Cursor run reached its limit for tool calls. Subswitch stopped the run. Ask for smaller steps.", "cursor_too_many_tool_calls"],
  tool_id_collision: [502, "api_error", `Subswitch could not give a unique ID to a Cursor tool call. ${CONTINUE}`, "cursor_tool_id_collision"],
  permission_unanswerable: [502, "api_error", `Subswitch could not answer a permission request of Cursor. ${CONTINUE}`, "cursor_permission_unanswerable"],
  client_too_slow: [502, "api_error", `Subswitch stopped the Cursor run, because too much output waited for the reply. ${CONTINUE}`, "cursor_client_too_slow"],
  host_stopped: STOPPED,
  process_exited: STOPPED,
  chat_ended: [502, "api_error", "The Cursor host does not have this conversation now. Send the message again.", "cursor_chat_ended"],
  acp_protocol: [502, "api_error", "Subswitch could not process the reply of Cursor. Send the message again.", "cursor_acp_protocol"],
  controls_unavailable: [503, "api_error", "Subswitch could not check the Cursor conversation. Send the message again.", "cursor_controls_unavailable"],
  chat_busy: CHAT_BUSY,
  conversation_busy: CHAT_BUSY,
  busy: [429, "rate_limit_error", "Subswitch has reached the providers.cursor.maxConcurrentRuns limit. Wait until a run ends, or increase the limit.", "cursor_concurrent_runs_exceeded"],
  conversation_cap: CONVERSATION_CAP,
  process_cap: CONVERSATION_CAP,
  eviction_pending: [429, "rate_limit_error", "Subswitch did not start a Cursor conversation, because the stop of an older one did not finish. Send the message again.", "cursor_eviction_pending"],
  turn_timeout: [504, "api_error", `The Cursor reply reached the providers.cursor.requestTimeoutMs limit. ${CONTINUE}`, "cursor_timeout"],
  stream_idle: [504, "api_error", `Cursor sent no update before the providers.cursor.streamIdleTimeoutMs limit. ${CONTINUE}`, "cursor_stream_idle"],
  conversation_tokens_exceeded: [409, "invalid_request_error", "The Cursor session exceeds providers.cursor.maxConversationTokens. Start a new session, or use /compact.", "cursor_conversation_tokens_exceeded"],
  prompt_too_large: [413, "request_too_large", "The conversation exceeds the Cursor prompt size limit. Start a new session, or use /compact.", "cursor_prompt_too_large"],
  tool_result_too_large: [413, "request_too_large", "A tool result exceeds the Cursor tool result size limit. Ask for a smaller result.", "cursor_tool_result_too_large"],
  message_refused: [409, "invalid_request_error", "The tool list is too large for the Cursor route. It can have at most 256 tools, and 64 KiB for each description. A large tool schema can also pass the limit. Turn on tool search, or remove MCP servers.", "cursor_message_refused"],
  tool_name_unsupported: [409, "invalid_request_error", "The Cursor route does not support a tool name in this request. Use 1 to 128 letters, digits, underscores or hyphens. The name task is reserved. Rename the tool, or remove its MCP server.", "cursor_tool_name_unsupported"],
  result_not_used: [409, "invalid_request_error", `The Cursor conversation can not use this tool result. ${CONTINUE}`, "cursor_result_not_used"],
  tool_results_mismatch: conflict(EXPECTED.tool_results_mismatch),
  system_text_changed: conflict(EXPECTED.system_text_changed),
  tool_list_changed: conflict(EXPECTED.tool_list_changed),
  invalid_request: EXPECTED.invalid_request,
  forced_tool_choice: EXPECTED.forced_tool_choice,
  stop_sequences_unsupported: EXPECTED.stop_sequences_unsupported,
  image_unsupported: EXPECTED.image_unsupported,
  document_unsupported: EXPECTED.document_unsupported,
  relay_shutting_down: EXPECTED.relay_shutting_down,
} as const satisfies Readonly<Record<keyof typeof CURSOR_SESSION_ERRORS, ErrorRow>>;
const SESSION_CODES = Object.keys(SESSION_EXPECTED) as (keyof typeof SESSION_EXPECTED)[];
const START_DELAY_CODES: readonly string[] = ["host_start_failed", "eviction_pending"];

describe("Cursor SDK session error table", () => {
  // The shared leg takes the table only if it has a row for each code of the session and the engine.
  const rows: AcpReplyLegProfile<CursorSessionError, never, CursorCarry>["errors"] = CURSOR_SESSION_ERRORS;

  it("holds exactly the codes of the session and the shared engine", () => {
    assert.deepEqual(Object.keys(rows).sort(), [...SESSION_CODES].sort());
  });

  for (const code of SESSION_CODES) {
    it(`gives ${code} one fixed reply and event`, () => {
      const [status, type, text, event] = SESSION_EXPECTED[code];
      const headers = START_DELAY_CODES.includes(code) ? { "retry-after": "30" } : { "x-should-retry": "false" };
      assert.deepEqual(rows[code], { status, type, text, event, headers });
    });
  }

  it("names no program, no old sign-in command and no value from outside", () => {
    for (const { text } of [...Object.values(rows), ...Object.values(CURSOR_MODEL_ERRORS)]) {
      assert.doesNotMatch(text, /\bCLI\b|agent login|https?:|~\/|\/(?:Users|home|private|tmp|var)\b|undefined|NaN|[\r\n]/);
      assert.ok(text.length <= 300, text);
    }
  });
});

describe("Cursor model check rows", () => {
  it("gives each refusal of the model check one fixed reply", () => {
    const row = (text: string) => ({ status: 400, type: "invalid_request_error", event: "cursor_model_not_in_pool", text, headers: { "x-should-retry": "false" } });
    assert.deepEqual(CURSOR_MODEL_ERRORS, {
      not_in_pool: row(EXPECTED.not_in_pool[2]),
      paid_family_needs_pin: row("To use this paid Cursor model, select a specific version or model ID."),
      unverified_billing: row("Subswitch has no verified billing for this Cursor model."),
    });
  });
});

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
      ...Object.values(SESSION_EXPECTED).map(([, , , event]) => event),
      "cursor_summary_started",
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
