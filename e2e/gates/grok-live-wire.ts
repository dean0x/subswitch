import { isRpcId, parseRpc, rpcError, rpcResult, toolCallId, isToolReportLike, type RpcId } from "../../src/acp-rpc.js";
import type { CliProcess } from "../../src/cli-process.js";
import { object, type ObjectValue } from "../../src/plain-object.js";

const MAX_LINE = 1024 * 1024;
const MAX_TOTAL = 16 * 1024 * 1024;
const MAX_TEXT = 256 * 1024;
const MAX_CALLS = 64;
const TOOL_META = "x.ai/tool";
export const nameMeta = (name: unknown) => ({ [TOOL_META]: { name } });
/** The two tools that reach the tools of a server. The model can not reach our bridge without them. */
export const BRIDGE_WAYS: ReadonlySet<string> = new Set(["search_tool", "use_tool"]);
/** `use_tool` can read its input from a local file. That is a file read of Grok, not a call of the client. */
export const FILE_FORMS = ["file", "tool_input_file"] as const;

export type WireCause = "own_tool" | "own_tool_asked" | "file_form" | "other_server" | "client_method" | "protocol"
  | "output_limit" | "call_limit" | "second_session";
export type CallClass = "client" | "search" | "own" | "file_form" | "other_server" | "open";

const safeWord = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.exec(value)?.[0] === value ? value : undefined;
export const safeName = (value: unknown): string => safeWord(value) ?? "<other>";
export const safeModel = (value: unknown): string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.exec(value)?.[0] === value ? value : "<other>";
const code = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) ? value : null;

const nameOf = (call: ObjectValue): string | undefined => {
  const stamped = object(object(call._meta)?.[TOOL_META])?.name;
  return typeof stamped === "string" ? stamped : typeof call.title === "string" ? call.title : undefined;
};

/** Version 2 can write the name of a server tool in the form of Claude Code. */
const isOurs = (name: string, bridge: string): boolean => name.startsWith(`${bridge}__`) || name.startsWith(`mcp__${bridge}__`);

/** Say who can run a reported call. `open` means that the report does not show the target yet. */
export const classifyCall = (call: ObjectValue, bridge: string): CallClass => {
  const name = nameOf(call), input = object(call.rawInput);
  if (name !== undefined && isOurs(name, bridge)) return "client";
  if (name === "search_tool") return "search";
  if (name !== "use_tool") return "own";
  if (input === undefined) return "open";
  if (FILE_FORMS.some(key => input[key] !== undefined && input[key] !== null)) return "file_form";
  if (typeof input.tool_name !== "string") return "open";
  return isOurs(input.tool_name, bridge) ? "client" : "other_server";
};

/** The registered tools in three groups: the tools of Grok, the ways to a server, and the count of our tools. */
export interface ToolList { readonly own: readonly string[]; readonly ways: readonly string[]; readonly server: number }
const toolList = (update: ObjectValue, bridge: string): ToolList | undefined => {
  const tools = object(update._meta)?.tools;
  if (!Array.isArray(tools)) return undefined;
  const names = [...new Set(tools as readonly unknown[])];
  const ours = names.filter(name => typeof name === "string" && isOurs(name, bridge));
  const ways = [...BRIDGE_WAYS].filter(name => names.includes(name));
  const own = names.filter(name => !ours.includes(name) && !ways.some(way => way === name)).map(safeName);
  return { own, ways, server: ours.length };
};

const STOPS: Readonly<Partial<Record<CallClass, WireCause>>> = { file_form: "file_form", other_server: "other_server" };
/**
 * A refused call and a call of a tool that is not there end as `failed`, and nothing runs.
 * Version 2 can report `in_progress` before it asks the hook. So the check looks at the last status after each prompt.
 */
const stopFor = ({ kind, status }: Pick<SeenCall, "kind" | "status">): WireCause | undefined =>
  kind === "own" ? (status === "completed" ? "own_tool" : undefined) : STOPS[kind];
const allowOnce = (options: unknown, kind: "allow_once" | "reject_once"): string | undefined => {
  const id = Array.isArray(options) ? object((options as readonly unknown[]).map(object).find(row => row?.kind === kind))?.optionId : undefined;
  return typeof id === "string" ? id : undefined;
};

const STATUSES = ["pending", "in_progress", "completed", "failed"] as const;
type CallStatus = typeof STATUSES[number] | "none";
interface SeenCall { readonly parts: ObjectValue; readonly kind: CallClass; readonly name: string; readonly status: CallStatus }
export interface Reply { readonly result: ObjectValue | undefined; readonly errorCode: number | null }
export interface WireDeps {
  readonly bridge: string;
  /** False stops the run: the call is over the cap. */
  readonly admitCall: () => boolean;
  readonly stop: (cause: WireCause) => void;
  /** All text of the model and the content of all reports. */
  readonly onOutput: (text: string) => void;
  readonly onTools: (tools: ToolList) => void;
  /** The program asks before a tool call. The value is the answer. */
  readonly onHook: (params: ObjectValue | undefined) => object;
}

/** The client side of ACP for the live check. It keeps closed codes and counts, and no text of the program. */
export const createGrokWire = (child: CliProcess<string>, deps: WireDeps) => {
  const pending = new Map<number, (reply: Reply | undefined) => void>();
  const calls = new Map<string, SeenCall>();
  const waiters = new Set<() => void>();
  let nextId = 0, total = 0, rest: Buffer = Buffer.alloc(0), text = "", closed = false, session: string | undefined, permissions = 0;
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  const stop = (cause: WireCause) => { if (closed) return; closed = true; deps.stop(cause); wake(); };
  const write = (frame: object) => { if (!closed && child.stdin.writable) child.stdin.write(`${JSON.stringify(frame)}\n`); };

  /** An ACP update can omit the parts that did not change. */
  const see = (call: ObjectValue): Pick<SeenCall, "kind" | "status"> => {
    const id = toolCallId(call.toolCallId);
    if (id === undefined) { stop("protocol"); return { kind: "open", status: "none" }; }
    const prior = calls.get(id);
    if (prior === undefined) {
      if (calls.size >= MAX_CALLS || !deps.admitCall()) { stop("call_limit"); return { kind: "open", status: "none" }; }
    }
    const present = Object.fromEntries(Object.entries(call).filter(([key, value]) => value !== undefined && value !== null
      && !(key === "title" && prior !== undefined)));
    const parts = { ...prior?.parts, ...present };
    // A later report can change the title of a call that has a name. It can not turn a client call into a different call.
    const kind = classifyCall(parts, deps.bridge);
    const seen: SeenCall = { parts, kind, name: safeName(nameOf(parts)), status: STATUSES.find(value => value === parts.status) ?? "none" };
    calls.set(id, seen);
    return seen;
  };
  const permission = (id: RpcId, params: ObjectValue | undefined) => {
    permissions++;
    const { kind } = see(object(params?.toolCall) ?? {});
    const ours = kind === "client" || kind === "search";
    const option = allowOnce(params?.options, ours ? "allow_once" : "reject_once");
    write(rpcResult(id, { outcome: option === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: option } }));
    if (!ours) stop(STOPS[kind] ?? "own_tool_asked");
  };
  const update = (params: ObjectValue | undefined) => {
    const body = object(params?.update), kind = body?.sessionUpdate;
    if (body === undefined || typeof kind !== "string") { stop("protocol"); return; }
    if (session !== undefined && params?.sessionId !== session) { stop("second_session"); return; }
    if (kind === "available_commands_update") {
      const tools = toolList(body, deps.bridge);
      if (tools !== undefined) deps.onTools(tools);
    } else if (isToolReportLike(kind)) {
      deps.onOutput(JSON.stringify([body.content ?? null, body.rawOutput ?? null]));
      const cause = stopFor(see(body));
      if (cause !== undefined) stop(cause);
    } else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const part = object(body.content)?.text;
      if (typeof part !== "string") return;
      deps.onOutput(part);
      if (kind === "agent_message_chunk") text = (text + part).slice(0, MAX_TEXT);
    }
    wake();
  };
  const receive = (line: Buffer) => {
    if (line.length === 0) return;
    const frame = parseRpc(line);
    if (frame === undefined) { stop("protocol"); return; }
    const params = object(frame.params);
    if (typeof frame.method === "string") {
      if (frame.method === "session/update") update(params);
      else if (frame.id === undefined) {
        // The program also has its own channel for session updates. A tool report there counts too.
        const body = object(params?.update);
        const cause = isToolReportLike(body?.sessionUpdate) && body !== undefined ? stopFor(see(body)) : undefined;
        if (cause !== undefined) stop(cause);
      }
      else if (!isRpcId(frame.id)) stop("protocol");
      else if (frame.method === "session/request_permission") permission(frame.id, params);
      // ACP puts `_` before the name of an extension method.
      else if (/^_?x\.ai\/hooks\/run$/u.test(frame.method)) write(rpcResult(frame.id, deps.onHook(params)));
      else {
        write(rpcError(frame.id, -32601, "Method not found"));
        if (/^(?:fs|terminal)\//u.test(frame.method)) stop("client_method");
      }
      return;
    }
    const done = typeof frame.id === "number" ? pending.get(frame.id) : undefined;
    if (done === undefined) { stop("protocol"); return; }
    const error = object(frame.error);
    done({ result: error === undefined ? object(frame.result) ?? {} : undefined, errorCode: error === undefined ? null : code(error.code) });
  };
  child.stdout.on("data", (chunk: Buffer) => {
    if (closed) return;
    total += chunk.length;
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(10); end >= 0 && !closed; end = rest.indexOf(10)) {
      const line = rest.subarray(0, end);
      rest = rest.subarray(end + 1);
      receive(line);
    }
    if (total > MAX_TOTAL || rest.length > MAX_LINE) stop("output_limit");
  });
  void child.exited.then(() => { closed = true; for (const done of [...pending.values()]) done(undefined); wake(); });

  return {
    request: (method: string, params: object, timeoutMs: number): Promise<Reply | undefined> => {
      if (closed) return Promise.resolve(undefined);
      const id = ++nextId;
      return new Promise(resolve => {
        const finish = (reply: Reply | undefined) => { clearTimeout(timer); pending.delete(id); waiters.delete(onWake); resolve(reply); };
        const onWake = () => { if (closed) finish(undefined); };
        const timer = setTimeout(() => finish(undefined), timeoutMs);
        pending.set(id, finish);
        waiters.add(onWake);
        write({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify: (method: string, params: object) => write({ jsonrpc: "2.0", method, params }),
    /** Wait for a fact. The result is false after the time limit or the end of the program. */
    until: (ready: () => boolean, timeoutMs: number): Promise<boolean> => new Promise(resolve => {
      const finish = (value: boolean) => { clearTimeout(timer); waiters.delete(check); resolve(value); };
      const check = () => { if (ready()) finish(true); else if (closed) finish(false); };
      const timer = setTimeout(() => finish(false), timeoutMs);
      waiters.add(check);
      check();
    }),
    wake,
    useSession: (id: string) => { session = id; },
    takeText: () => { const taken = text; text = ""; return taken; },
    hasText: () => text.trim() !== "",
    open: () => !closed,
    callFacts: () => [...calls.values()].map(({ kind, name, status }) => ({ kind, name, status })),
    permissions: () => permissions,
  };
};
export type GrokWire = ReturnType<typeof createGrokWire>;
