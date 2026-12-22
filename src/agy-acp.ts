import { agyToolName } from "./agy-controls.js";
import { agyModelUnavailable, type AgyErrorCode } from "./agy-errors.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import { isAgyBridgeName, isAgyRpcId, isAgyToolName, parseAgyRpc, rpcError, rpcResult, type AgyRpcId } from "./agy-rpc.js";
import type { AgyProcess } from "./agy-runner.js";
import { object, type ObjectValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { SUBSWITCH_VERSION } from "./version.js";

const PROTOCOL_VERSION = 1;
// AuthRequired in the ACP protocol schema. Do not infer sign-in state from error text.
const ACP_AUTH_REQUIRED = -32000;
const RPC_INVALID_PARAMS = -32602;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
// ACP does not order these updates against the session/new or session/set_model reply. They start no work.
const QUIET_UPDATES: ReadonlySet<string> = new Set(["available_commands_update", "current_mode_update",
  "config_option_update", "session_info_update", "usage_update"]);
const MAX_PERMISSION_OPTIONS = 32;
const MAX_PENDING = 1;
const MAX_INPUT_QUEUE_BYTES = 32 * 1024 * 1024;
const STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const;

export interface AgyMcpServer {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

type AgyPromptReply = { readonly stopReason: typeof STOP_REASONS[number]; readonly usage?: ObjectValue };
type AcpResult<T> = Result<T, AgyErrorCode>;
type AcpCommand =
  | { readonly kind: "initialize" }
  | { readonly kind: "session/new"; readonly cwd: string; readonly server: AgyMcpServer }
  | { readonly kind: "session/set_model"; readonly sessionId: string; readonly modelId: string }
  | { readonly kind: "session/prompt"; readonly sessionId: string; readonly prompt: readonly ObjectValue[] }
  | { readonly kind: "session/cancel"; readonly sessionId: string };

type AgyRequestKind = Exclude<AcpCommand["kind"], "session/cancel">;

/** Safe facts for the live check. Model names have a fixed form. */
export type AgyAcpFact =
  | { readonly kind: "step"; readonly step: AgyRequestKind }
  | { readonly kind: "models"; readonly listed: readonly string[] };

const listedModels = (reply: ObjectValue): readonly string[] => {
  const rows = object(reply.models)?.availableModels;
  if (!Array.isArray(rows)) return [];
  return (rows as readonly unknown[]).flatMap((row) => {
    const id = object(row)?.modelId;
    return typeof id === "string" && MODEL_ID.exec(id)?.[0] === id ? [id] : [];
  });
};

const commandParams = (command: AcpCommand): object => {
  switch (command.kind) {
    case "initialize": return { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
      clientInfo: { name: "Subswitch", version: SUBSWITCH_VERSION } };
    case "session/new": return { cwd: command.cwd, mcpServers: [command.server],
      _meta: { antigravity: { eagerMcpServers: [command.server.name] } } };
    case "session/set_model": return { sessionId: command.sessionId, modelId: command.modelId };
    case "session/prompt": return { sessionId: command.sessionId, prompt: command.prompt };
    case "session/cancel": return { sessionId: command.sessionId };
    default: {
      const invalid: never = command;
      return invalid;
    }
  }
};

const permissionOption = (choices: unknown, allow: boolean): { readonly id: string; readonly allowed: boolean } | undefined => {
  if (!Array.isArray(choices) || choices.length > MAX_PERMISSION_OPTIONS) return undefined;
  const ids = new Set<string>();
  let allowOnce: string | undefined;
  let rejectOnce: string | undefined;
  for (const choice of choices as readonly unknown[]) {
    const option = object(choice);
    if (typeof option?.optionId !== "string" || option.optionId.length === 0 || option.optionId.length > 256
      || ids.has(option.optionId)) return undefined;
    ids.add(option.optionId);
    if (option.kind === "allow_once" && allowOnce === undefined) allowOnce = option.optionId;
    if (option.kind === "reject_once" && rejectOnce === undefined) rejectOnce = option.optionId;
  }
  if (allow && allowOnce !== undefined) return { id: allowOnce, allowed: true };
  return rejectOnce === undefined ? undefined : { id: rejectOnce, allowed: false };
};

const promptReply = (reply: ObjectValue): AgyPromptReply | undefined => {
  const stopReason = STOP_REASONS.find((reason) => reason === reply.stopReason);
  const usage = object(reply.usage);
  return stopReason === undefined ? undefined : { stopReason, ...(usage === undefined ? {} : { usage }) };
};

export const createAgyAcp = (child: AgyProcess, deps: {
  readonly bridgeName: string;
  readonly admitPrompt?: () => boolean;
  /** Return only the tools of the current open request. */
  readonly tools: () => ReadonlySet<string> | undefined;
  readonly onUpdate: (update: ObjectValue) => void;
  /** The detail is safe for the user. It replaces the fixed text of the error. */
  readonly onFailure: (error: AgyErrorCode, detail?: string) => void;
  readonly onPermissionRejected: (toolCallId: string | undefined) => void;
  readonly onFact?: (fact: AgyAcpFact) => void;
}) => {
  type Pending = {
    readonly kind: AcpCommand["kind"];
    readonly finish: (result: AcpResult<ObjectValue>) => void;
  };
  const pending = new Map<number, Pending>();
  const line = Buffer.alloc(AGY_FIXED_LIMITS.maxAcpLineBytes);
  let lineLength = 0;
  let total = 0;
  let nextId = 0;
  let started = false;
  let prompting = false;
  let cancelSent = false;
  let sessionId: string | undefined;
  /** The session of an update that came before the session/new reply. */
  let earlySessionId: string | undefined;
  let modelSelected = false;
  let prompted = false;
  let model = "";
  let listed: readonly string[] = [];
  let failed: AgyErrorCode | undefined;

  const fail = (error: AgyErrorCode, stop = true, detail?: string): void => {
    if (failed !== undefined) return;
    failed = error;
    for (const call of pending.values()) call.finish(err(error));
    if (stop) child.killGroup();
    deps.onFailure(error, detail);
  };
  const failModel = (): void => fail("model_unavailable", true, agyModelUnavailable(model, listed));
  const write = (frame: object, refusal?: "permission_unanswerable"): boolean => {
    const wire = JSON.stringify(frame) + "\n";
    if (child.stdin.destroyed || !child.stdin.writable || Buffer.byteLength(wire) + child.stdin.writableLength > MAX_INPUT_QUEUE_BYTES) {
      fail(refusal ?? "acp_protocol");
      return false;
    }
    child.stdin.write(wire, (error) => { if (error) fail(refusal ?? "process_exited"); });
    return true;
  };
  const answerClient = (id: AgyRpcId, method: string, params: unknown): void => {
    if (method !== "session/request_permission") {
      write(rpcError(id, -32601, "Method not found"));
      return;
    }
    const request = object(params);
    const call = object(request?.toolCall);
    const name = agyToolName(call);
    const prefix = `mcp_${deps.bridgeName}_`;
    const tool = name?.startsWith(prefix) === true ? name.slice(prefix.length) : "";
    const allow = pending.get(nextId)?.kind === "session/prompt" && !cancelSent && sessionId !== undefined
      && request?.sessionId === sessionId && isAgyToolName(tool) && deps.tools()?.has(tool) === true;
    const option = permissionOption(request?.options, allow);
    if (option === undefined) {
      write(rpcResult(id, { outcome: { outcome: "cancelled" } }), "permission_unanswerable");
      fail("permission_unanswerable");
      return;
    }
    write(rpcResult(id, { outcome: { outcome: "selected", optionId: option.id } }));
    if (!option.allowed) {
      const toolCallId = call?.toolCallId;
      deps.onPermissionRejected(typeof toolCallId === "string" && toolCallId.length <= 256 ? toolCallId : undefined);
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
    if (prompted) deps.onUpdate(update);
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
      if (isAgyRpcId(frame.id)) answerClient(frame.id, frame.method, frame.params);
      else if (Object.hasOwn(frame, "id")) fail("acp_protocol");
      else if (frame.method === "session/update") receiveUpdate(object(frame.params));
      return;
    }
    const call = typeof frame.id === "number" ? pending.get(frame.id) : undefined;
    const error = object(frame.error);
    const result = object(frame.result);
    if (!call || Object.hasOwn(frame, "error") === Object.hasOwn(frame, "result")) { fail("acp_protocol"); return; }
    if (error && typeof error.code === "number" && Number.isSafeInteger(error.code)) {
      // Keep the peer error as the first cause when that error stops the child.
      if (call.kind === "session/set_model" && error.code === RPC_INVALID_PARAMS) failModel();
      else fail(error.code === ACP_AUTH_REQUIRED && call.kind !== "session/set_model" ? "agy_not_signed_in" : "agy_error");
    } else if (result && (call.kind !== "session/new" || acceptSession(result))) call.finish(ok(result));
    else fail("acp_protocol");
  };
  child.stdout.on("data", (chunk: unknown) => {
    if (failed !== undefined) return;
    if (!Buffer.isBuffer(chunk) || chunk.length > AGY_FIXED_LIMITS.maxAcpTurnBytes - total) { fail("acp_protocol"); return; }
    total += chunk.length;
    for (let start = 0; start < chunk.length && failed === undefined;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      if (end - start > line.length - lineLength) { fail("acp_protocol"); return; }
      chunk.copy(line, lineLength, start, end);
      lineLength += end - start;
      if (newline === -1) return;
      const frame = parseAgyRpc(line.subarray(0, lineLength));
      lineLength = 0;
      start = newline + 1;
      receive(frame);
    }
  });
  child.stdout.once("error", () => fail("acp_protocol"));
  child.stdout.once("end", () => { if (lineLength !== 0) fail("acp_protocol"); });
  void child.exited.then((exit) => fail(exit.ok ? "process_exited" : exit.error, false));
  void child.stderr.then((output) => { if (!output.ok) fail(output.error); });

  const request = (command: Exclude<AcpCommand, { kind: "session/cancel" }>, timeoutMs: number,
    timeoutError: "start_timeout" | "turn_timeout"): Promise<AcpResult<ObjectValue>> => {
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
      const timer = setTimeout(() => fail(timeoutError), timeoutMs);
      pending.set(id, { kind: command.kind, finish: (result) => {
        pending.delete(id);
        clearTimeout(timer);
        resolve(result);
      } });
      write({ jsonrpc: "2.0", id, method: command.kind, params: commandParams(command) });
    });
  };
  const malformed = (): AcpResult<never> => { fail("acp_protocol"); return err("acp_protocol"); };

  return {
    open: async ({ cwd, server, model: wanted, timeoutMs }: {
      readonly cwd: string; readonly server: AgyMcpServer; readonly model: string; readonly timeoutMs: number;
    }): Promise<AcpResult<void>> => {
      if (started) return err("conversation_busy");
      if (server.name !== deps.bridgeName || !isAgyBridgeName(server.name)) return err("controls_unavailable");
      started = true;
      model = wanted;
      const deadline = performance.now() + timeoutMs;
      const startRequest = (command: Exclude<AcpCommand, { kind: "session/cancel" }>) => {
        const remaining = deadline - performance.now();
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
      // An empty list proves nothing. Let agy decide.
      if (listed.length > 0 && !listed.includes(model)) { failModel(); return err("model_unavailable"); }
      const selected = await startRequest({ kind: "session/set_model", sessionId, modelId: model });
      if (!selected.ok) return selected;
      modelSelected = true;
      return ok(undefined);
    },
    prompt: async (prompt: readonly ObjectValue[], timeoutMs: number): Promise<AcpResult<AgyPromptReply>> => {
      if (failed !== undefined) return err(failed);
      if (sessionId === undefined || !modelSelected) return err("acp_protocol");
      if (prompting) return err("conversation_busy");
      total = lineLength;
      prompting = true;
      cancelSent = false;
      try {
        const result = await request({ kind: "session/prompt", sessionId, prompt }, timeoutMs, "turn_timeout");
        if (!result.ok) return result;
        const reply = promptReply(result.value);
        return reply === undefined ? malformed() : ok(reply);
      } finally { prompting = false; }
    },
    cancel: (): AcpResult<void> => {
      if (failed !== undefined) return err(failed);
      if (!prompting || cancelSent || sessionId === undefined) return ok(undefined);
      cancelSent = true;
      const command = { kind: "session/cancel", sessionId } as const;
      return write({ jsonrpc: "2.0", method: command.kind, params: commandParams(command) }) ? ok(undefined) : err("acp_protocol");
    },
  };
};

export type AgyAcp = ReturnType<typeof createAgyAcp>;
