import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import type { AcpAgentBudget, AcpClientError, AcpPeerError, AcpPermissionDecision, AcpProfile, AcpRequestKind, AcpSkipSource, AcpStopSource } from "./acp-profile.js";
import { hasUpdateReport, hidesReport, isBridgeName, isRpcId, isToolReport, isToolReportLike, looksLikeRpc, parseRpc, rpcError, rpcResult, updateHidesReport,
  type McpHttpServer, type RpcId } from "./acp-rpc.js";
import type { CliProcess } from "./cli-process.js";
import { object, type ObjectValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { SUBSWITCH_VERSION } from "./version.js";

const PROTOCOL_VERSION = 1;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
// ACP does not order these updates against the start replies. They start no work.
const QUIET_UPDATES: ReadonlySet<string> = new Set(["available_commands_update", "current_mode_update",
  "config_option_update", "session_info_update", "usage_update"]);
const MAX_PERMISSION_OPTIONS = 32;
const MAX_CALL_IDENTITIES = 4_096;
const MAX_PENDING = 1;
const MAX_INPUT_QUEUE_BYTES = 32 * 1024 * 1024;
const STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const;

export interface AcpClock {
  readonly now: () => number;
  readonly schedule: (callback: () => void, ms: number) => () => void;
}

const systemClock: AcpClock = {
  now: () => performance.now(),
  schedule: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

type AcpPromptReply = { readonly stopReason: typeof STOP_REASONS[number]; readonly usage?: ObjectValue };
type AcpCommand =
  | { readonly kind: "initialize" }
  | { readonly kind: "authenticate"; readonly params: ObjectValue }
  | { readonly kind: "session/new"; readonly cwd: string; readonly server: McpHttpServer }
  | { readonly kind: "session/set_model"; readonly sessionId: string; readonly modelId: string }
  | { readonly kind: "session/prompt"; readonly sessionId: string; readonly prompt: readonly ObjectValue[] }
  | { readonly kind: "session/cancel"; readonly sessionId: string };

type AcpRequest = Exclude<AcpCommand, { kind: "session/cancel" }>;

/** Safe facts for the live check. Model names have a fixed form. */
export type AcpFact =
  | { readonly kind: "step"; readonly step: AcpRequestKind }
  | { readonly kind: "models"; readonly listed: readonly string[] };

export interface AcpClientDeps<E extends string = never> {
  readonly bridgeName: string;
  readonly clock?: AcpClock;
  readonly admitPrompt?: () => boolean;
  /** Return only the tools of the current open request. */
  readonly agentBudget?: () => AcpAgentBudget | undefined;
  readonly tools: () => ReadonlySet<string> | undefined;
  readonly admitPermission?: (tool: string, callId: string | undefined) => AcpPermissionDecision;
  readonly onUpdate: (update: ObjectValue) => void;
  /** The detail is safe for the user. It replaces the fixed text of the error. */
  readonly onFailure: (error: E | AcpClientError, detail?: string, retryAfterSeconds?: number) => void;
  readonly onPermissionRejected: (toolCallId: string | undefined, reason?: "late_tool_call", ownTool?: boolean) => void;
  readonly onFact?: (fact: AcpFact) => void;
  /** Runs before onFailure, with the place of a protocol stop. */
  readonly onStop?: (source: AcpStopSource) => void;
  /** The relay refused or ignored one message, and the session goes on. */
  readonly onSkip?: (source: AcpSkipSource) => void;
}

const isPeerError = (error: ObjectValue | undefined): error is AcpPeerError =>
  typeof error?.code === "number" && Number.isSafeInteger(error.code);

const listedModels = (reply: ObjectValue): readonly string[] => {
  const rows = object(reply.models)?.availableModels;
  if (!Array.isArray(rows)) return [];
  return (rows as readonly unknown[]).flatMap((row) => {
    const id = object(row)?.modelId;
    return typeof id === "string" && MODEL_ID.exec(id)?.[0] === id ? [id] : [];
  });
};

const commandParams = (command: AcpCommand, newSessionMeta: AcpProfile["newSessionMeta"]): object => {
  switch (command.kind) {
    case "initialize": return { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
      clientInfo: { name: "Subswitch", version: SUBSWITCH_VERSION } };
    case "session/new": {
      const meta = newSessionMeta?.(command.server);
      return { cwd: command.cwd, mcpServers: [command.server], ...(meta === undefined ? {} : { _meta: meta }) };
    }
    case "authenticate": return command.params;
    case "session/set_model": return { sessionId: command.sessionId, modelId: command.modelId };
    case "session/prompt": return { sessionId: command.sessionId, prompt: command.prompt };
    case "session/cancel": return { sessionId: command.sessionId };
    default: {
      const invalid: never = command;
      return invalid;
    }
  }
};

const permissionOption = (choices: unknown, allow: boolean, { neverSelect, pickAllow }: Pick<AcpProfile, "neverSelect" | "pickAllow">):
{ readonly id: string; readonly allowed: boolean } | undefined => {
  if (!Array.isArray(choices) || choices.length > MAX_PERMISSION_OPTIONS) return undefined;
  const ids = new Set<string>();
  const candidates: string[] = [];
  let rejectOnce: string | undefined;
  for (const choice of choices as readonly unknown[]) {
    const option = object(choice);
    const id = option?.optionId;
    if (typeof id === "string" && neverSelect?.has(id)) continue;
    if (typeof id !== "string" || id.length === 0 || id.length > 256 || ids.has(id)) return undefined;
    ids.add(id);
    if (option?.kind === "allow_once") candidates.push(id);
    if (option?.kind === "reject_once" && rejectOnce === undefined) rejectOnce = id;
  }
  const chosen = allow ? pickAllow([...candidates]) : undefined;
  if (chosen !== undefined && candidates.includes(chosen)) return { id: chosen, allowed: true };
  return rejectOnce === undefined ? undefined : { id: rejectOnce, allowed: false };
};

const cancelledPermission = (id: RpcId) => rpcResult(id, { outcome: { outcome: "cancelled" } });
const permissionCallId = (call: ObjectValue | undefined): string | undefined =>
  typeof call?.toolCallId === "string" && call.toolCallId.length <= 256 ? call.toolCallId : undefined;

const promptReply = (reply: ObjectValue, found: ObjectValue | undefined): AcpPromptReply | undefined => {
  const stopReason = STOP_REASONS.find((reason) => reason === reply.stopReason);
  const usage = found ?? object(reply.usage);
  return stopReason === undefined ? undefined : { stopReason, ...(usage === undefined ? {} : { usage }) };
};

/** The requests whose reply the profile checks, each with its kind of check. */
const CHECKED_REPLIES: Partial<Record<AcpRequestKind, "reply" | "model_reply">> = {
  "session/new": "reply", "session/set_model": "model_reply",
};

export const createAcpClient = <E extends string>(child: CliProcess<E>, profile: AcpProfile<E>, deps: AcpClientDeps<E>) => {
  type ClientResult<T> = Result<T, E | AcpClientError>;
  type Pending = {
    readonly kind: AcpRequestKind;
    readonly finish: (result: ClientResult<ObjectValue>) => void;
  };
  const clock = deps.clock ?? systemClock;
  const pending = new Map<number, Pending>();
  const identities = profile.partialCalls === undefined ? undefined
    : new Map<string, { readonly tool: string | null | undefined; readonly parts: ObjectValue; readonly reported: boolean }>();
  const merge = (call: ObjectValue, prior: ObjectValue | undefined): ObjectValue => profile.partialCalls?.merge(call, prior, deps.bridgeName) ?? call;
  const awaitsInput = (call: ObjectValue): boolean => profile.partialCalls?.awaitsInput(call, deps.bridgeName) === true;
  const line = Buffer.alloc(ACP_FIXED_LIMITS.maxAcpLineBytes);
  let lineLength = 0;
  let total = 0;
  let charged: AcpAgentBudget | undefined;
  let nextId = 0;
  let started = false;
  let prompting = false;
  let cancelSent = false;
  let sessionId: string | undefined;
  /** The session of an update that came before the session/new reply. */
  let earlySessionId: string | undefined;
  let ready = false;
  let prompted = false;
  let model = "";
  let listed: readonly string[] = [];
  let failed: E | AcpClientError | undefined;

  const fail = (error: E | AcpClientError, stop = true, detail?: string, retryAfterSeconds?: number): void => {
    if (failed !== undefined) return;
    failed = error;
    identities?.clear();
    for (const call of pending.values()) call.finish(err(error));
    if (stop) child.killGroup();
    const text = detail ?? profile.failureDetail?.(error, model, listed);
    if (retryAfterSeconds === undefined) deps.onFailure(error, text);
    else deps.onFailure(error, text, retryAfterSeconds);
  };
  const failAt = (source: AcpStopSource, error: E | AcpClientError = "acp_protocol", detail?: string): void => {
    if (failed === undefined) deps.onStop?.(source);
    fail(error, true, detail);
  };
  const skip = (source: AcpSkipSource): void => deps.onSkip?.(source);
  /** End the session only if the profile is strict. */
  const skipOrFail = (source: AcpStopSource): void => {
    if (profile.classifyReport === undefined) failAt(source);
    else skip(source);
  };
  /** An update that belongs to no prompt of this session. It can still show that a tool of the agent runs. */
  const strayUpdate = (source: AcpStopSource, update: ObjectValue | undefined, foreign = true): void => {
    if (profile.classifyReport !== undefined && update !== undefined && !checkSession("update", update, foreign)) return;
    const tool = update !== undefined && (update.toolCallId !== undefined || isToolReportLike(update.sessionUpdate));
    if (profile.classifyReport === undefined) failAt(source, source === "update_before_prompt" && isToolReport(update?.sessionUpdate) ? "builtin_tool_blocked" : "acp_protocol");
    else {
      const kind = tool ? profile.classifyReport(update, merge(update, undefined), deps.bridgeName) : "client";
      // The relay keeps no call IDs of a second session. So a refused tool there also counts.
      if (kind === "agent" || (kind === "refused" && source === "update_session")) failAt(source, "builtin_tool_blocked");
      else skip(source);
    }
  };
  let resolvedModel: string | undefined;
  const checkSession = (kind: "reply" | "model_reply" | "update", frame: ObjectValue, foreign?: boolean): boolean => {
    const fault = foreign === true ? profile.checkSession?.(kind, frame, model, true) : profile.checkSession?.(kind, frame, model);
    if (fault === undefined) { resolvedModel = profile.sessionModel?.(frame) ?? resolvedModel; return true; }
    failAt("session_options", fault.error, fault.detail);
    return false;
  };
  const write = (frame: object, refusal?: "permission_unanswerable"): boolean => {
    const wire = JSON.stringify(frame) + "\n";
    if (child.stdin.destroyed || !child.stdin.writable) {
      failAt("input_closed", profile.transportEnd === "process_exited" ? "process_exited" : refusal ?? "acp_protocol");
      return false;
    }
    if (Buffer.byteLength(wire) + child.stdin.writableLength > MAX_INPUT_QUEUE_BYTES) {
      failAt("input_queue", refusal ?? "acp_protocol");
      return false;
    }
    child.stdin.write(wire, (error) => { if (error) fail(refusal ?? "process_exited"); });
    return true;
  };
  const refusePermission = (id: RpcId): void => {
    write(cancelledPermission(id), "permission_unanswerable");
    fail("permission_unanswerable");
  };
  const acceptsPermission = (id: unknown): boolean => pending.get(nextId)?.kind === "session/prompt"
    && !cancelSent && sessionId !== undefined && id === sessionId;
  const answerPermission = (id: RpcId, options: unknown, callId: string | undefined, tool: string | undefined, session: unknown, ownTool: boolean): void => {
    const admission = !ownTool && acceptsPermission(session) && tool !== undefined
      && (deps.admitPermission === undefined ? profile.admitPermission(tool, callId, deps.tools) : deps.admitPermission(tool, callId));
    const option = permissionOption(options, admission === true, profile);
    if (option === undefined) { refusePermission(id); return; }
    write(rpcResult(id, { outcome: { outcome: "selected", optionId: option.id } }));
    if (!option.allowed) deps.onPermissionRejected(callId, admission === "late_tool_call" ? admission : undefined, ownTool);
  };
  const answerClient = (id: RpcId, method: string, params: unknown): void => {
    if (method !== "session/request_permission") {
      const answer = profile.clientMethod(method);
      if (answer === "decline") write(rpcResult(id, { action: "decline" }));
      else write(rpcError(id, -32601, "Method not found"));
      if (answer === "stop" || (profile.classifyReport !== undefined && hidesReport({ method, params }))) failAt("client_method", "builtin_tool_blocked");
      else skip("client_method");
      return;
    }
    const request = object(params);
    const call = object(request?.toolCall);
    const callId = permissionCallId(call);
    const known = callId ? identities?.get(callId) : undefined;
    const parts = call === undefined ? undefined : merge(call, known?.parts);
    // Null: an earlier report of this ID did not name one client tool.
    const tool = known?.tool === null ? undefined : profile.bridgeTool(parts, deps.bridgeName);
    // A later report of this call in the same prompt must name the same tool.
    if (tool !== undefined && parts !== undefined && callId && identities !== undefined && known?.tool === undefined) {
      if (known === undefined && identities.size >= MAX_CALL_IDENTITIES) { failAt("identity_limit"); return; }
      identities.set(callId, { tool, parts, reported: known !== undefined });
    }
    // The relay can not check a request with no call.
    const ownTool = parts === undefined || profile.namesOwnTool?.(parts, deps.bridgeName, call) === true;
    answerPermission(id, request?.options, callId, tool, request?.sessionId, ownTool);
  };
  const observeIdentity = (update: ObjectValue): void => {
    if (identities === undefined || !acceptsPermission(sessionId) || failed !== undefined) return;
    const callId = permissionCallId(update);
    if (!callId) return;
    const known = identities.get(callId);
    const parts = merge(update, known?.parts);
    const tool = awaitsInput(parts) ? undefined : profile.bridgeTool(parts, deps.bridgeName) ?? null;
    if (known === undefined && identities.size >= MAX_CALL_IDENTITIES) { failAt("identity_limit"); return; }
    if (known?.tool != null && known.tool !== tool) {
      skipOrFail("identity_changed");
      identities.set(callId, { tool: null, parts: known.parts, reported: true });
      return;
    }
    identities.set(callId, { tool: known?.tool === null ? null : tool, parts, reported: true });
  };
  const receiveUpdate = (input: unknown): void => {
    const params = object(input);
    const update = object(params?.update);
    const id = params?.sessionId;
    const kind = update?.sessionUpdate;
    if (update === undefined || typeof kind !== "string" || typeof id !== "string") {
      const known = update !== undefined && typeof kind === "string";
      const hidden = known ? !isToolReportLike(kind) && updateHidesReport(update) : hidesReport(input);
      if (hidden && profile.classifyReport !== undefined) failAt("update_form", "builtin_tool_blocked");
      else strayUpdate("update_form", update);
      return;
    }
    if (!prompted && !QUIET_UPDATES.has(kind)) { strayUpdate("update_before_prompt", update, id !== sessionId); return; }
    if (sessionId === undefined && pending.get(nextId)?.kind === "session/new") earlySessionId ??= id;
    if (id !== (sessionId ?? earlySessionId)) {
      // A second session is not under the control of the relay.
      if (QUIET_UPDATES.has(kind) || isToolReportLike(kind)) strayUpdate("update_session", update);
      else failAt("update_session");
      return;
    }
    if (sessionId !== undefined && !checkSession("update", update)) return;
    if (!prompted) return;
    deps.onUpdate(update);
    if (isToolReport(kind)) observeIdentity(update);
  };
  /** Set the session in the same read as its reply. The next frame can be an update. */
  const acceptSession = ({ sessionId: id }: ObjectValue): boolean => {
    if (typeof id !== "string" || id.length === 0 || id.length > 256 || (earlySessionId ?? id) !== id) return false;
    sessionId = id;
    return true;
  };
  /** The relay can not answer this message. It can still show that a tool of the agent asks for something. */
  const asksForOwnTool = (frame: ObjectValue, method: string, hides = hidesReport): boolean => profile.classifyReport !== undefined
    && (method === "session/request_permission" || profile.clientMethod(method) === "stop" || hides(frame));
  const receive = (frame: ObjectValue | undefined): void => {
    if (!frame) { skipOrFail("line_form"); return; }
    if (typeof frame.method === "string") {
      if (isRpcId(frame.id)) answerClient(frame.id, frame.method, frame.params);
      else if (Object.hasOwn(frame, "id")) {
        if (asksForOwnTool(frame, frame.method)) failAt("client_method_id", "builtin_tool_blocked");
        else skipOrFail("client_method_id");
      }
      else if (frame.method === "session/update") receiveUpdate(frame.params);
      // An agent can send notifications of its own. Only a full report in one of them counts.
      else if (asksForOwnTool(frame, frame.method, hasUpdateReport)) failAt("client_method", "builtin_tool_blocked");
      return;
    }
    const call = typeof frame.id === "number" ? pending.get(frame.id) : undefined;
    const error = object(frame.error);
    const result = object(frame.result);
    if (!call) {
      if (profile.classifyReport !== undefined && hidesReport(frame)) failAt("reply_id", "builtin_tool_blocked");
      // This can be the only reply to the open request. A number is the ID of an earlier request.
      else if (pending.size > 0 && typeof frame.id !== "number" && (Object.hasOwn(frame, "error") || Object.hasOwn(frame, "result"))) failAt("reply_id");
      else skipOrFail("reply_id");
      return;
    }
    if (Object.hasOwn(frame, "error") === Object.hasOwn(frame, "result")) { failAt("reply_form"); return; }
    if (isPeerError(error)) {
      // Keep the peer error as the first cause when that error stops the child.
      const fault = profile.peerError(error, call.kind);
      if (typeof fault === "string") fail(fault);
      else fail(fault.error, true, fault.detail, fault.retryAfterSeconds);
    } else if (result && (call.kind !== "session/new" || acceptSession(result))) {
      const check = CHECKED_REPLIES[call.kind];
      if (check === undefined || checkSession(check, result)) call.finish(ok(result));
    } else failAt("reply_form");
  };
  child.stdout.on("data", (chunk: unknown) => {
    if (failed !== undefined) return;
    const budget = deps.agentBudget?.();
    const prefix = budget !== undefined && budget !== charged ? lineLength : 0;
    if (!Buffer.isBuffer(chunk) || chunk.length > profile.maxTurnBytes - (budget?.agentBytes ?? total) - prefix) {
      failAt("turn_size"); return;
    }
    total += chunk.length;
    if (budget !== undefined) budget.agentBytes += chunk.length + prefix;
    charged = budget;
    for (let start = 0; start < chunk.length && failed === undefined;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (end - start > line.length - lineLength) { failAt("line_size"); return; }
      chunk.copy(line, lineLength, start, end);
      lineLength += end - start;
      if (newline === -1) return;
      const wire = line.subarray(0, lineLength), frame = parseRpc(wire);
      // The relay can not read this message. So it can not exclude that a tool of the agent runs.
      const hidden = frame === undefined && (wire.includes("tool_call") || looksLikeRpc(wire));
      lineLength = 0;
      start = newline + 1;
      if (hidden) failAt("line_form"); else receive(frame);
    }
  });
  if (profile.transportEnd === "process_exited") child.stdin.once("close", () => fail("process_exited"));
  child.stdout.once("error", () => failAt("output_error"));
  child.stdout.once("end", () => {
    if (profile.transportEnd === "process_exited") fail("process_exited");
    else if (lineLength !== 0) failAt("output_cut");
  });
  void child.exited.then((exit) => fail(exit.ok ? "process_exited" : exit.error, false));
  void child.stderr.then((output) => { if (!output.ok) failAt("error_output", output.error); });

  const request = (command: AcpRequest, timeoutMs: number,
    timeoutError: "start_timeout" | "turn_timeout"): Promise<ClientResult<ObjectValue>> => {
    if (failed !== undefined) return Promise.resolve(err(failed));
    if (pending.size >= MAX_PENDING) return Promise.resolve(err("conversation_busy"));
    if (nextId >= Number.MAX_SAFE_INTEGER) { failAt("request_id"); return Promise.resolve(err("acp_protocol")); }
    if (command.kind === "session/prompt" && deps.admitPrompt?.() === false) {
      fail("controls_unavailable");
      return Promise.resolve(err("controls_unavailable"));
    }
    const id = ++nextId;
    deps.onFact?.({ kind: "step", step: command.kind });
    if (command.kind === "session/prompt") prompted = true;
    return new Promise((resolve) => {
      const clearTimer = clock.schedule(() => fail(timeoutError), timeoutMs);
      pending.set(id, { kind: command.kind, finish: (result) => {
        if (command.kind === "session/prompt" && result.ok) {
          for (const [callId, { reported }] of identities ?? []) if (!reported) identities?.delete(callId);
        }
        pending.delete(id);
        clearTimer();
        resolve(result);
      } });
      write({ jsonrpc: "2.0", id, method: command.kind, params: commandParams(command, profile.newSessionMeta) });
    });
  };
  const malformed = (source: AcpStopSource): ClientResult<never> => { failAt(source); return err("acp_protocol"); };

  return {
    resolvedModel: () => resolvedModel,
    open: async ({ cwd, server, model: wanted, timeoutMs }: {
      readonly cwd: string; readonly server: McpHttpServer; readonly model: string; readonly timeoutMs: number;
    }): Promise<ClientResult<void>> => {
      if (started) return err("conversation_busy");
      if (server.name !== deps.bridgeName || !isBridgeName(server.name)) return err("controls_unavailable");
      started = true;
      model = wanted;
      const deadline = clock.now() + timeoutMs;
      const startRequest = (command: AcpRequest) => {
        const remaining = deadline - clock.now();
        if (remaining <= 0) { fail("start_timeout"); return Promise.resolve(err("start_timeout" as const)); }
        return request(command, remaining, "start_timeout");
      };
      const initialized = await startRequest({ kind: "initialize" });
      if (!initialized.ok) return initialized;
      if (initialized.value.protocolVersion !== PROTOCOL_VERSION
        || object(object(initialized.value.agentCapabilities)?.mcpCapabilities)?.http !== true) return malformed("initialize_reply");
      if (profile.authenticate !== undefined) {
        const authenticated = await startRequest({ kind: "authenticate", params: profile.authenticate });
        if (!authenticated.ok) return authenticated;
      }
      const created = await startRequest({ kind: "session/new", cwd, server });
      if (!created.ok) return created;
      if (sessionId === undefined) return malformed("session_reply");
      listed = listedModels(created.value);
      deps.onFact?.({ kind: "models", listed });
      // An empty list proves nothing.
      const unlisted = listed.length > 0 && !listed.includes(model);
      // Without a model request, return any fault from the same read as session/new.
      if (!profile.selectModel && failed !== undefined) return err(failed);
      if (unlisted) { fail("model_unavailable"); return err("model_unavailable"); }
      if (profile.selectModel) {
        const selected = await startRequest({ kind: "session/set_model", sessionId, modelId: model });
        if (!selected.ok) return selected;
      }
      ready = true;
      return ok(undefined);
    },
    prompt: async (prompt: readonly ObjectValue[], timeoutMs: number): Promise<ClientResult<AcpPromptReply>> => {
      if (failed !== undefined) return err(failed);
      if (sessionId === undefined || !ready) return err("acp_protocol");
      if (prompting) return err("conversation_busy");
      total = lineLength;
      const budget = deps.agentBudget?.();
      if (budget !== undefined && budget !== charged) budget.agentBytes += lineLength;
      charged = budget;
      prompting = true;
      cancelSent = false;
      try {
        const result = await request({ kind: "session/prompt", sessionId, prompt }, timeoutMs, "turn_timeout");
        if (!result.ok) return result;
        const reply = promptReply(result.value, profile.promptUsage?.(result.value, model));
        return reply === undefined ? malformed("prompt_reply") : ok(reply);
      } finally { prompting = false; }
    },
    cancel: (): ClientResult<void> => {
      if (failed !== undefined) return err(failed);
      if (!prompting || cancelSent || sessionId === undefined) return ok(undefined);
      cancelSent = true;
      const command = { kind: "session/cancel", sessionId } as const;
      return write({ jsonrpc: "2.0", method: command.kind, params: commandParams(command, profile.newSessionMeta) })
        ? ok(undefined) : err(failed ?? "acp_protocol");
    },
  };
};
