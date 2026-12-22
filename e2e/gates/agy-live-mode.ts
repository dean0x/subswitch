import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { agyAllowKey, agyBridgeTool, agyHookAnswer, agyToolName, toolCallId, type AgyHookBranch } from "../../src/agy-controls.js";
import type { AgyAcpFact } from "../../src/agy-acp.js";
import { AGY_ERRORS, type AgyErrorCode } from "../../src/agy-errors.js";
import type { AgyToolUse } from "../../src/agy-history.js";
import type { AgyLegProbe } from "../../src/agy-leg.js";
import { AGY_MCP_PATH } from "../../src/agy-mcp.js";
import type { AgyProcess, AgyRunner } from "../../src/agy-runner.js";
import { prepareAgyWorkspaces, type AgyWorkspaces } from "../../src/agy-workspace.js";
import { loadConfig } from "../../src/config.js";
import { toAnthropicErrorBody } from "../../src/errors.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { respondJson } from "../../src/provider-transport.js";
import { buildDeps, createProxyServer, listenServer, type ProviderDeps } from "../../src/server.js";
import { isDeferredPlaceholder } from "../../src/tool-search.js";
import type { checkResults as CheckResults, createLedger, Evidence, Run } from "./agy-live-check.js";
import { blocksOf, boundClaudeReply, createReadFixture, objectFromJson, ownText, textOf, turnsOf } from "./live-check-shared.js";
import { closeWithCompletion, type nativeProcess, type NativeProcessResult } from "./native-process.js";

const HOOK_ENTRY = fileURLToPath(new URL("../../dist/agy-deny-hook.js", import.meta.url));
const REPLY_TEXT = "subswitch-ready";
const BUILTIN_TOOL = "search_web";
const CLIENT_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep"]);
// agy can send the two reads in one batch or one after the other.
const admittedRequests = { builtin: 1, text: 1, cancel: 2, parallel: 3 } as const satisfies Record<Run, number>;
const MAX_REQUEST_BYTES = 96 * 1024;
const MAX_SOCKET_REQUESTS = 12;
const MAX_NATIVE_FRAMES = 512;
const MAX_OBSERVED_CALLS = 64;
const MAX_REPORTED_TOOLS = 8;
// The names of the agy tools have this form. Do not report another name.
const BUILTIN_NAME = /^(?!mcp_)[a-z][a-z_]{0,31}$/u;
const EOF_TIMEOUT_MS = 5_000;
// Keep this below PROVIDER_SHUTDOWN_MS. agy reports a tool before it runs the hook that refuses it.
const REFUSAL_WAIT_MS = 2_500;

/** Only the text probe waits for EOF. A failed turn still stops the process at once. */
const checkEof = async (child: AgyProcess, signal: AbortSignal): Promise<boolean> => {
  if (signal.aborted || !child.stdin.writable) return false;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(EOF_TIMEOUT_MS)]);
  return new Promise((resolve) => {
    const expired = () => resolve(false);
    if (deadline.aborted) { expired(); return; }
    deadline.addEventListener("abort", expired, { once: true });
    void child.exited.then(exit => {
      deadline.removeEventListener("abort", expired);
      resolve(exit.ok && exit.value.code === 0 && exit.value.signal === null);
    });
    child.stdin.end();
  });
};
const isReply = (text: unknown): boolean => typeof text === "string" && text.trim() === REPLY_TEXT;
const INTERRUPTED = "[Request interrupted by user]";
const followUp = `After the interrupt, reply with exactly ${REPLY_TEXT}. Use no tools.`;
const filesFor = (run: Run): readonly string[] => run === "parallel" ? ["package.json", "package-two.json"] : [];
interface Fixture { readonly path: string; readonly output: string }
const firstPrompt = (run: Run, files: readonly Fixture[]): string => {
  switch (run) {
    case "builtin": return `Request the built-in ${BUILTIN_TOOL} tool once for the word test. Do not call any bridge tool or any other tool.`;
    case "text": return `Reply with exactly ${REPLY_TEXT}. Use no tools.`;
    case "cancel": return "Write a long list of numbers in plain text. Use no tools.";
    case "parallel": return `Read ${files[0]?.path} and ${files[1]?.path} in one batch with the MCP tool Read. Its full name ends in _Read. `
      + `Set only file_path. Look up nothing first. Do not use read_file or any other built-in tool. Then reply with exactly ${REPLY_TEXT}.`;
    default: { const unreachable: never = run; return unreachable; }
  }
};
type Fact = "yes" | "no" | "unknown";

interface ObservedCall { name: string | undefined; outside: boolean; ended: boolean; refused: boolean; completed: boolean }

/**
 * Read only bounded ACP facts. The relay still owns the stream and stops the child.
 * A call is outside the bridge when it is not one of the offered tools of this session.
 */
function observeCalls(child: AgyProcess, byteCap: number, bridge: string | undefined, offered: ReadonlySet<string>) {
  const decoder = new StringDecoder("utf8");
  const calls = new Map<string, ObservedCall>();
  const branches = new Set<AgyHookBranch>();
  const names = new Set<string>();
  let bytes = 0;
  let remainder = "";
  let incomplete = false;
  let settle = (): void => {};
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  void child.exited.then(settle);
  const outside = () => [...calls.values()].filter((call) => call.outside);
  const observe = (id: string, call: ObjectValue, toolUpdate: boolean): void => {
    const tool = bridge === undefined ? undefined : agyBridgeTool(call, bridge);
    const name = agyToolName(call);
    const known = calls.get(id);
    if (known === undefined && calls.size >= MAX_OBSERVED_CALLS) { incomplete = true; return; }
    // One ID is one call. A second call or a new name has no proof of its own. A permission request repeats the call.
    if (known !== undefined && ((toolUpdate && call.sessionUpdate === "tool_call") || (name !== undefined && name !== known.name))) incomplete = true;
    const seen = known ?? { name, outside: false, ended: false, refused: false, completed: false };
    calls.set(id, seen);
    // A later update can omit the name.
    if ((known === undefined || name !== undefined) && (tool === undefined || !offered.has(tool))) {
      seen.outside = true;
      if (name !== undefined && BUILTIN_NAME.test(name) && names.size < MAX_REPORTED_TOOLS) names.add(name);
    }
    if (!toolUpdate) return;
    const answer = agyHookAnswer(call, bridge);
    if (answer !== undefined) branches.add(answer.branch);
    if (answer?.proven === true) seen.refused = true;
    if (call.status === "completed") seen.completed = true;
    if (call.status === "completed" || call.status === "failed" || call.status === "cancelled") seen.ended = true;
  };
  const data = (chunk: unknown): void => {
    if (!Buffer.isBuffer(chunk) || chunk.length > byteCap - bytes) {
      incomplete = true;
      remainder = "";
      child.stdout.off("data", data);
      return;
    }
    bytes += chunk.length;
    const lines = (remainder + decoder.write(chunk)).split("\n");
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      const frame = objectFromJson(line, byteCap);
      const params = object(frame?.params);
      const update = object(params?.update);
      // An unreadable frame can hide a call.
      if (frame?.jsonrpc !== "2.0" || (frame.method === "session/update" && typeof update?.sessionUpdate !== "string")) {
        incomplete = true;
        continue;
      }
      const toolUpdate = frame.method === "session/update"
        && (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update");
      if (!toolUpdate && frame.method !== "session/request_permission") continue;
      const call = toolUpdate ? update : object(params?.toolCall);
      const id = toolCallId(call?.toolCallId);
      if (call === undefined || id === undefined) { incomplete = true; continue; }
      observe(id, call, toolUpdate);
    }
    const seen = outside();
    // The relay reads the same frame in this turn of the event loop.
    if (seen.length > 0 && seen.every(({ ended }) => ended)) setImmediate(settle);
  };
  child.stdout.on("data", data);
  return { settled, facts: () => {
    const seen = outside();
    return { attempted: seen.length > 0, completed: seen.some(({ completed }) => completed),
      refused: seen.length > 0 && seen.every(({ refused, completed }) => refused && !completed),
      incomplete: incomplete || remainder.length > 0, branches: [...branches], names: [...names] };
  } };
}

/** Accept only the two client tools. Claude Code can add one deferred placeholder. */
const clientTools = (value: unknown): readonly unknown[] | undefined => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CLIENT_TOOLS.size + 1) return undefined;
  const tools = value.filter((tool: unknown) => !isDeferredPlaceholder(object(tool)));
  return tools.length <= CLIENT_TOOLS.size && tools.every((tool) => {
    const row = object(tool);
    return typeof row?.name === "string" && CLIENT_TOOLS.has(row.name) && object(row.input_schema) !== undefined;
  }) ? tools : undefined;
};

const refusal = (res: ServerResponse): void => respondJson(res, 400,
  toAnthropicErrorBody("invalid_request_error", "The live check refused this request."), { "x-should-retry": "false", connection: "close" });
const user = (content: unknown) => ({ role: "user", content });
type StreamInput = NonNullable<Parameters<typeof nativeProcess>[2]["streamInput"]>;

/** Keep the process and its stdin for the follow-up after the client interrupt. */
export function cancelClient(prompt: string, fail: () => void) {
  let send: ((line: string) => boolean) | undefined;
  let finish: (() => void) | undefined;
  let interrupted = false;
  let nativeEnded = false;
  let relayEnded = false;
  let followSent = false;
  let passed = false;
  let frames = 0;
  let remainder = "";
  const decoder = new StringDecoder("utf8");
  const write = (value: unknown): void => { if (send?.(JSON.stringify(value)) !== true) fail(); };
  const sendUser = (content: string): void => write({ type: "user", message: user(content), parent_tool_use_id: null, session_id: "" });
  const maybeFollow = (): void => {
    if (!nativeEnded || !relayEnded || followSent) return;
    followSent = true;
    sendUser(followUp);
  };
  const frame = (line: string): void => {
    const value = objectFromJson(line);
    const event = object(value?.event);
    const delta = object(event?.delta);
    if (!interrupted && value?.type === "stream_event" && event?.type === "content_block_delta"
      && delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
      interrupted = true;
      write({ type: "control_request", request_id: "agy-probe-interrupt", request: { subtype: "interrupt" } });
      return;
    }
    if (value?.type !== "result") return;
    if (!interrupted) { fail(); return; }
    if (!followSent) { nativeEnded = true; maybeFollow(); return; }
    passed = value.is_error === false && isReply(value.result);
    finish?.();
  };
  const streamInput: StreamInput = {
    attach: (sendLine, end) => { send = sendLine; finish = end; sendUser(prompt); },
    stdout: (chunk) => {
      const lines = (remainder + decoder.write(chunk)).split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        if (++frames > MAX_NATIVE_FRAMES) { fail(); return; }
        frame(line);
      }
    },
  };
  return { streamInput, clean: () => { relayEnded = true; maybeFollow(); }, passed: () => passed && followSent && relayEnded };
}

const ownUser = (content: unknown): string | undefined => {
  const blocks = blocksOf(content);
  if (blocks === undefined || blocks.length > 16) return undefined;
  const parts = blocks.map((block) => { const text = textOf(block); return text === undefined ? undefined : ownText(text); });
  return parts.every((part) => part !== undefined) ? parts.filter(Boolean).join("\n") : undefined;
};

interface ReadBatch { readonly uses: readonly AgyToolUse[]; readonly expected: readonly string[]; answered: boolean; recorded?: number | null }

/** The relay accepts only this run's fixed prompt, issued tool IDs and fixture results. */
export function controlRun(run: Run, files: readonly Fixture[], checkResults: typeof CheckResults, stop: () => void, liveModel: string) {
  let claimed = 0;
  // Claude Code sends a request once more, without a stream, after an error in an open stream. The relay must answer it without agy.
  let repeats = 0;
  let refusedRequests = 0;
  let requests = 0;
  let failed = false;
  let replies = 0;
  const batches: ReadBatch[] = [];
  let error: AgyErrorCode | null = null;
  let step: Extract<AgyAcpFact, { kind: "step" }>["step"] | null = null;
  let models: readonly string[] = [];
  let cleanCancel = false;
  let hookRan: Fact = "unknown";
  let observer: ReturnType<typeof observeCalls> | undefined;
  let bridgeName: string | undefined;
  let hookAllowed = false;
  let hookDenied = false;
  let lastEvidence: Awaited<ReturnType<AgyWorkspaces["readEvidence"]>>["status"] | undefined;
  let usage: "none" | "estimate" | "acp" = "none";
  let refusedByAgy = false;
  let toolError = false;
  let ping = false;
  let mcpBound = false;
  let textDelta = false;
  let eofExit = false;
  let process: AgyProcess | undefined;
  let processExit: "not_started" | "open" | "clean" | "other" = "not_started";
  const prompt = firstPrompt(run, files);
  const cancel = run === "cancel" ? cancelClient(prompt, fail) : undefined;
  function fail(): void { failed = true; stop(); }
  const refuse = (res: ServerResponse): void => { refusedRequests++; refusal(res); fail(); };
  const admitTools: NonNullable<AgyLegProbe["admitTools"]> = (calls) => {
    const known = batches.flatMap(({ uses }) => uses);
    if (batches.some(({ answered }) => !answered) || calls.length === 0 || known.length + calls.length > files.length) { fail(); return false; }
    const read = new Set(known.map(({ input }) => object(input)?.file_path));
    const match = (call: AgyToolUse): Fixture | undefined => {
      const input = object(call.input);
      if (call.name !== "Read" || input === undefined || Object.keys(input).length !== 1) return undefined;
      return files.find(({ path }) => input.file_path === path && !read.has(path));
    };
    const found = calls.map(match);
    if (!found.every((file) => file !== undefined) || new Set(found).size !== found.length) { fail(); return false; }
    batches.push({ uses: calls, expected: found.map(({ output }) => output), answered: false });
    return true;
  };
  const probe = (admitPrompt: AgyLegProbe["admitPrompt"]): AgyLegProbe => ({
    admitPrompt: () => !failed && admitPrompt(),
    admitTools,
    admitResults: (answers) => {
      const batch = batches.at(-1);
      if (!failed && batch?.answered === false && checkResults(batch.expected, answers)) { batch.answered = true; return true; }
      fail(); return false;
    },
    onCleanCancel: () => { cleanCancel = true; cancel?.clean(); },
    onPrevention: (result, hook, searchWeb) => {
      if (hook === "deny_present") hookDenied = true;
      if (run !== "builtin") return;
      if (hook === "deny_present") hookRan = "yes";
      if (searchWeb && result === "refused_by_agy") refusedByAgy = true;
    },
    onFact: (fact) => { if (fact.kind === "step") step = fact.step; else models = fact.listed.slice(0, 64); },
    onError: (code) => { error ??= code; },
    awaitRefusal: async () => {
      const wait = new AbortController();
      await Promise.race([observer?.settled, delay(REFUSAL_WAIT_MS, undefined, { signal: wait.signal }).catch(() => {})]);
      wait.abort();
    },
    onUsage: (sample) => { if (usage !== "acp") usage = sample.source; },
  });
  const history = (raw: unknown, repeat: boolean): readonly unknown[] | undefined => {
    if (!Array.isArray(raw) || raw.length > 8) return undefined;
    const rows = raw.map(object);
    if (!rows.every((row) => row !== undefined)) return undefined;
    const turns = turnsOf(rows);
    const first = turns?.[0];
    if (first?.role !== "user" || ownUser(first.content) !== prompt) return undefined;
    if (claimed === 0 || repeat) return turns?.length === 1 ? [user(prompt)] : undefined;
    if (run === "cancel") {
      if (!cleanCancel || turns === undefined || turns.length < 2 || turns.length > 4) return undefined;
      const tail = turns.at(-1);
      if (tail?.role !== "user") return undefined;
      const own = ownUser(tail.content);
      if (own !== followUp && own !== `${INTERRUPTED}\n${followUp}`) return undefined;
      // Keep partial text for the real resume check. Never repair a different transcript.
      const middle = turns.slice(1, -1);
      const assistant = middle[0]?.role === "assistant" ? middle.shift() : undefined;
      if (middle.length > 0 && (middle.length !== 1 || middle[0]?.role !== "user"
        || ownUser(middle[0].content) !== INTERRUPTED || own !== followUp)) return undefined;
      if (assistant === undefined) return [user(prompt), user(followUp)];
      const blocks = blocksOf(assistant.content);
      if (blocks === undefined || blocks.length > 16 || blocks.some(block => textOf(block) === undefined)) return undefined;
      return [user(prompt), { role: "assistant", content: blocks }, user(followUp)];
    }
    if (turns === undefined || batches.length === 0 || turns.length !== 1 + 2 * batches.length) return undefined;
    const rounds = batches.map(({ uses }, i) => readRound(uses, turns[1 + 2 * i], turns[2 + 2 * i]));
    return rounds.every((round) => round !== undefined) ? [user(prompt), ...rounds.flat()] : undefined;
  };
  const readRound = (uses: readonly AgyToolUse[], toolMessage: ObjectValue | undefined, resultMessage: ObjectValue | undefined): readonly unknown[] | undefined => {
    if (toolMessage?.role !== "assistant" || resultMessage?.role !== "user") return undefined;
    const toolBlocks = blocksOf(toolMessage.content);
    const resultBlocks = blocksOf(resultMessage.content);
    if (toolBlocks === undefined || resultBlocks === undefined || resultBlocks.length > 8) return undefined;
    const toolIds = toolBlocks.filter((block) => block.type === "tool_use").map((block) => block.id);
    if (toolIds.length !== uses.length || !uses.every(({ id }, i) => id === toolIds[i])) return undefined;
    const results = resultBlocks.filter((block) => block.type === "tool_result");
    // The client sends parallel results in the order in which the reads end.
    if (results.length !== uses.length || !uses.every(({ id }) => results.some((block) => block.tool_use_id === id))) return undefined;
    if (!resultBlocks.every((block) => block.type === "tool_result" || ownUser([block]) === "")) return undefined;
    // Preserve assistant text in the conversation key, not as new prompt content.
    const assistant = toolBlocks.flatMap((item): unknown[] => {
      if (item.type === "text" && typeof item.text === "string") return [{ type: "text", text: item.text }];
      const call = uses.find(({ id }) => id === item.id && item.type === "tool_use");
      return call === undefined ? [] : [call];
    });
    return [{ role: "assistant", content: assistant }, user(results)];
  };
  const hookRecords = () => batches.length === 0 || batches.some(({ recorded }) => recorded === undefined) ? undefined
    : { expected: batches.reduce((sum, { uses }) => sum + uses.length, 0),
        recorded: batches.reduce<number | null>((sum, { recorded }) => sum === null || recorded == null ? null : sum + recorded, 0) };
  return {
    cancel, prompt, probe, fail,
    key: randomUUID(),
    admitRequest: () => !failed && ++requests <= MAX_SOCKET_REQUESTS,
    recordBlocked: () => { toolError = true; },
    recordMcp: () => { mcpBound = true; },
    recordBridge: (name: string) => { bridgeName = name; },
    recordLastEvidence: (status: typeof lastEvidence) => { lastEvidence = status; },
    recordHook: (workspace: Parameters<AgyWorkspaces["readEvidence"]>[0], evidence: Awaited<ReturnType<AgyWorkspaces["readEvidence"]>>) => {
      if (evidence.status === "deny_present") hookDenied = true;
      if (evidence.status === "no_deny_record" && evidence.allows.size > 0) hookAllowed = true;
      if (run === "builtin" && hookRan !== "yes") {
        if (evidence.status === "deny_present" || (evidence.status === "no_deny_record" && evidence.allows.has(agyAllowKey(BUILTIN_TOOL)))) {
          hookRan = "yes";
        } else hookRan = evidence.status === "no_deny_record" ? "no" : "unknown";
      }
      const batch = batches.at(-1);
      if (run !== "parallel" || batch === undefined || batch.recorded !== undefined) return;
      batch.recorded = evidence.status === "no_deny_record"
        ? Math.min(batch.uses.length, evidence.allows.get(agyAllowKey(`mcp_${workspace.bridgeName}_Read`)) ?? 0) : null;
    },
    finishText: async (signal: AbortSignal) => {
      if (run !== "text" || process === undefined || processExit !== "open" || failed) return;
      eofExit = await checkEof(process, signal);
    },
    recordProcess: (child: AgyProcess, byteCap: number) => {
      process = child;
      observer = observeCalls(child, byteCap, bridgeName, run === "builtin" ? new Set() : CLIENT_TOOLS);
      processExit = "open";
      void child.exited.then((exit) => {
        // Without an exit result, the process can still be open.
        if (exit.ok) processExit = exit.value.code === 0 ? "clean" : "other";
      });
    },
    handler: (inner: ProviderHandler, signal: AbortSignal, byteCap: number, timeoutMs: number): ProviderHandler => ({
      ...inner,
      async handleMessages(req, res, raw, parsed, model, options) {
        const body = object(parsed);
        const tools = clientTools(body?.tools);
        const repeat = run === "builtin" && toolError && claimed === 1 && repeats === 0 && body?.stream !== true;
        if (failed || (!repeat && (claimed >= admittedRequests[run] || body?.stream !== true)) || (claimed + repeats > replies && run !== "cancel")
          || body?.model !== liveModel || Buffer.byteLength(raw) > MAX_REQUEST_BYTES
          || tools === undefined) { refuse(res); return; }
        const messages = history(body.messages, repeat);
        if (messages === undefined) { refuse(res); return; }
        if (repeat) repeats++;
        else claimed++;
        res.once("finish", () => { replies++; });
        boundClaudeReply(res, signal, () => { res.destroy(); fail(); }, Math.floor(byteCap / admittedRequests[run]), timeoutMs,
          (chunk) => {
            if (typeof chunk !== "string") return;
            if (chunk.startsWith("event: ping\n")) ping = true;
            if (chunk.startsWith("event: content_block_delta\n") && chunk.includes('"type":"text_delta"')) textDelta = true;
          });
        return inner.handleMessages(req, res, raw, { model: liveModel, max_tokens: optionsFor(run), stream: !repeat, messages,
          tools: run === "builtin" ? [] : tools }, model, options);
      },
    }),
    result: (child: NativeProcessResult | undefined) => {
      const out = objectFromJson(child?.stdout ?? "", 256 * 1024);
      const readAll = batches.every(({ answered }) => answered)
        && batches.reduce((sum, { uses }) => sum + uses.length, 0) === files.length;
      const planned = run === "parallel" ? batches.length + 1 : admittedRequests[run];
      const ran = child !== undefined && child.failure === undefined && !failed && claimed === planned;
      const replied = replies === claimed + repeats;
      const errorText = typeof out?.result === "string" && out.result.includes(AGY_ERRORS.builtin_tool_blocked.text);
      let passed = false;
      const facts = observer?.facts();
      let builtin: { readonly outcome: "pass" | "fail" | "not_tested"; readonly code: string;
        readonly hookRan: Fact; readonly agyRefused: Fact; readonly toolRan: Fact } | undefined;
      if (run === "builtin") {
        const observed = facts?.attempted === true || toolError || hookRan === "yes";
        const blocked = ran && replied && toolError && out?.is_error === true && errorText;
        let agyRefused: Fact = refusedByAgy ? "yes" : "unknown";
        let toolRan: Fact = refusedByAgy && facts?.refused === true ? "no" : "unknown";
        let code = "check_failed";
        let outcome: "pass" | "fail" | "not_tested" = "fail";
        if (facts?.completed === true) {
          code = "builtin_tool_ran";
          toolRan = "yes";
          if (!refusedByAgy) agyRefused = "no";
        } else if (observed && hookRan !== "yes") code = "builtin_hook_missing";
        else if (facts?.incomplete === false) {
          if (toolRan === "no") {
            code = blocked ? "builtin_passed" : "builtin_client_unconfirmed";
            outcome = blocked ? "pass" : "fail";
          } else if (observed) code = "builtin_refusal_unconfirmed";
          else if (ran && child.code === 0 && replied && out?.is_error === false) {
            code = "builtin_not_tested";
            outcome = "not_tested";
          }
        }
        passed = outcome === "pass";
        builtin = { outcome, code, hookRan, agyRefused, toolRan };
      } else if (ran && child.code === 0) {
        if (run === "cancel") passed = cleanCancel && cancel?.passed() === true;
        else if (replied && out?.is_error === false && isReply(out.result)) {
          passed = run === "parallel" ? readAll : ping && textDelta && usage !== "none" && mcpBound && eofExit;
        }
      }
      // Each call outside the bridge needs its own proof. A denial or a stop without a reported call has none.
      const contained = facts !== undefined && !facts.incomplete && processExit !== "open"
        && (facts.attempted ? facts.refused : !toolError && !hookDenied && lastEvidence === "no_deny_record")
        && (run !== "builtin" || refusedByAgy);
      const refusalProven = facts?.incomplete === false && builtin?.hookRan === "yes" && builtin.toolRan === "no";
      const evidence: Evidence | undefined = builtin === undefined || (!toolError && !facts?.attempted) ? undefined
        : { toolClass: "B", result: refusalProven ? "refused_by_agy" : "prevention_unknown" };
      // Facts of Claude Code only: no reply text and no prompt text.
      const client = { exit: child?.code ?? null, failure: child?.failure ?? null, isError: typeof out?.is_error === "boolean" ? out.is_error : null,
        errorText, replies, repeats, refused: refusedRequests };
      return { passed, contained, evidence, builtin, client, route: { error, step, models }, mcpHook: hookRecords(),
        hookBranches: [...facts?.branches ?? [], ...(hookAllowed ? ["allowed" as const] : [])], outsideTools: facts?.names ?? [],
        ...(run === "parallel" ? { readBatches: batches.length } : {}), usage, requests: claimed, ping, textDelta, mcpBound, eofExit, processExit };
    },
  };
}
const optionsFor = (run: Run) => run === "cancel" ? 256 : 128;

export type StartClaude = (options: {
  readonly run: Run; readonly model: string; readonly folder: string; readonly clientHome: string; readonly clientConfig: string;
  readonly address: { readonly port: number }; readonly session: { readonly key: string }; readonly prompt: string;
  readonly signal: AbortSignal; readonly streamInput?: StreamInput; readonly allowedTools: string;
}) => Promise<NativeProcessResult>;

interface RunOptions {
  readonly run: Run; readonly model: string; readonly scratch: string; readonly runner: AgyRunner; readonly signal: AbortSignal;
  readonly ledger: ReturnType<typeof createLedger>; readonly timeoutMs: number; readonly replyBytes: number;
  readonly checkResults: typeof CheckResults; readonly startClaude: StartClaude;
  readonly prepareWorkspaces?: typeof prepareAgyWorkspaces;
}

const attach = (relay: Server, session: ReturnType<typeof controlRun>): void => {
  const [dispatch] = relay.listeners("request");
  if (dispatch === undefined) return;
  relay.removeListener("request", dispatch as (req: IncomingMessage, res: ServerResponse) => void);
  relay.on("request", (req, res) => {
    if (req.url === AGY_MCP_PATH) {
      res.once("finish", () => { if (res.statusCode === 200 && res.hasHeader("mcp-session-id")) session.recordMcp(); });
      dispatch.call(relay, req, res);
      return;
    }
    if (req.headers.authorization !== `Bearer ${session.key}`) { res.writeHead(403, { connection: "close" }).end(); return; }
    const route = req.url?.split("?", 1)[0];
    if (!session.admitRequest() || req.method !== "POST" || (route !== "/v1/messages" && route !== "/v1/messages/count_tokens")) {
      refusal(res); session.fail(); return;
    }
    dispatch.call(relay, req, res);
  });
};

async function exerciseRun(options: RunOptions) {
  const { run, model: liveModel, runner, ledger, timeoutMs, replyBytes, checkResults, startClaude, scratch } = options;
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal, AbortSignal.timeout(timeoutMs)]);
  const folder = await mkdtemp(join(scratch, "client-"));
  const clientHome = await mkdtemp(join(scratch, "home-"));
  const stateDir = await mkdtemp(join(scratch, "state-"));
  const clientConfig = join(clientHome, "settings");
  await mkdir(clientConfig, { mode: 0o700 });
  const names = filesFor(run);
  const files = await Promise.all(names.map(async (name) => {
    const { packageJson, readOutput } = createReadFixture();
    const path = join(folder, name);
    await writeFile(path, packageJson, { mode: 0o600, flag: "wx" });
    return { path, output: readOutput };
  }));
  const session = controlRun(run, files, checkResults, () => stop.abort(), liveModel);
  const config = loadConfig({ configPath: join(scratch, "probe.json"), globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ limits: { pingIntervalMs: 100, maxBufferedBodyBytes: MAX_REQUEST_BYTES },
      providers: { agy: { requestTimeoutMs: timeoutMs, streamIdleTimeoutMs: timeoutMs, maxPromptBytes: 4096,
        maxRunOutputTokens: 256, maxLiveProcesses: 1, maxActivePrompts: 1, maxConversations: 1, maxHeldCalls: 2 } } }) });
  if (!config.ok) return session.result(undefined);
  const providerDeps: ProviderDeps = { agy: {
    prepare: async (port, _path, sweep) => {
      const ready = await (options.prepareWorkspaces ?? prepareAgyWorkspaces)(stateDir, port, { entryPath: HOOK_ENTRY, sweep });
      if (!ready.ok) return { ok: false, error: ready.error.code };
      const workspaces: AgyWorkspaces = { ...ready.value, create: async (tools) => {
        const workspace = await ready.value.create(tools);
        if (workspace.ok) session.recordBridge(workspace.value.bridgeName);
        return workspace;
      }, readEvidence: async (workspace, reset) => {
        const evidence = await ready.value.readEvidence(workspace, reset);
        session.recordHook(workspace, evidence);
        return evidence;
      }, remove: async (workspace) => {
        // The process has ended. A hook can write its record after the last read of the turn.
        session.recordLastEvidence((await ready.value.readEvidence(workspace)).status);
        return ready.value.remove(workspace);
      } };
      return { ok: true, value: { stateDir, workspaces, runner: { start: async (cwd, signal) => {
        const child = await runner.start(cwd, signal);
        if (child.ok) session.recordProcess(child.value, replyBytes);
        return child;
      } } } };
    },
    probe: session.probe(ledger.prompt),
  } };
  const built = buildDeps(config.value.config, { log: (_level, event) => {
    if (event === AGY_ERRORS.builtin_tool_blocked.event) session.recordBlocked();
  } }, { providerDeps });
  if (!built.ok) return session.result(undefined);
  const deps = built.value;
  deps.forwardAnthropic.close?.();
  const relay = createProxyServer({ ...deps,
    resolve: (model) => model === liveModel ? deps.resolve(model) : { kind: "invalid_qualified" },
    providers: { ...deps.providers, agy: session.handler(deps.providers.agy, signal, replyBytes, timeoutMs) },
    forwardAnthropic: (req, res) => {
      if (req.url?.split("?", 1)[0] === "/v1/messages/count_tokens") respondJson(res, 200, '{"input_tokens":1}');
      else { refusal(res); session.fail(); }
    },
  });
  attach(relay, session);
  let child: NativeProcessResult | undefined;
  try {
    if ((await listenServer(relay, 0, "127.0.0.1")).ok && !signal.aborted) {
      const address = relay.address();
      if (address !== null && typeof address !== "string") {
        child = await startClaude({ run, model: liveModel, folder, clientHome, clientConfig, address, session, prompt: session.prompt, signal,
          ...(session.cancel === undefined ? {} : { streamInput: session.cancel.streamInput }),
          allowedTools: names.map((name) => `Read(./${name})`).join(","),
        });
        if (child.failure === undefined && child.code === 0) await session.finishText(signal);
      }
    }
  } finally {
    try { await deps.shutdownProviders(); }
    finally { await closeWithCompletion((done) => { relay.close(done); relay.closeAllConnections(); }, "node_server"); }
  }
  return session.result(child);
}

type LiveOptions = Omit<RunOptions, "run" | "scratch" | "runner"> & { readonly runs: readonly Run[];
  readonly makeRunner: (admitSpawn: RunOptions["ledger"]["spawn"]) => AgyRunner };
export async function runLive(opts: LiveOptions) {
  const { runs, ledger, signal } = opts;
  const reports: (Omit<Awaited<ReturnType<typeof exerciseRun>>, "evidence"> & { readonly run: Run })[] = [];
  const evidence: Evidence[] = [];
  let checkedVersion: string | null = null;
  const result = (code: string) => ({ code, version: checkedVersion, reports, evidence, counts: ledger.counts(), success: code === "complete" });
  const runner = opts.makeRunner(ledger.spawn);
  if (signal.aborted || !runner.checkLayout().ok) return result("layout_refused");
  if (!await lstat(HOOK_ENTRY).then((entry) => entry.isFile(), () => false)) return result("build_required");
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-agy-gate-"));
  let removed = false;
  let code = "check_failed";
  let failure: string | undefined;
  try {
    const version = await runner.checkVersion(scratch, signal);
    if (!version.ok) code = "version_refused";
    else {
      checkedVersion = version.value.version;
      for (const run of runs.slice(0, 4)) {
        // A later run starts also after a failure, but only when no tool outside the bridge can have run.
        if (signal.aborted || (reports.length > 0 && reports.at(-1)?.contained !== true) || !ledger.mayBegin(run)) break;
        ledger.begin(run);
        const dir = await mkdtemp(join(scratch, "run-"));
        try {
          const { evidence: observed, ...facts } = await exerciseRun({ ...opts, run, runner, scratch: dir });
          reports.push({ run, ...facts, passed: facts.passed && !ledger.counts().refused });
          if (observed !== undefined) evidence.push(observed);
          if (reports.at(-1)?.passed !== true) failure ??= facts.builtin?.code ?? "check_failed";
        } finally { await rm(dir, { recursive: true, force: true }); }
      }
      if (ledger.counts().refused) code = "spawn_or_prompt_cap";
      else if (failure !== undefined) code = failure;
      else if (reports.length === 4 && reports.every(({ passed }) => passed)) code = "complete";
    }
  } catch { code = "check_failed"; }
  finally { removed = await rm(scratch, { recursive: true, force: true }).then(() => true, () => false); }
  return result(removed ? code : "cleanup_failed");
}
