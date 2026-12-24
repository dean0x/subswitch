import type { AcpConversationError } from "./acp-conversation.js";
import { CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS } from "./cursor-contract.js";
import type { CursorHostFault } from "./cursor-host.js";
import { CURSOR_CHANNEL_LIMITS } from "./cursor-host-protocol.js";
import { CURSOR_SDK_ERRORS } from "./cursor-sdk-loader.js";
import type { CursorSessionError } from "./cursor-session.js";
import { NO_RETRY_HEADERS, type AnthropicError } from "./errors.js";
import { CURSOR_EVENTS } from "./provider-events.js";

const RESUME_HINT = "Start a new session, or use /compact.";
const SIGN_IN_HINT = "Run `agent login` in your own Terminal.";
export const CURSOR_START_RETRY_DELAY_MS = 30_000;
const START_RETRY_HINT = `Subswitch tries the start again on the next valid request after ${CURSOR_START_RETRY_DELAY_MS / 1000} seconds.`;

/** Classify known lines in bounded stderr locally. Never return the matched text. */
export const SIGN_IN_TEXT = /^[ \t]*(?:Authentication required\.?|Authentication required\. Please run 'agent login' first\.|Error: Unauthorized\.?|You are not logged in\.?)[ \t]*\r?$/im;

type CursorEventName = (typeof CURSOR_EVENTS)[keyof typeof CURSOR_EVENTS];

type CursorErrorEntry = AnthropicError & {
  readonly text: string;
  readonly event: CursorEventName;
  readonly headers: typeof NO_RETRY_HEADERS;
};

/** Fixed failures only. Use the common error emitters to render the text. */
export const CURSOR_ERRORS = {
  not_in_pool: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.modelNotInPool, headers: NO_RETRY_HEADERS,
    text: "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.",
  },
  paid_family_needs_pin: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.modelNotInPool, headers: NO_RETRY_HEADERS,
    text: "To use this paid Cursor model, select a specific version or CLI ID.",
  },
  bad_id: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.badModelId, headers: NO_RETRY_HEADERS,
    text: "The cursor: or grok-build: qualifier must name a valid Cursor model ID.",
  },
  binary_missing: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.binaryMissing, headers: NO_RETRY_HEADERS,
    text: "Subswitch could not find a usable Cursor CLI binary.",
  },
  history_mismatch: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.historyMismatch, headers: NO_RETRY_HEADERS,
    text: `The conversation history does not match an active Cursor session. ${RESUME_HINT}`,
  },
  history_unusable: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.historyUnusable, headers: NO_RETRY_HEADERS,
    text: `The Cursor session can not resume. ${RESUME_HINT}`,
  },
  tool_results_mismatch: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.toolResultsMismatch, headers: NO_RETRY_HEADERS,
    text: `The tool results do not match the pending Cursor tool calls. ${RESUME_HINT}`,
  },
  system_text_changed: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.systemTextChanged, headers: NO_RETRY_HEADERS,
    text: `The system text changed since the last Cursor turn. ${RESUME_HINT}`,
  },
  tool_list_changed: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.toolListChanged, headers: NO_RETRY_HEADERS,
    text: `The tool list changed since the last Cursor turn. ${RESUME_HINT}`,
  },
  busy_chat: {
    status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.busyChat, headers: NO_RETRY_HEADERS,
    text: "The Cursor session already has a request in progress.",
  },
  concurrent_runs_exceeded: {
    status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.concurrentRunsExceeded, headers: NO_RETRY_HEADERS,
    text: "Cursor CLI has reached the providers.cursor.maxConcurrentRuns limit.",
  },
  conversation_tokens_exceeded: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.conversationTokensExceeded, headers: NO_RETRY_HEADERS,
    text: `The Cursor session exceeds providers.cursor.maxConversationTokens. ${RESUME_HINT}`,
  },
  unknown_model: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.unknownModel, headers: NO_RETRY_HEADERS,
    text: "Cursor CLI does not know this model.",
  },
  run_failed: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.runFailed, headers: NO_RETRY_HEADERS,
    text: "Cursor CLI run failed. Cursor can refuse a run, for example at a usage limit. Check your Cursor account.",
  },
  timeout: {
    status: 504, type: "api_error", event: CURSOR_EVENTS.timeout, headers: NO_RETRY_HEADERS,
    text: "Cursor CLI timed out.",
  },
  startup_timeout: {
    status: 504, type: "api_error", event: CURSOR_EVENTS.startupTimeout, headers: NO_RETRY_HEADERS,
    text: `Subswitch timed out while it prepared Cursor. ${START_RETRY_HINT}`,
  },
  signed_out: {
    status: 401, type: "authentication_error", event: CURSOR_EVENTS.signedOut, headers: NO_RETRY_HEADERS,
    text: `The Cursor sign-in is absent. ${SIGN_IN_HINT}`,
  },
  sign_in_unknown: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.signInUnknown, headers: NO_RETRY_HEADERS,
    text: "Subswitch could not verify the Cursor sign-in.",
  },
  sign_in_source: {
    status: 401, type: "authentication_error", event: CURSOR_EVENTS.signInSource, headers: NO_RETRY_HEADERS,
    text: `Cursor CLI did not use a Cursor sign-in. ${SIGN_IN_HINT}`,
  },
  sign_in_failed: {
    status: 401, type: "authentication_error", event: CURSOR_EVENTS.signInFailed, headers: NO_RETRY_HEADERS,
    text: `The Cursor sign-in is absent or expired. ${SIGN_IN_HINT}`,
  },
  tool_not_allowed: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.toolNotAllowed, headers: NO_RETRY_HEADERS,
    text: "Cursor CLI tried to use a tool outside the allowed set.",
  },
  builtin_result_not_denied: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.builtinResultNotDenied, headers: NO_RETRY_HEADERS,
    text: "Cursor CLI returned an unexpected built-in tool result.",
  },
  denied_builtin_limit: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.deniedBuiltinLimit, headers: NO_RETRY_HEADERS,
    text: `Cursor CLI stopped after ${CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS} denied built-in tool attempts.`,
  },
  preflight_failed: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.preflightFailed, headers: NO_RETRY_HEADERS,
    text: "Cursor CLI could not complete its MCP checks.",
  },
  state_folder: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.stateFolder, headers: NO_RETRY_HEADERS,
    text: "Subswitch could not use a private Cursor state folder.",
  },
  mcp_entry_missing: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.mcpEntryMissing, headers: NO_RETRY_HEADERS,
    text: "The Cursor MCP entry is missing. Use a built Subswitch package.",
  },
  input_over_cap: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.inputOverCap, headers: NO_RETRY_HEADERS,
    text: "The request exceeds a Cursor input size limit.",
  },
  invalid_request: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.invalidRequest, headers: NO_RETRY_HEADERS,
    text: "The request is not a valid Cursor Messages request.",
  },
  forced_tool_choice: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.forcedToolChoice, headers: NO_RETRY_HEADERS,
    text: "Cursor does not support tool_choice tool or any.",
  },
  stop_sequences_unsupported: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.stopSequencesUnsupported, headers: NO_RETRY_HEADERS,
    text: "Cursor does not support stop_sequences.",
  },
  image_unsupported: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.imageUnsupported, headers: NO_RETRY_HEADERS,
    text: "Cursor does not support image blocks.",
  },
  document_unsupported: {
    status: 400, type: "invalid_request_error", event: CURSOR_EVENTS.documentUnsupported, headers: NO_RETRY_HEADERS,
    text: "Cursor does not support document blocks.",
  },
  relay_shutting_down: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.relayShuttingDown, headers: NO_RETRY_HEADERS,
    text: "The relay is shutting down.",
  },
} as const satisfies Readonly<Record<string, CursorErrorEntry>>;

export const CURSOR_UNVERIFIED_BILLING = {
  ...CURSOR_ERRORS.not_in_pool,
  text: "Subswitch has no verified billing for this Cursor model.",
} as const;

const RETRYABLE_START_ERRORS = {
  binary_missing: { ...CURSOR_ERRORS.binary_missing, text: `${CURSOR_ERRORS.binary_missing.text} ${START_RETRY_HINT}` },
  state_folder: { ...CURSOR_ERRORS.state_folder, text: `${CURSOR_ERRORS.state_folder.text} ${START_RETRY_HINT}` },
  startup_timeout: CURSOR_ERRORS.startup_timeout,
} as const;

export type CursorErrorCode = keyof typeof CURSOR_ERRORS;
export type CursorReply = (typeof CURSOR_ERRORS)[CursorErrorCode] | typeof CURSOR_UNVERIFIED_BILLING
  | (typeof RETRYABLE_START_ERRORS)[keyof typeof RETRYABLE_START_ERRORS];

export const isRetryableCursorStart = (code: CursorErrorCode): code is keyof typeof RETRYABLE_START_ERRORS =>
  Object.hasOwn(RETRYABLE_START_ERRORS, code);

export const cursorStartupReply = (code: CursorErrorCode): CursorReply =>
  isRetryableCursorStart(code) ? RETRYABLE_START_ERRORS[code] : CURSOR_ERRORS[code];

/** The rows of the model and billing checks of the SDK route. */
export const CURSOR_MODEL_ERRORS = {
  not_in_pool: CURSOR_ERRORS.not_in_pool,
  paid_family_needs_pin: {
    ...CURSOR_ERRORS.paid_family_needs_pin, text: "To use this paid Cursor model, select a specific version or model ID.",
  },
  unverified_billing: CURSOR_UNVERIFIED_BILLING,
} as const;
export type CursorModelError = keyof typeof CURSOR_MODEL_ERRORS;
export type CursorModelReply = (typeof CURSOR_MODEL_ERRORS)[CursorModelError];

type CursorSessionErrorEntry = Omit<CursorErrorEntry, "headers"> & {
  readonly headers: typeof NO_RETRY_HEADERS | { readonly "retry-after": string };
};

const AFTER_START_DELAY = { "retry-after": String(CURSOR_START_RETRY_DELAY_MS / 1000) } as const;
const SEND_AGAIN = "Send the message again.";
const CONTINUE_HINT = "Send a new message to continue.";
export const CURSOR_LOGIN_COMMAND = "`subswitch login cursor`";

const CHAT_BUSY = {
  status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.busyChat, headers: NO_RETRY_HEADERS,
  text: "This Cursor conversation already has a request in progress. Wait until it ends, then try again.",
} as const;
const CONVERSATION_CAP = {
  status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.conversationCap, headers: NO_RETRY_HEADERS,
  text: "Subswitch has reached the providers.cursor.maxConversations limit. Wait until a conversation ends, or increase the limit.",
} as const;
const HOST_STOPPED = {
  status: 502, type: "api_error", event: CURSOR_EVENTS.hostStopped, headers: NO_RETRY_HEADERS,
  text: `The Cursor host of Subswitch stopped before the reply ended. ${SEND_AGAIN}`,
} as const;
// Claude Code sends a request again in other forms after a 400 or 422, and a form can start a second run.
// A form can also have fewer tools. So a fault of the chat or of its tool list has the status 409.
const FOREIGN_TOOL = {
  status: 409, type: "invalid_request_error", event: CURSOR_EVENTS.toolNotAllowed, headers: NO_RETRY_HEADERS,
  text: `Cursor tried to use a tool of its own, outside the allowed set. Subswitch stopped the run. ${CONTINUE_HINT}`,
} as const;

/** One fixed row for each code of the SDK session and of the shared engine. */
export const CURSOR_SESSION_ERRORS = {
  sdk_missing: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.sdkMissing, headers: NO_RETRY_HEADERS,
    text: CURSOR_SDK_ERRORS.sdk_missing,
  },
  sdk_incompatible: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.sdkIncompatible, headers: NO_RETRY_HEADERS,
    text: CURSOR_SDK_ERRORS.sdk_incompatible,
  },
  host_start_failed: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.hostStartFailed, headers: AFTER_START_DELAY,
    text: `Subswitch could not start the Cursor host. ${START_RETRY_HINT}`,
  },
  start_failed: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.startFailed, headers: NO_RETRY_HEADERS,
    text: `Subswitch could not start the Cursor conversation. ${SEND_AGAIN}`,
  },
  start_timeout: {
    status: 504, type: "api_error", event: CURSOR_EVENTS.startupTimeout, headers: NO_RETRY_HEADERS,
    text: `Subswitch timed out before the Cursor conversation was ready. ${SEND_AGAIN}`,
  },
  state_folder: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.stateFolder, headers: NO_RETRY_HEADERS,
    text: "Subswitch could not use a private Cursor state folder. Check the owner and the permissions of the Subswitch state folder.",
  },
  state_in_repository: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.stateInRepository, headers: NO_RETRY_HEADERS,
    text: "The Subswitch state folder is inside a git repository. Move it out of the repository, then start Subswitch again.",
  },
  signed_out: {
    status: 401, type: "authentication_error", event: CURSOR_EVENTS.signedOut, headers: NO_RETRY_HEADERS,
    text: `Subswitch has no valid Cursor sign-in. Run ${CURSOR_LOGIN_COMMAND} in your own Terminal, or set CURSOR_API_KEY and start Subswitch again. `
      + `Subswitch can need up to ${CURSOR_START_RETRY_DELAY_MS / 1000} seconds to see the new sign-in.`,
  },
  key_refused: {
    status: 401, type: "authentication_error", event: CURSOR_EVENTS.keyRefused, headers: NO_RETRY_HEADERS,
    text: `Cursor refused the key, or the form of the key is wrong. Check CURSOR_API_KEY, or run ${CURSOR_LOGIN_COMMAND} to sign in again.`,
  },
  auth_file_unavailable: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.authFileUnavailable, headers: NO_RETRY_HEADERS,
    text: `Subswitch could not read the stored Cursor sign-in. Run ${CURSOR_LOGIN_COMMAND} to sign in again.`,
  },
  auth_file_unsafe: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.authFileUnsafe, headers: NO_RETRY_HEADERS,
    text: `The stored Cursor sign-in is not private, so Subswitch did not use it. Run ${CURSOR_LOGIN_COMMAND} to check it.`,
  },
  rate_limited: {
    status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.rateLimited, headers: NO_RETRY_HEADERS,
    text: "Cursor limits the number of requests at this time. Wait, then send the message again.",
  },
  usage_limit: {
    status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.usageLimit, headers: NO_RETRY_HEADERS,
    text: "Your Cursor account has reached a usage limit. Check the usage in your Cursor account.",
  },
  plan_no_sdk: {
    status: 403, type: "permission_error", event: CURSOR_EVENTS.planNoSdk, headers: NO_RETRY_HEADERS,
    text: "Your Cursor plan does not permit this request through the Cursor SDK. Check the plan in your Cursor account.",
  },
  network_error: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.networkError, headers: NO_RETRY_HEADERS,
    text: "The connection to Cursor failed. Check your network, then send the message again.",
  },
  provider_error: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.providerError, headers: NO_RETRY_HEADERS,
    text: "The model provider did not complete the request.",
  },
  provider_refused: {
    status: 409, type: "invalid_request_error", event: CURSOR_EVENTS.providerRefused, headers: NO_RETRY_HEADERS,
    text: "The model provider refused this request under its usage guidelines. Subswitch did not send it again, did not change it and "
      + "did not use another model. Change your message, start a new session or select another model.",
  },
  model_unavailable: {
    status: 404, type: "not_found_error", event: CURSOR_EVENTS.unknownModel, headers: NO_RETRY_HEADERS,
    text: "Cursor did not accept this model for this account. Select another Cursor model.",
  },
  run_failed: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.runFailed, headers: NO_RETRY_HEADERS,
    text: `The Cursor run failed. ${SEND_AGAIN} If it fails again, check your Cursor account.`,
  },
  run_limit_reached: {
    status: 409, type: "invalid_request_error", event: CURSOR_EVENTS.runLimitReached, headers: NO_RETRY_HEADERS,
    text: `The Cursor run reached a limit and stopped. ${CONTINUE_HINT}`,
  },
  foreign_tool: FOREIGN_TOOL,
  builtin_tool_blocked: FOREIGN_TOOL,
  foreign_session: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.foreignSession, headers: NO_RETRY_HEADERS,
    text: `Cursor made a tool call for a different session. Subswitch stopped the run. ${CONTINUE_HINT}`,
  },
  tool_event_timeout: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.toolEventTimeout, headers: NO_RETRY_HEADERS,
    text: `Cursor did not report a tool call correctly in time. Subswitch stopped the run. ${CONTINUE_HINT}`,
  },
  tool_input_too_large: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.toolInputTooLarge, headers: NO_RETRY_HEADERS,
    text: "The model made a tool call with too much input. Subswitch stopped the run. Ask for smaller steps.",
  },
  tool_call_lost: {
    status: 409, type: "invalid_request_error", event: CURSOR_EVENTS.toolCallLost, headers: NO_RETRY_HEADERS,
    text: `A Cursor tool call ended before it got its result. ${CONTINUE_HINT}`,
  },
  late_tool_call: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.lateToolCall, headers: NO_RETRY_HEADERS,
    text: `Cursor made a tool call too late. Subswitch stopped the run. ${CONTINUE_HINT}`,
  },
  too_many_tool_calls: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.tooManyToolCalls, headers: NO_RETRY_HEADERS,
    text: "The Cursor run reached its limit for tool calls. Subswitch stopped the run. Ask for smaller steps.",
  },
  tool_id_collision: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.toolIdCollision, headers: NO_RETRY_HEADERS,
    text: `Subswitch could not give a unique ID to a Cursor tool call. ${CONTINUE_HINT}`,
  },
  permission_unanswerable: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.permissionUnanswerable, headers: NO_RETRY_HEADERS,
    text: `Subswitch could not answer a permission request of Cursor. ${CONTINUE_HINT}`,
  },
  client_too_slow: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.clientTooSlow, headers: NO_RETRY_HEADERS,
    text: `Subswitch stopped the Cursor run, because too much output waited for the reply. ${CONTINUE_HINT}`,
  },
  host_stopped: HOST_STOPPED,
  process_exited: HOST_STOPPED,
  chat_ended: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.chatEnded, headers: NO_RETRY_HEADERS,
    text: `The Cursor host does not have this conversation now. ${SEND_AGAIN}`,
  },
  acp_protocol: {
    status: 502, type: "api_error", event: CURSOR_EVENTS.acpProtocol, headers: NO_RETRY_HEADERS,
    text: `Subswitch could not process the reply of Cursor. ${SEND_AGAIN}`,
  },
  controls_unavailable: {
    status: 503, type: "api_error", event: CURSOR_EVENTS.controlsUnavailable, headers: NO_RETRY_HEADERS,
    text: `Subswitch could not check the Cursor conversation. ${SEND_AGAIN}`,
  },
  chat_busy: CHAT_BUSY,
  conversation_busy: CHAT_BUSY,
  busy: {
    status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.concurrentRunsExceeded, headers: NO_RETRY_HEADERS,
    text: "Subswitch has reached the providers.cursor.maxConcurrentRuns limit. Wait until a run ends, or increase the limit.",
  },
  // The route has one limit for conversations and for live sessions.
  conversation_cap: CONVERSATION_CAP,
  process_cap: CONVERSATION_CAP,
  eviction_pending: {
    status: 429, type: "rate_limit_error", event: CURSOR_EVENTS.evictionPending, headers: AFTER_START_DELAY,
    text: `Subswitch did not start a Cursor conversation, because the stop of an older one did not finish. ${SEND_AGAIN}`,
  },
  turn_timeout: {
    status: 504, type: "api_error", event: CURSOR_EVENTS.timeout, headers: NO_RETRY_HEADERS,
    text: `The Cursor reply reached the providers.cursor.requestTimeoutMs limit. ${CONTINUE_HINT}`,
  },
  stream_idle: {
    status: 504, type: "api_error", event: CURSOR_EVENTS.streamIdle, headers: NO_RETRY_HEADERS,
    text: `Cursor sent no update before the providers.cursor.streamIdleTimeoutMs limit. ${CONTINUE_HINT}`,
  },
  conversation_tokens_exceeded: { ...CURSOR_ERRORS.conversation_tokens_exceeded, status: 409 },
  prompt_too_large: {
    status: 413, type: "request_too_large", event: CURSOR_EVENTS.promptTooLarge, headers: NO_RETRY_HEADERS,
    text: `The conversation exceeds the Cursor prompt size limit. ${RESUME_HINT}`,
  },
  tool_result_too_large: {
    status: 413, type: "request_too_large", event: CURSOR_EVENTS.toolResultTooLarge, headers: NO_RETRY_HEADERS,
    text: "A tool result exceeds the Cursor tool result size limit. Ask for a smaller result.",
  },
  message_refused: {
    status: 409, type: "invalid_request_error", event: CURSOR_EVENTS.messageRefused, headers: NO_RETRY_HEADERS,
    text: `The tool list is too large for the Cursor route. It can have at most ${CURSOR_CHANNEL_LIMITS.tools} tools, `
      + `and ${CURSOR_CHANNEL_LIMITS.toolDescriptionBytes / 1024} KiB for each description. A large tool schema can also pass the limit. `
      + "Turn on tool search, or remove MCP servers.",
  },
  tool_name_unsupported: {
    status: 409, type: "invalid_request_error", event: CURSOR_EVENTS.toolNameUnsupported, headers: NO_RETRY_HEADERS,
    text: "The Cursor route does not support a tool name in this request. Use 1 to 128 letters, digits, underscores or hyphens. "
      + "The name task is reserved. Rename the tool, or remove its MCP server.",
  },
  result_not_used: {
    status: 409, type: "invalid_request_error", event: CURSOR_EVENTS.resultNotUsed, headers: NO_RETRY_HEADERS,
    text: `The Cursor conversation can not use this tool result. ${CONTINUE_HINT}`,
  },
  tool_results_mismatch: { ...CURSOR_ERRORS.tool_results_mismatch, status: 409 },
  system_text_changed: { ...CURSOR_ERRORS.system_text_changed, status: 409 },
  tool_list_changed: { ...CURSOR_ERRORS.tool_list_changed, status: 409 },
  invalid_request: CURSOR_ERRORS.invalid_request,
  forced_tool_choice: CURSOR_ERRORS.forced_tool_choice,
  stop_sequences_unsupported: CURSOR_ERRORS.stop_sequences_unsupported,
  image_unsupported: CURSOR_ERRORS.image_unsupported,
  document_unsupported: CURSOR_ERRORS.document_unsupported,
  relay_shutting_down: CURSOR_ERRORS.relay_shutting_down,
} as const satisfies Readonly<Record<CursorSessionError | AcpConversationError, CursorSessionErrorEntry>>;

const NO_HOST_ANSWER = "The Cursor host gave no usable answer. Run the command again.";

/** One fixed row for each host fault in the output of a command. The rows above are for a request. */
export const CURSOR_COMMAND_ERRORS = {
  ...CURSOR_SDK_ERRORS,
  host_start_failed: "Subswitch could not start the Cursor host. Run the command again. If it fails again, reinstall Subswitch.",
  state_folder: CURSOR_SESSION_ERRORS.state_folder.text,
  state_in_repository: "The Subswitch state folder is inside a git repository. Move it out of the repository, then run the command again.",
  signed_out: `Subswitch has no valid Cursor sign-in. Run ${CURSOR_LOGIN_COMMAND}, or set CURSOR_API_KEY.`,
  key_refused: CURSOR_SESSION_ERRORS.key_refused.text,
  auth_file_unavailable: CURSOR_SESSION_ERRORS.auth_file_unavailable.text,
  auth_file_unsafe: CURSOR_SESSION_ERRORS.auth_file_unsafe.text,
  rate_limited: "Cursor limits the number of requests at this time. Wait, then run the command again.",
  usage_limit: CURSOR_SESSION_ERRORS.usage_limit.text,
  plan_no_sdk: CURSOR_SESSION_ERRORS.plan_no_sdk.text,
  network_error: "The connection to Cursor failed. Check your network, then run the command again.",
  run_failed: NO_HOST_ANSWER,
  host_stopped: NO_HOST_ANSWER,
  chat_ended: NO_HOST_ANSWER,
  chat_busy: NO_HOST_ANSWER,
  message_refused: NO_HOST_ANSWER,
  relay_shutting_down: NO_HOST_ANSWER,
} as const satisfies Readonly<Record<CursorHostFault, string>>;
