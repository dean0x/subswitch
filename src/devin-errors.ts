import type { AcpConversationError } from "./acp-conversation.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { DEVIN_DEFAULT_HOLD_MS, DEVIN_MIN_VERSION } from "./devin-contract.js";
import { isDevinModelId } from "./devin-models.js";
import { RESTART_TO_APPLY, upstreamStatusToAnthropicError, type AnthropicError } from "./errors.js";
import { object, ownValue } from "./plain-object.js";
import { DEVIN_EVENTS as event } from "./provider-events.js";

const NO_RETRY = { "x-should-retry": "false" } as const;
const WAIT = { "retry-after": String(ACP_FIXED_LIMITS.startRetryDelayMs / 1000) } as const;

type DevinErrorEntry = AnthropicError & {
  readonly event: (typeof event)[keyof typeof event];
  readonly headers: typeof NO_RETRY | typeof WAIT;
  readonly text: string;
};

const row = <S extends number>(status: S, name: DevinErrorEntry["event"], text: string,
  headers: DevinErrorEntry["headers"] = NO_RETRY): DevinErrorEntry & { readonly status: S } =>
  ({ status, type: upstreamStatusToAnthropicError(status).type, event: name, headers, text });

const versionText = (layout: "curl" | "homebrew"): string => {
  const command = layout === "homebrew" ? "brew upgrade devin-cli" : "devin update";
  return `Subswitch needs Devin ${DEVIN_MIN_VERSION.join(".")} or later. Run \`${command}\`.`;
};

/** Fixed texts for HTTP and SSE. After start, avoid statuses that cause a second run. */
export const DEVIN_ERRORS = {
  bad_id: row(400, event.badModelId, "The devin: qualifier must name a valid Devin model ID."),
  invalid_request: row(400, event.invalidRequest, "The request has an invalid format for Devin."),
  stop_sequences_unsupported: row(400, event.stopSequencesUnsupported, "The Devin route does not support stop sequences."),
  forced_tool_choice: row(400, event.forcedToolChoice, "The Devin route does not support forced tool choice."),
  image_unsupported: row(400, event.imageUnsupported, "The Devin route does not support images."),
  document_unsupported: row(400, event.documentUnsupported, "The Devin route does not support documents."),
  devin_not_signed_in: row(401, event.signInFailed, "Devin is not signed in. Run `devin auth login`."),
  permission_denied: row(403, event.permissionDenied, "Devin did not permit this request."),
  refusal: row(409, event.refusal, "Devin refused this request."),
  tool_list_changed: row(409, event.toolListChanged, "The tool list changed during the Devin conversation. Send a new message."),
  system_text_changed: row(409, event.systemTextChanged, "The system text changed during the Devin conversation. Send a new message."),
  tool_results_mismatch: row(409, event.toolResultsMismatch, "The tool results do not match the held Devin tool calls."),
  result_not_used: row(409, event.resultNotUsed, "The Devin conversation can not use this tool result. Send a new message."),
  hold_timeout: row(409, event.holdTimeout,
    `This tool call took longer than the time limit (${DEVIN_DEFAULT_HOLD_MS / 1_000} s by default), with its permission prompt. Devin does not wait longer for a result. Send your message again. Start long work in the background.`),
  builtin_tool_blocked: row(409, event.builtinToolBlocked,
    "Devin reported a tool call that Subswitch could not match to a tool of Claude Code. Such a call can run outside the permissions of Claude Code, so Subswitch stopped the turn. Send a new message to continue."),
  model_unavailable: row(409, event.modelUnavailable, "Devin did not list this model."),
  request_already_failed: row(409, event.requestAlreadyFailed, "This request failed in an earlier reply."),
  prompt_too_large: row(413, event.promptTooLarge, "The prompt exceeds the Devin prompt size limit."),
  tool_result_too_large: row(413, event.toolResultTooLarge, "A tool result exceeds the Devin tool result size limit."),
  quota: row(429, event.quota, "Devin did not return a reply. Check your Devin usage limit."),
  empty_reply: row(429, event.quota, "Devin did not return a reply. Check your Devin usage limit."),
  busy: row(429, event.busy, "Subswitch has reached the limit for active Devin prompts."),
  process_cap: row(429, event.processCap, "Subswitch has reached the limit for live Devin processes."),
  conversation_cap: row(429, event.conversationCap, "Subswitch has reached the limit for Devin conversations."),
  conversation_busy: row(429, event.conversationBusy, "This Devin conversation already has a request in progress."),
  eviction_pending: row(429, event.evictionPending, "Subswitch did not start Devin because cleanup did not finish.", WAIT),
  no_valid_call: row(409, event.acpProtocol, "Devin ended the turn with no text and no valid tool call. Send a new message."),
  acp_protocol: row(502, event.acpProtocol, "Devin did not send a valid ACP reply within the limits."),
  devin_error: row(502, event.upstreamError, "Devin ended the turn with an error. Run `devin update` or `brew upgrade devin-cli`."),
  session_not_found: row(502, event.sessionNotFound, "Devin could not find the session. Send a new message."),
  late_tool_call: row(502, event.lateToolCall, "Devin made a tool call after the tool call window closed."),
  too_many_tool_calls: row(502, event.tooManyToolCalls,
    "This message reached the limit of 256 tool calls, or of tool calls at the same time. The Devin conversation ended. Send a new message."),
  tool_id_collision: row(502, event.toolIdCollision, "Subswitch could not assign a unique ID to a Devin tool call."),
  process_exited: row(502, event.processExited, "The Devin process stopped before the turn ended."),
  permission_unanswerable: row(502, event.permissionUnanswerable, "Subswitch could not answer the Devin permission request."),
  process_check_timeout: row(503, event.processCheckTimeout, "The check of the new Devin process did not finish in time.", WAIT),
  unavailable: row(503, event.unavailable, "The Devin service is not available."),
  server_stopping: row(503, event.serverStopping, "The Devin service will stop."),
  relay_shutting_down: row(503, event.relayShuttingDown, "The relay will stop."),
  start_failed: row(503, event.startFailed,
    `Subswitch could not start Devin. Subswitch can try again after ${WAIT["retry-after"]} seconds.`),
  controls_unavailable: row(503, event.controlsUnavailable, "Subswitch could not set up the required Devin tool controls."),
  hooks_unconfirmed: row(503, event.hooksUnconfirmed,
    "Devin did not confirm the tool controls of Subswitch in time. Subswitch did not send your message to Devin."),
  state_in_repository: row(503, event.stateInRepository,
    "The Subswitch state folder is in a git repository. Set XDG_CACHE_HOME to a folder outside it."),
  binary_missing: row(503, event.binaryMissing,
    "Subswitch could not find the Devin CLI. Install it with curl or Homebrew. If it is installed, set `providers.devin.binaryPath` to its absolute path. "
    + RESTART_TO_APPLY),
  launcher_unverified: row(503, event.launcherUnverified,
    "Subswitch found Devin but did not accept the installation. Use the native CLI from curl or Homebrew. You or root must own the program and each folder above it, and other users must not have write access."),
  version_unsupported: row(503, event.versionUnsupported, versionText("curl")),
  start_timeout: row(504, event.startupTimeout, "Subswitch timed out before Devin was ready."),
  turn_timeout: row(504, event.turnTimeout,
    "This message reached the time limit for one message. The Devin conversation ended. Send a new message."),
  stream_idle: row(504, event.streamIdle, "Devin did not send an update before the stream idle limit."),
  deadline_exceeded: row(504, event.deadlineExceeded, "The Devin service reached its time limit."),
} as const satisfies Readonly<Record<AcpConversationError, DevinErrorEntry> & Record<string, DevinErrorEntry>>;

type ErrorCode = keyof typeof DEVIN_ERRORS;
type LimitCode = "quota" | "empty_reply";
type ReplyFailure =
  | { readonly code: LimitCode; readonly retryAfterSeconds?: number }
  | { readonly code: "version_unsupported"; readonly layout?: "curl" | "homebrew" }
  | { readonly code: "model_unavailable"; readonly model?: string; readonly listed?: readonly unknown[];
      readonly listedId?: (row: unknown) => unknown }
  | { readonly code: Exclude<ErrorCode, LimitCode | "version_unsupported" | "model_unavailable" | "request_already_failed"> };

const kindCodes = {
  resource_exhausted: "quota", empty_response: "empty_reply", unavailable: "unavailable", permission_denied: "permission_denied",
  deadline_exceeded: "deadline_exceeded", content_filter: "refusal", server_stopping: "server_stopping",
  session_not_found: "session_not_found",
} as const satisfies Readonly<Record<string, ErrorCode>>;

type PeerCode = (typeof kindCodes)[keyof typeof kindCodes] | "devin_not_signed_in" | "devin_error";
type PeerFailure =
  | { readonly code: LimitCode; readonly retryAfterSeconds?: number }
  | { readonly code: Exclude<PeerCode, LimitCode> };

const boundedSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 86_400;

export const devinPeerError = (error: { readonly code: number; readonly data?: unknown }): PeerFailure => {
  if (error.code === -32_000) return { code: "devin_not_signed_in" };
  const data = object(error.data);
  const kind = ownValue(data, "cognition.ai/errorKind");
  const tagged = typeof kind === "string" ? ownValue(kindCodes, kind) : undefined;
  const code = error.code === -32_011 ? "quota" : tagged ?? "devin_error";
  if (code !== "quota" && code !== "empty_reply") return { code };
  const seconds = ownValue(data, "cognition.ai/retryAfterSeconds");
  return boundedSeconds(seconds) ? { code, retryAfterSeconds: seconds } : { code };
};

const listedModels = (listed: readonly unknown[], listedId?: (row: unknown) => unknown): readonly string[] => {
  const names = new Set<string>();
  const limit = Math.min(listed.length, ACP_FIXED_LIMITS.maxAcpLineBytes);
  for (let i = 0; i < limit && names.size < 20; i++) {
    const id = listedId === undefined ? listed[i] : listedId(listed[i]);
    if (isDevinModelId(id)) names.add(id);
  }
  return [...names];
};

export const devinErrorReply = (failure: ReplyFailure): DevinErrorEntry => {
  const entry = DEVIN_ERRORS[failure.code];
  if ((failure.code === "quota" || failure.code === "empty_reply") && boundedSeconds(failure.retryAfterSeconds)) {
    const seconds = failure.retryAfterSeconds;
    return { ...entry, text: `${entry.text} Devin suggests a wait of ${seconds} ${seconds === 1 ? "second" : "seconds"}.` };
  }
  if (failure.code === "version_unsupported" && failure.layout === "homebrew") {
    return { ...entry, text: versionText(failure.layout) };
  }
  if (failure.code === "model_unavailable" && isDevinModelId(failure.model)) {
    const names = listedModels(failure.listed ?? [], failure.listedId);
    const offered = names.length === 0 ? "" : ` Listed models: ${names.join(", ")}.`;
    return { ...entry, text: `Devin did not list ${failure.model}.${offered} The \`subswitch models\` command does not show account offers.` };
  }
  return entry;
};
