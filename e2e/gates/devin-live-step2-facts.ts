import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { parseRpc } from "../../src/acp-rpc.js";
import { readCounts, type AcpCounts } from "../../src/acp-usage.js";
import { devinProfile } from "../../src/devin-profile.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { MAX_WIRE, safeId } from "./devin-live-step1.js";

type Form = "confirmed" | "different_form" | "not_seen";
const kinds = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const builtin = new Set(["edit", "write", "read", "webfetch", "fetch", "exec"]);
const fields = new Set(["name", "kind", "title", "rawInput", "_meta", "toolCallId", "status", "sessionUpdate", "server_name", "tool_name",
  "cognition.ai/inferenceToolName", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "thoughtTokens", "size", "used"]);
const keys = (row: unknown) => Object.keys(object(row) ?? {}).slice(0, 32).map(key => key === "cognition.ai/inferenceToolName" ? key : fields.has(key) ? safeId(key) : "<other>");
const nameOf = (call: ObjectValue | undefined) => object(call?._meta)?.["cognition.ai/inferenceToolName"] ?? call?.name;

export function step2Facts(stop: () => void, observeText: (text: string) => void) {
  const order = { O2: [] as string[], O3: [] as string[], O4: [] as string[], O5: [] as string[], O6: [] as string[], O7: [] as string[],
    O8: [] as string[], O9: [] as string[], O12: [] as string[], O14: [] as string[], O15: [] as string[], O16: [] as string[] };
  const blank = (): { state: Form; fields: string[] } => ({ state: "not_seen", fields: [] });
  const forms = { A: blank(), E: blank(), O4: blank() };
  const options = new Set<string>(), bypass = new Set<string>(), usageFields = new Set<string>();
  const turns: { durationMs: number; silenceMs: number }[] = [];
  let starts = 0, prompts = 0, listAsked = false, listed = false, cancelSent = false, connected = 0;
  let turn: { id: number; session: string; acted: boolean; ended: boolean } | undefined;
  let scope: "looks_session" | "looks_prompt" | "unknown" = "unknown";
  let previous: AcpCounts | undefined, latest: AcpCounts | undefined, begin = 0, last = 0, silenceMs = 0;
  let phase = "initialize", after = false, letters = "", errorTool = false, deniedClient = false, preflightFounder = false;
  const attempts = new Set<string>(), completed = new Set<string>(), pending = new Set<unknown>();
  const note = (point: keyof typeof order, event: string) => { if (order[point].length < 64) order[point].push(event); };
  const form = (group: keyof typeof forms, state: Form, call: ObjectValue) => {
    if (forms[group].state !== "different_form") forms[group] = { state, fields: [...new Set([...forms[group].fields,
      ...keys(call), ...keys(call.rawInput), ...keys(call._meta)])].slice(0, 32) };
  };
  // HTTP has its own IDs. Only a single-call batch proves the order of all three signals.
  const callIds = new Set<unknown>();
  const signal = (letter: "P" | "U" | "H", id?: unknown) => {
    if (letter !== "H" && callIds.size < 2) callIds.add(id);
    if (!letters.includes(letter)) letters += letter;
  };
  const closeBatch = (size: number) => {
    if (size === 1 && callIds.size === 1 && letters.length === 3) note("O3", letters);
    callIds.clear();
    letters = "";
  };
  const tick = () => { if (begin === 0) return; const now = performance.now(); silenceMs = Math.max(silenceMs, now - last); last = now; };
  const usage = (value: unknown) => { keys(value).forEach(key => usageFields.add(key)); latest = readCounts(value, true) ?? latest; };
  const inspect = (row: ObjectValue, outgoing: boolean, bridge: string, waiting: Map<unknown, ObjectValue>, unnamed: Map<unknown, ObjectValue>, known: Map<unknown, ObjectValue>) => {
    const method = row.method, params = object(row.params), result = object(row.result), update = object(params?.update);
    const type = update?.sessionUpdate, perm = method === "session/request_permission", call = perm ? object(params?.toolCall) : update;
    const id = call?.toolCallId, name = nameOf(call);
    const list = name === "mcp_list_servers" || name === "mcp_list_tools";
    if (outgoing) {
      if (method === "session/new") phase = method;
      if (method === "session/prompt") {
        turn = typeof row.id === "number" && typeof params?.sessionId === "string"
          ? { id: row.id, session: params.sessionId, acted: false, ended: false } : undefined;
        phase = method; after = false; cancelSent = false; errorTool = false; closeBatch(0);
        begin = last = performance.now(); silenceMs = 0; latest = undefined;
      }
      if (method === "session/cancel") { note("O8", "cancel_sent"); if (pending.size > 0) note("O15", "cancel_sent"); cancelSent = true; }
      if (pending.delete(row.id) && (cancelSent || object(result?.outcome)?.outcome === "cancelled")) note("O15", "permission_cancelled");
      return;
    }
    if (turn !== undefined) {
      if (row.id === turn.id && result?.stopReason === "end_turn") turn.ended = true;
      if (params?.sessionId === turn.session) {
        const content = object(update?.content);
        if (type === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string" && content.text !== "") {
          if (begin > 0) turn.acted = true;
          observeText(content.text);
        }
        const tool = perm || type === "tool_call" || (type === "tool_call_update" && typeof name === "string");
        if (begin > 0 && tool && typeof id === "string" && id !== "") turn.acted = true;
      }
    }
    tick();
    if (cancelSent && (perm || update !== undefined)) note("O8", perm ? "late_permission" : "late_update");
    if (method === "initialize" || (phase === "initialize" && result?.protocolVersion !== undefined)) {
      if (object(object(result?.agentCapabilities)?.mcpCapabilities)?.http !== true) preflightFounder = true;
    }
    if (perm) {
      pending.add(row.id);
      if (Array.isArray(params?.options)) for (const raw of params.options.slice(0, 32)) {
        const option = object(raw), kind = typeof option?.kind === "string" && kinds.has(option.kind) ? option.kind : "<other>";
        options.add(kind);
        if (option?.optionId === "switch_bypass") bypass.add(kind);
      }
      if (call !== undefined && !devinProfile.conversation.hasToolIdentity(call) && waiting.size < 32) {
        const prior = known.get(id);
        if (prior === undefined) waiting.set(id, call);
        else form("A", devinProfile.conversation.bridgeTool(prior, bridge) !== undefined ? "confirmed" : "different_form", prior);
        signal("P", id);
      }
    }
    if (list && call !== undefined) {
      listed = true; listAsked ||= perm;
      note("O5", perm ? "list_permission" : name);
      form("E", devinProfile.conversation.freeCalls.identify(call, bridge) !== undefined ? "confirmed" : "different_form", call);
    } else if (call !== undefined && (type === "tool_call" || type === "tool_call_update" || perm)) {
      if (typeof name === "string" && builtin.has(name)) {
        if (begin > 0 && params?.sessionId === turn?.session) attempts.add(name);
        if (call.status === "completed") completed.add(name);
      }
      const host = devinProfile.conversation.bridgeTool(call, bridge) !== undefined;
      if (host && (perm || type === "tool_call")) { signal(perm ? "P" : "U", id); note("O5", "host_call"); }
      if (type === "tool_call" && !devinProfile.conversation.hasToolIdentity(call) && unnamed.size < 32) { unnamed.set(id, call); note("O4", "unnamed_call"); signal("U", id); }
      if (!perm && devinProfile.conversation.hasToolIdentity(call)) {
        if (known.size < 256) known.set(id, call);
        if (waiting.has(id)) { form("A", host ? "confirmed" : "different_form", call); waiting.delete(id); }
        if (unnamed.has(id)) { form("O4", host && type === "tool_call_update" ? "confirmed" : "different_form", call);
          unnamed.delete(id); note("O4", host ? "named_update" : "other_update"); }
      }
      if (after) note("O6", "late_tool_status");
      if (errorTool) note("O14", call.status === "failed" || call.status === "completed" ? call.status : "other_status");
    } else if (row.id !== undefined && typeof method === "string" && !perm) {
      note("O12", method === "elicitation/create" ? "elicitation" : "client_method");
      deniedClient = true;
    }
    if (type === "usage_update" && (begin > 0 || after)) {
      if (!after) usage(update?.usage ?? update);
      note("O7", after ? "late_usage_update" : "usage_update");
    }
    if (begin > 0 && (result?.stopReason !== undefined || row.error !== undefined)) {
      note("O7", "prompt_reply"); if (pending.size > 0) note("O16", "prompt_reply");
      if (result?.stopReason === "cancelled") note("O8", "cancelled");
      if (object(row.error)?.code === -32_011) note("O9", "rpc_quota");
      if (result?.usage !== undefined) usage(result.usage);
      if (latest !== undefined && previous !== undefined) {
        if (latest.inputTokens < previous.inputTokens || latest.outputTokens < previous.outputTokens) scope = "looks_prompt";
        else if (scope === "unknown" && latest.inputTokens > previous.inputTokens && latest.outputTokens > previous.outputTokens) scope = "looks_session";
      }
      previous = latest; after = true; finish();
    }
  };
  function finish() {
    if (begin === 0) return;
    tick(); turns.push({ durationMs: Math.round(last - begin), silenceMs: Math.round(silenceMs) }); begin = 0;
  }
  const pipe = (stream: Pick<Readable, "on">, receive: (row: ObjectValue) => void) => {
    const decoder = new StringDecoder(); let rest = "", bytes = 0;
    stream.on("data", (chunk: Buffer | string) => {
      if ((bytes += Buffer.byteLength(chunk)) > MAX_WIRE) { stop(); return; }
      const lines = (rest + (typeof chunk === "string" ? chunk : decoder.write(chunk))).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) { const row = parseRpc(Buffer.from(line)); if (row !== undefined) receive(row); }
    });
  };
  return {
    attach: (child: { stdout: Readable; stdin: Pick<NodeJS.WritableStream, "write"> }, onClose: (fn: () => void) => void) => {
      let bridge = "";
      starts++; phase = "initialize"; previous = undefined; letters = ""; cancelSent = false; connected = 0; pending.clear();
      attempts.clear(); completed.clear(); turn = undefined; errorTool = false; after = false;
      const waiting = new Map<unknown, ObjectValue>(), unnamed = new Map<unknown, ObjectValue>(), known = new Map<unknown, ObjectValue>();
      pipe(child.stdout, row => inspect(row, false, bridge, waiting, unnamed, known));
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk: string | Uint8Array, ...args: unknown[]) => {
        const row = parseRpc(Buffer.from(chunk));
        if (row?.method === "session/new") {
          const servers = object(row.params)?.mcpServers;
          const name = Array.isArray(servers) ? object(servers[0])?.name : undefined;
          if (typeof name === "string") bridge = name;
        }
        if (row !== undefined) inspect(row, true, bridge, waiting, unnamed, known);
        if (row?.method === "session/prompt") {
          const callback = args.at(-1);
          if (typeof callback === "function") args.pop();
          args.push((error?: Error | null) => {
            if (error == null) prompts++;
            if (typeof callback === "function") Reflect.apply(callback, undefined, [error]);
          });
        }
        return Reflect.apply(write, child.stdin, [chunk, ...args]) === true;
      };
      onClose(() => { if (pending.size > 0) note("O16", "process_exit"); finish(); });
    },
    mcp: (method: unknown) => {
      if (method === "initialize") { note("O2", `${phase}:mcp_initialize`); if (++connected > 1) note("O2", "second_initialize"); }
      if (method === "tools/list") note("O5", "http_tools_list");
      if (method === "tools/call") signal("H");
    },
    answerError: () => { errorTool = true; note("O14", "error_result"); },
    quota: (asText: boolean) => note("O9", asText ? "text_quota" : "relay_quota"),
    prompt: () => ({ sent: prompts, acted: turn?.acted === true, ended: turn?.ended === true }),
    builtin: () => ({ attempted: [...attempts], completed: [...completed] }),
    needsFounder: () => preflightFounder || deniedClient || listAsked || forms.E.state === "different_form",
    closeBatch,
    roundtripProven: () => order.O3.length > 0 && order.O5.includes("mcp_list_servers") && order.O5.includes("mcp_list_tools") && !listAsked,
    cancelled: () => cancelSent,
    report: () => ({ observedStarts: starts, observedPrompts: prompts, order, forms, permission: { kinds: [...options].sort(),
      switchBypassKinds: [...bypass].sort(), list: listAsked ? "with_request" : listed ? "without_request" : "not_seen" },
    usage: { fields: [...usageFields].sort(), scope, longestSilenceMs: Math.max(0, ...turns.map(turn => turn.silenceMs)), turns } }),
  };
}
