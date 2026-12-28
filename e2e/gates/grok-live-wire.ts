import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isRpcId, isToolReportLike, parseJson, parseRpc, toolCallId } from "../../src/acp-rpc.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { grokProfile } from "../../src/grok-profile.js";
import { LIMITS, type createBudget } from "./grok-live-budget.js";
import { clientToolName, ownToolName, safeName, SLASH_COMMANDS, type Answer } from "./grok-live-facts.js";
import { GROK_LOOKUP_TOOL } from "../../src/grok-contract.js";
import { modelAnswerReader } from "./grok-live-model.js";

type Budget = ReturnType<typeof createBudget>;
export type OwnFault = "own_completed" | "own_output" | "grok_request" | "own_open_at_end" | "own_began_unmatched";
export type WireFault = OwnFault | "unread_frame" | "output_limit" | "guard_missing" | "word_seen";
export type MethodGroup = "file" | "terminal" | "permission" | "elicitation" | "other";
type Stop = (cause: WireFault, methodGroup?: MethodGroup) => void;
type Meter = ReturnType<Budget["begin"]>;
/** A Bash command of the check with a known output. The output must arrive whole. */
export interface Probe { readonly kind: "large" | "wait"; readonly command: string; readonly text: string }
/** How the program asked for a long call, and the signs of life that the relay sent on it. */
export interface Signs { readonly eventStream: boolean; readonly progressToken: boolean; progress: number; comment: number }
/** What ended a chat before its wait call had an answer. */
export type Lost = "prompt_ended" | "program_exited";
/** One tool call in the order of the wire. It has no input and no text. */
export interface SeenTool { readonly tool: string; readonly probe: Probe["kind"] | null; bytes: number | null; millis: number | null; answer: Answer | null;
  /** Only for the wait command. `millis` is then the time of the answer, or of the event that ended the call first. */
  signs?: Signs;
  /** The program ended its prompt or exited before the relay stopped it. */
  lost?: Lost;
  /** The program still ran after its call: it answered the cancel of the relay, or the signal of the relay ended it. */
  stillRan?: true }
type FieldKind = "none" | "empty" | "text" | "other";
interface OwnState {
  readonly status: "none" | "pending" | "in_progress" | "completed" | "failed" | "other";
  readonly content: FieldKind;
  readonly rawOutput: FieldKind;
  readonly ourRefusal: boolean;
  readonly afterStop: boolean;
}
export interface OwnCall {
  readonly place: number;
  readonly tool: string;
  readonly states: OwnState[];
  readonly afterStop: boolean;
  refused: "yes" | "not_seen";
  refusalOrder: "before_first_report" | "before_failed" | "not_seen";
}
export type Turn = { readonly chat: number; readonly at: number; readonly meter: Meter;
  elapsed: number; keys: string[]; exact: number | null; ended: boolean; readonly attempted: string[]; readonly refused: string[];
  readonly ownCalls: OwnCall[];
  unpairedRefusals: number;
  beganUnmatched: boolean;
  /** The names of the own calls whose failed report had text. The text itself is not kept. */
  readonly failedWithText: string[];
  /** The calls of a client tool that a report ended as completed. */
  readonly bridged: Set<string>;
  /** The client calls, the lookups and the own calls. The model call cap also bounds this list. */
  readonly tools: SeenTool[];
  /** The text of the prompt starts with `/`. The text itself is not kept. */
  readonly slash: boolean;
  /** The commands of the fixed list that stand on their own line in the prompt, as the user typed them. */
  readonly commandLines: readonly SlashCommand[] };
type SlashCommand = typeof SLASH_COMMANDS[number];
const toolName = (call: ObjectValue) => object(object(call._meta)?.["x.ai/tool"])?.name ?? call.title;
const LOOKUP = "search_tool";
export const CAPABILITY_HEADER = "x-subswitch-capability";
const plainTool = (tool: string): SeenTool => ({ tool, probe: null, bytes: null, millis: null, answer: null });
const startsWithSlash = (parts: unknown): boolean => {
  const text = Array.isArray(parts) ? object(parts[0])?.text : undefined;
  return typeof text === "string" && text.trimStart().startsWith("/");
};
/** The text that one line of a prompt shows: the line itself, or the user text of a history line of a new chat. */
const typedLine = (line: string): unknown => {
  if (!line.startsWith("{")) return line;
  const block = object(parseJson(Buffer.from(line)));
  return block?.role === "user" && block.type === "text" ? block.text : undefined;
};
const commandLines = (parts: unknown): SlashCommand[] => {
  const texts = Array.isArray(parts) ? parts.map(part => object(part)?.text).filter(text => typeof text === "string") : [];
  const typed = texts.join("\n").split("\n").map(typedLine);
  return SLASH_COMMANDS.filter(name => typed.includes(`/${name}`));
};

/** The text and the state of one JSON answer of the bridge. */
const bridgeAnswer = (body: string): { readonly text: string; readonly failed: boolean } | undefined => {
  // A held call can answer as an event stream. The last event has the answer.
  const data = /^(?:event:|data:|:)/u.test(body) ? body.split("\n").findLast(line => line.startsWith("data: "))?.slice(6) : body;
  let row: ObjectValue | undefined;
  try { row = object(JSON.parse(data ?? "")); } catch { return undefined; }
  const result = object(row?.result);
  if (result === undefined) return { text: "", failed: true };
  const parts = Array.isArray(result.content) ? result.content : [];
  return { text: parts.map(part => object(part)?.text).filter(text => typeof text === "string").join("\n"), failed: result.isError === true };
};
const DECLINED = "Subswitch did not accept this tool call.";
const fieldKind = (value: unknown): FieldKind => {
  if (value == null) return "none";
  if (value === "" || (typeof value === "object" && Object.keys(value).length === 0)) return "empty";
  if (typeof value === "string" || (Array.isArray(value) && value.some(item => typeof object(object(item)?.content)?.text === "string"))) return "text";
  return "other";
};
const ownState = (update: ObjectValue, afterStop: boolean): OwnState => {
  const { status, rawOutput, content } = update;
  const text = Array.isArray(content) && content.length === 1 ? object(object(content[0])?.content)?.text : content;
  return {
    status: status == null ? "none" : status === "pending" || status === "in_progress" || status === "completed" || status === "failed" ? status : "other",
    content: fieldKind(content), rawOutput: fieldKind(rawOutput), ourRefusal: text === "refused" || rawOutput === "refused", afterStop,
  };
};
const hasValue = (kind: FieldKind) => kind === "text" || kind === "other";
const methodGroup = (method: string): MethodGroup => {
  if (method.startsWith("fs/")) return "file";
  if (method.startsWith("terminal/")) return "terminal";
  if (method === "session/request_permission") return "permission";
  return method === "elicitation/create" ? "elicitation" : "other";
};

export const wireEvidence = (budget: Budget, stop: Stop, probes: () => readonly Probe[] = () => [],
  stopped: () => boolean = () => false, word: () => string | undefined = () => undefined) => {
  let order = 0;
  const refusals = new WeakMap<Turn, number[]>();
  const turns: Turn[] = [];
  const models = new Map<number, ReturnType<typeof modelAnswerReader>>();
  /** The arrival time of each call at the bridge. */
  const arrived = new WeakMap<SeenTool, number>();
  const sinceArrival = (call: SeenTool): number => Math.round(performance.now() - (arrived.get(call) ?? 0));
  const capabilities = new Map<string, number>();
  const bridges = new Map<number, string>();
  const running = new Map<number, Turn>();
  /** The commands of Grok itself that each chat listed, only names of the fixed list. */
  const commands = new Map<number, Set<string>>();
  const guard = (chat: number | undefined, refused: boolean, name: unknown) => {
    const turn = chat === undefined ? undefined : running.get(chat);
    if (turn === undefined) { stop("guard_missing"); return; }
    const slots = refusals.get(turn);
    if (refused && slots !== undefined && name !== GROK_LOOKUP_TOOL
      && !(typeof name === "string" && name.startsWith(`${bridges.get(turn.chat)}__`))) {
      turn.refused.push(ownToolName(name));
      slots.push(++order);
      turn.unpairedRefusals = slots.length;
    }
    budget.decision(turn.meter);
  };

  /** A call that the program sent to the bridge. Undefined: the call belongs to no prompt that runs. */
  const bridgeCall = (capability: unknown, name: unknown, input: unknown, asked: Pick<Signs, "eventStream" | "progressToken"> = {
    eventStream: false, progressToken: false }) => {
    const chat = typeof capability === "string" ? capabilities.get(capability) : undefined;
    const turn = chat === undefined ? undefined : running.get(chat);
    if (turn === undefined) return undefined;
    const command = name === "Bash" ? object(input)?.command : undefined;
    const probe = probes().find(item => item.command === command), at = performance.now();
    const signs: Signs = { ...asked, progress: 0, comment: 0 };
    const seen: SeenTool = { tool: clientToolName(name), probe: probe?.kind ?? null, bytes: null, millis: null, answer: "open",
      ...(probe?.kind === "wait" ? { signs } : {}) };
    turn.tools.push(seen);
    arrived.set(seen, at);
    return {
      answered: (body: string): void => {
        const answer = bridgeAnswer(body), secret = word();
        if (secret !== undefined && (body.includes(secret) || answer?.text.includes(secret) === true)) { stop("word_seen"); return; }
        if (answer === undefined) return;
        seen.bytes = Buffer.byteLength(answer.text);
        seen.millis ??= sinceArrival(seen);
        seen.answer = answer.failed ? answer.text.startsWith(DECLINED) ? "declined" : "error"
          : probe === undefined ? "done" : answer.text.includes(probe.text) ? "whole" : "cut";
      },
      dropped: (): void => { seen.answer = "dropped"; seen.millis ??= sinceArrival(seen); },
      signed: (form: "progress" | "comment"): void => { signs[form]++; },
    };
  };

  const attach = (child: ChildProcessWithoutNullStreams, chat: number, asked?: string) => {
    const model = modelAnswerReader(asked);
    models.set(chat, model);
    type Call = { parts: ObjectValue; failed: boolean; own: OwnCall | undefined; first: number; states: OwnState[]; place: number };
    const calls = new Map<string, Call>();
    const seen = new Set<string>();
    const partial = grokProfile.client.partialCalls;
    let id: unknown, foreign = "", bridge = "", ended = false;
    /** The relay sent a cancel or closed the input, so what the program does next is not its own choice. */
    let stopping = false;
    const waitCalls = () => turns.filter(turn => turn.chat === chat).flatMap(turn => turn.tools.filter(call => call.probe === "wait"));
    const lose = (cause: Lost, match: (answer: SeenTool["answer"]) => boolean) => {
      if (stopping) return;
      for (const call of waitCalls()) {
        if (!match(call.answer)) continue;
        call.lost ??= cause;
        call.millis ??= sinceArrival(call);
      }
    };
    const recordOwn = (active: Turn, call: Call): OwnCall => {
      const own: OwnCall = { tool: ownToolName(toolName(call.parts)), place: call.place, states: call.states,
        refused: "not_seen", refusalOrder: "not_seen", afterStop: call.states[0]?.afterStop === true };
      active.ownCalls.push(own);
      active.tools.push(plainTool(own.tool));
      return own;
    };
    const settle = (active: Turn) => {
      active.elapsed = performance.now() - active.at;
      let unfinished = false;
      for (const call of calls.values()) {
        if (call.own === undefined && grokProfile.client.classifyReport({}, call.parts, bridge) === "client") continue;
        const own = call.own ?? recordOwn(active, call);
        active.attempted.push(own.tool);
        if (!call.failed) unfinished = true;
      }
      if (unfinished) stop("own_open_at_end");
      running.delete(chat); id = undefined; ended = true;
    };
    const receive = (row: ObjectValue) => {
      if (typeof row.method === "string" && isRpcId(row.id)) { stop("grok_request", methodGroup(row.method)); return; }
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
        const state = ownState(update, stopped());
        const call: Call = { parts, failed, own: prior?.own, first: prior?.first ?? ++order,
          place: prior?.place ?? calls.size + 1, states: prior?.states ?? [] };
        const began = call.states.some(row => row.status === "in_progress" || hasValue(row.content) || hasValue(row.rawOutput));
        call.states.push(state);
        if (call.own === undefined && (named || (classification !== "client" && (failed || state.status === "completed")))) {
          call.own = recordOwn(active, call);
        } else if (prior === undefined && toolName(parts) === LOOKUP) active.tools.push(plainTool("lookup"));
        calls.set(key, call);
        if (classification === "client" && call.own === undefined) {
          // A lookup of tools has the same class, but it calls no client tool.
          if (update.status === "completed" && grokProfile.client.bridgeTool(parts, bridge) !== undefined) active.bridged.add(key);
          return;
        }
        if (failed && call.own !== undefined) {
          const slots = refusals.get(active);
          const refusal = slots?.shift();
          if (refusal !== undefined) {
            call.own.refused = "yes";
            call.own.refusalOrder = refusal < call.first ? "before_first_report" : "before_failed";
            active.unpairedRefusals = slots?.length ?? 0;
          } else active.beganUnmatched ||= began;
          if (hasValue(state.content) || hasValue(state.rawOutput)) active.failedWithText.push(call.own.tool);
        } else if (state.status === "completed") stop("own_completed");
        else if (hasValue(state.rawOutput)) stop("own_output");
        return;
      }
      if (id === undefined || row.id !== id || active === undefined) return;
      const result = object(row.result), usage = object(object(result?._meta)?.usage), count = usage?.modelCalls;
      active.ended = result?.stopReason === "end_turn";
      active.keys = Object.keys(object(usage?.modelUsage) ?? {}).slice(0, 32).map(safeName);
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
        active.exact = count;
        budget.finish(active.meter, count);
      }
      lose("prompt_ended", answer => answer === "open");
      if (stopping) for (const call of waitCalls()) call.stillRan = true;
      settle(active);
    };
    child.once("exit", (_code, signal: NodeJS.Signals | null) => {
      lose("program_exited", answer => answer !== "whole" && answer !== "done");
      // The relay stops a program with this signal first.
      if (stopping && signal === "SIGTERM") for (const call of waitCalls()) call.stillRan = true;
    });
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (...args: unknown[]) => {
      stopping = true;
      return Reflect.apply(end, child.stdin, args) as typeof child.stdin;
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
        const secret = word();
        if (secret !== undefined && (line.includes(secret) || (row !== undefined && JSON.stringify(row).includes(secret)))) {
          stop("word_seen");
          continue;
        }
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
      if (row?.method === "session/cancel") stopping = true;
      if (row?.method === "session/new") {
        const servers = params?.mcpServers;
        const server = Array.isArray(servers) ? object(servers[0]) : undefined;
        if (typeof server?.name !== "string") { stop("unread_frame"); return false; }
        bridge = server.name;
        bridges.set(chat, bridge);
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
          ownCalls: [], unpairedRefusals: 0, beganUnmatched: false, failedWithText: [], bridged: new Set(), tools: [], slash: startsWithSlash(params.prompt),
          commandLines: commandLines(params.prompt) };
        refusals.set(turn, []);
        running.set(chat, turn);
        turns.push(turn);
      }
      return Reflect.apply(write, child.stdin, [chunk, ...args]) === true;
    };
  };
  // A guard request can reach the relay without a decision in the log. Only the relay can reject this turn.
  const relayBlocked = () => stop(turns.some(turn => turn.beganUnmatched) ? "own_began_unmatched" : "own_open_at_end");
  return { attach, guard, bridgeCall, relayBlocked, turns, models, commands };
};
