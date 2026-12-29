import type { AcpConversationError } from "./acp-conversation.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { upstreamStatusToAnthropicError, type AnthropicError } from "./errors.js";
import { GROK_DEFAULT_HOLD_MS, GROK_MIN_VERSION } from "./grok-contract.js";
import { GROK_MODEL_QUALIFIER, isGrokModelId } from "./grok-models.js";
import { GROK_EVENTS as event } from "./provider-events.js";

const NO_RETRY = { "x-should-retry": "false" } as const;
/** Claude Code sends the request again after this time. Its tries continue past the 2 minutes after which a chat can give its place. */
const TRY_AGAIN = { "retry-after": "15" } as const;
const WAIT_SECONDS = ACP_FIXED_LIMITS.startRetryDelayMs / 1_000;
// `subswitch restart` keeps a relay of the same version, so it does not apply a changed setting.
const RESTART = "Then run `subswitch stop` and `subswitch serve --detach`. "
  + "With Devflow, run `devflow proxy --disable` and `devflow proxy --enable`.";
const TOO_MANY_CHATS = "All places for Grok chats are in use. Send your message again later. "
  + "A chat that waits for a tool result can give its place after 2 minutes. "
  + `For more places, raise \`providers.grok.maxActivePrompts\` and \`providers.grok.maxLiveProcesses\`. ${RESTART}`;
const NO_REPLY = "Grok did not return a reply. Check your Grok usage limit.";

type GrokErrorEntry = AnthropicError & {
  readonly event: (typeof event)[keyof typeof event];
  readonly headers: typeof NO_RETRY | typeof TRY_AGAIN;
  readonly text: string;
};

const row = <S extends number>(status: S, name: GrokErrorEntry["event"], text: string,
  headers: GrokErrorEntry["headers"] = NO_RETRY): GrokErrorEntry & { readonly status: S } =>
  ({ status, type: upstreamStatusToAnthropicError(status).type, event: name, headers, text });

/** Fixed texts for HTTP and SSE. No text of the program is in a reply. Only a refusal before a start or a prompt permits an automatic retry. */
export const GROK_ERRORS = {
  bad_id: row(400, event.badModelId, "This route has only Grok models."),
  route_off: row(400, event.routeOff, "Grok is not turned on. Set `providers.grok.enabled` to `true`."),
  invalid_request: row(400, event.invalidRequest, "The request has an invalid format for Grok."),
  stop_sequences_unsupported: row(400, event.stopSequencesUnsupported, "The Grok route does not support stop sequences."),
  forced_tool_choice: row(400, event.forcedToolChoice, "The Grok route does not support forced tool choice."),
  image_unsupported: row(400, event.imageUnsupported,
    "The Grok route does not support images. Go back with `/rewind`, or start a new chat."),
  document_unsupported: row(400, event.documentUnsupported,
    "The Grok route does not support documents. Go back with `/rewind`, or start a new chat."),
  grok_not_signed_in: row(401, event.signInFailed,
    `Grok is not signed in. Start \`grok\` in your terminal and sign in there. Wait ${WAIT_SECONDS} seconds, then send your message again.`),
  permission_denied: row(403, event.permissionDenied, "Grok did not permit this request."),
  refusal: row(409, event.refusal, "Grok refused this request."),
  prompt_blocked: row(409, event.promptBlocked,
    "Grok did not accept this message. One of your own Grok hooks, or a rule of your organization, can block messages. Check your Grok hooks, then send your message again."),
  tool_list_changed: row(409, event.toolListChanged, "The tool list changed during the Grok conversation. Send a new message."),
  system_text_changed: row(409, event.systemTextChanged, "The system text changed during the Grok conversation. Send a new message."),
  tool_results_mismatch: row(409, event.toolResultsMismatch, "The tool results do not match the held Grok tool calls."),
  result_not_used: row(409, event.resultNotUsed, "The Grok conversation can not use this tool result. Send a new message."),
  hold_timeout: row(409, event.holdTimeout,
    `This tool call took longer than the time limit (${GROK_DEFAULT_HOLD_MS / 1_000} s by default), with its permission prompt. Send your message again. Start long work in the background.`),
  builtin_tool_blocked: row(409, event.builtinToolBlocked,
    "Grok used one of its own tools, outside the permissions of Claude Code. Subswitch stopped the chat. Send a new message to continue."),
  model_unavailable: row(409, event.modelUnavailable, "Grok did not confirm the model for this chat."),
  request_already_failed: row(409, event.requestAlreadyFailed, "This request failed in an earlier reply."),
  no_valid_call: row(409, event.acpProtocol, "Grok ended the turn with no text and no valid tool call. Send a new message."),
  prompt_too_large: row(413, event.promptTooLarge, "The prompt exceeds the Grok prompt size limit."),
  tool_result_too_large: row(413, event.toolResultTooLarge,
    "A tool result is larger than 1 MiB. Go back with `/rewind` and ask for a smaller part."),
  quota: row(429, event.quota, NO_REPLY),
  empty_reply: row(429, event.quota, NO_REPLY),
  busy: row(503, event.busy, TOO_MANY_CHATS, TRY_AGAIN),
  process_cap: row(503, event.processCap, TOO_MANY_CHATS, TRY_AGAIN),
  conversation_cap: row(429, event.conversationCap, "Subswitch has reached the limit for Grok conversations."),
  conversation_busy: row(429, event.conversationBusy, "This Grok conversation already has a request in progress."),
  eviction_pending: row(429, event.evictionPending, "Subswitch did not start Grok because cleanup did not finish."),
  acp_protocol: row(502, event.acpProtocol, "Grok did not send a valid ACP reply within the limits."),
  grok_error: row(502, event.upstreamError, "Grok ended the turn with an error. Update Grok."),
  session_not_found: row(502, event.sessionNotFound, "Grok could not find the session. Send a new message."),
  late_tool_call: row(502, event.lateToolCall, "Grok made a tool call after the tool call window closed."),
  too_many_tool_calls: row(502, event.tooManyToolCalls,
    "This message reached the limit of 256 tool calls, or of tool calls at the same time. The Grok conversation ended. Send a new message."),
  tool_id_collision: row(502, event.toolIdCollision, "Subswitch could not assign a unique ID to a Grok tool call."),
  process_exited: row(502, event.processExited, "The Grok process stopped before the turn ended."),
  permission_unanswerable: row(502, event.permissionUnanswerable, "Subswitch could not answer the Grok permission request."),
  process_check_timeout: row(503, event.processCheckTimeout, "The check of the new Grok process did not finish in time."),
  unavailable: row(503, event.unavailable, "The Grok service is not available."),
  server_stopping: row(503, event.serverStopping, "The Grok service will stop."),
  relay_shutting_down: row(503, event.relayShuttingDown, "The relay will stop."),
  start_failed: row(503, event.startFailed,
    `Subswitch could not start Grok. Subswitch can try again after ${WAIT_SECONDS} seconds.`),
  controls_unavailable: row(503, event.controlsUnavailable, "Subswitch could not set up the required Grok tool controls."),
  guard_failed: row(503, event.guardFailed,
    "The tool guard did not pass its test. Grok did not start. Run `subswitch doctor` to check that the required programs are present."),
  guard_timeout: row(503, event.guardTimeout,
    "The test of the Grok tool guard took too long. Grok did not start. Send your message again."),
  hooks_unconfirmed: row(503, event.hooksUnconfirmed,
    "Grok did not load the tool guard of Subswitch. Your message was not sent. Your organization can turn off Grok hooks."),
  tool_list_unknown: row(503, event.toolListUnknown,
    "Grok did not show a tool list that Subswitch knows. Your message was not sent. Update Subswitch."),
  state_in_repository: row(503, event.stateInRepository,
    "The Subswitch state folder is in a git repository. Set XDG_CACHE_HOME to a folder outside it."),
  binary_missing: row(503, event.binaryMissing,
    "Subswitch could not find the `grok` program. It looks in the relay's PATH, `~/.local/bin`, `~/.grok/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. "
    + `Install Grok Build. If it is installed, set \`providers.grok.binaryPath\` to its absolute path. ${RESTART}`),
  launcher_unverified: row(503, event.launcherUnverified,
    "Subswitch found Grok but did not accept the installation. You or root must own the program and each folder above it, and other users must not have write access. "
    + "Subswitch can refuse a `grok` on `PATH` in a git repository. "
    + `If you trust the program, set \`providers.grok.binaryPath\` to its absolute path. ${RESTART}`),
  version_unsupported: row(503, event.versionUnsupported,
    `This route needs Grok ${GROK_MIN_VERSION.join(".")} or later. Update Grok, wait ${WAIT_SECONDS} seconds, then send your message again.`),
  version_untested: row(503, event.versionUntested, "This route has no test for this Grok version. Update Subswitch."),
  program_changed: row(503, event.programChanged, "The Grok program changed during the start. Send your message again."),
  start_timeout: row(504, event.startupTimeout, "Subswitch timed out before Grok was ready."),
  turn_timeout: row(504, event.turnTimeout,
    "This message reached the time limit for one message. The Grok conversation ended. Send a new message."),
  stream_idle: row(504, event.streamIdle, "Grok did not send an update before the stream idle limit."),
  deadline_exceeded: row(504, event.deadlineExceeded, "The Grok service reached its time limit."),
} as const satisfies Readonly<Record<AcpConversationError, GrokErrorEntry> & Record<string, GrokErrorEntry>>;

export type GrokErrorCode = keyof typeof GROK_ERRORS;
export type GrokReplyFailure =
  | { readonly code: "model_unavailable"; readonly model?: string; readonly listed?: readonly unknown[];
      readonly listedId?: (row: unknown) => unknown }
  | { readonly code: Exclude<GrokErrorCode, "model_unavailable" | "request_already_failed"> };

/** Only the ACP code of the sign-in has a known meaning. The message and the data of the program are not read. */
export const grokPeerError = (error: { readonly code: number }): { readonly code: "grok_not_signed_in" | "grok_error" } =>
  ({ code: error.code === -32_000 ? "grok_not_signed_in" : "grok_error" });

const listedModels = (listed: readonly unknown[], listedId?: (row: unknown) => unknown): readonly string[] => {
  const names = new Set<string>();
  const limit = Math.min(listed.length, ACP_FIXED_LIMITS.maxAcpLineBytes);
  for (let index = 0; index < limit && names.size < 20; index++) {
    const id = listedId === undefined ? listed[index] : listedId(listed[index]);
    if (isGrokModelId(id)) names.add(id);
  }
  return [...names];
};

export const grokErrorReply = (failure: GrokReplyFailure): GrokErrorEntry => {
  const entry = GROK_ERRORS[failure.code];
  if (failure.code !== "model_unavailable" || !isGrokModelId(failure.model)) return entry;
  const names = listedModels(failure.listed ?? [], failure.listedId);
  const offered = names.length === 0 ? "" : ` Listed models: ${names.map(id => `${GROK_MODEL_QUALIFIER}${id}`).join(", ")}.`;
  return { ...entry, text: `Grok did not confirm the model ${failure.model} for this chat.${offered}` };
};
