import { randomBytes } from "node:crypto";
import type { AgyErrorCode } from "./agy-errors.js";
import {
  AGY_TOOL_ID_PREFIX, AGY_TRAILING_TEXT_PREFACE, extendAgyHistory, hashAgyHistory, onlyAgyText, prepareAgyRequest,
  readAgyEnvelope, readAgyHistory, renderAgyHistory, splitAgyRequest, type AgyHistoryKey, type AgyHistoryMessage,
  type AgyRequest, type AgyToolResult, type AgyToolUse,
} from "./agy-history.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import type { AgyMcpCall, AgyMcpToolResult, AgyMcpTurn } from "./agy-mcp.js";
import { object, type ObjectValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

const CANCEL_GRACE_MS = 5000;
const RECENT_IDS = 4096;
const BUFFER_BYTES = 64 * 1024;
const MAX_TEXT_BYTES = AGY_FIXED_LIMITS.maxAcpTurnBytes;
type Outcome<T = void> = Result<T, AgyErrorCode>;
type Disarm = () => void;
type PromptEnd = { readonly stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
  readonly usage?: ObjectValue };

export interface AgyConversationReply {
  readonly signal: AbortSignal;
  readonly text: (delta: string) => void;
  /** This ends the HTTP reply. The ACP prompt remains open. */
  readonly tools: (calls: readonly AgyToolUse[]) => void;
  readonly usage?: (usage: ObjectValue) => void;
  readonly end: (result: PromptEnd) => void;
  readonly fail: (error: AgyErrorCode) => void;
}

export interface AgySession {
  readonly bridgeName: string;
  readonly prompt: (text: string, timeoutMs: number) => Promise<Outcome<PromptEnd>>;
  readonly cancel: () => Outcome;
  /** Revoke the MCP binding and stop the process group. Settle after cleanup. */
  readonly stop: () => Promise<void>;
}

interface StartContext {
  readonly model: string;
  readonly conversationId: string;
  readonly signal: AbortSignal;
  readonly currentTurn: () => AgyMcpTurn | undefined;
  readonly permissionTools: () => ReadonlySet<string> | undefined;
  readonly onUpdate: (update: ObjectValue) => void;
  readonly onFailure: (error: AgyErrorCode) => void;
  readonly onPermissionRejected: () => void;
}

export interface AgyConversationDeps {
  readonly now?: () => number;
  readonly schedule?: (ms: number, call: () => void) => Disarm;
  /** Return 16 bytes in lowercase hex. */
  readonly randomToolId?: () => string;
  readonly start: (context: StartContext) => Promise<Outcome<AgySession>>;
  readonly report: (error: AgyErrorCode) => void;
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
}

interface Turn {
  readonly mcp: AgyMcpTurn;
  readonly permissionTools: ReadonlySet<string>;
  readonly entries: Map<string, Entry>;
  readonly requests: Set<AgyMcpCall["requestId"]>;
  readonly bridgeCalls: Set<string>;
  readonly keys: Set<AgyHistoryKey>;
  answered: boolean;
  segment: Segment;
  buffer: string[];
  bufferedBytes: number;
  mcpSession?: object;
  silence?: Disarm;
  deadline?: Disarm;
}

type State =
  | { readonly type: "starting"; readonly reply: AgyConversationReply }
  | { readonly type: "streaming" | "collecting"; readonly reply: AgyConversationReply }
  | { readonly type: "held"; readonly key: AgyHistoryKey }
  | { readonly type: "idle"; readonly key: AgyHistoryKey; readonly since: number;
      readonly cancelled?: { readonly count: number; readonly assistant: AgyHistoryKey } }
  | { readonly type: "closing"; readonly reason: "cancel" | "stop" }
  | { readonly type: "dead" };

interface Slot {
  readonly id: string;
  readonly model: string;
  readonly toolDigest: string;
  readonly systemDigest: string;
  readonly startup: AbortController;
  state: State;
  turn?: Turn;
  session?: AgySession;
  launch?: Promise<void>;
  cleanup?: Promise<void>;
  timer?: Disarm;
  unlisten?: Disarm;
}

type Event =
  | { readonly type: "request"; readonly body: AgyRequest; readonly reply: AgyConversationReply;
      readonly tail: readonly AgyHistoryMessage[]; readonly key: AgyHistoryKey; readonly base: AgyHistoryKey }
  | { readonly type: "disconnect" | "window" | "idle_deadline" | "cancel_deadline" | "shutdown" | "permission_rejected" }
  | { readonly type: "call" | "lost"; readonly turn: Turn; readonly call: AgyMcpCall }
  | { readonly type: "update"; readonly update: ObjectValue }
  | { readonly type: "end"; readonly turn: Turn; readonly result: Outcome<PromptEnd> }
  | { readonly type: "failure"; readonly error: AgyErrorCode };

const replyOf = (state: State): AgyConversationReply | undefined =>
  state.type === "starting" || state.type === "streaming" || state.type === "collecting" ? state.reply : undefined;
const open = (state: State): boolean => state.type === "streaming" || state.type === "collecting";
const active = (state: State): boolean => open(state) || state.type === "starting" || state.type === "held"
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

const prepareResults = (entries: readonly Entry[], tail: readonly AgyHistoryMessage[], maxBytes: number): Outcome<readonly AgyMcpToolResult[]> => {
  if (!tail.some(({ role }) => role === "user")) return err("tool_results_mismatch");
  const results: AgyToolResult[] = [];
  const trailing: string[] = [];
  for (const { blocks } of tail) {
    for (const item of blocks) {
      if (item.type === "text") trailing.push(item.text);
      else if (item.type === "tool_result") {
        if (trailing.length > 0 || entries[results.length]?.use.id !== item.tool_use_id) return err("tool_results_mismatch");
        results.push(item);
      } else return err("tool_results_mismatch");
    }
  }
  if (results.length !== entries.length) return err("tool_results_mismatch");
  if (entries.some(({ sent, call }) => !sent || !call.isOpen())) return err("result_not_used");
  const extra = trailing.length === 0 ? undefined : `${AGY_TRAILING_TEXT_PREFACE}\n${trailing.join("\n")}`;
  if (extra !== undefined && Buffer.byteLength(extra) > maxBytes) return err("prompt_too_large");
  const answers = results.map(({ is_error, content }, i): AgyMcpToolResult => {
    const items = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    return { isError: is_error, content: extra !== undefined && i === results.length - 1 ? [...items, { type: "text", text: extra }] : items };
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
  let starting = false;
  let closed = false;
  let next = 0;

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
  const stopTimers = (turn: Turn): void => { turn.deadline?.(); turn.silence?.(); delete turn.deadline; delete turn.silence; };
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
  const stop = (slot: Slot, error?: AgyErrorCode, cancel = true, replyError = true): void => {
    if (slot.state.type === "dead" || (slot.state.type === "closing" && slot.state.reason === "stop")) return;
    const prior = slot.state;
    phase(slot, { type: "closing", reason: "stop" });
    clearReply(slot);
    if (slot.turn !== undefined) { stopTimers(slot.turn); releaseIds(slot.turn); delete slot.turn; }
    slot.startup.abort();
    if (cancel && active(prior) && prior.type !== "closing") slot.session?.cancel();
    const session = slot.session;
    const stopped = session === undefined ? slot.launch : session.stop();
    slot.cleanup = Promise.resolve(stopped).then(() => {
      delete slot.session;
      phase(slot, { type: "dead" });
    }, () => { deps.report("process_exited"); });
    if (error !== undefined) {
      deps.report(error);
      if (replyError) replyOf(prior)?.fail(error);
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
  const pushText = (slot: Slot, turn: Turn, text: string): void => {
    if (text === "") return;
    const state = slot.state;
    if (state.type === "held") {
      turn.bufferedBytes += Buffer.byteLength(text);
      if (turn.bufferedBytes > BUFFER_BYTES) { stop(slot, "acp_protocol"); return; }
      turn.buffer.push(text);
    } else if (state.type === "streaming" || state.type === "collecting") {
      turn.segment.bytes += Buffer.byteLength(text);
      if (turn.segment.bytes > MAX_TEXT_BYTES) { stop(slot, "acp_protocol"); return; }
      turn.segment.parts.push(text);
      state.reply.text(text);
    }
  };
  const handleUpdate = (slot: Slot, update: ObjectValue): void => {
    const turn = slot.turn;
    if (turn === undefined || !active(slot.state) || slot.state.type === "starting" || slot.state.type === "closing") return;
    silence(slot, turn);
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const block = object(update.content);
        if (block?.type !== "text" || typeof block.text !== "string") { stop(slot, "acp_protocol"); return; }
        pushText(slot, turn, block.text);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const id = update.toolCallId;
        const name = object(update.rawInput)?.toolName;
        const bridge = slot.session?.bridgeName;
        const prefix = `mcp_${bridge}_`;
        if (bridge !== undefined && typeof name === "string" && name.startsWith(prefix)
          && turn.permissionTools.has(name.slice(prefix.length)) && typeof id === "string" && id.length <= 256) {
          if (turn.bridgeCalls.size >= 4 * limits.maxHeldCalls && !turn.bridgeCalls.has(id)) {
            stop(slot, "too_many_tool_calls"); return;
          }
          turn.bridgeCalls.add(id);
        } else if (name !== undefined || update.sessionUpdate === "tool_call" || typeof id !== "string" || !turn.bridgeCalls.has(id)) {
          stop(slot, "builtin_tool_blocked"); return;
        }
        if (update.status === "failed" || update.status === "cancelled") stop(slot, "result_not_used");
        return;
      }
      case "usage_update": replyOf(slot.state)?.usage?.(update); return;
      default: return;
    }
  };
  const hold = (slot: Slot, turn: Turn, call: AgyMcpCall): Outcome => {
    if (slot.turn !== turn) return err("late_tool_call");
    if (!open(slot.state)) return slot.state.type === "starting" ? err("conversation_busy") : refuse(slot, "late_tool_call");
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
      phase(slot, { type: "collecting", reply: slot.state.reply });
      slot.timer = schedule(limits.toolCallWindowMs, () => { dispatch(slot, { type: "window" }); });
    }
    return ok(undefined);
  };
  const closeWindow = (slot: Slot, turn: Turn): void => {
    if (slot.state.type !== "collecting") return;
    const entries = [...turn.entries.values()];
    if (entries.length === 0 || entries.some((entry) => entry.sent || !entry.call.isOpen())) { stop(slot, "result_not_used"); return; }
    const uses = entries.map(({ use }) => use);
    const key = assistantKey(turn, uses);
    if (!key.ok) { stop(slot, "acp_protocol"); return; }
    const reply = slot.state.reply;
    for (const entry of entries) entry.sent = true;
    phase(slot, { type: "held", key: key.value });
    clearReply(slot);
    reply.tools(uses);
  };
  const endTurn = (slot: Slot, turn: Turn, result: Outcome<PromptEnd>): void => {
    if (slot.turn !== turn) return;
    if (!result.ok) {
      const error = turn.answered && result.error !== "process_exited" && result.error !== "turn_timeout" ? "acp_protocol" : result.error;
      stop(slot, error); return;
    }
    const state = slot.state;
    if (state.type === "closing" && state.reason === "cancel") {
      const assistant = assistantKey(turn, []);
      if (result.value.stopReason !== "cancelled" || !assistant.ok) { stop(slot); return; }
      turn.segment.parts.length = 0;
      idle(slot, turn.segment.key, { count: turn.segment.count, assistant: assistant.value });
      return;
    }
    if (turn.entries.size > 0) { stop(slot, "result_not_used"); return; }
    const reply = replyOf(state);
    if (reply === undefined) return;
    stopTimers(turn);
    clearReply(slot);
    const key = assistantKey(turn, []);
    if (!key.ok || result.value.stopReason === "cancelled") { stop(slot, "acp_protocol"); return; }
    turn.segment.parts.length = 0;
    idle(slot, key.value);
    reply.end(result.value);
  };
  const makeTurn = (slot: Slot, body: AgyRequest, key: AgyHistoryKey): Turn => {
    const turn: Turn = { mcp: {
      tools: body.tools,
      callWindow: () => slot.turn !== turn ? "closed" : slot.state.type === "starting" ? "not_started" : open(slot.state) ? "open" : "closed",
      hold: (call) => dispatch(slot, { type: "call", turn, call }),
      lost: (call) => { dispatch(slot, { type: "lost", turn, call }); },
      fail: (error) => { dispatch(slot, { type: "failure", error }); },
    }, permissionTools: new Set(body.tools.map(({ name }) => name)), entries: new Map(), requests: new Set(), bridgeCalls: new Set(),
    keys: new Set([key]), answered: false,
    segment: { key, count: body.messages.length, parts: [], bytes: 0 }, buffer: [], bufferedBytes: 0 };
    slot.turn = turn;
    return turn;
  };
  const prompt = (slot: Slot, turn: Turn, reply: AgyConversationReply, text: string): void => {
    const session = slot.session;
    if (session === undefined) { stop(slot, "process_exited"); return; }
    phase(slot, { type: "streaming", reply });
    silence(slot, turn);
    turn.deadline = schedule(limits.requestTimeoutMs, () => { dispatch(slot, { type: "failure", error: "turn_timeout" }); });
    void session.prompt(text, limits.requestTimeoutMs).then(
      (result) => dispatch(slot, { type: "end", turn, result }),
      () => dispatch(slot, { type: "failure", error: "acp_protocol" }),
    );
  };
  const admit = (slot: Slot, event: Extract<Event, { type: "request" }>): Outcome => {
    const { body, reply, tail, key, base } = event;
    const state = slot.state;
    if (state.type !== "held" && state.type !== "idle") return err("conversation_busy");
    if (slot.toolDigest !== body.toolDigest) return refuse(slot, "tool_list_changed");
    if (slot.systemDigest !== body.systemDigest) return refuse(slot, "system_text_changed");
    if (state.type === "idle") {
      if ([...slots].filter(({ state }) => active(state)).length >= limits.maxActivePrompts) return err("busy");
      const text = userText(tail);
      if (text === undefined) return err("invalid_request");
      if (Buffer.byteLength(text) > limits.maxPromptBytes) return err("prompt_too_large");
      const turn = makeTurn(slot, body, key);
      turn.keys.add(base);
      prompt(slot, turn, reply, text);
      listen(slot, reply);
      return ok(undefined);
    }
    const turn = slot.turn;
    if (turn === undefined) return refuse(slot, "result_not_used");
    const entries = [...turn.entries.values()];
    const answers = prepareResults(entries, tail, limits.maxPromptBytes);
    if (!answers.ok) return refuse(slot, answers.error);
    // No callback or await separates the final checks from the consume step.
    releaseIds(turn);
    turn.answered = true;
    turn.keys.add(key);
    turn.keys.add(base);
    turn.segment = { key, count: body.messages.length, parts: [], bytes: 0 };
    phase(slot, { type: "streaming", reply });
    listen(slot, reply);
    for (const [index, entry] of entries.entries()) {
      const answer = answers.value[index];
      if (answer === undefined || !entry.call.answer(answer)) { stop(slot, "process_exited"); return ok(undefined); }
    }
    const buffered = turn.buffer;
    turn.buffer = [];
    turn.bufferedBytes = 0;
    for (const text of buffered) pushText(slot, turn, text);
    return ok(undefined);
  };

  function dispatch(slot: Slot, event: Event): Outcome {
    const turn = slot.turn;
    switch (event.type) {
      case "request": return admit(slot, event);
      case "disconnect":
        if (slot.state.type === "starting") stop(slot);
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
        if (turn === event.turn && [...turn.entries.values()].some(({ call }) => call === event.call)) stop(slot, "result_not_used");
        break;
      case "update": handleUpdate(slot, event.update); break;
      case "end": endTurn(slot, event.turn, event.result); break;
      case "window": if (turn !== undefined) closeWindow(slot, turn); break;
      case "idle_deadline": if (slot.state.type === "idle") stop(slot, undefined, false); break;
      case "cancel_deadline": if (slot.state.type === "closing" && slot.state.reason === "cancel") stop(slot); break;
      case "permission_rejected": stop(slot, "builtin_tool_blocked"); break;
      case "failure": stop(slot, event.error); break;
      case "shutdown": stop(slot, "relay_shutting_down"); break;
      default: { const unreachable: never = event; return unreachable; }
    }
    return ok(undefined);
  }

  const start = (slot: Slot, body: AgyRequest, key: AgyHistoryKey, text: string, reply: AgyConversationReply, evict?: Slot): void => {
    starting = true;
    slots.add(slot);
    const turn = makeTurn(slot, body, key);
    const launch = async (): Promise<void> => {
      if (evict !== undefined) {
        stop(evict, undefined, false);
        await evict.cleanup;
        if (evict.state.type !== "dead") { stop(slot, "process_cap"); return; }
      }
      if (slot.state.type !== "starting") return;
      const context: StartContext = { model: slot.model, conversationId: slot.id, signal: slot.startup.signal,
        currentTurn: () => slot.turn?.mcp, permissionTools: () => open(slot.state) ? slot.turn?.permissionTools : undefined,
        onUpdate: (update) => { dispatch(slot, { type: "update", update }); },
        onFailure: (error) => { dispatch(slot, { type: "failure", error }); },
        onPermissionRejected: () => { dispatch(slot, { type: "permission_rejected" }); } };
      const result = await deps.start(context);
      if (!result.ok) { dispatch(slot, { type: "failure", error: result.error }); return; }
      if (slot.state.type !== "starting") { await result.value.stop(); return; }
      slot.session = result.value;
      prompt(slot, turn, reply, text);
    };
    // Reserve the slot before the start adapter runs, even when it completes synchronously.
    slot.launch = Promise.resolve().then(launch).catch(() => { stop(slot, "start_failed"); }).finally(() => { starting = false; });
    slot.timer = schedule(limits.startTimeoutMs, () => { dispatch(slot, { type: "failure", error: "start_timeout" }); });
    listen(slot, reply);
  };

  const submit = (model: string, input: unknown, reply: AgyConversationReply): Outcome => {
    if (closed) return err("relay_shutting_down");
    if (reply.signal.aborted) return err("conversation_busy");
    const envelope = readAgyEnvelope(input);
    if (!envelope.ok) return envelope;
    const { prefix, suffix, resultIds, hasResults } = splitAgyRequest(envelope.value.messages);
    const orphan = resultIds.some((id) => liveIds.get(id)?.state.type !== "held");
    const prior = readAgyHistory(prefix);
    const priorKey = prior.ok ? hashAgyHistory(model, prior.value) : prior;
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
    if (matched !== undefined && (matched.state.type === "held" || !hasResults)) {
      return dispatch(matched, { type: "request", body, reply, tail: newTail, key: key.value, base: priorKey.value });
    }
    if (!history.some(({ role }) => role === "user")) return err("invalid_request");
    if (starting) return err("busy");
    const live = [...slots].filter(({ state }) => state.type !== "dead");
    let evict: Slot | undefined;
    if (live.length >= limits.maxLiveProcesses) {
      for (const slot of live) {
        if (slot.state.type !== "idle") continue;
        if (evict?.state.type !== "idle" || slot.state.since < evict.state.since) evict = slot;
      }
      if (evict === undefined) return err("process_cap");
    }
    if (live.filter(({ state }) => active(state)).length >= limits.maxActivePrompts) return err("busy");
    if (slots.size >= limits.maxConversations) {
      const dead = [...slots].find(({ state }) => state.type === "dead");
      if (dead === undefined) return err("conversation_cap");
      slots.delete(dead);
    }
    const text = renderAgyHistory(body.systemText, history, limits.maxPromptBytes);
    if (!text.ok) return text;
    if (next >= Number.MAX_SAFE_INTEGER) return err("conversation_cap");
    start({ id: `agy-${++next}`, model, toolDigest: body.toolDigest, systemDigest: body.systemDigest,
      startup: new AbortController(), state: { type: "starting", reply } }, body, key.value, text.value, reply, evict);
    return ok(undefined);
  };
  return { submit, close: async (): Promise<void> => {
    closed = true;
    for (const slot of slots) dispatch(slot, { type: "shutdown" });
    await Promise.all([...slots].map(({ cleanup }) => cleanup));
    slots.clear();
  } };
};
