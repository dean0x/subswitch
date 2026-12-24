import assert from "node:assert/strict";
import { createAcpConversations, type AcpConversationDeps, type AcpConversationLimits,
  type AcpConversationPolicy, type AcpConversationReply } from "../../src/acp-conversation.js";
import type { AcpToolUse } from "../../src/acp-history.js";
import type { AcpUsage } from "../../src/acp-usage.js";
import type { ObjectValue } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import { startCursorSession, type CursorCarry, type CursorSessionError, type CursorSessionOptions } from "../../src/cursor-session.js";
import { MODEL } from "./cursor-host-child.js";
import { createFakeHost, settle } from "./cursor-fake-host.js";

export const MINUTE_MS = 60_000;
export const READ = { name: "Read", input_schema: { type: "object" } };
export const EDIT = { name: "Edit", input_schema: { type: "object" } };
export const user = (content: string | readonly object[]) => ({ role: "user", content });
export const assistant = (content: string | readonly object[]) => ({ role: "assistant", content });
export const toolResult = (id: string, content: unknown = "answer", isError = false) =>
  ({ type: "tool_result", tool_use_id: id, content, is_error: isError });
export const toolCall = (call: number, modelStep: number, input: object = {}, name = "Read") =>
  ({ kind: "tool_call", call, modelStep, name, input });
export const count = (modelStep: number, input: number, output: number, cacheRead = 0, cacheWrite = 0) =>
  ({ kind: "usage", modelStep, counts: { input, output, cacheRead, cacheWrite } });

type Deps = AcpConversationDeps<CursorSessionError, never, CursorCarry>;
const limits = { maxHeldCalls: 32, maxConversations: 4, maxLiveProcesses: 4, maxActivePrompts: 4,
  conversationIdleMs: 240 * MINUTE_MS, toolCallWindowMs: 150, startTimeoutMs: 90_000, requestTimeoutMs: 10 * MINUTE_MS,
  streamIdleTimeoutMs: 5 * MINUTE_MS, maxPromptBytes: 4 * 1024 * 1024, maxRunOutputTokens: 32_000 } satisfies AcpConversationLimits;
/** The values that the route gives to the engine. */
const policy: AcpConversationPolicy<never, CursorSessionError> = {
  toolIdPrefix: "toolu_", conversationIdPrefix: "cursor-", resolveModel: (model) => model,
  bridgeTool: (call) => typeof call?.name === "string" ? call.name : undefined,
  admitPermission: ({ tool, tools }) => tools?.has(tool) === true,
  // The strictest form: each final status of a held call ends the chat.
  finalStatus: ({ status }, open, held) => open < held && status !== "pending",
  usageScope: "prompt", limitScope: "reply", fullSlots: "release_oldest_held", rotation: true, usageSource: "session",
  maxTurnCalls: 256, lostResults: () => "restart", unmatchedResults: "end", rememberFailure: () => false,
  reuseAfterCancel: true, repeat: "any", classifyEnd: (end) => ok(end), keepStartFault: () => false,
};

interface RigOptions extends Partial<AcpConversationLimits>, Partial<Pick<CursorSessionOptions, "maxConversationTokens">> {}

/** The real engine and the real host client, with one fake host process and one fake clock. */
export const engineRig = ({ maxConversationTokens = 2_000_000, ...options }: RigOptions = {}, fake = createFakeHost()) => {
  const engineLimits = { ...limits, ...options };
  const reports: string[] = [];
  const records: unknown[] = [];
  const logs: unknown[] = [];
  let ids = 0;
  const engine = createAcpConversations<CursorSessionError, never, CursorCarry>(engineLimits, {
    now: fake.clock.now, schedule: fake.clock.after,
    randomToolId: () => (++ids).toString(16).padStart(32, "0"),
    start: (context) => startCursorSession(context, {
      host: fake.host, clock: fake.clock, logger: { log: (...line) => { logs.push(line); } }, model: MODEL,
      conversationIdleMs: engineLimits.conversationIdleMs, maxRunOutputTokens: engineLimits.maxRunOutputTokens, maxConversationTokens,
    }),
    report: (error) => { reports.push(error); }, recordUsage: (sample) => { records.push(sample); },
  }, policy);
  const submit = async (messages: readonly object[], fields: ObjectValue = {}) => {
    const abort = new AbortController();
    const calls: AcpToolUse[] = [];
    const errors: string[] = [];
    const ends: string[] = [];
    const counts: AcpUsage[] = [];
    const text: string[] = [];
    const reply: AcpConversationReply<CursorSessionError> = {
      signal: abort.signal, begin: (usage) => { counts.push(usage); }, usage: (usage) => { counts.push(usage); },
      text: (delta) => { text.push(delta); }, tools: (batch) => { calls.push(...batch); },
      end: ({ stopReason }) => { ends.push(stopReason); }, fail: (code) => { errors.push(code); },
    };
    const sent = engine.submit("grok", { model: "grok", max_tokens: 32_000, messages, tools: [READ, EDIT], ...fields }, reply);
    await settle();
    return { abort, calls, errors, ends, counts, text, submitted: sent.ok ? "ok" : sent.error };
  };
  /** Send host events of a chat. */
  const emit = async (...events: readonly object[]) => emitTo(fake.child().last("send").chat, ...events);
  const emitTo = async (chat: number, ...events: readonly object[]) => { fake.child().emit(chat, ...events); await settle(); };
  const kinds = (kind: string) => fake.child().kinds().filter((other) => other === kind).length;
  return { ...fake, engine, submit, emit, emitTo, kinds, reports, records, logs };
};
export type EngineRig = ReturnType<typeof engineRig>;
export type EngineReply = Awaited<ReturnType<EngineRig["submit"]>>;

/** Start a chat, and hold the given calls. */
export const holdCalls = async (rig: EngineRig, ...events: readonly object[]) => {
  const first = [user("start")];
  const reply = await rig.submit(first);
  assert.equal(reply.submitted, "ok");
  await rig.emit(...events);
  await rig.advance(150);
  return { reply, history: [...first, assistant(reply.calls)] };
};

type Context = Parameters<Deps["start"]>[0];
type Turn = NonNullable<ReturnType<Context["currentTurn"]>>;
type Held = Parameters<Turn["hold"]>[0];
/** A session with no engine. The context keeps what the session gives it. */
export const contextOf = (names: readonly string[] = ["Read"], carry?: CursorCarry) => {
  const startup = new AbortController();
  const updates: ObjectValue[] = [];
  const failures: string[] = [];
  const held: Held[] = [];
  const lost: Held[] = [];
  const refusal: { code?: "conversation_busy" } = {};
  const turn: Turn = {
    tools: names.map((name) => ({ name, inputSchema: { type: "object" } })), callWindow: () => "open",
    hold: (call) => { held.push(call); return refusal.code === undefined ? ok(undefined) : err(refusal.code); }, lost: (call) => { lost.push(call); }, fail: () => {},
  };
  const context: Context = {
    ...(carry === undefined ? {} : { carry }),
    model: "grok", conversationId: "cursor-1", maxTurnCalls: 256, signal: startup.signal,
    retainUntil: () => {}, currentTurn: () => turn, admitPermission: () => true, permissionTools: () => undefined,
    onUpdate: (update) => { updates.push(update); }, onFailure: (error) => { failures.push(error); }, onPermissionRejected: () => {},
  };
  return { context, startup, updates, failures, held, lost, refusal };
};

export const sessionRig = async (options: Partial<CursorSessionOptions> = {}, fake = createFakeHost()) => {
  const side = contextOf();
  const started = await startCursorSession(side.context, {
    host: fake.host, clock: fake.clock, logger: { log: () => {} }, model: MODEL,
    conversationIdleMs: 240 * MINUTE_MS, maxRunOutputTokens: 32_000, maxConversationTokens: 2_000_000, ...options,
  });
  if (!started.ok) throw new Error(`The session did not start: ${started.error}`);
  const session = started.value;
  const prompt = async (text = "prompt") => {
    const done = session.prompt(text, undefined).then((result) => result.ok ? result.value.stopReason : result.error);
    await settle();
    return done;
  };
  /** Start a run and keep it open. */
  const run = async (text?: string) => {
    const state: { end?: string } = {};
    void session.prompt(text ?? "prompt", undefined).then((result) => { state.end = result.ok ? result.value.stopReason : result.error; });
    await settle();
    return state;
  };
  const emit = async (...events: readonly object[]) => { fake.child().emit(fake.child().last("send").chat, ...events); await settle(); };
  return { ...fake, ...side, session, prompt, run, emit };
};
export const codeOfStart = async (side: ReturnType<typeof contextOf>, options: Partial<CursorSessionOptions> = {}, fake = createFakeHost()) => {
  const started = await startCursorSession(side.context, {
    host: fake.host, clock: fake.clock, logger: { log: () => {} }, model: MODEL,
    conversationIdleMs: MINUTE_MS, maxRunOutputTokens: 32_000, maxConversationTokens: 1_000, ...options,
  });
  return started.ok ? "ok" : started.error;
};
