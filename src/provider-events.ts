import type { ProviderId } from "./models.js";

type EventScope = ProviderId | "claude" | "anthropic" | "ollama" | "devin" | "grok";

/**
 * Log event names for one provider leg, derived from that provider's id.
 *
 * SECURITY — why the input type is `P extends ProviderId` and not `string`:
 *
 * `Logger.log(level, event, fields)` renders the event token into the same line as
 * everything else. `logger.ts` strips and quotes it (see `renderToken`), but that is
 * defence in depth, not the control. The control is here: the only value that can
 * reach the derivation is a member of the closed `ProviderId` union — a union of
 * compile-time string literals — so a config-supplied `string` is a COMPILE error at
 * the call site, not a runtime check that could be bypassed. A provider id read from
 * a config file and containing `\n` cannot become an event name, because it cannot
 * become a `ProviderId`.
 *
 * This also makes each name falsifiable. Every field's type is a template literal over
 * the type parameter, so inside this generic function a hardcoded `"codex_upstream_error"`
 * is not assignable to `` `${P}_upstream_error` `` — re-hardcoding any single name fails
 * `tsc`, and the runtime `providerId`-threading tests cover the rest.
 *
 * `FIELD_KEYS` in `logger.ts` is a different axis and is deliberately untouched: it
 * bounds which *fields* may be logged. Nothing here adds or widens a field.
 */
export interface ProviderEvents<P extends EventScope> {
  /** A request the translator could only partially represent. */
  readonly translateWarning: `${P}_translate_warning`;
  /** Reasoning effort was forwarded to the upstream. */
  readonly effortApplied: `${P}_effort_applied`;
  /** Upstream returned 401; a credential refresh is being attempted. */
  readonly upstream401Refreshing: `${P}_upstream_401_refreshing`;
  /**
   * The bounded auth retry ended without a response — the retry bound and the refresh
   * guard disagree. A programming error, never an upstream or credential condition.
   */
  readonly retryBoundViolated: `${P}_retry_bound_violated`;
  /** Upstream returned a non-2xx status. */
  readonly upstreamError: `${P}_upstream_error`;
  /** The response stream failed after the first frame reached the client. */
  readonly streamInterrupted: `${P}_stream_interrupted`;
  /** The credential source threw before the first request; the client gets a 500. */
  readonly credentialLoadFailed: `${P}_credential_load_failed`;
  /** The provider run reports an absent or expired sign-in. */
  readonly signInFailed: `${P}_sign_in_failed`;
  /** The provider did not finish setup before its deadline. */
  readonly startupTimeout: `${P}_startup_timeout`;
  /** An SSE event whose `data:` payload is not JSON. */
  readonly sseUnparseableData: `${P}_sse_unparseable_data`;
  /** An SSE event of a type this translator does not handle. */
  readonly sseEventIgnored: `${P}_sse_event_ignored`;
  /** Cached input-token count from the upstream's terminal usage report. */
  readonly cacheTokens: `${P}_cache_tokens`;
  readonly usageRecordingDropped: `${P}_usage_recording_dropped`;
  readonly usageRecordingUnavailable: `${P}_usage_recording_unavailable`;
  /** Truncated conversation-key prefix, for verifying session stability. */
  readonly sessionKey: `${P}_session_key`;
  /** The configured base URL points at a host other than this provider's default. */
  readonly baseUrlOverrideDetected: `${P}_base_url_override_detected`;
  /**
   * A URL (baseUrl or oauthTokenUrl) uses http to a non-loopback host, sending
   * credentials over cleartext. Emitted at startup by `buildDeps` for each affected
   * provider. Loopback addresses (127.0.0.0/8, localhost, ::1) are exempt — the e2e dev
   * workflow intentionally points baseUrl at http://127.0.0.1:4142.
   *
   * COMPILE-TIME SAFETY: this field is a template literal over `P extends ProviderId`
   * for the same reason every other field here is — a config-supplied string cannot
   * reach the derivation, so it cannot inject a newline or `=` into the log line.
   */
  readonly insecureBaseUrlScheme: `${P}_insecure_base_url_scheme`;
  /**
   * A URL (baseUrl or oauthTokenUrl) points at a non-default host and
   * `allowInsecureBaseUrl` is false. Emitted at error level; `buildDeps` returns an
   * error Result so `serve` can exit non-zero. Loopback hosts are always exempt.
   *
   * COMPILE-TIME SAFETY: template literal over `P extends ProviderId` — same guarantee
   * as every other field in this interface.
   */
  readonly baseUrlHostRejected: `${P}_base_url_host_rejected`;

  // -------------------------------------------------------------------------
  // Auth manager events (formerly hardcoded in codex-auth.ts).
  //
  // Moving them into this table gives a second provider's auth manager the same
  // table-derived naming guarantee and removes the one place where a hardcoded
  // `codex_*` literal lived outside the derivation.  The compile-time guarantee
  // is identical to the fields above: every name is a template literal over
  // `P extends ProviderId`, so a config-supplied string cannot reach it.
  // -------------------------------------------------------------------------

  /** OAuth access token was successfully refreshed via the token endpoint. */
  readonly tokenRefreshed: `${P}_token_refreshed`;
  /**
   * A concurrent process (e.g. the Codex CLI) rotated the refresh token under
   * us while our invalid_grant was in flight; we re-read the file and retry.
   */
  readonly refreshTokenRotatedExternally: `${P}_refresh_token_rotated_externally`;
  /** Token refresh failed at the token endpoint (invalid_grant or network error). */
  readonly tokenRefreshFailed: `${P}_token_refresh_failed`;
  /**
   * The auth refresh retry bound was violated — the loop exited without a return,
   * meaning the loop bound and the continue guard have drifted apart.  This is a
   * programming error, never a credential or upstream condition.
   */
  readonly refreshRetryBoundViolated: `${P}_refresh_retry_bound_violated`;
  /**
   * The on-disk auth file was written more recently than our own refresh result,
   * meaning a concurrent process (e.g. the Codex CLI) won the race; the newer
   * file's token is used instead of persisting ours.
   */
  readonly authFileNewerThanRefresh: `${P}_auth_file_newer_than_refresh`;
  /**
   * Writing the refreshed auth file failed.  Emitted at warn unless the response
   * carried a new refresh_token (in which case the on-disk copy is now stale and
   * the next OAuth call will fail with invalid_grant — emitted at error).
   */
  readonly authFileWriteFailed: `${P}_auth_file_write_failed`;
  /**
   * The auth file could not be read immediately after a successful token refresh
   * (vanished or corrupted mid-refresh).  The fresh in-memory token is served
   * for this request; the next cycle re-reads from disk.
   */
  readonly authFileUnreadableAfterRefresh: `${P}_auth_file_unreadable_after_refresh`;
}

/**
 * Resolve a provider's event names once, at construction time.
 *
 * Callers hold the returned record for the life of the handler or translator rather
 * than re-deriving per chunk, so the hot streaming path does no string work.
 */
const scopedEvents = <P extends EventScope>(providerId: P): ProviderEvents<P> => ({
  translateWarning: `${providerId}_translate_warning`,
  effortApplied: `${providerId}_effort_applied`,
  upstream401Refreshing: `${providerId}_upstream_401_refreshing`,
  retryBoundViolated: `${providerId}_retry_bound_violated`,
  upstreamError: `${providerId}_upstream_error`,
  streamInterrupted: `${providerId}_stream_interrupted`,
  credentialLoadFailed: `${providerId}_credential_load_failed`,
  signInFailed: `${providerId}_sign_in_failed`,
  startupTimeout: `${providerId}_startup_timeout`,
  sseUnparseableData: `${providerId}_sse_unparseable_data`,
  sseEventIgnored: `${providerId}_sse_event_ignored`,
  cacheTokens: `${providerId}_cache_tokens`,
  usageRecordingDropped: `${providerId}_usage_recording_dropped`,
  usageRecordingUnavailable: `${providerId}_usage_recording_unavailable`,
  sessionKey: `${providerId}_session_key`,
  baseUrlOverrideDetected: `${providerId}_base_url_override_detected`,
  insecureBaseUrlScheme: `${providerId}_insecure_base_url_scheme`,
  baseUrlHostRejected: `${providerId}_base_url_host_rejected`,
  tokenRefreshed: `${providerId}_token_refreshed`,
  refreshTokenRotatedExternally: `${providerId}_refresh_token_rotated_externally`,
  tokenRefreshFailed: `${providerId}_token_refresh_failed`,
  refreshRetryBoundViolated: `${providerId}_refresh_retry_bound_violated`,
  authFileNewerThanRefresh: `${providerId}_auth_file_newer_than_refresh`,
  authFileWriteFailed: `${providerId}_auth_file_write_failed`,
  authFileUnreadableAfterRefresh: `${providerId}_auth_file_unreadable_after_refresh`,
});

export const providerEvents = <P extends ProviderId>(providerId: P): ProviderEvents<P> => scopedEvents(providerId);
export const CLAUDE_EVENTS = scopedEvents("claude");
export const ANTHROPIC_EVENTS = scopedEvents("anthropic");
export const ZAI_EVENTS = providerEvents("zai");
export const AGY_EVENTS = {
  ...providerEvents("agy"),
  acpProtocol: "agy_acp_protocol",
  badModelId: "agy_bad_model_id",
  binaryMissing: "agy_binary_missing",
  builtinToolBlocked: "agy_builtin_tool_blocked",
  busy: "agy_busy",
  controlsUnavailable: "agy_controls_unavailable",
  conversationBusy: "agy_conversation_busy",
  conversationCap: "agy_conversation_cap",
  evictionPending: "agy_eviction_pending",
  lateToolCall: "agy_late_tool_call",
  launcherUnverified: "agy_launcher_unverified",
  modelUnavailable: "agy_model_unavailable",
  permissionUnanswerable: "agy_permission_unanswerable",
  processCap: "agy_process_cap",
  processCheckTimeout: "agy_process_check_timeout",
  processExited: "agy_process_exited",
  promptTooLarge: "agy_prompt_too_large",
  relayShuttingDown: "agy_relay_shutting_down",
  resultNotUsed: "agy_result_not_used",
  startFailed: "agy_start_failed",
  streamIdle: "agy_stream_idle",
  toolIdCollision: "agy_tool_id_collision",
  toolResultTooLarge: "agy_tool_result_too_large",
  toolResultsMismatch: "agy_tool_results_mismatch",
  tooManyToolCalls: "agy_too_many_tool_calls",
  turnTimeout: "agy_turn_timeout",
  versionUnsupported: "agy_version_unsupported",
  documentUnsupported: "agy_document_unsupported",
  forcedToolChoice: "agy_forced_tool_choice",
  imageUnsupported: "agy_image_unsupported",
  invalidRequest: "agy_invalid_request",
  stopSequencesUnsupported: "agy_stop_sequences_unsupported",
  systemTextChanged: "agy_system_text_changed",
  toolListChanged: "agy_tool_list_changed",
  refusedByAgy: "agy_refused_by_agy",
  preventionUnknown: "agy_prevention_unknown",
  usageRecordingDropped: "agy_usage_recording_dropped",
  usageRecordingUnavailable: "agy_usage_recording_unavailable",
} as const satisfies Readonly<Record<string, `agy_${string}`>>;

export const DEVIN_EVENTS = {
  ...scopedEvents("devin"),
  acpProtocol: "devin_acp_protocol",
  badModelId: "devin_bad_model_id",
  binaryMissing: "devin_binary_missing",
  builtinToolBlocked: "devin_builtin_tool_blocked",
  busy: "devin_busy",
  controlsUnavailable: "devin_controls_unavailable",
  conversationBusy: "devin_conversation_busy",
  conversationCap: "devin_conversation_cap",
  deadlineExceeded: "devin_deadline_exceeded",
  documentUnsupported: "devin_document_unsupported",
  evictionPending: "devin_eviction_pending",
  forcedToolChoice: "devin_forced_tool_choice",
  hooksUnconfirmed: "devin_hooks_unconfirmed",
  imageUnsupported: "devin_image_unsupported",
  invalidRequest: "devin_invalid_request",
  lateToolCall: "devin_late_tool_call",
  launcherUnverified: "devin_launcher_unverified",
  modelUnavailable: "devin_model_unavailable",
  permissionDenied: "devin_permission_denied",
  permissionUnanswerable: "devin_permission_unanswerable",
  processCap: "devin_process_cap",
  processCheckTimeout: "devin_process_check_timeout",
  processExited: "devin_process_exited",
  promptTooLarge: "devin_prompt_too_large",
  quota: "devin_quota",
  refusal: "devin_refusal",
  relayShuttingDown: "devin_relay_shutting_down",
  reportSkipped: "devin_report_skipped",
  requestAlreadyFailed: "devin_request_already_failed",
  resultNotUsed: "devin_result_not_used",
  holdTimeout: "devin_hold_timeout",
  serverStopping: "devin_server_stopping",
  sessionNotFound: "devin_session_not_found",
  startFailed: "devin_start_failed",
  stateInRepository: "devin_state_in_repository",
  stopSequencesUnsupported: "devin_stop_sequences_unsupported",
  streamIdle: "devin_stream_idle",
  systemTextChanged: "devin_system_text_changed",
  toolIdCollision: "devin_tool_id_collision",
  toolListChanged: "devin_tool_list_changed",
  toolResultTooLarge: "devin_tool_result_too_large",
  toolResultsMismatch: "devin_tool_results_mismatch",
  tooManyToolCalls: "devin_too_many_tool_calls",
  turnTimeout: "devin_turn_timeout",
  unavailable: "devin_unavailable",
  versionUnsupported: "devin_version_unsupported",
} as const satisfies Readonly<Record<string, `devin_${string}`>>;

/**
 * Kimi leg events: the provider table, plus local request and sign-in events.
 * The type pins each added name to the `kimi_` prefix.
 */
export const KIMI_EVENTS = {
  ...providerEvents("kimi"),
  requestRejected: "kimi_request_rejected",
  /** Another process held the Kimi CLI lock for the whole lock wait. */
  lockBusy: "kimi_lock_busy",
  /** Subswitch lost its Kimi CLI lock before the renewal was saved. */
  lockLost: "kimi_lock_lost",
  /** A renewal that may have reached Kimi has no known result, so it is not sent again. */
  refreshRecoveryRequired: "kimi_refresh_recovery_required",
  /** The credential wait ended before a credential was ready: the request ended, or the wait timed out. */
  credentialWaitEnded: "kimi_credential_wait_ended",
} as const satisfies Readonly<Record<string, `kimi_${string}`>>;

/** Cursor leg events: shared leg names and one fixed name per local failure. */
export const CURSOR_EVENTS = {
  ...providerEvents("cursor"),
  modelNotInPool: "cursor_model_not_in_pool",
  badModelId: "cursor_bad_model_id",
  binaryMissing: "cursor_binary_missing",
  historyMismatch: "cursor_history_mismatch",
  historyUnusable: "cursor_history_unusable",
  toolResultsMismatch: "cursor_tool_results_mismatch",
  systemTextChanged: "cursor_system_text_changed",
  toolListChanged: "cursor_tool_list_changed",
  busyChat: "cursor_busy_chat",
  concurrentRunsExceeded: "cursor_concurrent_runs_exceeded",
  conversationTokensExceeded: "cursor_conversation_tokens_exceeded",
  unknownModel: "cursor_unknown_model",
  runFailed: "cursor_run_failed",
  timeout: "cursor_timeout",
  signedOut: "cursor_signed_out",
  signInUnknown: "cursor_sign_in_unknown",
  signInSource: "cursor_sign_in_source",
  toolNotAllowed: "cursor_tool_not_allowed",
  builtinResultNotDenied: "cursor_builtin_result_not_denied",
  deniedBuiltinLimit: "cursor_denied_builtin_limit",
  preflightFailed: "cursor_preflight_failed",
  stateFolder: "cursor_state_folder",
  mcpEntryMissing: "cursor_mcp_entry_missing",
  inputOverCap: "cursor_input_over_cap",
  invalidRequest: "cursor_invalid_request",
  forcedToolChoice: "cursor_forced_tool_choice",
  stopSequencesUnsupported: "cursor_stop_sequences_unsupported",
  imageUnsupported: "cursor_image_unsupported",
  documentUnsupported: "cursor_document_unsupported",
  relayShuttingDown: "cursor_relay_shutting_down",
} as const satisfies Readonly<Record<string, `cursor_${string}`>>;

export const OLLAMA_EVENTS = {
  ...scopedEvents("ollama"),
  unreadModel: "ollama_unread_model",
  requestRejected: "ollama_request_rejected",
  notInstalled: "ollama_not_installed",
  versionUnsupported: "ollama_version_unsupported",
  serverUnrecognized: "ollama_server_unrecognized",
  ownerRefused: "ollama_owner_refused",
  listenerExposed: "ollama_listener_exposed",
  ownerUnverified: "ollama_owner_unverified",
  startFailed: "ollama_start_failed",
  startTimeout: "ollama_start_timeout",
  unreachable: "ollama_unreachable",
  modelNotFound: "ollama_model_not_found",
  modelPending: "ollama_model_pending",
  modelChanged: "ollama_model_changed",
  modelUnsupported: "ollama_model_unsupported",
  modelUnverified: "ollama_model_unverified",
  cloudRefused: "ollama_cloud_refused",
  promptTooLong: "ollama_prompt_too_long",
  modelTooLarge: "ollama_model_too_large",
  requestRefused: "ollama_request_refused",
  busy: "ollama_busy",
  replyInvalid: "ollama_reply_invalid",
  timeout: "ollama_timeout",
  fieldDropped: "ollama_field_dropped",
} as const satisfies Readonly<Record<string, `ollama_${string}`>>;

export const OLLAMA_FIELD_DROP_CODES = ["tool_choice_none", "budget_tokens", "context_management"] as const;
export type OllamaFieldDropCode = (typeof OLLAMA_FIELD_DROP_CODES)[number];

export const GROK_EVENTS = {
  ...scopedEvents("grok"),
  acpProtocol: "grok_acp_protocol",
  badModelId: "grok_bad_model_id",
  binaryMissing: "grok_binary_missing",
  builtinToolBlocked: "grok_builtin_tool_blocked",
  busy: "grok_busy",
  controlsUnavailable: "grok_controls_unavailable",
  conversationBusy: "grok_conversation_busy",
  conversationCap: "grok_conversation_cap",
  deadlineExceeded: "grok_deadline_exceeded",
  documentUnsupported: "grok_document_unsupported",
  evictionPending: "grok_eviction_pending",
  forcedToolChoice: "grok_forced_tool_choice",
  guardAllowed: "grok_guard_allowed",
  guardFailed: "grok_guard_failed",
  guardRefused: "grok_guard_refused",
  holdTimeout: "grok_hold_timeout",
  hooksUnconfirmed: "grok_hooks_unconfirmed",
  imageUnsupported: "grok_image_unsupported",
  invalidRequest: "grok_invalid_request",
  lateToolCall: "grok_late_tool_call",
  launcherUnverified: "grok_launcher_unverified",
  modelConfirmed: "grok_model_confirmed",
  modelDiffers: "grok_model_differs",
  modelUnavailable: "grok_model_unavailable",
  permissionDenied: "grok_permission_denied",
  permissionUnanswerable: "grok_permission_unanswerable",
  processCap: "grok_process_cap",
  processCheckTimeout: "grok_process_check_timeout",
  processExited: "grok_process_exited",
  programChanged: "grok_program_changed",
  promptBlocked: "grok_prompt_blocked",
  promptTooLarge: "grok_prompt_too_large",
  quota: "grok_quota",
  refusal: "grok_refusal",
  relayShuttingDown: "grok_relay_shutting_down",
  reportSkipped: "grok_report_skipped",
  requestAlreadyFailed: "grok_request_already_failed",
  resultNotUsed: "grok_result_not_used",
  routeOff: "grok_route_off",
  serverStopping: "grok_server_stopping",
  sessionNotFound: "grok_session_not_found",
  startFailed: "grok_start_failed",
  stateInRepository: "grok_state_in_repository",
  stopSequencesUnsupported: "grok_stop_sequences_unsupported",
  streamIdle: "grok_stream_idle",
  systemTextChanged: "grok_system_text_changed",
  toolIdCollision: "grok_tool_id_collision",
  toolListChanged: "grok_tool_list_changed",
  toolListUnknown: "grok_tool_list_unknown",
  toolResultTooLarge: "grok_tool_result_too_large",
  toolResultsMismatch: "grok_tool_results_mismatch",
  tooManyToolCalls: "grok_too_many_tool_calls",
  turnTimeout: "grok_turn_timeout",
  unavailable: "grok_unavailable",
  versionUnsupported: "grok_version_unsupported",
  versionUntested: "grok_version_untested",
} as const satisfies Readonly<Record<string, `grok_${string}`>>;
