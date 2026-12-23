import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import type { AcpAgentBudget, AcpClientError, AcpPeerError, AcpPermissionDecision, AcpProfile, AcpRequestKind } from "./acp-profile.js";
import { isBridgeName, isRpcId, parseRpc, rpcError, rpcResult, type McpHttpServer, type RpcId } from "./acp-rpc.js";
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
const MAX_WAITING_PERMISSIONS = 32;
const PERMISSION_IDENTITY_MS = 2_000;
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
  readonly onPermissionRejected: (toolCallId: string | undefined, reason?: "late_tool_call") => void;
  readonly onFact?: (fact: AcpFact) => void;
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

const promptReply = (reply: ObjectValue): AcpPromptReply | undefined => {
  const stopReason = STOP_REASONS.find((reason) => reason === reply.stopReason);
  const usage = object(reply.usage);
  return stopReason === undefined ? undefined : { stopReason, ...(usage === undefined ? {} : { usage }) };
};

export const createAcpClient = <E extends string>(child: CliProcess<E>, profile: AcpProfile<E>, deps: AcpClientDeps<E>) => {
  type ClientResult<T> = Result<T, E | AcpClientError>;
  type Pending = {
    readonly kind: AcpRequestKind;
    readonly finish: (result: ClientResult<ObjectValue>) => void;
  };
  type WaitingPermission = {
    readonly callId: string;
    readonly parts: ObjectValue;
    readonly options: unknown;
    readonly clearTimer: () => void;
  };
  const clock = deps.clock ?? systemClock;
  const pending = new Map<number, Pending>();
  const waiting = new Map<RpcId, WaitingPermission>();
  const identities = profile.pendingIdentity === undefined ? undefined
    : new Map<string, { readonly tool: string | null | undefined; readonly parts: ObjectValue }>();
  const merge = (call: ObjectValue, prior: ObjectValue | undefined): ObjectValue => profile.partialCalls?.merge(call, prior) ?? call;
  const isPending = (call: ObjectValue): boolean => profile.pendingIdentity?.(call) === true || profile.partialCalls?.awaitsInput(call) === true;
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

  const clearPermissions = (): void => {
    for (const { clearTimer } of waiting.values()) clearTimer();
    waiting.clear();
  };
  const fail = (error: E | AcpClientError, stop = true, detail?: string, retryAfterSeconds?: number): void => {
    if (failed !== undefined) return;
    failed = error;
    clearPermissions();
    identities?.clear();
    for (const call of pending.values()) call.finish(err(error));
    if (stop) child.killGroup();
    const text = detail ?? profile.failureDetail?.(error, model, listed);
    if (retryAfterSeconds === undefined) deps.onFailure(error, text);
    else deps.onFailure(error, text, retryAfterSeconds);
  };
  const checkSession = (kind: "reply" | "update", frame: ObjectValue): boolean => {
    const fault = profile.checkSession?.(kind, frame, model);
    if (fault === undefined) return true;
    fail(fault.error, true, fault.detail);
    return false;
  };
  const write = (frame: object, refusal?: "permission_unanswerable"): boolean => {
    const wire = JSON.stringify(frame) + "\n";
    if (child.stdin.destroyed || !child.stdin.writable) {
      fail(profile.transportEnd === "process_exited" ? "process_exited" : refusal ?? "acp_protocol");
      return false;
    }
    if (Buffer.byteLength(wire) + child.stdin.writableLength > MAX_INPUT_QUEUE_BYTES) {
      fail(refusal ?? "acp_protocol");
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
  const answerPermission = (id: RpcId, options: unknown, callId: string | undefined, tool: string | undefined, session: unknown): void => {
    const admission = acceptsPermission(session) && tool !== undefined
      && (deps.admitPermission === undefined ? profile.admitPermission(tool, callId, deps.tools) : deps.admitPermission(tool, callId));
    const option = permissionOption(options, admission === true, profile);
    if (option === undefined) { refusePermission(id); return; }
    write(rpcResult(id, { outcome: { outcome: "selected", optionId: option.id } }));
    if (!option.allowed) deps.onPermissionRejected(callId, admission === "late_tool_call" ? admission : undefined);
  };
  const waitForIdentity = (id: RpcId, callId: string, options: unknown, parts: ObjectValue): void => {
    if (waiting.size >= MAX_WAITING_PERMISSIONS) { refusePermission(id); return; }
    const clearTimer = clock.schedule(() => {
      if (!waiting.delete(id)) return;
      answerPermission(id, options, callId, undefined, sessionId);
      fail("builtin_tool_blocked");
    }, PERMISSION_IDENTITY_MS);
    waiting.set(id, { callId, parts, options, clearTimer });
  };
  /** At the prompt end, drop the requests that have only an ID. A request with a name but no input stops the chat. */
  const endWaiting = (): boolean => {
    if (![...waiting.values()].some(({ parts }) => profile.partialCalls?.awaitsInput(parts) === true)) { clearPermissions(); return true; }
    for (const [id, { callId, options, clearTimer }] of [...waiting]) {
      if (!waiting.delete(id)) continue;
      clearTimer();
      answerPermission(id, options, callId, undefined, sessionId);
    }
    fail("builtin_tool_blocked");
    return false;
  };
  const answerClient = (id: RpcId, method: string, params: unknown): void => {
    if (waiting.has(id)) { fail("acp_protocol"); return; }
    if (method !== "session/request_permission") {
      const action = profile.clientMethod(method);
      if (action === "decline") write(rpcResult(id, { action: "decline" }));
      else write(rpcError(id, -32601, "Method not found"));
      if (action === "stop") fail("acp_protocol");
      return;
    }
    const request = object(params);
    const call = object(request?.toolCall);
    const callId = permissionCallId(call);
    const known = callId ? identities?.get(callId) : undefined;
    const parts = call === undefined ? undefined : merge(call, known?.parts);
    let tool = profile.bridgeTool(parts, deps.bridgeName);
    if (tool === undefined && parts !== undefined && callId && acceptsPermission(request?.sessionId) && isPending(parts)) {
      if (known?.tool === undefined) { waitForIdentity(id, callId, request?.options, parts); return; }
      tool = known.tool ?? undefined;
    }
    // A later report of this call must name the same tool.
    if (tool !== undefined && parts !== undefined && callId && identities !== undefined && known?.tool === undefined) {
      if (known === undefined && identities.size >= MAX_CALL_IDENTITIES) { fail("acp_protocol"); return; }
      identities.set(callId, { tool, parts });
    }
    answerPermission(id, request?.options, callId, tool, request?.sessionId);
  };
  const observeIdentity = (update: ObjectValue): void => {
    if (identities === undefined || !acceptsPermission(sessionId) || failed !== undefined) return;
    const callId = permissionCallId(update);
    if (!callId) return;
    const known = identities.get(callId);
    const parts = merge(update, known?.parts), pending = isPending(parts);
    if (pending && profile.partialCalls?.awaitsInput(parts) !== true) return;
    const tool = pending ? undefined : profile.bridgeTool(parts, deps.bridgeName) ?? null;
    if (known === undefined ? identities.size >= MAX_CALL_IDENTITIES : known.tool !== undefined && known.tool !== tool) { fail("acp_protocol"); return; }
    identities.set(callId, { tool, parts: profile.partialCalls === undefined ? {} : parts });
    if (pending) return;
    for (const [id, request] of waiting) {
      if (request.callId !== callId) continue;
      waiting.delete(id);
      request.clearTimer();
      // The request can hold a part that the report did not have yet.
      const agrees = profile.partialCalls === undefined || profile.bridgeTool(merge(request.parts, parts), deps.bridgeName) === tool;
      answerPermission(id, request.options, callId, agrees ? tool ?? undefined : undefined, sessionId);
    }
  };
  const receiveUpdate = (params: ObjectValue | undefined): void => {
    const update = object(params?.update);
    const id = params?.sessionId;
    const kind = update?.sessionUpdate;
    if (update === undefined || typeof kind !== "string" || typeof id !== "string") { fail("acp_protocol"); return; }
    if (!prompted && !QUIET_UPDATES.has(kind)) {
      fail(kind === "tool_call" || kind === "tool_call_update" ? "builtin_tool_blocked" : "acp_protocol");
      return;
    }
    if (sessionId === undefined && pending.get(nextId)?.kind === "session/new") earlySessionId ??= id;
    if (id !== (sessionId ?? earlySessionId)) { fail("acp_protocol"); return; }
    if (sessionId !== undefined && !checkSession("update", update)) return;
    if (!prompted) return;
    deps.onUpdate(update);
    if (kind === "tool_call" || kind === "tool_call_update") observeIdentity(update);
  };
  /** Set the session in the same read as its reply. The next frame can be an update. */
  const acceptSession = ({ sessionId: id }: ObjectValue): boolean => {
    if (typeof id !== "string" || id.length === 0 || id.length > 256 || (earlySessionId ?? id) !== id) return false;
    sessionId = id;
    return true;
  };
  const receive = (frame: ObjectValue | undefined): void => {
    if (!frame) { fail("acp_protocol"); return; }
    if (typeof frame.method === "string") {
      if (isRpcId(frame.id)) answerClient(frame.id, frame.method, frame.params);
      else if (Object.hasOwn(frame, "id")) fail("acp_protocol");
      else if (frame.method === "session/update") receiveUpdate(object(frame.params));
      return;
    }
    const call = typeof frame.id === "number" ? pending.get(frame.id) : undefined;
    const error = object(frame.error);
    const result = object(frame.result);
    if (!call || Object.hasOwn(frame, "error") === Object.hasOwn(frame, "result")) { fail("acp_protocol"); return; }
    if (isPeerError(error)) {
      // Keep the peer error as the first cause when that error stops the child.
      const fault = profile.peerError(error, call.kind);
      if (typeof fault === "string") fail(fault);
      else fail(fault.error, true, fault.detail, fault.retryAfterSeconds);
    } else if (result && (call.kind !== "session/new" || acceptSession(result))) {
      if (call.kind !== "session/new" || checkSession("reply", result)) call.finish(ok(result));
    } else fail("acp_protocol");
  };
  child.stdout.on("data", (chunk: unknown) => {
    if (failed !== undefined) return;
    const budget = deps.agentBudget?.();
    const prefix = budget !== undefined && budget !== charged ? lineLength : 0;
    if (!Buffer.isBuffer(chunk) || chunk.length > profile.maxTurnBytes - (budget?.agentBytes ?? total) - prefix) {
      fail("acp_protocol"); return;
    }
    total += chunk.length;
    if (budget !== undefined) budget.agentBytes += chunk.length + prefix;
    charged = budget;
    for (let start = 0; start < chunk.length && failed === undefined;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (end - start > line.length - lineLength) { fail("acp_protocol"); return; }
      chunk.copy(line, lineLength, start, end);
      lineLength += end - start;
      if (newline === -1) return;
      const frame = parseRpc(line.subarray(0, lineLength));
      lineLength = 0;
      start = newline + 1;
      receive(frame);
    }
  });
  if (profile.transportEnd === "process_exited") child.stdin.once("close", () => fail("process_exited"));
  child.stdout.once("error", () => fail("acp_protocol"));
  child.stdout.once("end", () => {
    if (profile.transportEnd === "process_exited") fail("process_exited");
    else if (lineLength !== 0) fail("acp_protocol");
  });
  void child.exited.then((exit) => fail(exit.ok ? "process_exited" : exit.error, false));
  void child.stderr.then((output) => { if (!output.ok) fail(output.error); });

  const request = (command: AcpRequest, timeoutMs: number,
    timeoutError: "start_timeout" | "turn_timeout"): Promise<ClientResult<ObjectValue>> => {
    if (failed !== undefined) return Promise.resolve(err(failed));
    if (pending.size >= MAX_PENDING) return Promise.resolve(err("conversation_busy"));
    if (nextId >= Number.MAX_SAFE_INTEGER) { fail("acp_protocol"); return Promise.resolve(err("acp_protocol")); }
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
        if (command.kind === "session/prompt" && result.ok && !endWaiting()) return;
        pending.delete(id);
        clearTimer();
        resolve(result);
      } });
      write({ jsonrpc: "2.0", id, method: command.kind, params: commandParams(command, profile.newSessionMeta) });
    });
  };
  const malformed = (): ClientResult<never> => { fail("acp_protocol"); return err("acp_protocol"); };

  return {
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
        || object(object(initialized.value.agentCapabilities)?.mcpCapabilities)?.http !== true) return malformed();
      const created = await startRequest({ kind: "session/new", cwd, server });
      if (!created.ok) return created;
      if (sessionId === undefined) return malformed();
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
        const reply = promptReply(result.value);
        return reply === undefined ? malformed() : ok(reply);
      } finally { prompting = false; }
    },
    cancel: (): ClientResult<void> => {
      if (failed !== undefined) return err(failed);
      if (!prompting || cancelSent || sessionId === undefined) return ok(undefined);
      cancelSent = true;
      const ids = [...waiting.keys()];
      clearPermissions();
      for (const id of ids) {
        if (!write(cancelledPermission(id))) return err(failed ?? "acp_protocol");
      }
      const command = { kind: "session/cancel", sessionId } as const;
      return write({ jsonrpc: "2.0", method: command.kind, params: commandParams(command, profile.newSessionMeta) })
        ? ok(undefined) : err(failed ?? "acp_protocol");
    },
  };
};
