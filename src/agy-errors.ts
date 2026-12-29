import { AGY_MIN_VERSION } from "./agy-contract.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import { RESTART_TO_APPLY, type AnthropicError } from "./errors.js";
import { GEMINI_TIERS } from "./gemini-models.js";
import { AGY_EVENTS } from "./provider-events.js";

const NO_RETRY = { "x-should-retry": "false" } as const;

type AgyErrorEntry = AnthropicError & {
  readonly text: string;
  readonly event: (typeof AGY_EVENTS)[keyof typeof AGY_EVENTS];
  readonly headers: typeof NO_RETRY | { readonly "retry-after": string };
};

/** One fixed row per failure. Use the same type and text in JSON and SSE. */
export const AGY_ERRORS = {
  bad_id: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.badModelId, headers: NO_RETRY,
    text: "The agy: qualifier must name a listed agy model ID.",
  },
  start_timeout: {
    status: 504, type: "api_error", event: AGY_EVENTS.startupTimeout, headers: NO_RETRY,
    text: "Subswitch timed out before agy was ready.",
  },
  process_check_timeout: {
    status: 503, type: "api_error", event: AGY_EVENTS.processCheckTimeout,
    headers: { "retry-after": String(AGY_FIXED_LIMITS.startRetryDelayMs / 1000) },
    text: "The check of the new agy process did not finish in time.",
  },
  turn_timeout: {
    status: 504, type: "api_error", event: AGY_EVENTS.turnTimeout, headers: NO_RETRY,
    text: "The agy turn reached its time limit.",
  },
  stream_idle: {
    status: 504, type: "api_error", event: AGY_EVENTS.streamIdle, headers: NO_RETRY,
    text: "agy did not send an update before the stream idle limit.",
  },
  process_cap: {
    status: 429, type: "rate_limit_error", event: AGY_EVENTS.processCap, headers: NO_RETRY,
    text: "Subswitch has reached the limit for live agy processes.",
  },
  eviction_pending: {
    status: 429, type: "rate_limit_error", event: AGY_EVENTS.evictionPending,
    headers: { "retry-after": String(AGY_FIXED_LIMITS.startRetryDelayMs / 1000) },
    text: "Subswitch did not start agy because cleanup did not finish.",
  },
  busy: {
    status: 429, type: "rate_limit_error", event: AGY_EVENTS.busy, headers: NO_RETRY,
    text: "Subswitch has reached the limit for active agy prompts.",
  },
  conversation_busy: {
    status: 429, type: "rate_limit_error", event: AGY_EVENTS.conversationBusy, headers: NO_RETRY,
    text: "This agy conversation already has a request in progress.",
  },
  conversation_cap: {
    status: 429, type: "rate_limit_error", event: AGY_EVENTS.conversationCap, headers: NO_RETRY,
    text: "Subswitch has reached the limit for agy conversations.",
  },
  too_many_tool_calls: {
    status: 502, type: "api_error", event: AGY_EVENTS.tooManyToolCalls, headers: NO_RETRY,
    text: "The agy turn reached its limit for held tool calls.",
  },
  prompt_too_large: {
    status: 413, type: "request_too_large", event: AGY_EVENTS.promptTooLarge, headers: NO_RETRY,
    text: "The prompt exceeds the agy prompt size limit.",
  },
  tool_result_too_large: {
    status: 413, type: "request_too_large", event: AGY_EVENTS.toolResultTooLarge, headers: NO_RETRY,
    text: "A tool result exceeds the agy tool result size limit.",
  },
  acp_protocol: {
    status: 502, type: "api_error", event: AGY_EVENTS.acpProtocol, headers: NO_RETRY,
    text: "agy did not send a valid ACP reply within the limits.",
  },
  start_failed: {
    status: 503, type: "api_error", event: AGY_EVENTS.startFailed, headers: NO_RETRY,
    text: `Subswitch could not start agy. Subswitch can try again after ${AGY_FIXED_LIMITS.startRetryDelayMs / 1000} seconds.`,
  },
  relay_shutting_down: {
    status: 503, type: "api_error", event: AGY_EVENTS.relayShuttingDown, headers: NO_RETRY,
    text: "The relay will stop.",
  },
  invalid_request: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.invalidRequest, headers: NO_RETRY,
    text: "The request has an invalid format for agy.",
  },
  stop_sequences_unsupported: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.stopSequencesUnsupported, headers: NO_RETRY,
    text: "The agy route does not support stop sequences.",
  },
  forced_tool_choice: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.forcedToolChoice, headers: NO_RETRY,
    text: "The agy route does not support forced tool choice.",
  },
  image_unsupported: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.imageUnsupported, headers: NO_RETRY,
    text: "The agy route does not support images.",
  },
  document_unsupported: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.documentUnsupported, headers: NO_RETRY,
    text: "The agy route does not support documents.",
  },
  tool_list_changed: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.toolListChanged, headers: NO_RETRY,
    text: "The tool list changed during the agy conversation. Send a new message.",
  },
  system_text_changed: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.systemTextChanged, headers: NO_RETRY,
    text: "The system text changed during the agy conversation. Send a new message.",
  },
  tool_results_mismatch: {
    status: 400, type: "invalid_request_error", event: AGY_EVENTS.toolResultsMismatch, headers: NO_RETRY,
    text: "The tool results do not match the held agy tool calls.",
  },
  // Claude Code 2.1.356 sends a request again in other forms after a 400 or 422, and a form can start agy.
  result_not_used: {
    status: 409, type: "invalid_request_error", event: AGY_EVENTS.resultNotUsed, headers: NO_RETRY,
    text: "The agy conversation can not use this tool result. Send a new message.",
  },
  late_tool_call: {
    status: 502, type: "api_error", event: AGY_EVENTS.lateToolCall, headers: NO_RETRY,
    text: "agy made a tool call after the tool call window closed.",
  },
  tool_id_collision: {
    status: 502, type: "api_error", event: AGY_EVENTS.toolIdCollision, headers: NO_RETRY,
    text: "Subswitch could not assign a unique ID to an agy tool call.",
  },
  process_exited: {
    status: 502, type: "api_error", event: AGY_EVENTS.processExited, headers: NO_RETRY,
    text: "The agy process stopped before the turn ended.",
  },
  permission_unanswerable: {
    status: 502, type: "api_error", event: AGY_EVENTS.permissionUnanswerable, headers: NO_RETRY,
    text: "Subswitch could not answer the agy permission request.",
  },
  // The status is 409 for the same reason as in `result_not_used`.
  builtin_tool_blocked: {
    status: 409, type: "invalid_request_error", event: AGY_EVENTS.builtinToolBlocked, headers: NO_RETRY,
    text: "agy tried to use a tool of its own, outside the allowed set. Subswitch stopped the turn. Send a new message to continue.",
  },
  controls_unavailable: {
    status: 503, type: "api_error", event: AGY_EVENTS.controlsUnavailable, headers: NO_RETRY,
    text: "Subswitch could not set up the required agy tool controls.",
  },
  binary_missing: {
    status: 503, type: "api_error", event: AGY_EVENTS.binaryMissing, headers: NO_RETRY,
    text: "Subswitch could not find agy. Install the Antigravity CLI. If it is installed, set `providers.agy.binaryPath` to its absolute path. "
      + RESTART_TO_APPLY,
  },
  launcher_unverified: {
    status: 503, type: "api_error", event: AGY_EVENTS.launcherUnverified, headers: NO_RETRY,
    text: "Subswitch found agy but did not accept the installation. Use the native Antigravity CLI. You or root must own the program and each folder above it, and other users must not have write access.",
  },
  version_unsupported: {
    status: 503, type: "api_error", event: AGY_EVENTS.versionUnsupported, headers: NO_RETRY,
    text: `This agy version is not supported. Install agy ${AGY_MIN_VERSION.join(".")} or later.`,
  },
  agy_not_signed_in: {
    status: 401, type: "authentication_error", event: AGY_EVENTS.signInFailed, headers: NO_RETRY,
    text: "agy is not signed in. Sign in to agy, then try again.",
  },
  model_unavailable: {
    status: 404, type: "not_found_error", event: AGY_EVENTS.modelUnavailable, headers: NO_RETRY,
    text: "agy did not accept this model for this account. Run `agy models` for the full list.",
  },
  agy_error: {
    status: 502, type: "api_error", event: AGY_EVENTS.upstreamError, headers: NO_RETRY,
    text: "agy ended the turn with an error. If you are not signed in, sign in to agy, then try again.",
  },
} as const satisfies Readonly<Record<string, AgyErrorEntry>>;

/** The caller passes only names from the Subswitch registry and names that match the model ID form. */
export const agyModelUnavailable = (model: string, listed: readonly string[]): string => {
  const tier = GEMINI_TIERS.find(({ efforts }) => Object.values(efforts).includes(model));
  const family = tier === undefined ? [] : listed.filter((id) => id === tier.id || id.startsWith(`${tier.id}-`)).slice(0, 16);
  const names = family.length === 0 ? "agy listed no model of this family" : `Models of this family that agy lists: ${family.join(", ")}`;
  return `agy did not accept the model ${model} for this account. ${names}. Run \`agy models\` for the full list.`;
};

export type AgyErrorCode = keyof typeof AGY_ERRORS;
export type AgyReply = (typeof AGY_ERRORS)[AgyErrorCode];
