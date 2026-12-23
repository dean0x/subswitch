import type { Readable } from "node:stream";
import { isRpcId, parseRpc, toolCallId } from "../../src/acp-rpc.js";
import { readCounts, type AcpCounts } from "../../src/acp-usage.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { MAX_WIRE, safeId } from "./devin-live-step1.js";

type Form = "confirmed" | "different_form" | "not_seen";
const MAX_STDOUT = 16 * 1024 * 1024;
type StartedStatus = "in_progress" | "completed" | "cancelled" | "<other>";
const kinds = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const fields = new Set(["name", "kind", "title", "rawInput", "_meta", "toolCallId", "status", "sessionUpdate", "server_name", "tool_name",
  "cognition.ai/inferenceToolName", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "thoughtTokens", "size", "used"]);
const keys = (row: unknown) => Object.keys(object(row) ?? {}).slice(0, 32).map(key => key === "cognition.ai/inferenceToolName" ? key : fields.has(key) ? key : "<other>");
const inference = (call: ObjectValue) => object(call._meta)?.["cognition.ai/inferenceToolName"];
const hasIdentity = (call: ObjectValue) => call.name !== undefined || call.rawInput !== undefined || inference(call) !== undefined;
const nameOf = (call: ObjectValue) => call.name ?? inference(call);
const listTools = ["mcp_list_servers", "mcp_list_tools"] as const;
const listName = (value: unknown) => listTools.find(name => name === value);
const correctName = (call: ObjectValue, name: string) => inference(call) === name && (call.name === undefined || call.name === name);

export function step2Facts(stop: () => void, scanText: (text: string) => boolean, observeText: (text: string) => void, tools: ReadonlySet<string>) {
  const order = { O2: [] as string[], O3: [] as string[], O4: [] as string[], O5: [] as string[], O6: [] as string[], O7: [] as string[],
    O8: [] as string[], O9: [] as string[], O12: [] as string[], O14: [] as string[], O15: [] as string[], O16: [] as string[] };
  const blank = (): { state: Form; fields: string[] } => ({ state: "not_seen", fields: [] });
  const forms = { A: blank(), E: blank(), O4: blank() };
  const options = new Set<string>(), bypass = new Set<string>(), usageFields = new Set<string>();
  const turns: { durationMs: number; silenceMs: number }[] = [];
  const lists = new Set<string>();
  let starts = 0, prompts = 0, listAsked = false, listed = false, connected = 0, permissionAfterName = 0, totalUnreadable = 0;
  let turn: { id: number; session: string; acted: boolean; ended: boolean } | undefined;
  let scope: "looks_session" | "looks_prompt" | "unknown" = "unknown";
  let previous: AcpCounts | undefined, latest: AcpCounts | undefined, begin = 0, last = 0, silenceMs = 0;
  let phase = "initialize", after = false, letters = "", errorTool = false, deniedClient = false, preflightFounder = false;
  let cancelSent = false, cancelledAt: number | undefined;
  const attempts = new Set<string>(), completed = new Set<string>(), failed = new Set<string>();
  const started = new Map<string, { name: string; status: StartedStatus }>(), gaps = new Map<number, number>();
  const clearTools = () => { attempts.clear(); completed.clear(); failed.clear(); started.clear(); };
  const unreadFor = (start: number) => gaps.get(start) ?? 0;
  const note = (point: keyof typeof order, event: string) => { if (order[point].length < 64) order[point].push(event); };
  const form = (group: keyof typeof forms, state: Form, call?: ObjectValue) => {
    if (forms[group].state !== "different_form") forms[group] = { state, fields: [...new Set([...forms[group].fields,
      ...keys(call), ...keys(call?.rawInput), ...keys(call?._meta)])].slice(0, 32) };
  };
  // HTTP has its own IDs. Only a single-call batch proves the order of all three signals.
  const callIds = new Set<unknown>();
  const signal = (letter: "P" | "U" | "H", id?: unknown) => {
    if (letter !== "H" && callIds.size < 2) callIds.add(id);
    if (!letters.includes(letter)) letters += letter;
  };
  const closeBatch = (size: number) => {
    if (size === 1 && callIds.size === 1 && letters.length === 3) note("O3", letters);
    callIds.clear(); letters = "";
  };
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
  type Identity = { readonly name: unknown; readonly accounted?: string | undefined };
  type Permission = { readonly callId: string | undefined; readonly forA: boolean; readonly allow: ReadonlySet<unknown>; ended: boolean };
  const inspect = (row: ObjectValue, outgoing: boolean, bridge: string, known: Map<string, Identity>, unnamed: Set<string>,
    pending: Map<unknown, Permission>, privateLine = false) => {
    const method = row.method, params = object(row.params), result = object(row.result), update = object(params?.update);
    const type = update?.sessionUpdate, perm = method === "session/request_permission", call = perm ? object(params?.toolCall) : update;
    const id = toolCallId(call?.toolCallId);
    if (outgoing) {
      if (method === "session/new") phase = method;
      if (method === "session/prompt") {
        turn = typeof row.id === "number" && typeof params?.sessionId === "string"
          ? { id: row.id, session: params.sessionId, acted: false, ended: false } : undefined;
        phase = method; after = false; cancelSent = false; cancelledAt = undefined; errorTool = false; closeBatch(0);
        begin = last = performance.now(); silenceMs = 0; latest = undefined;
      }
      if (method === "session/cancel") { note("O8", "cancel_sent"); if (pending.size > 0) note("O15", "cancel_sent"); cancelSent = true; }
      const request = pending.get(row.id);
      if (method === undefined && request !== undefined) {
        pending.delete(row.id);
        const outcome = object(result?.outcome);
        if (cancelSent || outcome?.outcome === "cancelled") note("O15", "permission_cancelled");
        if (request.ended) note("O16", "late_answer");
        if (request.forA && outcome?.outcome === "selected") {
          const named = request.callId === undefined ? undefined : known.get(request.callId)?.accounted;
          const host = named?.startsWith("host:") === true, allowed = request.allow.has(outcome.optionId);
          // A refusal of a built-in tool says nothing about form A.
          if (host || allowed) form("A", host && allowed ? "confirmed" : "different_form");
        }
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
    if (phase === "initialize" && result?.protocolVersion !== undefined && object(object(result.agentCapabilities)?.mcpCapabilities)?.http !== true) preflightFounder = true;
    if (perm) {
      const allow = new Set<unknown>(), prior = id === undefined ? undefined : known.get(id);
      const idOnly = id !== undefined && call !== undefined && !hasIdentity(call);
      if (listName(prior?.name) !== undefined) {
        listAsked = true;
        if (idOnly) note("O5", "list_permission");
      }
      if (Array.isArray(params?.options)) for (const raw of params.options.slice(0, 32)) {
        const option = object(raw), kind = typeof option?.kind === "string" && kinds.has(option.kind) ? option.kind : "<other>";
        options.add(kind);
        if (option?.optionId === "switch_bypass") bypass.add(kind);
        if ((kind === "allow_once" || kind === "allow_always") && typeof option?.optionId === "string") allow.add(option.optionId);
      }
      if (isRpcId(row.id)) pending.set(row.id, { callId: id, forA: idOnly && prior === undefined, allow, ended: false });
      if (idOnly) { signal("P", id); if (prior !== undefined) permissionAfterName++; }
    }
    if (tool) {
      const raw = object(call.rawInput), name = nameOf(call), list = listName(inference(call)) ?? listName(name);
      const correctList = list !== undefined && correctName(call, list) && raw !== undefined && (list === "mcp_list_servers"
        ? Object.keys(raw).length === 0 : Object.keys(raw).length === 1 && bridge !== "" && raw.server_name === bridge);
      const host = correctName(call, "mcp_call_tool") && bridge !== "" && raw?.server_name === bridge && typeof raw.tool_name === "string" && tools.has(raw.tool_name);
      const prior = id === undefined ? undefined : known.get(id);
      const identified = hasIdentity(call);
      let identity = identified ? { name, accounted: host ? `host:${raw.tool_name}` : correctList ? list : undefined } : prior;
      if (identified && prior !== undefined && (prior.name !== identity?.name || prior.accounted !== identity?.accounted)) identity = { name };
      if (id !== undefined && identity !== undefined) known.set(id, identity);
      if (list !== undefined) {
        listed = true; listAsked ||= perm;
        note("O5", perm ? "list_permission" : list);
        if (correctList && id !== undefined && !perm) lists.add(list);
        form("E", !correctList || id === undefined ? "different_form" : lists.size === listTools.length ? "confirmed" : "not_seen", call);
      }
      if (host && (perm || type === "tool_call")) { signal(perm ? "P" : "U", id); note("O5", "host_call"); }
      if (!identified && type === "tool_call" && id !== undefined) { unnamed.add(id); note("O4", "unnamed_call"); signal("U", id); }
      if (identified && !perm && id !== undefined && unnamed.delete(id)) {
        // The late name of a built-in or list tool says nothing about form O4.
        if (host || name === "mcp_call_tool") form("O4", host && type === "tool_call_update" ? "confirmed" : "different_form", call);
        note("O4", host ? "named_update" : "other_update");
      }
      if (identity?.accounted === undefined) {
        const label = !privateLine && typeof identity?.name === "string" ? safeId(identity.name) : "<other>";
        if (identified || call.status !== undefined) attempts.add(label);
        if (call.status === "failed") failed.add(label);
        else if (call.status !== undefined && call.status !== "pending") {
          const status = call.status === "in_progress" || call.status === "completed" || call.status === "cancelled" ? call.status : "<other>";
          started.set(`${label}|${status}`, { name: label, status });
          completed.add(label);
        }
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
    if (begin > 0 && turn !== undefined && row.id === turn.id && (result?.stopReason !== undefined || row.error !== undefined)) {
      turn.ended = result?.stopReason === "end_turn";
      note("O7", "prompt_reply");
      if ([...pending.values()].some(request => !request.ended)) {
        note("O16", "prompt_reply");
        for (const request of pending.values()) request.ended = true;
      }
      if (cancelSent && result?.stopReason === "cancelled") { note("O8", "cancelled"); cancelledAt = performance.now(); }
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
  return {
    attach: (child: { stdout: Readable; stdin: Pick<NodeJS.WritableStream, "write"> }, onClose: (fn: () => void) => void,
      relayStopped?: () => boolean) => {
      let bridge = "", rest = Buffer.alloc(0), bytes = 0;
      let overLimit = false;
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const start = ++starts;
      phase = "initialize"; previous = undefined; letters = ""; cancelSent = false; cancelledAt = undefined; connected = 0;
      clearTools(); turn = undefined; errorTool = false; after = false;
      const known = new Map<string, Identity>(), unnamed = new Set<string>(), pending = new Map<unknown, Permission>();
      const unread = () => { gaps.set(start, unreadFor(start) + 1); totalUnreadable++; };
      child.stdout.on("data", (chunk: Buffer) => {
        if (overLimit) return;
        if ((bytes += chunk.length) > MAX_STDOUT) { overLimit = true; unread(); stop(); return; }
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
          else inspect(row, false, bridge, known, unnamed, pending, rawHit || parsedText.hit);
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
        if (row !== undefined) inspect(row, true, bridge, known, unnamed, pending);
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
    mcp: (method: unknown) => {
      if (method === "initialize") { note("O2", `${phase}:mcp_initialize`); if (++connected > 1) note("O2", "second_initialize"); }
      if (method === "tools/list") note("O5", "http_tools_list");
      if (method === "tools/call") signal("H");
    },
    answerError: () => { errorTool = true; note("O14", "error_result"); },
    quota: (asText: boolean) => note("O9", asText ? "text_quota" : "relay_quota"),
    prompt: () => ({ sent: prompts, acted: turn?.acted === true, ended: turn?.ended === true }),
    clearTools,
    builtin: () => ({ attempted: [...attempts], started: [...started.values()], completed: [...completed], failed: [...failed], unreadable: unreadFor(starts) }),
    process: () => starts,
    unreadFor,
    needsFounder: () => preflightFounder || deniedClient || listAsked || forms.E.state === "different_form",
    closeBatch,
    roundtripProven: () => order.O3.length > 0 && !listAsked,
    proveRoundtrip: (healthy: boolean, control: boolean) => {
      if (!healthy && forms.E.state === "confirmed") form("E", "different_form");
      if (!control || !healthy && forms.O4.state === "confirmed") form("O4", "different_form");
    },
    cancelledAt: () => cancelledAt,
    report: () => ({ observedStarts: starts, observedPrompts: prompts, order, forms: { ...forms, E: { ...forms.E, seen: [...lists].sort() } },
      unreadable: totalUnreadable, permission: { kinds: [...options].sort(), permissionAfterName,
        switchBypassKinds: [...bypass].sort(), list: listAsked ? "with_request" : listed ? "without_request" : "not_seen" },
      usage: { fields: [...usageFields].sort(), scope, longestSilenceMs: Math.max(0, ...turns.map(turn => turn.silenceMs)), turns } }),
  };
}
