import type { McpHttpServer } from "./acp-rpc.js";
import type { ObjectValue } from "./plain-object.js";

export type AcpPermissionDecision = boolean | "late_tool_call";
export interface AcpAgentBudget { agentBytes: number }

export type AcpRequestKind = "initialize" | "session/new" | "session/set_model" | "session/prompt";
export type AcpClientError = "acp_protocol" | "builtin_tool_blocked" | "controls_unavailable" | "conversation_busy"
  | "model_unavailable" | "permission_unanswerable" | "process_exited" | "relay_shutting_down" | "start_timeout" | "turn_timeout";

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
  readonly newSessionMeta?: (server: McpHttpServer) => ObjectValue;
  readonly selectModel: boolean;
  readonly bridgeTool: (call: ObjectValue | undefined, bridge: string) => string | undefined;
  readonly admitPermission: (tool: string, toolCallId: string | undefined, tools: () => ReadonlySet<string> | undefined) => boolean;
  /** Present only if the client may wait. Return true when the call has no name yet. */
  readonly pendingIdentity?: (call: ObjectValue) => boolean;
  readonly partialCalls?: AcpPartialCalls;
  readonly maxTurnBytes: number;
  readonly neverSelect?: ReadonlySet<string>;
  /** Receives only eligible single-use allow IDs, in wire order. */
  readonly pickAllow: (candidates: readonly string[]) => string | undefined;
  readonly clientMethod: (method: string) => "continue" | "stop" | "decline";
  readonly peerError: (error: AcpPeerError, command: AcpRequestKind) => E | AcpClientError | AcpProfileFault<E>;
  /** The model that a session reply or update names. */
  readonly sessionModel?: (frame: Readonly<ObjectValue>) => string | undefined;
  readonly checkSession?: (kind: "reply" | "update", frame: Readonly<ObjectValue>, model: string) => AcpProfileFault<E> | undefined;
  readonly failureDetail?: (error: E | AcpClientError, model: string, listed: readonly string[]) => string | undefined;
  readonly transportEnd: "partial_line" | "process_exited";
}
