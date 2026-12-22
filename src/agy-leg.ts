import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { createAgyAcp, type AgyAcpFact } from "./agy-acp.js";
import { agyBridgeKey, type AgyHookEvidence, type AgyPrevention } from "./agy-controls.js";
import { createAgyConversations, type AgyConversationDeps, type AgyConversationReply, type AgySession } from "./agy-conversation.js";
import { AGY_ERRORS, type AgyErrorCode } from "./agy-errors.js";
import type { AgyToolUse } from "./agy-history.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import { object } from "./plain-object.js";
import type { AgyMcp } from "./agy-mcp.js";
import { isAgyBridgeName } from "./agy-rpc.js";
import type { AgyProcess, AgyRunner } from "./agy-runner.js";
import { AgyUsageRecorder, type AgyUsage } from "./agy-usage.js";
import type { AgyWorkspaces } from "./agy-workspace.js";
import { estimateTokens } from "./codex-request.js";
import type { Config } from "./config.js";
import { SYNTHESIZED_HEADER, SYNTHESIZED_MARKER, toAnthropicErrorBody, toAnthropicErrorSse } from "./errors.js";
import type { Logger } from "./logger.js";
import { AGY_EVENTS } from "./provider-events.js";
import type { ProviderHandler } from "./provider-handler.js";
import { respondJson } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";

export interface AgyLegRuntime {
  readonly runner: Pick<AgyRunner, "start">;
  readonly workspaces: AgyWorkspaces;
  readonly port: number;
  readonly stateDir: string;
}

export interface AgyLegProbe {
  readonly admitPrompt: () => boolean;
  readonly admitResults: NonNullable<AgyConversationDeps["admitResults"]>;
  readonly admitTools?: AgyConversationDeps["admitTools"];
  readonly onCleanCancel?: AgyConversationDeps["onCleanCancel"];
  readonly onPrevention?: AgyConversationDeps["reportPrevention"];
  readonly onUsage?: AgyConversationDeps["recordUsage"];
  readonly onFact?: (fact: AgyAcpFact) => void;
  readonly onError?: (error: AgyErrorCode) => void;
  readonly awaitRefusal?: AgyConversationDeps["awaitRefusal"];
}

interface AgyLegOptions {
  readonly probe?: AgyLegProbe;
  readonly prepare: () => Promise<Result<AgyLegRuntime, AgyErrorCode>>;
  readonly mcp: Pick<AgyMcp, "bind">;
  readonly provider: Config["providers"]["agy"];
  readonly pingIntervalMs: number;
  readonly logger: Pick<Logger, "log">;
  readonly now?: () => number;
  readonly scheduleGroupCheck?: (ms: number, check: () => void) => () => void;
  readonly onStart?: () => void;
  readonly onPrevention?: (result: AgyPrevention, hook: AgyHookEvidence) => void;
}

const unavailable = (res: ServerResponse): boolean => res.destroyed || res.writableEnded;
export const replyAgyFailure = (res: ServerResponse, error: AgyErrorCode, detail?: string): void => {
  if (unavailable(res)) return;
  const { status, type, headers } = AGY_ERRORS[error];
  const text = detail ?? AGY_ERRORS[error].text;
  if (res.headersSent) res.end(toAnthropicErrorSse(type, text));
  else respondJson(res, status, toAnthropicErrorBody(type, text), headers);
};

const frame = (event: string, fields: object = {}): string => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...fields })}\n\n`;
const PING = frame("ping");
const wireUsage = ({ inputTokens, outputTokens }: AgyUsage) => ({ input_tokens: inputTokens, output_tokens: outputTokens });
type StopReason = "end_turn" | "max_tokens" | "tool_use" | "refusal";

const createReply = (res: ServerResponse, model: string, stream: boolean, pingIntervalMs: number) => {
  const controller = new AbortController();
  const id = `msg_agy_${randomUUID()}`;
  const message = { id, type: "message", role: "assistant", model } as const;
  let resolve = (): void => {};
  const done = new Promise<void>((complete) => { resolve = complete; });
  let ping: ReturnType<typeof setInterval> | undefined;
  let finished = false;
  let started = false;
  let textOpen = false;
  let usage: AgyUsage = { inputTokens: 0, outputTokens: 0, source: "estimate" };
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
  const send = (stop_reason: StopReason, calls: readonly AgyToolUse[] = []): void => {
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
  const reply: AgyConversationReply = {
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
    fail: (error, detail) => { if (!finished) { finish(); replyAgyFailure(res, error, detail); } },
  };
  return { reply, done };
};

type WaitForGroup = (gone: () => boolean, remove: () => Promise<void>) => Promise<void> | undefined;

const startSession = (options: AgyLegOptions, ready: AgyLegRuntime, waitForGroup: WaitForGroup):
AgyConversationDeps["start"] => async (context) => {
  const { workspaces, runner, port } = ready;
  const { mcp, provider } = options;
  const { signal } = context;
  if (signal.aborted) return err("relay_shutting_down");
  const created = await workspaces.create(context.currentTurn()?.tools.map(({ name }) => name));
  if (!created.ok) return err(created.error.code);
  const workspace = created.value;
  const remove = async (): Promise<void> => {
    const removed = await workspaces.remove(workspace);
    if (!removed.ok) options.logger.log("warn", AGY_EVENTS.controlsUnavailable);
  };
  const checked = await workspaces.check(workspace);
  if (!checked.ok || !isAgyBridgeName(workspace.bridgeName) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    await remove();
    return err("controls_unavailable");
  }
  if (signal.aborted) { await remove(); return err("relay_shutting_down"); }
  // Reserve this binding before any child starts. Its lifetime belongs to that one start.
  let settleLifetime = (_exit: Awaited<AgyProcess["exited"]>): void => {};
  const exited: AgyProcess["exited"] = new Promise((resolve) => { settleLifetime = resolve; });
  const binding = mcp.bind({ port, bridgeName: workspace.bridgeName, process: { exited }, conversationId: context.conversationId,
    maxHeldCalls: provider.maxHeldCalls, holdTimeoutMs: provider.holdTimeoutMs, currentTurn: context.currentTurn });
  if (!binding.ok) { await remove(); return binding; }
  const pending = await workspaces.markPending(workspace);
  if (!pending.ok) {
    settleLifetime(err("start_failed"));
    binding.value.revoke();
    await remove();
    return err(pending.error.code);
  }
  // The runner checks the version and the verified executable layout before it starts ACP.
  const process = await runner.start(workspace.cwd, signal);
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
  let hookEvidence: AgyHookEvidence = "evidence_unavailable";
  let stopped: Promise<void> | undefined;
  const stop: AgySession["stop"] = (inspectEvidence = false) => stopped ??= (async () => {
    child.killGroup();
    binding.value.revoke();
    await child.exited;
    if (inspectEvidence) hookEvidence = (await workspaces.readEvidence(workspace)).status;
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
    const acp = createAgyAcp(child, { ...context, bridgeName: workspace.bridgeName, tools: context.permissionTools,
      ...(options.probe === undefined ? {} : { admitPrompt: options.probe.admitPrompt }),
      ...(options.probe?.onFact === undefined ? {} : { onFact: options.probe.onFact }) });
    const opened = await acp.open({ cwd: workspace.cwd, server, model: context.model, timeoutMs: provider.startTimeoutMs });
    if (!opened.ok) { await stop(); return opened; }
    const checkControls: AgySession["checkControls"] = async (phase) => {
      if (!(await workspaces.check(workspace)).ok) return err("controls_unavailable");
      const evidence = await workspaces.readEvidence(workspace, phase !== "answer");
      if (evidence.status === "deny_present") return err("builtin_tool_blocked");
      if (evidence.status !== "no_deny_record") return err("controls_unavailable");
      if (typeof phase !== "string") {
        const needed = new Map<string, number>();
        for (const name of phase) {
          const key = agyBridgeKey(workspace.bridgeName, name);
          const count = (needed.get(key) ?? 0) + 1;
          if ((evidence.allows.get(key) ?? 0) < count) return err("controls_unavailable");
          needed.set(key, count);
        }
      }
      return ok(undefined);
    };
    const prompt: AgySession["prompt"] = async (text, timeoutMs) => {
      const result = await acp.prompt([{ type: "text", text }], timeoutMs);
      if (!result.ok) return result;
      // A denial does not prove that agy stopped the tool.
      const evidence = await workspaces.readEvidence(workspace);
      if (evidence.status === "deny_present") return err("builtin_tool_blocked");
      return evidence.status === "evidence_unavailable" ? err("controls_unavailable") : result;
    };
    return ok({ bridgeName: workspace.bridgeName, checkControls, prompt,
      revoke: binding.value.revoke, cancel: acp.cancel, stop, hookEvidence: () => hookEvidence });
  } finally { signal.removeEventListener("abort", abort); }
};

export const createAgyLeg = (options: AgyLegOptions): ProviderHandler & { close(): Promise<void> } => {
  const { provider, pingIntervalMs, logger, now, onStart } = options;
  const scheduleGroupCheck = options.scheduleGroupCheck ?? ((ms, check) => {
    const timer = setInterval(check, ms).unref();
    return () => { clearInterval(timer); };
  });
  const groupChecks = new Set<() => void>();
  let closing = false;
  const waitForGroup: WaitForGroup = (gone, remove) => {
    if (closing) return undefined;
    return new Promise<void>((resolve) => {
      const cancel = scheduleGroupCheck(AGY_FIXED_LIMITS.processGroupCheckIntervalMs, () => {
        if (!gone()) return;
        cancel();
        groupChecks.delete(cancel);
        void remove().then(resolve, () => { logger.log("warn", AGY_EVENTS.controlsUnavailable); resolve(); });
      });
      groupChecks.add(cancel);
    });
  };
  let recorder: AgyUsageRecorder | undefined;
  let preparation: Promise<Result<AgyConversationDeps["start"], AgyErrorCode>> | undefined;
  const prepare = () => preparation ??= Promise.resolve().then(options.prepare).then((ready) => {
    if (!ready.ok) { preparation = undefined; return ready; }
    recorder = new AgyUsageRecorder(ready.value.stateDir, ready.value.port, logger);
    return ok(startSession(options, ready.value, waitForGroup));
  }, () => {
    preparation = undefined;
    return err("start_failed" as const);
  });
  const report = (error: AgyErrorCode): void => {
    logger.log("warn", AGY_ERRORS[error].event);
    options.probe?.onError?.(error);
  };
  const conversations = createAgyConversations(provider, {
    ...(options.probe === undefined ? {} : { admitResults: options.probe.admitResults }),
    ...(options.probe?.admitTools === undefined ? {} : { admitTools: options.probe.admitTools }),
    ...(options.probe?.onCleanCancel === undefined ? {} : { onCleanCancel: options.probe.onCleanCancel }),
    ...(options.probe?.awaitRefusal === undefined ? {} : { awaitRefusal: options.probe.awaitRefusal }),
    ...(now === undefined ? {} : { now }), ...(onStart === undefined ? {} : { onStart }),
    start: async (context) => {
      const ready = await prepare();
      return ready.ok ? ready.value(context) : ready;
    },
    report, recordUsage: (sample) => { recorder?.record(sample); options.probe?.onUsage?.(sample); },
    reportPrevention: (result, hook, searchWeb) => {
      logger.log("warn", result === "refused_by_agy" ? AGY_EVENTS.refusedByAgy : AGY_EVENTS.preventionUnknown);
      options.onPrevention?.(result, hook);
      options.probe?.onPrevention?.(result, hook, searchWeb);
    },
  });
  return {
    handleMessages: async (_req, res, _raw, parsed, model) => {
      const { reply, done } = createReply(res, model, object(parsed)?.stream === true, pingIntervalMs);
      const admitted = conversations.submit(model, parsed, reply);
      if (!admitted.ok) { report(admitted.error); reply.fail(admitted.error); }
      await done;
      return undefined;
    },
    handleCountTokens: (_req, res, raw) => { respondJson(res, 200, JSON.stringify({ input_tokens: estimateTokens(raw) })); },
    close: async () => {
      closing = true;
      for (const cancel of groupChecks) cancel();
      groupChecks.clear();
      await conversations.close();
      await recorder?.flush();
    },
  };
};
