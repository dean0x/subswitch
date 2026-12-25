import { randomBytes } from "node:crypto";
import type { AcpBridgeCall, AcpBridgeTurn } from "./acp-bridge.js";
import {
  ACP_TRAILING_TEXT_PREFACE, acpListGrew, extendAcpHistory, hashAcpHistory, onlyAcpText, prepareAcpRequest,
  readAcpEnvelope, readAcpHistory, renderAcpHistory, splitAcpRequest, type AcpHistoryKey, type AcpHistoryMessage,
  type AcpRequest, type AcpToolResult, type AcpToolUse,
} from "./acp-history.js";
import { createAcpFailures } from "./acp-failures.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import type { AcpAgentBudget, AcpClientError, AcpPartialCalls, AcpPermissionDecision, AcpProfile, AcpSkipSource, AcpStopRecord, AcpStopSource } from "./acp-profile.js";
import { hidesReport, isToolReport, isToolReportLike, toolCallId, type McpToolResult } from "./acp-rpc.js";
import { ACP_TOKEN_BYTES, usageDelta, estimateUsage, readCounts, type AcpCounts, type AcpLimitBasis, type AcpUsage, type AcpUsageSample } from "./acp-usage.js";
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
const FINISHED_CALLS = 4096;
const SKIPPED_CALLS = 4096;
/** The most log lines about skipped messages for one process. */
const SKIP_REPORTS = 256;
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
  /** The model that the session named. */
  readonly resolvedModel?: () => string | undefined;
  readonly checkControls: (phase: "prompt" | "answer" | readonly string[]) => Promise<Outcome<E>>;
  /** Permit one new session for an idle chat before its next prompt. */
  readonly resume?: {
    /** Read only local state. If false, stop must not wait for the backend. */
    readonly isOpen: () => boolean;
    readonly replaceOnCheckError: (error: E | AcpConversationError) => boolean;
  };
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
  /** The total bytes that the process wrote to its error output. */
  readonly errorOutputBytes?: () => number;
}

interface StartContext<E extends string, C extends AcpCarry> {
  readonly carry?: C;
  readonly model: string;
  readonly conversationId: string;
  readonly maxTurnCalls: number;
  readonly signal: AbortSignal;
  readonly retainUntil: (released: Promise<void>) => void;
  readonly agentBudget?: () => AcpAgentBudget | undefined;
  readonly currentTurn: () => AcpBridgeTurn<E | AcpConversationError> | undefined;
  readonly admitPermission: (tool: string, callId: string | undefined) => AcpPermissionDecision;
  readonly permissionTools: () => ReadonlySet<string> | undefined;
  readonly onUpdate: (update: ObjectValue) => void;
  readonly onFailure: (error: E | AcpConversationError, detail?: string, retryAfterSeconds?: number) => void;
  readonly onPermissionRejected: (toolCallId?: string, reason?: "late_tool_call", ownTool?: boolean) => void;
  readonly onStop?: (source: AcpStopSource) => void;
  readonly onSkip?: (source: AcpSkipSource) => void;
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
  readonly report: (error: E | AcpConversationError, stop?: AcpStopRecord) => void;
  /** The relay refused or ignored one message of the agent, and the chat goes on. */
  readonly reportSkip?: (source: AcpSkipSource) => void;
  readonly recordUsage?: (sample: UsageSample) => void;
}

type FailureDetail<E extends string> = { readonly error: E | AcpConversationError; readonly detail?: string };
export type AcpSubmitResult<E extends string = never, T = void> = ReturnType<typeof ok<T>>
  | (FailureDetail<E> & { readonly ok: false; readonly repeat?: true });

type PermissionContext = {
  readonly tool: string;
  readonly callId: string | undefined;
  readonly tools: ReadonlySet<string> | undefined;
  readonly windowTools: ReadonlySet<string> | undefined;
  readonly reportedTool: string | undefined;
  readonly held: readonly AcpToolUse[];
  readonly turn: object | undefined;
  readonly round: number;
};
type LostResultsContext = {
  readonly suffix: Parameters<typeof readAcpHistory>[0];
  readonly lostIds: readonly string[];
  readonly matchedHeld: boolean;
  readonly hasForeign: boolean;
};

export interface AcpConversationPolicy<H, E extends string = never> {
  readonly maxTurnCalls: number;
  readonly freeCalls?: { readonly identify: (update: ObjectValue, bridge: string) => string | undefined; readonly max: number };
  readonly countsAsReportedCall: (name: string, free: boolean) => boolean;
  /** Return true if the report proves a held call ended. */
  readonly finalStatus: (update: ObjectValue, open: number, held: number) => boolean;
  readonly usageScope: "prompt" | "record_only";
  /** Return the basis if the error means that a usage limit was reached. */
  readonly limitBasis?: (error: E | AcpConversationError) => AcpLimitBasis | undefined;
  readonly finishedCalls: "prompt" | "conversation";
  readonly reuseAfterCancel: boolean;
  readonly limitScope?: "prompt" | "reply";
  readonly fullSlots?: "refuse" | "release_oldest_held";
  readonly rotation?: boolean;
  readonly usageSource?: "engine" | "session";
  readonly unmatchedResults?: "keep" | "end";
  /**
   * What identifies a call in the history. Claude Code changes the input of a call in its history: it adds a default
   * value, or it removes spaces at the end of a line. With "id", the random ID and the name identify the call.
   */
  readonly callKey?: "input" | "id";
  readonly rememberFailure?: (error: E | AcpConversationError) => boolean;
  readonly repeat: "non_stream" | "any";
  readonly restartKeepsLimits: boolean;
  readonly keepStartFault: (error: E | AcpConversationError) => boolean;
  /** `lostCall`: the relay refused or ignored a call of this prompt. */
  readonly classifyEnd: (end: PromptEnd, output: { readonly textBytes: number; readonly calls: number; readonly lostCall: boolean }) => Outcome<E, PromptEnd>;
  readonly lostResults: (context: LostResultsContext) => "refuse" | "restart";
  readonly expiredHoldError?: E;
  readonly admitPermission: (context: PermissionContext) => AcpPermissionDecision;
  readonly toolIdPrefix: string;
  readonly conversationIdPrefix: string;
  readonly resolveModel: (model: string, effort: unknown) => string;
  readonly bridgeTool: (call: ObjectValue | undefined, bridge: string) => string | undefined;
  readonly hasToolIdentity?: (update: ObjectValue) => boolean;
  readonly partialCalls?: AcpPartialCalls;
  readonly classifyReport?: AcpProfile["classifyReport"];
  readonly namesOwnTool?: AcpProfile["namesOwnTool"];
  /** The text before the first prompt of a process. It names the tools that work. */
  readonly toolGuide?: (bridge: string, tools: ReadonlySet<string>) => string;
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

type ReportedCall = { readonly name: string; readonly free: boolean; readonly parts: ObjectValue };
/** `late`: the input did not come in time. The call does not hold back the others any more. */
interface PendingReport { readonly disarm: Disarm; parts: ObjectValue; late: boolean }

interface Entry {
  readonly call: AcpBridgeCall;
  readonly use: AcpToolUse;
  sent: boolean;
}

/** One message can span two or more processes. Keep counts, not their protocol IDs. */
interface MessageBudget extends AcpAgentBudget {
  end?: number;
  reportedCalls: number;
  heldCalls: number;
  bridgeCalls: number;
  freeCalls: number;
  outputBytes: number;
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

const withoutInputs = (messages: readonly AcpHistoryMessage[]): readonly AcpHistoryMessage[] => messages.map(({ role, blocks }) =>
  ({ role, blocks: blocks.map((block) => block.type === "tool_use" ? { ...block, input: {} } : block) }));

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
    readonly reportedCalls: Map<string, ReportedCall>;
    pendingReports?: Map<string, PendingReport>;
    /** Reported bridge calls that have no final status yet. */
    readonly openCalls: Set<string>;
    readonly keys: Set<AcpHistoryKey>;
    readonly budget: MessageBudget;
    readonly priorOutputBytes: number;
    permissionRound: number;
    segment: Segment;
    buffer: string[];
    bufferedBytes: number;
    bufferedHiddenBytes: number;
    inputBytes: number;
    readonly maxBytes: number;
    latest?: AcpCounts;
    started: boolean;
    recorded: boolean;
    lostCall: boolean;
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
    finishedCalls?: Map<string, ReportedCall>;
    /** Calls that the relay ignored. They get no permission. */
    skippedCalls?: Map<string, { readonly parts: ObjectValue }>;
    /** Refused calls of the agent's own tools. A later report with this ID and no name is for the same tool. */
    ownCalls?: Map<string, ObjectValue>;
    skips: number;
    stopSource?: AcpStopSource;
  }

  type Event =
    | { readonly type: "request"; readonly body: AcpRequest; readonly reply: Reply;
        readonly history: readonly AcpHistoryMessage[]; readonly tail: readonly AcpHistoryMessage[];
        readonly key: AcpHistoryKey; readonly base: AcpHistoryKey;
        readonly deadlineAt: number | undefined }
    | { readonly type: "disconnect" | "window" | "idle_deadline" | "cancel_deadline" | "shutdown" }
    | { readonly type: "permission_rejected"; readonly id: string | undefined; readonly reason: "late_tool_call" | undefined; readonly ownTool: boolean }
    | { readonly type: "call"; readonly turn: Turn; readonly call: AcpBridgeCall }
    | { readonly type: "lost"; readonly turn: Turn; readonly call: AcpBridgeCall; readonly expired: boolean }
    | { readonly type: "update"; readonly update: ObjectValue }
    | { readonly type: "end"; readonly turn: Turn; readonly result: TurnOutcome<PromptEnd> }
    | { readonly type: "failure"; readonly error: Failure; readonly detail?: string | undefined; readonly retryAfterSeconds?: number | undefined };

  const replyOf = (state: State): Reply | undefined =>
    "reply" in state ? state.reply : undefined;
  const open = (state: State): boolean => state.type === "streaming" || state.type === "collecting";
  const active = (state: State): boolean => replyOf(state) !== undefined || state.type === "held"
    || (state.type === "closing" && state.reason === "cancel");

  const now = deps.now ?? (() => performance.now());
  const schedule = deps.schedule ?? scheduleTimer;
  const randomId = deps.randomToolId ?? (() => randomBytes(16).toString("hex"));
  const { limitScope = "prompt", fullSlots = "refuse", rotation = false, usageSource = "engine", unmatchedResults = "keep", callKey = "input" } = policy;
  const slots = new Set<Slot>();
  const liveIds = new Map<string, Slot>();
  const recentIds = new Map<string, Failure | undefined>();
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
  const stopTimers = (turn: Turn): void => {
    stopDeadline(turn);
    stopSilence(turn);
    for (const { disarm } of turn.pendingReports?.values() ?? []) disarm();
    delete turn.pendingReports;
  };
  const armDeadline = (slot: Slot, turn: Turn, delay: number): void => {
    stopDeadline(turn);
    turn.deadline = schedule(delay, () => { dispatch(slot, { type: "failure", error: "turn_timeout" }); });
  };
  const releaseIds = (turn: Turn, error?: Failure): void => {
    for (const id of turn.entries.keys()) {
      liveIds.delete(id);
      recentIds.set(id, error);
      if (recentIds.size > RECENT_IDS) {
        const oldest = recentIds.keys().next().value;
        if (oldest !== undefined) recentIds.delete(oldest);
      }
    }
    turn.entries.clear();
  };
  const readUsage = (turn: Turn, input: unknown): void => {
    const next = readCounts(input, policy.usageScope === "record_only");
    if (next !== undefined) turn.latest = next;
  };
  const usageFrom = (baseline: AcpCounts, turn: Turn): AcpUsage | undefined =>
    turn.latest === undefined ? undefined : usageDelta(baseline, turn.latest);
  const segmentUsage = (slot: Slot, turn: Turn): AcpUsage => {
    const estimate = estimateUsage(turn.segment.inputBytes, turn.segment.bytes);
    if (usageSource === "session") return slot.session?.usage?.reply(estimate) ?? estimate;
    return (policy.usageScope === "prompt" ? usageFrom(turn.segment.baseline, turn) : undefined) ?? estimate;
  };
  const trackUsageCap = usageSource === "session" || policy.usageScope === "prompt";
  const overUsageCap = (turn: Turn, usage: AcpUsage): boolean => limitScope === "reply"
    ? usage.outputTokens >= turn.segment.maxBytes / ACP_TOKEN_BYTES
    : usage.outputTokens > turn.segment.maxBytes / ACP_TOKEN_BYTES
    || (usageFrom(ZERO_COUNTS, turn)?.outputTokens ?? 0) > turn.maxBytes / ACP_TOKEN_BYTES;
  const promptOutputBytes = (turn: Turn) => turn.budget.outputBytes - turn.priorOutputBytes;
  const record = (slot: Slot, turn: Turn, outcome: AcpUsageSample["outcome"], limitBasis?: AcpLimitBasis, retryAfterSeconds?: number, session = slot.session): void => {
    // A limit can also stop the start. Then the prompt was not sent and the counts are zero.
    if (turn.recorded || (!turn.started && limitBasis === undefined)) return;
    turn.recorded = true;
    const estimate = estimateUsage(turn.inputBytes, promptOutputBytes(turn));
    const usage = (usageSource === "session" ? session?.usage?.final(estimate) : usageFrom(ZERO_COUNTS, turn)) ?? estimate;
    const resolvedModel = session?.resolvedModel?.();
    deps.recordUsage?.({ model: slot.model, ...(resolvedModel === undefined ? {} : { resolvedModel }), ...usage, outcome,
      ...(limitBasis === undefined ? {} : { limitBasis, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) }) });
  };
  const stop = (slot: Slot, cause?: Failure, cancel = true, replyError = true, detail?: string, retryAfterSeconds?: number, outcomeOverride?: UsageSample["outcome"]): void => {
    if (slot.state.type === "dead" || (slot.state.type === "closing" && slot.state.reason === "stop")) return;
    const prior = slot.state;
    phase(slot, { type: "closing", reason: "stop" });
    clearReply(slot);
    const turn = slot.turn;
    const inheritedEnd = prior.type === "starting" ? turn?.budget.end : undefined;
    const error = cause !== undefined && cause !== "relay_shutting_down" && inheritedEnd !== undefined && now() >= inheritedEnd
      ? "turn_timeout" : cause;
    if (error !== cause) detail = undefined;
    const limitBasis = error === undefined ? undefined : policy.limitBasis?.(error);
    const outcome = outcomeOverride ?? (limitBasis !== undefined ? "quota" : error === undefined ? "cancelled" : "error");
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
      const holdError = error === policy.expiredHoldError ? policy.expiredHoldError : undefined;
      releaseIds(turn, holdError);
      if (holdError !== undefined && prior.type === "answering") {
        for (const { use } of prior.entries) if (recentIds.has(use.id)) recentIds.set(use.id, holdError);
      }
      if (usageSource === "engine") record(slot, turn, outcome, limitBasis, retryAfterSeconds);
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
    if (usageSource === "session" && turn !== undefined && turn.started && !turn.recorded) {
      const waitMs = error === "relay_shutting_down" ? SHUTDOWN_USAGE_WAIT_MS : STOP_USAGE_WAIT_MS;
      slot.cleanup = new Promise<void>((resolve) => {
        let waiting = true;
        const finish = (): void => {
          if (!waiting) return;
          waiting = false;
          disarm();
          record(slot, turn, error === "relay_shutting_down" ? "cancelled" : outcome, limitBasis, retryAfterSeconds, session);
          resolve();
        };
        const disarm = schedule(waitMs, finish);
        void Promise.resolve(stopped).then(() => { finish(); releaseSession(); }, () => { finish(); stopFailed(); });
      });
    } else slot.cleanup = Promise.resolve(stopped).then(releaseSession, stopFailed);
    if (error !== undefined) {
      const { stopSource } = slot, errorOutputBytes = session?.errorOutputBytes?.();
      const failure = { error, ...(detail === undefined ? {} : { detail }) };
      if (prior.type === "starting" && (error !== "turn_timeout" || inheritedEnd === undefined) && policy.keepStartFault(error)) {
        startRetry = { at: now() + ACP_FIXED_LIMITS.startRetryDelayMs, ...failure };
      }
      if (stopSource === undefined && errorOutputBytes === undefined) deps.report(error);
      else deps.report(error, { ...(stopSource === undefined ? {} : { stopSource }), ...(errorOutputBytes === undefined ? {} : { errorOutputBytes }) });
      const reply = replyError ? replyOf(prior) : undefined;
      if (turn !== undefined && reply !== undefined && (reply.streamOpen?.() === true || policy.rememberFailure?.(error) === true)) {
        lateFailures.record(turn.segment.key, { toolDigest: slot.tools.digest, systemDigest: slot.systemDigest }, failure);
      }
      reply?.fail(error, detail);
    }
  };
  const stopAt = (slot: Slot, source: AcpStopSource, error: Failure = "acp_protocol"): void => {
    slot.stopSource ??= source;
    stop(slot, error);
  };
  const refuse = (slot: Slot, error: Failure): TurnOutcome => { stop(slot, error, true, false); return err(error); };
  const idle = (slot: Slot, key: AcpHistoryKey, cancelled?: Extract<State, { type: "idle" }>["cancelled"]): void => {
    if (policy.finishedCalls === "conversation" && slot.turn !== undefined) {
      const finished = slot.finishedCalls ??= new Map();
      for (const [id, call] of slot.turn.reportedCalls) {
        finished.set(id, call);
        if (finished.size > FINISHED_CALLS) {
          const oldest = finished.keys().next().value;
          if (oldest !== undefined) finished.delete(oldest);
        }
      }
      delete slot.turn;
    }
    phase(slot, { type: "idle", key, since: now(), ...(cancelled === undefined ? {} : { cancelled }) });
    slot.timer = schedule(limits.conversationIdleMs, () => { dispatch(slot, { type: "idle_deadline" }); });
  };
  const silence = (slot: Slot, turn: Turn): void => {
    turn.silence?.();
    turn.silence = schedule(limits.streamIdleTimeoutMs, () => { dispatch(slot, { type: "failure", error: "stream_idle" }); });
  };
  const assistantKey = (turn: Turn, calls: readonly AcpToolUse[]) => {
    const keyed = callKey === "id" ? calls.map((call) => ({ ...call, input: {} })) : calls;
    return keyWithAssistant(turn.segment.key, turn.segment.parts.join(""), keyed);
  };
  const historyKey = (model: string, messages: readonly AcpHistoryMessage[]) => {
    const full = hashAcpHistory(model, messages);
    // The full key also refuses an input that is too deep.
    return callKey === "id" && full.ok ? hashAcpHistory(model, withoutInputs(messages)) : full;
  };
  const maxOutput = (slot: Slot, turn: Turn, reply?: Reply): void => {
    const usage = segmentUsage(slot, turn);
    if (usageSource === "engine") record(slot, turn, "max_tokens");
    stop(slot, undefined, true, true, undefined, undefined, "max_tokens");
    reply?.usage?.(usage);
    reply?.end({ stopReason: "max_tokens" });
  };
  const chargeHidden = (slot: Slot, turn: Turn, size: number): boolean => {
    turn.segment.bytes += size;
    turn.budget.outputBytes += size;
    if (turn.segment.bytes < turn.segment.maxBytes) return true;
    maxOutput(slot, turn, replyOf(slot.state));
    return false;
  };
  const pushText = (slot: Slot, turn: Turn, text: string): void => {
    if (text === "") return;
    const state = slot.state;
    if (state.type === "held" || state.type === "answering") {
      turn.bufferedBytes += Buffer.byteLength(text);
      if (turn.bufferedBytes > BUFFER_BYTES) { stopAt(slot, "text_buffer"); return; }
      if (limitScope === "prompt" && turn.budget.outputBytes + turn.bufferedBytes > turn.maxBytes) { maxOutput(slot, turn, replyOf(state)); return; }
      turn.buffer.push(text);
    } else if (state.type === "streaming" || state.type === "collecting" || state.type === "releasing") {
      const raw = Buffer.from(text);
      const replyRemaining = turn.segment.maxBytes - turn.segment.bytes;
      const remaining = limitScope === "reply" ? replyRemaining : Math.min(turn.maxBytes - turn.budget.outputBytes, replyRemaining);
      let size = Math.min(raw.length, remaining);
      // Do not split a UTF-8 code point at the limit.
      for (let i = 0; i < 3 && size > 0 && size < raw.length && ((raw[size] ?? 0) & 0xc0) === 0x80; i++) size--;
      if (size > 0) {
        const visible = size === raw.length ? text : raw.toString("utf8", 0, size);
        turn.segment.bytes += size;
        turn.budget.outputBytes += size;
        turn.segment.parts.push(visible);
        state.reply.text(visible);
      }
      if (slot.turn === turn && (size < raw.length || (limitScope === "reply" && size === remaining))) {
        maxOutput(slot, turn, state.reply);
      }
    }
  };
  const violate = (slot: Slot, source: AcpStopSource, id?: string, update?: ObjectValue): void => {
    if (slot.violation !== undefined || slot.state.type === "dead"
      || (slot.state.type === "closing" && slot.state.reason === "stop")) return;
    const record = policy.trackViolation?.(id, slot.session?.bridgeName, update);
    slot.violation = { record };
    if (update !== undefined) record?.observe(update);
    stopAt(slot, source, "builtin_tool_blocked");
  };
  const noteSkip = (slot: Slot, source: AcpSkipSource): void => {
    if (slot.state.type === "dead" || (slot.state.type === "closing" && slot.state.reason === "stop")) return;
    if (++slot.skips <= SKIP_REPORTS) deps.reportSkip?.(source);
  };
  const waitsForInput = (turn: Turn): boolean => [...turn.pendingReports?.values() ?? []].some(({ late }) => !late);
  /** Stop the wait for the input of this call. The other calls can then go to the client. */
  const endPending = (slot: Slot, turn: Turn, id: string): void => {
    const pending = turn.pendingReports?.get(id);
    if (pending === undefined) return;
    pending.disarm();
    turn.pendingReports?.delete(id);
    if (slot.state.type === "collecting" && !waitsForInput(turn)) openWindow(slot);
  };
  const keepSkipped = (slot: Slot, id: string, parts: ObjectValue): void => {
    const skipped = slot.skippedCalls ??= new Map();
    // A full history can forget a call ID. Do not treat an unknown ID as new then.
    if (skipped.size >= SKIPPED_CALLS) { stop(slot, "too_many_tool_calls"); return; }
    skipped.set(id, { parts });
  };
  /** The turn ends or the client cancelled. No report gave the input of these calls, but the bridge can have run them. */
  const dropPending = (slot: Slot, turn: Turn): void => {
    for (const [id, { disarm, parts }] of turn.pendingReports ?? []) {
      turn.lostCall = true;
      disarm();
      noteSkip(slot, "call_input_missing");
      keepSkipped(slot, id, parts);
    }
    delete turn.pendingReports;
  };
  /** Ignore the report of one call, and count the call against the limit for one message. The relay checks each later report of it again. */
  const skipCall = (slot: Slot, turn: Turn | undefined, source: AcpSkipSource, id: string | undefined, parts: ObjectValue): void => {
    noteSkip(slot, source);
    if (turn !== undefined) turn.lostCall = true;
    if (id !== undefined && (slot.skippedCalls?.has(id) || slot.finishedCalls?.has(id) || turn?.reportedCalls.has(id))) return;
    if (turn !== undefined && (id === undefined || turn.pendingReports?.has(id) !== true)) {
      if (turn.budget.reportedCalls >= policy.maxTurnCalls) { stop(slot, "too_many_tool_calls"); return; }
      turn.budget.reportedCalls++;
    }
    if (id === undefined) return;
    keepSkipped(slot, id, parts);
    if (turn !== undefined) endPending(slot, turn, id);
  };
  const handleTool = (slot: Slot, turn: Turn | undefined, update: ObjectValue): void => {
    if (slot.violation !== undefined) { slot.violation.record?.observe(update); return; }
    const id = toolCallId(update.toolCallId);
    const bridge = slot.session?.bridgeName;
    if (bridge === undefined) { violate(slot, "call_id", id, update); return; }
    const updateOnly = update.sessionUpdate === "tool_call_update";
    const finished = id === undefined ? undefined : slot.finishedCalls?.get(id);
    const known = id === undefined ? undefined : turn?.reportedCalls.get(id);
    const pending = id === undefined ? undefined : turn?.pendingReports?.get(id);
    const skipped = id === undefined ? undefined : slot.skippedCalls?.get(id);
    const parts = policy.partialCalls?.merge(update, updateOnly ? (finished ?? known ?? pending ?? skipped)?.parts : undefined, bridge) ?? update;
    const ended = update.status === "completed" || update.status === "failed" || update.status === "cancelled";
    /** End the turn if the agent ran the call or can still run it. If not, ignore the report and go on. */
    const reject = (source: AcpStopSource): void => {
      const kind = policy.classifyReport?.(update, parts, bridge) ?? "agent";
      if (kind === "agent") { violate(slot, source, id, update); return; }
      if (id !== undefined && policy.namesOwnTool?.(parts, bridge) === true) {
        const own = slot.ownCalls ??= new Map();
        if (own.size >= SKIPPED_CALLS) { stop(slot, "too_many_tool_calls"); return; }
        own.set(id, parts);
      }
      skipCall(slot, turn, known === undefined && (update.status === "failed" || update.status === "cancelled") ? "call_refused" : source, id, parts);
    };
    if (id === undefined) { reject("call_id"); return; }
    const own = slot.ownCalls?.get(id);
    if (own !== undefined) {
      if (policy.classifyReport?.(update, own, bridge) === "refused") skipCall(slot, turn, "call_refused", id, own);
      else violate(slot, "call_form", id, update);
      return;
    }
    const freeTool = policy.freeCalls?.identify(parts, bridge);
    const free = freeTool !== undefined;
    const tool = freeTool ?? policy.bridgeTool(parts, bridge);
    const hasIdentity = policy.hasToolIdentity?.(parts) ?? parts.name != null;
    const omitted = updateOnly && !hasIdentity;
    const matches = (call: ReportedCall): boolean => tool === call.name && free === call.free;
    if (finished !== undefined) {
      if (!updateOnly || (!omitted && !matches(finished))) reject("finished_call_changed");
      return;
    }
    if (turn === undefined) { reject("call_outside_turn"); return; }
    if (skipped !== undefined) { reject("call_form"); return; }
    if (known !== undefined) {
      if (!omitted && !matches(known)) {
        reject("call_changed");
        if (slot.violation !== undefined) return;
      }
    } else {
      if (tool === undefined && policy.partialCalls?.awaitsInput(parts, bridge) === true
        && turn.started && active(slot.state) && slot.state.type !== "closing" && !ended) {
        if (pending !== undefined) { pending.parts = parts; return; }
        if (!updateOnly) {
          if (turn.budget.reportedCalls >= policy.maxTurnCalls) { stop(slot, "too_many_tool_calls"); return; }
          turn.budget.reportedCalls++;
          const waiting: PendingReport = { parts, late: false, disarm: schedule(REPORTED_CALL_WAIT_MS, () => {
            waiting.late = true;
            noteSkip(slot, "call_input_timeout");
            if (slot.state.type === "collecting" && !waitsForInput(turn)) openWindow(slot);
          }) };
          (turn.pendingReports ??= new Map()).set(id, waiting);
          return;
        }
      }
      if (!active(slot.state) || tool === undefined) { reject("call_form"); return; }
      if (!free && !turn.permissionTools.has(tool)) { reject("call_not_offered"); return; }
      if (free) {
        if (turn.budget.freeCalls >= (policy.freeCalls?.max ?? 0)) { stop(slot, "too_many_tool_calls"); return; }
        if (pending !== undefined) turn.budget.reportedCalls--;
        turn.budget.freeCalls++;
      } else if (pending === undefined) {
        if (turn.budget.reportedCalls >= policy.maxTurnCalls) { stop(slot, "too_many_tool_calls"); return; }
        turn.budget.reportedCalls++;
      }
      turn.reportedCalls.set(id, { name: tool, free, parts: policy.partialCalls === undefined ? {} : parts });
      endPending(slot, turn, id);
      if (policy.countsAsReportedCall(tool, free)) turn.openCalls.add(id);
    }
    if (ended) turn.openCalls.delete(id);
    if (!(known?.free ?? free) && policy.finalStatus(update, turn.openCalls.size, turn.entries.size)) stop(slot, "result_not_used");
  };
  const handleUpdate = (slot: Slot, update: ObjectValue): void => {
    const turn = slot.turn;
    const streaming = open(slot.state) || slot.state.type === "releasing";
    const receiving = streaming || slot.state.type === "held" || slot.state.type === "answering";
    if (turn !== undefined && streaming) silence(slot, turn);
    if (isToolReport(update.sessionUpdate)) { handleTool(slot, turn, update); return; }
    if (isToolReportLike(update.sessionUpdate) && policy.namesOwnTool !== undefined) {
      const id = toolCallId(update.toolCallId), bridge = slot.session?.bridgeName ?? "";
      const parts = policy.partialCalls?.merge(update, id === undefined ? undefined : slot.ownCalls?.get(id), bridge) ?? update;
      if (policy.namesOwnTool(parts, bridge)) violate(slot, "call_form", id, update);
      return;
    }
    if (turn === undefined || !receiving) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const block = object(update.content);
        if (block?.type !== "text" || typeof block.text !== "string") {
          if (policy.classifyReport === undefined) stopAt(slot, "text_form");
          else if (hidesReport(update.content)) violate(slot, "text_form", undefined, update);
          else noteSkip(slot, "text_form");
          return;
        }
        pushText(slot, turn, block.text);
        return;
      }
      case "agent_thought_chunk": {
        if (policy.classifyReport !== undefined && object(update.content)?.type !== "text" && hidesReport(update.content)) violate(slot, "text_form", undefined, update);
        if (limitScope !== "reply") return;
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
        if (trackUsageCap && (limitScope !== "reply" || streaming) && overUsageCap(turn, usage)) maxOutput(slot, turn, reply);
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
      if (policy.classifyReport === undefined) stop(slot, "late_tool_call");
      return err("late_tool_call");
    }
    if (!call.isOpen() || !turn.permissionTools.has(call.name) || turn.requests.has(call.requestId)
      || (turn.mcpSession !== undefined && turn.mcpSession !== call.session)) return err("tool_results_mismatch");
    if (turn.entries.size >= limits.maxHeldCalls || turn.budget.heldCalls >= policy.maxTurnCalls) {
      stop(slot, "too_many_tool_calls"); return err("too_many_tool_calls");
    }
    if (limitScope === "reply" && !chargeHidden(slot, turn, Buffer.byteLength(JSON.stringify(call.input)))) {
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
    turn.budget.heldCalls++;
    turn.entries.set(id, { call, use: { type: "tool_use", id, name: call.name, input: call.input }, sent: false });
    liveIds.set(id, slot);
    if (slot.state.type === "streaming") {
      phase(slot, { type: "collecting", reply: slot.state.reply, until: now() + REPORTED_CALL_WAIT_MS });
      openWindow(slot);
    }
    return ok(undefined);
  };
  const attest = (slot: Slot, turn: Turn, check: Parameters<Session["checkControls"]>[0], next: () => void,
    recover?: (error: Failure) => boolean): void => {
    const session = slot.session;
    if (session === undefined) { stop(slot, "process_exited"); return; }
    const state = slot.state;
    const finish = (result: TurnOutcome): void => {
      if (slot.turn !== turn || slot.state !== state) return;
      if (!result.ok) {
        if (result.error === "builtin_tool_blocked") violate(slot, "controls_check");
        else if (recover?.(result.error) !== true) stop(slot, result.error);
        return;
      }
      next();
    };
    void session.checkControls(check).then(finish, () => { finish(err("controls_unavailable")); });
  };
  const closeWindow = (slot: Slot, turn: Turn): void => {
    if (slot.state.type !== "collecting" || waitsForInput(turn)) return;
    const collecting = slot.state;
    const entries = [...turn.entries.values()];
    // Each reported call still needs its hook and its permission before it reaches the bridge.
    if (turn.openCalls.size > entries.length && now() < slot.state.until) { openWindow(slot); return; }
    if (entries.length === 0 || entries.some((entry) => entry.sent || !entry.call.isOpen())) { stop(slot, "result_not_used"); return; }
    const uses = entries.map(({ use }) => use);
    if (deps.admitTools?.(uses) === false) { stop(slot, "tool_results_mismatch"); return; }
    const reply = slot.state.reply;
    phase(slot, { type: "releasing", reply });
    attest(slot, turn, uses.map(({ name }) => name), () => {
      if (waitsForInput(turn)) { phase(slot, collecting); return; }
      if (entries.some(({ call }) => !call.isOpen())) { stop(slot, "result_not_used"); return; }
      const key = assistantKey(turn, uses);
      if (!key.ok) { stopAt(slot, "history_key"); return; }
      for (const entry of entries) entry.sent = true;
      phase(slot, { type: "held", key: key.value, since: now() });
      stopSilence(turn);
      if (limitScope === "reply") stopDeadline(turn);
      clearReply(slot);
      reply.usage?.(segmentUsage(slot, turn));
      reply.tools(uses);
    });
  };
  const endTurn = (slot: Slot, turn: Turn, result: TurnOutcome<PromptEnd>): void => {
    if (slot.turn !== turn) return;
    if (!result.ok) {
      if (result.error === "builtin_tool_blocked") violate(slot, "controls_check");
      else stop(slot, result.error);
      return;
    }
    readUsage(turn, result.value.usage);
    const state = slot.state;
    if (state.type === "closing" && state.reason === "cancel") {
      if (usageSource === "engine") record(slot, turn, "cancelled");
      const assistant = assistantKey(turn, []);
      if (!policy.reuseAfterCancel || result.value.stopReason !== "cancelled" || !assistant.ok) { stop(slot); return; }
      if (usageSource === "session") record(slot, turn, "cancelled");
      turn.segment.parts.length = 0;
      idle(slot, turn.segment.key, { count: turn.segment.count, assistant: assistant.value });
      deps.onCleanCancel?.();
      return;
    }
    dropPending(slot, turn);
    if (slot.turn !== turn) return;
    if (turn.entries.size > 0 || state.type === "answering") { stop(slot, "result_not_used"); return; }
    const reply = replyOf(state);
    if (reply === undefined) return;
    const classified = policy.classifyEnd(result.value, { textBytes: promptOutputBytes(turn), calls: turn.requests.size, lostCall: turn.lostCall });
    if (!classified.ok) { stop(slot, classified.error); return; }
    const usage = segmentUsage(slot, turn);
    if (classified.value.stopReason === "max_tokens"
      || (limitScope === "reply" && trackUsageCap && overUsageCap(turn, usage))) { maxOutput(slot, turn, reply); return; }
    stopTimers(turn);
    clearReply(slot);
    const key = assistantKey(turn, []);
    if (!key.ok || classified.value.stopReason === "cancelled") { stopAt(slot, key.ok ? "prompt_state" : "history_key"); return; }
    turn.segment.parts.length = 0;
    idle(slot, key.value);
    const reason = classified.value.stopReason;
    record(slot, turn, reason === "max_turn_requests" ? "end_turn" : reason);
    reply.usage?.(usage);
    reply.end({ stopReason: reason });
  };
  const makeTurn = (slot: Slot, body: AcpRequest, key: AcpHistoryKey, budget: MessageBudget = {
    reportedCalls: 0, heldCalls: 0, bridgeCalls: 0, freeCalls: 0, outputBytes: 0, agentBytes: 0,
  }): Turn => {
    const maxBytes = limits.maxRunOutputTokens * ACP_TOKEN_BYTES;
    const turn: Turn = { mcp: {
      tools: body.tools,
      ...(policy.restartKeepsLimits ? { callBudget: budget } : {}),
      callWindow: () => slot.turn !== turn ? "closed" : (slot.state.type === "starting" || slot.state.type === "preparing")
        ? "not_started" : open(slot.state) ? "open" : "closed",
      hold: (call) => dispatch(slot, { type: "call", turn, call }),
      lost: (call, expired) => { dispatch(slot, { type: "lost", turn, call, expired }); },
      fail: (error) => {
        // The bridge refused this call before it got here. The agent can call the tool again.
        if (policy.classifyReport !== undefined && (error === "late_tool_call" || error === "tool_results_mismatch")) {
          skipCall(slot, slot.turn === turn ? turn : undefined, "call_late", undefined, {});
        } else dispatch(slot, { type: "failure", error });
      },
    }, permissionTools: new Set(body.tools.map(({ name }) => name)), entries: new Map(), requests: new Set(), reportedCalls: new Map(), openCalls: new Set(),
    keys: new Set([key]), budget, priorOutputBytes: budget.outputBytes, permissionRound: 0,
    segment: { key, count: body.messages.length, parts: [], bytes: 0, inputBytes: 0, baseline: ZERO_COUNTS,
      maxBytes: Math.min(body.maxOutputTokens * ACP_TOKEN_BYTES, maxBytes) },
    buffer: [], bufferedBytes: 0, bufferedHiddenBytes: 0, inputBytes: 0, maxBytes, started: false, recorded: false, lostCall: false };
    slot.turn = turn;
    return turn;
  };
  const prompt = (slot: Slot, turn: Turn, reply: Reply, text: string, deadlineAt?: number, replace?: () => void): void => {
    const session = slot.session;
    if (session === undefined) { stop(slot, "process_exited"); return; }
    phase(slot, { type: "preparing", reply });
    if (policy.restartKeepsLimits) turn.budget.end ??= now() + limits.requestTimeoutMs;
    const end = deadlineAt ?? turn.budget.end;
    const remaining = () => end === undefined ? limits.requestTimeoutMs : end - now();
    const time = remaining();
    if (time <= 0) { stop(slot, "turn_timeout"); return; }
    armDeadline(slot, turn, time);
    attest(slot, turn, "prompt", () => {
      if (reply.signal.aborted) { stop(slot); return; }
      const left = remaining();
      if (left <= 0) { stop(slot, "turn_timeout"); return; }
      // No wait separates this local check from the send. A fault after the send is final.
      if (replace !== undefined && session.resume?.isOpen() === false) { replace(); return; }
      phase(slot, { type: "streaming", reply });
      turn.inputBytes = Buffer.byteLength(text);
      turn.segment.inputBytes = turn.inputBytes;
      turn.started = true;
      reply.begin?.(segmentUsage(slot, turn));
      silence(slot, turn);
      void session.prompt(text, limitScope === "prompt" ? left : undefined).then(
        (result) => dispatch(slot, { type: "end", turn, result }),
        () => { if (slot.turn === turn) stopAt(slot, "prompt_failed"); },
      );
    }, (error) => {
      if (replace === undefined || session.resume?.replaceOnCheckError(error) !== true) return false;
      replace();
      return true;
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
    const { body, reply, history, tail, key, base, deadlineAt } = event;
    const state = slot.state;
    if (state.type !== "held" && state.type !== "idle") return err("conversation_busy");
    if (slot.tools.digest !== body.toolDigest) return refuse(slot, "tool_list_changed");
    if (slot.systemDigest !== body.systemDigest) return refuse(slot, "system_text_changed");
    if (state.type === "idle") {
      let evict: Slot | undefined;
      if ([...slots].filter(({ state }) => active(state)).length >= limits.maxActivePrompts) {
        if (fullSlots === "release_oldest_held") evict = oldest(slots, "held");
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
      const resumeEnd = slot.session?.resume === undefined ? undefined : now() + limits.requestTimeoutMs;
      const replace = resumeEnd === undefined ? undefined : () => {
        if (reply.signal.aborted) { stop(slot); return; }
        if (now() >= resumeEnd) { stop(slot, "turn_timeout"); return; }
        const started = startConversation(slot.model, body, history, key, base, reply, slot, resumeEnd);
        if (!started.ok) stop(slot, started.error, false, true, started.detail);
      };
      const run = () => { prompt(slot, turn, reply, text, resumeEnd, replace); };
      if (evict === undefined) run();
      else {
        phase(slot, { type: "preparing", reply });
        waitForEviction(slot, evict, run);
      }
      listen(slot, reply);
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
      turn.permissionRound++;
      phase(slot, { type: "streaming", reply });
      silence(slot, turn);
      for (const [index, entry] of entries.entries()) {
        const answer = answers.value[index];
        if (answer === undefined || !entry.call.answer(answer)) { stop(slot, "process_exited"); return; }
      }
      const buffered = turn.buffer;
      turn.buffer = [];
      turn.bufferedBytes = 0;
      if (limitScope === "reply") {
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
          dropPending(slot, turn);
          if (slot.turn !== turn) break;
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
          const error = (event.expired ? policy.expiredHoldError : undefined) ?? "result_not_used";
          for (const { call } of entries) if (call === event.call) { stop(slot, error); break; }
        }
        break;
      case "update": handleUpdate(slot, event.update); break;
      case "end": endTurn(slot, event.turn, event.result); break;
      case "window": if (turn !== undefined) closeWindow(slot, turn); break;
      case "idle_deadline": if (slot.state.type === "idle") stop(slot, undefined, false); break;
      case "cancel_deadline": if (slot.state.type === "closing" && slot.state.reason === "cancel") stop(slot); break;
      case "permission_rejected":
        if (policy.classifyReport !== undefined) {
          const id = toolCallId(event.id), parts = id === undefined ? undefined : turn?.pendingReports?.get(id)?.parts;
          // A block that works stops this tool before a permission request.
          if (event.ownTool || (id !== undefined && slot.ownCalls?.has(id) === true)) { violate(slot, "permission_refused", id); break; }
          skipCall(slot, turn, event.reason === undefined ? "permission_refused" : "call_late", id, parts ?? {});
        } else if (event.reason === undefined) violate(slot, "permission_refused", event.id);
        else stop(slot, event.reason);
        break;
      case "failure": stop(slot, event.error, true, true, event.detail, event.retryAfterSeconds); break;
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
    const windowTools = state.type === "releasing" || state.type === "held" || state.type === "answering"
      ? turn?.permissionTools : undefined;
    const reported = callId === undefined ? undefined : turn?.reportedCalls.get(callId);
    if (reported?.free || (callId !== undefined && (slot.finishedCalls?.has(callId) || slot.skippedCalls?.has(callId)))) return false;
    const reportedTool = reported?.name;
    return policy.admitPermission({ tool, callId, tools, windowTools, reportedTool, held, turn, round: turn?.permissionRound ?? 0 });
  };
  const start = (slot: Slot, body: AcpRequest, key: AcpHistoryKey, text: string, reply: Reply,
    { evict, budget, previous, deadlineAt }: { readonly evict: Slot | undefined; readonly budget: MessageBudget | undefined;
      readonly previous: Session | undefined; readonly deadlineAt: number | undefined }): void => {
    slots.add(slot);
    const turn = makeTurn(slot, body, key, budget);
    const end = deadlineAt ?? budget?.end;
    const expired = () => end !== undefined && now() >= end;
    if (deadlineAt !== undefined) armDeadline(slot, turn, Math.max(0, deadlineAt - now()));
    const launch = async (): Promise<void> => {
      if (slot.state.type !== "starting") return;
      if (expired()) { stop(slot, "turn_timeout"); return; }
      const carry = previous?.rotation?.carry();
      const context: StartContext<E, C> = { model: slot.model, conversationId: slot.id, signal: slot.startup.signal,
        ...(carry === undefined ? {} : { carry }),
        retainUntil: (released) => { slot.retained = released; }, maxTurnCalls: policy.maxTurnCalls,
        currentTurn: () => slot.turn?.mcp, admitPermission: (tool, callId) => admitPermission(slot, tool, callId),
        permissionTools: () => open(slot.state) ? slot.turn?.permissionTools : undefined,
        ...(policy.restartKeepsLimits ? { agentBudget: () => {
          const current = slot.turn?.budget;
          return active(slot.state) && current?.end !== undefined ? current : undefined;
        } } : {}),
        onUpdate: (update) => { dispatch(slot, { type: "update", update }); },
        onFailure: (error, detail, retryAfterSeconds) => { dispatch(slot, { type: "failure", error, detail, retryAfterSeconds }); },
        onStop: (source) => { slot.stopSource ??= source; },
        onSkip: (source) => { noteSkip(slot, source); },
        onPermissionRejected: (id, reason, ownTool = false) => { dispatch(slot, { type: "permission_rejected", id, reason, ownTool }); } };
      const result = await deps.start(context);
      if (!result.ok) { dispatch(slot, { type: "failure", error: result.error, detail: result.detail }); return; }
      if (slot.state.type !== "starting") { await result.value.stop(); return; }
      slot.session = result.value;
      if (expired()) { stop(slot, "turn_timeout"); return; }
      const guide = policy.toolGuide?.(result.value.bridgeName, turn.permissionTools);
      const full = guide === undefined ? text : `${guide}\n\n${text}`;
      if (Buffer.byteLength(full) > limits.maxPromptBytes) { stop(slot, "prompt_too_large"); return; }
      prompt(slot, turn, reply, full, deadlineAt);
    };
    const run = (): void => {
      slot.launch = Promise.resolve().then(launch).catch(() => { stop(slot, "start_failed"); });
    };
    const armStart = (): void => {
      // Keep the cause of the shorter timer. Node can fire it before the fractional deadline.
      const remaining = end === undefined ? undefined : Math.max(0, end - now());
      const turnLimit = remaining !== undefined && remaining <= limits.startTimeoutMs;
      slot.timer = schedule(turnLimit ? remaining : limits.startTimeoutMs, () => {
        if (turnLimit || expired()) stop(slot, "turn_timeout");
        else stop(slot, slot.eviction === undefined ? "start_timeout" : "eviction_pending");
      });
    };
    if (evict !== undefined && fullSlots === "release_oldest_held") {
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
        if (expired()) { stop(slot, "turn_timeout"); return; }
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
    const priorKey = prior.ok ? historyKey(model, prior.value) : prior;
    const late = lateFailures.find(envelope.value, priorKey, suffix);
    if (late !== undefined) return { ok: false, ...late, repeat: true };
    if (priorKey.ok && [...slots].some(({ state, turn }) => (state.type === "answering" && state.key === priorKey.value)
      || (state.type === "starting" && turn?.keys.has(priorKey.value)))) {
      return err("conversation_busy");
    }
    const matches = [...slots].filter(({ state }) => (state.type === "held" || state.type === "idle") && priorKey.ok && state.key === priorKey.value);
    const held = matches.find(({ state }) => state.type === "held");
    const deadlineAt = held !== undefined && limitScope === "reply" ? now() + limits.requestTimeoutMs : undefined;
    if (matches.length > 1) {
      const error = unmatchedResults === "end" && (hasResults || held !== undefined) ? "tool_results_mismatch"
        : resultIds.length > 0 ? "result_not_used" : "conversation_busy";
      for (const slot of matches) stop(slot, error, true, false);
      return err(error);
    }
    const hasForeign = resultIds.some((id) => {
      const owner = liveIds.get(id);
      return owner !== undefined && owner !== held;
    });
    const lostTail = unmatchedResults === "end" && held === undefined ? readAcpHistory(suffix) : undefined;
    if (lostTail !== undefined && prior.ok) {
      const mismatch = hasForeign || (lostTail.ok ? !matchesAssistantCalls(prior.value.at(-1), lostTail.value)
        : hasResults && lostTail.error === "invalid_request");
      if (mismatch) {
        const match = matches[0];
        return match === undefined ? err("tool_results_mismatch") : refuse(match, "tool_results_mismatch");
      }
    }
    if (lostIds.length > 0 || hasForeign) {
      if (unmatchedResults === "end" && held !== undefined) return refuse(held, "tool_results_mismatch");
      const decision = policy.lostResults({ suffix, lostIds, matchedHeld: held !== undefined, hasForeign });
      if (decision !== "restart" || hasForeign || held !== undefined) {
        if (held !== undefined) stop(held, "result_not_used", true, false);
        const error = hasForeign || held !== undefined ? undefined : lostIds.map(id => recentIds.get(id)).find(value => value !== undefined);
        return err(error ?? "result_not_used");
      }
    }
    if (!priorKey.ok) return err(priorKey.error);
    if (held !== undefined && !hasResults) {
      return unmatchedResults === "end" ? refuse(held, "tool_results_mismatch") : err("conversation_busy");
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
        const resumeKey = historyKey(model, history.slice(0, count));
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
      const due = rotation && matched.state.type === "held" && matched.session?.rotation?.due() === true;
      if (!due && !acpListGrew(matched.tools, body)) {
        return dispatch(matched, { type: "request", body, reply, history, tail: newTail, key: key.value, base: priorKey.value, deadlineAt });
      }
      const admitted = admitReplacement(matched, body, newTail);
      if (!admitted.ok) return admitted;
      replaced = matched;
    }
    return startConversation(model, body, history, key.value, priorKey.value, reply, replaced, deadlineAt);
  };

  function startConversation(model: string, body: AcpRequest, history: readonly AcpHistoryMessage[], key: AcpHistoryKey,
    base: AcpHistoryKey, reply: Reply, replaced: Slot | undefined, deadlineAt: number | undefined): AcpSubmitResult<E> {
    if (!history.some(({ role }) => role === "user")) return err("invalid_request");
    if (startRetry !== undefined && now() < startRetry.at) {
      const { error, detail } = startRetry;
      return { ok: false, error, ...(detail === undefined ? {} : { detail }) };
    }
    // An idle session with no backend takes no place under the caps.
    for (const slot of slots) {
      if (slot === replaced || slot.state.type !== "idle" || slot.session?.resume?.isOpen() !== false) continue;
      stop(slot, undefined, false);
      slots.delete(slot);
    }
    // The replaced session ends before the new one starts. It gives its place under each cap to the new one.
    const current = [...slots].filter((slot) => slot !== replaced);
    // A replacement and its closing process share one process slot and one conversation slot until cleanup ends.
    const live = current.filter(({ state, eviction }) => state.type !== "dead"
      && (state.type !== "starting" || eviction === undefined || eviction.state.type === "dead"));
    let evict = replaced;
    if (fullSlots === "release_oldest_held" && evict === undefined) {
      if (current.filter(({ state }) => active(state)).length >= limits.maxActivePrompts) evict = oldest(live, "held");
      if (evict === undefined && (live.length >= limits.maxConversations || live.length >= limits.maxLiveProcesses)) {
        evict = oldest(live, "idle");
      }
    }
    if (fullSlots === "refuse" && evict === undefined && live.length >= limits.maxLiveProcesses) {
      for (const slot of live) {
        if (slot.state.type !== "idle") continue;
        if (evict?.state.type !== "idle" || slot.state.since < evict.state.since) evict = slot;
      }
      if (evict === undefined) return err("process_cap");
    }
    const exclude = fullSlots === "release_oldest_held" ? evict : undefined;
    const liveCount = live.filter((slot) => slot !== exclude).length;
    if (fullSlots === "release_oldest_held" && liveCount >= limits.maxLiveProcesses) return err("process_cap");
    if (current.filter((slot) => slot !== exclude && active(slot.state)).length >= limits.maxActivePrompts) return err("busy");
    if (liveCount >= limits.maxConversations) return err("conversation_cap");
    for (const slot of current) if (slot.state.type === "dead") slots.delete(slot);
    const text = renderAcpHistory(body.systemText, history, limits.maxPromptBytes, body.listed);
    // This request can never pass. A held process must not wait for its result.
    if (!text.ok) return replaced?.state.type === "held" ? refuse(replaced, text.error) : text;
    if (replaced !== undefined && deadlineAt !== undefined && now() >= deadlineAt) return refuse(replaced, "turn_timeout");
    if (next >= Number.MAX_SAFE_INTEGER) return err("conversation_cap");
    const slot: Slot = { id: `${policy.conversationIdPrefix}${++next}`, model, tools: { names: new Set(body.tools.map(({ name }) => name)), digest: body.toolDigest },
      systemDigest: body.systemDigest, startup: new AbortController(), state: { type: "starting", reply }, skips: 0 };
    const previous = policy.restartKeepsLimits && replaced?.state.type === "held" ? replaced.turn : undefined;
    const budget = previous === undefined ? undefined : { ...previous.budget,
      outputBytes: previous.budget.outputBytes + previous.bufferedBytes };
    const locks = replaced?.state.type === "preparing" ? replaced.turn?.keys : undefined;
    start(slot, body, key, text.value, reply, { evict, budget, previous: rotation ? replaced?.session : undefined, deadlineAt });
    if (replaced !== undefined) slot.turn?.keys.add(base);
    for (const lock of locks ?? []) slot.turn?.keys.add(lock);
    return ok(undefined);
  }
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
