import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { AcpBridgeOwner } from "./acp-bridge.js";
import type { AcpClientDeps, AcpFact, createAcpClient } from "./acp-client.js";
import type { AcpCarry, AcpConversationDeps, AcpConversationError, AcpConversationReply,
  AcpSession, AcpSubmitResult } from "./acp-conversation.js";
import type { AcpToolUse } from "./acp-history.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { isBridgeName, type McpHttpServer } from "./acp-rpc.js";
import { estimateUsage, type AcpUsage, type AcpUsageRecorder } from "./acp-usage.js";
import type { AcpStartTime, AcpWorkspaces } from "./acp-workspace.js";
import type { CliProcess } from "./cli-process.js";
import { SYNTHESIZED_HEADER, SYNTHESIZED_MARKER, toAnthropicErrorBody, toAnthropicErrorSse, type AnthropicError } from "./errors.js";
import type { AcpStopRecord } from "./acp-profile.js";
import type { Logger } from "./logger.js";
import { object } from "./plain-object.js";
import type { ProviderHandler } from "./provider-handler.js";
import { respondJson } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";

interface Workspace { readonly cwd: string; readonly bridgeName: string }
type LegError<E extends string> = E | "process_check_timeout";
type Code<E extends string> = LegError<E> | AcpConversationError;
type LegDeps<E extends string, H> = AcpConversationDeps<LegError<E>, H>;
type Session<E extends string, H> = AcpSession<LegError<E>, H>;
type Recorder = Pick<AcpUsageRecorder, "record" | "flush">;
type LegProcess = CliProcess<"process_exited" | "acp_protocol" | "start_failed"> & {
  readonly identity?: { readonly pid: number; readonly startTime: ReturnType<AcpStartTime>; readonly gone: () => boolean };
};

export interface AcpLegRuntime<W extends Workspace, E extends string, H> {
  readonly runner: { readonly start: (cwd: string, signal: AbortSignal,
    context: { readonly model: string; readonly workspace: W }) => Promise<AcpSubmitResult<LegError<E>, LegProcess>> };
  readonly workspaces: Pick<AcpWorkspaces<W, string>, "create" | "check" | "markPending" | "markStarted" | "remove">;
  readonly controls: {
    readonly checkControls: (workspace: W, phase: Parameters<Session<E, H>["checkControls"]>[0]) => Promise<Result<void, Code<E>>>;
    readonly afterPrompt: (workspace: W) => Promise<Result<void, Code<E>>>;
    readonly readStopEvidence: (workspace: W) => Promise<H>;
    readonly initialStopEvidence: H;
  };
  readonly port: number;
  readonly stateDir: string;
}

interface AcpLegErrorRow extends AnthropicError {
  readonly text: string;
  readonly event: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface AcpReplyLegProfile<E extends string, H, C extends AcpCarry = never> {
  readonly errors: Readonly<Record<E | AcpConversationError, AcpLegErrorRow>>;
  readonly messageIdPrefix: string;
  readonly createConversations: (deps: AcpConversationDeps<E, H, C>) => {
    readonly submit: (model: string, body: unknown, reply: AcpConversationReply<E>) => AcpSubmitResult<E>;
    readonly endHeldBy?: (body: unknown) => void;
    readonly close: () => Promise<void>;
  };
  /** By default a repeat uses the first row and its fixed text. */
  readonly repeatFailure?: (error: E | AcpConversationError, detail: string | undefined) =>
    { readonly error: E | AcpConversationError; readonly detail?: string };
}

type ReplyLegOptions<E extends string, H, C extends AcpCarry> = Omit<AcpConversationDeps<E, H, C>, "report"> & {
  readonly pingIntervalMs: number;
  readonly logger: Pick<Logger, "log">;
  readonly onError?: AcpConversationDeps<E, H, C>["report"];
};

export interface AcpLegProfile<E extends string, H> extends AcpReplyLegProfile<LegError<E>, H> {
  readonly events: { readonly controlsUnavailable: string; readonly reportSkipped?: string };
  readonly limits: { readonly maxHeldCalls: number; readonly holdTimeoutMs: number; readonly startTimeoutMs: number };
  readonly bind: (owner: AcpBridgeOwner<Code<E>> & { readonly process: Pick<LegProcess, "exited"> }) =>
    Result<{ readonly server: McpHttpServer; readonly revoke: () => void }, Code<E>>;
  readonly createClient: (child: LegProcess, deps: Omit<AcpClientDeps<LegError<E>>, "tools"> & {
    readonly permissionTools: AcpClientDeps<LegError<E>>["tools"];
  }) =>
    Pick<ReturnType<typeof createAcpClient<LegError<E>>>, "open" | "prompt" | "cancel"> & { readonly resolvedModel?: Session<E, H>["resolvedModel"] };
  readonly createRecorder: (stateDir: string, port: number, logger: Pick<Logger, "log">) => Recorder;
  /** By default a repeat uses the first row and its fixed text. */
  readonly repeatFailure?: (error: Code<E>, detail: string | undefined) => { readonly error: Code<E>; readonly detail?: string };
}

interface LegOptions<W extends Workspace, E extends string, H> extends Pick<LegDeps<E, H>, "now" | "onStart"> {
  readonly prepare: () => Promise<Result<AcpLegRuntime<W, E, H>, Code<E>>>;
  readonly pingIntervalMs: number;
  readonly logger: Pick<Logger, "log">;
  readonly scheduleGroupCheck?: (ms: number, check: () => void) => () => void;
  readonly probe?: {
    readonly admitResults?: LegDeps<E, H>["admitResults"];
    readonly admitTools?: LegDeps<E, H>["admitTools"];
    readonly onCleanCancel?: LegDeps<E, H>["onCleanCancel"];
    readonly awaitRefusal?: LegDeps<E, H>["awaitRefusal"];
    readonly admitPrompt?: () => boolean;
    readonly onFact?: (fact: AcpFact) => void;
    readonly onError?: (error: Code<E>) => void;
    readonly onUsage?: LegDeps<E, H>["recordUsage"];
  };
}

const unavailable = (res: ServerResponse): boolean => res.destroyed || res.writableEnded;
export const replyAcpFailure = (res: ServerResponse, { status, type, headers, text: fixedText }: AcpLegErrorRow, detail?: string): void => {
  if (unavailable(res)) return;
  const text = detail ?? fixedText;
  if (res.headersSent) res.end(toAnthropicErrorSse(type, text));
  else respondJson(res, status, toAnthropicErrorBody(type, text), headers);
};

const frame = (event: string, fields: object = {}): string => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...fields })}\n\n`;
const PING = frame("ping");
const wireUsage = ({ inputTokens, outputTokens }: AcpUsage) => ({ input_tokens: inputTokens, output_tokens: outputTokens });
type StopReason = "end_turn" | "max_tokens" | "tool_use" | "refusal";

const createReply = <E extends string>(res: ServerResponse, model: string, stream: boolean, pingIntervalMs: number,
  { messageIdPrefix, errors }: Pick<AcpReplyLegProfile<E, never>, "messageIdPrefix" | "errors">) => {
  const controller = new AbortController();
  const id = `${messageIdPrefix}${randomUUID()}`;
  const message = { id, type: "message", role: "assistant", model } as const;
  let resolve = (): void => {};
  const done = new Promise<void>((complete) => { resolve = complete; });
  let ping: ReturnType<typeof setInterval> | undefined;
  let finished = false;
  let started = false;
  let textOpen = false;
  let usage: AcpUsage = { inputTokens: 0, outputTokens: 0, source: "estimate" };
  const parts: string[] = [];
  const openStream = (): void => {
    if (res.headersSent) return;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache",
      [SYNTHESIZED_HEADER]: SYNTHESIZED_MARKER });
    res.socket?.setNoDelay(true);
  };
  const finish = (): void => {
    finished = true;
    clearInterval(ping);
    res.off("close", disconnect);
    resolve();
  };
  const disconnect = (): void => { finish(); controller.abort(); };
  if (unavailable(res)) disconnect();
  else res.once("close", disconnect);
  const write = (data: string): void => { if (!unavailable(res)) { openStream(); res.write(data); } };
  // The conversation bounds text and the bridge bounds tool inputs. Skip pings behind a slow reader.
  const startMessage = (): void => {
    if (started) return;
    started = true;
    write(frame("message_start", { message: { ...message, content: [], stop_reason: null, stop_sequence: null,
      usage: wireUsage({ ...usage, outputTokens: 0 }) } }));
  };
  const send = (stop_reason: StopReason, calls: readonly AcpToolUse[] = []): void => {
    if (finished) return;
    finish();
    if (unavailable(res)) return;
    if (!stream) {
      const content = parts.length === 0 ? calls : [{ type: "text", text: parts.join("") }, ...calls];
      respondJson(res, 200, JSON.stringify({ ...message, content, stop_reason, stop_sequence: null, usage: wireUsage(usage) }));
      return;
    }
    startMessage();
    if (textOpen) write(frame("content_block_stop", { index: 0 }));
    for (const [offset, { id: toolId, name, input }] of calls.entries()) {
      const index = offset + (textOpen ? 1 : 0);
      write(frame("content_block_start", { index, content_block: { type: "tool_use", id: toolId, name, input: {} } }));
      write(frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }));
      write(frame("content_block_stop", { index }));
    }
    write(frame("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: wireUsage(usage) }));
    res.end(frame("message_stop"));
  };
  const reply: AcpConversationReply<E> = {
    signal: controller.signal,
    streamOpen: () => res.headersSent,
    begin: (initial) => {
      usage = initial;
      if (stream && !finished) ping = setInterval(() => { if (!res.writableNeedDrain) write(PING); }, pingIntervalMs).unref();
    },
    usage: (sample) => { usage = sample; },
    text: (text) => {
      if (finished) return;
      if (!stream) { parts.push(text); return; }
      startMessage();
      if (!textOpen) {
        textOpen = true;
        write(frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
      }
      write(frame("content_block_delta", { index: 0, delta: { type: "text_delta", text } }));
    },
    tools: (calls) => { send("tool_use", calls); },
    end: ({ stopReason }) => { send(stopReason === "max_turn_requests" || stopReason === "cancelled" ? "end_turn" : stopReason); },
    fail: (error, detail) => { if (!finished) { finish(); replyAcpFailure(res, errors[error], detail); } },
  };
  return { reply, done };
};

type WaitForGroup = (gone: () => boolean, remove: () => Promise<void>) => Promise<void> | undefined;

const startSession = <W extends Workspace, E extends string, H>(
  { limits, events, bind, createClient }: AcpLegProfile<E, H>, { logger, probe }: LegOptions<W, E, H>,
  { workspaces, controls, runner, port }: AcpLegRuntime<W, E, H>, waitForGroup: WaitForGroup,
): LegDeps<E, H>["start"] => async (context) => {
  const { signal } = context;
  if (signal.aborted) return err("relay_shutting_down");
  const created = await workspaces.create(context.currentTurn()?.tools.map(({ name }) => name));
  if (!created.ok) return err(created.error.code);
  const workspace = created.value;
  const remove = async (): Promise<void> => {
    const removed = await workspaces.remove(workspace);
    if (!removed.ok) logger.log("warn", events.controlsUnavailable);
  };
  const checked = await workspaces.check(workspace);
  if (!checked.ok || !isBridgeName(workspace.bridgeName) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    await remove();
    return err("controls_unavailable");
  }
  if (signal.aborted) { await remove(); return err("relay_shutting_down"); }
  // Reserve this binding before any child starts. Its lifetime belongs to that one start.
  let settleLifetime = (_exit: Awaited<LegProcess["exited"]>): void => {};
  const exited: LegProcess["exited"] = new Promise((resolve) => { settleLifetime = resolve; });
  const binding = bind({ port, bridgeName: workspace.bridgeName, process: { exited }, conversationId: context.conversationId,
    maxHeldCalls: limits.maxHeldCalls, maxTurnCalls: context.maxTurnCalls, holdTimeoutMs: limits.holdTimeoutMs, currentTurn: context.currentTurn });
  if (!binding.ok) { await remove(); return binding; }
  const pending = await workspaces.markPending(workspace);
  if (!pending.ok) {
    settleLifetime(err("start_failed"));
    binding.value.revoke();
    await remove();
    return err(pending.error.code);
  }
  // The runner checks the version and the verified executable layout before it starts ACP.
  const process = await runner.start(workspace.cwd, signal, { model: context.model, workspace });
  if (!process.ok) {
    settleLifetime(err("start_failed"));
    binding.value.revoke();
    await remove();
    return process;
  }
  const child = process.value;
  void child.exited.then(settleLifetime);
  const abort = (): void => { child.killGroup(); };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const identity = child.identity;
  let hookEvidence = controls.initialStopEvidence;
  let stopped: Promise<void> | undefined;
  const stop: Session<E, H>["stop"] = (inspectEvidence = false) => stopped ??= (async () => {
    child.killGroup();
    binding.value.revoke();
    await child.exited;
    if (inspectEvidence) hookEvidence = await controls.readStopEvidence(workspace);
    if (identity === undefined || identity.gone()) await remove();
    else {
      const released = waitForGroup(identity.gone, remove);
      if (released !== undefined) context.retainUntil(released);
    }
  })();
  try {
    if (identity !== undefined) {
      const time = await identity.startTime;
      if (!time.ok) {
        await stop();
        switch (time.error) {
          case "timeout": return err("process_check_timeout");
          case "process_missing": return err("process_exited");
          case "query_failed": return err("controls_unavailable");
        }
      }
      if (!(await workspaces.markStarted(workspace, identity.pid, time.value)).ok) {
        await stop();
        return err("controls_unavailable");
      }
    }
    if (signal.aborted) { await stop(); return err("relay_shutting_down"); }
    const { server } = binding.value;
    const acp = createClient(child, { ...context, bridgeName: workspace.bridgeName,
      ...(probe?.admitPrompt === undefined ? {} : { admitPrompt: probe.admitPrompt }),
      ...(probe?.onFact === undefined ? {} : { onFact: probe.onFact }) });
    const opened = await acp.open({ cwd: workspace.cwd, server, model: context.model, timeoutMs: limits.startTimeoutMs });
    if (!opened.ok) { await stop(); return opened; }
    const checkControls: Session<E, H>["checkControls"] = (phase) => controls.checkControls(workspace, phase);
    const prompt: Session<E, H>["prompt"] = async (text, timeoutMs) => {
      if (timeoutMs === undefined) return err("acp_protocol");
      const result = await acp.prompt([{ type: "text", text }], timeoutMs);
      if (!result.ok) return result;
      const checked = await controls.afterPrompt(workspace);
      return checked.ok ? result : checked;
    };
    return ok({ bridgeName: workspace.bridgeName, checkControls, prompt,
      ...(acp.resolvedModel === undefined ? {} : { resolvedModel: acp.resolvedModel }),
      revoke: binding.value.revoke, cancel: acp.cancel, stop, hookEvidence: () => hookEvidence,
      ...(child.errorOutputBytes === undefined ? {} : { errorOutputBytes: child.errorOutputBytes }) });
  } finally { signal.removeEventListener("abort", abort); }
};

export const createAcpLeg = <W extends Workspace, E extends string, H>(profile: AcpLegProfile<E, H>, options: LegOptions<W, E, H>):
ProviderHandler & { close(): Promise<void> } => {
  const { events, createRecorder } = profile;
  const { pingIntervalMs, logger, now, onStart, probe } = options;
  const scheduleGroupCheck = options.scheduleGroupCheck ?? ((ms, check) => {
    const timer = setInterval(check, ms).unref();
    return () => { clearInterval(timer); };
  });
  const groupChecks = new Set<() => void>();
  let closing = false;
  const waitForGroup: WaitForGroup = (gone, remove) => {
    if (closing) return undefined;
    return new Promise<void>((resolve) => {
      const cancel = scheduleGroupCheck(ACP_FIXED_LIMITS.processGroupCheckIntervalMs, () => {
        if (!gone()) return;
        cancel();
        groupChecks.delete(cancel);
        void remove().then(resolve, () => { logger.log("warn", events.controlsUnavailable); resolve(); });
      });
      groupChecks.add(cancel);
    });
  };
  let recorder: Recorder | undefined;
  let preparation: Promise<Result<LegDeps<E, H>["start"], Code<E>>> | undefined;
  const prepare = () => preparation ??= Promise.resolve().then(options.prepare).then((ready) => {
    if (!ready.ok) { preparation = undefined; return ready; }
    recorder = createRecorder(ready.value.stateDir, ready.value.port, logger);
    return ok(startSession(profile, options, ready.value, waitForGroup));
  }, () => {
    preparation = undefined;
    return err("start_failed" as const);
  });
  const leg = createAcpReplyLeg<LegError<E>, H>(profile, {
    pingIntervalMs, logger,
    ...(probe?.onError === undefined ? {} : { onError: probe.onError }),
    ...(probe?.admitResults === undefined ? {} : { admitResults: probe.admitResults }),
    ...(probe?.admitTools === undefined ? {} : { admitTools: probe.admitTools }),
    ...(probe?.onCleanCancel === undefined ? {} : { onCleanCancel: probe.onCleanCancel }),
    ...(probe?.awaitRefusal === undefined ? {} : { awaitRefusal: probe.awaitRefusal }),
    ...(now === undefined ? {} : { now }), ...(onStart === undefined ? {} : { onStart }),
    start: async (context) => {
      const ready = await prepare();
      return ready.ok ? ready.value(context) : ready;
    },
    reportSkip: skipSource => { if (events.reportSkipped !== undefined) logger.log("info", events.reportSkipped, { skipSource }); },
    recordUsage: (sample) => { recorder?.record(sample); probe?.onUsage?.(sample); },
  });
  return {
    ...leg,
    close: async () => {
      closing = true;
      for (const cancel of groupChecks) cancel();
      groupChecks.clear();
      await leg.close();
      await recorder?.flush();
    },
  };
};

export const createAcpReplyLeg = <E extends string, H, C extends AcpCarry = never>(
  profile: AcpReplyLegProfile<E, H, C>, { pingIntervalMs, logger, onError, ...deps }: ReplyLegOptions<E, H, C>,
): ProviderHandler & { endHeldBy(body: unknown): void; close(): Promise<void> } => {
  const { errors, repeatFailure, createConversations } = profile;
  const report = (error: E | AcpConversationError, stop?: AcpStopRecord): void => {
    if (stop === undefined) logger.log("warn", errors[error].event);
    else logger.log("warn", errors[error].event, stop);
    onError?.(error, stop);
  };
  const conversations = createConversations({ ...deps, report });
  return {
    handleMessages: async (_req, res, _raw, parsed, model) => {
      const { reply, done } = createReply<E>(res, model, object(parsed)?.stream === true, pingIntervalMs, profile);
      const admitted = conversations.submit(model, parsed, reply);
      if (!admitted.ok) {
        const { error, detail } = admitted.repeat === true
          ? (repeatFailure?.(admitted.error, admitted.detail) ?? { error: admitted.error })
          : admitted;
        report(error);
        reply.fail(error, detail);
      }
      await done;
      return undefined;
    },
    handleCountTokens: (_req, res, raw) => { respondJson(res, 200, JSON.stringify({ input_tokens: estimateUsage(raw.length).inputTokens })); },
    endHeldBy: (body) => { conversations.endHeldBy?.(body); },
    close: conversations.close,
  };
};
