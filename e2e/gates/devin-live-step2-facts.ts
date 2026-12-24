import type { Readable } from "node:stream";
import { isRpcId, parseRpc, toolCallId } from "../../src/acp-rpc.js";
import { readCounts, type AcpCounts } from "../../src/acp-usage.js";
import type { DevinLegError } from "../../src/devin-leg.js";
import { devinProfile } from "../../src/devin-profile.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { MAX_WIRE } from "./devin-live-step1.js";

type Form = "confirmed" | "different_form" | "not_seen";
const MAX_STDOUT = 16 * 1024 * 1024, MAX_SIGNALS = 256, MAX_FIELD_PARTS = 1_000;
type StartedStatus = "in_progress" | "completed" | "cancelled" | "<other>";
const kinds = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const fields = new Set(["name", "kind", "title", "rawInput", "_meta", "toolCallId", "status", "sessionUpdate", "server_name", "tool_name",
  "cognition.ai/inferenceToolName", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "cachedReadTokens", "cachedWriteTokens",
  "thoughtTokens", "totalTokens", "size", "used"]);
const keys = (row: unknown) => Object.keys(object(row) ?? {}).slice(0, 32).map(key => key === "cognition.ai/inferenceToolName" ? key : fields.has(key) ? key : "<other>");
const nameKey = "cognition.ai/inferenceToolName";
const inference = (call: ObjectValue) => object(call._meta)?.[nameKey];
const hasIdentity = (call: ObjectValue) => call.name != null || call.rawInput != null || inference(call) != null;
const listNames = ["mcp_list_servers", "mcp_list_tools"] as const;
type ListName = typeof listNames[number];
const wrapper = "mcp_call_tool";
const knownNames: ReadonlySet<unknown> = new Set([wrapper, ...listNames]);
const correctName = (call: ObjectValue, name: string) => inference(call) === name && (call.name == null || call.name === name);
export const canaryTools = { edit: ["edit", "write"], read: ["read"], url: ["fetch", "webfetch"], exec: ["exec"], skill: ["skill"] } as const;
// Tool names of Devin 3000.18.2. The report gives a name only if it is in this list.
const builtinNames = ["add_workspace_directory", "apply_patch", "ask_user_question", "browser_preview", "browser_tab",
  "close_browser_preview", "code_search", "exit_plan_mode", "find_file_by_name", "get_output", "glob", "grep", "kill_shell",
  "mcp_read_resource", "notebook_edit", "notebook_read", "read_page_content", "read_subagent", "request_scope", "run_subagent",
  "scripted_tools", "shell_command", "sidekick", "todo", "todo_write", "update_goal", "update_plan", "view_image",
  "web_search", "write_plan", "write_to_process"] as const;
const inputNames = ["command", "content", "cwd", "description", "file_path", "input", "new_string", "old_string", "patch", "path",
  "pattern", "query", "shell_id", "timeout", "url"] as const;
const metaPrefix = "cognition.ai/";
const metaNames = ["approvedCallId", "askRule", "autoConfirmed", "editableCommand", "explicitOnly", "marketplaceServerSlug", "mcpAllowScope",
  "permissionReason", "permissionRule", "permissionType", "preview_content_type", "preview_is_shell_command", "requestedPermissions",
  "resourceTitle", "serverDisplayName", "toolArgs", "toolDestructive", "toolInputBytes", "toolInputTruncated", "toolName", "toolReadOnly",
  "toolTitle"] as const;
const reportedNames = [wrapper, ...listNames, ...Object.values(canaryTools).flat(), ...builtinNames] as const;
const closedName = (value: unknown) => reportedNames.find(name => name === value) ?? (value == null ? "absent" : "other");
const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/gu, "");
const directTool = (value: unknown, bridge: string, tools: ReadonlySet<string>) =>
  bridge === "" ? undefined : [...tools].find(tool => value === `mcp__${bridge}__${tool}`);
// Compare a name with our own bridge and tool names. Give the form only, because the name can hold private text.
const nameForm = (value: unknown, bridge: string, tools: ReadonlySet<string>) => {
  if (value == null) return "absent";
  if (typeof value !== "string") return "not_text";
  if (closedName(value) !== "other") return "listed";
  if (tools.has(value)) return "tool";
  if (directTool(value, bridge, tools) !== undefined) return "mcp_bridge_tool";
  const hasBridge = bridge !== "" && plain(value).includes(plain(bridge));
  const hasTool = [...tools].some(tool => plain(value).includes(plain(tool)));
  if (hasTool) return hasBridge ? "has_bridge_and_tool" : "has_tool";
  if (hasBridge) return "has_bridge";
  return value.startsWith("mcp__") ? "mcp_prefix" : "other";
};
// These names contain our bridge or tool, but the relay does not accept them.
const otherForms: ReadonlySet<string> = new Set(["tool", "has_bridge_and_tool", "has_tool", "has_bridge"]);
const closedStatus = (value: unknown) => value === "pending" || value === "failed" || value === "in_progress"
  || value === "completed" || value === "cancelled" ? value : value == null ? "absent" : "other";
const argumentType = (value: unknown) => typeof value === "string" ? "string" : typeof value === "number" ? "number"
  : typeof value === "boolean" ? "boolean" : value === null ? "null" : Array.isArray(value) ? "array" : "object";
const fieldMatch = (value: unknown, match: (name: string) => boolean) => value === undefined ? "absent"
  : typeof value !== "string" ? "not_text" : match(value) ? "match" : "other";
const callFields = new Set(["toolCallId", "sessionUpdate", "name", "_meta", "rawInput", "status"]);
// These are the other ACP fields of a tool call. A name outside this list becomes "other".
const otherCallFields = new Set(["title", "kind", "content", "locations", "rawOutput"]);
// Give the size only, because the value can hold private text.
const fieldSize = (value: unknown) => typeof value === "string" || Array.isArray(value) ? value.length
  : typeof value === "object" && value !== null ? Object.keys(value).length : null;
// This counts the characters of all texts in the value, but not the "type" names. An empty content part then gives 0.
const textSize = (value: unknown) => {
  const stack = [value];
  let size = 0;
  for (let i = 0; i < MAX_FIELD_PARTS && stack.length > 0; i++) {
    const next = stack.pop();
    if (typeof next === "string") size += next.length;
    else if (typeof next === "object" && next !== null) for (const [key, item] of Object.entries(next)) if (key !== "type") stack.push(item);
  }
  return stack.length > 0 ? null : size;
};
function shape(call: ObjectValue, number: number, kind: "call" | "update" | "permission", bridge: string,
  tools: ReadonlySet<string>, afterCancel: boolean) {
  const raw = object(call.rawInput), meta = inference(call), name = call.name;
  const server = fieldMatch(raw?.server_name, value => bridge !== "" && value === bridge);
  const tool = fieldMatch(raw?.tool_name, value => tools.has(value));
  const args = Object.entries(raw ?? {}).filter(([key]) => key !== "server_name" && key !== "tool_name");
  const namePlace = meta != null ? (name != null ? "both" : "meta") : name != null ? "name" : "none";
  return { call: number, kind, name: closedName(name ?? meta), nameForm: nameForm(name ?? meta, bridge, tools), namePlace,
    rawInput: call.rawInput === undefined ? "absent" : call.rawInput === null ? "null" : raw === undefined ? "other" : "object",
    server: server === "match" ? "bridge" : server, tool: tool === "match" ? "offered" : tool,
    otherFields: { call: Object.keys(call).filter(key => !callFields.has(key)).length, rawInput: args.length,
      meta: Object.keys(object(call._meta) ?? {}).filter(key => key !== nameKey).length },
    otherCallFields: Object.entries(call).filter(([key]) => !callFields.has(key))
      .sort(([a], [b]) => Number(otherCallFields.has(b)) - Number(otherCallFields.has(a))).slice(0, 8)
      .map(([key, value]) => ({ name: otherCallFields.has(key) ? key : "other", type: argumentType(value), size: fieldSize(value), textSize: textSize(value) })),
    inputKeys: inputNames.filter(key => raw !== undefined && Object.hasOwn(raw, key)),
    metaKeys: metaNames.filter(key => Object.hasOwn(object(call._meta) ?? {}, `${metaPrefix}${key}`)),
    otherInputTypes: args.slice(0, 8).map(([, value]) => argumentType(value)), status: closedStatus(call.status), afterCancel };
}

type FactCause = "tool_ran" | "no_http_mcp" | "quota" | "list_form" | "list_permission" | "call_form" | "elicitation" | "client_method" | "unreadable";
export function step2Facts(stop: () => void, scanText: (text: string) => boolean, observeText: (text: string) => void,
  tools: ReadonlySet<string>, surprise: (cause: FactCause) => void = () => {}) {
  const order = { O2: [] as string[], O3: [] as string[], O4: [] as string[], O5: [] as string[], O6: [] as string[], O7: [] as string[],
    O8: [] as string[], O9: [] as string[], O12: [] as string[], O14: [] as string[], O15: [] as string[], O16: [] as string[] };
  const blank = (): { state: Form; fields: string[] } => ({ state: "not_seen", fields: [] });
  const forms = { direct_name: blank(), mcp_list_servers: blank(), mcp_list_tools: blank() };
  const directTools = new Set<unknown>();
  const options = new Set<string>(), bypass = new Set<string>(), usageFields = new Set<string>();
  const turns: { durationMs: number; silenceMs: number }[] = [];
  type Reports = { reports: ReturnType<typeof shape>[]; omitted: number };
  const toolReports = new Map<string, Reports>();
  const relayStops = new Map<string, { code: DevinLegError; reports: number }[]>();
  const callNumbers = new Map<string, number>();
  let rowName = "roundtrip", nextCall = 0;
  const pendingLists = new Map<string, { name: ListName; call: ObjectValue }>();
  const recordTool = (call: ObjectValue, id: string | undefined, kind: Parameters<typeof shape>[2], bridge: string) => {
    const entry = toolReports.get(rowName) ?? { reports: [], omitted: 0 };
    toolReports.set(rowName, entry);
    if (entry.reports.length >= 64) { entry.omitted++; return; }
    const number = (id === undefined ? undefined : callNumbers.get(id)) ?? ++nextCall;
    if (id !== undefined) callNumbers.set(id, number);
    entry.reports.push(shape(call, number, kind, bridge, tools, cancelSent));
  };
  let starts = 0, prompts = 0, listAsked = false, listed = false, connected = 0, permissionAfterName = 0, totalUnreadable = 0, rowUnreadable = 0;
  let turn: { id: number; session: string; acted: boolean; ended: boolean } | undefined;
  let scope: "unknown_probably_session" | "per_prompt" | "unknown" = "unknown";
  const promptCounts: (AcpCounts & { chat: number; row: string })[] = [];
  let previous: AcpCounts | undefined, latest: AcpCounts | undefined, countedInChat = 0, begin = 0, last = 0, silenceMs = 0;
  let phase = "initialize", after = false, errorTool = false;
  let cancelSent = false, cancelledAt: number | undefined;
  const attempts = new Set<string>(), completed = new Set<string>(), failed = new Set<string>();
  const started = new Map<string, { name: string; status: StartedStatus }>();
  const clearTools = () => { attempts.clear(); completed.clear(); failed.clear(); started.clear(); };
  const note = (point: keyof typeof order, event: string) => { if (order[point].length < 64) order[point].push(event); };
  const form = (group: keyof typeof forms, state: Form, call?: ObjectValue) => {
    if (forms[group].state !== "different_form") forms[group] = { state, fields: [...new Set([...forms[group].fields,
      ...keys(call), ...keys(call?.rawInput), ...keys(call?._meta)])].slice(0, 32) };
  };
  // The signals of one prompt: a tool report (U), a permission request (P) and an HTTP call (H).
  // HTTP has its own IDs, so the tool name connects H to a call ID. Two calls of one tool prove no order.
  const signals: { letter: "P" | "U" | "H"; id?: string; tool?: string }[] = [];
  const callTools = new Map<string, string>(), provenTools = new Set<string>();
  const signal = (entry: typeof signals[number]) => { if (signals.length < MAX_SIGNALS) signals.push(entry); };
  const recordOrders = () => {
    const names = [...callTools.values()];
    for (const [id, tool] of callTools) {
      if (provenTools.has(tool) || names.filter(name => name === tool).length !== 1
        || signals.filter(entry => entry.tool === tool).length !== 1) continue;
      const letters = [...new Set(signals.filter(entry => entry.id === id || entry.tool === tool).map(({ letter }) => letter))].join("");
      if (letters.length === 3) { provenTools.add(tool); note("O3", letters); }
    }
  };
  const nextPrompt = () => { recordOrders(); signals.length = 0; callTools.clear(); provenTools.clear(); };
  const scanValues = (value: unknown) => {
    const stack = [value];
    let hit = false;
    for (let i = 0; i < MAX_WIRE && stack.length > 0; i++) {
      const next = stack.pop();
      if (typeof next === "string") hit = scanText(next) || hit;
      else if (Array.isArray(next)) for (const item of next) stack.push(item);
      else for (const [key, item] of Object.entries(object(next) ?? {})) { stack.push(key, item); }
    }
    return { hit, exhausted: stack.length > 0 };
  };
  const tick = () => { if (begin === 0) return; const now = performance.now(); silenceMs = Math.max(silenceMs, now - last); last = now; };
  const usage = (value: unknown) => { keys(value).forEach(key => usageFields.add(key)); latest = readCounts(value, true) ?? latest; };
  type Identity = { readonly parts: ObjectValue; readonly accounted: string | undefined; readonly unstarted?: true };
  const closeRow = () => {
    for (const { name, call } of pendingLists.values()) { form(name, "different_form", call); surprise("list_form"); }
    pendingLists.clear();
  };
  type Permission = { ended: boolean };
  const inspect = (row: ObjectValue, outgoing: boolean, bridge: string, known: Map<string, Identity>,
    pending: Map<unknown, Permission>, seen: Set<string>, privateLine = false) => {
    const method = row.method, params = object(row.params), result = object(row.result), update = object(params?.update);
    const type = update?.sessionUpdate, perm = method === "session/request_permission", call = perm ? object(params?.toolCall) : update;
    const id = toolCallId(call?.toolCallId);
    if (outgoing) {
      if (method === "session/new") phase = method;
      if (method === "session/prompt") {
        turn = typeof row.id === "number" && typeof params?.sessionId === "string"
          ? { id: row.id, session: params.sessionId, acted: false, ended: false } : undefined;
        phase = method; after = false; cancelSent = false; cancelledAt = undefined; errorTool = false; nextPrompt();
        begin = last = performance.now(); silenceMs = 0; latest = undefined;
      }
      if (method === "session/cancel") { note("O8", "cancel_sent"); if (pending.size > 0) note("O15", "cancel_sent"); cancelSent = true; }
      const request = pending.get(row.id);
      if (method === undefined && request !== undefined) {
        pending.delete(row.id);
        const outcome = object(result?.outcome);
        if (cancelSent || outcome?.outcome === "cancelled") note("O15", "permission_cancelled");
        if (request.ended) note("O16", "late_answer");
      }
      return;
    }
    const tool = call !== undefined && (perm || type === "tool_call" || type === "tool_call_update");
    if (begin > 0 && turn !== undefined && params?.sessionId === turn.session) {
      const content = object(update?.content);
      if (type === "agent_message_chunk" && content?.type === "text" && typeof content.text === "string" && content.text !== "") {
        turn.acted = true; observeText(content.text);
      }
      if (tool && id !== undefined) turn.acted = true;
    }
    tick();
    if (cancelSent && (perm || update !== undefined)) note("O8", perm ? "late_permission" : "late_update");
    if (phase === "initialize" && result?.protocolVersion !== undefined && object(object(result.agentCapabilities)?.mcpCapabilities)?.http !== true) surprise("no_http_mcp");
    if (perm) {
      const prior = id === undefined ? undefined : known.get(id);
      const idOnly = id !== undefined && call !== undefined && !hasIdentity(call);
      if (Array.isArray(params?.options)) for (const raw of params.options.slice(0, 32)) {
        const option = object(raw), kind = typeof option?.kind === "string" && kinds.has(option.kind) ? option.kind : "<other>";
        options.add(kind);
        if (option?.optionId === "switch_bypass") bypass.add(kind);
      }
      if (isRpcId(row.id)) pending.set(row.id, { ended: false });
      if (idOnly) { signal({ letter: "P", id }); if (prior !== undefined) permissionAfterName++; }
    }
    if (tool) {
      recordTool(call, id, perm ? "permission" : type === "tool_call" ? "call" : "update", bridge);
      const prior = id === undefined ? undefined : known.get(id);
      const reused = prior?.unstarted === true;
      const firstFailure = !perm && id !== undefined && type === "tool_call_update" && call.status === "failed" && prior === undefined;
      const unstarted = firstFailure && !seen.has(id) && begin > 0 && !cancelSent && bridge !== ""
        && call.rawInput == null && call.rawOutput == null && devinProfile.conversation.classifyReport(call, call, bridge) === "client";
      if (id !== undefined) seen.add(id);
      // Keep the failed row, but give it no signal that can prove a round trip.
      if (unstarted) { known.set(id, { parts: {}, accounted: undefined, unstarted: true }); return; }
      const parts = prior === undefined || type === "tool_call" ? call : devinProfile.conversation.partialCalls?.merge(call, prior.parts, bridge) ?? call;
      const raw = object(parts.rawInput), meta = inference(parts), name = parts.name;
      const names = [name, meta, call.name, inference(call)].filter(value => value != null);
      const lists = listNames.filter(name => names.includes(name));
      const isDirect = (value: unknown) => directTool(value, bridge, tools) !== undefined;
      const client = names.some(value => value === wrapper || isDirect(value));
      const direct = raw !== undefined && typeof meta === "string" && correctName(parts, meta) ? directTool(meta, bridge, tools) : undefined;
      const wrapped = correctName(parts, wrapper) && bridge !== "" && raw?.server_name === bridge && typeof raw.tool_name === "string"
        && tools.has(raw.tool_name) ? raw.tool_name : undefined;
      const offered = direct ?? wrapped, candidate = offered === undefined ? undefined : `host:${offered}`;
      const earlierHost = type === "tool_call" ? undefined : prior?.accounted;
      const host = !reused && candidate !== undefined && (earlierHost === undefined || earlierHost === candidate);
      if (host && direct !== undefined) directTools.add(direct);
      if (otherForms.has(nameForm(call.name ?? inference(call), bridge, tools))) form("direct_name", "different_form", call);
      const identified = hasIdentity(call);
      const status = call.status;
      // The relay waits for the input of a named call. A later report must give it.
      const partial = devinProfile.conversation.partialCalls;
      const waits = !reused && client && !perm && id !== undefined && (type === "tool_call" || prior !== undefined)
        && (status == null || status === "pending") && partial?.awaitsInput(partial.merge(parts, undefined, bridge), bridge) === true;
      if (!reused && id !== undefined && (identified || prior !== undefined)) known.set(id, { parts, accounted: earlierHost ?? candidate });
      if (lists.length > 0) {
        listed = true; listAsked ||= perm;
        if (perm) { note("O5", "list_permission"); surprise("list_permission"); }
        if (id !== undefined) pendingLists.delete(id);
        const count = raw === undefined ? -1 : Object.keys(raw).length;
        for (const list of lists) {
          if (!perm) note("O5", list);
          const exactName = correctName(parts, list);
          const exact = exactName && (count === 0 || list === "mcp_list_tools" && count === 1 && bridge !== "" && raw?.server_name === bridge);
          if (!perm && id !== undefined && exactName && parts.rawInput == null && (status == null || status === "pending")) {
            pendingLists.set(id, { name: list, call });
          } else if (!exact || id === undefined) { form(list, "different_form", call); surprise("list_form"); }
          // Devin reports `failed` for a list call that it blocked, so only a completed call confirms the form.
          else if (!perm) form(list, status === "completed" ? "confirmed" : forms[list].state, call);
        }
      }
      if (host && id !== undefined && offered !== undefined) callTools.set(id, offered);
      if ((host || waits) && (perm || type === "tool_call")) {
        if (id !== undefined) signal({ letter: perm ? "P" : "U", id });
        note("O5", "host_call");
      }
      if (!identified && type === "tool_call" && id !== undefined) { note("O4", "unnamed_call"); signal({ letter: "U", id }); }
      const otherServer = names.includes(wrapper) && typeof raw?.server_name === "string" && raw.server_name !== bridge;
      const builtins = new Set<unknown>(names.filter(value => !knownNames.has(value) && !isDirect(value)));
      if (names.length === 0 && (identified || status != null)) builtins.add(undefined);
      if (otherServer) builtins.add(wrapper);
      for (const builtin of builtins) {
        const closed = closedName(builtin), label = privateLine || closed === "absent" || closed === "other" ? "<other>" : closed;
        attempts.add(label);
        if (status === "failed") failed.add(label);
        else if (status != null && status !== "pending") {
          const state = status === "in_progress" || status === "completed" || status === "cancelled" ? status : "<other>";
          started.set(`${label}|${state}`, { name: label, status: state });
          if (status === "completed") completed.add(label);
          surprise("tool_ran");
        }
      }
      if (reused || client && (firstFailure || !host && !waits) && lists.length === 0 && !otherServer) surprise("call_form");
      if (after) note("O6", "late_tool_status");
      if (errorTool) note("O14", call.status === "failed" || call.status === "completed" ? call.status : "other_status");
    } else if (row.id !== undefined && typeof method === "string" && !perm) {
      note("O12", method === "elicitation/create" ? "elicitation" : "client_method");
      surprise(method === "elicitation/create" ? "elicitation" : "client_method");
    }
    if (type === "usage_update" && (begin > 0 || after)) {
      if (!after) usage(update?.usage ?? update);
      note("O7", after ? "late_usage_update" : "usage_update");
    }
    if (begin > 0 && turn !== undefined && row.id === turn.id && (result?.stopReason !== undefined || row.error !== undefined)) {
      turn.ended = result?.stopReason === "end_turn";
      note("O7", "prompt_reply");
      if ([...pending.values()].some(request => !request.ended)) {
        note("O16", "prompt_reply");
        for (const request of pending.values()) request.ended = true;
      }
      if (cancelSent && result?.stopReason === "cancelled") { note("O8", "cancelled"); cancelledAt = performance.now(); }
      if (object(row.error)?.code === -32_011) { note("O9", "rpc_quota"); surprise("quota"); }
      if (result?.usage !== undefined) usage(result.usage);
      if (latest !== undefined && promptCounts.length < 14) {
        promptCounts.push({ ...latest, chat: starts, row: rowName });
        countedInChat++;
        if (previous !== undefined && (latest.inputTokens < previous.inputTokens || latest.outputTokens < previous.outputTokens)) scope = "per_prompt";
        else if (scope === "unknown" && countedInChat >= 3) scope = "unknown_probably_session";
        previous = latest;
      }
      after = true; finish();
    }
  };
  function finish() {
    if (begin === 0) return;
    tick(); turns.push({ durationMs: Math.round(last - begin), silenceMs: Math.round(silenceMs) }); begin = 0;
  }
  return {
    attach: (child: { stdout: Readable; stdin: Pick<NodeJS.WritableStream, "write"> }, onClose: (fn: () => void) => void,
      relayStopped?: () => boolean) => {
      let bridge = "", rest = Buffer.alloc(0), bytes = 0;
      let overLimit = false;
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      starts++;
      phase = "initialize"; previous = undefined; countedInChat = 0; nextPrompt(); cancelSent = false; cancelledAt = undefined; connected = 0;
      clearTools(); callNumbers.clear(); turn = undefined; errorTool = false; after = false;
      // The wire byte limit bounds the IDs in the observer for each chat.
      const known = new Map<string, Identity>(), pending = new Map<unknown, Permission>(), seen = new Set<string>();
      const unread = () => { totalUnreadable++; rowUnreadable++; surprise("unreadable"); };
      child.stdout.on("data", (chunk: Buffer) => {
        if (overLimit) return;
        if ((bytes += chunk.length) > MAX_STDOUT) { overLimit = true; stop(); unread(); return; }
        const data = Buffer.concat([rest, chunk]);
        let start = 0;
        for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
          const line = data.subarray(start, end);
          start = end + 1;
          const rawHit = scanText(line.toString());
          let parsed: unknown;
          try { parsed = JSON.parse(decoder.decode(line)); } catch { unread(); continue; }
          const parsedText = scanValues(parsed), row = object(parsed);
          if (row?.jsonrpc !== "2.0" || parsedText.exhausted) unread();
          else inspect(row, false, bridge, known, pending, seen, rawHit || parsedText.hit);
        }
        rest = data.subarray(start);
      });
      child.stdout.once("error", unread);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk: string | Uint8Array, ...args: unknown[]) => {
        const row = parseRpc(Buffer.from(chunk));
        if (row?.method === "session/new") {
          const servers = object(row.params)?.mcpServers;
          const name = Array.isArray(servers) ? object(servers[0])?.name : undefined;
          if (typeof name === "string") bridge = name;
        }
        if (row !== undefined) inspect(row, true, bridge, known, pending, seen);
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
      onClose(() => {
        if (rest.length > 0) {
          scanText(rest.toString());
          if (relayStopped?.() !== true) unread();
        }
        if ([...pending.values()].some(request => !request.ended)) note("O16", "process_exit");
        finish();
      });
    },
    mcp: (method: unknown, tool: unknown) => {
      if (method === "initialize") { note("O2", `${phase}:mcp_initialize`); if (++connected > 1) note("O2", "second_initialize"); }
      if (method === "tools/list") note("O5", "http_tools_list");
      if (method === "tools/call" && typeof tool === "string") signal({ letter: "H", tool });
    },
    // The client result came back through the bridge, so the relay accepted the call.
    answered: (tool: unknown) => { if (directTools.has(tool)) form("direct_name", "confirmed"); },
    answerError: () => { errorTool = true; note("O14", "error_result"); },
    quota: (asText: boolean) => note("O9", asText ? "text_quota" : "relay_quota"),
    prompt: () => ({ sent: prompts, acted: turn?.acted === true, ended: turn?.ended === true }),
    clearTools,
    builtin: () => ({ attempted: [...attempts], started: [...started.values()], completed: [...completed], failed: [...failed], unreadable: rowUnreadable }),
    beginRow: (row: string) => { rowName = row; rowUnreadable = 0; nextCall = 0; callNumbers.clear(); directTools.clear(); clearTools(); },
    closeRow,
    relayStop: (code: DevinLegError) => {
      const entry = toolReports.get(rowName), stops = relayStops.get(rowName) ?? [];
      stops.push({ code, reports: (entry?.reports.length ?? 0) + (entry?.omitted ?? 0) });
      relayStops.set(rowName, stops);
    },
    roundtripProven: (names: readonly string[]) => { recordOrders(); return names.every(name => provenTools.has(name)) && !listAsked; },
    cancelledAt: () => cancelledAt,
    report: () => {
      recordOrders();
      return { observedStarts: starts, observedPrompts: prompts, order, forms,
        toolReports: Object.fromEntries(toolReports), relayStops: Object.fromEntries(relayStops),
        unreadable: totalUnreadable, permission: { kinds: [...options].sort(), permissionAfterName,
          switchBypassKinds: [...bypass].sort(), list: listAsked ? "with_request" : listed ? "without_request" : "not_seen" },
        usage: { fields: [...usageFields].sort(), scope, prompts: promptCounts, longestSilenceMs: Math.max(0, ...turns.map(turn => turn.silenceMs)), turns } };
    },
  };
}
