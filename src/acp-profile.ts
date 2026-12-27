import type { McpHttpServer } from "./acp-rpc.js";
import type { ObjectValue } from "./plain-object.js";

export type AcpPermissionDecision = boolean | "late_tool_call";
export interface AcpAgentBudget { agentBytes: number }

export type AcpRequestKind = "initialize" | "authenticate" | "session/new" | "session/set_model" | "session/prompt";
export type AcpClientError = "acp_protocol" | "builtin_tool_blocked" | "controls_unavailable" | "conversation_busy"
  | "model_unavailable" | "permission_unanswerable" | "process_exited" | "relay_shutting_down" | "start_timeout" | "turn_timeout";

/** The place in the relay that stopped a chat. Each value is fixed here. No value comes from the peer. */
export type AcpStopSource =
  | "call_changed" | "call_form" | "call_id" | "call_not_offered" | "call_outside_turn"
  | "client_method" | "client_method_id" | "controls_check" | "error_output"
  | "finished_call_changed" | "history_key" | "identity_changed" | "identity_limit" | "initialize_reply"
  | "input_closed" | "input_queue" | "line_form" | "line_size" | "output_cut" | "output_error" | "permission_refused"
  | "prompt_failed" | "prompt_reply" | "prompt_state" | "reply_form" | "reply_id" | "request_id" | "session_options" | "session_reply"
  | "text_buffer" | "text_form" | "turn_size" | "update_before_prompt" | "update_form" | "update_session";
/** The reason why the relay refused or ignored one message of the peer, and the chat went on. */
export type AcpSkipSource = AcpStopSource | "call_input_missing" | "call_input_timeout" | "call_late" | "call_refused";
/**
 * Who can run the reported call.
 * `client`: only the client, through the bridge and its own permissions.
 * `refused`: nobody. The call failed before it started.
 * `agent`: the agent ran it, or can still run it.
 */
export type AcpReportClass = "client" | "refused" | "agent";
/** Local facts about a stop: a fixed source and a byte count. */
export interface AcpStopRecord {
  readonly stopSource?: AcpStopSource;
  readonly errorOutputBytes?: number;
}

declare const safeInteger: unique symbol;

/** Peer data is untrusted. Do not put it in a reply or a log. */
export type AcpPeerError = Readonly<ObjectValue> & { readonly code: number & { readonly [safeInteger]: true } };

export interface AcpProfileFault<E extends string> {
  readonly error: E | AcpClientError;
  readonly detail?: string;
  readonly retryAfterSeconds?: number;
}

/** ACP lets an update omit each part that did not change. Null means the same as an absent part. */
export interface AcpPartialCalls {
  /** Return only the identity parts: those of the update, then those of the earlier reports of the same call. */
  readonly merge: (update: ObjectValue, prior: ObjectValue | undefined, bridge: string) => ObjectValue;
  /** Return true when the call has an accepted name but no input yet. */
  readonly awaitsInput: (call: ObjectValue, bridge: string) => boolean;
}

export interface AcpProfile<E extends string = never> {
  /** With this, only a report of the class `agent` ends the turn. Without it, each unexpected report does. The parts include those of earlier reports. */
  readonly classifyReport?: (update: ObjectValue, parts: ObjectValue, bridge: string) => AcpReportClass;
  /**
   * True if only the agent can run the tool of these parts. A call with an input and no name also counts.
   * The request is the call of a permission request. If it describes different work than a client call, the answer is also true.
   */
  readonly namesOwnTool?: (parts: ObjectValue, bridge: string, request?: ObjectValue) => boolean;
  readonly newSessionMeta?: (server: McpHttpServer) => ObjectValue;
  /** The fixed parameters of one sign-in request between `initialize` and `session/new`. Without them, no such request goes out. */
  readonly authenticate?: Readonly<ObjectValue>;
  readonly selectModel: boolean;
  readonly bridgeTool: (call: ObjectValue | undefined, bridge: string) => string | undefined;
  readonly admitPermission: (tool: string, toolCallId: string | undefined, tools: () => ReadonlySet<string> | undefined) => boolean;
  readonly partialCalls?: AcpPartialCalls;
  readonly maxTurnBytes: number;
  readonly neverSelect?: ReadonlySet<string>;
  /** Receives only eligible single-use allow IDs, in wire order. */
  readonly pickAllow: (candidates: readonly string[]) => string | undefined;
  readonly clientMethod: (method: string) => "continue" | "decline" | "stop";
  readonly peerError: (error: AcpPeerError, command: AcpRequestKind) => E | AcpClientError | AcpProfileFault<E>;
  /** The model that a session reply or update names. */
  readonly sessionModel?: (frame: Readonly<ObjectValue>) => string | undefined;
  /**
   * `reply` is the reply to `session/new`. `model_reply` is the reply to `session/set_model`.
   * `foreign`: the update is not proven to be of this session.
   */
  readonly checkSession?: (kind: "reply" | "model_reply" | "update", frame: Readonly<ObjectValue>, model: string,
    foreign?: boolean) => AcpProfileFault<E> | undefined;
  /** The usage in the reply to `session/prompt`, if the peer does not put it in `usage`. */
  readonly promptUsage?: (reply: Readonly<ObjectValue>, model: string) => ObjectValue | undefined;
  readonly failureDetail?: (error: E | AcpClientError, model: string, listed: readonly string[]) => string | undefined;
  readonly transportEnd: "partial_line" | "process_exited";
}
