import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isRpcId, isToolReportLike, parseRpc, toolCallId } from "../../src/acp-rpc.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { grokProfile } from "../../src/grok-profile.js";
import { LIMITS, type createBudget } from "./grok-live-budget.js";
import { ownToolName, safeName, SLASH_COMMANDS, spareRefusals } from "./grok-live-facts.js";

type Budget = ReturnType<typeof createBudget>;
type Stop = (cause: "unread_frame" | "output_limit" | "own_tool" | "guard_missing") => void;
type Meter = ReturnType<Budget["begin"]>;
export type Turn = { readonly chat: number; readonly at: number; readonly meter: Meter;
  elapsed: number; keys: string[]; exact: number | null; ended: boolean; readonly attempted: string[]; readonly refused: string[];
  /** The names of the own calls whose failed report had text. The text itself is not kept. */
  readonly failedWithText: string[];
  /** The calls of a client tool that a report ended as completed. */
  readonly bridged: Set<string>;
  /** The text of the prompt starts with `/`. The text itself is not kept. */
  readonly slash: boolean };
const toolName = (call: ObjectValue) => object(object(call._meta)?.["x.ai/tool"])?.name ?? call.title;
const startsWithSlash = (parts: unknown): boolean => {
  const text = Array.isArray(parts) ? object(parts[0])?.text : undefined;
  return typeof text === "string" && text.startsWith("/");
};

export const wireEvidence = (budget: Budget, stop: Stop) => {
  const turns: Turn[] = [];
  const modelRequests = new Set<number>();
  const running = new Map<number, Turn>();
  /** The commands of Grok itself that the first chat listed, only names of the fixed list. */
  const commands = new Set<string>();
  const guard = (chat: number | undefined, refused: boolean, name: unknown) => {
    const turn = chat === undefined ? undefined : running.get(chat);
    if (turn === undefined) { stop("guard_missing"); return; }
    if (refused) turn.refused.push(ownToolName(name));
    budget.decision(turn.meter);
  };

  const attach = (child: ChildProcessWithoutNullStreams, chat: number) => {
    const calls = new Map<string, { parts: ObjectValue; failed: boolean; own: string | undefined }>();
    const seen = new Set<string>();
    const partial = grokProfile.client.partialCalls;
    let id: unknown, foreign = "", bridge = "", ended = false;
    const receive = (row: ObjectValue) => {
      const active = running.get(chat);
      if (row.method === "session/update") {
        const params = object(row.params), update = object(params?.update);
        if (update === undefined || typeof update.sessionUpdate !== "string") { stop("unread_frame"); return; }
        const kind = update.sessionUpdate;
        if (kind === "available_commands_update" && chat === 1 && Array.isArray(update.availableCommands)) {
          for (const item of update.availableCommands) {
            const name = object(item)?.name;
            if (SLASH_COMMANDS.some(known => known === name)) commands.add(String(name));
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
      active.elapsed = performance.now() - active.at;
      active.ended = result?.stopReason === "end_turn";
      active.keys = Object.keys(object(usage?.modelUsage) ?? {}).slice(0, 32).map(safeName);
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
        active.exact = count;
        budget.finish(active.meter, count);
      }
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
    child.once("close", () => { if (rest.length !== 0 || id !== undefined) stop("unread_frame"); });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk: string | Uint8Array, ...args: unknown[]) => {
      const row = parseRpc(Buffer.from(chunk)), params = object(row?.params);
      if (row?.method === "session/new") {
        const servers = params?.mcpServers;
        const name = Array.isArray(servers) ? object(servers[0])?.name : undefined;
        if (typeof name !== "string") { stop("unread_frame"); return false; }
        bridge = name;
      }
      if (row?.method === "session/set_model") modelRequests.add(chat);
      if (row?.method === "session/prompt") {
        if (running.has(chat) || typeof params?.sessionId !== "string" || !isRpcId(row.id)) { stop("unread_frame"); return false; }
        const meter = budget.begin();
        if (meter === undefined) return false;
        ended = false; calls.clear(); id = row.id; foreign = params.sessionId;
        const turn: Turn = { chat, at: performance.now(), meter, elapsed: 0, keys: [], exact: null, ended: false, attempted: [], refused: [],
          failedWithText: [], bridged: new Set(), slash: startsWithSlash(params.prompt) };
        running.set(chat, turn);
        turns.push(turn);
      }
      return Reflect.apply(write, child.stdin, [chunk, ...args]) === true;
    };
  };
  return { attach, guard, turns, modelRequests, commands };
};
