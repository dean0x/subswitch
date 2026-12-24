import { randomBytes } from "node:crypto";
import type { AcpBridgeCall, AcpBridgeTurn } from "./acp-bridge.js";
import {
  ACP_TRAILING_TEXT_PREFACE, acpListGrew, extendAcpHistory, hashAcpHistory, onlyAcpText, prepareAcpRequest,
  readAcpEnvelope, readAcpHistory, renderAcpHistory, splitAcpRequest, type AcpHistoryKey, type AcpHistoryMessage,
  type AcpRequest, type AcpToolResult, type AcpToolUse,
} from "./acp-history.js";
import { createAcpFailures } from "./acp-failures.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import type { AcpClientError, AcpPermissionDecision } from "./acp-profile.js";
import { toolCallId, type McpToolResult } from "./acp-rpc.js";
import { ACP_TOKEN_BYTES, usageDelta, estimateUsage, readCounts, type AcpCounts, type AcpUsage, type AcpUsageSample } from "./acp-usage.js";
import { object, type ObjectValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { withReferenceText, type OfferedList } from "./tool-search.js";

const CANCEL_GRACE_MS = 5000;
const EVICTION_WAIT_MS = 5000;
const STOP_USAGE_WAIT_MS = 5000;
const SHUTDOWN_USAGE_WAIT_MS = 2500;
/** The longest wait for the parallel calls that the agent reported before the first one reached the bridge. */
const REPORTED_CALL_WAIT_MS = 2000;
const RECENT_IDS = 4096;
const BUFFER_BYTES = 64 * 1024;
const ZERO_COUNTS: AcpCounts = { inputTokens: 0, outputTokens: 0 };
export type AcpConversationError = AcpClientError | "busy" | "conversation_cap" | "document_unsupported" | "eviction_pending"
  | "forced_tool_choice" | "image_unsupported" | "invalid_request" | "late_tool_call" | "process_cap" | "prompt_too_large"
  | "result_not_used" | "start_failed" | "stop_sequences_unsupported" | "stream_idle" | "system_text_changed"
  | "too_many_tool_calls" | "tool_id_collision" | "tool_list_changed" | "tool_result_too_large" | "tool_results_mismatch";
type Outcome<E extends string, T = void> = Result<T, E | AcpConversationError>;
type Disarm = () => void;
type PromptEnd = { readonly stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
  readonly usage?: ObjectValue };

export interface AcpConversationReply<E extends string = never> {
  readonly signal: AbortSignal;
  /** The reply headers are out, so an error can not carry a status or `x-should-retry`. */
  readonly streamOpen?: () => boolean;
  readonly text: (delta: string) => void;
  /** This ends the HTTP reply. The ACP prompt remains open. */
  readonly tools: (calls: readonly AcpToolUse[]) => void;
  readonly begin?: (usage: AcpUsage) => void;
  readonly usage?: (usage: AcpUsage) => void;
  readonly end: (result: PromptEnd) => void;
  readonly fail: (error: E | AcpConversationError, detail?: string) => void;
}

export type AcpCarry = null | boolean | number | string | readonly AcpCarry[] | { readonly [key: string]: AcpCarry };

export type AcpSessionUsage = AcpUsage & { readonly cacheReadTokens?: number; readonly cacheWriteTokens?: number };
type UsageSample = AcpUsageSample & AcpSessionUsage;

export interface AcpSession<E extends string = never, H = never, C extends AcpCarry = never> {
  readonly bridgeName: string;
  readonly checkControls: (phase: "prompt" | "answer" | readonly string[]) => Promise<Outcome<E>>;
  /** A successful result confirms that the run has stopped. The session can still accept a new prompt. */
  readonly prompt: (text: string, timeoutMs: number | undefined) => Promise<Outcome<E, PromptEnd>>;
  readonly cancel: () => Outcome<E>;
  readonly revoke: () => void;
  /** Revoke the MCP binding and stop the process group. Settle after cleanup. */
  readonly stop: (inspectEvidence?: boolean) => Promise<void>;
  readonly hookEvidence?: () => H;
  readonly rotation?: { readonly due: () => boolean; readonly carry: () => C };
  readonly usage?: {
    readonly reply: (estimate: AcpUsage) => AcpUsage;
    /** Read the counts after the prompt ends, after the stop, or when the stop passes its bound. */
    readonly final: (estimate: AcpUsage) => AcpSessionUsage;
  };
}

interface StartContext<E extends string, C extends AcpCarry> {
  readonly carry?: C;
  readonly model: string;
  readonly conversationId: string;
  readonly maxTurnCalls: number;
  readonly signal: AbortSignal;
  readonly retainUntil: (released: Promise<void>) => void;
  readonly currentTurn: () => AcpBridgeTurn<E | AcpConversationError> | undefined;
  readonly admitPermission: (tool: string, callId: string | undefined) => AcpPermissionDecision;
  readonly permissionTools: () => ReadonlySet<string> | undefined;
  readonly onUpdate: (update: ObjectValue) => void;
  readonly onFailure: (error: E | AcpConversationError, detail?: string) => void;
  readonly onPermissionRejected: (toolCallId?: string, reason?: "late_tool_call") => void;
}

export interface AcpConversationDeps<E extends string = never, H = never, C extends AcpCarry = never> {
  readonly now?: () => number;
  readonly schedule?: (ms: number, call: () => void) => Disarm;
  /** Return 16 bytes in lowercase hex. */
  readonly randomToolId?: () => string;
  readonly start: (context: StartContext<E, C>) => Promise<AcpSubmitResult<E, AcpSession<E, H, C>>>;
  readonly onStart?: () => void;
  readonly admitResults?: (answers: readonly McpToolResult[]) => boolean;
  readonly admitTools?: (calls: readonly AcpToolUse[]) => boolean;
  readonly onCleanCancel?: () => void;
  /** The live check only: a bounded wait for the refusal of a blocked tool before the process stops. */
  readonly awaitRefusal?: () => Promise<void>;
  readonly report: (error: E | AcpConversationError) => void;
  readonly recordUsage?: (sample: UsageSample) => void;
}

type FailureDetail<E extends string> = { readonly error: E | AcpConversationError; readonly detail?: string };
export type AcpSubmitResult<E extends string = never, T = void> = ReturnType<typeof ok<T>>
  | (FailureDetail<E> & { readonly ok: false; readonly repeat?: true });

type PermissionContext = {
  readonly tool: string;
  readonly callId: string | undefined;
  readonly tools: ReadonlySet<string> | undefined;
  readonly held: readonly AcpToolUse[];
  readonly turn: object | undefined;
};
type LostResultsContext = {
  readonly suffix: Parameters<typeof readAcpHistory>[0];
  readonly lostIds: readonly string[];
  readonly matchedHeld: boolean;
  readonly hasForeign: boolean;
};

export interface AcpConversationPolicy<H, E extends string = never> {
  readonly maxTurnCalls: number;
  /** Return true if the report proves a held call ended. */
  readonly finalStatus: (update: ObjectValue, open: number, held: number) => boolean;
  readonly usageScope: "prompt" | "record_only";
  readonly reuseAfterCancel: boolean;
  readonly limitScope: "prompt" | "reply";
  readonly fullSlots: "refuse" | "release_oldest_held";
  readonly rotation: boolean;
  readonly usageSource: "engine" | "session";
  readonly unmatchedResults: "keep" | "end";
  readonly repeat: "non_stream" | "any";
  readonly rememberFailure: (error: E | AcpConversationError) => boolean;
  readonly keepStartFault: (error: E | AcpConversationError) => boolean;
  readonly classifyEnd: (end: PromptEnd, output: { readonly textBytes: number; readonly calls: number }) => Outcome<E, PromptEnd>;
  readonly lostResults: (context: LostResultsContext) => "refuse" | "restart";
  readonly admitPermission: (context: PermissionContext) => AcpPermissionDecision;
  readonly toolIdPrefix: string;
  readonly conversationIdPrefix: string;
  readonly resolveModel: (model: string, effort: unknown) => string;
  readonly bridgeTool: (call: ObjectValue | undefined, bridge: string) => string | undefined;
  readonly trackViolation?: (id: string | undefined, bridge: string | undefined, update: ObjectValue | undefined) => {
    readonly observe: (update: ObjectValue) => void;
    readonly report: (readHook: () => H | undefined) => void;
  };
}

export interface AcpConversationLimits {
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
  readonly call: AcpBridgeCall;
  readonly use: AcpToolUse;
  sent: boolean;
}

interface Segment {
  readonly key: AcpHistoryKey;
  readonly count: number;
  readonly parts: string[];
  bytes: number;
  inputBytes: number;
  readonly baseline: AcpCounts;
  maxBytes: number;
}

const scheduleTimer = (ms: number, call: () => void): Disarm => {
  const timer = setTimeout(call, ms);
  timer.unref();
  return () => { clearTimeout(timer); };
};

const keyWithAssistant = (key: AcpHistoryKey, text: string, calls: readonly AcpToolUse[] = []) =>
  extendAcpHistory(key, [{ role: "assistant", blocks: text === "" ? calls : [{ type: "text", text }, ...calls] }]);

const userText = (tail: readonly AcpHistoryMessage[]): string | undefined => {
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

const matchesAssistantCalls = (last: AcpHistoryMessage | undefined, tail: readonly AcpHistoryMessage[]): boolean => {
  const expected = last?.role === "assistant" ? last.blocks.flatMap((block) => block.type === "tool_use" ? [block.id] : []) : [];
  const remaining = new Set(expected);
  if (remaining.size !== expected.length) return false;
  for (const { blocks } of tail) {
    for (const item of blocks) {
      if (item.type === "tool_result" && !remaining.delete(item.tool_use_id)) return false;
    }
  }
  return remaining.size === 0;
};

const prepareResults = (entries: readonly Entry[], tail: readonly AcpHistoryMessage[], maxBytes: number,
  listed: ReadonlySet<string>): Outcome<never, readonly McpToolResult[]> => {
  if (!tail.some(({ role }) => role === "user")) return err("tool_results_mismatch");
  const results = new Map<string, AcpToolResult>();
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
  const extra = trailing.length === 0 ? undefined : `${ACP_TRAILING_TEXT_PREFACE}\n${trailing.join("\n")}`;
  if (extra !== undefined && Buffer.byteLength(extra) > maxBytes) return err("prompt_too_large");
  const answers = ordered.map(({ is_error, content }, i): McpToolResult => {
    const text = withReferenceText(content, listed);
    const items = typeof text === "string" ? [{ type: "text" as const, text }] : text;
    return { isError: is_error, content: extra !== undefined && i === ordered.length - 1 ? [...items, { type: "text", text: extra }] : items };
  });
  return answers.some((answer) => Buffer.byteLength(JSON.stringify(answer)) >= ACP_FIXED_LIMITS.maxToolResultBytes)
    ? err("tool_result_too_large") : ok(answers);
};

export const createAcpConversations = <E extends string, H = never, C extends AcpCarry = never>(
  limits: AcpConversationLimits, deps: AcpConversationDeps<E, H, C>, policy: AcpConversationPolicy<H, E>,
) => {
  type Reply = AcpConversationReply<E>;
  type Session = AcpSession<E, H, C>;
  type Failure = E | AcpConversationError;
  type TurnOutcome<T = void> = Outcome<E, T>;

  interface Turn {
    readonly mcp: AcpBridgeTurn<Failure>;
    readonly permissionTools: ReadonlySet<string>;
    readonly entries: Map<string, Entry>;
    readonly requests: Set<AcpBridgeCall["requestId"]>;
    /** The tool of each reported bridge call. */
    readonly bridgeCalls: Map<string, string>;
    /** Reported bridge calls that have no final status yet. */
    readonly openCalls: Set<string>;
    readonly keys: Set<AcpHistoryKey>;
    segment: Segment;
    buffer: string[];
    bufferedBytes: number;
    bufferedHiddenBytes: number;
    inputBytes: number;
    outputBytes: number;
    readonly maxBytes: number;
    latest?: AcpCounts;
    started: boolean;
    recorded: boolean;
    mcpSession?: object;
    silence?: Disarm;
    deadline?: Disarm;
  }

  type State =
    | { readonly type: "starting"; readonly reply: Reply }
    | { readonly type: "streaming"; readonly reply: Reply }
    | { readonly type: "collecting"; readonly reply: Reply; readonly until: number }
    | { readonly type: "preparing" | "releasing"; readonly reply: Reply }
    | { readonly type: "answering"; readonly reply: Reply; readonly key: AcpHistoryKey; readonly entries: readonly Entry[] }
    | { readonly type: "held"; readonly key: AcpHistoryKey; readonly since: number }
    | { readonly type: "idle"; readonly key: AcpHistoryKey; readonly since: number;
        readonly cancelled?: { readonly count: number; readonly assistant: AcpHistoryKey } }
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
    session?: Session;
    eviction?: Slot;
    launch?: Promise<void>;
    cleanup?: Promise<void>;
    retained?: Promise<void>;
    timer?: Disarm;
    unlisten?: Disarm;
    violation?: { readonly record: ReturnType<NonNullable<AcpConversationPolicy<H, E>["trackViolation"]>> | undefined };
  }

  type Event =
    | { readonly type: "request"; readonly body: AcpRequest; readonly reply: Reply;
        readonly tail: readonly AcpHistoryMessage[]; readonly key: AcpHistoryKey; readonly base: AcpHistoryKey;
        readonly deadlineAt: number | undefined }
    | { readonly type: "disconnect" | "window" | "idle_deadline" | "cancel_deadline" | "shutdown" }
    | { readonly type: "permission_rejected"; readonly id: string | undefined; readonly reason: "late_tool_call" | undefined }
    | { readonly type: "call" | "lost"; readonly turn: Turn; readonly call: AcpBridgeCall }
    | { readonly type: "update"; readonly update: ObjectValue }
    | { readonly type: "end"; readonly turn: Turn; readonly result: TurnOutcome<PromptEnd> }
    | { readonly type: "failure"; readonly error: Failure; readonly detail?: string | undefined };

  const replyOf = (state: State): Reply | undefined =>
    "reply" in state ? state.reply : undefined;
  const open = (state: State): boolean => state.type === "streaming" || state.type === "collecting";
  const active = (state: State): boolean => replyOf(state) !== undefined || state.type === "held"
    || (state.type === "closing" && state.reason === "cancel");

  const now = deps.now ?? (() => performance.now());
  const schedule = deps.schedule ?? scheduleTimer;
  const randomId = deps.randomToolId ?? (() => randomBytes(16).toString("hex"));
  const slots = new Set<Slot>();
  const liveIds = new Map<string, Slot>();
  const recentIds = new Set<string>();
  const lateFailures = createAcpFailures<Failure>(limits.maxConversations, now, policy.repeat);
  let startRetry: (FailureDetail<E> & { readonly at: number }) | undefined;
  let closed = false;
  let next = 0;

  const phase = (slot: Slot, state: State): void => {
    slot.timer?.();
    delete slot.timer;
    slot.state = state;
  };
  const clearReply = (slot: Slot): void => { slot.unlisten?.(); delete slot.unlisten; };
  const listen = (slot: Slot, reply: Reply): void => {
    const disconnect = () => { dispatch(slot, { type: "disconnect" }); };
    if (reply.signal.aborted) { disconnect(); return; }
    reply.signal.addEventListener("abort", disconnect, { once: true });
    slot.unlisten = () => { reply.signal.removeEventListener("abort", disconnect); };
  };
  const stopSilence = (turn: Turn): void => { turn.silence?.(); delete turn.silence; };
  const stopDeadline = (turn: Turn): void => { turn.deadline?.(); delete turn.deadline; };
  const stopTimers = (turn: Turn): void => { stopDeadline(turn); stopSilence(turn); };
  const armDeadline = (slot: Slot, turn: Turn, delay: number): void => {
    stopDeadline(turn);
    turn.deadline = schedule(delay, () => { dispatch(slot, { type: "failure", error: "turn_timeout" }); });
  };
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
    const next = readCounts(input);
    if (next !== undefined) turn.latest = next;
  };
  const usageFrom = (baseline: AcpCounts, turn: Turn): AcpUsage | undefined =>
    turn.latest === undefined ? undefined : usageDelta(baseline, turn.latest);
  const segmentUsage = (slot: Slot, turn: Turn): AcpUsage => {
    const estimate = estimateUsage(turn.segment.inputBytes, turn.segment.bytes);
    if (policy.usageSource === "session") return slot.session?.usage?.reply(estimate) ?? estimate;
    return (policy.usageScope === "prompt" ? usageFrom(turn.segment.baseline, turn) : undefined) ?? estimate;
  };
  const trackUsageCap = policy.usageSource === "session" || policy.usageScope === "prompt";
  const overUsageCap = (turn: Turn, usage: AcpUsage): boolean => policy.limitScope === "reply"
    ? usage.outputTokens >= turn.segment.maxBytes / ACP_TOKEN_BYTES
    : usage.outputTokens > turn.segment.maxBytes / ACP_TOKEN_BYTES
    || (usageFrom(ZERO_COUNTS, turn)?.outputTokens ?? 0) > turn.maxBytes / ACP_TOKEN_BYTES;
  const record = (slot: Slot, turn: Turn, outcome: UsageSample["outcome"], session?: Session): void => {
    if (!turn.started || turn.recorded) return;
    turn.recorded = true;
    const estimate = estimateUsage(turn.inputBytes, turn.outputBytes);
    const usage = policy.usageSource === "session" ? session?.usage?.final(estimate) : usageFrom(ZERO_COUNTS, turn);
    deps.recordUsage?.({ model: slot.model, ...(usage ?? estimate), outcome });
  };
  const stop = (slot: Slot, error?: Failure, cancel = true, replyError = true, detail?: string,
    outcome: UsageSample["outcome"] = error === undefined || error === "relay_shutting_down" ? "cancelled" : "error"): void => {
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
      if (policy.usageSource === "engine") record(slot, turn, error === "relay_shutting_down" ? "error" : outcome);
    }
    const reportPrevention = (): void => {
      if (slot.violation === undefined) return;
      slot.violation.record?.report(() => session?.hookEvidence?.());
      delete slot.violation;
    };
    const releaseSession = (): void => {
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
    };
    const stopFailed = (): void => { reportPrevention(); deps.report("process_exited"); };
    if (policy.usageSource === "session" && turn !== undefined && turn.started && !turn.recorded) {
      const waitMs = error === "relay_shutting_down" ? SHUTDOWN_USAGE_WAIT_MS : STOP_USAGE_WAIT_MS;
      slot.cleanup = new Promise<void>((resolve) => {
        let waiting = true;
        const finish = (): void => {
          if (!waiting) return;
          waiting = false;
          disarm();
          record(slot, turn, outcome, session);
          resolve();
        };
        const disarm = schedule(waitMs, finish);
        void Promise.resolve(stopped).then(() => { finish(); releaseSession(); }, () => { finish(); stopFailed(); });
      });
    } else slot.cleanup = Promise.resolve(stopped).then(releaseSession, stopFailed);
    if (error !== undefined) {
      const failure = { error, ...(detail === undefined ? {} : { detail }) };
      if (prior.type === "starting" && policy.keepStartFault(error)) {
        startRetry = { at: now() + ACP_FIXED_LIMITS.startRetryDelayMs, ...failure };
      }
      deps.report(error);
      const reply = replyError ? replyOf(prior) : undefined;
      if (turn !== undefined && reply !== undefined && (reply.streamOpen?.() === true || policy.rememberFailure(error))) {
        lateFailures.record(turn.segment.key, { toolDigest: slot.tools.digest, systemDigest: slot.systemDigest }, failure);
      }
      reply?.fail(error, detail);
    }
  };
  const refuse = (slot: Slot, error: Failure): TurnOutcome => { stop(slot, error, true, false); return err(error); };
  const idle = (slot: Slot, key: AcpHistoryKey, cancelled?: Extract<State, { type: "idle" }>["cancelled"]): void => {
    phase(slot, { type: "idle", key, since: now(), ...(cancelled === undefined ? {} : { cancelled }) });
    slot.timer = schedule(limits.conversationIdleMs, () => { dispatch(slot, { type: "idle_deadline" }); });
  };
  const silence = (slot: Slot, turn: Turn): void => {
    turn.silence?.();
    turn.silence = schedule(limits.streamIdleTimeoutMs, () => { dispatch(slot, { type: "failure", error: "stream_idle" }); });
  };
  const assistantKey = (turn: Turn, calls: readonly AcpToolUse[]) => {
    return keyWithAssistant(turn.segment.key, turn.segment.parts.join(""), calls);
  };
  const maxOutput = (slot: Slot, turn: Turn, reply?: Reply): void => {
    const usage = segmentUsage(slot, turn);
    if (policy.usageSource === "engine") record(slot, turn, "max_tokens");
    stop(slot, undefined, true, true, undefined, "max_tokens");
    reply?.usage?.(usage);
    reply?.end({ stopReason: "max_tokens" });
  };
  const chargeHidden = (slot: Slot, turn: Turn, size: number): boolean => {
    turn.segment.bytes += size;
    turn.outputBytes += size;
    if (turn.segment.bytes < turn.segment.maxBytes) return true;
    maxOutput(slot, turn, replyOf(slot.state));
    return false;
  };
  const pushText = (slot: Slot, turn: Turn, text: string): void => {
    if (text === "") return;
    const state = slot.state;
    if (state.type === "held" || state.type === "answering") {
      turn.bufferedBytes += Buffer.byteLength(text);
      if (turn.bufferedBytes > BUFFER_BYTES) { stop(slot, "acp_protocol"); return; }
      if (policy.limitScope === "prompt" && turn.outputBytes + turn.bufferedBytes > turn.maxBytes) { maxOutput(slot, turn, replyOf(state)); return; }
      turn.buffer.push(text);
    } else if (state.type === "streaming" || state.type === "collecting" || state.type === "releasing") {
      const raw = Buffer.from(text);
      const replyRemaining = turn.segment.maxBytes - turn.segment.bytes;
      const remaining = policy.limitScope === "reply" ? replyRemaining : Math.min(turn.maxBytes - turn.outputBytes, replyRemaining);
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
      if (slot.turn === turn && (size < raw.length || (policy.limitScope === "reply" && size === remaining))) {
        maxOutput(slot, turn, state.reply);
      }
    }
  };
  const violate = (slot: Slot, id: string | undefined, update?: ObjectValue): void => {
    if (slot.violation !== undefined || slot.state.type === "dead"
      || (slot.state.type === "closing" && slot.state.reason === "stop")) return;
    const record = policy.trackViolation?.(id, slot.session?.bridgeName, update);
    slot.violation = { record };
    if (update !== undefined) record?.observe(update);
    stop(slot, "builtin_tool_blocked");
  };
  const handleTool = (slot: Slot, turn: Turn | undefined, update: ObjectValue): void => {
    if (slot.violation !== undefined) { slot.violation.record?.observe(update); return; }
    const id = toolCallId(update.toolCallId);
    const bridge = slot.session?.bridgeName;
    if (id === undefined || bridge === undefined || turn === undefined) { violate(slot, id, update); return; }
    const tool = policy.bridgeTool(update, bridge);
    const known = turn.bridgeCalls.get(id);
    if (known !== undefined) {
      const omitted = update.sessionUpdate === "tool_call_update" && (update.name === undefined || update.name === null);
      if (!omitted && tool !== known) { violate(slot, id, update); return; }
    } else {
      if (!active(slot.state) || tool === undefined || !turn.permissionTools.has(tool)) { violate(slot, id, update); return; }
      if (turn.bridgeCalls.size >= policy.maxTurnCalls) { stop(slot, "too_many_tool_calls"); return; }
      turn.bridgeCalls.set(id, tool);
      turn.openCalls.add(id);
    }
    if (update.status === "completed" || update.status === "failed" || update.status === "cancelled") turn.openCalls.delete(id);
    if (policy.finalStatus(update, turn.openCalls.size, turn.entries.size)) stop(slot, "result_not_used");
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
      case "agent_thought_chunk": {
        if (policy.limitScope !== "reply") return;
        const block = object(update.content);
        if (block?.type !== "text" || typeof block.text !== "string") { stop(slot, "acp_protocol"); return; }
        const bytes = Buffer.byteLength(block.text);
        if (streaming) chargeHidden(slot, turn, bytes);
        else {
          turn.bufferedHiddenBytes += bytes;
          if (turn.bufferedHiddenBytes >= turn.maxBytes) turn.bufferedHiddenBytes = turn.maxBytes;
        }
        return;
      }
      case "usage_update": {
        readUsage(turn, update.usage ?? update);
        const reply = replyOf(slot.state);
        const usage = segmentUsage(slot, turn);
        if (trackUsageCap && (policy.limitScope !== "reply" || streaming) && overUsageCap(turn, usage)) maxOutput(slot, turn, reply);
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
  const hold = (slot: Slot, turn: Turn, call: AcpBridgeCall): TurnOutcome => {
    if (slot.turn !== turn) return err("late_tool_call");
    if (!open(slot.state)) {
      if (slot.state.type === "starting" || slot.state.type === "preparing") return err("conversation_busy");
      stop(slot, "late_tool_call");
      return err("late_tool_call");
    }
    if (!call.isOpen() || !turn.permissionTools.has(call.name) || turn.requests.has(call.requestId)
      || (turn.mcpSession !== undefined && turn.mcpSession !== call.session)) return err("tool_results_mismatch");
    if (turn.entries.size >= limits.maxHeldCalls || turn.requests.size >= policy.maxTurnCalls) {
      stop(slot, "too_many_tool_calls"); return err("too_many_tool_calls");
    }
    if (policy.limitScope === "reply" && !chargeHidden(slot, turn, Buffer.byteLength(JSON.stringify(call.input)))) {
      return err("result_not_used");
    }
    let id: string | undefined;
    for (let i = 0; i < 2; i++) {
      const hex = randomId();
      const candidate = policy.toolIdPrefix + hex;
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
  const attest = (slot: Slot, turn: Turn, check: Parameters<Session["checkControls"]>[0], next: () => void): void => {
    const session = slot.session;
    if (session === undefined) { stop(slot, "process_exited"); return; }
    const state = slot.state;
    const finish = (result: TurnOutcome): void => {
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
      phase(slot, { type: "held", key: key.value, since: now() });
      stopSilence(turn);
      if (policy.limitScope === "reply") stopDeadline(turn);
      clearReply(slot);
      reply.usage?.(segmentUsage(slot, turn));
      reply.tools(uses);
    });
  };
  const endTurn = (slot: Slot, turn: Turn, result: TurnOutcome<PromptEnd>): void => {
    if (slot.turn !== turn) return;
    if (!result.ok) {
      if (result.error === "builtin_tool_blocked") violate(slot, undefined);
      else stop(slot, result.error);
      return;
    }
    readUsage(turn, result.value.usage);
    const state = slot.state;
    if (state.type === "closing" && state.reason === "cancel") {
      if (policy.usageSource === "engine") record(slot, turn, "cancelled");
      const assistant = assistantKey(turn, []);
      if (!policy.reuseAfterCancel || result.value.stopReason !== "cancelled" || !assistant.ok) { stop(slot); return; }
      if (policy.usageSource === "session") record(slot, turn, "cancelled", slot.session);
      turn.segment.parts.length = 0;
      idle(slot, turn.segment.key, { count: turn.segment.count, assistant: assistant.value });
      deps.onCleanCancel?.();
      return;
    }
    if (turn.entries.size > 0 || state.type === "answering") { stop(slot, "result_not_used"); return; }
    const reply = replyOf(state);
    if (reply === undefined) return;
    const classified = policy.classifyEnd(result.value, { textBytes: turn.outputBytes, calls: turn.requests.size });
    if (!classified.ok) { stop(slot, classified.error); return; }
    const usage = segmentUsage(slot, turn);
    if (classified.value.stopReason === "max_tokens"
      || (policy.limitScope === "reply" && trackUsageCap && overUsageCap(turn, usage))) { maxOutput(slot, turn, reply); return; }
    stopTimers(turn);
    clearReply(slot);
    const key = assistantKey(turn, []);
    if (!key.ok || classified.value.stopReason === "cancelled") { stop(slot, "acp_protocol"); return; }
    turn.segment.parts.length = 0;
    idle(slot, key.value);
    const reason = classified.value.stopReason;
    record(slot, turn, reason === "max_turn_requests" ? "end_turn" : reason, slot.session);
    reply.usage?.(usage);
    reply.end({ stopReason: reason });
  };
  const makeTurn = (slot: Slot, body: AcpRequest, key: AcpHistoryKey): Turn => {
    const maxBytes = limits.maxRunOutputTokens * ACP_TOKEN_BYTES;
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
      maxBytes: Math.min(body.maxOutputTokens * ACP_TOKEN_BYTES, maxBytes) },
    buffer: [], bufferedBytes: 0, bufferedHiddenBytes: 0, inputBytes: 0, outputBytes: 0, maxBytes, started: false, recorded: false };
    slot.turn = turn;
    return turn;
  };
  const prompt = (slot: Slot, turn: Turn, reply: Reply, text: string, deadlineAt?: number): void => {
    const session = slot.session;
    if (session === undefined) { stop(slot, "process_exited"); return; }
    phase(slot, { type: "preparing", reply });
    const remaining = deadlineAt === undefined ? limits.requestTimeoutMs : deadlineAt - now();
    if (remaining <= 0) { stop(slot, "turn_timeout"); return; }
    armDeadline(slot, turn, remaining);
    attest(slot, turn, "prompt", () => {
      if (reply.signal.aborted) { stop(slot); return; }
      phase(slot, { type: "streaming", reply });
      turn.inputBytes = Buffer.byteLength(text);
      turn.segment.inputBytes = turn.inputBytes;
      turn.started = true;
      reply.begin?.(segmentUsage(slot, turn));
      silence(slot, turn);
      void session.prompt(text, policy.limitScope === "prompt" ? limits.requestTimeoutMs : undefined).then(
        (result) => dispatch(slot, { type: "end", turn, result }),
        () => { if (slot.turn === turn) dispatch(slot, { type: "failure", error: "acp_protocol" }); },
      );
    });
  };
  const checkResults = (slot: Slot, turn: Turn, body: AcpRequest, tail: readonly AcpHistoryMessage[]) => {
    const answers = prepareResults([...turn.entries.values()], tail, limits.maxPromptBytes, body.listed);
    const checked = answers.ok && deps.admitResults?.(answers.value) === false ? err("tool_results_mismatch" as const) : answers;
    if (!checked.ok) stop(slot, checked.error, true, false);
    return checked;
  };
  /** A session can not add a tool. Check the request as `admit` does, then the caller starts a new session with the full history. */
  const admitReplacement = (slot: Slot, body: AcpRequest, tail: readonly AcpHistoryMessage[]): TurnOutcome => {
    if (slot.systemDigest !== body.systemDigest) return refuse(slot, "system_text_changed");
    if (slot.state.type === "idle") return userText(tail) === undefined ? err("invalid_request") : ok(undefined);
    if (slot.turn === undefined) return refuse(slot, "result_not_used");
    const answers = checkResults(slot, slot.turn, body, tail);
    return answers.ok ? ok(undefined) : answers;
  };
  const oldest = (current: Iterable<Slot>, kind: "held" | "idle"): Slot | undefined => {
    let candidate: Slot | undefined;
    let since = Infinity;
    for (const slot of current) {
      if (slot.state.type !== kind || slot.state.since >= since) continue;
      candidate = slot;
      since = slot.state.since;
    }
    return candidate;
  };
  const waitForEviction = (slot: Slot, evict: Slot, ready: () => void): void => {
    slot.eviction = evict;
    const state = slot.state;
    const finish = (): void => {
      if (slot.state !== state || slot.eviction !== evict || evict.state.type !== "dead") return;
      delete slot.eviction;
      slot.timer?.();
      delete slot.timer;
      ready();
    };
    slot.timer = schedule(EVICTION_WAIT_MS, () => {
      if (slot.state === state) stop(slot, "eviction_pending");
    });
    stop(evict);
    void evict.cleanup?.then(() => {
      if (slot.state !== state) return;
      if (evict.retained === undefined) finish();
      else void evict.retained.then(finish, () => {});
    });
  };
  const admit = (slot: Slot, event: Extract<Event, { type: "request" }>): TurnOutcome => {
    const { body, reply, tail, key, base, deadlineAt } = event;
    const state = slot.state;
    if (state.type !== "held" && state.type !== "idle") return err("conversation_busy");
    if (slot.tools.digest !== body.toolDigest) return refuse(slot, "tool_list_changed");
    if (slot.systemDigest !== body.systemDigest) return refuse(slot, "system_text_changed");
    if (state.type === "idle") {
      let evict: Slot | undefined;
      if ([...slots].filter(({ state }) => active(state)).length >= limits.maxActivePrompts) {
        if (policy.fullSlots === "release_oldest_held") evict = oldest(slots, "held");
        if (evict === undefined) return err("busy");
      }
      const text = userText(tail);
      if (text === undefined) return err("invalid_request");
      if (Buffer.byteLength(text) > limits.maxPromptBytes) return err("prompt_too_large");
      const turn = makeTurn(slot, body, key);
      // After a clean cancel the last assistant can predate this conversation's
      // last user message. Its prefix can even be empty. Lock only the matched history.
      turn.keys.add(state.key);
      if (state.cancelled !== undefined) turn.keys.add(state.cancelled.assistant);
      if (evict === undefined) {
        prompt(slot, turn, reply, text);
        listen(slot, reply);
      } else {
        phase(slot, { type: "preparing", reply });
        waitForEviction(slot, evict, () => { prompt(slot, turn, reply, text); });
        listen(slot, reply);
      }
      return ok(undefined);
    }
    const turn = slot.turn;
    if (turn === undefined) return refuse(slot, "result_not_used");
    const entries = [...turn.entries.values()];
    const answers = checkResults(slot, turn, body, tail);
    if (!answers.ok) return answers;
    if (deadlineAt !== undefined) {
      const remaining = deadlineAt - now();
      if (remaining <= 0) return refuse(slot, "turn_timeout");
      armDeadline(slot, turn, remaining);
    }
    // No await separates admission from the consume step.
    releaseIds(turn);
    turn.keys.add(key);
    turn.keys.add(base);
    const inputBytes = Buffer.byteLength(JSON.stringify(answers.value));
    turn.inputBytes += inputBytes;
    turn.segment = { key, count: body.messages.length, parts: [], bytes: 0, inputBytes,
      baseline: turn.latest ?? ZERO_COUNTS, maxBytes: Math.min(body.maxOutputTokens * ACP_TOKEN_BYTES, turn.maxBytes) };
    phase(slot, { type: "answering", reply, key: base, entries });
    listen(slot, reply);
    reply.begin?.(segmentUsage(slot, turn));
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
      if (policy.limitScope === "reply") {
        const bytes = turn.bufferedHiddenBytes;
        turn.bufferedHiddenBytes = 0;
        if (!chargeHidden(slot, turn, bytes)) return;
      }
      for (const text of buffered) { if (slot.turn !== turn) break; pushText(slot, turn, text); }
    });
    return ok(undefined);
  };

  function dispatch(slot: Slot, event: Event): TurnOutcome {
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
      case "permission_rejected":
        if (event.reason === undefined) violate(slot, event.id);
        else stop(slot, event.reason);
        break;
      case "failure": stop(slot, event.error, true, true, event.detail); break;
      case "shutdown": stop(slot, "relay_shutting_down"); break;
      default: { const unreachable: never = event; return unreachable; }
    }
    return ok(undefined);
  }

  const admitPermission = (slot: Slot, tool: string, callId: string | undefined): AcpPermissionDecision => {
    const turn = slot.turn;
    const state = slot.state;
    const tools = open(state) ? turn?.permissionTools : undefined;
    const entries = state.type === "answering" ? state.entries : turn?.entries.values() ?? [];
    const held = [...entries].filter(({ call }) => call.isOpen()).map(({ use }) => use);
    return policy.admitPermission({ tool, callId, tools, held, turn });
  };

  const start = (slot: Slot, body: AcpRequest, key: AcpHistoryKey, text: string, reply: Reply,
    { evict, previous, deadlineAt }: { readonly evict: Slot | undefined; readonly previous: Session | undefined;
      readonly deadlineAt: number | undefined }): void => {
    slots.add(slot);
    const turn = makeTurn(slot, body, key);
    if (deadlineAt !== undefined) armDeadline(slot, turn, Math.max(0, deadlineAt - now()));
    const launch = async (): Promise<void> => {
      if (slot.state.type !== "starting") return;
      if (deadlineAt !== undefined && now() >= deadlineAt) { stop(slot, "turn_timeout"); return; }
      const carry = previous?.rotation?.carry();
      const context: StartContext<E, C> = { model: slot.model, conversationId: slot.id, signal: slot.startup.signal,
        ...(carry === undefined ? {} : { carry }),
        retainUntil: (released) => { slot.retained = released; }, maxTurnCalls: policy.maxTurnCalls,
        currentTurn: () => slot.turn?.mcp, admitPermission: (tool, callId) => admitPermission(slot, tool, callId),
        permissionTools: () => open(slot.state) ? slot.turn?.permissionTools : undefined,
        onUpdate: (update) => { dispatch(slot, { type: "update", update }); },
        onFailure: (error, detail) => { dispatch(slot, { type: "failure", error, detail }); },
        onPermissionRejected: (id, reason) => { dispatch(slot, { type: "permission_rejected", id, reason }); } };
      const result = await deps.start(context);
      if (!result.ok) { dispatch(slot, { type: "failure", error: result.error, detail: result.detail }); return; }
      if (slot.state.type !== "starting") { await result.value.stop(); return; }
      slot.session = result.value;
      prompt(slot, turn, reply, text, deadlineAt);
    };
    const run = (): void => {
      slot.launch = Promise.resolve().then(launch).catch(() => { stop(slot, "start_failed"); });
    };
    const armStart = (): void => {
      slot.timer = schedule(limits.startTimeoutMs, () => {
        stop(slot, slot.eviction === undefined ? "start_timeout" : "eviction_pending");
      });
    };
    if (evict !== undefined && policy.fullSlots === "release_oldest_held") {
      waitForEviction(slot, evict, () => { armStart(); run(); });
      listen(slot, reply);
    } else {
      if (evict !== undefined) {
        slot.eviction = evict;
        stop(evict, undefined, false);
      }
      armStart();
      listen(slot, reply);
      if (evict === undefined) run();
      else void evict.cleanup?.then(() => {
        if (slot.state.type !== "starting") return;
        if (evict.state.type !== "dead") { stop(slot, "eviction_pending"); return; }
        delete slot.eviction;
        run();
      });
    }
    deps.onStart?.();
  };

  const submit = (canonicalModel: string, input: unknown, reply: Reply): AcpSubmitResult<E> => {
    if (closed) return err("relay_shutting_down");
    if (reply.signal.aborted) return err("conversation_busy");
    const envelope = readAcpEnvelope(input);
    if (!envelope.ok) return envelope;
    // A session keeps the wire model chosen at startup. Key it by that same ID.
    const model = policy.resolveModel(canonicalModel, envelope.value.output_config?.effort);
    const { prefix, suffix, resultIds, hasResults } = splitAcpRequest(envelope.value.messages, policy.toolIdPrefix);
    const lostIds = resultIds.filter((id) => !liveIds.has(id));
    const prior = readAcpHistory(prefix);
    const priorKey = prior.ok ? hashAcpHistory(model, prior.value) : prior;
    const late = lateFailures.find(envelope.value, priorKey, suffix);
    if (late !== undefined) return { ok: false, ...late, repeat: true };
    if (priorKey.ok && [...slots].some(({ state, turn }) => (state.type === "answering" && state.key === priorKey.value)
      || (state.type === "starting" && turn?.keys.has(priorKey.value)))) {
      return err("conversation_busy");
    }
    const matches = [...slots].filter(({ state }) => (state.type === "held" || state.type === "idle") && priorKey.ok && state.key === priorKey.value);
    const held = matches.find(({ state }) => state.type === "held");
    const deadlineAt = held !== undefined && policy.limitScope === "reply" ? now() + limits.requestTimeoutMs : undefined;
    if (matches.length > 1) {
      const error = policy.unmatchedResults === "end" && (hasResults || held !== undefined) ? "tool_results_mismatch"
        : resultIds.length > 0 ? "result_not_used" : "conversation_busy";
      for (const slot of matches) stop(slot, error, true, false);
      return err(error);
    }
    const hasForeign = resultIds.some((id) => {
      const owner = liveIds.get(id);
      return owner !== undefined && owner !== held;
    });
    const lostTail = policy.unmatchedResults === "end" && held === undefined ? readAcpHistory(suffix) : undefined;
    if (lostTail !== undefined && prior.ok) {
      const mismatch = hasForeign || (lostTail.ok ? !matchesAssistantCalls(prior.value.at(-1), lostTail.value)
        : hasResults && lostTail.error === "invalid_request");
      if (mismatch) {
        const match = matches[0];
        return match === undefined ? err("tool_results_mismatch") : refuse(match, "tool_results_mismatch");
      }
    }
    if (lostIds.length > 0 || hasForeign) {
      if (policy.unmatchedResults === "end" && held !== undefined) return refuse(held, "tool_results_mismatch");
      const decision = policy.lostResults({ suffix, lostIds, matchedHeld: held !== undefined, hasForeign });
      if (decision !== "restart" || hasForeign || held !== undefined) {
        if (held !== undefined) stop(held, "result_not_used", true, false);
        return err("result_not_used");
      }
    }
    if (!priorKey.ok) return err(priorKey.error);
    if (held !== undefined && !hasResults) {
      return policy.unmatchedResults === "end" ? refuse(held, "tool_results_mismatch") : err("conversation_busy");
    }
    const parsed = prepareAcpRequest(envelope.value);
    if (!parsed.ok) return held === undefined ? parsed : refuse(held, "tool_results_mismatch");
    const body = parsed.value;
    const tail = lostTail ?? readAcpHistory(suffix);
    if (!tail.ok) {
      if (held !== undefined) return refuse(held, tail.error === "invalid_request" ? "tool_results_mismatch" : tail.error);
      return tail;
    }
    const key = extendAcpHistory(priorKey.value, tail.value);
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
        const resumeKey = hashAcpHistory(model, history.slice(0, count));
        if (!resumeKey.ok || resumeKey.value !== state.key) continue;
        let offset = count;
        const first = history[count];
        const raw = body.messages[count];
        if (first?.role === "assistant" && raw !== undefined) {
          if (!onlyAcpText(raw)) continue;
          const text = first.blocks.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
          const rendered = keyWithAssistant(state.key, text);
          if (!rendered.ok || rendered.value !== assistant) continue;
          offset++;
        }
        if (history.length <= offset || !body.messages.slice(offset).every((message) => message.role === "user" && onlyAcpText(message))) continue;
        const rest = history.slice(offset);
        if (matched !== undefined) { stop(matched); stop(slot); return err("conversation_busy"); }
        matched = slot;
        newTail = rest;
      }
    }
    let replaced: Slot | undefined;
    if (matched !== undefined && (matched.state.type === "held" || !hasResults)) {
      const due = policy.rotation && matched.state.type === "held" && matched.session?.rotation?.due() === true;
      if (!due && !acpListGrew(matched.tools, body)) {
        return dispatch(matched, { type: "request", body, reply, tail: newTail, key: key.value, base: priorKey.value, deadlineAt });
      }
      const admitted = admitReplacement(matched, body, newTail);
      if (!admitted.ok) return admitted;
      replaced = matched;
    }
    if (!history.some(({ role }) => role === "user")) return err("invalid_request");
    if (startRetry !== undefined && now() < startRetry.at) {
      const { error, detail } = startRetry;
      return { ok: false, error, ...(detail === undefined ? {} : { detail }) };
    }
    // The replaced session ends before the new one starts. It gives its place under each cap to the new one.
    const current = [...slots].filter((slot) => slot !== replaced);
    // A replacement and its closing process share one process slot and one conversation slot until cleanup ends.
    const live = current.filter(({ state, eviction }) => state.type !== "dead"
      && (state.type !== "starting" || eviction === undefined || eviction.state.type === "dead"));
    let evict = replaced;
    if (policy.fullSlots === "release_oldest_held" && evict === undefined) {
      if (current.filter(({ state }) => active(state)).length >= limits.maxActivePrompts) evict = oldest(live, "held");
      if (evict === undefined && (live.length >= limits.maxConversations || live.length >= limits.maxLiveProcesses)) {
        evict = oldest(live, "idle");
      }
    }
    if (policy.fullSlots === "refuse" && evict === undefined && live.length >= limits.maxLiveProcesses) {
      for (const slot of live) {
        if (slot.state.type !== "idle") continue;
        if (evict?.state.type !== "idle" || slot.state.since < evict.state.since) evict = slot;
      }
      if (evict === undefined) return err("process_cap");
    }
    const exclude = policy.fullSlots === "release_oldest_held" ? evict : undefined;
    const liveCount = live.filter((slot) => slot !== exclude).length;
    if (policy.fullSlots === "release_oldest_held" && liveCount >= limits.maxLiveProcesses) return err("process_cap");
    if (current.filter((slot) => slot !== exclude && active(slot.state)).length >= limits.maxActivePrompts) return err("busy");
    if (liveCount >= limits.maxConversations) return err("conversation_cap");
    for (const slot of current) if (slot.state.type === "dead") slots.delete(slot);
    const text = renderAcpHistory(body.systemText, history, limits.maxPromptBytes, body.listed);
    // This request can never pass. A held process must not wait for its result.
    if (!text.ok) return replaced?.state.type === "held" ? refuse(replaced, text.error) : text;
    if (replaced !== undefined && deadlineAt !== undefined && now() >= deadlineAt) return refuse(replaced, "turn_timeout");
    if (next >= Number.MAX_SAFE_INTEGER) return err("conversation_cap");
    const slot: Slot = { id: `${policy.conversationIdPrefix}${++next}`, model, tools: { names: new Set(body.tools.map(({ name }) => name)), digest: body.toolDigest },
      systemDigest: body.systemDigest, startup: new AbortController(), state: { type: "starting", reply } };
    start(slot, body, key.value, text.value, reply, { evict, previous: policy.rotation ? replaced?.session : undefined, deadlineAt });
    if (replaced !== undefined) slot.turn?.keys.add(priorKey.value);
    return ok(undefined);
  };
  /** End the held run that this body answers. A route calls it for a request that it refuses before the submit. */
  const endHeldBy = (input: unknown): void => {
    const envelope = readAcpEnvelope(input);
    if (!envelope.ok) return;
    for (const id of splitAcpRequest(envelope.value.messages, policy.toolIdPrefix).resultIds) {
      const slot = liveIds.get(id);
      if (slot?.state.type === "held") stop(slot);
    }
  };
  return { submit, endHeldBy, close: async (): Promise<void> => {
    closed = true;
    for (const slot of slots) dispatch(slot, { type: "shutdown" });
    await Promise.all([...slots].map(({ cleanup }) => cleanup));
    slots.clear();
  } };
};
