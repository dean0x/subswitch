import type { AcpConversationDeps, AcpSession } from "./acp-conversation.js";
import type { McpTool, McpToolResult } from "./acp-rpc.js";
import type { CursorHost, CursorHostFault } from "./cursor-host.js";
import type { CursorChatOptions, CursorHostClock } from "./cursor-host-connection.js";
import { CURSOR_CHANNEL_LIMITS, CURSOR_RUN_STEPS, type CursorJsonObject } from "./cursor-host-protocol.js";
import type { CursorHostEvent, CursorHostRun, CursorHostRunEnd } from "./cursor-host-run.js";
import { CURSOR_CALL_LIMITS, createCursorSessionCalls, toolInputBytes, type CursorSessionCalls } from "./cursor-session-calls.js";
import { createCursorSessionUsage } from "./cursor-session-usage.js";
import type { Logger } from "./logger.js";
import type { ObjectValue } from "./plain-object.js";
import { CURSOR_EVENTS } from "./provider-events.js";
import { err, ok } from "./result.js";

const MIB = 1024 * 1024;
export const CURSOR_SESSION_LIMITS = {
  /** The next tool results move the chat to a new run at one of these numbers. */
  rotateModelSteps: 200, rotateToolCalls: 200, rotateOutputTokens: 200_000,
  /** The channel takes no larger number. A run can outlive a change of the output cap, so its limit does not use the cap. */
  runOutputTokens: 328_000,
  replyBytes: 64 * MIB,
  /** The cost of an event with no text and no tool input. */
  eventBytes: 256,
} as const;

type HostCode = CursorHostFault | Extract<CursorHostRunEnd, { kind: "run_fault" }>["code"];
/** Closed codes only. The engine adds its own codes. */
export type CursorSessionError = Exclude<HostCode, "provider_refusal">
  | "provider_refused" | "conversation_tokens_exceeded" | "tool_name_unsupported";
/** The token total of a chat that moves to a new run. */
export type CursorCarry = { readonly tokens: number };
export type CursorSession = AcpSession<CursorSessionError, never, CursorCarry>;
type StartSession = AcpConversationDeps<CursorSessionError, never, CursorCarry>["start"];
type Failure = Parameters<Parameters<StartSession>[0]["onFailure"]>[0];
type PromptResult = Awaited<ReturnType<CursorSession["prompt"]>>;

export interface CursorSessionOptions {
  readonly host: Pick<CursorHost, "create" | "has" | "check" | "send" | "answer" | "cancel" | "close">;
  readonly clock: Pick<CursorHostClock, "after">;
  readonly logger: Pick<Logger, "log">;
  readonly model: CursorChatOptions["model"];
  readonly conversationIdleMs: number;
  readonly maxConversationTokens: number;
  /** Move to a new run after fewer model steps. No setting of a user reaches this, and it never raises the limit. */
  readonly rotateModelSteps?: number;
}

interface ActiveRun {
  readonly calls: CursorSessionCalls;
  /** The run gets no more input, and only its counts are of use. */
  ending: boolean;
  cancelled: boolean;
  failure?: Failure;
}

const toError = (code: HostCode): CursorSessionError => code === "provider_refusal" ? "provider_refused" : code;

/** The SDK gets each client name with no change. "task" is a tool of the SDK, and the host stops a run for that name. */
const isSdkToolName = (name: string): boolean => /^[A-Za-z0-9_-]{1,128}$/u.test(name) && name !== "task";
const sdkTools = (tools: readonly McpTool[]): CursorChatOptions["tools"] => tools.map(({ name, description, inputSchema }) => ({
  // The channel codec checks each value of the schema.
  name, ...(description === undefined ? {} : { description }), inputSchema: inputSchema as CursorJsonObject,
}));

const eventCost = (event: CursorHostEvent): number => {
  if (event.kind === "text_delta") return Buffer.byteLength(event.text);
  return event.kind === "tool_call" ? toolInputBytes(event) : CURSOR_SESSION_LIMITS.eventBytes;
};

/** Make one chat in the host, and give it to the engine as a session. */
export const startCursorSession = async (
  context: Parameters<StartSession>[0], options: CursorSessionOptions,
): ReturnType<StartSession> => {
  const { host, clock, logger, maxConversationTokens } = options;
  const { signal } = context;
  const rotateModelSteps = Math.min(options.rotateModelSteps ?? Infinity, CURSOR_SESSION_LIMITS.rotateModelSteps);
  const tools = sdkTools(context.currentTurn()?.tools ?? []);
  if (!tools.every(({ name }) => isSdkToolName(name))) return err("tool_name_unsupported");
  const usage = createCursorSessionUsage(Buffer.byteLength(JSON.stringify(tools)), context.carry?.tokens ?? 0);
  const overBudget = (): boolean => usage.spent() > maxConversationTokens;
  if (overBudget()) return err("conversation_tokens_exceeded");
  if (signal.aborted) return err("relay_shutting_down");
  const created = await host.create({ model: options.model, tools });
  if (!created.ok) return err(toError(created.error));
  const chat = created.value;
  const isOpen = (): boolean => host.has?.(chat) !== false;
  // The slot can go while the host makes the chat. An abort then has no event for a new listener.
  if (signal.aborted) {
    await host.close(chat);
    return err("relay_shutting_down");
  }

  let active: ActiveRun | undefined;
  let playing: Promise<PromptResult> | undefined;
  let stopped: Promise<void> | undefined;
  let replyBytes = 0;
  /** The start of the chat checked the sign-in for its first prompt. */
  let signInChecked = true;

  /** Settle each held call and stop the run, one time. The host gives its fixed error to the calls that it still holds. */
  const endRun = (run: ActiveRun): boolean => {
    if (run.ending) return false;
    run.ending = true;
    run.calls.close();
    // The host client has a limit for each cancel, and the end of the run comes from the reader.
    host.cancel(chat).catch(() => {});
    return true;
  };
  const fail = (run: ActiveRun, error: Failure): void => {
    if (run.ending) return;
    run.failure = error;
    endRun(run);
    context.onFailure(error);
  };
  const sendAnswer = (run: ActiveRun, call: number, { content, isError = false }: McpToolResult): void => {
    const refused = (code: HostCode): void => fail(run, code === "message_refused" ? "tool_result_too_large" : toError(code));
    host.answer(chat, call, { content: [...content], isError }).then(
      (sent) => { if (!sent.ok) refused(sent.error); }, () => refused("run_failed"));
  };

  const accept = (run: ActiveRun, event: CursorHostEvent): void => {
    // The counts of a stopped run are still of use.
    if (run.ending && event.kind !== "usage") return;
    replyBytes += eventCost(event);
    if (replyBytes > CURSOR_SESSION_LIMITS.replyBytes) return fail(run, "run_limit_reached");
    switch (event.kind) {
      case "text_delta":
        usage.visible(Buffer.byteLength(event.text));
        return context.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.text } });
      case "tool_call": return run.calls.add(event);
      case "hidden_usage":
        usage.hidden(event.bytes);
        break;
      case "usage":
        usage.counted(event.modelStep, event.counts);
        break;
      case "summary_started": return logger.log("info", CURSOR_EVENTS.summaryStarted);
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
    // The engine reads the new numbers from usage.reply and checks its output limit.
    if (!run.ending) context.onUpdate({ sessionUpdate: "usage_update" });
  };

  /** Read without a pause, because the queue of the host client has a limit. */
  const readRun = async (run: ActiveRun, events: CursorHostRun): Promise<CursorHostRunEnd> => {
    for (let i = 0; i < CURSOR_CHANNEL_LIMITS.runEvents; i++) {
      const next = await events.next();
      if (next.kind === "run_end" || next.kind === "run_fault") return next;
      accept(run, next);
    }
    fail(run, "run_limit_reached");
    return events.ended;
  };
  const resultOf = (run: ActiveRun, end: CursorHostRunEnd): PromptResult => {
    if (run.failure !== undefined) return err(run.failure);
    if (end.kind === "run_fault") return err(toError(end.code));
    if (end.outcome === "completed") return ok({ stopReason: "end_turn" });
    return run.cancelled ? ok({ stopReason: "cancelled" }) : err("run_failed");
  };
  const play = async (run: ActiveRun, text: string): Promise<PromptResult> => {
    try {
      const sent = await host.send(chat, text, { maxSteps: CURSOR_RUN_STEPS, maxOutputTokens: CURSOR_SESSION_LIMITS.runOutputTokens });
      // The channel takes 4 MiB of text, and its JSON form must fit in one line. It never shortens a prompt.
      if (!sent.ok) return err(run.failure ?? (sent.error === "message_refused" ? "prompt_too_large" : toError(sent.error)));
      const end = await readRun(run, sent.value);
      usage.endRun(end.kind === "run_end" && end.outcome === "completed", end.counts);
      return resultOf(run, end);
    } finally {
      run.ending = true;
      run.calls.close();
    }
  };

  const makeRun = (turn: NonNullable<ReturnType<typeof context.currentTurn>>): ActiveRun => {
    const run: ActiveRun = {
      ending: false, cancelled: false,
      calls: createCursorSessionCalls({
        turn, clock, usage, holdTimeoutMs: Math.min(CURSOR_CALL_LIMITS.holdMs, options.conversationIdleMs),
        update: (update: ObjectValue) => context.onUpdate(update),
        send: (call, result) => sendAnswer(run, call, result),
        fail: (error) => fail(run, error),
        expire: () => {
          run.failure = "tool_call_lost";
          endRun(run);
        },
      }),
    };
    return run;
  };

  const session: CursorSession = {
    bridgeName: "cursor",
    resume: {
      isOpen,
      replaceOnCheckError: (error) => error === "chat_ended" || (error === "host_stopped" && !isOpen()),
    },
    async checkControls(phase) {
      if (typeof phase !== "string") {
        // The engine asks with the tool names at the moment when it closes the call window.
        active?.calls.finishStep();
        replyBytes = 0;
        return ok(undefined);
      }
      if (overBudget()) return err("conversation_tokens_exceeded");
      if (phase !== "prompt") return ok(undefined);
      if (!signInChecked) {
        if (!isOpen()) return err("chat_ended");
        const checked = await host.check(chat);
        if (!checked.ok) return err(toError(checked.error));
      }
      signInChecked = false;
      usage.expectPrompt();
      return ok(undefined);
    },
    async prompt(text) {
      const turn = context.currentTurn();
      if (turn === undefined) return err("chat_ended");
      if (active !== undefined) return err("chat_busy");
      usage.startRun(Buffer.byteLength(text));
      replyBytes = 0;
      active = makeRun(turn);
      playing = play(active, text);
      try { return await playing; } finally { active = undefined; }
    },
    cancel() {
      if (active !== undefined && endRun(active)) active.cancelled = true;
      return ok(undefined);
    },
    revoke() { active?.calls.close(); },
    stop: () => stopped ??= (async () => {
      if (active !== undefined) endRun(active);
      // The counts of a cancelled run come with its end. The engine writes its record after this.
      await Promise.all([isOpen() ? host.close(chat) : undefined, playing?.catch(() => {})]);
    })(),
    rotation: {
      due: () => active !== undefined && (usage.lastStep() >= rotateModelSteps
        || active.calls.total() >= CURSOR_SESSION_LIMITS.rotateToolCalls
        || usage.runOutput() >= CURSOR_SESSION_LIMITS.rotateOutputTokens),
      carry: () => ({ tokens: usage.spent() }),
    },
    usage: { reply: usage.reply, final: usage.final },
  };
  return ok(session);
};
