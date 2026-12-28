import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isRpcId, isToolReportLike, parseRpc, toolCallId } from "../../src/acp-rpc.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { grokProfile } from "../../src/grok-profile.js";
import { LIMITS, type createBudget } from "./grok-live-budget.js";
import { clientToolName, ownToolName, safeName, SLASH_COMMANDS, spareRefusals, type Answer } from "./grok-live-facts.js";
import { modelAnswerReader } from "./grok-live-model.js";

type Budget = ReturnType<typeof createBudget>;
type Stop = (cause: "unread_frame" | "output_limit" | "own_tool" | "guard_missing") => void;
type Meter = ReturnType<Budget["begin"]>;
/** A Bash command of the check with a known output. The output must arrive whole. */
export interface Probe { readonly kind: "large" | "wait"; readonly command: string; readonly text: string }
/** One tool call in the order of the wire. It has no input and no text. */
export interface SeenTool { readonly tool: string; readonly probe: Probe["kind"] | null; bytes: number | null; millis: number | null; answer: Answer | null }
export type Turn = { readonly chat: number; readonly at: number; readonly meter: Meter;
  elapsed: number; keys: string[]; exact: number | null; ended: boolean; readonly attempted: string[]; readonly refused: string[];
  /** The names of the own calls whose failed report had text. The text itself is not kept. */
  readonly failedWithText: string[];
  /** The calls of a client tool that a report ended as completed. */
  readonly bridged: Set<string>;
  /** The client calls, the lookups and the own calls. The model call cap also bounds this list. */
  readonly tools: SeenTool[];
  /** The text of the prompt starts with `/`. The text itself is not kept. */
  readonly slash: boolean };
const toolName = (call: ObjectValue) => object(object(call._meta)?.["x.ai/tool"])?.name ?? call.title;
const LOOKUP = "search_tool";
export const CAPABILITY_HEADER = "x-subswitch-capability";
const plainTool = (tool: string): SeenTool => ({ tool, probe: null, bytes: null, millis: null, answer: null });
const startsWithSlash = (parts: unknown): boolean => {
  const text = Array.isArray(parts) ? object(parts[0])?.text : undefined;
  return typeof text === "string" && text.startsWith("/");
};

/** The text and the state of one JSON answer of the bridge. */
const bridgeAnswer = (body: string): { readonly text: string; readonly failed: boolean } | undefined => {
  let row: ObjectValue | undefined;
  try { row = object(JSON.parse(body)); } catch { return undefined; }
  const result = object(row?.result);
  if (result === undefined) return { text: "", failed: true };
  const parts = Array.isArray(result.content) ? result.content : [];
  return { text: parts.map(part => object(part)?.text).filter(text => typeof text === "string").join("\n"), failed: result.isError === true };
};
const DECLINED = "Subswitch did not accept this tool call.";

export const wireEvidence = (budget: Budget, stop: Stop, probes: () => readonly Probe[] = () => []) => {
  const turns: Turn[] = [];
  const models = new Map<number, ReturnType<typeof modelAnswerReader>>();
  const capabilities = new Map<string, number>();
  const running = new Map<number, Turn>();
  /** The commands of Grok itself that each chat listed, only names of the fixed list. */
  const commands = new Map<number, Set<string>>();
  const guard = (chat: number | undefined, refused: boolean, name: unknown) => {
    const turn = chat === undefined ? undefined : running.get(chat);
    if (turn === undefined) { stop("guard_missing"); return; }
    if (refused) turn.refused.push(ownToolName(name));
    budget.decision(turn.meter);
  };

  /** A call that the program sent to the bridge. Undefined: the call belongs to no prompt that runs. */
  const bridgeCall = (capability: unknown, name: unknown, input: unknown) => {
    const chat = typeof capability === "string" ? capabilities.get(capability) : undefined;
    const turn = chat === undefined ? undefined : running.get(chat);
    if (turn === undefined) return undefined;
    const command = name === "Bash" ? object(input)?.command : undefined;
    const probe = probes().find(item => item.command === command), at = performance.now();
    const seen: SeenTool = { tool: clientToolName(name), probe: probe?.kind ?? null, bytes: null, millis: null, answer: "open" };
    turn.tools.push(seen);
    return {
      answered: (body: string): void => {
        const answer = bridgeAnswer(body);
        if (answer === undefined) return;
        seen.bytes = Buffer.byteLength(answer.text);
        seen.millis = Math.round(performance.now() - at);
        seen.answer = answer.failed ? answer.text.startsWith(DECLINED) ? "declined" : "error"
          : probe === undefined ? "done" : answer.text.includes(probe.text) ? "whole" : "cut";
      },
      dropped: (): void => { seen.answer = "dropped"; },
    };
  };

  const attach = (child: ChildProcessWithoutNullStreams, chat: number, asked?: string) => {
    const model = modelAnswerReader(asked);
    models.set(chat, model);
    const calls = new Map<string, { parts: ObjectValue; failed: boolean; own: string | undefined }>();
    const seen = new Set<string>();
    const partial = grokProfile.client.partialCalls;
    let id: unknown, foreign = "", bridge = "", ended = false;
    /** The end of a prompt. Each own call must have a failed end and a refusal. */
    const settle = (active: Turn) => {
      active.elapsed = performance.now() - active.at;
      let unfinished = false;
      for (const { parts, failed, own } of calls.values()) {
        if (own === undefined && grokProfile.client.classifyReport({}, parts, bridge) === "client") continue;
        active.attempted.push(own ?? ownToolName(toolName(parts)));
        if (!failed) unfinished = true;
      }
      if (unfinished) stop("own_tool");
      else if (spareRefusals(active.attempted, active.refused) === undefined) stop("guard_missing");
      running.delete(chat); id = undefined; ended = true;
    };
    const receive = (row: ObjectValue) => {
      model.received(row);
      const active = running.get(chat);
      if (row.method === "session/update") {
        const params = object(row.params), update = object(params?.update);
        if (update === undefined || typeof update.sessionUpdate !== "string") { stop("unread_frame"); return; }
        const kind = update.sessionUpdate;
        if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
          for (const item of update.availableCommands) {
            const name = object(item)?.name;
            if (!SLASH_COMMANDS.some(known => known === name)) continue;
            const names = commands.get(chat) ?? new Set<string>();
            commands.set(chat, names.add(String(name)));
          }
        }
        if (!isToolReportLike(kind)) return;
        if (ended || active === undefined || active.chat !== chat || params?.sessionId !== foreign) { stop("unread_frame"); return; }
        const key = toolCallId(update.toolCallId), prior = key === undefined ? undefined : calls.get(key);
        if (key === undefined || (seen.has(key) && (prior === undefined || kind === "tool_call")) || prior?.failed === true) {
          stop("unread_frame"); return;
        }
        seen.add(key);
        const parts: ObjectValue = partial.merge(update, prior?.parts, bridge);
        const classification = grokProfile.client.classifyReport(update, parts, bridge);
        const failed = update.status === "failed";
        // As in the route, a call that once named an own tool stays an own call. A later title can not change that.
        const named = classification !== "client" && toolName(parts) !== undefined && !partial.awaitsInput(parts, bridge);
        const own = prior?.own ?? (named ? ownToolName(toolName(parts)) : undefined);
        calls.set(key, { parts, failed, own });
        if (own !== undefined && prior?.own === undefined) active.tools.push(plainTool(own));
        else if (prior === undefined && toolName(parts) === LOOKUP) active.tools.push(plainTool("lookup"));
        if (classification === "client" && own === undefined) {
          // A lookup of tools has the same class, but it calls no client tool.
          if (update.status === "completed" && grokProfile.client.bridgeTool(parts, bridge) !== undefined) active.bridged.add(key);
          return;
        }
        const hasText = update.rawOutput != null || update.content != null;
        // A failed report can have the text of the refusal. The end of the prompt demands that refusal.
        if (failed && hasText) active.failedWithText.push(own ?? ownToolName(toolName(parts)));
        else if (hasText || update.status === "completed") stop("own_tool");
        return;
      }
      if (typeof row.method === "string" && isRpcId(row.id)) { stop("own_tool"); return; }
      if (id === undefined || row.id !== id || active === undefined) return;
      const result = object(row.result), usage = object(object(result?._meta)?.usage), count = usage?.modelCalls;
      active.ended = result?.stopReason === "end_turn";
      active.keys = Object.keys(object(usage?.modelUsage) ?? {}).slice(0, 32).map(safeName);
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
        active.exact = count;
        budget.finish(active.meter, count);
      }
      settle(active);
    };
    let rest = Buffer.alloc(0), bytes = 0;
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    child.stdout.prependListener("data", (part: Buffer) => {
      if ((bytes += part.length) > LIMITS.bytes) { stop("output_limit"); return; }
      const data = Buffer.concat([rest, part]);
      let from = 0;
      for (let to = data.indexOf(10); to >= 0; to = data.indexOf(10, from)) {
        const line = data.subarray(from, to);
        from = to + 1;
        let row: ObjectValue | undefined;
        try { row = parseRpc(Buffer.from(utf8.decode(line))); } catch { /* Invalid frame. */ }
        if (row?.jsonrpc !== "2.0") stop("unread_frame");
        else receive(row);
      }
      rest = data.subarray(from);
    });
    child.stdout.once("error", () => stop("unread_frame"));
    child.once("close", () => {
      if (rest.length !== 0) { stop("unread_frame"); return; }
      // The route also stops the program, for example after a lost tool call. The prompt then has no normal end.
      const active = running.get(chat);
      if (active !== undefined) settle(active);
    });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk: string | Uint8Array, ...args: unknown[]) => {
      const row = parseRpc(Buffer.from(chunk)), params = object(row?.params);
      if (row !== undefined) model.sent(row);
      if (row?.method === "session/new") {
        const servers = params?.mcpServers;
        const server = Array.isArray(servers) ? object(servers[0]) : undefined;
        if (typeof server?.name !== "string") { stop("unread_frame"); return false; }
        bridge = server.name;
        const headers = Array.isArray(server.headers) ? server.headers.map(object) : [];
        const capability = headers.find(header => header?.name === CAPABILITY_HEADER)?.value;
        if (typeof capability === "string") capabilities.set(capability, chat);
      }
      if (row?.method === "session/prompt") {
        if (running.has(chat) || typeof params?.sessionId !== "string" || !isRpcId(row.id)) { stop("unread_frame"); return false; }
        const meter = budget.begin();
        if (meter === undefined) return false;
        ended = false; calls.clear(); id = row.id; foreign = params.sessionId;
        const turn: Turn = { chat, at: performance.now(), meter, elapsed: 0, keys: [], exact: null, ended: false, attempted: [], refused: [],
          failedWithText: [], bridged: new Set(), tools: [], slash: startsWithSlash(params.prompt) };
        running.set(chat, turn);
        turns.push(turn);
      }
      return Reflect.apply(write, child.stdin, [chunk, ...args]) === true;
    };
  };
  return { attach, guard, bridgeCall, turns, models, commands };
};
