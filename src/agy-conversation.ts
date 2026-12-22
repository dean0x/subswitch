import { randomBytes } from "node:crypto";
import { agyBridgeTool, agyToolName, toolCallId, trackAgyViolation, type AgyHookEvidence, type AgyPrevention } from "./agy-controls.js";
import type { AgyErrorCode } from "./agy-errors.js";
import {
  AGY_TOOL_ID_PREFIX, AGY_TRAILING_TEXT_PREFACE, agyListGrew, extendAgyHistory, hashAgyHistory, onlyAgyText, prepareAgyRequest,
  readAgyEnvelope, readAgyHistory, renderAgyHistory, splitAgyRequest, type AgyHistoryKey, type AgyHistoryMessage,
  type AgyEnvelope, type AgyRequest, type AgyToolResult, type AgyToolUse,
} from "./agy-history.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import type { AgyMcpCall, AgyMcpToolResult, AgyMcpTurn } from "./agy-mcp.js";
import { AGY_TOKEN_BYTES, agyUsageDelta, estimateAgyUsage, readAgyCounts, type AgyCounts, type AgyUsage, type AgyUsageSample } from "./agy-usage.js";
import { resolveGeminiEffort } from "./gemini-models.js";
import { object, type ObjectValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { withReferenceText, type OfferedList } from "./tool-search.js";

const CANCEL_GRACE_MS = 5000;
/** The longest wait for the parallel calls that agy reported before the first one reached the bridge. */
const REPORTED_CALL_WAIT_MS = 2000;
const RECENT_IDS = 4096;
/** Claude Code sends a request again, without a stream, after an error in an open stream. */
const REPEAT_MS = 60_000;
const BUFFER_BYTES = 64 * 1024;
/** agy reports the tokens of each prompt apart. The counts of a turn start at zero. */
const ZERO_COUNTS: AgyCounts = { inputTokens: 0, outputTokens: 0 };
type Outcome<T = void> = Result<T, AgyErrorCode>;
type Disarm = () => void;
type PromptEnd = { readonly stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
  readonly usage?: ObjectValue };

export interface AgyConversationReply {
  readonly signal: AbortSignal;
  /** The reply headers are out, so an error can not carry a status or `x-should-retry`. */
  readonly streamOpen?: () => boolean;
  readonly text: (delta: string) => void;
  /** This ends the HTTP reply. The ACP prompt remains open. */
  readonly tools: (calls: readonly AgyToolUse[]) => void;
  readonly begin?: (usage: AgyUsage) => void;
  readonly usage?: (usage: AgyUsage) => void;
  readonly end: (result: PromptEnd) => void;
  readonly fail: (error: AgyErrorCode, detail?: string) => void;
}

export interface AgySession {
  readonly bridgeName: string;
  readonly checkControls: (phase: "prompt" | "answer" | readonly string[]) => Promise<Outcome>;
  readonly prompt: (text: string, timeoutMs: number) => Promise<Outcome<PromptEnd>>;
  readonly cancel: () => Outcome;
  readonly revoke: () => void;
  /** Revoke the MCP binding and stop the process group. Settle after cleanup. */
  readonly stop: (inspectEvidence?: boolean) => Promise<void>;
  readonly hookEvidence?: () => AgyHookEvidence;
}

interface StartContext {
  readonly model: string;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly retainUntil: (released: Promise<void>) => void;
  readonly currentTurn: () => AgyMcpTurn | undefined;
  readonly permissionTools: () => ReadonlySet<string> | undefined;
  readonly onUpdate: (update: ObjectValue) => void;
  readonly onFailure: (error: AgyErrorCode, detail?: string) => void;
  readonly onPermissionRejected: (toolCallId?: string) => void;
}

export interface AgyConversationDeps {
  readonly now?: () => number;
  readonly schedule?: (ms: number, call: () => void) => Disarm;
  /** Return 16 bytes in lowercase hex. */
  readonly randomToolId?: () => string;
  readonly start: (context: StartContext) => Promise<Outcome<AgySession>>;
  readonly onStart?: () => void;
  readonly admitResults?: (answers: readonly AgyMcpToolResult[]) => boolean;
  readonly admitTools?: (calls: readonly AgyToolUse[]) => boolean;
  readonly onCleanCancel?: () => void;
  /** The live check only: a bounded wait for the refusal of a blocked tool before the process stops. */
  readonly awaitRefusal?: () => Promise<void>;
  readonly report: (error: AgyErrorCode) => void;
  readonly reportPrevention?: (result: AgyPrevention, hook: AgyHookEvidence, searchWeb: boolean) => void;
  readonly recordUsage?: (sample: AgyUsageSample) => void;
}

interface Limits {
  readonly maxConversations: number;
  readonly maxLiveProcesses: number;
  readonly maxActivePrompts: number;
  readonly maxHeldCalls: number;
  readonly conversationIdleMs: number;
  readonly toolCallWindowMs: number;
  readonly startTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly maxPromptBytes: number;
  readonly maxRunOutputTokens: number;
}

interface Entry {
  readonly call: AgyMcpCall;
  readonly use: AgyToolUse;
  sent: boolean;
}

interface Segment {
  readonly key: AgyHistoryKey;
  readonly count: number;
  readonly parts: string[];
  bytes: number;
  inputBytes: number;
  readonly baseline: AgyCounts;
  maxBytes: number;
}

interface Turn {
  readonly mcp: AgyMcpTurn;
  readonly permissionTools: ReadonlySet<string>;
  readonly entries: Map<string, Entry>;
  readonly requests: Set<AgyMcpCall["requestId"]>;
  /** The tool of each reported bridge call. */
  readonly bridgeCalls: Map<string, string>;
  /** Reported bridge calls that have no final status yet. */
  readonly openCalls: Set<string>;
  readonly keys: Set<AgyHistoryKey>;
  segment: Segment;
  buffer: string[];
  bufferedBytes: number;
  inputBytes: number;
  outputBytes: number;
  readonly maxBytes: number;
  latest?: AgyCounts;
  started: boolean;
  recorded: boolean;
  mcpSession?: object;
  silence?: Disarm;
  deadline?: Disarm;
}

type State =
  | { readonly type: "starting"; readonly reply: AgyConversationReply }
  | { readonly type: "streaming"; readonly reply: AgyConversationReply }
  | { readonly type: "collecting"; readonly reply: AgyConversationReply; readonly until: number }
  | { readonly type: "preparing" | "releasing"; readonly reply: AgyConversationReply }
  | { readonly type: "answering"; readonly reply: AgyConversationReply; readonly key: AgyHistoryKey; readonly entries: readonly Entry[] }
  | { readonly type: "held"; readonly key: AgyHistoryKey }
  | { readonly type: "idle"; readonly key: AgyHistoryKey; readonly since: number;
      readonly cancelled?: { readonly count: number; readonly assistant: AgyHistoryKey } }
  | { readonly type: "closing"; readonly reason: "cancel" | "stop" }
  | { readonly type: "dead" };

interface Slot {
  readonly id: string;
  readonly model: string;
  readonly tools: OfferedList;
  readonly systemDigest: string;
  readonly startup: AbortController;
  state: State;
  turn?: Turn;
  session?: AgySession;
  eviction?: Slot;
  launch?: Promise<void>;
  cleanup?: Promise<void>;
  retained?: Promise<void>;
  timer?: Disarm;
  unlisten?: Disarm;
  violation?: ReturnType<typeof trackAgyViolation>;
}

type Event =
  | { readonly type: "request"; readonly body: AgyRequest; readonly reply: AgyConversationReply;
      readonly tail: readonly AgyHistoryMessage[]; readonly key: AgyHistoryKey; readonly base: AgyHistoryKey }
  | { readonly type: "disconnect" | "window" | "idle_deadline" | "cancel_deadline" | "shutdown" }
  | { readonly type: "permission_rejected"; readonly id: string | undefined }
  | { readonly type: "call" | "lost"; readonly turn: Turn; readonly call: AgyMcpCall }
  | { readonly type: "update"; readonly update: ObjectValue }
  | { readonly type: "end"; readonly turn: Turn; readonly result: Outcome<PromptEnd> }
  | { readonly type: "failure"; readonly error: AgyErrorCode; readonly detail?: string | undefined };

const replyOf = (state: State): AgyConversationReply | undefined =>
  "reply" in state ? state.reply : undefined;
const open = (state: State): boolean => state.type === "streaming" || state.type === "collecting";
const active = (state: State): boolean => replyOf(state) !== undefined || state.type === "held"
  || (state.type === "closing" && state.reason === "cancel");
const scheduleTimer = (ms: number, call: () => void): Disarm => {
  const timer = setTimeout(call, ms);
  timer.unref();
  return () => { clearTimeout(timer); };
};

const keyWithAssistant = (key: AgyHistoryKey, text: string, calls: readonly AgyToolUse[] = []) =>
  extendAgyHistory(key, [{ role: "assistant", blocks: text === "" ? calls : [{ type: "text", text }, ...calls] }]);

const userText = (tail: readonly AgyHistoryMessage[]): string | undefined => {
  if (!tail.some(({ role }) => role === "user")) return undefined;
  const parts: string[] = [];
  for (const { role, blocks } of tail) {
    if (role === "assistant") return undefined;
    for (const item of blocks) {
      if (item.type !== "text") return undefined;
      parts.push(item.text);
    }
  }
  return parts.join("\n");
};

const prepareResults = (entries: readonly Entry[], tail: readonly AgyHistoryMessage[], maxBytes: number,
  listed: ReadonlySet<string>): Outcome<readonly AgyMcpToolResult[]> => {
  if (!tail.some(({ role }) => role === "user")) return err("tool_results_mismatch");
  const results = new Map<string, AgyToolResult>();
  const trailing: string[] = [];
  for (const { blocks } of tail) {
    for (const item of blocks) {
      if (item.type === "text") trailing.push(item.text);
      else if (item.type === "tool_result") {
        // Claude Code sends parallel results in the order in which the tools end.
        if (trailing.length > 0 || results.has(item.tool_use_id)) return err("tool_results_mismatch");
        results.set(item.tool_use_id, item);
      } else return err("tool_results_mismatch");
    }
  }
  const ordered = entries.flatMap(({ use }) => results.get(use.id) ?? []);
  if (ordered.length !== entries.length || results.size !== entries.length) return err("tool_results_mismatch");
  if (entries.some(({ sent, call }) => !sent || !call.isOpen())) return err("result_not_used");
  const extra = trailing.length === 0 ? undefined : `${AGY_TRAILING_TEXT_PREFACE}\n${trailing.join("\n")}`;
  if (extra !== undefined && Buffer.byteLength(extra) > maxBytes) return err("prompt_too_large");
  const answers = ordered.map(({ is_error, content }, i): AgyMcpToolResult => {
    const text = withReferenceText(content, listed);
    const items = typeof text === "string" ? [{ type: "text" as const, text }] : text;
    return { isError: is_error, content: extra !== undefined && i === ordered.length - 1 ? [...items, { type: "text", text: extra }] : items };
  });
  return answers.some((answer) => Buffer.byteLength(JSON.stringify(answer)) >= AGY_FIXED_LIMITS.maxToolResultBytes)
    ? err("tool_result_too_large") : ok(answers);
};

export const createAgyConversations = (limits: Limits, deps: AgyConversationDeps) => {
  const now = deps.now ?? (() => performance.now());
  const schedule = deps.schedule ?? scheduleTimer;
  const randomId = deps.randomToolId ?? (() => randomBytes(16).toString("hex"));
  const slots = new Set<Slot>();
  const liveIds = new Map<string, Slot>();
  const recentIds = new Set<string>();
  /** The errors that went out in an open stream, by request. The oldest is first. */
  const lateFailures = new Map<string, { readonly until: number; readonly error: AgyErrorCode }>();
  let startRetry: { readonly at: number; readonly error: AgyErrorCode } | undefined;
  let closed = false;
  let next = 0;

  const requestKey = (key: AgyHistoryKey, { toolDigest, systemDigest }: Pick<AgyRequest, "toolDigest" | "systemDigest">): string =>
    `${key} ${toolDigest} ${systemDigest}`;
  const recordLate = (slot: Slot, turn: Turn, error: AgyErrorCode): void => {
    const key = requestKey(turn.segment.key, { toolDigest: slot.tools.digest, systemDigest: slot.systemDigest });
    lateFailures.delete(key);
    lateFailures.set(key, { until: now() + REPEAT_MS, error });
    if (lateFailures.size <= limits.maxConversations) return;
    const oldest = lateFailures.keys().next().value;
    if (oldest !== undefined) lateFailures.delete(oldest);
  };
  const phase = (slot: Slot, state: State): void => {
    slot.timer?.();
    delete slot.timer;
    slot.state = state;
  };
  const clearReply = (slot: Slot): void => { slot.unlisten?.(); delete slot.unlisten; };
  const listen = (slot: Slot, reply: AgyConversationReply): void => {
    const disconnect = () => { dispatch(slot, { type: "disconnect" }); };
    if (reply.signal.aborted) { disconnect(); return; }
    reply.signal.addEventListener("abort", disconnect, { once: true });
    slot.unlisten = () => { reply.signal.removeEventListener("abort", disconnect); };
  };
  const stopSilence = (turn: Turn): void => { turn.silence?.(); delete turn.silence; };
  const stopTimers = (turn: Turn): void => { turn.deadline?.(); delete turn.deadline; stopSilence(turn); };
  const releaseIds = (turn: Turn): void => {
    for (const id of turn.entries.keys()) {
      liveIds.delete(id);
      recentIds.add(id);
      if (recentIds.size > RECENT_IDS) {
        const oldest = recentIds.values().next().value;
        if (oldest !== undefined) recentIds.delete(oldest);
      }
    }
    turn.entries.clear();
  };
  const readUsage = (turn: Turn, input: unknown): void => {
    const next = readAgyCounts(input);
    if (next !== undefined) turn.latest = next;
  };
  const usageFrom = (baseline: AgyCounts, turn: Turn): AgyUsage | undefined =>
    turn.latest === undefined ? undefined : agyUsageDelta(baseline, turn.latest);
  const segmentUsage = (turn: Turn): AgyUsage =>
    usageFrom(turn.segment.baseline, turn) ?? estimateAgyUsage(turn.segment.inputBytes, turn.segment.bytes);
  const overUsageCap = (turn: Turn, usage: AgyUsage): boolean =>
    usage.outputTokens > turn.segment.maxBytes / AGY_TOKEN_BYTES
    || (usageFrom(ZERO_COUNTS, turn)?.outputTokens ?? 0) > turn.maxBytes / AGY_TOKEN_BYTES;
  const record = (slot: Slot, turn: Turn, outcome: AgyUsageSample["outcome"]): void => {
    if (!turn.started || turn.recorded) return;
    turn.recorded = true;
    const usage = usageFrom(ZERO_COUNTS, turn) ?? estimateAgyUsage(turn.inputBytes, turn.outputBytes);
    deps.recordUsage?.({ model: slot.model, ...usage, outcome });
  };
  const stop = (slot: Slot, error?: AgyErrorCode, cancel = true, replyError = true, detail?: string): void => {
    if (slot.state.type === "dead" || (slot.state.type === "closing" && slot.state.reason === "stop")) return;
    const prior = slot.state;
    phase(slot, { type: "closing", reason: "stop" });
    clearReply(slot);
    const turn = slot.turn;
    delete slot.turn;
    const session = slot.session;
    if (error === "relay_shutting_down") session?.revoke();
    const refusal = slot.violation === undefined || session === undefined ? undefined : deps.awaitRefusal;
    if (refusal !== undefined) session?.revoke();
    else if (cancel && active(prior) && prior.type !== "closing") session?.cancel();
    slot.startup.abort();
    const stopSession = () => session === undefined ? slot.launch : session.stop(slot.violation !== undefined);
    const stopped = refusal === undefined ? stopSession() : refusal().then(stopSession, stopSession);
    if (turn !== undefined) {
      stopTimers(turn);
      releaseIds(turn);
      record(slot, turn, error === undefined ? "cancelled" : "error");
    }
    const reportPrevention = (): void => {
      if (slot.violation === undefined) return;
      deps.reportPrevention?.(slot.violation.result(), session?.hookEvidence?.() ?? "evidence_unavailable", slot.violation.searchWeb);
      delete slot.violation;
    };
    slot.cleanup = Promise.resolve(stopped).then(() => {
      reportPrevention();
      delete slot.session;
      delete slot.eviction;
      const release = () => {
        delete slot.retained;
        phase(slot, { type: "dead" });
      };
      // A group can outlive the child exit and its bounded cleanup.
      if (slot.retained === undefined) release();
      else void slot.retained.then(release, () => { deps.report("process_exited"); });
    }, () => { reportPrevention(); deps.report("process_exited"); });
    if (error !== undefined) {
      // A different model can still start at once.
      if (prior.type === "starting" && error !== "relay_shutting_down" && error !== "model_unavailable") {
        startRetry = { at: now() + AGY_FIXED_LIMITS.startRetryDelayMs, error };
      }
      deps.report(error);
      const reply = replyError ? replyOf(prior) : undefined;
      if (turn !== undefined && reply?.streamOpen?.() === true) recordLate(slot, turn, error);
      reply?.fail(error, detail);
    }
  };
  const refuse = (slot: Slot, error: AgyErrorCode): Outcome => { stop(slot, error, true, false); return err(error); };
  const idle = (slot: Slot, key: AgyHistoryKey, cancelled?: Extract<State, { type: "idle" }>["cancelled"]): void => {
    phase(slot, { type: "idle", key, since: now(), ...(cancelled === undefined ? {} : { cancelled }) });
    slot.timer = schedule(limits.conversationIdleMs, () => { dispatch(slot, { type: "idle_deadline" }); });
  };
  const silence = (slot: Slot, turn: Turn): void => {
    turn.silence?.();
    turn.silence = schedule(limits.streamIdleTimeoutMs, () => { dispatch(slot, { type: "failure", error: "stream_idle" }); });
  };
  const assistantKey = (turn: Turn, calls: readonly AgyToolUse[]) => {
    return keyWithAssistant(turn.segment.key, turn.segment.parts.join(""), calls);
  };
  const maxOutput = (slot: Slot, turn: Turn, reply?: AgyConversationReply): void => {
    const usage = segmentUsage(turn);
    record(slot, turn, "max_tokens");
    stop(slot);
    reply?.usage?.(usage);
    reply?.end({ stopReason: "max_tokens" });
  };
  const pushText = (slot: Slot, turn: Turn, text: string): void => {
    if (text === "") return;
    const state = slot.state;
    if (state.type === "held" || state.type === "answering") {
      turn.bufferedBytes += Buffer.byteLength(text);
      if (turn.bufferedBytes > BUFFER_BYTES) { stop(slot, "acp_protocol"); return; }
      if (turn.outputBytes + turn.bufferedBytes > turn.maxBytes) { maxOutput(slot, turn, replyOf(state)); return; }
      turn.buffer.push(text);
    } else if (state.type === "streaming" || state.type === "collecting" || state.type === "releasing") {
      const raw = Buffer.from(text);
      const remaining = Math.min(turn.maxBytes - turn.outputBytes, turn.segment.maxBytes - turn.segment.bytes);
      let size = Math.min(raw.length, remaining);
      // Do not split a UTF-8 code point at the limit.
      for (let i = 0; i < 3 && size > 0 && size < raw.length && ((raw[size] ?? 0) & 0xc0) === 0x80; i++) size--;
      if (size > 0) {
        const visible = size === raw.length ? text : raw.toString("utf8", 0, size);
        turn.segment.bytes += size;
        turn.outputBytes += size;
        turn.segment.parts.push(visible);
        state.reply.text(visible);
      }
      if (size < raw.length && slot.turn === turn) maxOutput(slot, turn, state.reply);
    }
  };
  const violate = (slot: Slot, id: string | undefined, update?: ObjectValue): void => {
    if (slot.violation !== undefined || slot.state.type === "dead"
      || (slot.state.type === "closing" && slot.state.reason === "stop")) return;
    const violation = trackAgyViolation(id, slot.session?.bridgeName, id !== undefined && agyToolName(update) === "search_web");
    slot.violation = violation;
    if (update !== undefined) violation.observe(update);
    stop(slot, "builtin_tool_blocked");
  };
  const handleTool = (slot: Slot, turn: Turn | undefined, update: ObjectValue): void => {
    if (slot.violation !== undefined) { slot.violation.observe(update); return; }
    const id = toolCallId(update.toolCallId);
    const bridge = slot.session?.bridgeName;
    if (id === undefined || bridge === undefined || turn === undefined) { violate(slot, id, update); return; }
    const tool = agyBridgeTool(update, bridge);
    const known = turn.bridgeCalls.get(id);
    if (known !== undefined) {
      const omitted = update.sessionUpdate === "tool_call_update" && (update.name === undefined || update.name === null);
      if (!omitted && tool !== known) { violate(slot, id, update); return; }
    } else {
      if (!active(slot.state) || tool === undefined || !turn.permissionTools.has(tool)) { violate(slot, id, update); return; }
      if (turn.bridgeCalls.size >= 4 * limits.maxHeldCalls) { stop(slot, "too_many_tool_calls"); return; }
      turn.bridgeCalls.set(id, tool);
      turn.openCalls.add(id);
    }
    if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") turn.openCalls.delete(id);
    // agy also reports "failed" for a tool result with an error and for arguments that it refuses. The turn goes on then.
    // Fewer open reports than held calls prove that a held call ended.
    if (turn.openCalls.size < turn.entries.size && (update.status === "failed" || update.status === "cancelled")) stop(slot, "result_not_used");
  };
  const handleUpdate = (slot: Slot, update: ObjectValue): void => {
    const turn = slot.turn;
    const streaming = open(slot.state) || slot.state.type === "releasing";
    const receiving = streaming || slot.state.type === "held" || slot.state.type === "answering";
    if (turn !== undefined && streaming) silence(slot, turn);
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      handleTool(slot, turn, update);
      return;
    }
    if (turn === undefined || !receiving) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const block = object(update.content);
        if (block?.type !== "text" || typeof block.text !== "string") { stop(slot, "acp_protocol"); return; }
        pushText(slot, turn, block.text);
        return;
      }
      case "usage_update": {
        readUsage(turn, update.usage ?? update);
        const reply = replyOf(slot.state);
        const usage = segmentUsage(turn);
        if (overUsageCap(turn, usage)) maxOutput(slot, turn, reply);
        else reply?.usage?.(usage);
        return;
      }
      default: return;
    }
  };
  const openWindow = (slot: Slot): void => {
    slot.timer?.();
    slot.timer = schedule(limits.toolCallWindowMs, () => { dispatch(slot, { type: "window" }); });
  };
  const hold = (slot: Slot, turn: Turn, call: AgyMcpCall): Outcome => {
    if (slot.turn !== turn) return err("late_tool_call");
    if (!open(slot.state)) {
      if (slot.state.type === "starting" || slot.state.type === "preparing") return err("conversation_busy");
      stop(slot, "late_tool_call");
      return err("late_tool_call");
    }
    if (!call.isOpen() || !turn.permissionTools.has(call.name) || turn.requests.has(call.requestId)
      || (turn.mcpSession !== undefined && turn.mcpSession !== call.session)) return err("tool_results_mismatch");
    if (turn.entries.size >= limits.maxHeldCalls || turn.requests.size >= 4 * limits.maxHeldCalls) {
      stop(slot, "too_many_tool_calls"); return err("too_many_tool_calls");
    }
    let id: string | undefined;
    for (let i = 0; i < 2; i++) {
      const hex = randomId();
      const candidate = AGY_TOOL_ID_PREFIX + hex;
      if (/^[0-9a-f]{32}$/u.test(hex) && !liveIds.has(candidate) && !recentIds.has(candidate)) { id = candidate; break; }
    }
    if (id === undefined) { stop(slot, "tool_id_collision"); return err("tool_id_collision"); }
    turn.mcpSession = call.session;
    turn.requests.add(call.requestId);
    turn.entries.set(id, { call, use: { type: "tool_use", id, name: call.name, input: call.input }, sent: false });
    liveIds.set(id, slot);
    if (slot.state.type === "streaming") {
      phase(slot, { type: "collecting", reply: slot.state.reply, until: now() + REPORTED_CALL_WAIT_MS });
      openWindow(slot);
    }
    return ok(undefined);
  };
  const attest = (slot: Slot, turn: Turn, check: Parameters<AgySession["checkControls"]>[0], next: () => void): void => {
    const session = slot.session;
    if (session === undefined) { stop(slot, "process_exited"); return; }
    const state = slot.state;
    const finish = (result: Outcome): void => {
      if (slot.turn !== turn || slot.state !== state) return;
      if (!result.ok) {
        if (result.error === "builtin_tool_blocked") violate(slot, undefined);
        else stop(slot, result.error);
        return;
      }
      next();
    };
    void session.checkControls(check).then(finish, () => { finish(err("controls_unavailable")); });
  };
  const closeWindow = (slot: Slot, turn: Turn): void => {
    if (slot.state.type !== "collecting") return;
    const entries = [...turn.entries.values()];
    // Each reported call still needs its hook and its permission before it reaches the bridge.
    if (turn.openCalls.size > entries.length && now() < slot.state.until) { openWindow(slot); return; }
    if (entries.length === 0 || entries.some((entry) => entry.sent || !entry.call.isOpen())) { stop(slot, "result_not_used"); return; }
    const uses = entries.map(({ use }) => use);
    if (deps.admitTools?.(uses) === false) { stop(slot, "tool_results_mismatch"); return; }
    const reply = slot.state.reply;
    phase(slot, { type: "releasing", reply });
    attest(slot, turn, uses.map(({ name }) => name), () => {
      if (entries.some(({ call }) => !call.isOpen())) { stop(slot, "result_not_used"); return; }
      const key = assistantKey(turn, uses);
      if (!key.ok) { stop(slot, "acp_protocol"); return; }
      for (const entry of entries) entry.sent = true;
      phase(slot, { type: "held", key: key.value });
      stopSilence(turn);
      clearReply(slot);
      reply.usage?.(segmentUsage(turn));
      reply.tools(uses);
    });
  };
  const endTurn = (slot: Slot, turn: Turn, result: Outcome<PromptEnd>): void => {
    if (slot.turn !== turn) return;
    if (!result.ok) {
      if (result.error === "builtin_tool_blocked") violate(slot, undefined);
      else stop(slot, result.error);
      return;
    }
    readUsage(turn, result.value.usage);
    const state = slot.state;
    if (state.type === "closing" && state.reason === "cancel") {
      record(slot, turn, "cancelled");
      const assistant = assistantKey(turn, []);
      if (result.value.stopReason !== "cancelled" || !assistant.ok) { stop(slot); return; }
      turn.segment.parts.length = 0;
      idle(slot, turn.segment.key, { count: turn.segment.count, assistant: assistant.value });
      deps.onCleanCancel?.();
      return;
    }
    if (turn.entries.size > 0 || state.type === "answering") { stop(slot, "result_not_used"); return; }
    const reply = replyOf(state);
    if (reply === undefined) return;
    const usage = segmentUsage(turn);
    // agy reports the counts of a turn at its end, with the thought tokens. They can not cut a complete reply.
    if (result.value.stopReason === "max_tokens") { maxOutput(slot, turn, reply); return; }
    stopTimers(turn);
    clearReply(slot);
    const key = assistantKey(turn, []);
    if (!key.ok || result.value.stopReason === "cancelled") { stop(slot, "acp_protocol"); return; }
    turn.segment.parts.length = 0;
    idle(slot, key.value);
    const reason = result.value.stopReason;
    record(slot, turn, reason === "max_turn_requests" ? "end_turn" : reason);
    reply.usage?.(usage);
    reply.end({ stopReason: reason });
  };
  const makeTurn = (slot: Slot, body: AgyRequest, key: AgyHistoryKey): Turn => {
    const maxBytes = limits.maxRunOutputTokens * AGY_TOKEN_BYTES;
    const turn: Turn = { mcp: {
      tools: body.tools,
      callWindow: () => slot.turn !== turn ? "closed" : (slot.state.type === "starting" || slot.state.type === "preparing")
        ? "not_started" : open(slot.state) ? "open" : "closed",
      hold: (call) => dispatch(slot, { type: "call", turn, call }),
      lost: (call) => { dispatch(slot, { type: "lost", turn, call }); },
      fail: (error) => { dispatch(slot, { type: "failure", error }); },
    }, permissionTools: new Set(body.tools.map(({ name }) => name)), entries: new Map(), requests: new Set(), bridgeCalls: new Map(), openCalls: new Set(),
    keys: new Set([key]),
    segment: { key, count: body.messages.length, parts: [], bytes: 0, inputBytes: 0, baseline: ZERO_COUNTS,
      maxBytes: Math.min(body.maxOutputTokens * AGY_TOKEN_BYTES, maxBytes) },
    buffer: [], bufferedBytes: 0, inputBytes: 0, outputBytes: 0, maxBytes, started: false, recorded: false };
    slot.turn = turn;
    return turn;
  };
  const prompt = (slot: Slot, turn: Turn, reply: AgyConversationReply, text: string): void => {
    const session = slot.session;
    if (session === undefined) { stop(slot, "process_exited"); return; }
    phase(slot, { type: "preparing", reply });
    turn.deadline = schedule(limits.requestTimeoutMs, () => { dispatch(slot, { type: "failure", error: "turn_timeout" }); });
    attest(slot, turn, "prompt", () => {
      if (reply.signal.aborted) { stop(slot); return; }
      phase(slot, { type: "streaming", reply });
      turn.inputBytes = Buffer.byteLength(text);
      turn.segment.inputBytes = turn.inputBytes;
      turn.started = true;
      reply.begin?.(segmentUsage(turn));
      silence(slot, turn);
      void session.prompt(text, limits.requestTimeoutMs).then(
        (result) => dispatch(slot, { type: "end", turn, result }),
        () => { if (slot.turn === turn) dispatch(slot, { type: "failure", error: "acp_protocol" }); },
      );
    });
  };
  const checkResults = (slot: Slot, turn: Turn, body: AgyRequest, tail: readonly AgyHistoryMessage[]) => {
    const answers = prepareResults([...turn.entries.values()], tail, limits.maxPromptBytes, body.listed);
    const checked = answers.ok && deps.admitResults?.(answers.value) === false ? err("tool_results_mismatch" as const) : answers;
    if (!checked.ok) stop(slot, checked.error, true, false);
    return checked;
  };
  /** A session can not add a tool. Check the request as `admit` does, then the caller starts a new session with the full history. */
  const admitReplacement = (slot: Slot, body: AgyRequest, tail: readonly AgyHistoryMessage[]): Outcome => {
    if (slot.systemDigest !== body.systemDigest) return refuse(slot, "system_text_changed");
    if (slot.state.type === "idle") return userText(tail) === undefined ? err("invalid_request") : ok(undefined);
    if (slot.turn === undefined) return refuse(slot, "result_not_used");
    const answers = checkResults(slot, slot.turn, body, tail);
    return answers.ok ? ok(undefined) : answers;
  };
  const admit = (slot: Slot, event: Extract<Event, { type: "request" }>): Outcome => {
    const { body, reply, tail, key, base } = event;
    const state = slot.state;
    if (state.type !== "held" && state.type !== "idle") return err("conversation_busy");
    if (slot.tools.digest !== body.toolDigest) return refuse(slot, "tool_list_changed");
    if (slot.systemDigest !== body.systemDigest) return refuse(slot, "system_text_changed");
    if (state.type === "idle") {
      if ([...slots].filter(({ state }) => active(state)).length >= limits.maxActivePrompts) return err("busy");
      const text = userText(tail);
      if (text === undefined) return err("invalid_request");
      if (Buffer.byteLength(text) > limits.maxPromptBytes) return err("prompt_too_large");
      const turn = makeTurn(slot, body, key);
      // After a clean cancel the last assistant can predate this conversation's
      // last user message. Its prefix can even be empty. Lock only the matched history.
      turn.keys.add(state.key);
      if (state.cancelled !== undefined) turn.keys.add(state.cancelled.assistant);
      prompt(slot, turn, reply, text);
      listen(slot, reply);
      return ok(undefined);
    }
    const turn = slot.turn;
    if (turn === undefined) return refuse(slot, "result_not_used");
    const entries = [...turn.entries.values()];
    const answers = checkResults(slot, turn, body, tail);
    if (!answers.ok) return answers;
    // No await separates admission from the consume step.
    releaseIds(turn);
    turn.keys.add(key);
    turn.keys.add(base);
    const inputBytes = Buffer.byteLength(JSON.stringify(answers.value));
    turn.inputBytes += inputBytes;
    turn.segment = { key, count: body.messages.length, parts: [], bytes: 0, inputBytes,
      baseline: turn.latest ?? ZERO_COUNTS, maxBytes: Math.min(body.maxOutputTokens * AGY_TOKEN_BYTES, turn.maxBytes) };
    phase(slot, { type: "answering", reply, key: base, entries });
    listen(slot, reply);
    reply.begin?.(segmentUsage(turn));
    attest(slot, turn, "answer", () => {
      phase(slot, { type: "streaming", reply });
      silence(slot, turn);
      for (const [index, entry] of entries.entries()) {
        const answer = answers.value[index];
        if (answer === undefined || !entry.call.answer(answer)) { stop(slot, "process_exited"); return; }
      }
      const buffered = turn.buffer;
      turn.buffer = [];
      turn.bufferedBytes = 0;
      for (const text of buffered) { if (slot.turn !== turn) break; pushText(slot, turn, text); }
    });
    return ok(undefined);
  };

  function dispatch(slot: Slot, event: Event): Outcome {
    const turn = slot.turn;
    switch (event.type) {
      case "request": return admit(slot, event);
      case "disconnect":
        if (slot.state.type === "starting" || slot.state.type === "preparing" || slot.state.type === "releasing"
          || slot.state.type === "answering") stop(slot);
        else if (open(slot.state) && turn !== undefined) {
          if (turn.entries.size > 0) { stop(slot); break; }
          clearReply(slot);
          stopTimers(turn);
          phase(slot, { type: "closing", reason: "cancel" });
          if (slot.session?.cancel().ok !== true) { stop(slot); break; }
          slot.timer = schedule(CANCEL_GRACE_MS, () => { dispatch(slot, { type: "cancel_deadline" }); });
        }
        break;
      case "call": return hold(slot, event.turn, event.call);
      case "lost":
        if (turn === event.turn) {
          const entries = slot.state.type === "answering" ? slot.state.entries : turn.entries.values();
          for (const { call } of entries) if (call === event.call) { stop(slot, "result_not_used"); break; }
        }
        break;
      case "update": handleUpdate(slot, event.update); break;
      case "end": endTurn(slot, event.turn, event.result); break;
      case "window": if (turn !== undefined) closeWindow(slot, turn); break;
      case "idle_deadline": if (slot.state.type === "idle") stop(slot, undefined, false); break;
      case "cancel_deadline": if (slot.state.type === "closing" && slot.state.reason === "cancel") stop(slot); break;
      case "permission_rejected": violate(slot, event.id); break;
      case "failure": stop(slot, event.error, true, true, event.detail); break;
      case "shutdown": stop(slot, "relay_shutting_down"); break;
      default: { const unreachable: never = event; return unreachable; }
    }
    return ok(undefined);
  }

  const start = (slot: Slot, body: AgyRequest, key: AgyHistoryKey, text: string, reply: AgyConversationReply, evict?: Slot): void => {
    if (evict !== undefined) slot.eviction = evict;
    slots.add(slot);
    const turn = makeTurn(slot, body, key);
    if (evict !== undefined) stop(evict, undefined, false);
    const launch = async (): Promise<void> => {
      if (slot.state.type !== "starting") return;
      const context: StartContext = { model: slot.model, conversationId: slot.id, signal: slot.startup.signal,
        retainUntil: (released) => { slot.retained = released; },
        currentTurn: () => slot.turn?.mcp, permissionTools: () => open(slot.state) ? slot.turn?.permissionTools : undefined,
        onUpdate: (update) => { dispatch(slot, { type: "update", update }); },
        onFailure: (error, detail) => { dispatch(slot, { type: "failure", error, detail }); },
        onPermissionRejected: (id) => { dispatch(slot, { type: "permission_rejected", id }); } };
      const result = await deps.start(context);
      if (!result.ok) { dispatch(slot, { type: "failure", error: result.error }); return; }
      if (slot.state.type !== "starting") { await result.value.stop(); return; }
      slot.session = result.value;
      prompt(slot, turn, reply, text);
    };
    const run = (): void => {
      slot.launch = Promise.resolve().then(launch).catch(() => { stop(slot, "start_failed"); });
    };
    slot.timer = schedule(limits.startTimeoutMs, () => {
      stop(slot, slot.eviction === undefined ? "start_timeout" : "eviction_pending");
    });
    listen(slot, reply);
    if (evict === undefined) run();
    else void evict.cleanup?.then(() => {
      if (slot.state.type !== "starting") return;
      if (evict.state.type !== "dead") { stop(slot, "eviction_pending"); return; }
      delete slot.eviction;
      run();
    });
    deps.onStart?.();
  };

  /** Give the first error to the repeat of a request. A new agy process would do the same work again. */
  const lateFailure = (data: AgyEnvelope, prior: Result<AgyHistoryKey, AgyErrorCode>, suffix: Parameters<typeof readAgyHistory>[0]): AgyErrorCode | undefined => {
    if (lateFailures.size === 0 || !prior.ok) return undefined;
    const body = prepareAgyRequest(data);
    const tail = readAgyHistory(suffix);
    const key = tail.ok ? extendAgyHistory(prior.value, tail.value) : tail;
    if (!body.ok || !key.ok) return undefined;
    const id = requestKey(key.value, body.value);
    // A new stream request asks for the work again, so the old error is not its answer.
    if (data.stream === true) { lateFailures.delete(id); return undefined; }
    const late = lateFailures.get(id);
    return late !== undefined && now() < late.until ? late.error : undefined;
  };

  const submit = (canonicalModel: string, input: unknown, reply: AgyConversationReply): Outcome => {
    if (closed) return err("relay_shutting_down");
    if (reply.signal.aborted) return err("conversation_busy");
    const envelope = readAgyEnvelope(input);
    if (!envelope.ok) return envelope;
    // A session keeps the wire model chosen at startup. Key it by that same ID.
    const { id: model } = resolveGeminiEffort(canonicalModel, envelope.value.output_config?.effort);
    const { prefix, suffix, resultIds, hasResults } = splitAgyRequest(envelope.value.messages);
    const orphan = resultIds.some((id) => liveIds.get(id)?.state.type !== "held");
    const prior = readAgyHistory(prefix);
    const priorKey = prior.ok ? hashAgyHistory(model, prior.value) : prior;
    const late = lateFailure(envelope.value, priorKey, suffix);
    if (late !== undefined) return err(late);
    if (priorKey.ok && [...slots].some(({ state, turn }) => (state.type === "answering" && state.key === priorKey.value)
      || (state.type === "starting" && turn?.keys.has(priorKey.value)))) {
      return err("conversation_busy");
    }
    const matches = [...slots].filter(({ state }) => (state.type === "held" || state.type === "idle") && priorKey.ok && state.key === priorKey.value);
    const held = matches.find(({ state }) => state.type === "held");
    if (matches.length > 1) {
      const error = resultIds.length > 0 ? "result_not_used" : "conversation_busy";
      for (const slot of matches) stop(slot, error, true, false);
      return err(error);
    }
    if (orphan || resultIds.some((id) => held === undefined || liveIds.get(id) !== held)) {
      if (held !== undefined) stop(held, "result_not_used", true, false);
      return err("result_not_used");
    }
    if (!priorKey.ok) return err(priorKey.error);
    if (held !== undefined && !hasResults) return err("conversation_busy");
    const parsed = prepareAgyRequest(envelope.value);
    if (!parsed.ok) return held === undefined ? parsed : refuse(held, "tool_results_mismatch");
    const body = parsed.value;
    const tail = readAgyHistory(suffix);
    if (!tail.ok) {
      if (held !== undefined) return refuse(held, tail.error === "invalid_request" ? "tool_results_mismatch" : tail.error);
      return tail;
    }
    const key = extendAgyHistory(priorKey.value, tail.value);
    if (!key.ok) return key;
    const retry = [...slots].some((slot) => active(slot.state)
      && (slot.turn?.keys.has(key.value) || slot.turn?.keys.has(priorKey.value)));
    if (retry) return err("conversation_busy");
    const history = [...(prior.ok ? prior.value : []), ...tail.value];
    let matched = matches[0];
    let newTail = tail.value;
    if (matched === undefined && !hasResults) {
      for (const slot of slots) {
        const { state } = slot;
        if (state.type !== "idle" || state.cancelled === undefined || history.length <= state.cancelled.count) continue;
        const { count, assistant } = state.cancelled;
        const resumeKey = hashAgyHistory(model, history.slice(0, count));
        if (!resumeKey.ok || resumeKey.value !== state.key) continue;
        let offset = count;
        const first = history[count];
        const raw = body.messages[count];
        if (first?.role === "assistant" && raw !== undefined) {
          if (!onlyAgyText(raw)) continue;
          const text = first.blocks.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
          const rendered = keyWithAssistant(state.key, text);
          if (!rendered.ok || rendered.value !== assistant) continue;
          offset++;
        }
        if (history.length <= offset || !body.messages.slice(offset).every((message) => message.role === "user" && onlyAgyText(message))) continue;
        const rest = history.slice(offset);
        if (matched !== undefined) { stop(matched); stop(slot); return err("conversation_busy"); }
        matched = slot;
        newTail = rest;
      }
    }
    let replaced: Slot | undefined;
    if (matched !== undefined && (matched.state.type === "held" || !hasResults)) {
      if (!agyListGrew(matched.tools, body)) {
        return dispatch(matched, { type: "request", body, reply, tail: newTail, key: key.value, base: priorKey.value });
      }
      const admitted = admitReplacement(matched, body, newTail);
      if (!admitted.ok) return admitted;
      replaced = matched;
    }
    if (!history.some(({ role }) => role === "user")) return err("invalid_request");
    if (startRetry !== undefined && now() < startRetry.at) return err(startRetry.error);
    // The replaced session ends before the new one starts. It gives its place under each cap to the new one.
    const current = [...slots].filter((slot) => slot !== replaced);
    // A replacement and its closing process share one process slot and one conversation slot until cleanup ends.
    const live = current.filter(({ state, eviction }) => state.type !== "dead"
      && (eviction === undefined || eviction.state.type === "dead"));
    let evict = replaced;
    if (evict === undefined && live.length >= limits.maxLiveProcesses) {
      for (const slot of live) {
        if (slot.state.type !== "idle") continue;
        if (evict?.state.type !== "idle" || slot.state.since < evict.state.since) evict = slot;
      }
      if (evict === undefined) return err("process_cap");
    }
    if (current.filter(({ state }) => active(state)).length >= limits.maxActivePrompts) return err("busy");
    if (live.length >= limits.maxConversations) return err("conversation_cap");
    for (const slot of current) if (slot.state.type === "dead") slots.delete(slot);
    const text = renderAgyHistory(body.systemText, history, limits.maxPromptBytes, body.listed);
    // This request can never pass. A held process must not wait for its result.
    if (!text.ok) return replaced?.state.type === "held" ? refuse(replaced, text.error) : text;
    if (next >= Number.MAX_SAFE_INTEGER) return err("conversation_cap");
    const slot: Slot = { id: `agy-${++next}`, model, tools: { names: new Set(body.tools.map(({ name }) => name)), digest: body.toolDigest },
      systemDigest: body.systemDigest, startup: new AbortController(), state: { type: "starting", reply } };
    start(slot, body, key.value, text.value, reply, evict);
    if (replaced !== undefined) slot.turn?.keys.add(priorKey.value);
    return ok(undefined);
  };
  return { submit, close: async (): Promise<void> => {
    closed = true;
    for (const slot of slots) dispatch(slot, { type: "shutdown" });
    await Promise.all([...slots].map(({ cleanup }) => cleanup));
    slots.clear();
  } };
};
