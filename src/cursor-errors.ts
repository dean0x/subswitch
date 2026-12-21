import { CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS } from "./cursor-contract.js";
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
    text: "The cursor: qualifier must name a valid Cursor model ID.",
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
