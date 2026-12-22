import type { ServerResponse } from "node:http";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { buildInstructions } from "./anthropic-parse.js";
import { AnthropicMessageSchema } from "./anthropic-wire-types.js";
import { aggregateFrames } from "./codex-response.js";
import type { CursorProviderConfig } from "./config.js";
import { CURSOR_KILL_GRACE_MS } from "./cursor-contract.js";
import type { CursorConversations } from "./cursor-conversations.js";
import { CURSOR_ERRORS, SIGN_IN_TEXT, type CursorErrorCode, type CursorReply } from "./cursor-errors.js";
import { checkCursorConversationBudget, renderCursorHistory, renderCursorPrompt, type CursorLegLimits, type PreparedCursorRequest } from "./cursor-handler.js";
import { cursorSystemDigest, cursorToolDigest, hashCursorHistory, matchCursorToolResults, newCursorChatTurn,
  splitCursorResume } from "./cursor-history.js";
import type { createCursorMcpPreflight } from "./cursor-mcp-list.js";
import type { CursorRegistry } from "./cursor-registry.js";
import { CLOSE_AFTER_KILL_MS, type CursorProcess, type CursorRunner, type WorkspaceDir } from "./cursor-runner.js";
import { createCursorSignIn } from "./cursor-sign-in.js";
import { createCursorStream, type CursorStreamRefusal, type CursorToolRefusal } from "./cursor-stream.js";
import { estimateCursorUsage, sumCursorUsage, type CursorTokenCounts, type CursorUsageRecorder, type CursorUsageSample } from "./cursor-usage.js";
import type { prepareCursorWorkspaces } from "./cursor-workspace.js";
import { SYNTHESIZED_HEADER, SYNTHESIZED_MARKER, toAnthropicErrorBody, toAnthropicErrorSse } from "./errors.js";
import type { Logger } from "./logger.js";
import type { LegOutcome, ProviderMessageOptions } from "./provider-handler.js";
import { createFrameWriter, respondJson } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";
import { collectFrames, withLegLifecycle } from "./translated-leg.js";

const MAX_REPLY_BYTES = 64 * 1024 * 1024;
// Give the runner time to settle before the fallback timer fires.
const MAX_STOP_WAIT_MS = CURSOR_KILL_GRACE_MS + CLOSE_AFTER_KILL_MS + 100;
type Value<R> = R extends { readonly ok: true; readonly value: infer T } ? T : never;
type WorkspaceOwner = Value<Awaited<ReturnType<typeof prepareCursorWorkspaces>>>;
type Lease = Value<ReturnType<CursorConversations["acquire"]>>;
type Stream = ReturnType<typeof createCursorStream>;
type Turn = Value<NonNullable<ReturnType<Stream["outcome"]>>>;

interface Options {
  readonly provider: Omit<CursorProviderConfig, "optedIn" | "aliases" | keyof CursorLegLimits>;
  readonly runner: CursorRunner;
  readonly registry: Pick<CursorRegistry, "closed" | "registerLeg" | "registerWorkspace" | "adoptWorkspace" | "removeWorkspace">;
  readonly workspaces: Pick<WorkspaceOwner, "create" | "writeRunFiles" | "enable">;
  readonly conversations: Pick<CursorConversations, "acquire" | "insert">;
  readonly preflight: ReturnType<typeof createCursorMcpPreflight>;
  readonly usage: Pick<CursorUsageRecorder, "record">;
  readonly logger: Pick<Logger, "log">;
  readonly probe?: {
    readonly checkPrompt: (bytes: number) => Result<void, CursorErrorCode>;
    readonly stopOnBuiltinTool: true;
    readonly onToolRefusal?: (fact: CursorToolRefusal) => void;
    readonly onStreamRefusal?: (fact: CursorStreamRefusal) => void;
    readonly checkReply?: (message: Readonly<Record<string, unknown>>, lateTools: number) => Result<void, CursorErrorCode>;
  } | undefined;
}

const unavailable = (res: ServerResponse): boolean => res.destroyed || res.writableEnded;

export const replyCursorFailure = (res: ServerResponse, logger: Pick<Logger, "log">, failure: CursorReply): void => {
  logger.log("warn", failure.event);
  if (unavailable(res)) return;
  if (res.headersSent) res.end(toAnthropicErrorSse(failure.type, failure.text));
  else respondJson(res, failure.status, toAnthropicErrorBody(failure.type, failure.text), failure.headers);
};

const openStream = (res: ServerResponse): void => {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache",
    [SYNTHESIZED_HEADER]: SYNTHESIZED_MARKER });
  res.socket?.setNoDelay(true);
};

interface RunIo {
  readonly res: ServerResponse;
  readonly signal: AbortSignal;
  readonly resetIdle: () => void;
  readonly write: ReturnType<typeof createFrameWriter>;
}

interface RunResult {
  readonly turn: Turn;
  readonly chatId: string;
  readonly frames: readonly string[];
  readonly finalFrames: readonly string[];
}

/** Read text as it arrives. Do not send success frames until the CLI exit is known. */
const observeRun = async (child: CursorProcess, model: string, wantStream: boolean, prompt: string,
  stream: Stream, frames: string[], finalFrames: string[], io: RunIo): Promise<Result<RunResult, CursorErrorCode>> => {
  if (io.signal.aborted) { child.killGroup(); return err("timeout"); }
  let resolveAbort = (): void => {};
  const interrupted = new Promise<Result<never, "timeout">>((resolve) => { resolveAbort = () => resolve(err("timeout")); });
  const onAbort = (): void => { child.killGroup(); resolveAbort(); };
  io.signal.addEventListener("abort", onAbort, { once: true });
  let sawStdout = false;
  const onData = (): void => { sawStdout = true; io.resetIdle(); };
  child.stdout.on("data", onData);
  io.resetIdle();
  let outputBytes = 0;
  let needsStopWait = true;
  try {
    const output = pipeline(child.stdout, stream.parser, stream.translator, async (source) => {
      for await (const chunk of source) {
        if (io.signal.aborted) break;
        const frame = String(chunk);
        // Only the leg renders failures. The stream stop outcome carries the fixed code.
        if (frame.startsWith("event: error\n")) continue;
        outputBytes += Buffer.byteLength(frame);
        if (outputBytes > MAX_REPLY_BYTES) { child.killGroup(); break; }
        frames.push(frame);
        if (!wantStream || unavailable(io.res)) continue;
        if (!io.res.headersSent) openStream(io.res);
        await io.write(frame);
      }
    }, { signal: io.signal });
    child.stdin.end(prompt);
    await output;
    if (io.signal.aborted) return err("timeout");
    const exit = await Promise.race([child.exited, interrupted]);
    needsStopWait = io.signal.aborted;
    if (!exit.ok) return exit;
    const outcome = stream.outcome();
    const chatId = stream.stats().chatId;
    if (!sawStdout && outcome?.ok === false && outcome.error === "run_failed" && exit.value.code === 1) {
      if (io.signal.aborted) return err("timeout");
      const stderr = await Promise.race([child.stderr, interrupted]);
      if (!stderr.ok) return stderr;
      const text = stderr.value.toString("utf8");
      if (text.startsWith(`Cannot use this model: ${model}. Available models:`)) return err("unknown_model");
      if (SIGN_IN_TEXT.test(text)) return err("sign_in_failed");
    }
    if (outcome?.ok === false) return outcome;
    const replyBytes = finalFrames.reduce((total, frame) => total + Buffer.byteLength(frame), outputBytes);
    if (outcome === undefined || chatId === undefined || replyBytes > MAX_REPLY_BYTES ||
        (outcome.value.stopReason === "end_turn" && exit.value.code !== 0)) return err("run_failed");
    return ok({ chatId, turn: outcome.value, frames: [...frames, ...finalFrames], finalFrames });
  } catch {
    child.killGroup();
    return err(io.signal.aborted ? "timeout" : "run_failed");
  } finally {
    child.stdout.off("data", onData);
    io.signal.removeEventListener("abort", onAbort);
    if (needsStopWait) {
      child.killGroup();
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, MAX_STOP_WAIT_MS); });
      try { await Promise.race([child.exited, bound]); }
      finally { clearTimeout(timer); }
    }
  }
};

const resultCounts = (turn: Turn): CursorTokenCounts | undefined => {
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = turn.usage;
  if (turn.stopReason !== "end_turn" || input_tokens === undefined || cache_read_input_tokens === undefined ||
      cache_creation_input_tokens === undefined) return;
  return { inputTokens: input_tokens, outputTokens: output_tokens, cacheReadTokens: cache_read_input_tokens,
    cacheWriteTokens: cache_creation_input_tokens };
};

const flushReply = async (io: RunIo, wantStream: boolean, run: RunResult, folded: ReturnType<typeof aggregateFrames>,
  logger: Pick<Logger, "log">): Promise<void> => {
  if (unavailable(io.res)) return;
  if (wantStream) {
    if (!io.res.headersSent) openStream(io.res);
    for (const frame of run.finalFrames) {
      if (io.signal.aborted || unavailable(io.res)) break;
      await io.write(frame);
    }
    if (io.signal.aborted) replyCursorFailure(io.res, logger, CURSOR_ERRORS.timeout);
    else if (!unavailable(io.res)) io.res.end();
    return;
  }
  const objects = { objectMode: true };
  await collectFrames(io.res, { name: "Cursor CLI", maxAggregateBytes: MAX_REPLY_BYTES, aggregateFrames: () => folded },
    [Readable.from(run.frames), new PassThrough(objects), new PassThrough(objects)], io.signal,
    () => replyCursorFailure(io.res, logger, CURSOR_ERRORS.run_failed));
};

const runTurn = async (options: Options, request: PreparedCursorRequest, io: RunIo,
  checkSignIn: ReturnType<typeof createCursorSignIn>): Promise<
  Result<{ readonly run: RunResult; readonly folded: ReturnType<typeof aggregateFrames> }, CursorReply>> => {
  const { registry, conversations, provider, workspaces, runner } = options;
  const { signal } = io;
  const fail = (code: CursorErrorCode) => err(CURSOR_ERRORS[code]);
  if (registry.closed) return fail("relay_shutting_down");
  const systemText = buildInstructions(request.system) ?? "";
  const systemDigest = cursorSystemDigest(systemText);
  const tools = request.tools.map(({ name, description, input_schema }) => ({ name, description, input_schema: input_schema ?? {} }));
  const toolDigest = cursorToolDigest(tools);
  if (!toolDigest.ok) return fail(toolDigest.error);
  let lease: Lease | undefined;
  /** The lease of a chat that this run continues. A new chat after a tool search only reads its lease. */
  let resumed: Lease | undefined;
  let completion: Parameters<Lease["finish"]>[0] = { type: "not_started" };
  let fresh: WorkspaceDir | undefined;
  let queued: (() => void) | undefined;
  try {
    // Lock a matching chat before preflight. A new chat holds only user messages.
    const opening = newCursorChatTurn(request.messages);
    if (opening === undefined) {
      const history = splitCursorResume(request.model, request.messages);
      if (!history.ok) return fail(history.error);
      const acquired = conversations.acquire({ ...history.value, systemDigest, toolDigest: toolDigest.value,
        tools, found: request.found });
      if (!acquired.ok) return fail(acquired.error);
      lease = acquired.value;
      resumed = lease.restart ? undefined : lease;
      const budget = checkCursorConversationBudget(lease.entry.tokenSum, provider.maxConversationTokens);
      if (!budget.ok) return budget;
    }
    const turn = lease === undefined ? matchCursorToolResults(opening ?? { role: "user", content: "" }, []) : ok(lease.turn);
    if (!turn.ok) return fail(turn.error);
    const late = lease?.entry.lateSiblingNames ?? [];
    const prompt = lease?.restart === true ? renderCursorHistory(request.messages, request.listed)
      : renderCursorPrompt(late.length === 0 ? turn.value : { ...turn.value,
        trailingText: [`Cursor sibling tools ${JSON.stringify(late)} did not run.`, ...turn.value.trailingText] }, request.listed);
    if (!prompt.ok) return prompt;
    const probe = options.probe?.checkPrompt(prompt.value.byteLength);
    if (probe?.ok === false) return fail(probe.error);

    if (signal.aborted) return fail("timeout");
    const preflight = await options.preflight.check(signal);
    if (registry.closed) return fail("relay_shutting_down");
    if (!preflight.ok) return fail(preflight.error);
    if (signal.aborted) return fail("timeout");
    let workspace = resumed?.entry.workspace;
    if (workspace === undefined) {
      const made = await workspaces.create(registry);
      if (!made.ok) return fail(made.error);
      workspace = fresh = made.value;
    }
    if (registry.closed) return fail("relay_shutting_down");
    if (signal.aborted) return fail("timeout");
    const signIn = await checkSignIn(workspace, signal);
    if (registry.closed) return fail("relay_shutting_down");
    if (signal.aborted || unavailable(io.res)) return fail("timeout");
    if (signIn !== "signed in") return fail(signIn === "signed out" ? "signed_out" : "sign_in_unknown");
    const toolFileJson = JSON.stringify(tools);
    const written = await workspaces.writeRunFiles(workspace, registry, { systemText, toolFileJson });
    if (!written.ok) return fail(written.error);
    if (signal.aborted) return fail("timeout");
    if (fresh !== undefined) {
      const enabled = await workspaces.enable(workspace, runner, provider.requestTimeoutMs, signal);
      if (registry.closed) return fail("relay_shutting_down");
      if (!enabled.ok) return fail(enabled.error);
    }
    if (signal.aborted || unavailable(io.res)) return fail("timeout");
    const estimate = estimateCursorUsage({ promptBytes: prompt.value.byteLength, outputTokens: 0,
      ...(fresh === undefined ? {} : { newChat: { agentsBytes: Buffer.byteLength(systemText), toolFileBytes: Buffer.byteLength(toolFileJson) } }) });
    const ticket = registry.registerLeg();
    if (!ticket.ok) return fail(ticket.error);
    queued = ticket.value;
    const started = runner.start({ kind: "run", workspace, model: request.model,
      ...(resumed === undefined ? {} : { resume: resumed.entry.chatId }) });
    if (!started.ok) return fail(started.error);
    // The old chat stays usable until the new chat ends the turn. The client can send the same request again.
    if (lease?.restart !== true) completion = { type: "partial" };
    const child = started.value;
    const frames: string[] = [], finalFrames: string[] = [];
    const stream = createCursorStream({ model: request.model, maxOutputTokens: request.maxOutputTokens,
      toolCallWindowMs: provider.toolCallWindowMs, toolNames: new Set(tools.map(({ name }) => name)),
      stopOnBuiltinTool: options.probe?.stopOnBuiltinTool ?? false,
      ...(options.probe?.onToolRefusal === undefined ? {} : { onToolRefusal: options.probe.onToolRefusal }),
      ...(options.probe?.onStreamRefusal === undefined ? {} : { onStreamRefusal: options.probe.onStreamRefusal }),
      ...(resumed === undefined ? {} : { expectedChatId: resumed.entry.chatId }),
      stop: () => child.killGroup(), holdFinalFrame: (frame) => finalFrames.push(frame) });
    let sample: CursorUsageSample = { ...estimate, model: request.model, source: "estimate", outcome: "error" };
    try {
      const run = await observeRun(child, request.model, request.wantStream, prompt.value.text, stream, frames, finalFrames, io);
      sample = { ...sample, outputTokens: Math.ceil(stream.stats().outputChars / 4) };
      if (unavailable(io.res) || registry.closed) sample = { ...sample, outcome: "stopped" };
      if (registry.closed) return fail("relay_shutting_down");
      if (!run.ok) return fail(run.error);
      const { turn: reply, chatId } = run.value;
      if (resumed !== undefined && chatId !== resumed.entry.chatId) return fail("run_failed");
      const reported = resultCounts(reply);
      sample = { ...sample, ...reported, source: reported === undefined ? "estimate" : "result", outcome: reply.stopReason };
      const folded = aggregateFrames(run.value.frames, "cursor");
      if (!folded.ok || folded.value.kind !== "message") return fail("run_failed");
      const checked = options.probe?.checkReply?.(folded.value.message, reply.lateSiblingNames.length);
      if (checked?.ok === false) return fail(checked.error);
      if (signal.aborted || unavailable(io.res)) return fail("timeout");
      if (reply.full) {
        const assistant = AnthropicMessageSchema.safeParse(folded.value.message);
        if (!assistant.success) return fail("run_failed");
        const history = hashCursorHistory(request.model, [...request.messages, assistant.data]);
        if (!history.ok) return fail(history.error);
        const progress = { history: history.value, pendingIds: reply.tools.map(({ id }) => id),
          lateSiblingNames: reply.lateSiblingNames, tokenSum: (lease?.entry.tokenSum ?? 0) + sumCursorUsage(sample) };
        if (resumed !== undefined) completion = { type: "full", ...progress };
        else {
          // The old chat gives its place in the map to the new chat.
          await lease?.replace();
          if (await conversations.insert({ ...progress, chatId, workspace, systemDigest, toolDigest: toolDigest.value,
            toolNames: new Set(tools.map(({ name }) => name)) })) {
            registry.adoptWorkspace(workspace);
            fresh = undefined;
          }
        }
      }
      return ok({ run: run.value, folded });
    } finally {
      options.usage.record(sample);
    }
  } finally {
    queued?.();
    lease?.finish(completion);
    if (fresh !== undefined) await registry.removeWorkspace(fresh);
  }
};

interface CursorLegCore {
  handlePrepared(res: ServerResponse, request: PreparedCursorRequest, messageOptions?: ProviderMessageOptions): Promise<LegOutcome | undefined>;
}

export const createCursorLegCore = (options: Options): CursorLegCore => {
  let active = 0;
  const checkSignIn = createCursorSignIn(options.runner);
  return {
    async handlePrepared(res, request) {
      await withLegLifecycle(res, options.provider, async (signal, resetIdle) => {
        if (unavailable(res)) return;
        if (request.droppedEffort !== undefined) {
          options.logger.log("warn", "unsupported_effort_dropped", { provider: "cursor", effort: request.droppedEffort });
        }
        if (active >= options.provider.maxConcurrentRuns) {
          replyCursorFailure(res, options.logger, CURSOR_ERRORS.concurrent_runs_exceeded);
          return;
        }
        active++;
        const io = { res, signal, resetIdle, write: createFrameWriter(res, signal) };
        const reply = await runTurn(options, request, io, checkSignIn).finally(() => { active--; });
        if (!reply.ok) replyCursorFailure(res, options.logger, reply.error);
        else await flushReply(io, request.wantStream, reply.value.run, reply.value.folded, options.logger);
      });
      return undefined;
    },
  };
};
